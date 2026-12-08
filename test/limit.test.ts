import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createLimitStore,
  DEFAULT_TTL_MS,
  isLimitResponse,
  parseRetryAfter,
} from "../src/limit.js";

describe("parseRetryAfter", () => {
  it("parses delta-seconds", () => {
    expect(parseRetryAfter("120", 0)).toBe(120_000);
  });

  it("returns null for zero/negative delta-seconds", () => {
    expect(parseRetryAfter("0", 0)).toBeNull();
  });

  it("parses an HTTP-date relative to now", () => {
    const now = Date.parse("2026-01-01T00:00:00Z");
    expect(parseRetryAfter("Thu, 01 Jan 2026 00:01:00 GMT", now)).toBe(60_000);
  });

  it("returns null for an HTTP-date in the past", () => {
    const now = Date.parse("2026-01-01T00:00:00Z");
    expect(parseRetryAfter("Wed, 31 Dec 2025 00:00:00 GMT", now)).toBeNull();
  });

  it("returns null for missing/empty/garbage", () => {
    expect(parseRetryAfter(null, 0)).toBeNull();
    expect(parseRetryAfter(undefined, 0)).toBeNull();
    expect(parseRetryAfter("   ", 0)).toBeNull();
    expect(parseRetryAfter("not-a-date", 0)).toBeNull();
  });
});

describe("isLimitResponse", () => {
  it("treats 429 as a limit", () => {
    expect(isLimitResponse(429)).toBe(true);
  });

  it("detects the FreeUsageLimitError body on any status", () => {
    expect(isLimitResponse(402, '{"code":"FreeUsageLimitError"}')).toBe(true);
  });

  it("is false for other statuses and bodies", () => {
    expect(isLimitResponse(500)).toBe(false);
    expect(isLimitResponse(200, "ok")).toBe(false);
    expect(isLimitResponse(200, null)).toBe(false);
  });
});

describe("createLimitStore (in-memory)", () => {
  it("starts unlocked", () => {
    const s = createLimitStore("", () => 0);
    expect(s.isLocked(0)).toBe(false);
    expect(s.remainingMs(0)).toBe(0);
    expect(s.snapshot()).toEqual({ resetAt: null });
    expect(s.path).toBe("");
  });

  it("locks for the default TTL when none is given", () => {
    const now = () => 1000;
    const s = createLimitStore("", now);
    const resetAt = s.lock(undefined, 1000);
    expect(resetAt).toBe(1000 + DEFAULT_TTL_MS);
    expect(s.isLocked(1000)).toBe(true);
    expect(s.isLocked(999)).toBe(true);
    expect(s.isLocked(1000 + DEFAULT_TTL_MS)).toBe(false);
  });

  it("expires exactly at resetAt", () => {
    const s = createLimitStore("", () => 0);
    s.lock(500, 0);
    expect(s.isLocked(499)).toBe(true);
    expect(s.isLocked(500)).toBe(false);
  });

  it("clamps a non-positive TTL to at least 1ms", () => {
    const s = createLimitStore("", () => 0);
    expect(s.lock(0, 0)).toBe(1);
    expect(s.lock(-100, 0)).toBe(1);
  });

  it("clear() unlocks", () => {
    const s = createLimitStore("", () => 0);
    s.lock(1000, 0);
    s.clear();
    expect(s.isLocked(0)).toBe(false);
    expect(s.snapshot()).toEqual({ resetAt: null });
  });
});

describe("createLimitStore (file-backed)", () => {
  let dir: string;
  let path: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "fpr-limit-"));
    path = join(dir, "lock.json");
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("persists the lock atomically and reloads it", () => {
    const s = createLimitStore(path, () => 1000);
    s.lock(5000, 1000);
    const onDisk = JSON.parse(readFileSync(path, "utf8"));
    expect(onDisk).toEqual({ resetAt: 6000 });
    // A fresh store over the same file sees the lock (restart survival).
    const reloaded = createLimitStore(path, () => 1000);
    expect(reloaded.isLocked(1000)).toBe(true);
    expect(reloaded.remainingMs(1000)).toBe(5000);
  });

  it("clear() persists the unlock", () => {
    const s = createLimitStore(path, () => 0);
    s.lock(1000, 0);
    s.clear();
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ resetAt: null });
    expect(createLimitStore(path).isLocked(0)).toBe(false);
  });

  it("tolerates a corrupt lock file (treated as unlocked)", () => {
    writeFileSync(path, "{not json");
    const s = createLimitStore(path, () => 0);
    expect(s.isLocked(0)).toBe(false);
  });

  it("ignores a non-finite resetAt in the file", () => {
    writeFileSync(path, JSON.stringify({ resetAt: "abc" }));
    expect(createLimitStore(path, () => 0).isLocked(0)).toBe(false);
  });

  it("returns a copy from snapshot() (no aliasing)", () => {
    const s = createLimitStore(path, () => 0);
    s.lock(1000, 0);
    const snap = s.snapshot();
    snap.resetAt = 0;
    expect(s.snapshot().resetAt).toBe(1000);
  });

  it("swallows write failures but still enforces the lock in-memory", () => {
    // Point the lock "file" at a path where writing fails (a directory), so writeLock's catch is hit.
    const s = createLimitStore(dir, () => 0);
    s.lock(1000, 0);
    expect(s.isLocked(0)).toBe(true); // memory authoritative even though the write failed
  });
});
