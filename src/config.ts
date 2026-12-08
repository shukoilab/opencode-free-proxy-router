import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * @purpose Plugin config, resolved once from the opencode config dir plus OPENCODE_FREE_* env overrides.
 * @invariants maxRetries >= 0; backoffMs/maxBackoffMs >= 0; maxBackoffMs >= backoffMs; httpProxy is a valid http(s) URL.
 */
export interface Config {
  httpProxy: string;
  maxRetries: number;
  backoffMs: number;
  maxBackoffMs: number;
}

/** The raw shape read from the config file (all optional; env overrides win). */
export interface ConfigFile {
  httpProxy?: string;
  maxRetries?: number;
  backoffMs?: number;
  maxBackoffMs?: number;
}

/**
 * @purpose Inputs that determine where config lives — injected so resolution is testable across platforms.
 * @invariants Defaults come from the live process; overriding any field never touches the real environment.
 */
export interface ConfigEnv {
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  home: string;
}

/** File name inside the opencode config dir, derived from the plugin id. */
const CONFIG_NAME = "free-proxy-router.json";

/** Template written on first run so users have a file to edit. */
const CONFIG_TEMPLATE: ConfigFile = {
  httpProxy: "",
  maxRetries: 10,
  backoffMs: 1000,
  maxBackoffMs: 15000,
};

/**
 * @purpose Build a ConfigEnv from the live process.
 * @invariants Reads process.platform, process.env, and os.homedir() exactly once per call.
 */
export function defaultConfigEnv(): ConfigEnv {
  return { platform: process.platform, env: process.env, home: homedir() };
}

/**
 * @purpose Resolve opencode's user config directory, matching opencode's own XDG-aware layout on every OS.
 * @rationale linux: $XDG_CONFIG_HOME||~/.config; darwin: ~/Library/Application Support; win32: %APPDATA%. All suffixed "/opencode".
 * @invariants Returns an absolute path string; never touches the filesystem.
 */
export function resolveConfigDir(c: ConfigEnv): string {
  let base: string;
  if (c.platform === "win32") {
    base = c.env.APPDATA || join(c.home, "AppData", "Roaming");
  } else if (c.platform === "darwin") {
    base = join(c.home, "Library", "Application Support");
  } else {
    base = c.env.XDG_CONFIG_HOME || join(c.home, ".config");
  }
  return join(base, "opencode");
}

/**
 * @purpose Ordered config file candidates: user config dir first, then the plugin package dir (legacy).
 * @rationale The plugin-dir copy keeps back-compat for checkouts that already wrote config.json next to index.ts.
 */
export function configFileCandidates(c: ConfigEnv): string[] {
  return [
    join(resolveConfigDir(c), CONFIG_NAME),
    join(dirname(fileURLToPath(import.meta.url)), "..", "config.json"),
  ];
}

/**
 * @purpose Parse and validate the HTTP proxy URL used by Bun fetch's `proxy` option.
 * @throws Error when missing or not an http(s) URL (fail-closed: no proxy, no traffic).
 */
export function requireProxyUrl(raw: string): string {
  if (!raw) {
    throw new Error(
      `[free-proxy-router] FATAL: httpProxy belum diisi di ${CONFIG_NAME} maupun OPENCODE_FREE_HTTP_PROXY.`
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`[free-proxy-router] FATAL: httpProxy bukan URL valid: ${raw}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(
      `[free-proxy-router] FATAL: skema proxy harus http:// atau https:// (ditemukan ${parsed.protocol}).`
    );
  }
  return raw;
}

/**
 * @purpose Coerce an env/config value to a non-negative integer within [min, max].
 * @throws Error when the value is not a finite number.
 */
function num(value: unknown, fallback: number, min: number, max: number): number {
  const n = Number(value ?? fallback);
  if (!Number.isFinite(n)) {
    throw new Error(`[free-proxy-router] FATAL: nilai numerik tidak valid: ${String(value)}`);
  }
  return Math.min(Math.max(Math.trunc(n), min), max);
}

/**
 * @purpose Parse a config file into a ConfigFile, mapping any read/parse failure to a fatal error.
 * @throws Error when the file exists but is not valid JSON.
 */
export function parseConfigFile(path: string): ConfigFile {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as ConfigFile;
  } catch (err) {
    throw new Error(`[free-proxy-router] FATAL: gagal parsing ${path}: ${String(err)}`);
  }
}

/**
 * @purpose Find and read the first existing config file from the candidate list.
 * @returns The parsed object and the path used, or an empty object when none exists.
 * @throws Error when a config file exists but is not valid JSON.
 */
export function readConfigFile(candidates: string[]): { file: ConfigFile; path: string | null } {
  for (const path of candidates) {
    if (!existsSync(path)) continue;
    return { file: parseConfigFile(path), path };
  }
  return { file: {}, path: null };
}

/**
 * @purpose Write the template config into the opencode config dir if no config file exists yet.
 * @rationale Makes install self-documenting: the user finds a ready-to-edit file in a predictable place.
 * @param c Environment used to resolve the config dir.
 * @param candidates Existing-config candidates to check (injectable for tests; defaults to the real list).
 * @returns The path written, or null when a config already exists or the dir cannot be created.
 * @invariants Never overwrites an existing file; swallows write errors (bootstrap is best-effort).
 */
export function bootstrapConfigFile(
  c: ConfigEnv = defaultConfigEnv(),
  candidates: string[] = configFileCandidates(c)
): string | null {
  const target = join(resolveConfigDir(c), CONFIG_NAME);
  if (existsSync(target) || candidates.some((p) => existsSync(p))) return null;
  try {
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, `${JSON.stringify(CONFIG_TEMPLATE, null, 2)}\n`, "utf8");
    return target;
  } catch {
    return null;
  }
}

/**
 * @purpose Merge a parsed config file with OPENCODE_FREE_* env overrides and validate the result.
 * @rationale Proxy and retry policy are operational values, so they stay external and env-overridable.
 * @throws Error on a missing/malformed proxy URL, a non-numeric value, or out-of-range bounds.
 * @invariants Env wins over file over defaults; numeric values are clamped; maxBackoffMs >= backoffMs.
 */
export function loadConfigFrom(file: ConfigFile, env: NodeJS.ProcessEnv): Config {
  const backoffMs = num(env.OPENCODE_FREE_BACKOFF_MS ?? file.backoffMs, 1000, 0, 60_000);
  const maxBackoffMs = Math.max(
    backoffMs,
    num(env.OPENCODE_FREE_MAX_BACKOFF_MS ?? file.maxBackoffMs, 15_000, 0, 120_000)
  );

  return {
    httpProxy: requireProxyUrl(env.OPENCODE_FREE_HTTP_PROXY ?? file.httpProxy ?? ""),
    maxRetries: num(env.OPENCODE_FREE_MAX_RETRIES ?? file.maxRetries, 8, 0, 100),
    backoffMs,
    maxBackoffMs,
  };
}

/**
 * @purpose Load, resolve, and validate plugin configuration for a given environment.
 * @invariants Thin composition of candidate resolution, file read, and loadConfigFrom.
 */
export function loadConfig(c: ConfigEnv = defaultConfigEnv()): Config {
  const { file } = readConfigFile(configFileCandidates(c));
  return loadConfigFrom(file, c.env);
}
