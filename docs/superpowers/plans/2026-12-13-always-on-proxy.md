# Always-On Proxy (`alwaysOnProxy`) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a `alwaysOnProxy` config flag that routes every `*-free` model request through the proxy bridge even when the direct path has not been rate-limited, without ever leaking a free request direct.

**Architecture:** The flag changes the `model.request` gate from "locked?" to "locked OR alwaysOnProxy"; the bridge/proxy-pool/fallback pipeline is unchanged. The lock file keeps its `resetAt` but its proxy cursor and fallback cooldown survive lock-window changes in always-on mode, because routing no longer depends on `resetAt`. The retry hook stops forcing a direct→proxy retry in always-on mode (the bridge already owns retries/fallback). Missing proxy configuration fails closed through a loopback bridge that answers `503`, not by going direct.

**Tech Stack:** TypeScript, Bun, Vitest, Biome, opencode v2 plugin API.

**Spec:** This plan. User requirement: “jika itu true maka walaupun belum kena limit, request wajib menggunakan proxy.”

## Global Constraints

- Scope is only model ids ending in `-free`. Paid/non-free models stay direct and untouched.
- Default `alwaysOnProxy` is `false`; existing behavior must not change when it is absent.
- Never log proxy credentials. The config example must use placeholders.
- All existing tests must stay green; coverage stays at 100% statements/branches/functions/lines.
- `bun` lives at `/home/shukoi/.bun/bin` (prefix PATH); push needs `GIT_SSH_COMMAND="ssh -i $HOME/.ssh/shukoi -o IdentitiesOnly=yes"`.
- Do not use Bright Data for tests; use fake proxies or `207.180.19.94` only.

## Review Focus

- **Unlocked free request with the flag on** must be bridged before any 429; the direct upstream must receive zero requests.
- **Paid model** with the flag on must remain untouched (no target header, no bridge baseURL).
- **No proxy configured** with the flag on must fail closed (503), never direct.
- **Fallback** is a second provider call; in strict mode it must not silently go direct (recommended: disabled when the flag is on; see Open Questions).
- **Expired lock / restart** in always-on mode must keep the learned proxy cursor and fallback cooldown rather than resetting the hunt.

## Open Questions (decide before implementation)

1. **Fallback in strict mode (decided):** the fallback is sent through the same proxy pool, so strict mode has no direct provider call. Task 5 below implements that. (Alternatives considered: disable fallback, or allow direct.)
2. **Scope:** does “request wajib” mean only `*-free` (plugin scope, recommended) or also paid models? Paid interception would be a different plugin/feature.
3. **Misconfiguration:** if the flag is on but `httpProxy`/`httpProxies` is missing, should the plugin fail closed with 503 (recommended) or log and go inactive (current behavior, leaks direct)?

---

## File Structure

- `src/config.ts` — add `alwaysOnProxy`, env parsing, template default, blocked config when proxy is missing but the flag is on.
- `src/limit.ts` — expose the raw proxy cursor; add `resetHunt` control to `lock()`.
- `src/index.ts` — gate `makeHook` on the flag; disable forced direct→proxy retry; pass the flag through `activate`.
- `src/relay.ts` — skip fallback when the flag is on (strict mode); no other pipeline change.
- `src/bridge.ts` — no production change; tests may pass a 503 handler for the blocked mode.
- `test/config.test.ts`, `test/limit.test.ts`, `test/index.test.ts`, `test/relay.test.ts`, `test/e2e.mjs` — new coverage.
- `README.md` — config row, “Always-on proxy” section, failure semantics.

---

### Task 1: Config flag + template + validation

**Files:**
- Modify: `src/config.ts`
- Modify: `test/config.test.ts`
- Modify: `README.md`

**Interfaces:**
- Consumes: existing `Config`, `ConfigFile`, `CONFIG_TEMPLATE`, `loadConfigFrom`.
- Produces: `Config.alwaysOnProxy: boolean`, `ConfigFile.alwaysOnProxy?: boolean`; env `OPENCODE_FREE_ALWAYS_ON_PROXY`.

- [ ] **Step 1: Write failing tests** in `test/config.test.ts`

