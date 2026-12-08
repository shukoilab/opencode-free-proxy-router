import http from "node:http";
import net from "node:net";
import { gzipSync } from "node:zlib";

/**
 * Deterministic end-to-end harness for the free-proxy-router plugin.
 * Spins a fake upstream + fake rotating proxy and drives the REAL plugin (setup + hook + bridge).
 * Run: bun test/e2e.mjs   (env: PLUGIN_PATH overrides the plugin entry)
 */

const PLUGIN_PATH = process.env.PLUGIN_PATH || new URL("../index.ts", import.meta.url).pathname;
const results = [];
const assert = (name, cond, extra = "") => {
  results.push({ name, ok: !!cond, extra });
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}${extra ? `  :: ${extra}` : ""}`);
};

// ---------- fake upstream: 429,429,200; echoes gzip; streams SSE ----------
let hits = 0;
const seenPaths = [];
const seenHeaders = [];
const seenBodies = [];
const upstream = http.createServer((req, res) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    const body = Buffer.concat(chunks);
    seenPaths.push(req.url);
    seenHeaders.push(req.headers);
    seenBodies.push(body);

    if (req.url.endsWith("/stream")) {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write('data: {"d":"a"}\n\n');
      res.write('data: {"d":"b"}\n\n');
      res.end("data: [DONE]\n\n");
      return;
    }

    hits++;
    if (hits < 3) {
      res.writeHead(429, { "retry-after": "0", "content-type": "application/json" });
      res.end(JSON.stringify({ error: "rate limited" }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, hit: hits }));
  });
});

// ---------- fake proxy: CONNECT tunnel for https, absolute-URI forward for http ----------
let proxyConns = 0;
const proxy = http.createServer((req, res) => {
  proxyConns++;
  const t = new URL(req.url);
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    const out = http.request(
      {
        method: req.method,
        host: t.hostname,
        port: t.port,
        path: t.pathname + t.search,
        headers: req.headers,
      },
      (up) => {
        res.writeHead(up.statusCode, up.headers);
        up.pipe(res);
      }
    );
    out.on("error", () => {
      res.writeHead(502);
      res.end();
    });
    out.end(Buffer.concat(chunks));
  });
});
proxy.on("connect", (req, clientSocket, head) => {
  proxyConns++;
  const [host, port] = req.url.split(":");
  const serverSocket = net.connect(Number(port), host, () => {
    clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    if (head?.length) serverSocket.write(head);
    serverSocket.pipe(clientSocket);
    clientSocket.pipe(serverSocket);
  });
  serverSocket.on("error", () => clientSocket.destroy());
  clientSocket.on("error", () => serverSocket.destroy());
});

await new Promise((r) => upstream.listen(0, "127.0.0.1", r));
await new Promise((r) => proxy.listen(0, "127.0.0.1", r));
const upBase = `http://127.0.0.1:${upstream.address().port}`;

process.env.OPENCODE_FREE_HTTP_PROXY = `http://u:p@127.0.0.1:${proxy.address().port}`;
process.env.OPENCODE_FREE_MAX_RETRIES = "3";
process.env.OPENCODE_FREE_BACKOFF_MS = "1";
process.env.OPENCODE_FREE_MAX_BACKOFF_MS = "50";

const plugin = (await import(PLUGIN_PATH)).default;
let hook = null;
const cleanup = await plugin.setup({
  session: {
    hook: async (name, cb, options) => {
      hook = { name, cb, options };
      return { dispose: async () => {} };
    },
  },
});

assert("setup registers a session.hook", hook !== null);
assert("hook is model.request", hook?.name === "model.request");
assert("hook scoped to provider opencode", hook?.options?.providerID === "opencode");
assert("setup returns a cleanup function", typeof cleanup === "function");

// --- non-free stays direct ---
const paid = {
  baseURL: `${upBase}/inference/openai/v1`,
  headers: {},
  model: { id: "kimi-k3.1-pro" },
};
hook.cb(paid);
assert("non-free model NOT proxied", paid.baseURL === `${upBase}/inference/openai/v1`);
assert("non-free model no target header", paid.headers["x-fpr-target"] === undefined);

// --- free is proxied ---
const req = { baseURL: `${upBase}/inference/openai/v1`, headers: {}, model: { id: "iceman-free" } };
hook.cb(req);
const bridge = req.baseURL;
assert("free model -> loopback bridge", /^http:\/\/127\.0\.0\.1:\d+$/.test(bridge), bridge);
assert(
  "free model records target",
  req.headers["x-fpr-target"] === `${upBase}/inference/openai/v1`
);

// --- retry 429 -> 200 on fresh proxy connections ---
hits = 0;
proxyConns = 0;
const r1 = await fetch(`${bridge}/chat/completions`, {
  method: "POST",
  headers: { ...req.headers, "content-type": "application/json" },
  body: JSON.stringify({ model: "iceman-free" }),
});
assert("relay retries 429s -> 200", r1.status === 200, `status=${r1.status}`);
assert("upstream hit 3x (2x429+200)", hits === 3, `hits=${hits}`);
assert("each retry = fresh proxy connection", proxyConns === 3, `conns=${proxyConns}`);

// --- target header never leaks upstream ---
assert(
  "target header not forwarded",
  seenHeaders.every((h) => h["x-fpr-target"] === undefined)
);

// --- gzip request body relayed verbatim ---
hits = 10;
const gz = gzipSync(Buffer.from(JSON.stringify({ hello: "world" })));
const r2 = await fetch(`${bridge}/echo`, {
  method: "POST",
  headers: { ...req.headers, "content-type": "application/json", "content-encoding": "gzip" },
  body: gz,
});
const lastBody = seenBodies[seenBodies.length - 1];
assert("gzip body status 200", r2.status === 200);
assert("gzip body forwarded verbatim", lastBody.equals(gz));
assert(
  "content-encoding preserved upstream",
  seenHeaders[seenHeaders.length - 1]["content-encoding"] === "gzip"
);

// --- SSE stream relayed chunk-by-chunk ---
const rs = await fetch(`${bridge}/stream`, { method: "POST", headers: { ...req.headers } });
const sseText = await rs.text();
assert("SSE content-type preserved", rs.headers.get("content-type")?.includes("text/event-stream"));
assert(
  "SSE body relayed intact",
  sseText.includes('data: {"d":"a"}') && sseText.includes("[DONE]")
);

// --- missing target -> 502 ---
const bad = await fetch(`${bridge}/x`, { method: "POST", body: "{}" });
assert("missing target -> 502", bad.status === 502, `status=${bad.status}`);

// --- concurrency: parallel free requests all succeed without cross-talk ---
hits = 10;
const parallel = await Promise.all(
  Array.from({ length: 8 }, (_, _i) =>
    fetch(`${bridge}/chat/completions`, {
      method: "POST",
      headers: { ...req.headers },
      body: `{}`,
    }).then((r) => r.status)
  )
);
assert(
  "8 parallel requests all 200",
  parallel.every((s) => s === 200),
  JSON.stringify(parallel)
);

await cleanup();
proxy.close();
upstream.close();

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length === 0 ? 0 : 1);
