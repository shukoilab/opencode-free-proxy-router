import { describe, expect, it, vi } from "vitest";
import { formatBaseURL, type RelayHandler, startBridge } from "../src/bridge.js";
import type { Config } from "../src/config.js";

const cfg: Config = {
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
};

describe("formatBaseURL", () => {
  it("formats a loopback URL with no trailing slash", () => {
    expect(formatBaseURL(4321)).toBe("http://127.0.0.1:4321");
  });
});

describe("startBridge", () => {
  it("binds a loopback port and returns a closeable base URL", async () => {
    const handler: RelayHandler = async (_req, res) => {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("pong");
    };
    const { baseURL, close } = await startBridge(cfg, undefined, undefined, handler);
    expect(baseURL).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);

    const r = await fetch(`${baseURL}/anything`);
    expect(r.status).toBe(200);
    expect(await r.text()).toBe("pong");

    close();
  });

  it("passes the request through to the handler and forwards method + url", async () => {
    const seen: Array<{ method?: string; url?: string }> = [];
    const handler: RelayHandler = async (req, res) => {
      seen.push({ method: req.method, url: req.url });
      res.end("ok");
    };
    const { baseURL, close } = await startBridge(cfg, undefined, undefined, handler);
    await fetch(`${baseURL}/path?q=1`, { method: "GET" });
    expect(seen[0]).toEqual({ method: "GET", url: "/path?q=1" });
    close();
  });

  it("uses the real relay handler by default (no handler argument)", async () => {
    // No target header → real relay returns a 502 proxy_no_target response.
    const { baseURL, close } = await startBridge(cfg);
    const r = await fetch(`${baseURL}/chat`, { method: "POST" });
    const body = await r.text();
    expect(r.status).toBe(502);
    expect(body).toContain("proxy_no_target");
    close();
  });

  it("rejects when the socket emits an error (EADDRINUSE)", async () => {
    // Bind twice on an explicit port to force EADDRINUSE on the second bind via a crafted failure:
    // we simulate by stubbing http.createServer's listen to emit an error.
    const http = await import("node:http");
    const spy = vi.spyOn(http.default, "createServer").mockImplementationOnce((() => {
      const fake: Record<string, unknown> = {};
      fake.once = (event: string, cb: (err: Error) => void) => {
        if (event === "error") queueMicrotask(() => cb(new Error("EADDRINUSE")));
        return fake;
      };
      fake.listen = () => fake;
      return fake;
    }) as unknown as typeof http.default.createServer);

    await expect(startBridge(cfg, undefined, undefined, async () => {})).rejects.toThrow(
      "EADDRINUSE"
    );
    spy.mockRestore();
  });

  it("rejects when the bound address cannot be read (string/empty address)", async () => {
    const http = await import("node:http");
    const spy = vi.spyOn(http.default, "createServer").mockImplementationOnce((() => {
      const fake: Record<string, unknown> = {};
      fake.once = () => fake;
      fake.close = () => fake;
      fake.listen = (_port: number, _host: string, cb: () => void) => {
        queueMicrotask(cb);
        return fake;
      };
      fake.address = () => "";
      return fake;
    }) as unknown as typeof http.default.createServer);

    await expect(startBridge(cfg, undefined, undefined, async () => {})).rejects.toThrow(
      /loopback bridge port/
    );
    spy.mockRestore();
  });
});
