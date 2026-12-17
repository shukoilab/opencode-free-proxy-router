import type { IncomingMessage, ServerResponse } from "node:http";
import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createLimitStore } from "../src/limit.js";
import { clearRankerCache } from "../src/ranker.js";
import {
  backoff,
  buildFallbackRequest,
  type FetchFn,
  forwardableHeaders,
  proxyFetch,
  readBody,
  relay,
  relayableResponseHeaders,
  resolveUpstream,
  TARGET_HEADER,
} from "../src/relay.js";

const policy = { httpProxy: "http://p:1", maxRetries: 2, backoffMs: 0, maxBackoffMs: 0 };

/** A fetch double that returns each response in order, then repeats the last. */
function fakeFetch(responses: Array<(init: RequestInit) => Promise<Response>>): {
  fn: FetchFn;
  calls: RequestInit[];
} {
  const calls: RequestInit[] = [];
  let i = 0;
  const fn: FetchFn = async (_url, init) => {
    calls.push(init);
    const r = responses[Math.min(i, responses.length - 1)];
    i++;
    return r(init);
  };
  return { fn, calls };
}

const json = (status: number, body = "{}") =>
  new Response(body, { status, headers: { "content-type": "application/json" } });

describe("backoff", () => {
  afterEach(() => vi.restoreAllMocks());

  it("grows exponentially with attempt", () => {
    vi.spyOn(Math, "random").mockReturnValue(0);
    const cfg = { backoffMs: 100, maxBackoffMs: 10000 };
    expect(backoff(0, cfg)).toBe(100);
    expect(backoff(1, cfg)).toBe(200);
    expect(backoff(3, cfg)).toBe(800);
  });

  it("caps at maxBackoffMs", () => {
    vi.spyOn(Math, "random").mockReturnValue(0);
    expect(backoff(20, { backoffMs: 100, maxBackoffMs: 500 })).toBe(500);
  });

  it("adds bounded jitter (0-249ms)", () => {
    vi.spyOn(Math, "random").mockReturnValue(0.999);
    const d = backoff(0, { backoffMs: 0, maxBackoffMs: 1000 });
    expect(d).toBeGreaterThanOrEqual(0);
    expect(d).toBeLessThan(250);
  });
});

describe("forwardableHeaders", () => {
  it("drops hop-by-hop and the internal target header", () => {
    const out = forwardableHeaders({
      host: "x",
      connection: "keep-alive",
      "content-length": "10",
      "transfer-encoding": "chunked",
      [TARGET_HEADER]: "http://up",
      "content-type": "application/json",
      authorization: "Bearer abc",
    });
    expect(out).toEqual({ "content-type": "application/json", authorization: "Bearer abc" });
  });

  it("joins array header values with a comma", () => {
    const out = forwardableHeaders({ "x-multi": ["a", "b"] as unknown as string });
    expect(out["x-multi"]).toBe("a, b");
  });

  it("skips undefined values", () => {
    const out = forwardableHeaders({ "x-undefined": undefined, accept: "*/*" });
    expect(out).toEqual({ accept: "*/*" });
  });
});

describe("relayableResponseHeaders", () => {
  it("strips content-encoding and content-length", () => {
    const h = new Headers({ "content-encoding": "gzip", "content-length": "42", "x-ok": "1" });
    expect(relayableResponseHeaders(h)).toEqual({ "x-ok": "1" });
  });
});

describe("resolveUpstream", () => {
  it("returns null when the target header is missing", () => {
    expect(resolveUpstream(undefined, "/chat")).toBeNull();
  });

  it("returns null when the target is not a URL", () => {
    expect(resolveUpstream("not a url", "/chat")).toBeNull();
  });

  it("joins the target base path with the inbound path and query", () => {
    const url = resolveUpstream("https://api.h/v1", "/chat?x=1");
    expect(url).toBe("https://api.h/v1/chat?x=1");
  });

  it("strips trailing slashes from the target base path", () => {
    expect(resolveUpstream("https://api.h/v1///", "/models")).toBe("https://api.h/v1/models");
  });

  it("preserves port and protocol", () => {
    expect(resolveUpstream("http://api.h:8080", "/x")).toBe("http://api.h:8080/x");
  });
});

