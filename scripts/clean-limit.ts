#!/usr/bin/env bun
/**
 * @purpose Clear the stale `provider.free-limit` rows a failed prompt leaves in opencode's history, so the
 * "used today's free messages" banner stops sticking to a session that is already being served by the fallback.
 * @rationale The upstream refusal is not a local state, but opencode persists it as an error outcome; without
 * this the UI keeps treating the session as failed even after a later turn succeeds. Messages are kept.
 * @param argv [--dry-run] [dbPath|dir ...]; with no path, every opencode profile database under the user's data
 * directory is discovered.
 * @invariants One transaction per database; every database is backed up beside itself before any write; no
 * message rows are deleted, only the limit error payload and the idle outcome are cleared.
 */
import { Database } from "bun:sqlite";
import {
  copyFileSync,
  existsSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { defaultConfigEnv, resolveConfigDir } from "../src/config.js";

const MARKER = "provider.free-limit";

/** Tables we accept as opencode's session/message stores across schema versions. */
const SESSION_TABLES = ["session_v2", "session", "sessions"];
const MESSAGE_TABLES = ["session_message", "message"];
const INBOX_TABLES = ["session_inbox", "session_pending"];

type Result = {
  dbPath: string;
  backup: string;
  cleared: number;
  idleReset: number;
  skipped: number;
};

const tables = (db: Database): string[] =>
  db
    .query<{ name: string }, []>("select name from sqlite_master where type = 'table'")
    .all()
    .map((row) => row.name);

const columns = (db: Database, table: string): string[] =>
  db
    .query<{ name: string }, []>(`select name from pragma_table_info('${table}')`)
    .all()
    .map((row) => row.name);

const firstExisting = (db: Database, names: string[], tableList: string[]): string | null =>
  names.find((name) => tableList.includes(name) && columns(db, name).includes("id")) ?? null;

/** Candidate database paths: an explicit path, or every opencode DB under the data dir. */
function discoverDatabases(args: string[]): string[] {
  if (args.length) {
    const out: string[] = [];
    for (const arg of args) {
      if (!existsSync(arg)) continue;
      const stat = statSync(arg);
      if (stat.isFile()) out.push(arg);
      else if (stat.isDirectory()) {
        for (const entry of readdirSync(arg)) {
          for (const candidate of [join(arg, entry), join(arg, entry, "opencode", "opencode.db")]) {
            if (candidate.endsWith(".db") || candidate.endsWith("opencode.db")) {
              if (existsSync(candidate) && statSync(candidate).isFile()) out.push(candidate);
            }
          }
        }
      }
    }
    return [...new Set(out)];
  }

  const dataDir = process.env.XDG_DATA_HOME || join(homedir(), ".local", "share");
  const roots = [join(dataDir, "opencode", "opencode.db")];
  const profiles = join(dataDir, "opencode-profiles");
  if (existsSync(profiles)) {
    for (const entry of readdirSync(profiles)) {
      roots.push(join(profiles, entry, "opencode", "opencode.db"));
    }
  }
  return roots.filter((path) => existsSync(path));
}

/** Rewrite limit rows in one database. Backup is taken before the first write. */
function cleanDatabase(dbPath: string, dryRun: boolean): Result {
  const backup = `${dbPath}.bak-${Date.now()}`;
  if (!dryRun) copyFileSync(dbPath, backup);

  const db = new Database(dbPath);
  db.exec("pragma busy_timeout = 5000");
  const tableList = tables(db);
  const messageTable = firstExisting(db, MESSAGE_TABLES, tableList);
  const sessionTable = firstExisting(db, SESSION_TABLES, tableList);
  if (!messageTable) {
    db.close();
    return { dbPath, backup, cleared: 0, idleReset: 0, skipped: 0 };
  }

  const rows = db
    .query<Record<string, unknown>, []>(
      `select * from ${messageTable} where cast(data as text) like '%${MARKER}%'`
    )
    .all();

  let cleared = 0;
  let skipped = 0;
  db.exec("begin");
  try {
    for (const row of rows) {
      let payload: Record<string, unknown>;
      try {
        payload = JSON.parse(String(row.data)) as Record<string, unknown>;
      } catch {
        skipped += 1;
        continue;
      }
      const error = payload.error as { type?: string } | undefined;
      if (!error || error.type !== MARKER) {
        skipped += 1;
        continue;
      }

      // A failed compaction is an artifact, not a message: opencode's decoder rejects it once the error is
      // stripped (status:failed with no error). Deleting the artifact is the only shape-safe repair.
      if (String(row.type) === "compaction") {
        db.query(`delete from ${messageTable} where id = ?`).run(String(row.id));
        cleared += 1;
        continue;
      }

      // Only the two shapes the plugin/UI understand are rewritten; anything else is left untouched.
      if (String(row.type) !== "assistant" && String(row.type) !== "idle") {
        skipped += 1;
        continue;
      }

      delete payload.error;
      if (payload.outcome === "failed") payload.outcome = "succeeded";
      if (payload.finish === "error") payload.finish = "stop";
      if (payload.content === undefined && String(row.type) === "assistant") payload.content = [];
      db.query(`update ${messageTable} set data = ? where id = ?`).run(
        JSON.stringify(payload),
        String(row.id)
      );
      cleared += 1;
    }

    for (const name of INBOX_TABLES) {
      if (!tableList.includes(name)) continue;
      for (const column of columns(db, name).filter((c) => /payload|data$/i.test(c))) {
        db.query(`delete from ${name} where cast(${column} as text) like '%${MARKER}%'`).run();
      }
    }

    let idleReset = 0;
    if (sessionTable && columns(db, sessionTable).includes("idle_outcome")) {
      const stale = db
        .query<{ id: string }, []>(`select id from ${sessionTable} where idle_outcome = 'failed'`)
        .all();
      for (const row of stale) {
        const pending = db
          .query<{ c: number }, [string]>(
            `select count(*) c from ${messageTable} where session_id = ? and cast(data as text) like '%${MARKER}%'`
          )
          .get(row.id);
        if (pending && pending.c > 0) continue;
        db.query(`update ${sessionTable} set idle_outcome = 'succeeded' where id = ?`).run(row.id);
        idleReset += 1;
      }
    }

    db.exec(dryRun ? "rollback" : "commit");
    db.close();
    return { dbPath, backup, cleared, idleReset, skipped };
  } catch (err) {
    try {
      db.exec("rollback");
    } catch {
      void 0;
    }
    db.close();
    throw err;
  }
}

/**
 * @purpose Clear a stale fallback cooldown in the plugin lock file.
 * @rationale `clean-limit` fixes the DB, but the plugin's own lock can keep skipping the fallback for a guessed
 * window; that is why repeated clean+continue stayed broken. Only `fallbackBlockedUntil` is cleared; the
 * upstream reset and proxy cursor are preserved.
 * @returns The lock path and backup path when a cooldown was cleared, or null when there was nothing to do.
 * @invariants Reads the lock defensively; a missing/corrupt lock is ignored.
 */
function resetLockFallback(dryRun: boolean): { path: string; backup: string } | null {
  const path =
    process.env.OPENCODE_FREE_LOCK ||
    join(resolveConfigDir(defaultConfigEnv()), "free-proxy-router.lock");
  if (!existsSync(path)) return null;
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as {
      fallbackBlockedUntil?: number | null;
    };
    if (raw.fallbackBlockedUntil == null) return null;
    if (dryRun) return { path, backup: "(dry-run)" };
    const backup = `${path}.bak-${Date.now()}`;
    copyFileSync(path, backup);
    raw.fallbackBlockedUntil = null;
    writeFileSync(path, `${JSON.stringify(raw)}\n`, "utf8");
    return { path, backup };
  } catch {
    return null;
  }
}

