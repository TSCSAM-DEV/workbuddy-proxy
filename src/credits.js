// src/credits.js — the account's credit balance, read from WorkBuddy's own meter.
//
// The site's plans-usage page is fed by POST /billing/meter/get-user-resource-summary,
// which answers the exact pools shown there:
//   CreditGroups[] { Kind: plan_base | plan_bonus | addon | benefit, CycleTotalCapacity, CycleRemainCapacity }
//   TotalCredits, IsPaidUser, SubscriptionPackageName
//
// A credit is spent only by models that are not on a zero-credit promotion, so
// this balance is what decides whether a paid model can still answer. It is
// read at most once a minute per account, and every finished answer decrements
// it locally so the number stays close to the truth between reads.

import { call, baseHeaders } from "./auth.js";

const TTL_MS = 60 * 1000;

// adoptCredits takes the meter's answer and keeps the parts the proxy needs.
export function adoptCredits(a, data) {
  if (!data || typeof data !== "object") return null;
  const num = (v) => {
    const n = Number.parseFloat(String(v ?? ""));
    return Number.isFinite(n) ? n : 0;
  };
  const groups = Array.isArray(data.CreditGroups)
    ? data.CreditGroups.map((g) => ({
        kind: String(g?.Kind ?? ""),
        name: String(g?.Name ?? ""),
        total: num(g?.CycleTotalCapacity),
        remain: num(g?.CycleRemainCapacity),
        used: num(g?.CycleUsedCapacity),
      }))
    : [];
  // TotalCredits is the site's own "Available credits" line and is the sum of
  // the pools' remain capacities. When the answer leaves TotalCredits out, the
  // per-group remain is summed instead. The total is the pools' full capacity,
  // so "0 / 350" reads as nothing left of 350, which is what the site's own
  // page says ("Available credits 0", "Used 100 / 100", "Used 250 / 250").
  const available = num(data.TotalCredits);
  const groupRemain = groups.reduce((n, g) => n + g.remain, 0);
  const groupTotal = groups.reduce((n, g) => n + g.total, 0);
  a.credit = {
    total: Math.round((groupTotal > 0 ? groupTotal : available) * 1000) / 1000,
    remain: Math.round((data.TotalCredits !== undefined ? available : groupRemain) * 1000) / 1000,
    at: Date.now(),
    plan: String(data.SubscriptionPackageName ?? ""),
    paid: data.IsPaidUser === true,
    groups,
  };
  return a.credit;
}

// creditInfo is the balance last read, or null when it was never read.
export function creditInfo(a) {
  const c = a?.credit;
  if (!c || typeof c !== "object") return null;
  return { ...c, age: Date.now() - (Number(c.at) || 0) };
}

// refreshCredits reads the meter for one account. `force` skips the cache.
export async function refreshCredits(a, { force = false } = {}) {
  const c = creditInfo(a);
  if (!force && c && c.age < TTL_MS) return c;
  try {
    const data = await call("POST", "/billing/meter/get-user-resource-summary", baseHeaders(a), {});
    return adoptCredits(a, data);
  } catch (e) {
    // a failed read leaves the previous snapshot in place
    if (c) c.stale = true;
    return c;
  }
}

// spendCredits takes an answer's credit cost off the last snapshot.
export function spendCredits(a, credit) {
  const n = Number(credit);
  if (!Number.isFinite(n) || n <= 0) return false;
  const c = creditInfo(a);
  if (!c) return false;
  a.credit.remain = Math.round(Math.max(0, c.remain - n) * 1000) / 1000;
  for (const g of a.credit.groups ?? []) {
    if (g.remain > 0) {
      const take = Math.min(g.remain, n);
      g.remain = Math.round((g.remain - take) * 1000) / 1000;
      g.used = Math.round((g.used + take) * 1000) / 1000;
      break;
    }
  }
  return true;
}

// poolCredits sums what is left across every live account.
export function poolCredits(accounts) {
  let remain = 0;
  let total = 0;
  let known = 0;
  for (const a of accounts) {
    if (a.disabled) continue;
    const c = creditInfo(a);
    if (!c) continue;
    known += 1;
    remain += c.remain;
    total += c.total;
  }
  return { remain: Math.round(remain * 1000) / 1000, total: Math.round(total * 1000) / 1000, known };
}

const inFlight = new Map();

// refreshAllCredits reads the meter for every account that is stale, in
// parallel, and returns how many answers came back. A second call while one is
// running joins the first instead of starting another.
export async function refreshAllCredits(accounts, { force = false } = {}) {
  if (inFlight.has("all")) return inFlight.get("all");
  const run = (async () => {
    let ok = 0;
    const todo = accounts.filter((a) => !a.disabled && a.access);
    await Promise.all(
      todo.map(async (a) => {
        const c = creditInfo(a);
        if (!force && c && c.age < TTL_MS) {
          ok += 1;
          return;
        }
        const next = await refreshCredits(a, { force });
        if (next && !next.stale) ok += 1;
      }),
    );
    return ok;
  })();
  inFlight.set("all", run);
  try {
    return await run;
  } finally {
    inFlight.delete("all");
  }
}
