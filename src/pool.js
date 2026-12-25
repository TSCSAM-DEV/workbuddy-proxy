// src/pool.js — account selection with primary-first, fallback-second order.
//
// The order is deterministic and never round-robin: the primary account is
// tried first, then the remaining accounts in the order they were added. An
// account that fails is put on a short cooldown so the next request skips it,
// and the request itself is retried on the following account.
//
// Capacity is tracked per account *and per model*, because WorkBuddy meters
// each model separately. A model that ran out does not take the account out of
// service; only its own bucket is marked. See quota.js.

import { loadStore, saveStore } from "./store.js";
import { needsRenewal, renewAccount, WBError } from "./auth.js";
import {
  isQuotaError,
  isCreditError,
  isBlockedError,
  isGoneError,
  isRestrictedError,
  noteQuotaError,
  noteCreditError,
  noteBlocked,
  noteRestricted,
  RESTRICTED_RECHECK_MS,
  isOut,
  stateOf,
  outModels,
  nextReset,
  normalizeMode,
  canCharge,
  isFreeModel,
} from "./quota.js";

const COOLDOWN_AUTH_MS = 10 * 60 * 1000; // a refused token
const COOLDOWN_TRANSIENT_MS = 60 * 1000; // a network or 5xx failure
const COOLDOWN_BUSY_MS = 20 * 1000; // a plain 429 with no model code

// isRestricted answers whether an error is the service's account restriction
// (HTTP 403 with code 11140, "Your account has been restricted due to unusual
// activity"). It looks like an auth failure but is not one: the token is valid
// and renewing it, or signing in again, hands out a token that is refused the
// same way. Classifying it as needsLogin told the user to sign in again —
// which they did, several times, and the account came back restricted every
// time. The distinction decides the dashboard's advice and the cooldown.
export const isRestricted = (e) => e?.status === 403 && isRestrictedError(e);

// Requests are metered per model, and the meter also counts how fast they
// arrive. Keeping a few in flight per account, and spacing them slightly,
// reaches the limit later than a burst does.
const MAX_INFLIGHT = 4;
const MIN_GAP_MS = 120;

let store = null;
const renewing = new Map();
const gates = new Map();
const sleep = (ms, signal) =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) {
      const e = new Error("request cancelled");
      e.name = "AbortError";
      return reject(e);
    }
    let timer = null;
    const onAbort = () => {
      clearTimeout(timer);
      const e = new Error("request cancelled");
      e.name = "AbortError";
      reject(e);
    };
    timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });

export function getStore() {
  if (!store) store = loadStore();
  return store;
}

export function reloadStore() {
  store = loadStore();
  return store;
}

export function persist() {
  if (store) saveStore(store);
}

export function apiKey() {
  return getStore().apiKey;
}

// rotateApiKey makes a new proxy key; every client using the old one must be
// updated.
export function rotateApiKey(key) {
  const s = getStore();
  s.apiKey = key;
  saveStore(s);
  return s.apiKey;
}

export function accounts() {
  return getStore().accounts;
}

export function primaryId() {
  return getStore().primaryId;
}

export function setPrimary(id) {
  const s = getStore();
  if (!s.accounts.some((a) => a.id === id)) throw new WBError("no such account", 0, 404);
  s.primaryId = id;
  saveStore(s);
}

export function addAccount(acc) {
  const s = getStore();
  // one record per uid + enterprise: signing the same account in again replaces
  // its tokens instead of adding a duplicate
  const same = s.accounts.find((a) => a.uid && a.uid === acc.uid && a.enterpriseId === acc.enterpriseId);
  if (same) {
    Object.assign(same, acc, { id: same.id, disabled: same.disabled, quota: same.quota, credits: same.credits });
    // fresh tokens mean a fresh start: clear every old fault. A needsLogin or
    // restricted mark left over from the previous token used to survive the
    // sign-in, so a re-added account looked broken at once ("needs sign-in"
    // right after signing in) even though the new tokens had not been tried.
    Object.assign(same, {
      needsLogin: false,
      restrictedUntil: 0,
      cooldownUntil: 0,
      failures: 0,
      lastError: "",
      lastErrorAt: 0,
    });
    if (!s.primaryId) s.primaryId = same.id;
    saveStore(s);
    return same;
  }
  s.accounts.push(acc);
  if (!s.primaryId) s.primaryId = acc.id;
  saveStore(s);
  return acc;
}