describe("proxyFetch", () => {
  it("returns a non-retryable response on the first call", async () => {
    const { fn, calls } = fakeFetch([async () => json(200)]);
    const r = await proxyFetch(
      "http://u",
      { method: "POST", headers: {} },
      policy,
      new AbortController().signal,
      fn
    );
    expect(r.status).toBe(200);
    expect(calls).toHaveLength(1);
  });

  it("sends connection: close and keepalive: false on every attempt", async () => {
    const { fn, calls } = fakeFetch([async () => json(200)]);
    await proxyFetch(
      "http://u",
      { method: "POST", headers: { a: "b" } },
      policy,
      new AbortController().signal,
      fn
    );
    expect((calls[0].headers as Record<string, string>).connection).toBe("close");
    expect(calls[0].keepalive).toBe(false);
    expect((calls[0] as RequestInit & { proxy?: string }).proxy).toBe("http://p:1");
  });

  it("renders a unique {timestamp} proxy URL on every attempt (fresh exit IP)", async () => {
    const templated = { ...policy, httpProxy: "http://session-{timestamp}:p@h:1" };
    const { fn, calls } = fakeFetch([async () => json(429), async () => json(200)]);
    await proxyFetch(
      "http://u",
      { method: "POST", headers: {} },
      templated,
      new AbortController().signal,
      fn
    );
    const proxies = calls.map((c) => (c as RequestInit & { proxy?: string }).proxy ?? "");
    expect(proxies).toHaveLength(2);
    expect(proxies[0]).toMatch(/^http:\/\/session-\d+:p@h:1$/);
    expect(proxies[0]).not.toContain("{timestamp}");
    expect(proxies[0]).not.toBe(proxies[1]);
  });

  // Regression: a fallback used to short-circuit the single-URL pool after one 429, so a rotating proxy
  // entry that hands out a fresh exit IP per connection was tried exactly once and every later turn lost.
  it("keeps hunting a single-URL pool on 429 even when a fallback is configured", async () => {
    const { fn, calls } = fakeFetch([async () => json(429), async () => json(200)]);
    const r = await proxyFetch(
      "http://u",
      { method: "POST", headers: {} },
      { ...policy, fallbackUrl: "https://fb.h/v1", fallbackModel: "m" },
      new AbortController().signal,
      fn
    );
    expect(r.status).toBe(200);
    expect(calls).toHaveLength(2);
  });

  it("gives up on a single-URL pool only after the retry budget is spent", async () => {
    const { fn, calls } = fakeFetch([async () => json(429)]);
    const r = await proxyFetch(
      "http://u",
      { method: "POST", headers: {} },
      { ...policy, fallbackUrl: "https://fb.h/v1", fallbackModel: "m" },
      new AbortController().signal,
      fn
    );
    expect(r.status).toBe(429);
    expect(calls).toHaveLength(policy.maxRetries + 1);
  });

  it("hunts across the proxy pool: each attempt uses the next entry", async () => {
    const pool = {
      ...policy,
      httpProxies: ["http://p1:1", "http://p2:2"],
    };
    const { fn, calls } = fakeFetch([async () => json(429), async () => json(200)]);
    const r = await proxyFetch(
      "http://u",
      { method: "POST", headers: {} },
      pool,
      new AbortController().signal,
      fn
    );
    expect(r.status).toBe(200);
    expect(calls.map((c) => (c as RequestInit & { proxy?: string }).proxy)).toEqual([
      "http://p1:1",
      "http://p2:2",
    ]);
  });

  it("keeps hunting through the pool on a fallback-configured 429", async () => {
    const pool = {
      ...policy,
      httpProxies: ["http://p1:1", "http://p2:2"],
      fallbackUrl: "https://fb.h/v1",
      fallbackModel: "m",
    };
    const { fn, calls } = fakeFetch([async () => json(429)]);
    const r = await proxyFetch(
      "http://u",
      { method: "POST", headers: {} },
      pool,
      new AbortController().signal,
      fn
    );
    expect(r.status).toBe(429);
    expect(calls).toHaveLength(policy.maxRetries + 1); // all entries tried, then give up
    expect((calls[0] as RequestInit & { proxy?: string }).proxy).toBe("http://p1:1");
    expect((calls[1] as RequestInit & { proxy?: string }).proxy).toBe("http://p2:2");
  });

  it("starts from the persisted proxy cursor and saves the working entry", async () => {
    const store = createLimitStore("", () => 0);
    store.lock(60_000, 0);
    store.setProxyIndex(1);
    const pool = { ...policy, httpProxies: ["http://p1:1", "http://p2:2"] };
    const { fn, calls } = fakeFetch([async () => json(200)]);
    await proxyFetch(
      "http://u",
      { method: "POST", headers: {} },
      pool,
      new AbortController().signal,
      fn,
      store
    );
    expect((calls[0] as RequestInit & { proxy?: string }).proxy).toBe("http://p2:2");
    expect(store.proxyIndex()).toBe(1);
  });

  it("advances the persisted cursor after a limited proxy", async () => {
    const store = createLimitStore("", () => 0);
    store.lock(60_000, 0);
    const pool = { ...policy, httpProxies: ["http://p1:1", "http://p2:2"] };
    const { fn, calls } = fakeFetch([async () => json(429), async () => json(200)]);
    await proxyFetch(
      "http://u",
      { method: "POST", headers: {} },
      pool,
      new AbortController().signal,
      fn,
      store
    );
    expect(calls.map((c) => (c as RequestInit & { proxy?: string }).proxy)).toEqual([
      "http://p1:1",
      "http://p2:2",
    ]);
    expect(store.proxyIndex()).toBe(1);
  });

  it("advances the persisted cursor after a transport error", async () => {
    const store = createLimitStore("", () => 0);
    store.lock(60_000, 0);
    const pool = { ...policy, httpProxies: ["http://p1:1", "http://p2:2"] };
    const { fn, calls } = fakeFetch([
      async () => {
        throw new Error("ECONNREFUSED");
      },
      async () => json(200),
    ]);
    await proxyFetch(
      "http://u",
      { method: "POST", headers: {} },
      pool,
      new AbortController().signal,
      fn,
      store
    );
    expect(calls.map((c) => (c as RequestInit & { proxy?: string }).proxy)).toEqual([
      "http://p1:1",
      "http://p2:2",
    ]);
    expect(store.proxyIndex()).toBe(1);
  });

  it("retries a 429 immediately (no backoff) and succeeds", async () => {
    const { fn, calls } = fakeFetch([async () => json(429), async () => json(200)]);
    const r = await proxyFetch(
      "http://u",
      { method: "POST", headers: {} },
      policy,
      new AbortController().signal,
      fn
    );
    expect(r.status).toBe(200);
    expect(calls).toHaveLength(2);
  });

  it("returns the last 429 when the retry budget is exhausted", async () => {
    const { fn, calls } = fakeFetch([async () => json(429)]);
    const r = await proxyFetch(
      "http://u",
      { method: "POST", headers: {} },
      policy,
      new AbortController().signal,
      fn
    );
    expect(r.status).toBe(429);
    expect(calls).toHaveLength(policy.maxRetries + 1);
  });

  it("retries a 503 (with 5xx backoff) then succeeds", async () => {
    const { fn, calls } = fakeFetch([async () => json(503), async () => json(200)]);
    const r = await proxyFetch(
      "http://u",
      { method: "POST", headers: {} },
      policy,
      new AbortController().signal,
      fn
    );
    expect(r.status).toBe(200);
    expect(calls).toHaveLength(2);
  });

  it("retries transport errors then succeeds", async () => {
    const { fn, calls } = fakeFetch([
      async () => {
        throw new Error("ECONNREFUSED");
      },
      async () => json(200),
    ]);
    const r = await proxyFetch(
      "http://u",
      { method: "POST", headers: {} },
      policy,
      new AbortController().signal,
      fn
    );
    expect(r.status).toBe(200);
    expect(calls).toHaveLength(2);
  });

  it("throws the last transport error when all attempts fail", async () => {
    const { fn } = fakeFetch([
      async () => {
        throw new Error("boom");
      },
    ]);
    await expect(
      proxyFetch(
        "http://u",
        { method: "POST", headers: {} },
        policy,
        new AbortController().signal,
        fn
      )
    ).rejects.toThrow("boom");
  });

  it("throws immediately when the signal is already aborted", async () => {
    const ac = new AbortController();
    ac.abort();
    const { fn, calls } = fakeFetch([async () => json(200)]);
    await expect(
      proxyFetch("http://u", { method: "POST", headers: {} }, policy, ac.signal, fn)
    ).rejects.toThrow(/aborted by the client/);
    expect(calls).toHaveLength(0);
  });

  it("throws a non-Error rejection wrapped as an Error", async () => {
    const { fn } = fakeFetch([
      async () => {
        throw "string-error";
      },
    ]);
    await expect(
      proxyFetch(
        "http://u",
        { method: "POST", headers: {} },
        { ...policy, maxRetries: 0 },
        new AbortController().signal,
        fn
      )
    ).rejects.toThrow("string-error");
  });

  it("resolves sleep early when aborted during a 5xx backoff", async () => {
    const ac = new AbortController();
    let calls = 0;
    const fn: FetchFn = async () => {
      calls++;
      // First attempt 503 with a real (non-zero) backoff; abort shortly after sleep starts.
      setTimeout(() => ac.abort(), 20);
      return json(503);
    };
    const slow = { ...policy, backoffMs: 5000, maxBackoffMs: 5000 };
    await expect(
      proxyFetch("http://u", { method: "POST", headers: {} }, slow, ac.signal, fn)
    ).rejects.toThrow(/aborted by the client/);
    expect(calls).toBe(1);
  });

  it("completes a real (non-aborted) backoff sleep then retries", async () => {
    vi.useFakeTimers();
    const ac = new AbortController();
    const { fn, calls } = fakeFetch([async () => json(503), async () => json(200)]);
    const cfg = { ...policy, backoffMs: 10, maxBackoffMs: 10 };
    const p = proxyFetch("http://u", { method: "POST", headers: {} }, cfg, ac.signal, fn);
    await vi.runAllTimersAsync();
    const r = await p;
    expect(r.status).toBe(200);
    expect(calls).toHaveLength(2);
    vi.useRealTimers();
  });

  it("rethrows the transport error immediately when aborted inside catch", async () => {
    const ac = new AbortController();
    const fn: FetchFn = async () => {
      // Abort the signal just before the fetch rejects, so catch() sees signal.aborted true.
      ac.abort();
      throw new Error("net-fail");
    };
    await expect(
      proxyFetch("http://u", { method: "POST", headers: {} }, policy, ac.signal, fn)
    ).rejects.toThrow("net-fail");
  });
});

