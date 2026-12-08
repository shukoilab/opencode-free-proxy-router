import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import plugin, { activate, type ModelRequest, makeHook } from "../src/index.js";
import { TARGET_HEADER } from "../src/relay.js";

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
    makeHook(() => null)(req);
    expect(req.baseURL).toBe("https://opencode.ai/inference/openai/v1");
    expect(req.headers[TARGET_HEADER]).toBeUndefined();
  });

  it("is a no-op when baseURL is missing", () => {
    const req = makeReq({ baseURL: undefined });
    makeHook(() => "http://127.0.0.1:1")(req);
    expect(req.baseURL).toBeUndefined();
  });

  it("is a no-op for a paid (non -free) model", () => {
    const req = makeReq({ model: { id: "kimi-k3.1-pro" } });
    makeHook(() => "http://127.0.0.1:1")(req);
    expect(req.baseURL).toBe("https://opencode.ai/inference/openai/v1");
    expect(req.headers[TARGET_HEADER]).toBeUndefined();
  });

  it("is a no-op when model is absent", () => {
    const req = makeReq({ model: undefined });
    makeHook(() => "http://127.0.0.1:1")(req);
    expect(req.baseURL).toBe("https://opencode.ai/inference/openai/v1");
  });

  it("routes a -free model to the bridge and records the original target", () => {
    const req = makeReq({ model: { id: "iceman-free" }, baseURL: "https://api.h/v1/" });
    makeHook(() => "http://127.0.0.1:9999")(req);
    expect(req.baseURL).toBe("http://127.0.0.1:9999");
    expect(req.headers[TARGET_HEADER]).toBe("https://api.h/v1");
  });
});

describe("activate", () => {
  it("starts the bridge and registers a provider-scoped model.request hook", async () => {
    let registered: { name: string; options: { providerID: string } } | null = null;
    const dispose = vi.fn();
    const ctx = {
      session: {
        hook: async (name: string, _cb: unknown, options: { providerID: string }) => {
          registered = { name, options };
          return { dispose };
        },
      },
    } as never;

    const cleanup = await activate(ctx, {
      httpProxy: "http://p:1",
      maxRetries: 1,
      backoffMs: 0,
      maxBackoffMs: 0,
    });
    expect(registered).toEqual({ name: "model.request", options: { providerID: "opencode" } });
    await cleanup();
    expect(dispose).toHaveBeenCalledOnce();
  });
});

describe("default setup", () => {
  const saved = { ...process.env };
  let tmpXdg: string;

  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    delete process.env.OPENCODE_FREE_HTTP_PROXY;
    // Isolate config resolution + bootstrap from the real home directory and the repo's config.json.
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
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining("NONAKTIF"));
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
    expect(dispose).toHaveBeenCalledOnce();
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
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining("dibuatkan file config"));
    spy.mockRestore();
    await cleanup();
  });

  it("has the expected plugin id", () => {
    expect(plugin.id).toBe("free-proxy-router");
  });
});
