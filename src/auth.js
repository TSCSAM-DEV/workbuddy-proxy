// src/auth.js — WorkBuddy AI sign-in and per-account token renewal.
//
// Sign-in is the flow WorkBuddy's own desktop app runs:
//   1. POST /v2/plugin/auth/state    -> { state, authUrl }
//   2. the user signs in on that page in a browser
//   3. GET  /v2/plugin/auth/token?state=...   polled until a token arrives
//   4. GET  /v2/plugin/login/account?state=...  the account
// Renewal: POST /v2/plugin/auth/token/refresh with X-Refresh-Token.
//
// No API key is needed from WorkBuddy's side: the free plan works with this.

import { randomBytes } from "node:crypto";

export const SITE = {
  id: "workbuddy-ai",
  name: "WorkBuddy AI",
  endpoint: "https://www.workbuddy.ai",
  platform: "workbuddy-ai",
  // WorkBuddy refuses a User-Agent that does not start with WorkBuddy/<version>
  app: "5.9.3",
  cli: "2.165.0",
  appName: "workbuddy-ai",
  runtime: "local-agent",
};

const POLL_MS = 1500;
const EARLY_MS = 60 * 1000; // refresh a token this close to its end
const AHEAD_MS = 10 * 86400 * 1000; // long-lived tokens: renew this early
const LONG_MS = 2 * AHEAD_MS;
const AGED_MS = 86400 * 1000;