// ---- helpers to drive `relay` with mock req/res ----

/** Build a minimal IncomingMessage that emits the body via `data`/`end` events like a real stream. */
function mockReq(
  headers: Record<string, string | undefined>,
  body = "",
  method = "POST",
  url = "/chat"
) {
  const chunks = body ? [Buffer.from(body)] : [];
  return {
    headers,
    method,
    url,
    on(event: string, cb: (arg?: unknown) => void) {
      if (event === "data") queueMicrotask(() => chunks.forEach((c) => void cb(c)));
      if (event === "end") queueMicrotask(() => cb());
      return this;
    },
  } as unknown as IncomingMessage;
}

/** Build a mock ServerResponse that records what was written. */
function mockRes() {
  const rec = {
    status: 0,
    headers: {} as Record<string, string>,
    body: "",
    ended: false,
    headersSent: false,
    writableEnded: false,
  };
  const res = {
    get headersSent() {
      return rec.headersSent;
    },
    get writableEnded() {
      return rec.ended;
    },
    writeHead(status: number, headers: Record<string, string>) {
      rec.status = status;
      rec.headers = headers;
      rec.headersSent = true;
      return res;
    },
    write(chunk: Uint8Array) {
      rec.body += Buffer.from(chunk).toString();
      return true;
    },
    end(chunk?: string) {
      if (chunk) rec.body += chunk;
      rec.ended = true;
      return res;
    },
    on() {
      return res;
    },
    off() {
      return res;
    },
  } as unknown as ServerResponse;
  return { res, rec };
}

describe("readBody", () => {
  it("concatenates a multi-chunk body", async () => {
    const req = {
      on(event: string, cb: (arg?: unknown) => void) {
        if (event === "data") {
          queueMicrotask(() => {
            cb(Buffer.from("ab"));
            cb("cd");
          });
        }
        if (event === "end") queueMicrotask(() => cb());
        return this;
      },
    } as unknown as IncomingMessage;
    const body = await readBody(req);
    expect(body.toString()).toBe("abcd");
  });

  it("rejects when the stream errors", async () => {
    const req = {
      on(event: string, cb: (arg?: unknown) => void) {
        if (event === "error") queueMicrotask(() => cb(new Error("stream-fail")));
        return this;
      },
    } as unknown as IncomingMessage;
    await expect(readBody(req)).rejects.toThrow("stream-fail");
  });
});

