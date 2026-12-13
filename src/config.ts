import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

/**
 * @purpose Plugin config, resolved once from the opencode config dir plus OPENCODE_FREE_* env overrides.
 * @invariants maxRetries >= 0; backoffMs/maxBackoffMs >= 0; maxBackoffMs >= backoffMs; httpProxy is a valid http(s) URL.
 */
export interface Config {
  httpProxy: string;
  /** Ordered pool; every attempt uses the next entry (hunt). Always contains httpProxy as entry 0. */
  httpProxies: string[];
  maxRetries: number;
  backoffMs: number;
  maxBackoffMs: number;
  /** Route every `*-free` request through the proxy even before a limit is seen. */
  alwaysOnProxy: boolean;
  /** Why the proxy pool is empty while alwaysOnProxy is on (fail-closed mode); empty otherwise. */
  proxyError: string;
  /** OpenAI-compatible base URL used when the free upstream is rate-limited; empty disables fallback. */
  fallbackUrl: string;
  /** Model id sent to the fallback base URL; required when fallbackUrl is set. "auto" ranks the provider's free models. */
  fallbackModel: string;
  /** Optional bearer token for the fallback provider. */
  fallbackApiKey: string;
  /** Benchmark catalog used to rank fallback models when fallbackModel is "auto". */
  rankingUrl: string;
}

/** The raw shape read from the config file (all optional; env overrides win). */
export interface ConfigFile {
  httpProxy?: string;
  httpProxies?: string[];
  maxRetries?: number;
  backoffMs?: number;
  maxBackoffMs?: number;
  alwaysOnProxy?: boolean;
  fallbackUrl?: string;
  fallbackModel?: string;
  fallbackApiKey?: string;
  rankingUrl?: string;
}

/** models.dev benchmark catalog used by the automatic fallback ranker. */
export const DEFAULT_RANKING_URL = "https://models.dev/models.json?type=all";

/**
 * @purpose Inputs that determine where config lives — injected so resolution is testable across platforms.
 * @invariants Defaults come from the live process; overriding any field never touches the real environment.
 */
export interface ConfigEnv {
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  home: string;
}

/** File name inside the opencode config dir, derived from the plugin id. */
const CONFIG_NAME = "free-proxy-router.json";

/** Template written on first run so users have a file to edit. */
const CONFIG_TEMPLATE: ConfigFile = {
  httpProxy: "",
  maxRetries: 10,
  backoffMs: 1000,
  maxBackoffMs: 15000,
  alwaysOnProxy: false,
};

/**
 * @purpose Build a ConfigEnv from the live process.
 * @invariants Reads process.platform, process.env, and os.homedir() exactly once per call.
 */
export function defaultConfigEnv(): ConfigEnv {
  return { platform: process.platform, env: process.env, home: homedir() };
}

/**
 * @purpose Resolve opencode's user config directory, matching opencode's own XDG-aware layout on every OS.
 * @rationale linux: $XDG_CONFIG_HOME||~/.config; darwin: ~/Library/Application Support; win32: %APPDATA%. All suffixed "/opencode".
 * @invariants Returns an absolute path string; never touches the filesystem.
 */
export function resolveConfigDir(c: ConfigEnv): string {
  let base: string;
  if (c.platform === "win32") {
    base = c.env.APPDATA || join(c.home, "AppData", "Roaming");
  } else if (c.platform === "darwin") {
    base = join(c.home, "Library", "Application Support");
  } else {
    base = c.env.XDG_CONFIG_HOME || join(c.home, ".config");
  }
  return join(base, "opencode");
}

/**
 * @purpose The single config file to read: `free-proxy-router.json` in opencode's config dir.
 * @rationale One canonical location per platform; no legacy fallbacks, so behavior is always predictable.
 */
export function configFileCandidates(c: ConfigEnv): string[] {
  return [join(resolveConfigDir(c), CONFIG_NAME)];
}

/**
 * @purpose Parse and validate the HTTP proxy URL used by Bun fetch's `proxy` option.
 * @throws Error when missing or not an http(s) URL (fail-closed: no proxy, no traffic).
 */
