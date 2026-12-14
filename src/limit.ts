import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/**
 * @purpose Persisted rate-limit lock for the free tier, shared across the whole plugin (global single lock).
 * @rationale The upstream limit is per exit IP and self-heals at a time given by `retry-after`; we remember
 * that reset instant (UTC epoch ms) so we only route through the proxy while the direct IP is actually blocked.
 * The same record carries which proxy entry to start from next and until when the fallback provider is blocked,
 * so a failed proxy/fallback is not retried on every turn.
 * @invariants `resetAt` is UTC epoch millis or null; `proxyIndex` is a non-negative integer; `isLocked` is
 * time-based, so an expired lock is inert and resets the hunt state on the next lock.
 */
export interface LimitLock {
  resetAt: number | null;
  /** Next entry in the configured proxy pool to start from. */
  proxyIndex: number;
  /** Epoch ms until which the fallback provider is skipped. */
  fallbackBlockedUntil: number | null;
}

/** Default lock duration when the upstream gives no usable `retry-after` (24h). */
export const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;

/** Default fallback cooldown when a 429 carries no usable `retry-after` (30s: record it, but recover fast). */
export const DEFAULT_FALLBACK_TTL_MS = 30_000;

/** File holding the lock next to the plugin's config (git-ignored runtime artifact). */
export const LOCK_FILE_NAME = "free-proxy-router.lock";

/**
 * @purpose Parse an HTTP `Retry-After` header into a duration in milliseconds.
 * @rationale The header is either delta-seconds (`"34200"`) or an HTTP-date; both are valid per RFC 9110.
 * @param header The raw header value, or null/undefined when absent.
 * @param nowMs Reference time for HTTP-date and for clamping negative deltas (UTC epoch ms).
 * @returns Positive duration in ms, or null when the header is missing/unparseable.
 * @invariants Never returns <= 0; ignores `Retry-After` values that have already elapsed.
 */
export function parseRetryAfter(header: string | null | undefined, nowMs: number): number | null {
  if (!header) return null;
  const trimmed = header.trim();
  if (trimmed === "") return null;

  // delta-seconds form
  if (/^\d+$/.test(trimmed)) {
    const secs = Number(trimmed);
    return secs > 0 ? secs * 1000 : null;
  }

  // HTTP-date form
  const at = Date.parse(trimmed);
  if (Number.isNaN(at)) return null;
  const delta = at - nowMs;
  return delta > 0 ? delta : null;
}

/**
 * @purpose Decide whether a raw response indicates the free-tier limit.
 * @rationale The provider answers 429 with a `FreeUsageLimitError` body; either signal is sufficient.
 * @param status HTTP status code.
 * @param body Optional response body text (already read) to look for the limit marker.
 * @invariants Pure; never throws.
 */
export function isLimitResponse(status: number, body?: string | null): boolean {
  if (status === 429) return true;
  if (body?.includes("FreeUsageLimitError")) return true;
  return false;
}

/**
 * @purpose In-memory lock with atomic write-through to a file so it survives restarts.
 * @rationale Every `model.request` consults this in one process; the file is a durability copy, not the
 * coordination point, so parallel requests never race on stale reads (TOCTOU guarded by shared memory).
 */
export interface LimitStore {
  /** True while `now < resetAt`. */
  isLocked(nowMs?: number): boolean;
  /** Milliseconds until reset (0 when unlocked). */
  remainingMs(nowMs?: number): number;
  /** Take/extend the lock for `ttlMs` from `nowMs` (or the default TTL). Returns the new resetAt. */
  lock(ttlMs?: number, nowMs?: number, resetHunt?: boolean): number;
  /** Drop the lock (used when an expired lock is observed). */
  clear(): void;
  /** Next proxy-pool entry to start from; survives lock expiry so always-on mode keeps the learned cursor. */
  proxyIndex(): number;
  /** Persist the proxy entry that should be tried first on the next turn. */
  setProxyIndex(index: number): void;
  /** Move to the next pool entry after a failed attempt; returns the new index. */
  advanceProxy(count: number): number;
  /** True while the fallback provider is in its cooldown. */
  isFallbackBlocked(): boolean;
  /** Epoch ms until which the fallback is blocked, or null. */
  fallbackBlockedUntil(): number | null;
  /** Block the fallback provider for `retryAfterMs` when positive; null/0 leaves it retryable next turn. */
  blockFallback(retryAfterMs?: number | null): number | null;
  /** Drop the fallback cooldown without touching the limit lock or the proxy cursor. */
  clearFallback(): void;
  /** Snapshot of the persisted lock. */
  snapshot(): LimitLock;
  /** Path of the backing file ("" for a memory-only store). */
  readonly path: string;
}

