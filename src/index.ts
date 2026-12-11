import { join } from "node:path";
import { formatBaseURL, type RelayHandler, startBridge } from "./bridge.js";
import {
  bootstrapConfigFile,
  type Config,
  defaultConfigEnv,
  loadConfig,
  resolveConfigDir,
} from "./config.js";
import { createLimitStore, isLimitResponse, type LimitStore, LOCK_FILE_NAME } from "./limit.js";
import { TARGET_HEADER } from "./relay.js";

/** The subset of opencode's `model.request` hook payload this plugin touches. */
export interface ModelRequest {
  baseURL?: string;
  model?: { id?: string };
  headers: Record<string, string>;
}

/** The subset of opencode's `retry` hook payload this plugin touches. */
export interface RetryContext {
  attempt: number;
  error: { status?: number; retryAfterMs?: number; response?: { body?: string } };
  decision?: { retry: boolean; delay?: number };
}

/** opencode v2 plugin context surface used here. */
export interface PluginCtx {
  session: {
    hook: (
      name: "model.request" | "retry",
      cb: (ctx: ModelRequest | RetryContext) => void,
      options: { providerID: string }
    ) => Promise<{ dispose: () => Promise<void> | void }>;
  };
}

/** Max attempts we will force-retry a limit failure before letting opencode surface the error. */
const MAX_FORCED_ATTEMPTS = 4;

/**
 * @purpose Build the `model.request` hook that routes free models to the bridge only while limited.
 * @rationale Registered provider-scoped for "opencode"; opencode swaps the model's api.baseURL to whatever
 * `baseURL` the hook sets. A `-free` model goes direct by default and is diverted to the proxy only while the
 * rate-limit lock is active — so the proxy is used exactly when the direct IP is blocked, no sooner.
 * @invariants Pure; mutates only the passed request. Clears an expired lock. No-op otherwise unless the model
 * id ends with "-free", a bridge URL exists, and the lock is currently held.
 */
export function makeHook(
  getBridgeBaseURL: () => string | null,
  store: LimitStore,
  now: () => number = Date.now
) {
  return (req: ModelRequest): void => {
    const bridge = getBridgeBaseURL();
    if (!bridge || !req.baseURL) return;
    if (!req.model?.id?.endsWith("-free")) return;

    if (!store.isLocked(now())) {
      // Lock absent or expired: drop a stale expired lock and let this request go direct.
      if (store.snapshot().resetAt !== null) store.clear();
      return;
    }

    req.headers[TARGET_HEADER] = req.baseURL.replace(/\/+$/, "");
    req.baseURL = bridge;
  };
}

/**
 * @purpose Build the `retry` hook that detects the free-tier limit and switches to the proxy (once).
 * @rationale A 429 is the moment we learn the current path is limited: take the lock until the reset opencode
 * parsed (`retryAfterMs`, else the default TTL) and force exactly one retry, which re-enters `model.request`
 * and — now that the lock is held — routes through the proxy. If the lock is ALREADY held, this 429 arrived on
 * the PROXY path and the proxy was still limited, so forcing another round is futile; opencode's own retry
 * decision is left untouched and it surfaces the error.
 * @invariants Never throws; only acts on a limit response; does not overwrite an existing lock (relay keeps the
 * precise reset there); forces at most one direct->proxy retry per limit window.
 */
export function makeRetryHook(store: LimitStore, now: () => number = Date.now) {
  return (ctx: RetryContext): void => {
    if (!isLimitResponse(ctx.error.status ?? 0, ctx.error.response?.body)) return;

    // Already locked => we are on the proxy path and it is also limited. Do not force another round; leave
    // opencode's own retry decision untouched (it may still retry on its schedule, then surface the error).
    if (store.isLocked(now())) return;

    // Direct path is limited: take the lock until the reset opencode parsed (else the default TTL) and force
    // one retry so the next attempt goes through the proxy. relay() refines the reset if the proxy is limited.
    store.lock(ctx.error.retryAfterMs, now());
    if (ctx.attempt < MAX_FORCED_ATTEMPTS) {
      ctx.decision = { retry: true, delay: 0 };
    }
  };
}

/**
 * @purpose Build the store backing the lock, placed in opencode's config dir.
 * @invariants Global single lock for the whole plugin; path is derived from the cross-platform config dir.
 */
function defaultStore(): LimitStore {
  return createLimitStore(join(resolveConfigDir(defaultConfigEnv()), LOCK_FILE_NAME));
}

/**
 * @purpose Build the observer the bridge calls when a proxied request hits the limit.
 * @rationale Keeps the lock fresh with the real reset time seen on the proxy path (relay reads retry-after).
 * @invariants Takes/extend the lock for `retryAfterMs` (or the default TTL when null).
 */
export function makeLimitObserver(store: LimitStore, now: () => number = Date.now) {
  return (retryAfterMs: number | null): void => {
    store.lock(retryAfterMs ?? undefined, now());
  };
}

/**
 * @purpose Start the bridge and register both hooks (route-while-limited + detect-limit) against opencode.
 * @rationale Separated from `setup` so the wiring is unit-testable with a fake context.
 * @param store Lock store (injectable for tests; defaults to the on-disk global lock).
 * @returns A cleanup function that disposes both hooks and closes the bridge.
 * @invariants Registers exactly two provider-scoped hooks; cleanup disposes both then closes the bridge.
 */
export async function activate(
  ctx: PluginCtx,
  cfg: Config,
  store: LimitStore = defaultStore(),
  now: () => number = Date.now
): Promise<() => Promise<void>> {
  const { baseURL, close } = await startBridge(cfg, makeLimitObserver(store, now), store);

  const route = await ctx.session.hook(
    "model.request",
    makeHook(() => baseURL, store, now) as (c: unknown) => void,
    {
      providerID: "opencode",
    }
  );
  const retry = await ctx.session.hook("retry", makeRetryHook(store, now) as (c: unknown) => void, {
    providerID: "opencode",
  });

  return async () => {
    await route.dispose();
    await retry.dispose();
    close();
  };
}

/**
 * @purpose opencode v2 plugin entry: bootstrap config, start the bridge, register hooks.
 * @rationale A missing/invalid proxy must never crash opencode, so failures degrade to a no-op (free models
 * simply go direct) with a clear console message pointing at the config file.
 * @invariants On any setup failure returns a no-op cleanup; otherwise cleanup disposes hooks and closes the bridge.
 */
export default {
  id: "free-proxy-router",
  async setup(ctx: PluginCtx) {
    try {
      const created = bootstrapConfigFile();
      if (created) {
        console.error(
          `[free-proxy-router] created config file: ${created} — set httpProxy then restart opencode.`
        );
      }

      const cfg: Config = loadConfig();
      return await activate(ctx, cfg);
    } catch (err) {
      console.error(`[free-proxy-router] INACTIVE (model *-free will go direct): ${String(err)}`);
      return async () => {};
    }
  },
};

export type { RelayHandler };
// Re-export helpers that describe the bridge shape for callers/tests that only need types.
export { formatBaseURL, startBridge };
