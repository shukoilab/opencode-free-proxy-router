import http from "node:http";
import type { Config } from "./config.js";
import type { LimitStore } from "./limit.js";
import { type LimitObserver, relay } from "./relay.js";

/** A relay handler: given a request and response, proxy the request upstream and stream the reply. */
export type RelayHandler = (req: http.IncomingMessage, res: http.ServerResponse) => Promise<void>;

/**
 * @purpose Format the loopback base URL for a bound port.
 * @invariants Always 127.0.0.1 with no trailing slash, so paths append cleanly.
 */
export function formatBaseURL(port: number): string {
  return `http://127.0.0.1:${port}`;
}

/**
 * @purpose Start (once) a loopback HTTP bridge that relays requests through the proxy with retry.
 * @rationale opencode only exposes a baseURL to plugins, so a local relay is the seam; the true upstream is
 * carried per request in the x-fpr-target header. The bridge listens on 127.0.0.1 only.
 * @param cfg Proxy/retry policy.
 * @param onLimit Notified when an upstream 429 arrives through the proxy (keeps the lock fresh).
 * @param handler Relay implementation (injectable for tests; defaults to the real proxy relay).
 * @param store Lock store carrying the proxy-pool cursor and fallback cooldown between turns.
 * @returns The bridge's base URL (e.g. http://127.0.0.1:PORT) and a close function.
 * @throws Error when the socket cannot bind.
 * @invariants One server per process; closing it releases the port and stops accepting connections.
 */
export function startBridge(
  cfg: Config,
  onLimit?: LimitObserver,
  store?: LimitStore,
  handler: RelayHandler = (req, res) => relay(req, res, cfg, fetch, onLimit, store)
): Promise<{ baseURL: string; close: () => void }> {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      void handler(req, res);
    });

    server.once("error", (err) => {
      console.error(`[free-proxy-router] FATAL: bridge failed to listen: ${String(err)}`);
      reject(err);
    });

    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        server.close();
        reject(new Error("Failed to obtain a loopback bridge port."));
        return;
      }
      const baseURL = formatBaseURL(addr.port);
      console.error(
        `[free-proxy-router] ready: bridge listening at ${baseURL} (used when rate-limited)`
      );
      resolve({
        baseURL,
        close: () => server.close(),
      });
    });
  });
}
