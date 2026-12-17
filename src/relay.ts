import type { IncomingMessage, ServerResponse } from "node:http";
import { gunzipSync } from "node:zlib";
import { isLimitResponse, type LimitStore, parseRetryAfter } from "./limit.js";
import { resolveFallbackSelection } from "./ranker.js";
import { adaptReasoningPayload, hasReasoningFields } from "./reasoning.js";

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
  /** Ordered pool; each attempt uses the next entry (hunt). Defaults to [httpProxy]. */
  httpProxies?: string[];
  maxRetries: number;
  backoffMs: number;
  maxBackoffMs: number;
  /** OpenAI-compatible base URL used when the free upstream is rate-limited; empty disables fallback. */
  fallbackUrl?: string;
  /** Model id sent to the fallback base URL. */
  fallbackModel?: string;
  /** Optional bearer token for the fallback provider. */
  fallbackApiKey?: string;
  /** Benchmark catalog for `fallbackModel: "auto"`. */
  rankingUrl?: string;
  /** Route every attempt, including the fallback, through the proxy. */
  alwaysOnProxy?: boolean;
}

/**
 * @purpose Notified when the upstream answers with the free-tier limit, so the caller can (re)take the lock.
 * @param retryAfterMs Parsed `retry-after` duration, or null when the header was absent/unparseable.
 */
export type LimitObserver = (retryAfterMs: number | null) => void;

/** Placeholder in `httpProxy`; providers such as Bright Data rotate the exit IP per session id. */
const TIMESTAMP_TOKEN = "{timestamp}";

/** Last timestamp handed out, so two attempts in the same millisecond still get distinct values. */
let lastTimestamp = 0;

/**
 * Attempts spent hunting exit IPs before a configured fallback takes over.
 * @rationale A rotating proxy hands out a fresh exit per connection, but a heavily shared pool is often
 * exhausted; three tries keep the hand-off fast while still keeping the turn on the free models when an exit
 * has recovered.
 */
const HUNT_BEFORE_FALLBACK = 3;

/**
 * @purpose Expand every `{timestamp}` in the proxy URL with a unique Unix timestamp in milliseconds.
 * @rationale A session id in the proxy URL is what pins a rotating provider to one exit IP; replacing it per
 * attempt is what makes a retry leave through a fresh IP. Milliseconds alone can collide between two fast
 * attempts, so each value is bumped past the previous one.
 * @returns The URL with the placeholder replaced, or unchanged when it has none.
 * @invariants Values are strictly increasing, hence unique for the lifetime of the process.
 */
export function renderProxyUrl(raw: string): string {
  if (!raw.includes(TIMESTAMP_TOKEN)) return raw;
  lastTimestamp = Math.max(Date.now(), lastTimestamp + 1);
  return raw.replaceAll(TIMESTAMP_TOKEN, String(lastTimestamp));
}

/**
 * @purpose Pick the proxy for a fallback request when strict always-on mode is enabled.
 * @returns The rendered proxy URL, or undefined when direct is allowed (flag off) or the pool is empty.
 * @invariants Never returns a direct path while `alwaysOnProxy` is true and the pool has an entry.
 */
function fallbackProxy(cfg: ProxyPolicy, pool: string[], store?: LimitStore): string | undefined {
  if (!cfg.alwaysOnProxy || !pool.length) return undefined;
  return renderProxyUrl(pool[(store?.proxyIndex() ?? 0) % pool.length]);
}

/**
 * @purpose Render a URL for logs without the userinfo a user may have embedded in it.
 * @rationale Proxy/fallback URLs can carry `user:pass@`; the diagnostics added for the fallback path must not
 * put credentials into opencode's log file.
 * @returns `<origin><path>` when the URL parses, or a placeholder when it does not.
 * @invariants Never throws.
 */
function logUrl(raw: string): string {
  try {
    const url = new URL(raw);
    return `${url.origin}${url.pathname}`;
  } catch {
    return "<invalid-url>";
  }
}

