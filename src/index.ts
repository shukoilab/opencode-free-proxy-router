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

/** One `/fpr-*` command as opencode's command registry expects it. */
export interface PluginCommand {
  name: string;
  description?: string;
  execute: (input: { sessionID: string }) => Promise<void>;
}

/** opencode v2 command registry: `transform` adds commands that run without a model turn. */
export interface CommandRegistry {
  transform: (
    callback: (editor: { add: (definition: PluginCommand) => void }) => void
  ) => Promise<{ dispose: () => Promise<void> | void }>;
}

/** opencode v2 plugin context surface used here. */
export interface PluginCtx {
  session: {
    hook: (
      name: "model.request" | "retry",
      cb: (ctx: ModelRequest | RetryContext) => void,
      options: { providerID: string }
    ) => Promise<{ dispose: () => Promise<void> | void }>;
    /** Posts a message that is not sent to any model; absent on older servers. */
    synthetic?: (input: { sessionID: string; text: string }) => Promise<unknown>;
  };
  /** Absent on older servers; the `/fpr-*` prompt templates remain the fallback there. */
  command?: CommandRegistry;
}

/** Max attempts we will force-retry a limit failure before letting opencode surface the error. */
const MAX_FORCED_ATTEMPTS = 4;

/**
 * @purpose Build the `model.request` hook that routes free models to the bridge while limited or always.
 * @rationale Registered provider-scoped for "opencode"; opencode swaps the model's api.baseURL to whatever
 * `baseURL` the hook sets. By default a `-free` model goes direct until the rate-limit lock is active. With
 * `alwaysOnProxy`, every free model is diverted even before a limit; paid models are never touched.
 * @invariants Pure; mutates only the passed request. In default mode clears an expired lock; in always mode the
 * stored proxy cursor/fallback cooldown survives. No-op unless the model id ends "-free" and a bridge exists.
 */
