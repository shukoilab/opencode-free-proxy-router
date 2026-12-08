import type { IncomingMessage, ServerResponse } from "node:http";
import { isLimitResponse, parseRetryAfter } from "./limit.js";

/** Carries a request's original upstream base URL to the loopback bridge. Private; stripped before forwarding. */
export const TARGET_HEADER = "x-fpr-target";

/** Status codes that indicate a transient upstream failure worth retrying on a fresh connection. */
export const RETRYABLE_STATUS = new Set([408, 425, 429, 500, 502, 503, 504]);

/** Headers that must not be copied between hops (RFC 7230 §6.1) or that are bridge-internal. */
const HOP_BY_HOP = new Set([
  "host",
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "content-length",
  TARGET_HEADER,
]);

/**
 * @purpose Headers dropped when forwarding an upstream response to the client.
 * @rationale Bun's fetch already decompressed the body, so content-encoding/content-length no longer describe
 * the bytes we stream; forwarding them makes the client try (and fail) to decompress plain data.
 */
const RESPONSE_STRIP = new Set([...HOP_BY_HOP, "content-encoding"]);

/** The upstream fetch function; injectable for tests. */
export type FetchFn = (url: string, init: RequestInit) => Promise<Response>;

/** Policy knobs that proxyFetch needs. */
export interface ProxyPolicy {
  httpProxy: string;
  maxRetries: number;
  backoffMs: number;
  maxBackoffMs: number;
}

/**
 * @purpose Notified when the upstream answers with the free-tier limit, so the caller can (re)take the lock.
 * @param retryAfterMs Parsed `retry-after` duration, or null when the header was absent/unparseable.
 */
export type LimitObserver = (retryAfterMs: number | null) => void;

/**
 * @purpose Wait `ms`, resolving early (never rejecting) when the signal aborts.
 * @invariants Always resolves; removes the abort listener and clears the timer on every path.
 */
function sleep(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0 || signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });
}

/**
 * @purpose Exponential backoff (with jitter) for transport errors, capped at maxBackoffMs.
 * @rationale A rate-limited response comes from an exhausted exit IP, so it is NOT delayed here — see proxyFetch.
 */
export function backoff(attempt: number, cfg: { backoffMs: number; maxBackoffMs: number }): number {
  const raw = cfg.backoffMs * 2 ** attempt + Math.floor(Math.random() * 250);
  return Math.min(raw, cfg.maxBackoffMs);
}

/**
 * @purpose Read an inbound request body fully into a Buffer.
 * @invariants Rejects on stream error; preserves raw bytes verbatim (opencode sends gzip bodies).
 */
export function readBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

/**
 * @purpose Copy request headers into a plain object, dropping hop-by-hop and bridge-internal headers.
 * @invariants Array values are comma-joined; undefined values are skipped; header names are lowercased by Node.
 */
export function forwardableHeaders(headers: IncomingMessage["headers"]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, val] of Object.entries(headers)) {
    if (val === undefined || HOP_BY_HOP.has(key.toLowerCase())) continue;
    out[key] = Array.isArray(val) ? val.join(", ") : val;
  }
  return out;
}

/**
 * @purpose Copy an upstream response's headers, dropping hop-by-hop and decompression-describing headers.
 * @invariants Never returns content-encoding or content-length.
 */
export function relayableResponseHeaders(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  headers.forEach((val, key) => {
    if (!RESPONSE_STRIP.has(key.toLowerCase())) out[key] = val;
  });
  return out;
}

/**
 * @purpose Resolve the absolute upstream URL from the internal target header and the inbound path.
 * @returns The full upstream URL, or null when the target header is missing or invalid.
 * @invariants Preserves the target's base path; appends the inbound path and query verbatim.
 */
export function resolveUpstream(targetRaw: string | undefined, incomingUrl: string): string | null {
  if (!targetRaw) return null;
  let target: URL;
  try {
    target = new URL(targetRaw);
  } catch {
    return null;
  }
  const basePath = target.pathname.replace(/\/+$/, "");
  const incoming = new URL(incomingUrl, "http://placeholder");
  return `${target.protocol}//${target.host}${basePath}${incoming.pathname}${incoming.search}`;
}