export class WBError extends Error {
  constructor(message, code = 0, status = 0, retryable = false) {
    super(message);
    this.name = "WBError";
    this.code = code;
    this.status = status;
    this.retryable = retryable;
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const hex = (n = 16) => randomBytes(n).toString("hex");

// ---------------------------------------------------------------------------
// low level calls
// ---------------------------------------------------------------------------

// call hits WorkBuddy's plugin API, which answers { code, msg, data }.
export async function call(method, path, headers = {}, body) {
  let res;
  try {
    res = await fetch(SITE.endpoint + path, {
      method,
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        "User-Agent": "WorkBuddy/" + SITE.app,
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(60000),
    });
  } catch (e) {
    throw new WBError(`${SITE.name} unreachable: ${e.message}`, 0, 0, true);
  }
  const text = await res.text();
  let env = {};
  try {
    env = JSON.parse(text);
  } catch {}
  const code = Number.parseInt(env.code, 10) || 0;
  if (!res.ok) {
    const why = env.msg || env.message || env.error?.message || text.slice(0, 200) || res.statusText;
    throw new WBError(`${SITE.name}: ${why} (HTTP ${res.status}${code ? `, code ${code}` : ""})`, code, res.status, true);
  }
  if (code) throw new WBError(`${SITE.name}: ${env.msg || "error"} (${code})`, code, res.status, true);
  return env.data;
}

export function domainOf(a) {
  return a?.domain || new URL(SITE.endpoint).host;
}

// baseHeaders are the headers every plugin request carries. WorkBuddy checks
// the product and user identity on them.
export function baseHeaders(a) {
  const h = {
    Authorization: "Bearer " + a.access,
    "X-User-Id": a.uid ?? "",
    "X-Domain": domainOf(a),
    "X-Product": "SaaS",
    "X-IDE-Type": "WorkBuddy",
    "X-Requested-With": "XMLHttpRequest",
  };
  return Object.assign(h, enterpriseHeaders(a));
}

export function enterpriseHeaders(a) {
  const id = typeof a?.enterpriseId === "string" ? a.enterpriseId.trim() : "";
  return id ? { "X-Enterprise-Id": id, "X-Tenant-Id": id } : {};
}

// ---------------------------------------------------------------------------
// token helpers
// ---------------------------------------------------------------------------

function claimsOf(jwt) {
  try {
    const p = String(jwt).split(".")[1];
    if (!p) return null;
    return JSON.parse(Buffer.from(p.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8"));
  } catch {
    return null;
  }
}

function lifeOf(token) {
  const c = claimsOf(token);
  if (!c?.iat || !c?.exp) return 0;
  return (c.exp - c.iat) * 1000;
}

// needsRenewal is whether an account's access token should be renewed first.
export function needsRenewal(a) {
  if (!a?.access) return true;
  if (!a.expires) return false;
  const left = a.expires - Date.now();
  const life = lifeOf(a.access);
  const lead = life >= LONG_MS ? AHEAD_MS : EARLY_MS;
  const aged = life >= LONG_MS && !!a.savedAt && Date.now() - a.savedAt > AGED_MS;
  return left <= lead || aged;
}

export function tokenMinutesLeft(a) {
  if (!a?.expires) return null;
  return Math.round((a.expires - Date.now()) / 60000);
}

// mergeToken takes a token answer (sign-in or refresh) into an account record.
export function mergeToken(a, got) {
  const now = Date.now();
  const out = { ...a };
  if (got.accessToken) out.access = got.accessToken;
  if (got.refreshToken) out.refresh = got.refreshToken;
  if (got.domain) out.domain = got.domain;
  if (got.tokenType) out.tokenType = got.tokenType;
  if (got.expiresAt > 0) out.expires = got.expiresAt;
  else if (got.expiresIn > 0) out.expires = now + got.expiresIn * 1000;
  if (got.refreshExpiresAt > 0) out.refreshExpiresAt = got.refreshExpiresAt;
  else if (got.refreshExpiresIn > 0) out.refreshExpiresAt = now + got.refreshExpiresIn * 1000;
  else if (got.refreshToken) {
    const exp = claimsOf(got.refreshToken)?.exp;
    if (exp > 0) out.refreshExpiresAt = exp * 1000;
    else delete out.refreshExpiresAt;
  }
  out.savedAt = now;
  return out;
}

// ---------------------------------------------------------------------------
// sign-in
// ---------------------------------------------------------------------------

export async function beginSignIn() {
  const state = await call("POST", `/v2/plugin/auth/state?platform=${encodeURIComponent(SITE.platform)}`, {
    "X-No-Authorization": "true",
    "X-No-User-Id": "true",
    "X-No-Enterprise-Id": "true",
    "X-No-Department-Info": "true",
  });
  if (!state?.state || !state?.authUrl) throw new WBError("WorkBuddy gave no sign-in page");
  const url = new URL(state.authUrl);
  if (url.protocol !== "https:") throw new WBError("WorkBuddy's sign-in page is not https");
  url.searchParams.set("version", SITE.app);
  url.searchParams.set("loginSessionId", hex());
  return { state: state.state, url: url.toString() };
}

export async function waitForToken(state, { timeoutMs = 5 * 60 * 1000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (Date.now() > deadline) throw new WBError("sign-in timed out");
    try {
      const tok = await call("GET", `/v2/plugin/auth/token?state=${encodeURIComponent(state)}`);
      if (tok?.accessToken) return tok;
    } catch (e) {
      // 11217 = "login ing...", the page is still open; anything else is real
      if (!(e.code === 11217 || e.code === 12151 || e.status === 408 || e.status === 429)) throw e;
    }
    await sleep(POLL_MS);
  }
}

async function fetchWho(state, access) {
  const deadline = Date.now() + 60000;
  for (;;) {
    try {
      return await call("GET", `/v2/plugin/login/account?state=${encodeURIComponent(state)}`, {
        Authorization: "Bearer " + access,
        "X-Domain": new URL(SITE.endpoint).host,
        "X-No-User-Id": "true",
        "X-No-Enterprise-Id": "true",
      });
    } catch (e) {
      if (!(e.code === 12151 || e.status === 408 || e.status === 429) || Date.now() > deadline) return {};
      await sleep(POLL_MS);
    }
  }
}

async function enterpriseOf(tokens, who) {
  const own = typeof who?.enterpriseId === "string" ? who.enterpriseId.trim() : "";
  const type = String(who?.type ?? "").trim().toLowerCase();
  if (!own && (!type || type === "personal")) return "";
  if (own) return own;
  try {
    const list = await call("GET", "/v2/plugin/accounts", {
      Authorization: "Bearer " + tokens.access,
      "X-Domain": domainOf(tokens),
    });
    const mine = (list?.accounts ?? []).filter(
      (x) => x?.uid === who.uid && typeof x.enterpriseId === "string" && x.enterpriseId.trim(),
    );
    const pick = mine.length === 1 ? mine[0] : mine.find((x) => x.lastLogin) || mine[0];
    return pick ? pick.enterpriseId.trim() : "";
  } catch {
    return "";
  }
}

// finishSignIn waits for the browser sign-in and returns the account record.
export async function finishSignIn(state, got) {
  const tokens = mergeToken({}, got);
  const who = await fetchWho(state, tokens.access);
  tokens.uid = who.uid ?? "";
  tokens.enterpriseId = await enterpriseOf(tokens, who);
  tokens.account = who.nickname || who.phoneNumber || who.email || who.uid || `${SITE.name} account`;
  tokens.enterpriseName = who.enterpriseName ?? "";
  return tokens;
}

// renewAccount spends a refresh token and returns the updated record.
export async function renewAccount(a) {
  if (!a?.refresh) throw new WBError("no refresh token; sign in again", 0, 401);
  if (a.refreshExpiresAt && Date.now() >= a.refreshExpiresAt) {
    throw new WBError("the refresh token has expired; sign in again", 0, 401);
  }
  const got = await call("POST", "/v2/plugin/auth/token/refresh", {
    "X-Refresh-Token": a.refresh,
    "X-Auth-Refresh-Source": "plugin",
    "X-Domain": domainOf(a),
    ...enterpriseHeaders(a),
  });
  if (!got?.accessToken) throw new WBError("WorkBuddy gave no refreshed token", 0, 401);
  return mergeToken(a, got);
}

// probeAccount reads the live account behind an access token.
export async function probeAccount(a) {
  const who = await call("GET", "/v2/plugin/login/account", {
    Authorization: "Bearer " + a.access,
    "X-User-Id": a.uid ?? "",
    "X-Domain": domainOf(a),
    "X-No-Enterprise-Id": "true",
    ...enterpriseHeaders(a),
  });
  return who ?? {};
}
