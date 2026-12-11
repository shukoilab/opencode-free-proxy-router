/**
 * Deterministic end-to-end test for `scripts/clean-limit.ts`:
 * seeds a small opencode-shaped SQLite DB, runs the CLI, and verifies the limit rows are cleared while
 * every message row survives and the idle outcome is reset.
 * Run: bun test/cleanup.e2e.mjs
 */
import { Database } from "bun:sqlite";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = new URL("..", import.meta.url).pathname;
const results = [];
const assert = (name, cond, extra = "") => {
  results.push({ name, ok: !!cond, extra });
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}${extra ? `  :: ${extra}` : ""}`);
};

const dir = mkdtempSync(join(tmpdir(), "fpr-cleanup-"));
const dbPath = join(dir, "opencode.db");
const db = new Database(dbPath);
db.exec(`
  create table session_v2 (id text primary key, idle_outcome text);
  create table session_message (id text primary key, session_id text, type text, data text);
  create table session_inbox (id text primary key, session_id text, payload text);
`);
const limitData = JSON.stringify({
  error: { type: "provider.free-limit", message: "Free usage limit reached." },
  outcome: "failed",
  finish: "error",
});
const compactionData = JSON.stringify({
  status: "failed",
  reason: "auto",
  error: { type: "provider.free-limit", message: "Free usage limit reached." },
});
db.query("insert into session_v2 values (?, 'failed')").run("ses_a");
db.query("insert into session_v2 values (?, 'succeeded')").run("ses_b");
db.query("insert into session_message values (?, ?, ?, ?)").run(
  "msg_1",
  "ses_a",
  "assistant",
  limitData
);
db.query("insert into session_message values (?, ?, ?, ?)").run(
  "msg_2",
  "ses_a",
  "assistant",
  JSON.stringify({ outcome: "succeeded", text: "hi" })
);
db.query("insert into session_message values (?, ?, ?, ?)").run(
  "msg_compact",
  "ses_a",
  "compaction",
  compactionData
);
db.query("insert into session_inbox values (?, ?, ?)").run(
  "inbox_1",
  "ses_a",
  JSON.stringify({ error: { type: "provider.free-limit" } })
);
db.close();

const lockPath = join(dir, "free-proxy-router.lock");
writeFileSync(
  lockPath,
  JSON.stringify({ resetAt: 99999, proxyIndex: 1, fallbackBlockedUntil: 999999 })
);

const run = Bun.spawnSync(["bun", "scripts/clean-limit.ts", dbPath], {
  cwd: root,
  stdout: "pipe",
  stderr: "pipe",
  env: { ...process.env, OPENCODE_FREE_LOCK: lockPath },
});
const stdout = new TextDecoder().decode(run.stdout);
assert("clean-limit exits 0", run.exitCode === 0, stdout.trim());
assert("reports the cleared row", /cleared=2/.test(stdout));
assert("reports the idle reset", /idle_reset=1/.test(stdout));
assert("reports the fallback cooldown clear", /fallback cooldown cleared/.test(stdout));
const lock = JSON.parse(readFileSync(lockPath, "utf8"));
assert("fallback cooldown removed", lock.fallbackBlockedUntil === null, JSON.stringify(lock));
assert("proxy cursor preserved", lock.proxyIndex === 1, JSON.stringify(lock));

const check = new Database(dbPath, { readonly: true });
const remaining = check
  .query(
    "select count(*) c from session_message where cast(data as text) like '%provider.free-limit%'"
  )
  .get();
assert("limit payload removed", remaining.c === 0);
assert("message row kept", check.query("select count(*) c from session_message").get().c === 2);
assert(
  "failed compaction deleted",
  check.query("select count(*) c from session_message where id = 'msg_compact'").get().c === 0
);
assert(
  "idle outcome reset",
  check.query("select idle_outcome from session_v2 where id = 'ses_a'").get().idle_outcome ===
    "succeeded"
);
const repaired = JSON.parse(
  check.query("select data from session_message where id = 'msg_1'").get().data
);
assert("error payload dropped", repaired.error === undefined);
assert("outcome flipped", repaired.outcome === "succeeded");
assert("finish flipped", repaired.finish === "stop");
assert("inbox alert deleted", check.query("select count(*) c from session_inbox").get().c === 0);
check.close();

const backups = readdirSync(dir).filter((name) => name.startsWith("opencode.db.bak-"));
assert("backup written beside the db", backups.length === 1, backups.join(","));

rmSync(dir, { recursive: true, force: true });
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length === 0 ? 0 : 1);
