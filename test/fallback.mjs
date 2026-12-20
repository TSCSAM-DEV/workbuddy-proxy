#!/usr/bin/env node
// test/fallback.mjs — the account fallback contract.
//
// One moment of network loss used to end a request: `fetch` throws a bare
// TypeError("fetch failed") with no HTTP status, the fallback test read that as
// a permanent fault, and the caller was answered HTTP 500 while three healthy
// accounts sat unused. These checks pin the behaviour that replaced it.
//
// HOME is expected to point at an empty directory, so the store written here
// never touches a real sign-in.

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";

const storeDir = join(homedir(), ".workbuddy-proxy");
const storePath = join(storeDir, "store.json");
mkdirSync(storeDir, { recursive: true, mode: 0o700 });

function freshStore() {
  const now = Date.now();
  writeFileSync(storePath, JSON.stringify({
    version: 1,
    apiKey: "test-key",
    primaryId: "a1",
    accounts: [
      { id: "a1", label: "first", uid: "u1", access: "t", refresh: "r", savedAt: 1, expires: now + 3600e3 },
      { id: "a2", label: "second", uid: "u2", access: "t", refresh: "r", savedAt: 2, expires: now + 3600e3 },
      { id: "a3", label: "third", uid: "u3", access: "t", refresh: "r", savedAt: 3, expires: now + 3600e3 },
    ],
  }));
}

// a fresh module instance each time, so no cooldown leaks between checks
const poolUrl = new URL("../src/pool.js", import.meta.url).href;
const load = () => import(poolUrl + "?" + Math.random());

function netErr(code) {
  const cause = new Error("boom");
  cause.code = code;
  const e = new TypeError("fetch failed");
  e.cause = cause;
  return e;
}

let failures = 0;
function check(name, ok, detail) {
  if (ok) {
    console.log(`ok   ${name}${detail ? "  (" + detail + ")" : ""}`);
  } else {
    console.log(`FAIL ${name}${detail ? "  (" + detail + ")" : ""}`);
    failures += 1;
  }
}

// 1. a single blip is retried where it happened
{
  freshStore();
  const { runWithFallback } = await load();
  const tried = [];
  const { result } = await runWithFallback(async (a) => {
    tried.push(a.label);
    if (tried.length === 1) throw netErr("ECONNRESET");
    return a.label;
  });
  check("a blip is retried on the same account", tried.join(",") === "first,first" && result === "first", tried.join(" -> "));
}

// 2. a dead account hands the request to the next one
{
  freshStore();
  const { runWithFallback } = await load();
  const tried = [];
  const { result } = await runWithFallback(async (a) => {
    tried.push(a.label);
    if (a.label === "first") throw netErr("ECONNRESET");
    return a.label;
  });
  check("a dead account falls through", result === "second", tried.join(" -> "));
}

// 3. a bare "fetch failed" is transport too
{
  freshStore();
  const { runWithFallback } = await load();
  const tried = [];
  const { result } = await runWithFallback(async (a) => {
    tried.push(a.label);
    if (a.label === "first") throw new TypeError("fetch failed");
    return a.label;
  });
  check("a bare fetch failed falls through", result === "second", tried.join(" -> "));
}

// 4. every account down still throws rather than inventing an answer
{
  freshStore();
  const { runWithFallback } = await load();
  let threw = null;
  try {
    await runWithFallback(async () => { throw netErr("ECONNREFUSED"); });
  } catch (e) {
    threw = e;
  }
  check("all accounts down throws", threw !== null, threw ? threw.message : "no throw");
}

// 5. a real bad request is not retried on other accounts
{
  freshStore();
  const { runWithFallback } = await load();
  const tried = [];
  let threw = null;
  try {
    await runWithFallback(async (a) => {
      tried.push(a.label);
      const e = new Error("messages is required");
      e.status = 400;
      throw e;
    });
  } catch (e) {
    threw = e;
  }
  check("a 400 is not retried everywhere", threw !== null && tried.length === 1, tried.join(" -> "));
}