describe("buildFallbackRequest", () => {
  const fb = { ...policy, fallbackUrl: "https://fb.h/v1/", fallbackModel: "fb/model:free" };
  const body = (o: unknown) => Buffer.from(JSON.stringify(o));

  it("returns null when fallback is disabled", () => {
    expect(buildFallbackRequest("https://u/chat/completions", {}, body({}), policy)).toBeNull();
  });

  it("returns null when the model is missing", () => {
    const cfg = { ...policy, fallbackUrl: "https://fb.h/v1", fallbackModel: "" };
    expect(buildFallbackRequest("https://u/chat/completions", {}, body({}), cfg)).toBeNull();
  });

  it("returns null when auto-selection found no model", () => {
    expect(
      buildFallbackRequest("https://u/chat/completions", {}, body({ model: "x" }), fb, null)
    ).toBeNull();
  });

  it("returns null for a non-chat-completions URL", () => {
    expect(buildFallbackRequest("https://u/v1/models", {}, body({}), fb)).toBeNull();
  });

  it("returns null for an empty body", () => {
    expect(buildFallbackRequest("https://u/chat/completions", {}, Buffer.alloc(0), fb)).toBeNull();
  });

  it("returns null when the body is not JSON", () => {
    expect(
      buildFallbackRequest("https://u/chat/completions", {}, Buffer.from("not-json"), fb)
    ).toBeNull();
  });

  it("returns null when the JSON body is an array", () => {
    expect(buildFallbackRequest("https://u/chat/completions", {}, body([1, 2]), fb)).toBeNull();
  });

  it("returns null when a gzip body cannot be inflated", () => {
    expect(
      buildFallbackRequest(
        "https://u/chat/completions",
        { "content-encoding": "gzip" },
        Buffer.from("broken"),
        fb
      )
    ).toBeNull();
  });

  it("rewrites the model, keeps accept, and joins a trailing slash", () => {
    const out = buildFallbackRequest(
      "https://u/chat/completions?x=1",
      {
        accept: "text/event-stream",
        authorization: "Bearer secret",
        "x-opencode-session": "ses_x",
      },
      body({ model: "old", messages: [] }),
      fb
    );
    expect(out?.url).toBe("https://fb.h/v1/chat/completions");
    expect(JSON.parse(out?.body ?? "{}")).toEqual({ model: "fb/model:free", messages: [] });
    expect(out?.headers).toEqual({
      "content-type": "application/json",
      accept: "text/event-stream",
    });
  });

  it("joins an array-valued accept header", () => {
    const out = buildFallbackRequest(
      "https://u/chat/completions",
      { accept: ["text/event-stream", "application/json"] as unknown as string },
      body({ model: "old" }),
      fb
    );
    expect(out?.headers.accept).toBe("text/event-stream, application/json");
  });

  it("inflates a gzip body and adds the fallback bearer token", () => {
    const gz = gzipSync(Buffer.from(JSON.stringify({ model: "old" })));
    const out = buildFallbackRequest(
      "https://u/chat/completions",
      { "content-encoding": "gzip" },
      gz,
      { ...fb, fallbackApiKey: "fb-key" }
    );
    expect(JSON.parse(out?.body ?? "{}").model).toBe("fb/model:free");
    expect(out?.headers.authorization).toBe("Bearer fb-key");
  });
});

