import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  bootstrapConfigFile,
  type ConfigEnv,
  configFileCandidates,
  defaultConfigEnv,
  loadConfig,
  loadConfigFrom,
  parseConfigFile,
  readConfigFile,
  requireProxyUrl,
  resolveConfigDir,
} from "../src/config.js";

/** Build a ConfigEnv for tests without touching the real environment. */
function env(over: Partial<ConfigEnv> = {}): ConfigEnv {
  return { platform: "linux", env: {}, home: "/home/u", ...over };
}

describe("requireProxyUrl", () => {
  it("returns a valid http URL unchanged", () => {
    expect(requireProxyUrl("http://h:8080")).toBe("http://h:8080");
  });

  it("returns a valid https URL unchanged", () => {
    expect(requireProxyUrl("https://u:p@h:8443")).toBe("https://u:p@h:8443");
  });

  it("throws on an empty string", () => {
    expect(() => requireProxyUrl("")).toThrow(/httpProxy is not set/);
  });

  it("throws on a non-URL string", () => {
    expect(() => requireProxyUrl("not a url")).toThrow(/is not a valid URL/);
  });

  it("throws on a non-http(s) scheme", () => {
    expect(() => requireProxyUrl("ftp://h:21")).toThrow(/proxy scheme must be/);
  });

  it("throws on a socks scheme", () => {
    expect(() => requireProxyUrl("socks5://h:1080")).toThrow(/proxy scheme must be/);
  });
});

describe("resolveConfigDir", () => {
  it("uses ~/.config/opencode on linux by default", () => {
    expect(resolveConfigDir(env())).toBe("/home/u/.config/opencode");
  });

  it("honors XDG_CONFIG_HOME on linux", () => {
    expect(resolveConfigDir(env({ env: { XDG_CONFIG_HOME: "/xdg" } }))).toBe("/xdg/opencode");
  });

  it("uses ~/Library/Application Support/opencode on darwin", () => {
    expect(resolveConfigDir(env({ platform: "darwin" }))).toBe(
      "/home/u/Library/Application Support/opencode"
    );
  });

  it("uses APPDATA on win32", () => {
    expect(resolveConfigDir(env({ platform: "win32", env: { APPDATA: "C:\\AppData" } }))).toBe(
      "C:\\AppData/opencode"
    );
  });

  it("falls back to ~/AppData/Roaming on win32 without APPDATA", () => {
    expect(resolveConfigDir(env({ platform: "win32" }))).toBe("/home/u/AppData/Roaming/opencode");
  });
});

describe("configFileCandidates", () => {
  it("returns only the canonical free-proxy-router.json in the config dir", () => {
    const c = configFileCandidates(env());
    expect(c).toEqual(["/home/u/.config/opencode/free-proxy-router.json"]);
  });
});

describe("defaultConfigEnv", () => {
  it("captures the live platform, env, and home", () => {
    const c = defaultConfigEnv();
    expect(c.platform).toBe(process.platform);
    expect(c.env).toBe(process.env);
    expect(typeof c.home).toBe("string");
  });
});

describe("parseConfigFile / readConfigFile", () => {
  it("parses valid JSON from a file", () => {
    const path = new URL("./fixtures/valid.json", import.meta.url).pathname;
    expect(parseConfigFile(path)).toEqual({ httpProxy: "http://h:1" });
  });

  it("throws a fatal error on invalid JSON", () => {
    const path = new URL("./fixtures/invalid.json", import.meta.url).pathname;
    expect(() => parseConfigFile(path)).toThrow(/failed to parse/);
  });

  it("reads the first existing candidate", () => {
    const path = new URL("./fixtures/valid.json", import.meta.url).pathname;
    const { file, path: used } = readConfigFile(["/nope/missing.json", path]);
    expect(file).toEqual({ httpProxy: "http://h:1" });
    expect(used).toBe(path);
  });

  it("returns an empty object when no candidate exists", () => {
    expect(readConfigFile(["/nope/a.json", "/nope/b.json"])).toEqual({ file: {}, path: null });
  });
});

