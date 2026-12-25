#!/usr/bin/env node
// test/account-restricted.mjs — account management end to end, especially the
// service restriction (HTTP 403 / code 11140, "Your account has been
// restricted due to unusual activity").
//
// That error was treated as a dead token: needsLogin was set, "needs sign-in"
// was shown, and re-signing in (which hands out a valid token that is refused
// the same way) seemed to fix the flag for a moment until the very next
// request brought it back. The dashboard also showed "request illegal" rather
// than the sentence the service actually sent, and signing an account in again
// left old cooldown / needsLogin / restricted flags in place.
//
// HOME is expected to point at an empty directory.

import { existsSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";

const storeDir = join(homedir(), ".workbuddy-proxy");
const storePath = join(storeDir, "store.json");
if (existsSync(storePath)) {
  console.log(`refusing to run: ${storePath} already exists; run with HOME=<empty directory>`);
  process.exit(2);
}
mkdirSync(storeDir, { recursive: true, mode: 0o700 });

const now = Date.now();
function freshStore() {
  writeFileSync(storePath, JSON.stringify({
    version: 2,
    apiKey: "test-key",
    primaryId: "a1",
    chargeMode: "prefer",
    accounts: [
      { id: "a1", label: "primary", uid: "u1", access: "t1", refresh: "r1", savedAt: 1, expires: now + 3600e3 },
      { id: "a2", label: "second", uid: "u2", access: "t2", refresh: "r2", savedAt: 2, expires: now + 3600e3 },
    ],
  }));
}

let failures = 0;
function check(name, ok, detail) {
  if (ok) console.log(`ok   ${name}${detail ? "  (" + detail + ")" : ""}`);
  else {
    console.log(`FAIL ${name}${detail ? "  (" + detail + ")" : ""}`);
    failures += 1;
  }
}

const load = (name) => import(new URL(`../src/${name}.js`, import.meta.url).href + "?" + Math.random());
const restriction = () => Object.assign(
  new Error('WorkBuddy: Your account has been restricted due to unusual activity (HTTP 403, code 11140)'),
  { code: 11140, status: 403, retryable: true },
);

// 1. a 403/11140 is a restriction, not a dead token
freshStore();
{
  const p = await load("pool");
  const q = await load("quota");
  const tried = [];
  const { result } = await p.runWithFallback(async (a) => {
    tried.push(a.label);
    if (a.id === "a1") throw restriction();
    return "served";
  });
  const s = JSON.parse(readFileSync(storePath, "utf8"));
  const a1 = s.accounts[0];
  check("a restricted account is not marked needsLogin", a1.needsLogin !== true);
  check("a restricted account carries a time-limited restriction", q.isRestrictedError({ code: 11140 }) && a1.restrictedUntil > now, `re-check in ${Math.round((a1.restrictedUntil - now) / 60000)} min`);
  check("the request falls through to the healthy account", tried.join(" -> ") === "primary -> second" && result === "served" && s.accounts[1].requests >= 1, JSON.stringify({ tried, result, req2: s.accounts[1].requests }));
  check("summary reports restricted, not needsLogin", p.summary()[0].restricted === true && p.summary()[0].needsLogin !== true);
  check("the last error is kept for the dashboard", /restricted due to unusual activity/i.test(a1.lastError || ""), (a1.lastError || "").slice(0, 80));
}

// 2. a restricted account goes to the back of the selection order
freshStore();
{
  const p = await load("pool");
  p.updateAccount("a1", { restrictedUntil: now + 30 * 60 * 1000 });
  const order = p.orderedAccounts().map((a) => a.label);
  check("the healthy account is picked and the restricted one is left out until re-check", order.join(",") === "second", order.join(" -> "));
  // when only the restricted account is left, it is still offered after its window
  const retryOrder = p.orderedAccounts({ skip: new Set(["a2"]) }).map((a) => a.label);
  check("the restricted account stays in the pool for a later re-check", retryOrder.length === 1 && retryOrder[0] === "primary", retryOrder.join(" -> "));
}

// 3. re-signing in clears stale faults — no instant "needs sign-in" after login
freshStore();
{
  const p = await load("pool");
  const s = JSON.parse(readFileSync(storePath, "utf8"));
  const stale = s.accounts[0];
  stale.needsLogin = true;
  stale.restrictedUntil = now + 30 * 60 * 1000;
  stale.cooldownUntil = now + 10 * 60 * 1000;
  stale.failures = 42;
  stale.lastError = "WorkBuddy: request illegal (HTTP 403, code 11140)";
  stale.lastErrorAt = now;
  writeFileSync(storePath, JSON.stringify(s));

  const fresh = { label: "primary", uid: "u1", access: "new-access", refresh: "new-refresh", expires: now + 3600e3 };
  const { fromTokens } = await load("store");
  const acc = p.addAccount(fromTokens(fresh));
  const after = JSON.parse(readFileSync(storePath, "utf8")).accounts[0];
  check("signing in again replaces tokens without duplicating the account", JSON.parse(readFileSync(storePath, "utf8")).accounts.length === 2 && after.access === "new-access");
  check("signing in again clears needsLogin, restricted, cooldown and lastError", after.needsLogin === false && after.restrictedUntil === 0 && after.cooldownUntil === 0 && after.failures === 0 && after.lastError === "", JSON.stringify({ needsLogin: after.needsLogin, restrictedUntil: after.restrictedUntil, cooldownUntil: after.cooldownUntil, failures: after.failures, lastError: after.lastError }));
  check("the primary account is picked first again after re-signing in", p.orderedAccounts()[0].id === "a1");
}

// 4. the dashboard translates the error and shows a readable status
{
  const { parseWorkBuddyError, renderAccounts } = await load("ui");
  const raw = 'WorkBuddy: Your account has been restricted due to unusual activity (HTTP 403, code 11140)';
  const parsed = parseWorkBuddyError(raw);
  check("the dashboard names the restriction instead of 'request illegal'", parsed?.short === "Restricted by service", parsed?.short);
  const html = renderAccounts({ base: "http://127.0.0.1:3000" });
  check("the accounts page explains that signing in again cannot lift it", html.includes("Signing in again does not lift it"));
  check("the accounts page shows the re-check time for a restricted account", html.includes("re-checked"));
}

// 5. a real 401 (dead token) still sets needsLogin, unlike a restriction
freshStore();
{
  const p = await load("pool");
  await p.runWithFallback(async (a) => {
    if (a.id === "a1") throw Object.assign(new Error("WorkBuddy: token expired (HTTP 401, code 11217)"), { code: 11217, status: 401 });
    return "served";
  });
  const a1 = JSON.parse(readFileSync(storePath, "utf8")).accounts[0];
  check("an expired token still marks needsLogin", a1.needsLogin === true && a1.restrictedUntil === 0);
}

// 6. migration: an account saved by 1.0.15 with needsLogin + 11140 is
//    converted on load, so the live dashboard shows the real reason at once.
freshStore();
{
  const s = JSON.parse(readFileSync(storePath, "utf8"));
  s.accounts[0].needsLogin = true;
  s.accounts[0].lastError = "WorkBuddy: request illegal (HTTP 403, code 11140)";
  s.accounts[0].cooldownUntil = now + 10 * 60 * 1000;
  writeFileSync(storePath, JSON.stringify(s));
  const { loadStore } = await load("store");
  const loaded = loadStore();
  const a1 = loaded.accounts[0];
  check("a legacy 11140 needsLogin mark is migrated to restricted", a1.needsLogin === false && a1.restrictedUntil > now, `re-check in ${Math.round((a1.restrictedUntil - now) / 60000)} min`);
  const { renderAccounts, parseWorkBuddyError } = await load("ui");
  check("the migrated error is shown as a restriction", parseWorkBuddyError(a1.lastError)?.short === "Restricted by service");
  check("the migrated page no longer shows needs sign-in for that account", !renderAccounts({ base: "http://127.0.0.1:3000" }).includes("needs sign-in"));
}

if (failures) {
  console.log(`${failures} check(s) failed`);
  process.exit(1);
}
console.log("the account restriction contract holds");
