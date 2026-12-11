#!/usr/bin/env bun
/**
 * @purpose Install the `/fpr-*` opencode slash commands into every opencode config on this machine.
 * @rationale The plugin's helper work (DB cleanup, lock reset, status) otherwise needs a shell and a repo path;
 * slash commands keep it one keystroke inside opencode. The command body is a prompt because opencode commands
 * hand a template to the current agent, which then runs the shell command.
 * @param argv [--dry-run] [--config <path> ...]; with no config, the global config plus every profile is updated.
 * @invariants Idempotent; writes a backup before touching a config; never changes plugins, providers, or other
 * commands; skips files that are not valid JSON.
 */
import {
  copyFileSync,
  existsSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

const root = dirname(import.meta.dir);
const configDir = process.env.XDG_CONFIG_HOME || join(homedir(), ".config");
const dryRun = process.argv.includes("--dry-run");
const explicit = process.argv
  .map((arg, index, all) => (arg === "--config" ? all[index + 1] : null))
  .filter((arg): arg is string => !!arg);

const command = (description: string, body: string) => ({ description, template: body });

const COMMANDS = {
  "fpr-clean-limit": command(
    "Clear stale provider.free-limit rows and the plugin fallback cooldown",
    `Run this shell command from ${root} and show its output exactly. Do not edit files.\n\nbun run clean-limit`
  ),
  "fpr-reset-lock": command(
    "Drop the free-proxy-router lock and clean the stale limit state",
    `Run this shell command from ${root} and show its output exactly. Do not edit files.\n\nrm -f ~/.config/opencode/free-proxy-router.lock && bun run clean-limit`
  ),
  "fpr-status": command(
    "Show the free-proxy-router lock, config, and installed version (credentials redacted)",
    `Report the free-proxy-router state without printing proxy credentials. Run these from ${root}:\n\n` +
      `cat ~/.config/opencode/free-proxy-router.lock\n` +
      `oc-free plugin list\n\n` +
      `Then read ${root}/package.json and report its version. Redact any user:password inside httpProxy.`
  ),
};

function candidates(): string[] {
  if (explicit.length) return explicit;
  const out = [join(configDir, "opencode", "opencode.json")];
  const opencode = join(configDir, "opencode");
  if (existsSync(opencode)) {
    for (const entry of readdirSync(opencode)) {
      if (/^oc-.*-profile\.json$/.test(entry)) out.push(join(opencode, entry));
    }
  }
  const profiles = join(configDir, "opencode-profiles");
  if (existsSync(profiles)) {
    for (const entry of readdirSync(profiles)) {
      out.push(join(profiles, entry, "opencode.json"));
    }
  }
  return out.filter((path) => existsSync(path));
}

const seen = new Set<string>();
let updated = 0;
for (const path of candidates()) {
  let real: string;
  try {
    real = realpathSync(path);
  } catch {
    continue;
  }
  if (seen.has(real)) continue;
  seen.add(real);
  try {
    const raw = readFileSync(path, "utf8");
    const config = JSON.parse(raw) as { commands?: Record<string, unknown> };
    config.commands = { ...(config.commands ?? {}), ...COMMANDS };
    if (dryRun) {
      console.log(`[fpr-commands] ${path}: would update`);
      continue;
    }
    copyFileSync(path, `${path}.bak-${Date.now()}`);
    writeFileSync(path, `${JSON.stringify(config, null, 2)}\n`, "utf8");
    console.log(`[fpr-commands] ${path}: updated`);
    updated += 1;
  } catch (err) {
    console.error(`[fpr-commands] ${path}: skipped (${String(err)})`);
  }
}
console.log(`[fpr-commands] done: ${updated} config(s) updated`);