export function makeHook(
  getBridgeBaseURL: () => string | null,
  store: LimitStore,
  now: () => number = Date.now,
  alwaysOnProxy = false
) {
  return (req: ModelRequest): void => {
    const bridge = getBridgeBaseURL();
    if (!bridge || !req.baseURL) return;
    if (!req.model?.id?.endsWith("-free")) return;

    if (!alwaysOnProxy && !store.isLocked(now())) {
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
 * and — now that the lock is held — routes through the proxy. In always-on mode the request was already on the
 * proxy path, so the hook records the reset but never forces another round (relay owns retries/fallback).
 * @invariants Never throws; only acts on a limit response; does not overwrite an existing lock (relay keeps the
 * precise reset there); forces at most one direct->proxy retry per limit window when not always-on.
 */
export function makeRetryHook(
  store: LimitStore,
  now: () => number = Date.now,
  alwaysOnProxy = false
) {
  return (ctx: RetryContext): void => {
    if (!isLimitResponse(ctx.error.status ?? 0, ctx.error.response?.body)) return;

    if (alwaysOnProxy) {
      // The bridge already tried the pool and fallback; preserve the hunt state and surface the error.
      store.lock(ctx.error.retryAfterMs, now(), false);
      return;
    }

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
 * @rationale Keeps the lock fresh with the real reset time seen on the proxy path; in always-on mode the hunt
 * cursor and fallback cooldown are preserved instead of being reset with the lock window.
 * @invariants Takes/extends the lock for `retryAfterMs` (or the default TTL when null).
 */
export function makeLimitObserver(
  store: LimitStore,
  now: () => number = Date.now,
  alwaysOnProxy = false
) {
  return (retryAfterMs: number | null): void => {
    store.lock(retryAfterMs ?? undefined, now(), !alwaysOnProxy);
  };
}

/**
 * @purpose Render a proxy/fallback URL for a status report without its `user:pass@` userinfo.
 * @invariants Never throws; returns `<invalid>` for an unparseable URL.
 */
function hostOnly(raw: string): string {
  try {
    return new URL(raw).host;
  } catch {
    return "<invalid>";
  }
}

/**
 * @purpose Build the `/fpr-status` report: lock state, bridge, redacted config.
 * @rationale The command runs inside the server, so it can read the live store instead of re-parsing files; the
 * report must never print proxy credentials into the session transcript.
 * @param nowMs Reference instant for the remaining-lock calculation.
 * @returns Plain text suitable for a synthetic (model-free) session message.
 * @invariants Pure; never throws.
 */
export function statusReport(
  cfg: Config,
  store: LimitStore,
  bridgeBaseURL: string | null,
  nowMs: number
): string {
  const snap = store.snapshot();
  const locked = store.isLocked(nowMs);
  const remaining = Math.ceil(store.remainingMs(nowMs) / 60_000);
  const fallback = cfg.fallbackUrl
    ? `${hostOnly(cfg.fallbackUrl)} model=${cfg.fallbackModel || "(unset)"}`
    : "(none)";
  return [
    "free-proxy-router",
    `lock: ${snap.resetAt === null ? "none" : new Date(snap.resetAt).toISOString()}${locked ? ` (${remaining}m left)` : ""}`,
    `bridge: ${bridgeBaseURL ?? "not running"}`,
    `proxy: ${hostOnly(cfg.httpProxy)} (pool ${cfg.httpProxies.length}) alwaysOn=${cfg.alwaysOnProxy}`,
    `retries: maxRetries=${cfg.maxRetries}`,
    `fallback: ${fallback}`,
    `lock file: ${store.path || "(memory only)"}`,
  ].join("\n");
}

/** One database outcome as `scripts/clean-limit.ts` reports it. */
export interface CleanLimitOutcome {
  dbPath: string;
  cleared?: number;
  idleReset?: number;
  skipped?: number;
  backup?: string;
  error?: string;
}

/** Result of a cleanup run. */
export interface CleanLimitResult {
  outcomes: CleanLimitOutcome[];
  fallback: { path: string } | null;
}

/** Runs the cleanup; injectable so the command can be tested without a database. */
export type CleanLimitRunner = () => Promise<CleanLimitResult>;

/**
 * @purpose Default cleanup runner: load the script next to this module and run it in-process.
 * @rationale A relative import means no absolute repo path is stored anywhere; `bun:sqlite` only loads when the
 * command actually runs, so a server without Bun reports an error instead of failing plugin startup.
 * @invariants Never throws on import of a non-Bun runtime; the caller catches and reports.
 */
async function runCleanLimitDefault(): Promise<CleanLimitResult> {
  const { runCleanLimit } = await import("../scripts/clean-limit.js");
  return runCleanLimit([]);
}

/**
 * @purpose Publish `/fpr-status`, `/fpr-reset-lock`, and `/fpr-clean-limit` as real opencode commands.
 * @rationale Prompt-template commands cost a model turn, which is exactly what is failing when a user reaches
 * for these; a registered command runs in the server and answers with a synthetic message (no model call). The
 * handlers resolve every path at runtime, so no config entry has to hold a repo or lock path.
 * @param getBridgeBaseURL Live bridge address, read per invocation.
 * @returns The registration (dispose on plugin unload), or null on servers without the command API or synthetic
 * messages.
 * @invariants Never throws into `activate`; commands are additive and override same-named prompt templates.
 */
export async function registerCommands(
  ctx: PluginCtx,
  cfg: Config,
  store: LimitStore,
  getBridgeBaseURL: () => string | null,
  now: () => number = Date.now,
  clean: CleanLimitRunner = runCleanLimitDefault
): Promise<{ dispose: () => Promise<void> | void } | null> {
  const synthetic = ctx.session.synthetic;
  if (!ctx.command || !synthetic) return null;

  return ctx.command.transform((editor) => {
    editor.add({
      name: "fpr-status",
      description: "Show the free-proxy-router lock, bridge, and config (credentials redacted)",
      execute: async ({ sessionID }) => {
        await synthetic({ sessionID, text: statusReport(cfg, store, getBridgeBaseURL(), now()) });
      },
    });
    editor.add({
      name: "fpr-reset-lock",
      description: "Drop the free-proxy-router lock so *-free models go direct again",
      execute: async ({ sessionID }) => {
        const wasLocked = store.isLocked(now());
        const resetAt = store.snapshot().resetAt;
        store.clear();
        await synthetic({
          sessionID,
          text:
            wasLocked && resetAt !== null
              ? `Lock cleared (was locked until ${new Date(resetAt).toISOString()}). *-free models go direct again.`
              : "No active lock. State reset: proxy cursor 0, no fallback cooldown.",
        });
      },
    });
    editor.add({
      name: "fpr-clean-limit",
      description: "Clear stale provider.free-limit rows and the plugin fallback cooldown",
      execute: async ({ sessionID }) => {
        let text: string;
        try {
          const { outcomes } = await clean();
          store.clearFallback();
          text = outcomes.length
            ? `${outcomes
                .map((outcome) =>
                  outcome.error
                    ? `${outcome.dbPath}: ERROR ${outcome.error}`
                    : `${outcome.dbPath}: cleared=${outcome.cleared} idle_reset=${outcome.idleReset}` +
                      (outcome.skipped ? ` skipped=${outcome.skipped}` : "")
                )
                .join("\n")}\nfallback cooldown: cleared`
            : "No opencode database found; fallback cooldown cleared.";
        } catch (err) {
          text = `clean-limit failed: ${String(err)}`;
        }
        await synthetic({ sessionID, text });
      },
    });
  });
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
  let bridgeURL: string | null = null;
  const commands = await registerCommands(ctx, cfg, store, () => bridgeURL, now);

  if (cfg.alwaysOnProxy && cfg.httpProxies.length === 0) {
    // Fail closed: route free models to a loopback bridge that refuses to relay, never to the direct upstream.
    console.error(
      "[free-proxy-router] always-on proxy is enabled but no usable proxy is configured; free models will receive 503"
    );
    const { baseURL, close } = await startBridge(cfg, undefined, store, async (_req, res) => {
      res.writeHead(503, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          error: {
            message: "alwaysOnProxy is enabled but no proxy is configured.",
            type: "proxy_unconfigured",
          },
        })
      );
    });
    bridgeURL = baseURL;
    const route = await ctx.session.hook(
      "model.request",
      makeHook(() => baseURL, store, now, true) as (c: unknown) => void,
      { providerID: "opencode" }
    );
    return async () => {
      await commands?.dispose();
      await route.dispose();
      close();
    };
  }

  if (cfg.alwaysOnProxy) {
    console.error(
      "[free-proxy-router] always-on proxy: *-free requests are bridged before any limit"
    );
  }
  const { baseURL, close } = await startBridge(
    cfg,
    makeLimitObserver(store, now, cfg.alwaysOnProxy),
    store
  );
  bridgeURL = baseURL;

  const route = await ctx.session.hook(
    "model.request",
    makeHook(() => baseURL, store, now, cfg.alwaysOnProxy) as (c: unknown) => void,
    {
      providerID: "opencode",
    }
  );
  const retry = await ctx.session.hook(
    "retry",
    makeRetryHook(store, now, cfg.alwaysOnProxy) as (c: unknown) => void,
    {
      providerID: "opencode",
    }
  );

  return async () => {
    await commands?.dispose();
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
