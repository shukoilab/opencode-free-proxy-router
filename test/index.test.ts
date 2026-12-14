import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The default clean-limit runner imports the real script, which opens databases; stub it for the wiring test.
vi.mock("../scripts/clean-limit.js", () => ({
  runCleanLimit: () => ({ outcomes: [], fallback: null }),
}));

import type { Config } from "../src/config.js";
import plugin, {
  activate,
  type ModelRequest,
  makeHook,
  makeLimitObserver,
  makeRetryHook,
  type PluginCommand,
  type PluginCtx,
  type RetryContext,
  registerCommands,
} from "../src/index.js";
import { createLimitStore, DEFAULT_TTL_MS, type LimitStore } from "../src/limit.js";
import { TARGET_HEADER } from "../src/relay.js";

/** A memory-only store whose clock is pinned to `t`. */
function storeAt(t: number, locked: boolean): LimitStore {
  const s = createLimitStore("", () => t);
  if (locked) s.lock(60_000, t);
  return s;
}

function makeReq(over: Partial<ModelRequest> = {}): ModelRequest {
  return {
    baseURL: "https://opencode.ai/inference/openai/v1",
    headers: {},
    model: { id: "x-free" },
    ...over,
  };
}

describe("makeHook", () => {
  it("is a no-op when no bridge URL is available", () => {
    const req = makeReq();
    makeHook(() => null, storeAt(0, true))(req);
    expect(req.baseURL).toBe("https://opencode.ai/inference/openai/v1");
    expect(req.headers[TARGET_HEADER]).toBeUndefined();
  });

  it("is a no-op when baseURL is missing", () => {
    const req = makeReq({ baseURL: undefined });
    makeHook(() => "http://127.0.0.1:1", storeAt(0, true))(req);
    expect(req.baseURL).toBeUndefined();
  });

  it("is a no-op for a paid (non -free) model", () => {
    const req = makeReq({ model: { id: "kimi-k3.1-pro" } });
    makeHook(() => "http://127.0.0.1:1", storeAt(0, true))(req);
    expect(req.baseURL).toBe("https://opencode.ai/inference/openai/v1");
    expect(req.headers[TARGET_HEADER]).toBeUndefined();
  });

  it("is a no-op when model is absent", () => {
    const req = makeReq({ model: undefined });
    makeHook(() => "http://127.0.0.1:1", storeAt(0, true))(req);
    expect(req.baseURL).toBe("https://opencode.ai/inference/openai/v1");
  });

  it("goes DIRECT (no proxy) when no lock is held", () => {
    const req = makeReq({ model: { id: "iceman-free" } });
    makeHook(() => "http://127.0.0.1:9999", storeAt(0, false))(req);
    expect(req.baseURL).toBe("https://opencode.ai/inference/openai/v1");
    expect(req.headers[TARGET_HEADER]).toBeUndefined();
  });

  it("clears an expired lock and goes direct", () => {
    const t = Date.now();
    const store = createLimitStore("", () => t);
    store.lock(1000, t - 5000); // expired long ago
    const req = makeReq({ model: { id: "iceman-free" } });
    makeHook(
      () => "http://127.0.0.1:9999",
      store,
      () => t
    )(req);
    expect(req.baseURL).toBe("https://opencode.ai/inference/openai/v1");
    expect(store.snapshot().resetAt).toBeNull();
  });

  it("routes to the bridge and records the original target WHILE locked", () => {
    const req = makeReq({ model: { id: "iceman-free" }, baseURL: "https://api.h/v1/" });
    makeHook(
      () => "http://127.0.0.1:9999",
      storeAt(0, true),
      () => 0
    )(req);
    expect(req.baseURL).toBe("http://127.0.0.1:9999");
    expect(req.headers[TARGET_HEADER]).toBe("https://api.h/v1");
  });

  it("routes an unlocked free model to the bridge when alwaysOnProxy is true", () => {
    const req = makeReq({ model: { id: "iceman-free" }, baseURL: "https://api.h/v1/" });
    makeHook(
      () => "http://127.0.0.1:9999",
      storeAt(0, false),
      () => 0,
      true
    )(req);
    expect(req.baseURL).toBe("http://127.0.0.1:9999");
    expect(req.headers[TARGET_HEADER]).toBe("https://api.h/v1");
  });

  it("still leaves paid models direct when alwaysOnProxy is true", () => {
    const req = makeReq({ model: { id: "kimi-k3.1-pro" } });
    makeHook(
      () => "http://127.0.0.1:9999",
      storeAt(0, false),
      () => 0,
      true
    )(req);
    expect(req.baseURL).toBe("https://opencode.ai/inference/openai/v1");
    expect(req.headers[TARGET_HEADER]).toBeUndefined();
  });
});