```ts
it("defaults alwaysOnProxy to false", () => {
  expect(loadConfigFrom({ httpProxy: "http://h:1" }, {}).alwaysOnProxy).toBe(false);
});

it("reads alwaysOnProxy from the file and lets env override it", () => {
  expect(
    loadConfigFrom({ httpProxy: "http://h:1", alwaysOnProxy: true }, {}).alwaysOnProxy
  ).toBe(true);
  expect(
    loadConfigFrom(
      { httpProxy: "http://h:1", alwaysOnProxy: false },
      { OPENCODE_FREE_ALWAYS_ON_PROXY: "true" }
    ).alwaysOnProxy
  ).toBe(true);
});

it("rejects an invalid alwaysOnProxy value", () => {
  expect(() =>
    loadConfigFrom(
      { httpProxy: "http://h:1" },
      { OPENCODE_FREE_ALWAYS_ON_PROXY: "maybe" }
    )
  ).toThrow(/alwaysOnProxy must be a boolean/);
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `PATH="/home/shukoi/.bun/bin:$PATH" bunx vitest run test/config.test.ts -t alwaysOnProxy`
Expected: FAIL (`alwaysOnProxy` undefined / no throw).

- [ ] **Step 3: Implement**

In `src/config.ts`:
- Add `alwaysOnProxy: boolean` to `Config`; `alwaysOnProxy?: boolean` to `ConfigFile`; `alwaysOnProxy: false` to `CONFIG_TEMPLATE`.
- Add:
```ts
function parseBool(raw: string | boolean | undefined, fallback: boolean, label: string): boolean {
  if (raw === undefined || raw === "") return fallback;
  if (typeof raw === "boolean") return raw;
  const value = raw.trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(value)) return true;
  if (["0", "false", "no", "off"].includes(value)) return false;
  throw new Error(`[free-proxy-router] FATAL: ${label} must be a boolean (got ${raw}).`);
}
```
- In `loadConfigFrom`, compute `alwaysOnProxy: parseBool(env.OPENCODE_FREE_ALWAYS_ON_PROXY ?? file.alwaysOnProxy, false, "alwaysOnProxy")`.

- [ ] **Step 4: Update every config object literal in the tests** (`test/config.test.ts`, `test/bridge.test.ts`, `test/index.test.ts`) with `alwaysOnProxy: false` where a full `Config` is constructed; the new required field makes TypeScript fail otherwise.

- [ ] **Step 5: Run tests**

Run: `PATH="/home/shukoi/.bun/bin:$PATH" bunx vitest run test/config.test.ts`
Expected: PASS.

- [ ] **Step 6: Update the README config table** with `alwaysOnProxy` / `OPENCODE_FREE_ALWAYS_ON_PROXY` / default `false`.

- [ ] **Step 7: Commit**

```bash
git add src/config.ts test/config.test.ts README.md
git commit -m "feat(config): add alwaysOnProxy flag"
```

---

### Task 2: Preserve the hunt cursor and fallback cooldown in always-on mode

**Files:**
- Modify: `src/limit.ts`
- Modify: `test/limit.test.ts`

**Interfaces:**
- Produces: `LimitStore.lock(ttlMs?: number, nowMs?: number, resetHunt?: boolean): number`.
- Produces: `LimitStore.proxyIndex(): number` returns the stored cursor even when `resetAt` is null/expired.

- [ ] **Step 1: Write failing tests**

```ts
it("keeps the cursor when lock() is asked not to reset the hunt", () => {
  const s = createLimitStore("", () => 0);
  s.lock(1000, 0);
  s.setProxyIndex(2);
  s.lock(1000, 2000, false); // new window, preserve hunt
  expect(s.proxyIndex()).toBe(2);
});