export function requireProxyUrl(raw: string): string {
  if (!raw) {
    throw new Error(
      `[free-proxy-router] FATAL: httpProxy is not set in ${CONFIG_NAME} or OPENCODE_FREE_HTTP_PROXY.`
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`[free-proxy-router] FATAL: httpProxy is not a valid URL: ${raw}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(
      `[free-proxy-router] FATAL: proxy scheme must be http:// or https:// (found ${parsed.protocol}).`
    );
  }
  return raw;
}

/**
 * @purpose Validate an optional fallback base URL, allowing the feature to be disabled by leaving it empty.
 * @throws Error when the value is set but not an http(s) URL, or when no fallback model accompanies it.
 * @invariants Empty input always returns ""; a non-empty result is always a usable http(s) base URL.
 */
function optionalHttpUrl(raw: string, label: string): string {
  if (!raw) return "";
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`[free-proxy-router] FATAL: ${label} is not a valid URL: ${raw}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(
      `[free-proxy-router] FATAL: ${label} scheme must be http:// or https:// (found ${parsed.protocol}).`
    );
  }
  return raw;
}

function optionalFallbackUrl(raw: string, model: string): string {
  const url = optionalHttpUrl(raw, "fallbackUrl");
  if (url && !model) {
    throw new Error(
      "[free-proxy-router] FATAL: fallbackModel is required when fallbackUrl is set."
    );
  }
  return url;
}

/**
 * @purpose Coerce an env/config value to a non-negative integer within [min, max].
 * @throws Error when the value is not a finite number.
 */
function num(value: unknown, fallback: number, min: number, max: number): number {
  const n = Number(value ?? fallback);
  if (!Number.isFinite(n)) {
    throw new Error(`[free-proxy-router] FATAL: invalid numeric value: ${String(value)}`);
  }
  return Math.min(Math.max(Math.trunc(n), min), max);
}

/**
 * @purpose Parse a config file into a ConfigFile, mapping any read/parse failure to a fatal error.
 * @throws Error when the file exists but is not valid JSON.
 */
export function parseConfigFile(path: string): ConfigFile {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as ConfigFile;
  } catch (err) {
    throw new Error(`[free-proxy-router] FATAL: failed to parse ${path}: ${String(err)}`);
  }
}

/**
 * @purpose Find and read the first existing config file from the candidate list.
 * @returns The parsed object and the path used, or an empty object when none exists.
 * @throws Error when a config file exists but is not valid JSON.
 */
export function readConfigFile(candidates: string[]): { file: ConfigFile; path: string | null } {
  for (const path of candidates) {
    if (!existsSync(path)) continue;
    return { file: parseConfigFile(path), path };
  }
  return { file: {}, path: null };
}

/**
 * @purpose Write the template config into the opencode config dir if no config file exists yet.
 * @rationale Makes install self-documenting: the user finds a ready-to-edit file in a predictable place.
 * @param c Environment used to resolve the config dir.
 * @param candidates Existing-config candidates to check (injectable for tests; defaults to the real list).
 * @returns The path written, or null when a config already exists or the dir cannot be created.
 * @invariants Never overwrites an existing file; swallows write errors (bootstrap is best-effort).
 */
export function bootstrapConfigFile(
  c: ConfigEnv = defaultConfigEnv(),
  candidates: string[] = configFileCandidates(c)
): string | null {
  const target = join(resolveConfigDir(c), CONFIG_NAME);
  if (existsSync(target) || candidates.some((p) => existsSync(p))) return null;
  try {
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, `${JSON.stringify(CONFIG_TEMPLATE, null, 2)}\n`, "utf8");
    return target;
  } catch {
    return null;
  }
}

/**
 * @purpose Build the ordered proxy pool: the single primary plus `httpProxies` (file or env), deduped.
 * @rationale Hunt works by moving to the next entry on a limit/transport failure, so order is meaningful;
 * duplicates would waste attempts on the same exit.
 * @throws Error when the pool is empty or any entry is not an http(s) URL.
 * @invariants Entry 0 is the primary `httpProxy`; the returned array always has at least one element.
 */
