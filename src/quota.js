// src/quota.js — the capacity ledger: what each account has left, per model.
//
// WorkBuddy meters capacity per account *and per model*:
//   - /v3/config lists free/paid twins (hy4flash-free / hy4flash,
//     deepseek-v4.1-flash / deepseek-v4.1-flash-sg) that draw on separate pools
//   - every streamed answer ends with usage.quota { percent, reset_at }
//   - a model that runs out answers HTTP 429 with code 6004 and a resetAt stamp
//   - a paywalled model answers HTTP 400 with code 11158 for that user type
//
// This module records all of it on the account record, so selection can skip a
// pair that is known to be out instead of rediscovering it with a 429, and so a
// model-level limit does not take the whole account out of service.

const HOUR = 3600 * 1000;
const DAY = 24 * HOUR;

// A model allowance that ran out (the meter behind the 429). Per model.
export const QUOTA_CODES = new Set([6004]);
// The account's credit balance is empty. This is account-wide, and it only
// affects models that cost credits — a zero-credit model still answers.
export const CREDIT_CODES = new Set([6005, 14018]);
// The model exists but this user type cannot use it (paywall).
export const BLOCK_CODES = new Set([11158]);
// The model does not exist or is not served at all.
export const GONE_CODES = new Set([11102, 11103]);
// The service has restricted the whole account ("Your account has been
// restricted due to unusual activity"). This is not a dead token: signing in
// again hands out a fresh token that is refused the same way. The account
// stays out of the pool until the service lifts the restriction, and the
// dashboard says so instead of asking for a sign-in that cannot help.
export const RESTRICTED_CODES = new Set([11140]);

const DEFAULT_OUT_MS = 5 * 60 * 1000; // no reset stamp given
const BLOCK_MS = 12 * HOUR; // a paywall does not move on its own
const CREDIT_OUT_MS = HOUR; // a balance that is empty rarely refills within the hour
// How long a restricted account is left alone before it is tried again. The
// restriction is lifted on the service's side and nothing here is told when,
// so the account is re-checked from time to time rather than written off.
export const RESTRICTED_RECHECK_MS = 30 * 60 * 1000;

// ---------------------------------------------------------------------------
// free/paid twins
// ---------------------------------------------------------------------------

const twins = new Map();

function link(x, y) {
  if (!x || !y || x === y) return;
  if (!twins.has(x)) twins.set(x, []);
  if (!twins.has(y)) twins.set(y, []);
  if (!twins.get(x).includes(y)) twins.get(x).push(y);
  if (!twins.get(y).includes(x)) twins.get(y).push(x);
}

// The pairs the site itself advertises, used before /v3/config is read.
link("hy4flash-free", "hy4flash");
link("deepseek-v4.1-flash", "deepseek-v4.1-flash-sg");

// setPairs takes config.ModelRateLimitCap.lines: [{ freeId, paidId }].
export function setPairs(lines) {
  if (!Array.isArray(lines)) return;
  for (const l of lines) link(l?.freeId, l?.paidId);
}

// twinChain lists the models that share a family with this one but draw on a
// different allowance. They are the fallback when the requested model is out.
export function twinChain(model) {
  return (twins.get(model) ?? []).filter((m) => m && m !== model);
}

// ---------------------------------------------------------------------------
// zero-credit models
// ---------------------------------------------------------------------------
//
// The plan advertises free-now promotions in config.modelPromotions, each with
// a 0x discount for a set of models and a schedule. A request on one of those
// models costs no credits, so when a free model runs out it is worth trying the
// other free model before spending credits on the paid twin.

// The two the site has advertised, used only until config is read once.
const DEFAULT_FREE = ["deepseek-v4.1-flash"];
let freeSet = new Set(DEFAULT_FREE);

function inSchedule(s, now) {
  if (!s || typeof s !== "object") return true;
  const from = Date.parse(s.validFrom ?? "");
  const until = Date.parse(s.validUntil ?? "");
  if (Number.isFinite(from) && now < from) return false;
  if (Number.isFinite(until) && now >= until) return false;
  return true;
}

