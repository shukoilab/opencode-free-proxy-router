/**
 * @purpose Adapt OpenAI-compatible reasoning options to the parameters a fallback model actually supports.
 * @rationale OpenCode encodes a model variant (e.g. `variant: "max"`) as provider-specific fields such as
 * `reasoning_effort`, `reasoning`, or `thinking`. The fallback provider may support a different spelling, so
 * forwarding the original payload verbatim can be ignored or rejected. This maps what can be mapped and drops
 * the rest only when the provider published its `supported_parameters`.
 * @invariants Pure; an empty/unknown support list leaves the payload untouched (backward compatible).
 */
export type Payload = Record<string, unknown>;

/** Field names that carry a thinking/reasoning request. */
const REASONING_KEYS = [
  "reasoning_effort",
  "reasoning",
  "thinking",
  "thinkingConfig",
  "thinkingBudget",
  "reasoningConfig",
] as const;

/** True when the request asks for any reasoning/thinking behavior. */
export function hasReasoningFields(payload: Payload): boolean {
  return REASONING_KEYS.some((key) => payload[key] !== undefined);
}

const supports = (supported: string[], key: string): boolean => supported.includes(key);

/**
 * @purpose Return a copy of the payload with reasoning fields matched to the fallback provider's capabilities.
 * @param payload Original chat-completion payload.
 * @param supported `supported_parameters` from the fallback provider's `/models` entry; empty means unknown.
 * @returns A new payload; the caller's object is never mutated.
 * @invariants `reasoning_effort` is translated to `reasoning.effort` when only the latter is supported; every
 * unsupported reasoning key is removed; unrelated fields are preserved byte-for-byte.
 */
export function adaptReasoningPayload(payload: Payload, supported: string[]): Payload {
  if (!supported.length || !hasReasoningFields(payload)) return { ...payload };

  const out: Payload = { ...payload };
  const effort = out.reasoning_effort;
  if (effort !== undefined) {
    if (supports(supported, "reasoning_effort")) {
      // keep as-is
    } else if (supports(supported, "reasoning")) {
      const existing = out.reasoning;
      out.reasoning = {
        ...(existing && typeof existing === "object" && !Array.isArray(existing)
          ? (existing as Payload)
          : {}),
        effort,
      };
      delete out.reasoning_effort;
    } else {
      delete out.reasoning_effort;
    }
  }

  for (const key of REASONING_KEYS) {
    if (key === "reasoning_effort" || out[key] === undefined) continue;
    if (!supports(supported, key)) delete out[key];
  }
  return out;
}
