import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/**
 * @purpose Persisted rate-limit lock for the free tier, shared across the whole plugin (global single lock).
 * @rationale The upstream limit is per exit IP and self-heals at a time given by `retry-after`; we remember
 * that reset instant (UTC epoch ms) so we only route through the proxy while the direct IP is actually blocked.
 * @invariants `resetAt` is UTC epoch millis or null; `isLocked` is time-based, so an expired lock is inert.
 */
export interface LimitLock {
  resetAt: number | null;
}

/** Fallback lock duration when the upstream gives no usable `retry-after` (24h). */
export const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;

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
  lock(ttlMs?: number, nowMs?: number): number;
  /** Drop the lock (used when an expired lock is observed). */
  clear(): void;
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
  if (!path || !existsSync(path)) return { resetAt: null };
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as Partial<LimitLock>;
    const resetAt =
      typeof raw.resetAt === "number" && Number.isFinite(raw.resetAt) ? raw.resetAt : null;
    return { resetAt };
  } catch {
    return { resetAt: null };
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

  return {
    path,
    isLocked: (nowMs: number = now()) => remainingMs(nowMs) > 0,
    remainingMs,
    lock: (ttlMs: number = DEFAULT_TTL_MS, nowMs: number = now()) => {
      state = { resetAt: nowMs + Math.max(1, ttlMs) };
      writeLock(path, state);
      return state.resetAt as number;
    },
    clear: () => {
      state = { resetAt: null };
      writeLock(path, state);
    },
    snapshot: () => ({ ...state }),
  };
}