// setPromotions takes config.modelPromotions and keeps the models that are
// zero-credit right now. `promoFree` is the set of models with an active
// zero-credit promotion; `freeSet` is the broader set the proxy treats as free
// (promotions today plus the plan's built-in free twins such as hy4flash-free,
// which are matched by the -free suffix and never cost credits even though no
// promotion names them). The two are kept apart because a policy switch that
// says "do not spend credits" means the promotional models, not merely the
// ones with free in their name.
let promoFree = new Set(DEFAULT_FREE);
// Models that carry no credit cost by construction: they are named -free and
// the site's twin table pairs them with a paid twin.
const BUILTIN_FREE = ["hy4flash-free"];

export function setPromotions(list) {
  if (!Array.isArray(list)) return;
  const now = Date.now();
  const ids = [];
  for (const p of list) {
    if (!p || p.enabled === false) continue;
    if (Number(p?.discount?.factor) !== 0) continue;
    if (!inSchedule(p.schedule, now)) continue;
    for (const id of p.modelIds ?? []) if (typeof id === "string" && id) ids.push(id);
  }
  if (ids.length) {
    promoFree = new Set(ids);
    freeSet = new Set([...ids, ...BUILTIN_FREE.filter((m) => !ids.includes(m))]);
  }
}

export const isFreeModel = (model) => freeSet.has(model);
// isPromoModel is a model that costs no credits because of an active
// zero-credit promotion right now.
export const isPromoModel = (model) => promoFree.has(model);

// freeModels lists the zero-credit models of the plan, optionally without one.
export function freeModels(except = "") {
  return [...freeSet].filter((m) => m && m !== except);
}

// fallbackChain is the order of models a request may try: the one asked for,
// then its free/paid twin, which draws on a separate allowance and is the
// closest match in quality. A zero-credit model that runs out is additionally
// offered the plan's other zero-credit models, since those cost nothing. A paid
// model is never quietly swapped for an unrelated free one: a client asking for
// a specific model should not receive a different vendor's answer.
// With mode "free" (no credits to be spent) the paid half of a twin pair is
// never offered as a fallback: the chain stops at the zero-credit twin, and a
// request for a paid model is answered by its zero-credit twin instead.
export function fallbackChain(requested, { twin = true, mode = "prefer" } = {}) {
  const noCharge = mode === "free";
  // A model that costs credits is only ever the first entry, never a fallback.
  const costs = (m) => !isFreeModel(m);
  const chain = [];
  const push = (m) => {
    if (m && !chain.includes(m)) chain.push(m);
  };
  if (!(noCharge && costs(requested))) push(requested);
  if (twin) {
    for (const m of twinChain(requested)) if (!(noCharge && costs(m))) push(m);
  }
  if (isFreeModel(requested)) for (const m of freeModels(requested)) push(m);
  // "free" mode with a paid model that has no zero-credit twin: the chain is
  // empty, and the caller decides what to say about it.
  return chain;
}

// ---------------------------------------------------------------------------
// credit policy (the dashboard switch)
// ---------------------------------------------------------------------------

// MODES:
//   free    — never spend credits: only zero-credit models are called
//   prefer  — zero-credit models first; spend credits only when none can answer
//   credit  — always spend the account's credits on the model the client named
export const MODES = ["free", "prefer", "credit"];

export function normalizeMode(mode) {
  return MODES.includes(mode) ? mode : "prefer";
}

// canCharge reports whether this account can pay for a credit-costing model
// under the given mode. In "free" mode nobody may be charged. In "credit" mode
// an account whose balance is known to be empty is rejected before the call so
// the next account with credits is tried without wasting a round trip. In
// "prefer" mode the paid tier is the fallback after the free tier, so an empty
// balance is only checked at the point of use, through isOut below.
export function canCharge(a, mode) {
  if (mode === "free") return false;
  if (mode === "credit") {
    const now = Date.now();
    if ((a.creditUntil || 0) > now) return false;
    const c = a.credit;
    if (c && Number.isFinite(Number(c.remain)) && Number(c.remain) <= 0) return false;
  }
  return true;
}

// ---------------------------------------------------------------------------
// error classification
// ---------------------------------------------------------------------------