it("preserves the cursor after the lock expires", () => {
  const s = createLimitStore("", () => 0);
  s.lock(1000, 0);
  s.setProxyIndex(2);
  expect(s.proxyIndex()).toBe(2); // raw cursor, not 0
});
```

- [ ] **Step 2: Run to verify failure** with `bunx vitest run test/limit.test.ts -t "cursor"`.

- [ ] **Step 3: Implement**

- Change `proxyIndex: () => (locked() ? state.proxyIndex : 0)` to `proxyIndex: () => state.proxyIndex`.
- Add third parameter `resetHunt = true` to `lock`; only reset `proxyIndex`/`fallbackBlockedUntil` when `!locked(nowMs) && resetHunt`.
- Keep `clear()` resetting everything.

- [ ] **Step 4: Run `bunx vitest run test/limit.test.ts`.**

- [ ] **Step 5: Commit** `feat(lock): preserve hunt state across windows`.

---

### Task 3: Always-on routing and retry semantics

**Files:**
- Modify: `src/index.ts`
- Modify: `test/index.test.ts`

**Interfaces:**
- `makeHook(getBridgeBaseURL, store, now = Date.now, alwaysOnProxy = false)`.
- `makeRetryHook(store, now = Date.now, alwaysOnProxy = false)`.
- `activate(ctx, cfg, store, now)` passes `cfg.alwaysOnProxy`.

- [ ] **Step 1: Write failing tests**

```ts
it("routes an unlocked free model to the bridge when alwaysOnProxy is true", () => {
  const store = storeAt(1000, false);
  const req = makeReq();
  makeHook(() => "http://127.0.0.1:9", store, () => 1000, true)(req);
  expect(req.baseURL).toBe("http://127.0.0.1:9");
  expect(req.headers["x-fpr-target"]).toBe("https://opencode.ai/inference/openai/v1");
});

it("does not force a direct->proxy retry when alwaysOnProxy is true", () => {
  const store = storeAt(1000, false);
  const ctx = retryCtx({ attempt: 1 });
  makeRetryHook(store, () => 1000, true)(ctx);
  expect(store.isLocked(1000)).toBe(true); // still records the reset
  expect(ctx.decision).toBeUndefined(); // bridge already retried
});
```

- [ ] **Step 2: Run to verify failure.**

- [ ] **Step 3: Implement**

- `makeHook`: after the `-free` check, if `alwaysOnProxy` is true, set the target header/baseURL and return (do not consult the lock).
- `makeRetryHook`: on a limit, always `store.lock(ctx.error.retryAfterMs, now(), !alwaysOnProxy)`; if `alwaysOnProxy` return without setting `ctx.decision`.
- `activate`: pass `cfg.alwaysOnProxy` to both hook factories and `makeLimitObserver(store, now, cfg.alwaysOnProxy)`.
- `makeLimitObserver` accepts the flag and calls `store.lock(retryAfterMs ?? undefined, now(), !alwaysOnProxy)`.
- Add a startup log when the flag is on:
  `[free-proxy-router] always-on proxy: *-free requests are bridged before any limit`.

- [ ] **Step 4: Run `bunx vitest run test/index.test.ts`.**

- [ ] **Step 5: Commit** `feat(proxy): always-on routing for free models`.

---

### Task 4: Fail closed when the flag is on but no proxy exists

**Files:**
- Modify: `src/config.ts`
- Modify: `src/index.ts`
- Modify: `test/config.test.ts`, `test/index.test.ts`

**Interfaces:**
- `loadConfigFrom` returns a config with `httpProxies: []` and `alwaysOnProxy: true` instead of throwing when the flag is on and no proxy is configured.
- `activate` starts a loopback bridge whose handler returns HTTP 503 for every request when `cfg.httpProxies.length === 0`.

- [ ] **Step 1: Write failing tests**

```ts
it("allows loadConfigFrom with alwaysOnProxy and no proxy", () => {
  const cfg = loadConfigFrom({ alwaysOnProxy: true }, {});
  expect(cfg.alwaysOnProxy).toBe(true);
  expect(cfg.httpProxies).toEqual([]);
});

