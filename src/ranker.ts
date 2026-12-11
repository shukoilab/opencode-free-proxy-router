import { DEFAULT_RANKING_URL } from "./config.js";

/** Minimal shape of a fallback provider's `/models` entry (OpenAI-compatible). */
export interface CatalogModel {
  id: string;
  isFree?: boolean;
  context_length?: number;
  supported_parameters?: string[];
  [key: string]: unknown;
}

/** One scored fallback candidate. */
export interface RankedModel {
  id: string;
  score: number;
  benchmarkAvg: number;
  benchmarkCount: number;
  hasReasoning: boolean;
  hasTools: boolean;
  contextLength: number;
}

/** Benchmark entry from models.dev. */
type BenchmarkEntry = Record<string, unknown> | null;

/** The upstream fetch function; injectable for tests. */
export type RankingFetch = (url: string, init: RequestInit) => Promise<Response>;

export interface RankerConfig {
  fallbackUrl?: string;
  fallbackModel?: string;
  rankingUrl?: string;
}

const CACHE_TTL_MS = 6 * 60 * 60 * 1000; // 6h, same policy as the gateway ranker
const SELECTION_TTL_MS = 10 * 60 * 1000;
const FETCH_TIMEOUT_MS = 8_000;
const AUTO_PATTERN = /(?:^|[/:-])auto(?:$|[/:-])/i;

let catalogCache: { url: string; expires: number; data: CatalogModel[] } | null = null;
let indexCache: { url: string; expires: number; data: Record<string, BenchmarkEntry> } | null =
  null;
const selectionCache = new Map<string, { expires: number; model: string }>();

/** Clear the in-memory ranker caches (tests / config changes). */
export function clearRankerCache(): void {
  catalogCache = null;
  indexCache = null;
  selectionCache.clear();
}

/** Fetch JSON with a bounded timeout and caller cancellation. */
async function fetchJson(
  fetchFn: RankingFetch,
  url: string,
  signal?: AbortSignal
): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  const forward = () => controller.abort();
  signal?.addEventListener("abort", forward, { once: true });
  try {
    const res = await fetchFn(url, { signal: controller.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", forward);
  }
}

/**
 * @purpose Match an opencode free-model id against models.dev's canonical catalog.
 * @rationale OpenCode ids end in `-free`/`:free`; models.dev keys are canonical vendor ids.
 * @returns The benchmark entry, or null when no direct/stripped/suffix match exists.
 * @invariants Pure; case-insensitive for the suffix fallback only.
 */
export function matchModelEntry(
  modelId: string,
  index: Record<string, BenchmarkEntry>
): BenchmarkEntry {
  if (!modelId) return null;
  if (index[modelId]) return index[modelId];
  const clean = modelId
    .replace(/:free$/i, "")
    .replace(/-free$/i, "")
    .trim();
  if (clean && index[clean]) return index[clean];

  const lower = clean.toLowerCase();
  for (const [key, entry] of Object.entries(index)) {
    const lowerKey = key.toLowerCase();
    if (lowerKey === lower) return entry;
    if (lower.includes("/") && lowerKey.endsWith(lower.split("/").pop() as string)) {
      return entry;
    }
    if (lowerKey.endsWith(`/${lower}`)) return entry;
  }
  return null;
}

/**
 * @purpose Score a model with the same weights as the command-code gateway ranker.
 * @rationale Benchmark average (Elo normalized) + reasoning + tool use + context depth; deterministic.
 * @returns Score and the metrics it came from.
 * @invariants Pure; a missing benchmark contributes 0, never throws.
 */
export function scoreModel(model: CatalogModel, entry: BenchmarkEntry): RankedModel {
  let benchmarkSum = 0;
  let benchmarkCount = 0;
  const benchmarks = entry?.benchmarks;
  if (Array.isArray(benchmarks)) {
    for (const benchmark of benchmarks) {
      const raw = (benchmark as { score?: unknown } | null)?.score;
      if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
        benchmarkSum += raw > 100 ? raw / 12 : raw;
        benchmarkCount += 1;
      }
    }
  }
  const benchmarkAvg = benchmarkCount > 0 ? benchmarkSum / benchmarkCount : 0;
  const hasReasoning = entry?.reasoning === true;
  const hasTools =
    entry?.tool_call === true || (model.supported_parameters ?? []).includes("tools");
  const contextLength = Number(
    (entry?.limit as { context?: number } | undefined)?.context ?? model.context_length ?? 8192
  );

  let score = benchmarkAvg;
  if (hasReasoning) score += 20;
  if (hasTools) score += 10;
  if (contextLength > 0) score += Math.min(Math.log10(contextLength) * 2, 12);

  return {
    id: model.id,
    score: Number(score.toFixed(2)),
    benchmarkAvg: Number(benchmarkAvg.toFixed(2)),
    benchmarkCount,
    hasReasoning,
    hasTools,
    contextLength,
  };
}