describe("makeRetryHook", () => {
  const retryCtx = (over: Partial<RetryContext> = {}): RetryContext => ({
    attempt: 1,
    error: { status: 429 },
    ...over,
  });

  it("ignores non-limit errors (leaves decision untouched)", () => {
    const store = storeAt(0, false);
    const ctx = retryCtx({ error: { status: 500 } });
    makeRetryHook(store, () => 0)(ctx);
    expect(store.snapshot().resetAt).toBeNull();
    expect(ctx.decision).toBeUndefined();
  });

  it("handles a missing error status/body without throwing", () => {
    const store = storeAt(0, false);
    const ctx = retryCtx({ error: {} });
    makeRetryHook(store, () => 0)(ctx);
    expect(store.snapshot().resetAt).toBeNull();
    expect(ctx.decision).toBeUndefined();
  });

  it("locks and forces a retry on a 429", () => {
    const store = storeAt(1000, false);
    const ctx = retryCtx();
    makeRetryHook(store, () => 1000)(ctx);
    expect(store.isLocked(1000)).toBe(true);
    expect(ctx.decision).toEqual({ retry: true, delay: 0 });
  });

  it("records the reset without forcing a retry when alwaysOnProxy is true", () => {
    const store = storeAt(1000, false);
    store.setProxyIndex(2);
    const ctx = retryCtx();
    makeRetryHook(store, () => 1000, true)(ctx);
    expect(store.isLocked(1000)).toBe(true);
    expect(store.proxyIndex()).toBe(2); // hunt state preserved
    expect(ctx.decision).toBeUndefined(); // relay already owns retries
  });

  it("detects the FreeUsageLimitError body even without a 429 status", () => {
    const store = storeAt(1000, false);
    const ctx = retryCtx({
      error: { status: 402, response: { body: '{"error":"FreeUsageLimitError"}' } },
    });
    makeRetryHook(store, () => 1000)(ctx);
    expect(store.isLocked(1000)).toBe(true);
    expect(ctx.decision).toEqual({ retry: true, delay: 0 });
  });

  it("stops forcing a retry after the attempt budget (lets opencode surface it)", () => {
    const store = storeAt(1000, false);
    const ctx = retryCtx({ attempt: 99 });
    makeRetryHook(store, () => 1000)(ctx);
    expect(store.isLocked(1000)).toBe(true); // still locks
    expect(ctx.decision).toBeUndefined(); // but no more forced retries
  });

  it("does NOT force a retry when the lock is already held (proxy path also limited)", () => {
    // Already locked means the request was routed through the proxy, which is also limited.
    // Forcing another round is futile; leave opencode's own decision untouched.
    const store = storeAt(1000, true);
    const before = store.snapshot().resetAt;
    const ctx = retryCtx({ attempt: 1 });
    makeRetryHook(store, () => 1000)(ctx);
    expect(ctx.decision).toBeUndefined();
    expect(store.snapshot().resetAt).toBe(before); // lock not re-windowed
  });

  it("locks for the reset opencode parsed (retryAfterMs) instead of the default TTL", () => {
    const store = storeAt(1000, false);
    const ctx = retryCtx({ error: { status: 429, retryAfterMs: 90_000 } });
    makeRetryHook(store, () => 1000)(ctx);
    expect(store.snapshot().resetAt).toBe(91_000);
  });
});