export function removeAccount(id) {
  const s = getStore();
  s.accounts = s.accounts.filter((a) => a.id !== id);
  if (s.primaryId === id) s.primaryId = s.accounts[0]?.id ?? "";
  saveStore(s);
}

export function updateAccount(id, patch) {
  const s = getStore();
  const a = s.accounts.find((x) => x.id === id);
  if (!a) throw new WBError("no such account", 0, 404);
  Object.assign(a, patch);
  saveStore(s);
  return a;
}

// chargeMode is the credit policy currently selected on the dashboard:
// free (never charge), prefer (free first, credits as fallback), credit
// (always charge the account for the model asked for).
export function chargeMode() {
  return normalizeMode(getStore().chargeMode);
}

export function setChargeMode(mode) {
  const s = getStore();
  s.chargeMode = normalizeMode(mode);
  saveStore(s);
  return s.chargeMode;
}

// orderedAccounts is the selection order: the primary first, then the rest in
// the order they were added. Disabled accounts and accounts cooling down are
// left out unless nothing else is left.
//
// With a model given, an account whose bucket for that model is known to be
// empty is pushed behind the ones that still have room, but never dropped:
// the ledger can be stale and the real answer is the upstream response.
//
// With mode "credit" and a model that costs credits, an account whose balance
// is known to be empty is pushed to the back the same way, so the first
// attempt lands on an account that can actually pay.
//
// `skip` names accounts to leave out entirely. They are taken out BEFORE the
// tiers are formed, not after: only the first tier that has anything is
// returned, so filtering afterwards left nothing at all whenever the accounts
// that were left sat in a later tier — an account merely resting, say — and the
// request failed with "no usable account" while a usable one existed.
export function orderedAccounts({ includeCooling = false, model = "", mode, skip } = {}) {
  const s = getStore();
  const live = s.accounts.filter((a) => !a.disabled && !skip?.has(a.id));
  const primary = live.find((a) => a.id === s.primaryId);
  const rest = live.filter((a) => a.id !== s.primaryId).sort((x, y) => x.savedAt - y.savedAt);
  const all = primary ? [primary, ...rest] : rest;
  if (includeCooling) return all;

  const now = Date.now();
  const m = normalizeMode(mode ?? s.chargeMode);
  const paidModel = !!model && !isFreeModel(model);
  const resting = (a) => (a.cooldownUntil || 0) > now;
  const spent = (a) => (model ? isOut(a, model) : false);
  // an account that cannot pay for a paid model under this mode is treated
  // like one whose bucket is spent: behind the ones that can, never dropped
  const cannotPay = (a) => (paidModel && !canCharge(a, m) ? true : false);

  // An account whose sign-in the service has refused comes last, behind every
  // account that is merely resting. It used to be only put on a cooldown, so
  // every ten minutes it was tried again, refused again, and put back — and
  // until then each request that landed on it waited for a refusal first.
  // A restricted account (403 code 11140) sits in the same last tier while its
  // restriction holds, but the mark is time-limited and clears itself.
  const restricted = (a) => (a.restrictedUntil || 0) > now;
  const refused = (a) => a.needsLogin === true;
  const tiers = [
    all.filter((a) => !refused(a) && !restricted(a) && !resting(a) && !spent(a) && !cannotPay(a)),
    all.filter((a) => !refused(a) && !restricted(a) && !resting(a) && (spent(a) || cannotPay(a))),
    all.filter((a) => !refused(a) && !restricted(a) && resting(a) && !spent(a) && !cannotPay(a)),
    all.filter((a) => !refused(a) && !restricted(a) && resting(a) && (spent(a) || cannotPay(a))),
    all.filter((a) => restricted(a) && !refused(a)),
    all.filter((a) => refused(a) || restricted(a)),
  ];
  for (const t of tiers) if (t.length) return t;
  return all;
}