/**
 * @purpose Rank a fallback provider's free chat models, highest score first.
 * @rationale Mirrors the gateway: rank only free candidates, break ties by context then id.
 * @invariants Never mutates `models`; models without an id are ignored.
 */
export function rankFallbackModels(
  models: CatalogModel[],
  index: Record<string, BenchmarkEntry>
): RankedModel[] {
  return models
    .filter((model) => typeof model?.id === "string" && model.id.length > 0)
    .filter((model) => model.isFree === true || /:free$/i.test(model.id))
    .map((model) => scoreModel(model, matchModelEntry(model.id, index)))
    .sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      if (b.contextLength !== a.contextLength) return b.contextLength - a.contextLength;
      return a.id.localeCompare(b.id);
    });
}

/**
 * @purpose Pick a fallback model at or above the original model's rank, else auto, else the best lower.
 * @rationale The fallback should not silently downgrade the session; an equal/higher model comes first,
 * an auto-routing model is the next best choice, and only then the highest remaining candidate.
 * @invariants Pure; returns null for an empty ranking.
 */
export function selectFallbackModel(
  originalModel: string,
  ranked: RankedModel[],
  index: Record<string, BenchmarkEntry>
): string | null {
  if (!ranked.length) return null;
  const original = scoreModel({ id: originalModel }, matchModelEntry(originalModel, index));
  const concrete = ranked.filter((model) => !AUTO_PATTERN.test(model.id));
  const atOrAbove = concrete.find((model) => model.score >= original.score);
  const auto = ranked.find((model) => AUTO_PATTERN.test(model.id));
  return (atOrAbove ?? auto ?? ranked[0]).id;
}

/** Load the fallback provider's model catalog (cached). */
async function loadCatalog(
  fallbackUrl: string,
  fetchFn: RankingFetch,
  signal?: AbortSignal
): Promise<CatalogModel[]> {
  const url = `${fallbackUrl.replace(/\/+$/, "")}/models`;
  if (catalogCache && catalogCache.url === url && Date.now() < catalogCache.expires) {
    return catalogCache.data;
  }
  const raw = await fetchJson(fetchFn, url, signal);
  const data = Array.isArray(raw) ? raw : (raw as { data?: unknown }).data;
  if (!Array.isArray(data)) throw new Error("fallback /models returned no array");
  const models = data.filter(
    (item): item is CatalogModel => !!item && typeof (item as CatalogModel).id === "string"
  );
  catalogCache = { url, expires: Date.now() + CACHE_TTL_MS, data: models };
  return models;
}

/** Load the models.dev benchmark index (cached). */
async function loadIndex(
  cfg: RankerConfig,
  fetchFn: RankingFetch,
  signal?: AbortSignal
): Promise<Record<string, BenchmarkEntry>> {
  const rankingUrl = cfg.rankingUrl || DEFAULT_RANKING_URL;
  if (indexCache && indexCache.url === rankingUrl && Date.now() < indexCache.expires) {
    return indexCache.data;
  }
  const raw = await fetchJson(fetchFn, rankingUrl, signal);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("ranking catalog is not an object");
  }
  const data = raw as Record<string, BenchmarkEntry>;
  indexCache = { url: rankingUrl, expires: Date.now() + CACHE_TTL_MS, data };
  return data;
}

/**
 * @purpose Resolve the model id to send to the fallback provider.
 * @rationale A concrete `fallbackModel` is used verbatim (backward compatible). `"auto"` ranks the
 * provider's free models with the benchmark catalog and picks one at/above the original model's score.
 * @returns The selected id, or null when the fallback is disabled or ranking failed.
 * @invariants Network failures never throw; the last resolved selection is cached per provider+model.
 */
export async function resolveFallbackModel(
  cfg: RankerConfig,
  originalModel: string,
  fetchFn: RankingFetch,
  signal?: AbortSignal
): Promise<string | null> {
  const configured = (cfg.fallbackModel ?? "").trim();
  if (!cfg.fallbackUrl || !configured) return null;
  if (configured.toLowerCase() !== "auto") return configured;

  const key = `${cfg.fallbackUrl}|${originalModel}`;
  const cached = selectionCache.get(key);
  if (cached && Date.now() < cached.expires) return cached.model;

  try {
    const [models, index] = await Promise.all([
      loadCatalog(cfg.fallbackUrl, fetchFn, signal),
      loadIndex(cfg, fetchFn, signal),
    ]);
    const ranked = rankFallbackModels(models, index);
    const selected = selectFallbackModel(originalModel, ranked, index);
    if (!selected) return null;
    selectionCache.set(key, { expires: Date.now() + SELECTION_TTL_MS, model: selected });
    return selected;
  } catch {
    return null;
  }
}