describe("loadConfigFrom", () => {
  it("applies defaults when file and env are empty except proxy", () => {
    const cfg = loadConfigFrom({ httpProxy: "http://h:1" }, {});
    expect(cfg).toEqual({
      httpProxy: "http://h:1",
      httpProxies: ["http://h:1"],
      maxRetries: 8,
      backoffMs: 1000,
      maxBackoffMs: 15000,
      fallbackUrl: "",
      fallbackModel: "",
      fallbackApiKey: "",
      rankingUrl: "https://models.dev/models.json?type=all",
      alwaysOnProxy: false,
      proxyError: "",
    });
  });

  it("defaults alwaysOnProxy to false", () => {
    expect(loadConfigFrom({ httpProxy: "http://h:1" }, {}).alwaysOnProxy).toBe(false);
  });

  it("reads alwaysOnProxy from the file and lets env override it", () => {
    expect(loadConfigFrom({ httpProxy: "http://h:1", alwaysOnProxy: true }, {}).alwaysOnProxy).toBe(
      true
    );
    expect(
      loadConfigFrom(
        { httpProxy: "http://h:1", alwaysOnProxy: false },
        { OPENCODE_FREE_ALWAYS_ON_PROXY: "true" }
      ).alwaysOnProxy
    ).toBe(true);
  });

  it("accepts an explicit false value from env", () => {
    expect(
      loadConfigFrom(
        { httpProxy: "http://h:1", alwaysOnProxy: true },
        { OPENCODE_FREE_ALWAYS_ON_PROXY: "false" }
      ).alwaysOnProxy
    ).toBe(false);
  });

  it("rejects an invalid alwaysOnProxy value", () => {
    expect(() =>
      loadConfigFrom({ httpProxy: "http://h:1" }, { OPENCODE_FREE_ALWAYS_ON_PROXY: "maybe" })
    ).toThrow(/alwaysOnProxy must be a boolean/);
    expect(() =>
      loadConfigFrom({ httpProxy: "http://h:1", alwaysOnProxy: 1 as never }, {})
    ).toThrow(/alwaysOnProxy must be a boolean/);
  });

  it("returns an empty pool instead of throwing when alwaysOnProxy has no proxy", () => {
    const cfg = loadConfigFrom({ alwaysOnProxy: true }, {});
    expect(cfg.alwaysOnProxy).toBe(true);
    expect(cfg.httpProxies).toEqual([]);
    expect(cfg.proxyError).toMatch(/httpProxy is not set/);
  });

  it("reads values from the file", () => {
    const cfg = loadConfigFrom(
      { httpProxy: "http://h:1", maxRetries: 3, backoffMs: 10, maxBackoffMs: 20 },
      {}
    );
    expect(cfg).toEqual({
      httpProxy: "http://h:1",
      httpProxies: ["http://h:1"],
      maxRetries: 3,
      backoffMs: 10,
      maxBackoffMs: 20,
      fallbackUrl: "",
      fallbackModel: "",
      fallbackApiKey: "",
      rankingUrl: "https://models.dev/models.json?type=all",
      alwaysOnProxy: false,
      proxyError: "",
    });
  });

  it("lets env override file values", () => {
    const cfg = loadConfigFrom(
      { httpProxy: "http://file:1", maxRetries: 3, backoffMs: 10 },
      {
        OPENCODE_FREE_HTTP_PROXY: "http://env:2",
        OPENCODE_FREE_MAX_RETRIES: "7",
        OPENCODE_FREE_BACKOFF_MS: "5",
        OPENCODE_FREE_MAX_BACKOFF_MS: "50",
      }
    );
    expect(cfg).toEqual({
      httpProxy: "http://env:2",
      httpProxies: ["http://env:2"],
      maxRetries: 7,
      backoffMs: 5,
      maxBackoffMs: 50,
      fallbackUrl: "",
      fallbackModel: "",
      fallbackApiKey: "",
      rankingUrl: "https://models.dev/models.json?type=all",
      alwaysOnProxy: false,
      proxyError: "",
    });
  });

  it("builds an ordered, deduped proxy pool from the file and env", () => {
    const cfg = loadConfigFrom(
      { httpProxy: "http://p1:1", httpProxies: ["http://p1:1", "http://p2:2", "http://p3:3"] },
      { OPENCODE_FREE_HTTP_PROXIES: "http://p2:2, http://p4:4" }
    );
    expect(cfg.httpProxies).toEqual(["http://p1:1", "http://p2:2", "http://p4:4", "http://p3:3"]);
    expect(cfg.httpProxy).toBe("http://p1:1");
  });

  it("accepts a pool with no single httpProxy", () => {
    const cfg = loadConfigFrom({ httpProxies: ["http://p1:1", "http://p2:2"] }, {});
    expect(cfg.httpProxy).toBe("http://p1:1");
    expect(cfg.httpProxies).toEqual(["http://p1:1", "http://p2:2"]);
  });

  it("rejects a malformed proxy-pool entry", () => {
    expect(() => loadConfigFrom({ httpProxies: ["ftp://bad:21"] }, {})).toThrow(
      /proxy scheme must be/
    );
  });

  it("throws when neither httpProxy nor httpProxies is set", () => {
    expect(() => loadConfigFrom({}, {})).toThrow(/httpProxy is not set/);
  });

  it("reads fallback settings from the file and env", () => {
    const fromFile = loadConfigFrom(
      {
        httpProxy: "http://h:1",
        fallbackUrl: "https://fb.h/v1",
        fallbackModel: "fb/model:free",
        fallbackApiKey: "k",
      },
      {}
    );
    expect([fromFile.fallbackUrl, fromFile.fallbackModel, fromFile.fallbackApiKey]).toEqual([
      "https://fb.h/v1",
      "fb/model:free",
      "k",
    ]);

    const fromEnv = loadConfigFrom(
      { httpProxy: "http://h:1", fallbackUrl: "https://file.h", fallbackModel: "file-m" },
      {
        OPENCODE_FREE_FALLBACK_URL: "https://env.h",
        OPENCODE_FREE_FALLBACK_MODEL: "env-m",
        OPENCODE_FREE_FALLBACK_API_KEY: "env-k",
      }
    );
    expect([fromEnv.fallbackUrl, fromEnv.fallbackModel, fromEnv.fallbackApiKey]).toEqual([
      "https://env.h",
      "env-m",
      "env-k",
    ]);
  });

  it("treats an empty fallback URL as disabled even when a model is set", () => {
    expect(loadConfigFrom({ httpProxy: "http://h:1", fallbackModel: "m" }, {}).fallbackUrl).toBe(
      ""
    );
  });

  it("rejects a malformed fallback URL", () => {
    expect(() =>
      loadConfigFrom({ httpProxy: "http://h:1", fallbackUrl: "not a url", fallbackModel: "m" }, {})
    ).toThrow(/fallbackUrl is not a valid URL/);
  });

  it("rejects a non-http fallback scheme", () => {
    expect(() =>
      loadConfigFrom(
        { httpProxy: "http://h:1", fallbackUrl: "ftp://fb:21", fallbackModel: "m" },
        {}
      )
    ).toThrow(/fallbackUrl scheme must be/);
  });

  it("reads and validates the ranking catalog URL", () => {
    expect(
      loadConfigFrom({ httpProxy: "http://h:1" }, { OPENCODE_FREE_RANKING_URL: "https://rank.h/x" })
        .rankingUrl
    ).toBe("https://rank.h/x");
    expect(
      loadConfigFrom({ httpProxy: "http://h:1", rankingUrl: "https://rank.h/file.json" }, {})
        .rankingUrl
    ).toBe("https://rank.h/file.json");
    expect(() => loadConfigFrom({ httpProxy: "http://h:1", rankingUrl: "nope" }, {})).toThrow(
      /rankingUrl is not a valid URL/
    );
  });

  it("requires a fallback model when a fallback URL is set", () => {
    expect(() =>
      loadConfigFrom({ httpProxy: "http://h:1", fallbackUrl: "https://fb.h/v1" }, {})
    ).toThrow(/fallbackModel is required/);
  });

  it("clamps maxRetries to [0,100]", () => {
    expect(loadConfigFrom({ httpProxy: "http://h:1", maxRetries: 999 }, {}).maxRetries).toBe(100);
    expect(loadConfigFrom({ httpProxy: "http://h:1", maxRetries: -5 }, {}).maxRetries).toBe(0);
  });

  it("truncates fractional numerics", () => {
    expect(loadConfigFrom({ httpProxy: "http://h:1", maxRetries: 3.9 }, {}).maxRetries).toBe(3);
  });

  it("clamps backoffMs to [0,60000]", () => {
    expect(loadConfigFrom({ httpProxy: "http://h:1", backoffMs: -1 }, {}).backoffMs).toBe(0);
    expect(loadConfigFrom({ httpProxy: "http://h:1", backoffMs: 1e9 }, {}).backoffMs).toBe(60000);
  });

  it("clamps maxBackoffMs to [0,120000]", () => {
    expect(loadConfigFrom({ httpProxy: "http://h:1", maxBackoffMs: 1e9 }, {}).maxBackoffMs).toBe(
      120000
    );
  });

  it("raises maxBackoffMs to at least backoffMs", () => {
    const cfg = loadConfigFrom({ httpProxy: "http://h:1", backoffMs: 5000, maxBackoffMs: 100 }, {});
    expect(cfg.maxBackoffMs).toBe(5000);
  });

  it("throws on a non-numeric retry value", () => {
    expect(() =>
      loadConfigFrom({ httpProxy: "http://h:1" }, { OPENCODE_FREE_MAX_RETRIES: "abc" })
    ).toThrow(/invalid numeric value/);
  });

  it("throws when neither env nor file provides a proxy (empty fallback branch)", () => {
    expect(() => loadConfigFrom({}, {})).toThrow(/httpProxy is not set/);
  });
});