/**
 * @purpose Fetch an upstream URL through the rotating proxy, retrying transient failures.
 * @rationale Each attempt opens a fresh proxy connection (connection: close, keepalive: false, fresh undici),
 * so a 429 from one exhausted exit IP is retried immediately on a new IP rather than stalling on its
 * (hours-long) Retry-After. Only transport errors and 5xx back off.
 * @param init Reconstructed upstream request (headers already stripped of hop-by-hop fields).
 * @returns The first non-retryable Response, or the last Response once the retry budget is spent.
 * @throws The last transport error when every attempt throws; throws immediately once aborted.
 * @invariants Stops on abort; never retries a non-retryable status; at most maxRetries+1 attempts.
 */
export async function proxyFetch(
  url: string,
  init: { method: string; headers: Record<string, string>; body?: Buffer },
  cfg: ProxyPolicy,
  signal: AbortSignal,
  fetchFn: FetchFn = fetch
): Promise<Response> {
  let lastError: unknown = null;
  for (let attempt = 0; attempt <= cfg.maxRetries; attempt++) {
    if (signal.aborted) throw new Error("Request dibatalkan oleh klien.");
    try {
      const resp = await fetchFn(url, {
        method: init.method,
        headers: { ...init.headers, connection: "close" },
        body: init.body as BodyInit | undefined,
        proxy: cfg.httpProxy,
        keepalive: false,
        signal,
      } as RequestInit & { proxy: string });

      if (RETRYABLE_STATUS.has(resp.status) && attempt < cfg.maxRetries) {
        await resp.body?.cancel();
        // Rate/transient status => try a fresh exit IP immediately; only 5xx stalls back off.
        const delay = resp.status >= 500 ? backoff(attempt, cfg) : 0;
        await sleep(delay, signal);
        continue;
      }
      return resp;
    } catch (err) {
      lastError = err;
      if (signal.aborted) throw err;
      if (attempt < cfg.maxRetries) {
        await sleep(backoff(attempt, cfg), signal);
      }
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

/**
 * @purpose Write one chunk to the client, honoring backpressure.
 * @invariants Resolves after flush, or immediately if the request was aborted mid-write.
 */
async function writeChunk(res: ServerResponse, chunk: Uint8Array): Promise<void> {
  if (res.writableEnded) return;
  if (res.write(chunk)) return;
  await new Promise<void>((resolve) => {
    const done = () => {
      res.off("drain", done);
      res.off("close", done);
      resolve();
    };
    res.on("drain", done);
    res.on("close", done);
  });
}

/**
 * @purpose Relay one inbound bridge request to the real upstream through the proxy and stream it back.
 * @invariants Aborts upstream work when the client disconnects; forwards opencode's bytes and headers verbatim.
 */
export async function relay(
  req: IncomingMessage,
  res: ServerResponse,
  cfg: ProxyPolicy,
  fetchFn: FetchFn = fetch,
  onLimit?: LimitObserver
): Promise<void> {
  const abort = new AbortController();
  res.on("close", () => {
    if (!res.writableEnded) abort.abort();
  });

  try {
    const rawTarget = req.headers[TARGET_HEADER];
    const upstreamUrl = resolveUpstream(
      Array.isArray(rawTarget) ? rawTarget[0] : rawTarget,
      req.url || "/"
    );
    if (!upstreamUrl) {
      res.writeHead(502, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          error: {
            message: "Permintaan tanpa target upstream yang valid; tidak dapat diteruskan.",
            type: "proxy_no_target",
          },
        })
      );
      return;
    }

    const body = await readBody(req);
    const upstream = await proxyFetch(
      upstreamUrl,
      {
        method: req.method || "POST",
        headers: forwardableHeaders(req.headers),
        body: body.length ? body : undefined,
      },
      cfg,
      abort.signal,
      fetchFn
    );

    // A 429 here means even a proxy exit IP is blocked: keep/extend the lock with the real reset time.
    if (onLimit && isLimitResponse(upstream.status)) {
      onLimit(parseRetryAfter(upstream.headers.get("retry-after"), Date.now()));
    }

    res.writeHead(upstream.status, relayableResponseHeaders(upstream.headers));

    if (!upstream.body) {
      res.end();
      return;
    }

    const reader = upstream.body.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        await writeChunk(res, value);
      }
    } finally {
      reader.releaseLock();
    }
    res.end();
  } catch (err) {
    if (abort.signal.aborted) return;
    if (!res.headersSent) res.writeHead(502, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        error: {
          message: `Relay gagal setelah ${cfg.maxRetries}x retry: ${String(err)}`,
          type: "proxy_relay_exhausted",
        },
      })
    );
  }
}