/**
 * @purpose Read a lock file, tolerating a missing or corrupt file (treated as unlocked).
 * @invariants Never throws; a non-finite/invalid `resetAt` becomes null.
 */
function readLock(path: string): LimitLock {
  const empty: LimitLock = { resetAt: null, proxyIndex: 0, fallbackBlockedUntil: null };
  if (!path || !existsSync(path)) return empty;
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as Partial<LimitLock>;
    const resetAt =
      typeof raw.resetAt === "number" && Number.isFinite(raw.resetAt) ? raw.resetAt : null;
    const proxyIndex =
      typeof raw.proxyIndex === "number" && Number.isInteger(raw.proxyIndex) && raw.proxyIndex >= 0
        ? raw.proxyIndex
        : 0;
    const fallbackBlockedUntil =
      typeof raw.fallbackBlockedUntil === "number" && Number.isFinite(raw.fallbackBlockedUntil)
        ? raw.fallbackBlockedUntil
        : null;
    return { resetAt, proxyIndex, fallbackBlockedUntil };
  } catch {
    return empty;
  }
}

/**
 * @purpose Write the lock atomically (temp file + rename) so a crash never leaves half-written JSON.
 * @invariants Ensures the parent directory exists; swallows write errors: the lock is a best-effort
 * durability aid, memory stays authoritative.
 */
function writeLock(path: string, lock: LimitLock): void {
  if (!path) return;
  try {
    mkdirSync(dirname(path), { recursive: true });
    const tmp = `${path}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(lock)}\n`, "utf8");
    renameSync(tmp, path);
  } catch {
    // Best-effort: in-memory state still enforces the lock for this process.
  }
}

/**
 * @purpose Create a limit store backed by an optional file.
 * @param path Lock file path; pass "" for a purely in-memory store (tests).
 * @param now Injectable clock (UTC epoch ms) for deterministic tests.
 * @invariants Loads any existing lock at construction; `lock`/`clear` persist immediately.
 */
export function createLimitStore(path: string = "", now: () => number = Date.now): LimitStore {
  let state: LimitLock = readLock(path);

  const remainingMs = (nowMs: number = now()): number =>
    state.resetAt === null ? 0 : Math.max(0, state.resetAt - nowMs);
  const locked = (nowMs: number = now()): boolean => remainingMs(nowMs) > 0;

  return {
    path,
    isLocked: (nowMs: number = now()) => locked(nowMs),
    remainingMs,
    lock: (ttlMs: number = DEFAULT_TTL_MS, nowMs: number = now(), resetHunt = true) => {
      // A fresh window starts a fresh hunt by default; always-on mode passes false so the cursor/cooldown
      // survive a new upstream window. Extending an active window always preserves them.
      if (!locked(nowMs) && resetHunt) {
        state.proxyIndex = 0;
        state.fallbackBlockedUntil = null;
      }
      state.resetAt = nowMs + Math.max(1, ttlMs);
      writeLock(path, state);
      return state.resetAt as number;
    },
    clear: () => {
      state = { resetAt: null, proxyIndex: 0, fallbackBlockedUntil: null };
      writeLock(path, state);
    },
    proxyIndex: () => state.proxyIndex,
    setProxyIndex: (index: number) => {
      state.proxyIndex = Number.isFinite(index) && index >= 0 ? Math.trunc(index) : 0;
      writeLock(path, state);
    },
    advanceProxy: (count: number) => {
      if (!Number.isFinite(count) || count <= 0) return state.proxyIndex;
      state.proxyIndex = (state.proxyIndex + 1) % Math.trunc(count);
      writeLock(path, state);
      return state.proxyIndex;
    },
    isFallbackBlocked: () =>
      state.fallbackBlockedUntil !== null && now() < state.fallbackBlockedUntil,
    fallbackBlockedUntil: () => state.fallbackBlockedUntil,
    blockFallback: (retryAfterMs?: number | null) => {
      // Always record the fallback limit so the lock reflects it; a bare 429 gets a short 30s cooldown
      // instead of the old 5-minute guess, so Continue recovers quickly while a hot loop is still damped.
      state.fallbackBlockedUntil = now() + Math.max(1, retryAfterMs ?? DEFAULT_FALLBACK_TTL_MS);
      writeLock(path, state);
      return state.fallbackBlockedUntil;
    },
    clearFallback: () => {
      state.fallbackBlockedUntil = null;
      writeLock(path, state);
    },
    snapshot: () => ({ ...state }),
  };
}