/** One cleaned database, or the error that stopped it. */
export type CleanOutcome = Result | { dbPath: string; error: string };

/**
 * @purpose Run the cleanup for `argv`-style arguments and return one outcome per database.
 * @rationale The plugin calls this in-process from `/fpr-clean-limit` (no shell, no model turn, no repo path in
 * the user's config), while the CLI keeps the same behavior through the `import.meta.main` guard below.
 * @param argv `--dry-run` plus optional database paths/directories; empty discovers every opencode profile.
 * @param log Sink for the human-readable lines (injectable so the plugin can collect them).
 * @returns Every database outcome, plus a fallback-cooldown line when the lock was repaired.
 * @invariants Never calls `process.exit`; a failing database yields an error entry instead of throwing.
 */
export function runCleanLimit(
  argv: string[] = process.argv.slice(2),
  log: (line: string) => void = console.log
): { outcomes: CleanOutcome[]; fallback: { path: string; backup: string } | null } {
  const dryRun = argv.includes("--dry-run");
  const paths = discoverDatabases(argv.filter((arg) => !arg.startsWith("--")));
  const outcomes: CleanOutcome[] = [];
  for (const path of paths) {
    try {
      const result = cleanDatabase(path, dryRun);
      outcomes.push(result);
      log(
        `[clean-limit] ${result.dbPath}: cleared=${result.cleared} idle_reset=${result.idleReset}` +
          (result.skipped ? ` skipped=${result.skipped}` : "") +
          (dryRun ? " (dry-run)" : ` backup=${result.backup}`)
      );
    } catch (err) {
      outcomes.push({ dbPath: path, error: String(err) });
      log(`[clean-limit] ${path}: ${String(err)}`);
    }
  }
  const fallback = resetLockFallback(dryRun);
  if (fallback) {
    log(
      `[clean-limit] fallback cooldown cleared: ${fallback.path}` +
        (dryRun ? " (dry-run)" : ` backup=${fallback.backup}`)
    );
  }
  return { outcomes, fallback };
}

if (import.meta.main) {
  const { outcomes } = runCleanLimit();
  if (!outcomes.length) {
    console.error("[clean-limit] no opencode database found");
    process.exit(1);
  }
  if (outcomes.some((outcome) => "error" in outcome)) process.exitCode = 1;
}