// outFor answers two things about one model: whether every live account is
// already known to be out of it, and when the first of them gets capacity back.
// A caller uses it to avoid spending an attempt on a bucket that is empty, and
// to decide whether waiting briefly is worth it.
export function outFor(model) {
  const live = getStore().accounts.filter((a) => !a.disabled);
  if (!live.length) return { all: false, until: 0 };
  let until = 0;
  for (const a of live) {
    if (!isOut(a, model)) return { all: false, until: 0 };
    const s = stateOf(a, model);
    const u = Math.max(Number(s?.blockedUntil) || 0, Number(s?.exhaustedUntil) || 0);
    if (u && (!until || u < until)) until = u;
  }
  return { all: true, until };
}

// loadOf is how full this model's allowance is on the accounts that can still
// serve it: the highest percentage any of them reports, so the answer is about
// the worst case rather than the average. 100 means the model is out somewhere.
export function loadOf(model) {
  const live = getStore().accounts.filter((a) => !a.disabled);
  if (!live.length) return { worst: 0, open: 0, total: 0 };
  let worst = 0;
  let open = 0;
  for (const a of live) {
    if (isOut(a, model)) continue;
    open += 1;
    const p = Number(stateOf(a, model)?.percent) || 0;
    if (p > worst) worst = p;
  }
  return { worst: open ? worst : 100, open, total: live.length };
}

function cool(a, ms, error) {
  a.cooldownUntil = Date.now() + ms;
  a.lastError = String(error || "").slice(0, 300);
  a.lastErrorAt = Date.now();
  a.failures = (a.failures || 0) + 1;
}

// isTransportError answers whether a failure happened on the way to or from the
// service rather than inside the answer: a refused or reset connection, a DNS
// miss, a TLS fault, a connect or body timeout. `fetch` reports all of these as
// a bare TypeError("fetch failed") and puts the detail under .cause, so both
// levels are read. Such a failure says nothing about the account, which is why
// it must fall through to the next candidate instead of ending the request.
export function isTransportError(e) {
  if (!e) return false;
  // an abort from the caller is not the network's fault and is handled earlier
  if (e.name === "AbortError") return false;
  // our own first-byte deadline: the connection sat silent for the whole
  // budget, so the account gets no second try here
  if (e.name === "TimeoutError") return true;

  const codes = new Set([
    "ECONNREFUSED", "ECONNRESET", "EPIPE", "ETIMEDOUT", "ENOTFOUND", "EAI_AGAIN",
    "EHOSTUNREACH", "ENETUNREACH", "ENETDOWN", "ECONNABORTED", "EPROTO",
    "ERR_TLS_CERT_ALTNAME_INVALID", "CERT_HAS_EXPIRED", "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
    "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT",
    "UND_ERR_SOCKET", "UND_ERR_CLOSED",
  ]);
  for (let cur = e, depth = 0; cur && depth < 5; cur = cur.cause, depth++) {
    if (codes.has(cur.code)) return true;
    if (/socket hang up|other side closed|network|connection|timed? ?out/i.test(cur.message || "")) return true;
  }
  return /fetch failed/i.test(e.message || "");
}

// isPermanentRequestError answers whether the service rejected the request
// itself rather than failing to serve it: a prompt over the token limit
// (11115), parameters the parser refuses (11133), a body that is too large. No
// account and no twin model can make such a request succeed, so it must not be
// retried anywhere — and, just as important, it must not rest the account that
// reported it. A healthy account was being cooled for a minute every time a
// client sent one oversized turn, which is how a heavy project left every
// account resting and unable to serve anything.
export function isPermanentRequestError(e) {
  if (!e || !e.status) return false;
  if (e.status < 400 || e.status >= 500) return false;
  // these three say something about the account, not about the request
  if (e.status === 401 || e.status === 403 || e.status === 429) return false;
  return true;
}

function ok(a) {
  a.failures = 0;
  a.cooldownUntil = 0;
  a.lastError = "";
  a.lastErrorAt = 0;
}

