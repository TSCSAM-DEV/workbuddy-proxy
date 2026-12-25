// src/store.js — the single JSON store that holds the API key and every
// signed-in account.

import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";

export const storeDir = join(homedir(), ".workbuddy-proxy");
export const storeFile = join(storeDir, "store.json");
const legacyFile = join(storeDir, "tokens.json");

const VERSION = 2;

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

export function newApiKey() {
  return "wbp-" + randomBytes(24).toString("base64url");
}

export function accountId(seed) {
  return "acc_" + createHash("sha256").update(String(seed || randomBytes(8).toString("hex"))).digest("hex").slice(0, 10);
}

// CHARGE_MODES is the credit policy the dashboard switch selects:
//   free    — only models on a zero-credit promotion; a paid model is refused
//             rather than charged, and its zero-credit twin is tried instead
//   prefer  — zero-credit models first; the account's credits are spent only
//             when no zero-credit model can answer
//   credit  — always spend the account's credits on the model the client named
export const CHARGE_MODES = ["free", "prefer", "credit"];

function blank() {
  return { version: VERSION, apiKey: "", accounts: [], primaryId: "", chargeMode: "prefer" };
}

function normalize(s) {
  const store = { ...blank(), ...s };
  store.version = VERSION;
  store.accounts = Array.isArray(store.accounts) ? store.accounts.map(fix) : [];
  if (!store.apiKey) store.apiKey = newApiKey();
  if (!CHARGE_MODES.includes(store.chargeMode)) store.chargeMode = "prefer";
  // a primary that no longer exists falls back to the first account
  if (store.primaryId && !store.accounts.some((a) => a.id === store.primaryId)) store.primaryId = "";
  if (!store.primaryId && store.accounts.length) store.primaryId = store.accounts[0].id;
  return store;
}

function fix(a) {
  // Migration for accounts stored by 1.0.15 and earlier: a 403/11140 service
  // restriction used to be saved as needsLogin with the raw "request illegal"
  // error. On load, turn that old mark into the new time-limited restriction
  // so the dashboard immediately shows the real reason and re-check time,
  // without waiting for another request to fail.
  const err = String(a.lastError || "");
  const wasRestricted = a.needsLogin === true && /11140|request illegal/i.test(err) && !(a.restrictedUntil > 0);
  return {
    id: a.id || accountId(a.uid),
    label: a.label || a.account || a.uid || "account",
    uid: a.uid || "",
    enterpriseId: a.enterpriseId || "",
    enterpriseName: a.enterpriseName || "",
    access: a.access || "",
    refresh: a.refresh || "",
    expires: a.expires || 0,
    refreshExpiresAt: a.refreshExpiresAt || 0,
    tokenType: a.tokenType || "",
    domain: a.domain || "",
    savedAt: a.savedAt || Date.now(),
    disabled: a.disabled === true,
    needsLogin: wasRestricted ? false : a.needsLogin === true,
    restrictedUntil: wasRestricted ? Date.now() + 30 * 60 * 1000 : a.restrictedUntil || 0,
    cooldownUntil: a.cooldownUntil || 0,
    lastError: a.lastError || "",
    lastErrorAt: a.lastErrorAt || 0,
    requests: a.requests || 0,
    failures: a.failures || 0,
    lastUsedAt: a.lastUsedAt || 0,
    // capacity ledger, kept per account and per model (see quota.js)
    quota: a.quota && typeof a.quota === "object" && !Array.isArray(a.quota) ? a.quota : {},
    credits: Number(a.credits) || 0,
    quotaHits: Number(a.quotaHits) || 0,
    creditUntil: Number(a.creditUntil) || 0,
    // last credit snapshot read from the meter (see credits.js)
    credit: a.credit && typeof a.credit === "object" && !Array.isArray(a.credit) ? a.credit : null,
  };
}

// fromTokens turns a sign-in answer into an account record.
export function fromTokens(t) {
  const id = accountId(t.uid || t.account || randomBytes(8).toString("hex"));
  return fix({
    id,
    label: t.account || t.uid || "account",
    uid: t.uid,
    enterpriseId: t.enterpriseId,
    enterpriseName: t.enterpriseName,
    access: t.access,
    refresh: t.refresh,
    expires: t.expires,
    refreshExpiresAt: t.refreshExpiresAt,
    tokenType: t.tokenType,
    domain: t.domain,
    savedAt: Date.now(),
  });
}

export function loadStore() {
  const existing = readJson(storeFile);
  if (existing && Array.isArray(existing.accounts)) return normalize(existing);

  // first run: adopt the single-account tokens.json the earlier build wrote
  const store = blank();
  const legacy = readJson(legacyFile);
  if (legacy?.access) {
    const acc = fromTokens(legacy);
    store.accounts.push(acc);
    store.primaryId = acc.id;
  }
  store.apiKey = newApiKey();
  saveStore(store);
  return store;
}

export function saveStore(s) {
  mkdirSync(storeDir, { recursive: true, mode: 0o700 });
  const tmp = storeFile + ".tmp";
  writeFileSync(tmp, JSON.stringify(s, null, 2), { mode: 0o600 });
  renameSync(tmp, storeFile);
  try {
    chmodSync(storeFile, 0o600);
  } catch {}
}

export function hasStore() {
  return existsSync(storeFile);
}