function buildProxyPool(file: ConfigFile, env: NodeJS.ProcessEnv): string[] {
  const envList = String(env.OPENCODE_FREE_HTTP_PROXIES ?? "")
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  const fileList = Array.isArray(file.httpProxies)
    ? file.httpProxies.filter((p): p is string => typeof p === "string")
    : [];
  const primary = String(env.OPENCODE_FREE_HTTP_PROXY ?? file.httpProxy ?? "").trim();
  const seen = new Set<string>();
  const pool: string[] = [];
  for (const raw of [primary, ...envList, ...fileList]) {
    if (!raw || seen.has(raw)) continue;
    seen.add(raw);
    pool.push(requireProxyUrl(raw));
  }
  if (!pool.length) requireProxyUrl(""); // throws the canonical "httpProxy is not set" error
  return pool;
}

function parseBool(raw: unknown, fallback: boolean, label: string): boolean {
  if (raw === undefined || raw === null || raw === "") return fallback;
  if (typeof raw === "boolean") return raw;
  if (typeof raw !== "string") {
    throw new Error(`[free-proxy-router] FATAL: ${label} must be a boolean.`);
  }
  const value = raw.trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(value)) return true;
  if (["0", "false", "no", "off"].includes(value)) return false;
  throw new Error(`[free-proxy-router] FATAL: ${label} must be a boolean (got ${raw}).`);
}

/**
 * @purpose Merge a parsed config file with OPENCODE_FREE_* env overrides and validate the result.
 * @rationale Proxy and retry policy are operational values, so they stay external and env-overridable.
 * @throws Error on a missing/malformed proxy URL, a non-numeric value, or out-of-range bounds, unless
 * `alwaysOnProxy` is on — then an empty/broken pool is returned with `proxyError` so the caller can fail
 * closed instead of leaking free requests direct.
 * @invariants Env wins over file over defaults; numeric values are clamped; maxBackoffMs >= backoffMs.
 */
export function loadConfigFrom(file: ConfigFile, env: NodeJS.ProcessEnv): Config {
  const backoffMs = num(env.OPENCODE_FREE_BACKOFF_MS ?? file.backoffMs, 1000, 0, 60_000);
  const maxBackoffMs = Math.max(
    backoffMs,
    num(env.OPENCODE_FREE_MAX_BACKOFF_MS ?? file.maxBackoffMs, 15_000, 0, 120_000)
  );
  const fallbackModel = String(env.OPENCODE_FREE_FALLBACK_MODEL ?? file.fallbackModel ?? "").trim();
  const alwaysOnProxy = parseBool(
    env.OPENCODE_FREE_ALWAYS_ON_PROXY ?? file.alwaysOnProxy,
    false,
    "alwaysOnProxy"
  );
  let httpProxies: string[] = [];
  let proxyError = "";
  try {
    httpProxies = buildProxyPool(file, env);
  } catch (err) {
    if (!alwaysOnProxy) throw err;
    proxyError = String(err);
  }

  return {
    httpProxy: httpProxies[0] ?? "",
    httpProxies,
    alwaysOnProxy,
    proxyError,
    maxRetries: num(env.OPENCODE_FREE_MAX_RETRIES ?? file.maxRetries, 8, 0, 100),
    backoffMs,
    maxBackoffMs,
    fallbackUrl: optionalFallbackUrl(
      String(env.OPENCODE_FREE_FALLBACK_URL ?? file.fallbackUrl ?? "").trim(),
      fallbackModel
    ),
    fallbackModel,
    fallbackApiKey: String(env.OPENCODE_FREE_FALLBACK_API_KEY ?? file.fallbackApiKey ?? "").trim(),
    rankingUrl:
      optionalHttpUrl(
        String(env.OPENCODE_FREE_RANKING_URL ?? file.rankingUrl ?? "").trim(),
        "rankingUrl"
      ) || DEFAULT_RANKING_URL,
  };
}

/**
 * @purpose Load, resolve, and validate plugin configuration for a given environment.
 * @invariants Thin composition of candidate resolution, file read, and loadConfigFrom.
 */
export function loadConfig(c: ConfigEnv = defaultConfigEnv()): Config {
  const { file } = readConfigFile(configFileCandidates(c));
  return loadConfigFrom(file, c.env);
}