export const isQuotaError = (e) => !!e && QUOTA_CODES.has(Number(e.code));
export const isCreditError = (e) => !!e && CREDIT_CODES.has(Number(e.code));
export const isBlockedError = (e) => !!e && BLOCK_CODES.has(Number(e.code));
export const isGoneError = (e) => !!e && GONE_CODES.has(Number(e.code));
export const isRestrictedError = (e) => !!e && RESTRICTED_CODES.has(Number(e.code));

// resetOf reads the reset stamp WorkBuddy sends back, in milliseconds.
export function resetOf(e) {
  const s = Number(e?.resetAt);
  if (s > 0) return s * 1000;
  const m = /reset at (\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})\s*UTC([+-]\d{1,2})?(?::?(\d{2}))?/i.exec(
    e?.message || "",
  );
  if (!m) return 0;
  let zone = "Z";
  if (m[3]) {
    const sign = m[3].startsWith("-") ? "-" : "+";
    const hours = String(Math.abs(Number.parseInt(m[3], 10))).padStart(2, "0");
    const mins = (m[4] ?? "00").padStart(2, "0");
    zone = `${sign}${hours}:${mins}`;
  }
  const at = Date.parse(`${m[1]}T${m[2]}${zone}`);
  return Number.isFinite(at) ? at : 0;
}

// ---------------------------------------------------------------------------
// ledger
// ---------------------------------------------------------------------------

function ledgerOf(a) {
  if (!a.quota || typeof a.quota !== "object" || Array.isArray(a.quota)) a.quota = {};
  return a.quota;
}

export function stateOf(a, model) {
  return ledgerOf(a)[model] ?? null;
}

// isOut answers "would a request for this model on this account fail now?".
export function isOut(a, model) {
  const now = Date.now();
  // a spent credit balance rests every model that costs credits; zero-credit
  // models keep answering, which is why this is not an account-wide rest
  if (Number(a.credit?.remain) <= 0 && !isFreeModel(model)) return true;
  if ((a.creditUntil || 0) > now && !isFreeModel(model)) return true;
  const s = stateOf(a, model);
  if (!s) return false;
  if (s.blockedUntil > now) return true;
  if (s.exhaustedUntil > now) return true;
  return false;
}

// noteUsage takes the usage block of a finished answer into the ledger.
export function noteUsage(a, model, usage) {
  if (!usage || typeof usage !== "object") return false;
  const now = Date.now();
  const led = ledgerOf(a);
  let changed = false;

  if (Number.isFinite(usage.credit) && usage.credit > 0) {
    a.credits = Math.round(((a.credits || 0) + usage.credit) * 1000) / 1000;
    changed = true;
  }

  const q = usage.quota;
  if (q && typeof q === "object") {
    const resetAt = Number(q.reset_at) > 0 ? Number(q.reset_at) * 1000 : 0;
    const percent = Math.max(0, Math.min(100, Number(q.percent) || 0));
    // Only the model this answer was produced by is written. The shared_models
    // list names other models that bill to the same credit family, but their
    // own daily allowances move independently — a family that is 16% used here
    // can be 65% used there — so marking them from this number would take a
    // working model out of service.
    const cur = led[model] ?? {};
    const next = { ...cur, percent, at: now };
    if (resetAt) next.resetAt = resetAt;
    if (q.model && q.model !== model) next.canonical = String(q.model);
    if (percent >= 100) next.exhaustedUntil = resetAt || now + DEFAULT_OUT_MS;
    else if (next.exhaustedUntil && next.exhaustedUntil <= now) delete next.exhaustedUntil;
    led[model] = next;
    changed = true;
  }
  return changed;
}

function note(a, model, patch) {
  const led = ledgerOf(a);
  led[model] = { ...(led[model] ?? {}), ...patch, at: Date.now() };
  return led[model];
}

// noteQuotaError records a model allowance that just ran out and when it returns.
export function noteQuotaError(a, model, e) {
  const now = Date.now();
  const resetAt = resetOf(e);
  const st = note(a, model, {
    percent: 100,
    at: now,
    ...(resetAt ? { resetAt, exhaustedUntil: resetAt } : { exhaustedUntil: now + DEFAULT_OUT_MS }),
  });
  a.lastError = String(e?.message ?? "").slice(0, 300);
  a.lastErrorAt = now;
  return st;
}