describe("bootstrapConfigFile", () => {
  let tmp: string;
  const baseEnv = (): ConfigEnv => ({
    platform: "linux",
    env: { XDG_CONFIG_HOME: tmp },
    home: tmp,
  });

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "fpr-boot-"));
  });
  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  it("writes the template into a fresh config dir and returns its path", () => {
    const written = bootstrapConfigFile(baseEnv(), []);
    expect(written).toBe(join(tmp, "opencode", "free-proxy-router.json"));
    const parsed = JSON.parse(readFileSync(written as string, "utf8"));
    expect(parsed).toEqual({
      httpProxy: "",
      maxRetries: 10,
      backoffMs: 1000,
      maxBackoffMs: 15000,
      alwaysOnProxy: false,
    });
  });

  it("is idempotent — declines once the target file exists", () => {
    const first = bootstrapConfigFile(baseEnv(), []);
    expect(first).not.toBeNull();
    expect(bootstrapConfigFile(baseEnv(), [])).toBeNull();
  });

  it("declines when a candidate config already exists", () => {
    const existing = join(tmp, "existing.json");
    writeFileSync(existing, "{}");
    expect(bootstrapConfigFile(baseEnv(), [existing])).toBeNull();
  });

  it("returns null instead of throwing when the dir cannot be created", () => {
    // Point XDG at a path whose parent is a file, so mkdirSync fails.
    const filePath = join(tmp, "not-a-dir");
    writeFileSync(filePath, "x");
    const env: ConfigEnv = { platform: "linux", env: { XDG_CONFIG_HOME: filePath }, home: tmp };
    expect(bootstrapConfigFile(env, [])).toBeNull();
  });
});

describe("loadConfig (from real candidate list)", () => {
  let tmp: string;
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "fpr-load-"));
  });
  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  it("loads config from the user config dir when present", () => {
    const dir = join(tmp, "opencode");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "free-proxy-router.json"),
      JSON.stringify({ httpProxy: "http://dir:1", maxRetries: 2 })
    );
    const cfg = loadConfig({ platform: "linux", env: { XDG_CONFIG_HOME: tmp }, home: tmp });
    expect(cfg.httpProxy).toBe("http://dir:1");
    expect(cfg.maxRetries).toBe(2);
  });
});