/**
 * @purpose Parse an eligible chat-completion request body into its payload and model id.
 * @rationale The fallback ranker needs the original model id; the request builder needs the payload.
 * @returns The parsed payload and model id, or null when the URL/body is not an eligible JSON chat request.
 * @invariants Never mutates the caller's body; gzip is decompressed for parsing only.
 */
export function readChatRequest(
  upstreamUrl: string,
  headers: IncomingMessage["headers"],
  body: Buffer
): { payload: Record<string, unknown>; model: string } | null {
  if (!/\/chat\/completions\/?$/.test(upstreamUrl.split("?")[0])) return null;
  if (!body.length) return null;

  let text: string;
  const encoding = headers["content-encoding"];
  try {
    text = encoding === "gzip" ? gunzipSync(body).toString("utf8") : body.toString("utf8");
  } catch {
    return null;
  }

  let payload: unknown;
  try {
    payload = JSON.parse(text);
  } catch {
    return null;
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
  const model = (payload as { model?: unknown }).model;
  return {
    payload: payload as Record<string, unknown>,
    model: typeof model === "string" ? model : "",
  };
}

/**
 * @purpose Build the one-shot fallback request used when the free upstream is rate-limited.
 * @rationale The anonymous free tier can be exhausted upstream (a global daily limit no proxy can lift); a
 * configured OpenAI-compatible fallback keeps the session alive by re-issuing the same chat request with the
 * fallback model. Only chat-completion JSON bodies are eligible, so unrelated traffic is never redirected.
 * @param upstreamUrl The resolved upstream URL the original request was sent to.
 * @param headers Inbound headers, used for `content-encoding` and `accept` only.
 * @param body Raw inbound body (may be gzip-encoded).
 * @param cfg Proxy/fallback policy.
 * @param model Resolved fallback model; `null` disables this attempt, `undefined` uses `cfg.fallbackModel`.
 * @returns The fallback request, or null when fallback is disabled, the URL is not a chat completion, or the
 * body is not a JSON object.
 * @invariants Never mutates the caller's body; the returned headers carry no client auth or session identifiers.
 */
export function buildFallbackRequest(
  upstreamUrl: string,
  headers: IncomingMessage["headers"],
  body: Buffer,
  cfg: ProxyPolicy,
  model?: string | null,
  supportedParameters: string[] = []
): { url: string; headers: Record<string, string>; body: string } | null {
  if (!cfg.fallbackUrl || !cfg.fallbackModel) return null;
  if (model === null) return null;
  const chat = readChatRequest(upstreamUrl, headers, body);
  if (!chat) return null;
  const chosen = model ?? cfg.fallbackModel;
  const adapted = adaptReasoningPayload(chat.payload, supportedParameters);

  const accept = headers.accept;
  const fallbackHeaders: Record<string, string> = { "content-type": "application/json" };
  if (accept) fallbackHeaders.accept = Array.isArray(accept) ? accept.join(", ") : accept;
  if (cfg.fallbackApiKey) fallbackHeaders.authorization = `Bearer ${cfg.fallbackApiKey}`;

  return {
    url: `${cfg.fallbackUrl.replace(/\/+$/, "")}/chat/completions`,
    headers: fallbackHeaders,
    body: JSON.stringify({ ...adapted, model: chosen }),
  };
}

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
 * @rationale Each attempt opens a fresh proxy connection (connection: close, keepalive: false, fresh undici)
 * so a 429 from one exhausted exit IP is retried immediately on a new IP rather than stalling on its
 * (hours-long) Retry-After. The pool is the `httpProxies` list, or the single `httpProxy` retried as-is: a
 * rotating provider hands out a new exit IP per connection even for one URL, so a single entry must still be
 * hunted instead of being tried once. A `{timestamp}` placeholder is re-rendered per attempt. Only transport
 * errors and 5xx back off.
 * @param init Reconstructed upstream request (headers already stripped of hop-by-hop fields).
 * @param attemptCap Optional ceiling on total attempts, so a caller with another recovery path (the fallback)
 * can bound the time spent hunting exits before handing off.
 * @returns The first non-retryable Response, or the last Response once the retry budget is spent.
 * @throws The last transport error when every attempt throws; throws immediately once aborted.
 * @invariants Stops on abort; never retries a non-retryable status; at most
 * `min(maxRetries+1, attemptCap ?? Infinity)` attempts.
 */
export async function proxyFetch(
  url: string,
  init: { method: string; headers: Record<string, string>; body?: Buffer },
  cfg: ProxyPolicy,
  signal: AbortSignal,
  fetchFn: FetchFn = fetch,
  store?: LimitStore,
  attemptCap?: number
): Promise<Response> {
  const pool = cfg.httpProxies?.length ? cfg.httpProxies : [cfg.httpProxy];
  const start = store?.proxyIndex() ?? 0;
  const budget = Math.max(1, Math.min(cfg.maxRetries + 1, attemptCap ?? cfg.maxRetries + 1));
  let lastError: unknown = null;
  for (let attempt = 0; attempt < budget; attempt++) {
    if (signal.aborted) throw new Error("Request aborted by the client.");
    const index = (start + attempt) % pool.length;
    try {
      const resp = await fetchFn(url, {
        method: init.method,
        headers: { ...init.headers, connection: "close" },
        body: init.body as BodyInit | undefined,
        proxy: renderProxyUrl(pool[index]),
        keepalive: false,
        signal,
      } as RequestInit & { proxy: string });

      if (resp.status === 429) store?.advanceProxy(pool.length);
      if (RETRYABLE_STATUS.has(resp.status) && attempt < budget - 1) {
        await resp.body?.cancel();
        // Rate/transient status => try a fresh exit IP immediately; only 5xx stalls back off.
        const delay = resp.status >= 500 ? backoff(attempt, cfg) : 0;
        await sleep(delay, signal);
        continue;
      }
      // Only a non-retryable answer proves this entry works; a final 429 is remembered as a failure.
      if (!RETRYABLE_STATUS.has(resp.status)) store?.setProxyIndex(index);
      return resp;
    } catch (err) {
      lastError = err;
      store?.advanceProxy(pool.length);
      if (signal.aborted) throw err;
      if (attempt < budget - 1) {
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
  onLimit?: LimitObserver,
  store?: LimitStore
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
            message: "Request has no valid upstream target; cannot relay.",
            type: "proxy_no_target",
          },
        })
      );
      return;
    }

    const body = await readBody(req);
    const proxyInit = () => ({
      method: req.method || "POST",
      headers: forwardableHeaders(req.headers),
      body: body.length ? body : undefined,
    });
    const pool = cfg.httpProxies?.length ? cfg.httpProxies : [cfg.httpProxy];
    // With a fallback configured, the hunt is capped: a fresh exit is worth a few attempts, but the fallback
    // is the guaranteed recovery path, so a long hunt only adds latency before the hand-off.
    const huntBudget =
      cfg.fallbackUrl && cfg.fallbackModel
        ? Math.min(HUNT_BEFORE_FALLBACK, cfg.maxRetries + 1)
        : undefined;
    let served: Response | null = null;
    let proxyError: unknown = null;
    try {
      served = await proxyFetch(
        upstreamUrl,
        proxyInit(),
        cfg,
        abort.signal,
        fetchFn,
        store,
        huntBudget
      );
    } catch (err) {
      if (abort.signal.aborted) throw err;
      proxyError = err;
    }

    // A 429 here means even a proxy exit IP is blocked: keep/extend the lock with the real reset time.
    if (served && onLimit && isLimitResponse(served.status)) {
      onLimit(parseRetryAfter(served.headers.get("retry-after"), Date.now()));
    }

    // The anonymous free tier can be globally exhausted or the proxy path can exhaust its retry budget
    // (transport error or retryable 5xx/408/425); when a fallback provider is configured, re-issue the same
    // chat request there instead of surfacing a failure the user cannot act on. A fallback that is itself
    // limited is blocked for its reset and the hunt moves on to the next proxy entry.
    const shouldFallback = !served || RETRYABLE_STATUS.has(served.status);
    if (shouldFallback && !store?.isFallbackBlocked()) {
      const chat = readChatRequest(upstreamUrl, req.headers, body);
      const auto = cfg.fallbackModel?.trim().toLowerCase() === "auto";
      const wantsReasoning = chat ? hasReasoningFields(chat.payload) : false;
      const selection = chat
        ? await resolveFallbackSelection(cfg, chat.model, fetchFn, abort.signal, wantsReasoning)
        : null;
      const fallback = buildFallbackRequest(
        upstreamUrl,
        req.headers,
        body,
        cfg,
        auto ? (selection?.model ?? null) : undefined,
        selection?.supportedParameters ?? []
      );
      if (fallback) {
        const fbProxy = fallbackProxy(cfg, pool, store);
        const canReach = !cfg.alwaysOnProxy || !!fbProxy;
        if (canReach) {
          // The fallback is the last recovery path, so a transport error or a 5xx is retried once; a 4xx or
          // a 429 answer is final (bad config or quota) and is surfaced instead.
          const callFallback = async (): Promise<{ res?: Response; error?: unknown }> => {
            let error: unknown = null;
            for (let attempt = 0; attempt < 2; attempt++) {
              try {
                const res = await fetchFn(fallback.url, {
                  method: "POST",
                  headers: fbProxy
                    ? { ...fallback.headers, connection: "close" }
                    : fallback.headers,
                  body: fallback.body,
                  signal: abort.signal,
                  ...(fbProxy ? { proxy: fbProxy, keepalive: false } : {}),
                } as RequestInit & { proxy?: string });
                if (res.status < 500) return { res };
                await res.body?.cancel();
                error = new Error(`HTTP ${res.status}`);
              } catch (err) {
                if (abort.signal.aborted) throw err;
                error = err;
              }
            }
            return { error };
          };

          const { res: res2, error: fallbackError } = await callFallback();
          if (res2?.ok) {
            const reason =
              served && isLimitResponse(served.status)
                ? "free tier limited"
                : "proxy retries exhausted";
            await served?.body?.cancel();
            served = res2;
            proxyError = null;
            console.error(
              `[free-proxy-router] ${reason}; served the turn via fallback ${logUrl(cfg.fallbackUrl as string)}` +
                ` (${String(selection?.model)})`
            );
          } else if (res2) {
            await res2.body?.cancel();
            if (isLimitResponse(res2.status)) {
              store?.blockFallback(parseRetryAfter(res2.headers.get("retry-after"), Date.now()));
              await served?.body?.cancel();
              // Fallback is also limited: give the proxy path one more bounded hunt.
              served = await proxyFetch(
                upstreamUrl,
                proxyInit(),
                cfg,
                abort.signal,
                fetchFn,
                store,
                HUNT_BEFORE_FALLBACK
              );
              proxyError = null;
              if (onLimit && isLimitResponse(served.status)) {
                onLimit(parseRetryAfter(served.headers.get("retry-after"), Date.now()));
              }
            } else {
              console.error(
                `[free-proxy-router] fallback ${logUrl(cfg.fallbackUrl as string)} answered ${res2.status}; ` +
                  "surfacing the proxy failure. Check fallbackUrl/fallbackModel/fallbackApiKey."
              );
            }
          } else {
            console.error(
              `[free-proxy-router] fallback ${logUrl(cfg.fallbackUrl as string)} failed: ${String(fallbackError)}; ` +
                "surfacing the proxy failure."
            );
          }
        }
      } else if (chat && cfg.fallbackUrl) {
        console.error(
          `[free-proxy-router] fallback ${logUrl(cfg.fallbackUrl as string)} has no usable model ` +
            `(fallbackModel=${cfg.fallbackModel}); check fallbackUrl/fallbackModel.`
        );
      }
    }

    if (!served) {
      throw proxyError;
    }

    res.writeHead(served.status, relayableResponseHeaders(served.headers));

    if (!served.body) {
      res.end();
      return;
    }

    const reader = served.body.getReader();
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
          message: `Relay failed after ${cfg.maxRetries} retries: ${String(err)}`,
          type: "proxy_relay_exhausted",
        },
      })
    );
  }
}