// noteBlocked records a model this account's plan does not include.
export function noteBlocked(a, model, e) {
  const now = Date.now();
  const st = note(a, model, { blockedUntil: now + BLOCK_MS, at: now });
  a.lastError = String(e?.message ?? "").slice(0, 300);
  a.lastErrorAt = now;
  return st;
}

// noteRestricted records that the service has restricted the whole account
// (HTTP 403, code 11140). The mark is account-wide and time-limited: the
// account is tried again after RESTRICTED_RECHECK_MS, because the restriction
// is lifted on the service's side and nothing here is told when. Unlike a dead
// token this is NOT needsLogin — signing in again does not lift it.
export function noteRestricted(a, e) {
  const now = Date.now();
  a.restrictedUntil = now + RESTRICTED_RECHECK_MS;
  a.lastError = String(e?.message ?? "").slice(0, 300);
  a.lastErrorAt = now;
  return a.restrictedUntil;
}

// noteCreditError records an account whose credit balance is empty. It affects
// every model that costs credits, but zero-credit models keep working, so it is
// stored on the account rather than on a model bucket.
export function noteCreditError(a, e) {
  const now = Date.now();
  const resetAt = resetOf(e);
  a.creditUntil = resetAt > now ? resetAt : now + CREDIT_OUT_MS;
  a.lastError = String(e?.message ?? "").slice(0, 300);
  a.lastErrorAt = now;
  return a.creditUntil;
}

// noteSuccess clears whatever mark was on this pair: a call that went through
// proves the pair is usable again. A paid model answering also proves the
// credit balance is not empty, whatever an earlier failure said.
export function noteSuccess(a, model) {
  const s = stateOf(a, model);
  if ((a.creditUntil || 0) > 0 && !isFreeModel(model)) delete a.creditUntil;
  if (!s) return false;
  let changed = false;
  if (s.blockedUntil) {
    delete s.blockedUntil;
    changed = true;
  }
  if (s.exhaustedUntil) {
    delete s.exhaustedUntil;
    changed = true;
  }
  if (Number(s.percent) >= 100) {
    s.percent = 0;
    changed = true;
  }
  if (changed) s.at = Date.now();
  return changed;
}

// ---------------------------------------------------------------------------
// reporting
// ---------------------------------------------------------------------------

// outModels lists the models this account cannot serve right now.
export function outModels(a) {
  const led = ledgerOf(a);
  const now = Date.now();
  const out = [];
  const creditOut = (a.creditUntil || 0) > now;
  if (creditOut) out.push({ model: "credits", until: a.creditUntil, blocked: false, credit: true });
  for (const [model, s] of Object.entries(led)) {
    const until = Math.max(Number(s.blockedUntil) || 0, Number(s.exhaustedUntil) || 0);
    if (until > now) out.push({ model, until, blocked: (s.blockedUntil || 0) > now });
  }
  return out.sort((x, y) => x.until - y.until);
}

// nextReset is the earliest moment capacity comes back for this account.
export function nextReset(a) {
  const now = Date.now();
  let best = 0;
  for (const { until } of outModels(a)) {
    if (until > now && (!best || until < best)) best = until;
  }
  return best;
}

// modelReport summarises the whole pool for one model id.
export function modelReport(accounts, model) {
  let ready = 0;
  let out = 0;
  let blocked = 0;
  let nextResetAt = 0;
  for (const a of accounts) {
    if (a.disabled) continue;
    const s = stateOf(a, model);
    const now = Date.now();
    if ((s?.blockedUntil ?? 0) > now) {
      blocked += 1;
      continue;
    }
    if ((a.creditUntil ?? 0) > now && !isFreeModel(model)) {
      out += 1;
      if (!nextResetAt || a.creditUntil < nextResetAt) nextResetAt = a.creditUntil;
      continue;
    }
    if ((s?.exhaustedUntil ?? 0) > now) {
      out += 1;
      if (!nextResetAt || s.exhaustedUntil < nextResetAt) nextResetAt = s.exhaustedUntil;
      continue;
    }
    ready += 1;
  }
  return { ready, out, blocked, nextResetAt };
}