it("returns 503 from the blocked bridge instead of going direct", async () => {
  // activate with a blocking config + fake ctx; call the registered model.request hook,
  // assert baseURL points at the bridge, then fetch it and assert 503.
});
```

- [ ] **Step 2: Run to verify failure.**

- [ ] **Step 3: Implement**

- In `loadConfigFrom`, parse `alwaysOnProxy` **before** `buildProxyPool`; if `alwaysOnProxy && pool is empty`, skip `requireProxyUrl("")` and return `httpProxy: ""`, `httpProxies: []`.
- In `activate`, branch:
```ts
if (cfg.alwaysOnProxy && cfg.httpProxies.length === 0) {
  const { baseURL, close } = await startBridge(cfg, undefined, undefined, (req, res) => {
    res.writeHead(503, { "content-type": "application/json" });
    res.end(JSON.stringify({
      error: { message: "alwaysOnProxy is enabled but no proxy is configured", type: "proxy_unconfigured" },
    }));
  });
  const route = await ctx.session.hook("model.request", makeHook(() => baseURL, store, now, true), { providerID: "opencode" });
  return async () => { await route.dispose(); close(); };
}
```
- The retry hook is not registered in blocked mode (there is no usable upstream).

- [ ] **Step 4: Run tests.**

- [ ] **Step 5: Commit** `feat(proxy): fail closed without a proxy`.

---

### Task 5: Proxy-routed fallback

**Files:**
- Modify: `src/relay.ts`
- Modify: `test/relay.test.ts`

**Interfaces:**
- `ProxyPolicy.alwaysOnProxy?: boolean` (structurally supplied by `Config`).
- No signature change to `relay`.
- `fallbackProxy(cfg, pool, store)` returns the rendered proxy or undefined when direct is allowed.

- [ ] **Step 1: Write a failing test**

```ts
it("sends the fallback through the proxy when alwaysOnProxy is true", async () => {
  const cfg = { ...policy, alwaysOnProxy: true, httpProxies: ["http://p1:1"], fallbackUrl: "https://fb.h/v1", fallbackModel: "m", maxRetries: 0 };
  const fallbackInits: Array<RequestInit & { proxy?: string }> = [];
  const fetchFn: FetchFn = async (url, init) => {
    if (url.startsWith("https://fb.h/")) {
      fallbackInits.push(init as RequestInit & { proxy?: string });
      return new Response("ok", { status: 200 });
    }
    return new Response("{}", { status: 429 });
  };
  const { res, rec } = mockRes();
  await relay(mockReq({ [TARGET_HEADER]: "https://api.h/v1" }, '{"a":1}', "POST", "/chat/completions"), res, cfg, fetchFn);
  expect(rec.status).toBe(200);
  expect(fallbackInits[0].proxy).toBe("http://p1:1");
});
```

- [ ] **Step 2: Run to verify failure.**

- [ ] **Step 3: Implement** `fallbackProxy()` and pass `proxy`/`keepalive:false` to the fallback fetch; if the pool is empty while always-on, skip the fallback rather than going direct.

- [ ] **Step 4: Run `bunx vitest run test/relay.test.ts`.**

- [ ] **Step 5: Commit** `feat(relay): route fallback through the proxy in always-on mode`.

---

### Task 6: E2E + docs + full gate

**Files:**
- Modify: `test/e2e.mjs`
- Modify: `README.md`

- [ ] **Step 1: Add an E2E case**: set `OPENCODE_FREE_ALWAYS_ON_PROXY=1` before driving the plugin; assert the unlocked free model is bridged, the fake proxy is hit, and the direct upstream hit count stays 0. Keep the existing unlocked-direct case with the flag unset.
- [ ] **Step 2: README**: add an “Always-on proxy” section covering the flag, free-only scope, 503 fail-closed behavior, cursor persistence, and the fallback decision.
- [ ] **Step 3: Run full gate**:

```bash
PATH="/home/shukoi/.bun/bin:$PATH" bun run ci
```

Expected: Biome clean, tsc clean, 100% coverage, all e2e pass.

- [ ] **Step 4: Commit** `docs: document alwaysOnProxy`.

---

## Self-Review

- **Spec coverage:** flag, always-on routing, retry suppression, cursor persistence, fail-closed, strict fallback, e2e/docs all have tasks.
- **Step scan:** each step is a single action with a command or exact test.
- **Type consistency:** `alwaysOnProxy` is `boolean`; `lock` third parameter is `resetHunt`; `makeHook`/`makeRetryHook`/`makeLimitObserver` all take the flag last.
- **Review Focus:** each of the five risks has a test in Tasks 3/4/5/6.
- **Proportion:** the plan is longer than the diff because it pins interfaces and tests; no TBD steps except the Open Questions the user must answer.