// ---------------------------------------------------------------------------
// per-account request gate
// ---------------------------------------------------------------------------

// acquire waits for a request slot on one account. The release function must
// be called when the upstream call has finished, whatever the outcome.
// `limit` is how many requests this caller lets one account take at once; it
// defaults to the pool's own maximum.
async function acquire(a, signal, limit = MAX_INFLIGHT) {
  let g = gates.get(a.id);
  if (!g) {
    g = { active: 0, last: 0, queue: [] };
    gates.set(a.id, g);
  }
  while (g.active >= limit) {
    // a cancel must not leave this request queued for a slot nobody will use
    await new Promise((resolve, reject) => {
      if (signal?.aborted) {
        const e = new Error("request cancelled");
        e.name = "AbortError";
        return reject(e);
      }
      const wake = () => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      };
      const onAbort = () => {
        const at = g.queue.indexOf(wake);
        if (at !== -1) g.queue.splice(at, 1);
        const e = new Error("request cancelled");
        e.name = "AbortError";
        reject(e);
      };
      g.queue.push(wake);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }
  g.active += 1;
  const wait = g.last + MIN_GAP_MS - Date.now();
  if (wait > 0) {
    try {
      await sleep(wait, signal);
    } catch (e) {
      g.active = Math.max(0, g.active - 1);
      const next = g.queue.shift();
      if (next) next();
      throw e;
    }
  }
  g.last = Date.now();
  return () => {
    g.active = Math.max(0, g.active - 1);
    const next = g.queue.shift();
    if (next) next();
  };
}

// roomOf answers whether an account can take a request right now under the
// caller's limit, without waiting.
export function roomOf(a, limit = MAX_INFLIGHT) {
  const g = gates.get(a.id);
  return !g || g.active < limit;
}

// waitForRoom resolves as soon as any of the accounts releases a slot, or
// rejects when the caller cancels. It is what lets a caller with a limit of
// its own try every account first and wait only when all of them are full.
function waitForRoom(list, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortError());
    const wakes = [];
    const done = () => {
      for (const w of wakes) w();
      signal?.removeEventListener("abort", onCancel);
      resolve();
    };
    const onCancel = () => {
      for (const w of wakes) w();
      reject(abortError());
    };
    for (const a of list) {
      let g = gates.get(a.id);
      if (!g) {
        g = { active: 0, last: 0, queue: [] };
        gates.set(a.id, g);
      }
      const wake = () => done();
      g.queue.push(wake);
      // forgotten once it has fired or is no longer wanted
      wakes.push(() => {
        const at = g.queue.indexOf(wake);
        if (at !== -1) g.queue.splice(at, 1);
      });
    }
    signal?.addEventListener("abort", onCancel, { once: true });
  });
}

const abortError = () => Object.assign(new Error("request cancelled"), { name: "AbortError" });

// ---------------------------------------------------------------------------
// token freshness
// ---------------------------------------------------------------------------

// usable returns an account whose access token is valid, renewing it first when
// it is near its end. A renewal that fails marks the account and throws.
async function usable(a) {
  if (!needsRenewal(a)) return a;

  const key = a.id;
  if (renewing.has(key)) return renewing.get(key);

  const p = (async () => {
    try {
      const next = await renewAccount(a);
      Object.assign(a, next, { needsLogin: false });
      ok(a);
      persist();
      return a;
    } catch (e) {
      const dead = e.status === 401 || e.code === 11217 || /sign in again|expired/i.test(e.message || "");
      a.needsLogin = dead;
      cool(a, dead ? COOLDOWN_AUTH_MS * 6 : COOLDOWN_TRANSIENT_MS, e.message);
      persist();
      throw e;
    } finally {
      renewing.delete(key);
    }
  })();

  renewing.set(key, p);
  return p;
}

