import { afterEach, describe, expect, it, vi } from "vitest";
import {
  clearRankerCache,
  matchModelEntry,
  rankFallbackModels,
  resolveFallbackModel,
  resolveFallbackSelection,
  scoreModel,
  selectFallbackCandidate,
  selectFallbackModel,
} from "../src/ranker.js";

const index = {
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

afterEach(() => {
  clearRankerCache();
  vi.restoreAllMocks();
});

describe("matchModelEntry", () => {
  it("matches an exact id", () => {
    expect(matchModelEntry("deepseek/deepseek-v4.1-flash", index)).toBe(
      index["deepseek/deepseek-v4.1-flash"]
    );
  });

  it("strips -free and :free", () => {
    expect(matchModelEntry("deepseek/deepseek-v4.1-flash-free", index)).toBe(
      index["deepseek/deepseek-v4.1-flash"]
    );
    expect(matchModelEntry("deepseek/deepseek-v4.1-flash:free", index)).toBe(
      index["deepseek/deepseek-v4.1-flash"]
    );
  });

  it("falls back to a suffix match", () => {
    expect(matchModelEntry("deepseek-v4.1-flash-free", index)).toBe(
      index["deepseek/deepseek-v4.1-flash"]
    );
  });

  it("matches a provider-prefixed id by suffix", () => {
    expect(matchModelEntry("vendor/deepseek-v4.1-flash", index)).toBe(
      index["deepseek/deepseek-v4.1-flash"]
    );
  });

  it("matches case-insensitively", () => {
    expect(matchModelEntry("DEEPSEEK/DEEPSEEK-V4.1-FLASH", index)).toBe(
      index["deepseek/deepseek-v4.1-flash"]
    );
  });

  it("returns null for empty or unknown ids", () => {
    expect(matchModelEntry("", index)).toBeNull();
    expect(matchModelEntry("unknown/model", index)).toBeNull();
  });
});

describe("scoreModel", () => {
  it("normalizes Elo benchmarks and adds capability bonuses", () => {
    const score = scoreModel(
      { id: "big/strong", context_length: 1_000_000 },
      index["big/strong"] as unknown as Record<string, unknown>
    );
    expect(score.benchmarkCount).toBe(2);
    expect(score.benchmarkAvg).toBe(100); // 1200 / 12
    expect(score.hasReasoning).toBe(true);
    expect(score.hasTools).toBe(true);
    expect(score.contextLength).toBe(1_000_000);
    expect(score.score).toBe(142);
  });

  it("uses provider tool parameters and a default context when no benchmark exists", () => {
    const score = scoreModel({ id: "plain/free", supported_parameters: ["tools"] }, null);
    expect(score.benchmarkAvg).toBe(0);
    expect(score.hasTools).toBe(true);
    expect(score.contextLength).toBe(8192);
    expect(score.score).toBe(17.83);
  });

  it("handles malformed benchmark entries", () => {
    const score = scoreModel({ id: "x" }, {
      benchmarks: [null, { score: "bad" }, { score: -1 }],
    } as unknown as Record<string, unknown>);
    expect(score.benchmarkCount).toBe(0);
    expect(score.benchmarkAvg).toBe(0);
  });
});

describe("rankFallbackModels", () => {
  it("keeps only free chat models and sorts by score", () => {
    const ranked = rankFallbackModels(
      [
        { id: "paid/model", isFree: false, context_length: 1_000_000 },
        {
          id: "kilo-auto/free",
          isFree: true,
          context_length: 256_000,
          supported_parameters: ["tools"],
        },
        { id: "weak:free", isFree: true, context_length: 8192 },
        { id: "big/strong:free", isFree: true, context_length: 1_000_000 },
        { id: "" },
      ],
      index
    );
    expect(ranked.map((m) => m.id)).toEqual(["big/strong:free", "kilo-auto/free", "weak:free"]);
  });

  it("breaks ties by context then id", () => {
    const ranked = rankFallbackModels(
      [
        { id: "b:free", isFree: true, context_length: 1000 },
        { id: "a:free", isFree: true, context_length: 1000 },
        { id: "c:free", isFree: true, context_length: 2000 },
      ],
      {}
    );
    expect(ranked.map((m) => m.id)).toEqual(["c:free", "a:free", "b:free"]);
  });

  it("orders equal scores by context length", () => {
    const ranked = rankFallbackModels(
      [
        { id: "a:free", isFree: true, context_length: 1_000_000 },
        { id: "b:free", isFree: true, context_length: 1000 },
      ],
      {
        a: { benchmarks: [{ score: 120 }] }, // 10 + 12 = 22
        b: { benchmarks: [{ score: 192 }] }, // 16 + 6 = 22
      }
    );
    expect(ranked.map((m) => m.id)).toEqual(["a:free", "b:free"]);
  });
});

describe("selectFallbackModel", () => {
  const ranked = [
    { id: "big/strong:free", score: 150 },
    { id: "kilo-auto/free", score: 50 },
    { id: "weak:free", score: 10 },
  ].map((m) => ({
    ...m,
    benchmarkAvg: 0,
    benchmarkCount: 0,
    hasReasoning: true,
    hasTools: true,
    contextLength: 1_000_000,
    supportedParameters: [] as string[],
  }));

  it("picks an equal-or-higher concrete model first", () => {
    // Original deepseek scores ~106; the 150 candidate wins.
    expect(selectFallbackModel("deepseek/deepseek-v4.1-flash-free", ranked as never, index)).toBe(
      "big/strong:free"
    );
  });

  it("prefers an auto model when nothing is at or above the original", () => {
    const lower = ranked.map((m) => ({ ...m, score: m.id === "kilo-auto/free" ? 50 : 10 }));
    expect(selectFallbackModel("deepseek/deepseek-v4.1-flash-free", lower as never, index)).toBe(
      "kilo-auto/free"
    );
  });

  it("falls back to the best lower candidate when no auto exists", () => {
    const lower = ranked.filter((m) => m.id !== "kilo-auto/free").map((m) => ({ ...m, score: 10 }));
    expect(selectFallbackModel("deepseek/deepseek-v4.1-flash-free", lower as never, index)).toBe(
      "big/strong:free"
    );
  });

  it("returns null for an empty ranking", () => {
    expect(selectFallbackModel("x", [], index)).toBeNull();
  });

  it("prefers a reasoning-capable candidate at or above the original", () => {
    const plain = { ...ranked[0], id: "plain:free", score: 160, supportedParameters: ["tools"] };
    const capable = {
      ...ranked[0],
      id: "capable:free",
      score: 140,
      supportedParameters: ["reasoning"],
    };
    expect(
      selectFallbackCandidate("deepseek/deepseek-v4.1-flash-free", [plain, capable], index, true)
        ?.id
    ).toBe("capable:free");
    expect(
      selectFallbackCandidate("deepseek/deepseek-v4.1-flash-free", [plain, capable], index)?.id
    ).toBe("plain:free");
  });

  it("prefers a lower reasoning-capable candidate when no auto exists", () => {
    const weak = { ...ranked[0], id: "weak:free", score: 10, supportedParameters: [] };
    const capable = {
      ...ranked[0],
      id: "capable:free",
      score: 5,
      supportedParameters: ["reasoning_effort"],
    };
    expect(
      selectFallbackCandidate("deepseek/deepseek-v4.1-flash-free", [weak, capable], index, true)?.id
    ).toBe("capable:free");
  });

  it("returns null from the candidate selector for an empty ranking", () => {
    expect(selectFallbackCandidate("x", [], index)).toBeNull();
  });
});

describe("resolveFallbackModel", () => {
  const cfg = {
    fallbackUrl: "https://fb.h/v1",
    fallbackModel: "auto",
    rankingUrl: "https://rank.h/models.json",
  };
  const models = {
    data: [
      { id: "paid/model", isFree: false, context_length: 1_000_000 },
      { id: "kilo-auto/free", isFree: true, context_length: 256_000 },
      {
        id: "big/strong:free",
        isFree: true,
        context_length: 1_000_000,
        supported_parameters: ["reasoning"],
      },
      { id: "weak:free", isFree: true, context_length: 8192 },
    ],
  };

  it("returns a concrete configured model without fetching", async () => {
    const fetchFn = vi.fn();
    await expect(
      resolveFallbackModel({ ...cfg, fallbackModel: "fixed/model" }, "m", fetchFn as never)
    ).resolves.toBe("fixed/model");
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("returns concrete selection metadata with unknown support", async () => {
    const selection = await resolveFallbackSelection(
      { ...cfg, fallbackModel: "fixed/model" },
      "m",
      vi.fn() as never
    );
    expect(selection).toEqual({ model: "fixed/model", supportedParameters: [] });
  });

  it("returns the auto-selected model with its supported parameters", async () => {
    const fetchFn = vi.fn(async (url: string) => {
      if (url.endsWith("/models")) return new Response(JSON.stringify(models));
      return new Response(JSON.stringify(index));
    });
    const selection = await resolveFallbackSelection(
      cfg,
      "deepseek/deepseek-v4.1-flash-free",
      fetchFn as never,
      undefined,
      true
    );
    expect(selection).toEqual({ model: "big/strong:free", supportedParameters: ["reasoning"] });
  });

  it("returns null without a fallback URL or model", async () => {
    await expect(
      resolveFallbackModel({ ...cfg, fallbackUrl: "" }, "m", vi.fn() as never)
    ).resolves.toBeNull();
    await expect(
      resolveFallbackModel({ ...cfg, fallbackModel: "" }, "m", vi.fn() as never)
    ).resolves.toBeNull();
    await expect(
      resolveFallbackModel({ fallbackUrl: "https://fb.h" }, "m", vi.fn() as never)
    ).resolves.toBeNull();
  });

  it("accepts a raw array catalog and uses the default ranking URL", async () => {
    const fetchFn = vi.fn(async (url: string) => {
      if (url.endsWith("/models")) {
        return new Response(
          JSON.stringify([{ id: "big/strong:free", isFree: true, context_length: 1_000_000 }])
        );
      }
      if (url.startsWith("https://models.dev/")) return new Response(JSON.stringify(index));
      return new Response("{}", { status: 500 });
    });
    await expect(
      resolveFallbackModel(
        { fallbackUrl: "https://fb.h/v1", fallbackModel: "auto" },
        "deepseek/deepseek-v4.1-flash-free",
        fetchFn as never
      )
    ).resolves.toBe("big/strong:free");
  });

  it("ranks the provider's free models and caches the selection", async () => {
    const fetchFn = vi.fn(async (url: string) => {
      if (url.endsWith("/models")) return new Response(JSON.stringify(models));
      return new Response(JSON.stringify(index));
    });
    await expect(
      resolveFallbackModel(cfg, "deepseek/deepseek-v4.1-flash-free", fetchFn as never)
    ).resolves.toBe("big/strong:free");
    expect(fetchFn).toHaveBeenCalledTimes(2);
    // Cached: no additional catalog/index fetches.
    await expect(
      resolveFallbackModel(cfg, "deepseek/deepseek-v4.1-flash-free", fetchFn as never)
    ).resolves.toBe("big/strong:free");
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it("returns null when the catalog or ranking fetch fails", async () => {
    const fetchFn = vi.fn(async () => new Response("nope", { status: 503 }));
    await expect(
      resolveFallbackModel(cfg, "deepseek/deepseek-v4.1-flash-free", fetchFn as never)
    ).resolves.toBeNull();
    const bad = vi.fn(async (url: string) =>
      url.endsWith("/models")
        ? new Response(JSON.stringify({ data: "not-array" }))
        : new Response(JSON.stringify(index))
    );
    await expect(
      resolveFallbackModel(cfg, "deepseek/deepseek-v4.1-flash-free", bad as never)
    ).resolves.toBeNull();
  });

  it("hits the catalog and index caches for a second original model", async () => {
    const fetchFn = vi.fn(async (url: string) => {
      if (url.endsWith("/models")) return new Response(JSON.stringify(models));
      return new Response(JSON.stringify(index));
    });
    await expect(
      resolveFallbackModel(cfg, "deepseek/deepseek-v4.1-flash-free", fetchFn as never)
    ).resolves.toBe("big/strong:free");
    await expect(
      resolveFallbackModel(cfg, "some/other-model-free", fetchFn as never)
    ).resolves.toBe("big/strong:free");
    expect(fetchFn).toHaveBeenCalledTimes(2); // catalog + index reused from cache
  });

  // A broken/slow models.dev catalog must only drop the benchmark signal, never disable the fallback.
  it("still selects a fallback when the benchmark catalog is malformed", async () => {
    const fetchFn = vi.fn(async (url: string) =>
      url.endsWith("/models")
        ? new Response(JSON.stringify({ data: [{ id: "big/strong:free", isFree: true }] }))
        : new Response(JSON.stringify([1, 2, 3]))
    );
    await expect(
      resolveFallbackModel(cfg, "deepseek/deepseek-v4.1-flash-free", fetchFn as never)
    ).resolves.toBe("big/strong:free");
  });

  it("forwards caller cancellation into the ranking fetch", async () => {
    const controller = new AbortController();
    const fetchFn = vi.fn(async (url: string) => {
      if (url.endsWith("/models")) controller.abort();
      return new Response(JSON.stringify(url.endsWith("/models") ? { data: [] } : {}));
    });
    await resolveFallbackModel(cfg, "x", fetchFn as never, controller.signal);
    expect(fetchFn).toHaveBeenCalled();
  });

  it("returns null when the catalog has no free candidates", async () => {
    const fetchFn = vi.fn(async (url: string) =>
      url.endsWith("/models")
        ? new Response(JSON.stringify({ data: [{ id: "paid/model", isFree: false }] }))
        : new Response(JSON.stringify(index))
    );
    await expect(
      resolveFallbackModel(cfg, "deepseek/deepseek-v4.1-flash-free", fetchFn as never)
    ).resolves.toBeNull();
  });
});