describe("relay", () => {
  it("returns 502 proxy_no_target when the target header is missing", async () => {
    const { res, rec } = mockRes();
    await relay(mockReq({}), res, policy);
    expect(rec.status).toBe(502);
    expect(rec.body).toContain("proxy_no_target");
  });

  it("accepts an array-valued target header (takes the first) and falls back url/method/body", async () => {
    const seen: Array<{ method?: string; url?: string; body?: string }> = [];
    const fetchFn: FetchFn = async (url, init) => {
      seen.push({ url, method: init.method, body: init.body as string | undefined });
      return new Response("ok", { status: 200 });
    };
    const { res } = mockRes();
    // array target header + no req.url + no req.method + empty body
    const req = mockReq(
      { [TARGET_HEADER]: ["https://api.h/v1", "https://other"] as unknown as string },
      "",
      ""
    );
    (req as unknown as { url?: string }).url = undefined;
    (req as unknown as { method?: string }).method = undefined;
    await relay(req, res, policy, fetchFn);
    expect(seen[0].url).toBe("https://api.h/v1/");
    expect(seen[0].method).toBe("POST"); // defaulted
    expect(seen[0].body).toBeUndefined(); // empty body → undefined
  });

  it("streams an upstream response and strips content-encoding", async () => {
    const { res, rec } = mockRes();
    const fetchFn: FetchFn = async () =>
      new Response("hello", { status: 200, headers: { "content-encoding": "gzip", "x-ok": "1" } });
    await relay(mockReq({ [TARGET_HEADER]: "https://api.h/v1" }), res, policy, fetchFn);
    expect(rec.status).toBe(200);
    expect(rec.body).toBe("hello");
    expect(rec.headers["content-encoding"]).toBeUndefined();
    expect(rec.headers["x-ok"]).toBe("1");
  });

  it("ends with no body when the upstream has no body", async () => {
    const { res, rec } = mockRes();
    const fetchFn: FetchFn = async () => new Response(null, { status: 204 });
    await relay(mockReq({ [TARGET_HEADER]: "https://api.h/v1" }, "", "GET"), res, policy, fetchFn);
    expect(rec.status).toBe(204);
    expect(rec.body).toBe("");
  });

  it("forwards the request body to the upstream", async () => {
    const seen: string[] = [];
    const fetchFn: FetchFn = async (_url, init) => {
      seen.push(Buffer.from(init.body as Buffer).toString());
      return new Response("ok", { status: 200 });
    };
    const { res } = mockRes();
    await relay(mockReq({ [TARGET_HEADER]: "https://api.h/v1" }, '{"a":1}'), res, policy, fetchFn);
    expect(seen[0]).toBe('{"a":1}');
  });

  it("serves the turn via the configured fallback when the proxy path is limited", async () => {
    const fb = { ...policy, fallbackUrl: "https://fb.h/v1", fallbackModel: "fb/model:free" };
    const seen: Array<{ url: string; body?: string }> = [];
    const fetchFn: FetchFn = async (url, init) => {
      seen.push({ url, body: init.body as string | undefined });
      if (url.startsWith("https://fb.h/")) return new Response("fallback-ok", { status: 200 });
      return new Response("{}", { status: 429 });
    };
    const { res, rec } = mockRes();
    await relay(
      mockReq(
        { [TARGET_HEADER]: "https://api.h/v1" },
        '{"model":"old"}',
        "POST",
        "/chat/completions"
      ),
      res,
      fb,
      fetchFn
    );
    expect(rec.status).toBe(200);
    expect(rec.body).toBe("fallback-ok");
    const fbCall = seen.find((s) => s.url.startsWith("https://fb.h/"));
    expect(fbCall?.url).toBe("https://fb.h/v1/chat/completions");
    expect(JSON.parse(fbCall?.body ?? "{}").model).toBe("fb/model:free");
  });

  it("logs a placeholder when the fallback URL cannot be parsed", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const cfg = { ...policy, fallbackUrl: "::not-a-url", fallbackModel: "auto" };
    const fetchFn: FetchFn = async () => new Response("{}", { status: 429 });
    const { res, rec } = mockRes();
    await relay(
      mockReq(
        { [TARGET_HEADER]: "https://api.h/v1" },
        '{"model":"old"}',
        "POST",
        "/chat/completions"
      ),
      res,
      cfg,
      fetchFn
    );
    expect(rec.status).toBe(429);
    expect(err).toHaveBeenCalledWith(expect.stringContaining("<invalid-url>"));
    err.mockRestore();
  });

  it("moves to the next proxy after the fallback is also limited", async () => {
    const cfg = {
      ...policy,
      maxRetries: 0,
      httpProxies: ["http://p1:1", "http://p2:2"],
      fallbackUrl: "https://fb.h/v1",
      fallbackModel: "m",
    };
    const store = createLimitStore("", () => 0);
    store.lock(60_000, 0);
    const seen: string[] = [];
    const limits: Array<number | null> = [];
    const fetchFn: FetchFn = async (url, init) => {
      const proxy = (init as RequestInit & { proxy?: string }).proxy;
      seen.push(proxy ?? url);
      return new Response("{}", { status: 429 });
    };
    const { res, rec } = mockRes();
    await relay(
      mockReq({ [TARGET_HEADER]: "https://api.h/v1" }, '{"a":1}', "POST", "/chat/completions"),
      res,
      cfg,
      fetchFn,
      (ms) => limits.push(ms),
      store
    );
    expect(rec.status).toBe(429);
    expect(seen).toEqual(["http://p1:1", "https://fb.h/v1/chat/completions", "http://p2:2"]);
    expect(limits).toHaveLength(2); // first proxy pass + the post-fallback pass
    expect(store.isFallbackBlocked()).toBe(true); // bare 429: short 30s cooldown is recorded
    expect(store.fallbackBlockedUntil()).toBe(30_000);
  });

  it("honors a fallback retry-after when present", async () => {
    const cfg = {
      ...policy,
      maxRetries: 0,
      fallbackUrl: "https://fb.h/v1",
      fallbackModel: "m",
    };
    const store = createLimitStore("", () => 0);
    store.lock(60_000, 0);
    const fetchFn: FetchFn = async (url) => {
      if (url.startsWith("https://fb.h/")) {
        return new Response("{}", { status: 429, headers: { "retry-after": "120" } });
      }
      return new Response("{}", { status: 429 });
    };
    const { res } = mockRes();
    await relay(
      mockReq({ [TARGET_HEADER]: "https://api.h/v1" }, '{"a":1}', "POST", "/chat/completions"),
      res,
      cfg,
      fetchFn,
      undefined,
      store
    );
    expect(store.isFallbackBlocked()).toBe(true);
    expect(store.fallbackBlockedUntil()).toBe(120_000);
  });

  it("skips the fallback while it is in cooldown", async () => {
    const cfg = {
      ...policy,
      maxRetries: 0,
      fallbackUrl: "https://fb.h/v1",
      fallbackModel: "m",
    };
    const store = createLimitStore("", () => 0);
    store.lock(60_000, 0);
    store.blockFallback(30_000);
    let fallbackCalls = 0;
    const fetchFn: FetchFn = async (url) => {
      if (url.startsWith("https://fb.h/")) fallbackCalls += 1;
      return new Response("{}", { status: 429 });
    };
    const { res, rec } = mockRes();
    await relay(
      mockReq({ [TARGET_HEADER]: "https://api.h/v1" }, '{"a":1}', "POST", "/chat/completions"),
      res,
      cfg,
      fetchFn,
      undefined,
      store
    );
    expect(rec.status).toBe(429);
    expect(fallbackCalls).toBe(0);
  });

  it("ranks the provider's free models when fallbackModel is auto", async () => {
    clearRankerCache();
    const cfg = {
      ...policy,
      maxRetries: 0,
      fallbackUrl: "https://fb.h/v1",
      fallbackModel: "auto",
      rankingUrl: "https://rank.h/models.json",
    };
    const models = {
      data: [
        {
          id: "big/strong:free",
          isFree: true,
          context_length: 1_000_000,
          supported_parameters: ["reasoning"],
        },
        { id: "kilo-auto/free", isFree: true, context_length: 256_000 },
      ],
    };
    const ranking = {
      "deepseek/deepseek-v4.1-flash": {
        reasoning: true,
        tool_call: true,
        limit: { context: 1_000_000 },
        benchmarks: [{ score: 90.9 }, { score: 65.6 }, { score: 36.8 }],
      },
      "big/strong": {
        reasoning: true,
        tool_call: true,
        limit: { context: 1_000_000 },
        benchmarks: [{ score: 1200 }, { score: 1200 }],
      },
    };
    const fallbackBodies: Array<Record<string, unknown>> = [];
    const fetchFn: FetchFn = async (url, init) => {
      const proxy = (init as RequestInit & { proxy?: string }).proxy;
      if (proxy) return new Response("{}", { status: 429 });
      if (url.endsWith("/models")) return new Response(JSON.stringify(models));
      if (url.startsWith("https://rank.h/")) return new Response(JSON.stringify(ranking));
      if (url.startsWith("https://fb.h/")) {
        fallbackBodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
        return new Response("ok", { status: 200 });
      }
      return new Response("{}", { status: 500 });
    };
    const { res, rec } = mockRes();
    await relay(
      mockReq(
        { [TARGET_HEADER]: "https://api.h/v1" },
        '{"model":"deepseek/deepseek-v4.1-flash-free","reasoning_effort":"max"}',
        "POST",
        "/chat/completions"
      ),
      res,
      cfg,
      fetchFn
    );
    expect(rec.status).toBe(200);
    expect(fallbackBodies[0].model).toBe("big/strong:free");
    expect(fallbackBodies[0].reasoning).toEqual({ effort: "max" });
    expect(fallbackBodies[0].reasoning_effort).toBeUndefined();
  });

  it("surfaces the original 429 when auto ranking finds no model", async () => {
    clearRankerCache();
    const cfg = {
      ...policy,
      maxRetries: 0,
      fallbackUrl: "https://fb.h/v1",
      fallbackModel: "auto",
      rankingUrl: "https://rank.h/models.json",
    };
    let fallbackCalls = 0;
    const fetchFn: FetchFn = async (url, init) => {
      if ((init as RequestInit & { proxy?: string }).proxy)
        return new Response("{}", { status: 429 });
      if (url.endsWith("/models")) return new Response("nope", { status: 503 });
      if (url.startsWith("https://fb.h/")) fallbackCalls += 1;
      return new Response("{}", { status: 429 });
    };
    const { res, rec } = mockRes();
    await relay(
      mockReq(
        { [TARGET_HEADER]: "https://api.h/v1" },
        '{"model":"x-free"}',
        "POST",
        "/chat/completions"
      ),
      res,
      cfg,
      fetchFn
    );
    expect(rec.status).toBe(429);
    expect(fallbackCalls).toBe(0);
  });

  it("sends the fallback through the proxy in always-on mode", async () => {
    const cfg = {
      ...policy,
      maxRetries: 0,
      httpProxies: ["http://p1:1", "http://p2:2"],
      alwaysOnProxy: true,
      fallbackUrl: "https://fb.h/v1",
      fallbackModel: "m",
    };
    const store = createLimitStore("", () => 0);
    store.lock(60_000, 0);
    const fallbackInits: Array<RequestInit & { proxy?: string }> = [];
    const fetchFn: FetchFn = async (url, init) => {
      if (url.startsWith("https://fb.h/")) {
        fallbackInits.push(init as RequestInit & { proxy?: string });
        return new Response("ok", { status: 200 });
      }
      return new Response("{}", { status: 429 });
    };
    const { res, rec } = mockRes();
    await relay(
      mockReq({ [TARGET_HEADER]: "https://api.h/v1" }, '{"a":1}', "POST", "/chat/completions"),
      res,
      cfg,
      fetchFn,
      undefined,
      store
    );
    expect(rec.status).toBe(200);
    expect(fallbackInits[0].proxy).toBe("http://p2:2");
    expect(fallbackInits[0].keepalive).toBe(false);
  });

  it("does not send the fallback direct when always-on has no pool entry", async () => {
    const cfg = {
      ...policy,
      maxRetries: 0,
      httpProxy: "",
      httpProxies: [],
      alwaysOnProxy: true,
      fallbackUrl: "https://fb.h/v1",
      fallbackModel: "m",
    };
    let fallbackCalls = 0;
    const fetchFn: FetchFn = async (url) => {
      if (url.startsWith("https://fb.h/")) fallbackCalls += 1;
      return new Response("{}", { status: 429 });
    };
    const { res, rec } = mockRes();
    await relay(
      mockReq({ [TARGET_HEADER]: "https://api.h/v1" }, '{"a":1}', "POST", "/chat/completions"),
      res,
      cfg,
      fetchFn
    );
    expect(rec.status).toBe(429);
    expect(fallbackCalls).toBe(0);
  });

  it("retries a 5xx fallback once, then surfaces the original 429 and logs why", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const fb = { ...policy, fallbackUrl: "https://fb.h/v1", fallbackModel: "m" };
    let fbCalls = 0;
    const fetchFn: FetchFn = async (url) => {
      if (url.startsWith("https://fb.h/")) {
        fbCalls++;
        return new Response("nope", { status: 503 });
      }
      return new Response("{}", { status: 429 });
    };
    const { res, rec } = mockRes();
    await relay(
      mockReq({ [TARGET_HEADER]: "https://api.h/v1" }, '{"a":1}', "POST", "/chat/completions"),
      res,
      fb,
      fetchFn
    );
    expect(rec.status).toBe(429);
    expect(fbCalls).toBe(2); // transient 5xx is retried once
    expect(err).toHaveBeenCalledWith(expect.stringContaining("HTTP 503"));
    err.mockRestore();
  });

  it("surfaces and logs a 4xx fallback answer without retrying it", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const fb = { ...policy, fallbackUrl: "https://fb.h/v1", fallbackModel: "m" };
    let fbCalls = 0;
    const fetchFn: FetchFn = async (url) => {
      if (url.startsWith("https://fb.h/")) {
        fbCalls++;
        return new Response("nope", { status: 401 });
      }
      return new Response("{}", { status: 429 });
    };
    const { res, rec } = mockRes();
    await relay(
      mockReq({ [TARGET_HEADER]: "https://api.h/v1" }, '{"a":1}', "POST", "/chat/completions"),
      res,
      fb,
      fetchFn
    );
    expect(rec.status).toBe(429);
    expect(fbCalls).toBe(1); // a config/auth answer is final
    expect(err).toHaveBeenCalledWith(expect.stringContaining("answered 401"));
    err.mockRestore();
  });

  it("surfaces the original 429 when the fallback request throws", async () => {
    const fb = { ...policy, fallbackUrl: "https://fb.h/v1", fallbackModel: "m" };
    const fetchFn: FetchFn = async (url) => {
      if (url.startsWith("https://fb.h/")) throw new Error("fallback-down");
      return new Response("{}", { status: 429 });
    };
    const { res, rec } = mockRes();
    await relay(
      mockReq({ [TARGET_HEADER]: "https://api.h/v1" }, '{"a":1}', "POST", "/chat/completions"),
      res,
      fb,
      fetchFn
    );
    expect(rec.status).toBe(429);
  });

  it("does not fall back for a non-chat-completions limit response", async () => {
    const fb = { ...policy, fallbackUrl: "https://fb.h/v1", fallbackModel: "m" };
    let calls = 0;
    const fetchFn: FetchFn = async () => {
      calls++;
      return new Response("{}", { status: 429 });
    };
    const { res, rec } = mockRes();
    await relay(mockReq({ [TARGET_HEADER]: "https://api.h/v1" }, '{"a":1}'), res, fb, fetchFn);
    expect(rec.status).toBe(429);
    expect(calls).toBe(policy.maxRetries + 1); // hunt first, fallback is not eligible for this URL
  });

  it("returns silently when the client disconnects during the fallback", async () => {
    const fb = { ...policy, fallbackUrl: "https://fb.h/v1", fallbackModel: "m" };
    let closeCb: (() => void) | undefined;
    const fetchFn: FetchFn = async (url) => {
      if (url.startsWith("https://fb.h/")) {
        closeCb?.(); // client disconnects while the fallback is in flight
        throw new Error("aborted");
      }
      return new Response("{}", { status: 429 });
    };
    const rec = { status: 0, headersSent: false, body: "", ended: false };
    const res = {
      get headersSent() {
        return rec.headersSent;
      },
      get writableEnded() {
        return rec.ended;
      },
      writeHead(s: number) {
        rec.status = s;
        rec.headersSent = true;
        return res;
      },
      write() {
        return true;
      },
      end() {
        rec.ended = true;
        return res;
      },
      on(event: string, cb: () => void) {
        if (event === "close") closeCb = cb;
        return res;
      },
      off() {
        return res;
      },
    } as unknown as ServerResponse;
    await relay(
      mockReq({ [TARGET_HEADER]: "https://api.h/v1" }, '{"a":1}', "POST", "/chat/completions"),
      res,
      fb,
      fetchFn
    );
    expect(rec.status).toBe(0); // nothing written after the client left
  });

  it("notifies onLimit with the parsed retry-after on a proxy-path 429", async () => {
    const seen: Array<number | null> = [];
    const fetchFn: FetchFn = async () =>
      new Response("{}", { status: 429, headers: { "retry-after": "3600" } });
    const { res, rec } = mockRes();
    await relay(mockReq({ [TARGET_HEADER]: "https://api.h/v1" }), res, policy, fetchFn, (ms) =>
      seen.push(ms)
    );
    expect(rec.status).toBe(429);
    expect(seen).toEqual([3_600_000]);
  });

  it("does not notify onLimit on a successful proxied response", async () => {
    const seen: Array<number | null> = [];
    const fetchFn: FetchFn = async () => new Response("ok", { status: 200 });
    const { res } = mockRes();
    await relay(mockReq({ [TARGET_HEADER]: "https://api.h/v1" }), res, policy, fetchFn, (ms) =>
      seen.push(ms)
    );
    expect(seen).toEqual([]);
  });

  it("returns 502 proxy_relay_exhausted when proxyFetch throws", async () => {
    const { res, rec } = mockRes();
    const fetchFn: FetchFn = async () => {
      throw new Error("down");
    };
    await relay(mockReq({ [TARGET_HEADER]: "https://api.h/v1" }), res, policy, fetchFn);
    expect(rec.status).toBe(502);
    expect(rec.body).toContain("proxy_relay_exhausted");
  });

  it("stops streaming when the client response is already ended (writeChunk early-return)", async () => {
    const { res, rec } = mockRes();
    // Force writableEnded true so writeChunk's first branch returns immediately.
    (rec as { ended: boolean }).ended = true;
    const fetchFn: FetchFn = async () => new Response("payload", { status: 200 });
    await relay(mockReq({ [TARGET_HEADER]: "https://api.h/v1" }), res, policy, fetchFn);
    // Body may be empty because writes are skipped after end; status still set.
    expect(rec.status).toBe(200);
  });

  it("honors backpressure when write() returns false (drain path)", async () => {
    const rec = { status: 0, headers: {} as Record<string, string>, body: "", ended: false };
    let writes = 0;
    const res = {
      headersSent: false,
      writableEnded: false,
      writeHead(s: number, h: Record<string, string>) {
        rec.status = s;
        rec.headers = h;
        return res;
      },
      write(chunk: Uint8Array) {
        writes++;
        rec.body += Buffer.from(chunk).toString();
        // First write signals backpressure, then async "drain" fires.
        if (writes === 1) {
          queueMicrotask(() => drainCb?.());
          return false;
        }
        return true;
      },
      end(chunk?: string) {
        if (chunk) rec.body += chunk;
        rec.ended = true;
        return res;
      },
      on(event: string, cb: () => void) {
        if (event === "drain") drainCb = cb;
        return res;
      },
      off() {
        return res;
      },
    } as unknown as ServerResponse;
    let drainCb: (() => void) | undefined;

    const fetchFn: FetchFn = async () => new Response("ab", { status: 200 });
    await relay(mockReq({ [TARGET_HEADER]: "https://api.h/v1" }), res, policy, fetchFn);
    expect(rec.body).toBe("ab");
  });

  it("returns early without writing when the client aborted (relay catch, aborted)", async () => {
    // Simulate client disconnect: res emits close before the body is written.
    const rec = { status: 0, headersSent: false, body: "", ended: false };
    const res = {
      get headersSent() {
        return rec.headersSent;
      },
      get writableEnded() {
        return false;
      },
      on(event: string, cb: () => void) {
        if (event === "close") queueMicrotask(cb);
        return res;
      },
      writeHead(s: number) {
        rec.status = s;
        rec.headersSent = true;
        return res;
      },
      write() {
        rec.body += "X";
        return true;
      },
      end() {
        rec.ended = true;
        return res;
      },
      off() {
        return res;
      },
    } as unknown as ServerResponse;

    // fetch hangs until aborted; the close handler aborts it.
    const fetchFn: FetchFn = (_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => reject(new Error("aborted")));
      });
    await relay(mockReq({ [TARGET_HEADER]: "https://api.h/v1" }), res, policy, fetchFn);
    expect(rec.headersSent).toBe(false); // aborted before writeHead
    expect(rec.body).toBe("");
  });

  it("switches to fallbackUrl when proxyFetch exhausts maxRetries with transport errors", async () => {
    const fb = { ...policy, maxRetries: 1, fallbackUrl: "https://fb.h/v1", fallbackModel: "fb/m" };
    let proxyCalls = 0;
    const limits: Array<number | null> = [];
    const fetchFn: FetchFn = async (url) => {
      if (url.startsWith("https://fb.h/")) return new Response("fallback-ok", { status: 200 });
      proxyCalls++;
      throw new Error("ECONNREFUSED");
    };
    const { res, rec } = mockRes();
    await relay(
      mockReq(
        { [TARGET_HEADER]: "https://api.h/v1" },
        '{"model":"m-free"}',
        "POST",
        "/chat/completions"
      ),
      res,
      fb,
      fetchFn,
      (ms) => limits.push(ms)
    );
    expect(proxyCalls).toBe(2);
    expect(rec.status).toBe(200);
    expect(rec.body).toBe("fallback-ok");
    expect(limits).toEqual([]);
  });

  it("switches to fallbackUrl when proxyFetch exhausts maxRetries with a retryable 5xx status", async () => {
    const fb = { ...policy, maxRetries: 1, fallbackUrl: "https://fb.h/v1", fallbackModel: "fb/m" };
    let proxyCalls = 0;
    const limits: Array<number | null> = [];
    const fetchFn: FetchFn = async (url) => {
      if (url.startsWith("https://fb.h/")) return new Response("fallback-ok", { status: 200 });
      proxyCalls++;
      return new Response("bad gateway", { status: 503 });
    };
    const { res, rec } = mockRes();
    await relay(
      mockReq(
        { [TARGET_HEADER]: "https://api.h/v1" },
        '{"model":"m-free"}',
        "POST",
        "/chat/completions"
      ),
      res,
      fb,
      fetchFn,
      (ms) => limits.push(ms)
    );
    expect(proxyCalls).toBe(2);
    expect(rec.status).toBe(200);
    expect(rec.body).toBe("fallback-ok");
    expect(limits).toEqual([]);
  });

  it("returns 502 proxy_relay_exhausted when proxyFetch throws on a non-chat URL even with fallbackUrl", async () => {
    const fb = { ...policy, maxRetries: 1, fallbackUrl: "https://fb.h/v1", fallbackModel: "fb/m" };
    let fbCalls = 0;
    const fetchFn: FetchFn = async (url) => {
      if (url.startsWith("https://fb.h/")) {
        fbCalls++;
        return new Response("ok", { status: 200 });
      }
      throw new Error("ECONNREFUSED");
    };
    const { res, rec } = mockRes();
    await relay(
      mockReq({ [TARGET_HEADER]: "https://api.h/v1" }, '{"model":"m-free"}', "POST", "/models"),
      res,
      fb,
      fetchFn
    );
    expect(fbCalls).toBe(0);
    expect(rec.status).toBe(502);
    expect(rec.body).toContain("proxy_relay_exhausted");
  });

  it("does not switch to fallbackUrl on a non-retryable 4xx status", async () => {
    const fb = { ...policy, maxRetries: 1, fallbackUrl: "https://fb.h/v1", fallbackModel: "fb/m" };
    let fbCalls = 0;
    const fetchFn: FetchFn = async (url) => {
      if (url.startsWith("https://fb.h/")) {
        fbCalls++;
        return new Response("ok", { status: 200 });
      }
      return new Response("bad request", { status: 400 });
    };
    const { res, rec } = mockRes();
    await relay(
      mockReq(
        { [TARGET_HEADER]: "https://api.h/v1" },
        '{"model":"m-free"}',
        "POST",
        "/chat/completions"
      ),
      res,
      fb,
      fetchFn
    );
    expect(fbCalls).toBe(0);
    expect(rec.status).toBe(400);
    expect(rec.body).toBe("bad request");
  });

  it("records fallback cooldown and retries proxyFetch when proxyFetch throws then fallback returns 429", async () => {
    const fb = {
      ...policy,
      maxRetries: 0,
      httpProxies: ["http://p1:1", "http://p2:2"],
      fallbackUrl: "https://fb.h/v1",
      fallbackModel: "fb/m",
    };
    const store = createLimitStore("", () => 0);
    store.lock(60_000, 0);
    let proxyAttempt = 0;
    const fetchFn: FetchFn = async (url) => {
      if (url.startsWith("https://fb.h/")) {
        return new Response("{}", { status: 429, headers: { "retry-after": "60" } });
      }
      proxyAttempt++;
      if (proxyAttempt === 1) throw new Error("p1-down");
      return new Response("p2-recovered", { status: 200 });
    };
    const { res, rec } = mockRes();
    await relay(
      mockReq(
        { [TARGET_HEADER]: "https://api.h/v1" },
        '{"model":"m-free"}',
        "POST",
        "/chat/completions"
      ),
      res,
      fb,
      fetchFn,
      undefined,
      store
    );
    expect(store.isFallbackBlocked()).toBe(true);
    expect(store.fallbackBlockedUntil()).toBe(60_000);
    expect(rec.status).toBe(200);
    expect(rec.body).toBe("p2-recovered");
  });

  it("returns 502 proxy_relay_exhausted when proxyFetch throws and fallback also fails", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const fb = { ...policy, maxRetries: 0, fallbackUrl: "https://fb.h/v1", fallbackModel: "fb/m" };
    let fbCalls = 0;
    const fetchFn: FetchFn = async (url) => {
      if (url.startsWith("https://fb.h/")) {
        fbCalls++;
        return new Response("nope", { status: 503 });
      }
      throw new Error("proxy-down");
    };
    const { res, rec } = mockRes();
    await relay(
      mockReq(
        { [TARGET_HEADER]: "https://api.h/v1" },
        '{"model":"m-free"}',
        "POST",
        "/chat/completions"
      ),
      res,
      fb,
      fetchFn
    );
    expect(fbCalls).toBe(2);
    expect(rec.status).toBe(502);
    expect(rec.body).toContain("proxy_relay_exhausted");
    expect(rec.body).toContain("proxy-down");
    err.mockRestore();
  });
});