// candidates returns the accounts to try, in order, already renewed where
// needed. Use it as: for each candidate, attempt the call; on a retryable
// failure mark it and move to the next candidate.
// `skip` names accounts this call must not use: a piece of a compaction that
// hung on one of them is asked again without it, so the retry really lands on
// another account instead of on the same one.
export async function candidates({ model = "", mode, skip } = {}) {
  const list = orderedAccounts({ model, mode, skip });
  const out = [];
  for (const a of list) {
    try {
      out.push(await usable(a));
    } catch {
      // unusable right now: the next candidate decides
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// fallback
// ---------------------------------------------------------------------------

// runWithFallback tries fn(account) on each candidate in order and returns the
// first success. A retryable failure (401, quota, 5xx, network) moves on; any
// other error is thrown at once so a bad request is not retried everywhere.
//
// Pass `model` so a model-level allowance failure is recorded against that
// model on that account instead of resting the whole account.
//
// `inflight` is a limit of the caller's on how many of its requests one
// account may take at once. The order of the accounts stays what it is — the
// first is still preferred — but an account that is full under that limit is
// tried after the ones that have room, instead of holding the request in its
// queue while another account sits idle. Only when every account is full does
// the request wait, for the first slot any of them releases.
export async function runWithFallback(fn, { onAttempt, model = "", signal, mode, skip, inflight } = {}) {
  const list = await candidates({ model, mode, skip });
  if (!list.length) {
    throw new WBError("no usable account; open /login and sign in", 0, 401);
  }
  // the accounts that can take a request now come first; the full ones follow
  // in their own order, so a full account is still used when the others fail
  const arrange = () => (inflight ? [...list.filter((a) => roomOf(a, inflight)), ...list.filter((a) => !roomOf(a, inflight))] : list);
  if (inflight && !list.some((a) => roomOf(a, inflight))) await waitForRoom(list, signal);
  const order = arrange();

  let lastErr = null;
  // A transport failure is retried once on the same account before the next
  // candidate is used. A single lost packet — or a proxy in front of the
  // service closing a pooled socket — is common and momentary; spending the
  // whole account on it would end the request for no reason.
  const retried = new Set();

  next: for (const a of order) {
    for (;;) {
      let release = () => {};
      try {
        if (signal?.aborted) {
          const e = new Error("request cancelled");
          e.name = "AbortError";
          throw e;
        }
        release = await acquire(a, signal, inflight ?? MAX_INFLIGHT);
        onAttempt?.(a);
        const result = await fn(a);
        a.requests = (a.requests || 0) + 1;
        a.lastUsedAt = Date.now();
        ok(a);
        persist();
        return { result, account: a };
      } catch (e) {
        lastErr = e;

        // The caller hung up, or its own deadline passed. That says nothing
        // about the account, so it is not put on a cooldown: a closed tab must
        // not take a healthy account out of service for a minute.
        if (e?.name === "AbortError" || signal?.aborted) throw e;

        // The model itself is unusable: trying every account would only produce
        // the same answer, so this stops here.
        if (isGoneError(e)) throw e;

        // A model allowance that ran out. The account stays in service for
        // every other model; only this bucket is marked, with the reset stamp.
        // These are checked before the permanent-request test because they are
        // 429s that do say something about this account.
        if (isQuotaError(e)) {
          if (model) noteQuotaError(a, model, e);
          a.quotaHits = (a.quotaHits || 0) + 1;
          persist();
          continue next;
        }

        // The credit balance is empty. Zero-credit models still work, so this
        // rests only the paid models of that account.
        if (isCreditError(e)) {
          noteCreditError(a, e);
          a.quotaHits = (a.quotaHits || 0) + 1;
          persist();
          continue next;
        }

        // A paywalled model for this account's user type.
        if (isBlockedError(e)) {
          if (model) noteBlocked(a, model, e);
          persist();
          continue next;
        }

        // The request itself was refused — too many tokens, bad parameters, a
        // body over the limit. Every account and every twin would answer the
        // same way, so the chain stops here and, crucially, the account is not
        // rested: the fault is in the request, not in the account. One
        // oversized turn used to cool all four accounts for a minute each.
        if (isPermanentRequestError(e)) throw e;

        // A transport failure carries no status at all: `fetch` throws a bare
        // TypeError("fetch failed") and keeps the real reason under .cause.
        // Without this test a moment of network loss looked like a permanent
        // fault, so the request was answered with HTTP 500 instead of moving on
        // to the next account — and the client read that as "the provider
        // returned a server error" for a machine that only needed another try.
        const transportGone = isTransportError(e);
        // Our own first-byte deadline fired. The account is not at fault: a
        // project-sized prompt is read and prefilled before the service says
        // anything, and a socket that stayed silent that long is either a dead
        // pooled connection or a request that needs a fresh one. It is not a
        // reason to rest the account — resting every account on one heavy
        // request is exactly what made a big project unusable — so the failure
        // is recorded and the next candidate gets a fresh socket.
        const stalled = e?.name === "TimeoutError" || e?.status === 504;

        // One loss is worth retrying where it happened; a second one on the
        // same account is the account's problem, so the next one takes over.
        if (transportGone && !stalled && !retried.has(a.id)) {
          retried.add(a.id);
          cool(a, 0, e?.message);
          await sleep(350 + Math.floor(Math.random() * 450), signal);
          continue;
        }

        if (stalled) {
          // no cooldown: the next request on this account is as likely to work
          // as on any other, and a heavy prompt should not take the pool down
          a.lastError = String(e?.message || "").slice(0, 300);
          a.lastErrorAt = Date.now();
          persist();
          continue next;
        }

        const retryable =
          transportGone ||
          e?.retryable === true ||
          e?.status === 401 ||
          e?.status === 403 ||
          e?.status === 429 ||
          e?.status >= 500 ||
          /quota|credit|limit|exceed|exhaust/i.test(e?.message || "");

        // The service has restricted the whole account (403 code 11140). This
        // is not a dead token: needsLogin would be wrong, and a Reset would
        // not help either. The account is left alone for a while and then
        // re-checked — the restriction is lifted on the service's side.
        if (isRestricted(e)) {
          noteRestricted(a, e);
          cool(a, RESTRICTED_RECHECK_MS, e?.message);
          persist();
          continue next;
        }

        const authGone = e?.status === 401 || (e?.status === 403 && !isRestrictedError(e) && !isBlockedError(e));
        if (authGone) a.needsLogin = true;
        const ms = authGone ? COOLDOWN_AUTH_MS : e?.status === 429 ? COOLDOWN_BUSY_MS : COOLDOWN_TRANSIENT_MS;
        cool(a, ms, e?.message);
        persist();

        if (!retryable) throw e;
        continue next;
      } finally {
        release();
      }
    }
  }
  throw lastErr;
}

// ---------------------------------------------------------------------------
// reporting
// ---------------------------------------------------------------------------

export function summary() {
  const s = getStore();
  const now = Date.now();
  return s.accounts.map((a) => ({
    id: a.id,
    label: a.label,
    uid: a.uid,
    enterpriseId: a.enterpriseId,
    enterpriseName: a.enterpriseName,
    primary: a.id === s.primaryId,
    disabled: a.disabled,
    needsLogin: a.needsLogin,
    restricted: (a.restrictedUntil || 0) > now,
    restrictedUntil: a.restrictedUntil || 0,
    cooling: a.cooldownUntil > now,
    cooldownSeconds: a.cooldownUntil > now ? Math.ceil((a.cooldownUntil - now) / 1000) : 0,
    expires: a.expires,
    refreshExpiresAt: a.refreshExpiresAt,
    requests: a.requests,
    failures: a.failures,
    quotaHits: a.quotaHits || 0,
    credits: a.credits || 0,
    creditUntil: a.creditUntil || 0,
    credit: a.credit ?? null,
    out: outModels(a).map((x) => ({ model: x.model, until: x.until, blocked: x.blocked, credit: x.credit === true })),
    resetAt: nextReset(a),
    lastError: a.lastError,
    lastUsedAt: a.lastUsedAt,
  }));
}

// orderPreview is the selection order as the UI shows it.
export function orderPreview(model = "") {
  return orderedAccounts({ includeCooling: true, model }).map((a) => ({ id: a.id, label: a.label }));
}
