import { describe, expect, it } from "vitest";
import { adaptReasoningPayload, hasReasoningFields } from "../src/reasoning.js";

describe("hasReasoningFields", () => {
  it("detects each reasoning spelling", () => {
    expect(hasReasoningFields({ reasoning_effort: "max" })).toBe(true);
    expect(hasReasoningFields({ reasoning: { effort: "high" } })).toBe(true);
    expect(hasReasoningFields({ thinking: { type: "enabled" } })).toBe(true);
    expect(hasReasoningFields({ thinkingConfig: {} })).toBe(true);
    expect(hasReasoningFields({ thinkingBudget: 1000 })).toBe(true);
    expect(hasReasoningFields({ reasoningConfig: {} })).toBe(true);
  });

  it("is false for a plain chat body", () => {
    expect(hasReasoningFields({ model: "m", messages: [] })).toBe(false);
  });
});

describe("adaptReasoningPayload", () => {
  it("returns a copy untouched when the provider support is unknown", () => {
    const payload = { model: "m", reasoning_effort: "max" };
    const out = adaptReasoningPayload(payload, []);
    expect(out).toEqual(payload);
    expect(out).not.toBe(payload);
  });

  it("returns a copy untouched when there is no reasoning field", () => {
    const payload = { model: "m", messages: [] };
    expect(adaptReasoningPayload(payload, ["reasoning"])).toEqual(payload);
  });

  it("keeps reasoning_effort when the provider supports it", () => {
    expect(adaptReasoningPayload({ reasoning_effort: "max" }, ["reasoning_effort"])).toEqual({
      reasoning_effort: "max",
    });
  });

  it("maps reasoning_effort onto reasoning.effort when only reasoning is supported", () => {
    expect(adaptReasoningPayload({ reasoning_effort: "max" }, ["reasoning"])).toEqual({
      reasoning: { effort: "max" },
    });
  });

  it("merges into an existing reasoning object", () => {
    expect(
      adaptReasoningPayload({ reasoning_effort: "max", reasoning: { max_tokens: 100 } }, [
        "reasoning",
      ])
    ).toEqual({ reasoning: { max_tokens: 100, effort: "max" } });
  });

  it("does not merge a non-object reasoning value", () => {
    expect(
      adaptReasoningPayload({ reasoning_effort: "max", reasoning: "legacy" }, ["reasoning"])
    ).toEqual({ reasoning: { effort: "max" } });
  });

  it("drops reasoning_effort when neither spelling is supported", () => {
    expect(adaptReasoningPayload({ reasoning_effort: "max", temperature: 0.2 }, ["tools"])).toEqual(
      {
        temperature: 0.2,
      }
    );
  });

  it("drops unsupported thinking fields and keeps supported ones", () => {
    expect(
      adaptReasoningPayload(
        { thinking: { type: "enabled" }, thinkingBudget: 1000, reasoningConfig: { type: "x" } },
        ["thinking"]
      )
    ).toEqual({ thinking: { type: "enabled" } });
  });

  it("keeps a supported reasoning object and drops unsupported siblings", () => {
    expect(
      adaptReasoningPayload({ reasoning: { effort: "high" }, thinking: {} }, ["reasoning"])
    ).toEqual({ reasoning: { effort: "high" } });
  });
});