describe("activate", () => {
  it("registers both model.request and retry hooks, then disposes both", async () => {
    const registered: string[] = [];
    const dispose = vi.fn();
    const ctx: PluginCtx = {
      session: {
        hook: async (name) => {
          registered.push(name);
          return { dispose };
        },
      },
    };

    const cleanup = await activate(
      ctx,
      {
        httpProxy: "http://p:1",
        httpProxies: ["http://p:1"],
        maxRetries: 1,
        backoffMs: 0,
        maxBackoffMs: 0,
        fallbackUrl: "",
        fallbackModel: "",
        fallbackApiKey: "",
        rankingUrl: "",
        alwaysOnProxy: false,
        proxyError: "",
      },
      storeAt(0, false)
    );
    expect(registered).toEqual(["model.request", "retry"]);
    await cleanup();
    expect(dispose).toHaveBeenCalledTimes(2);
  });

  it("registers both hooks in normal always-on mode", async () => {
    const registered: string[] = [];
    const ctx: PluginCtx = {
      session: {
        hook: async (name) => {
          registered.push(name);
          return { dispose: vi.fn() };
        },
      },
    };
    const cleanup = await activate(
      ctx,
      {
        httpProxy: "http://p:1",
        httpProxies: ["http://p:1"],
        maxRetries: 1,
        backoffMs: 0,
        maxBackoffMs: 0,
        fallbackUrl: "",
        fallbackModel: "",
        fallbackApiKey: "",
        rankingUrl: "",
        alwaysOnProxy: true,
        proxyError: "",
      },
      storeAt(0, false)
    );
    expect(registered).toEqual(["model.request", "retry"]);
    await cleanup();
  });

  it("fails closed with a 503 bridge when alwaysOnProxy has no proxy", async () => {
    const hooks: Record<string, (value: never) => void> = {};
    const dispose = vi.fn();
    const ctx: PluginCtx = {
      session: {
        hook: async (name, fn) => {
          hooks[name] = fn as (value: never) => void;
          return { dispose };
        },
      },
    };
    const cleanup = await activate(
      ctx,
      {
        httpProxy: "",
        httpProxies: [],
        maxRetries: 1,
        backoffMs: 0,
        maxBackoffMs: 0,
        fallbackUrl: "",
        fallbackModel: "",
        fallbackApiKey: "",
        rankingUrl: "",
        alwaysOnProxy: true,
        proxyError: "no proxy",
      },
      storeAt(0, false)
    );
    expect(Object.keys(hooks)).toEqual(["model.request"]);
    const req = makeReq({ model: { id: "x-free" } });
    hooks["model.request"](req as never);
    expect(req.baseURL).toMatch(/^http:\/\/127\.0\.0\.1:/);
    const response = await fetch(req.baseURL as string, { method: "POST" });
    expect(response.status).toBe(503);
    expect(await response.text()).toContain("proxy_unconfigured");
    await cleanup();
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it("locks the store when a proxied request hits the limit (onLimit wiring)", async () => {
    const t = 1000;
    const store = createLimitStore("", () => t);
    const observe = makeLimitObserver(store, () => t);
    observe(3_600_000); // as relay would on a 429 with retry-after=3600
    expect(store.isLocked(t)).toBe(true);
    expect(store.snapshot().resetAt).toBe(t + 3_600_000);
  });

  it("falls back to the default TTL when retry-after is absent", () => {
    const t = 1000;
    const store = createLimitStore("", () => t);
    makeLimitObserver(store, () => t)(null);
    expect(store.snapshot().resetAt).toBe(t + DEFAULT_TTL_MS);
  });
});

describe("default setup", () => {
  const saved = { ...process.env };
  let tmpXdg: string;

  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    delete process.env.OPENCODE_FREE_HTTP_PROXY;
    // Isolate config resolution + bootstrap from the real home directory.
    tmpXdg = mkdtempSync(join(tmpdir(), "fpr-test-"));
    process.env.XDG_CONFIG_HOME = tmpXdg;
  });
  afterEach(() => {
    process.env = { ...saved };
    rmSync(tmpXdg, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it("falls back to a no-op cleanup when config is invalid (never crashes)", async () => {
    // A non-http proxy scheme via env (env wins over the file) forces requireProxyUrl to reject.
    process.env.OPENCODE_FREE_HTTP_PROXY = "ftp://bad:21";
    const ctx = {
      session: {
        hook: async () => ({ dispose: async () => {} }),
      },
    } as never;

    const cleanup = await plugin.setup(ctx);
    expect(typeof cleanup).toBe("function");
    await expect(cleanup()).resolves.toBeUndefined();
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining("INACTIVE"));
  });

  it("activates and disposes when a valid proxy is configured via env", async () => {
    process.env.OPENCODE_FREE_HTTP_PROXY = "http://127.0.0.1:1";
    const dispose = vi.fn();
    const ctx = {
      session: {
        hook: async () => ({ dispose }),
      },
    } as never;

    const cleanup = await plugin.setup(ctx);
    await cleanup();
    expect(dispose).toHaveBeenCalledTimes(2);
  });

  it("logs the bootstrap message when it creates the config file on first run", async () => {
    process.env.OPENCODE_FREE_HTTP_PROXY = "http://127.0.0.1:1";
    const ctx = { session: { hook: async () => ({ dispose: async () => {} }) } } as never;
    // Simulate a first install: bootstrap reports it wrote a file to the config dir.
    const config = await import("../src/config.js");
    const spy = vi
      .spyOn(config, "bootstrapConfigFile")
      .mockReturnValue(join(tmpXdg, "opencode", "free-proxy-router.json"));
    const cleanup = await plugin.setup(ctx);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining("created config file"));
    spy.mockRestore();
    await cleanup();
  });

  it("has the expected plugin id", () => {
    expect(plugin.id).toBe("free-proxy-router");
  });
});

describe("registerCommands", () => {
  const cfg: Config = {
    httpProxy: "http://user:pass@proxy.example:8888",
    httpProxies: ["http://user:pass@proxy.example:8888"],
    maxRetries: 15,
    backoffMs: 0,
    maxBackoffMs: 0,
    fallbackUrl: "https://api.kilo.ai/api/gateway",
    fallbackModel: "auto",
    fallbackApiKey: "sk-secret",
    rankingUrl: "",
    alwaysOnProxy: false,
    proxyError: "",
  };

  /** Fake ctx that records registered commands and the synthetic messages they post. */
  function commandCtx() {
    const added: PluginCommand[] = [];
    const messages: Array<{ sessionID: string; text: string }> = [];
    const dispose = vi.fn();
    const ctx: PluginCtx = {
      session: {
        hook: async () => ({ dispose: async () => {} }),
        synthetic: async (input) => {
          messages.push(input);
          return {};
        },
      },
      command: {
        transform: async (callback) => {
          callback({ add: (definition) => added.push(definition) });
          return { dispose };
        },
      },
    };
    return { ctx, added, messages, dispose };
  }

  it("returns null when the server has no command registry", async () => {
    const ctx: PluginCtx = { session: { hook: async () => ({ dispose: async () => {} }) } };
    expect(await registerCommands(ctx, cfg, storeAt(0, false), () => null)).toBeNull();
  });

  it("returns null when the server cannot post synthetic messages", async () => {
    const ctx: PluginCtx = {
      session: { hook: async () => ({ dispose: async () => {} }) },
      command: { transform: async () => ({ dispose: async () => {} }) },
    };
    expect(await registerCommands(ctx, cfg, storeAt(0, false), () => null)).toBeNull();
  });

  it("registers both commands and the status report redacts credentials", async () => {
    const { ctx, added, messages } = commandCtx();
    const store = storeAt(1_000, true);
    await registerCommands(
      ctx,
      cfg,
      store,
      () => "http://127.0.0.1:9999",
      () => 1_000
    );
    expect(added.map((c) => c.name)).toEqual(["fpr-status", "fpr-reset-lock", "fpr-clean-limit"]);

    await added[0].execute({ sessionID: "ses_x" });
    const text = messages[0].text;
    expect(text).toContain("bridge: http://127.0.0.1:9999");
    expect(text).toContain("proxy: proxy.example:8888 (pool 1) alwaysOn=false");
    expect(text).toContain("fallback: api.kilo.ai model=auto");
    expect(text).not.toContain("pass");
    expect(text).not.toContain("sk-secret");
  });

  it("reports a missing bridge and empty fallback", async () => {
    const { ctx, added, messages } = commandCtx();
    await registerCommands(ctx, { ...cfg, fallbackUrl: "" }, storeAt(0, false), () => null);
    await added[0].execute({ sessionID: "ses_x" });
    expect(messages[0].text).toContain("bridge: not running");
    expect(messages[0].text).toContain("fallback: (none)");
    expect(messages[0].text).toContain("lock: none");
  });

  it("marks unparseable URLs and an unset fallback model", async () => {
    const { ctx, added, messages } = commandCtx();
    await registerCommands(
      ctx,
      { ...cfg, httpProxy: "not a url", fallbackModel: "" },
      storeAt(0, false),
      () => null
    );
    await added[0].execute({ sessionID: "ses_x" });
    expect(messages[0].text).toContain("proxy: <invalid>");
    expect(messages[0].text).toContain("model=(unset)");
    expect(messages[0].text).toContain("lock file: (memory only)");
  });

  it("clears an active lock and says when it would have reset", async () => {
    const { ctx, added, messages } = commandCtx();
    const store = storeAt(1_000, true); // lock(60_000) => resets at 61_000
    await registerCommands(
      ctx,
      cfg,
      store,
      () => null,
      () => 1_000
    );
    await added[1].execute({ sessionID: "ses_x" });
    expect(store.isLocked(1_000)).toBe(false);
    expect(messages[0].text).toContain("Lock cleared");
  });

  it("says there was no lock when nothing was locked", async () => {
    const { ctx, added, messages } = commandCtx();
    await registerCommands(ctx, cfg, storeAt(0, false), () => null);
    await added[1].execute({ sessionID: "ses_x" });
    expect(messages[0].text).toContain("No active lock");
  });

  it("uses the built-in clean-limit runner when none is injected", async () => {
    const { ctx, added, messages } = commandCtx();
    await activate(ctx, cfg, storeAt(0, false));
    await added[2].execute({ sessionID: "ses_x" });
    expect(messages[0].text).toContain("No opencode database found");
  });

  it("disposes the commands in the fail-closed always-on branch", async () => {
    const { ctx, dispose } = commandCtx();
    const cleanup = await activate(
      ctx,
      { ...cfg, alwaysOnProxy: true, httpProxies: [] },
      storeAt(0, false)
    );
    await cleanup();
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it("sidesteps the API and model for /fpr-clean-limit: reports outcomes and clears the cooldown", async () => {
    const { ctx, added, messages } = commandCtx();
    const store = storeAt(0, false);
    store.blockFallback(600_000);
    const clean = vi.fn(async () => ({
      outcomes: [
        { dbPath: "/tmp/a.db", cleared: 3, idleReset: 1, skipped: 2, backup: "/tmp/a.db.bak" },
        { dbPath: "/tmp/b.db", error: "locked" },
        { dbPath: "/tmp/c.db", cleared: 0, idleReset: 0 },
      ],
      fallback: { path: "/tmp/lock" },
    }));
    await registerCommands(
      ctx,
      cfg,
      store,
      () => null,
      () => 0,
      clean
    );
    await added[2].execute({ sessionID: "ses_x" });
    expect(clean).toHaveBeenCalledTimes(1);
    expect(store.snapshot().fallbackBlockedUntil).toBeNull();
    expect(messages[0].text).toContain("/tmp/a.db: cleared=3 idle_reset=1 skipped=2");
    expect(messages[0].text).toContain("/tmp/b.db: ERROR locked");
    expect(messages[0].text).toContain("/tmp/c.db: cleared=0 idle_reset=0");
    expect(messages[0].text).toContain("fallback cooldown: cleared");
  });

  it("reports a clean run with no database and a thrown runner", async () => {
    const { ctx, added, messages } = commandCtx();
    await registerCommands(
      ctx,
      cfg,
      storeAt(0, false),
      () => null,
      () => 0,
      async () => ({
        outcomes: [],
        fallback: null,
      })
    );
    await added[2].execute({ sessionID: "ses_x" });
    expect(messages[0].text).toContain("No opencode database found");

    const failing = commandCtx();
    await registerCommands(
      failing.ctx,
      cfg,
      storeAt(0, false),
      () => null,
      () => 0,
      async () => {
        throw new Error("sqlite missing");
      }
    );
    await failing.added[2].execute({ sessionID: "ses_y" });
    expect(failing.messages[0].text).toContain("clean-limit failed: Error: sqlite missing");
  });

  it("activate registers the commands and disposes them on cleanup", async () => {
    const { ctx, added, dispose } = commandCtx();
    const cleanup = await activate(ctx, cfg, storeAt(0, false));
    expect(added.map((c) => c.name)).toEqual(["fpr-status", "fpr-reset-lock", "fpr-clean-limit"]);
    await added[0].execute({ sessionID: "ses_y" });
    await cleanup();
    expect(dispose).toHaveBeenCalledTimes(1);
  });
});