// 5b. a refused request does not rest the account that reported it. An
// oversized prompt is the case that used to take the whole pool down: four
// accounts each cooled for a minute by one turn no account could serve.
{
  freshStore();
  const { runWithFallback } = await load();
  const tried = [];
  let threw = null;
  try {
    await runWithFallback(async (a) => {
      tried.push(a.label);
      const e = new Error("prompt is too long: 100001 tokens > 100000 maximum");
      e.status = 400;
      e.code = 11115;
      throw e;
    });
  } catch (e) {
    threw = e;
  }
  const { readFileSync } = await import("node:fs");
  const store = JSON.parse(readFileSync(storePath, "utf8"));
  const cooled = store.accounts.filter((a) => (a.cooldownUntil || 0) > Date.now());
  check(
    "an oversized prompt stops the chain without resting accounts",
    threw !== null && tried.length === 1 && cooled.length === 0,
    `tried ${tried.length}, cooled ${cooled.length}`,
  );
}

// 5c. a quota 429 still advances to the next account; it says something about
// the account and is not a permanent request error.
{
  freshStore();
  const { runWithFallback } = await load();
  const tried = [];
  const { result } = await runWithFallback(
    async (a) => {
      tried.push(a.label);
      if (a.label === "first") {
        const e = new Error("allowance exhausted");
        e.status = 429;
        e.code = 6004;
        throw e;
      }
      return a.label;
    },
    { model: "deepseek-v4.1-flash" },
  );
  check("a quota 429 falls through to the next account", result === "second", tried.join(" -> "));
}

// 5d. a stall does not rest the account: a heavy prompt that outlived one
// budget must not cool the account it happened on.
{
  freshStore();
  const { runWithFallback } = await load();
  const tried = [];
  const { result } = await runWithFallback(async (a) => {
    tried.push(a.label);
    if (a.label === "first") {
      const e = new Error("upstream did not answer in time");
      e.name = "TimeoutError";
      throw e;
    }
    return a.label;
  });
  const { readFileSync } = await import("node:fs");
  const store = JSON.parse(readFileSync(storePath, "utf8"));
  const first = store.accounts.find((a) => a.label === "first");
  const cooled = (first.cooldownUntil || 0) > Date.now();
  check("a stall falls through without resting the account", result === "second" && !cooled, tried.join(" -> "));
}

// 6. the caller's cancel does not rest the account
{
  freshStore();
  const { runWithFallback } = await load();
  try {
    await runWithFallback(async () => {
      const e = new Error("This operation was aborted");
      e.name = "AbortError";
      throw e;
    });
  } catch {}
  const { readFileSync } = await import("node:fs");
  const store = JSON.parse(readFileSync(storePath, "utf8"));
  const cooled = store.accounts.filter((a) => (a.cooldownUntil || 0) > Date.now());
  check("a client cancel does not cool an account", cooled.length === 0, `${cooled.length} cooled`);
}

// 7. the classifier itself
{
  const { isTransportError } = await load();
  const cases = [
    [netErr("ECONNRESET"), true, "ECONNRESET"],
    [netErr("UND_ERR_CONNECT_TIMEOUT"), true, "connect timeout"],
    [new TypeError("fetch failed"), true, "bare fetch failed"],
    [Object.assign(new Error("x"), { name: "TimeoutError" }), true, "our first-byte deadline"],
    [Object.assign(new Error("x"), { name: "AbortError" }), false, "caller cancel"],
    [Object.assign(new Error("x"), { status: 400 }), false, "a 400"],
  ];
  const wrong = cases.filter(([e, want]) => isTransportError(e) !== want).map(([, , label]) => label);
  check("isTransportError classifies correctly", wrong.length === 0, wrong.length ? "wrong: " + wrong.join(", ") : `${cases.length} cases`);
}

