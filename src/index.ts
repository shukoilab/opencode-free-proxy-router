import { formatBaseURL, type RelayHandler, startBridge } from "./bridge.js";
import { bootstrapConfigFile, type Config, loadConfig } from "./config.js";
import { TARGET_HEADER } from "./relay.js";

/** The subset of opencode's `model.request` hook payload this plugin touches. */
export interface ModelRequest {
  baseURL?: string;
  model?: { id?: string };
  headers: Record<string, string>;
}

/** opencode v2 plugin context surface used here. */
export interface PluginCtx {
  session: {
    hook: (
      name: "model.request",
      cb: (req: ModelRequest) => void,
      options: { providerID: string }
    ) => Promise<{ dispose: () => Promise<void> | void }>;
  };
}

/**
 * @purpose Build the `model.request` hook that routes free models to the bridge.
 * @rationale Registered provider-scoped for "opencode"; opencode swaps the model's api.baseURL to whatever
 * `baseURL` the hook sets, so only ids ending in "-free" are diverted while paid models stay direct.
 * @invariants Pure: no-op unless baseURL is set, the bridge is ready, and the model id ends with "-free".
 */
export function makeHook(getBridgeBaseURL: () => string | null) {
  return (req: ModelRequest): void => {
    const bridge = getBridgeBaseURL();
    if (!bridge || !req.baseURL) return;
    if (!req.model?.id?.endsWith("-free")) return;
    req.headers[TARGET_HEADER] = req.baseURL.replace(/\/+$/, "");
    req.baseURL = bridge;
  };
}

/**
 * @purpose Start the bridge and register the free-model proxy hook against an opencode context.
 * @rationale Separated from `setup` so the wiring is unit-testable with a fake context.
 * @returns A cleanup function that disposes the hook and closes the bridge.
 * @invariants Registers exactly one provider-scoped hook; cleanup is idempotent-safe (dispose + close once).
 */
export async function activate(ctx: PluginCtx, cfg: Config): Promise<() => Promise<void>> {
  const { baseURL, close } = await startBridge(cfg);
  const registration = await ctx.session.hook(
    "model.request",
    makeHook(() => baseURL),
    {
      providerID: "opencode",
    }
  );

  return async () => {
    await registration.dispose();
    close();
  };
}

/**
 * @purpose opencode v2 plugin entry: bootstrap config, start the bridge, register the free-model proxy hook.
 * @rationale A missing/invalid proxy must never crash opencode, so failures degrade to a no-op (free models
 * simply go direct) with a clear console message pointing at the config file.
 * @invariants On any setup failure returns a no-op cleanup; otherwise cleanup disposes the hook and closes the bridge.
 */
export default {
  id: "free-proxy-router",
  async setup(ctx: PluginCtx) {
    try {
      const created = bootstrapConfigFile();
      if (created) {
        console.error(
          `[free-proxy-router] dibuatkan file config: ${created} — isi httpProxy lalu restart opencode.`
        );
      }

      const cfg: Config = loadConfig();
      return await activate(ctx, cfg);
    } catch (err) {
      console.error(`[free-proxy-router] NONAKTIF (model *-free akan direct): ${String(err)}`);
      return async () => {};
    }
  },
};

export type { RelayHandler };
// Re-export helpers that describe the bridge shape for callers/tests that only need types.
export { formatBaseURL, startBridge };