// 8. an account the service has refused stays behind the others
//
// A refused sign-in used to be only a cooldown: after ten minutes the account
// was back at the front of the order, every request that landed on it waited
// for a second refusal, and the account was put on cooldown again. It is
// ordered behind every account that can still answer, resting ones included.
{
  const now = Date.now();
  writeFileSync(storePath, JSON.stringify({
    version: 2,
    apiKey: "test-key",
    primaryId: "refused",
    chargeMode: "prefer",
    accounts: [
      { id: "refused", label: "refused", uid: "u0", access: "t", refresh: "r", savedAt: 1, needsLogin: true, cooldownUntil: now - 1000, expires: now + 3600e3 },
      { id: "resting", label: "resting", uid: "u1", access: "t", refresh: "r", savedAt: 2, needsLogin: false, cooldownUntil: now + 60000, expires: now + 3600e3 },
      { id: "ready", label: "ready", uid: "u2", access: "t", refresh: "r", savedAt: 3, needsLogin: false, cooldownUntil: 0, expires: now + 3600e3 },
    ],
  }));
  // orderedAccounts returns the first tier that has an account in it
  const p = await load();
  const order = p.orderedAccounts().map((a) => a.label);
  check("a refused account is not chosen while another account can answer", order.length === 1 && order[0] === "ready", order.join(" -> "));
  // the ready one gone: the account that is merely resting is still preferred
  p.getStore().accounts = p.getStore().accounts.filter((a) => a.label !== "ready");
  const restingOrder = p.orderedAccounts().map((a) => a.label);
  check("a refused account comes behind one that is merely resting", restingOrder.length === 1 && restingOrder[0] === "resting", restingOrder.join(" -> "));
  // the resting one gone too: the refused one is still offered, because the
  // user may have signed in again since
  p.getStore().accounts = p.getStore().accounts.filter((a) => a.label !== "resting");
  const last = p.orderedAccounts().map((a) => a.label);
  check("a refused account is still offered when it is the only one left", last.length === 1 && last[0] === "refused", last.join(" -> "));
}

// 9. an account left out with `skip` is taken out before the tiers are formed
//
// Only the first tier that has an account is returned. A caller that leaves
// one account out — a piece of a compaction asked again on another account —
// used to have it filtered from that one tier, so whenever the remaining
// accounts sat in a later tier (merely resting, say) nothing was left and the
// request failed with "no usable account" while a usable one existed. This
// is what ended a live compaction after 185 s.
{
  const now = Date.now();
  writeFileSync(storePath, JSON.stringify({
    version: 2,
    apiKey: "test-key",
    primaryId: "ready",
    chargeMode: "prefer",
    accounts: [
      { id: "ready", label: "ready", uid: "u0", access: "t", refresh: "r", savedAt: 1, needsLogin: false, cooldownUntil: 0, expires: now + 3600e3 },
      { id: "resting", label: "resting", uid: "u1", access: "t", refresh: "r", savedAt: 2, needsLogin: false, cooldownUntil: now + 60000, expires: now + 3600e3 },
      { id: "refused", label: "refused", uid: "u2", access: "t", refresh: "r", savedAt: 3, needsLogin: true, cooldownUntil: 0, expires: now + 3600e3 },
    ],
  }));
  const p = await load();
  // the ready account is the first tier on its own; the resting one is the next
  const plain = p.orderedAccounts().map((a) => a.label);
  check("without a skip the ready account is the first tier", plain.length === 1 && plain[0] === "ready", plain.join(" -> "));
  // leaving the ready one out: the tier after it is what is left
  const skipReady = p.orderedAccounts({ skip: new Set(["ready"]) }).map((a) => a.label);
  check("an account left out is replaced by the next tier, not by nothing", skipReady.length === 1 && skipReady[0] === "resting", skipReady.join(" -> "));
  const both = p.orderedAccounts({ skip: new Set(["ready", "resting"]) }).map((a) => a.label);
  check("with every answering account left out the refused one is still offered", both.length === 1 && both[0] === "refused", both.join(" -> "));
  // through candidates, which is what a request goes through
  const usableList = await p.candidates({ skip: new Set(["ready"]) });
  check("candidates finds the resting account when the ready one is left out", usableList.length === 1 && usableList[0].label === "resting", usableList.map((a) => a.label).join(" -> "));
  // a request that is asked again really lands on another account
  const tried = [];
  const out = await p.runWithFallback(async (a) => {
    tried.push(a.label);
    if (tried.length === 1) throw netErr("ECONNRESET");
    return "ok:" + a.label;
  }, { skip: new Set(["ready"]) });
  check("a retry with an account left out is served by another account", out.result === "ok:resting" && tried.every((l) => l !== "ready"), tried.join(" -> "));
}

if (failures) {
  console.log(`${failures} check(s) failed`);
  process.exit(1);
}
console.log("the fallback contract holds");
