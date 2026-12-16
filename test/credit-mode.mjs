#!/usr/bin/env node
// test/credit-mode.mjs — the three-state credit switch on the dashboard.
//
//   free    — never spend credits: only zero-credit models are called
//   prefer  — zero-credit models first; credits are the fallback
//   credit  — always spend the account's credits on the named model
//
// HOME is expected to point at an empty directory, so the store written here
// never touches a real sign-in.

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";

const storeDir = join(homedir(), ".workbuddy-proxy");
mkdirSync(storeDir, { recursive: true, mode: 0o700 });
const storePath = join(storeDir, "store.json");

function freshStore(extra = {}) {
  const now = Date.now();
  writeFileSync(storePath, JSON.stringify({
    version: 2,
    apiKey: "test-key",
    primaryId: "a1",
    chargeMode: extra.chargeMode ?? "prefer",
    accounts: [
      { id: "a1", label: "first", uid: "u1", access: "t", refresh: "r", savedAt: 1, expires: now + 3600e3, credit: { total: 100, remain: 100, at: now, groups: [] } },
      { id: "a2", label: "second", uid: "u2", access: "t", refresh: "r", savedAt: 2, expires: now + 3600e3, credit: { total: 100, remain: 100, at: now, groups: [] } },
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

const qUrl = new URL("../src/quota.js", import.meta.url).href;
const pUrl = new URL("../src/pool.js", import.meta.url).href;
const load = (url) => import(url + "?" + Math.random());

// loadProxy loads a fresh proxy.js together with a fresh pool.js that it shares.
// A fresh pool.js is needed because it caches the store in its module instance.
async function loadProxy() {
  const tag = String(Math.random());
  const fs = await import("node:fs");
  const proxySrc = fs.readFileSync(new URL("../src/proxy.js", import.meta.url), "utf8");
  // rewrite every relative import to an absolute file URL with the same tag, so
  // proxy.js and pool.js share one pool instance per scenario
  const src = proxySrc.replace(/from "\.\/([a-z]+\.js)"/g, (_, f) => `from "${new URL("../src/" + f, import.meta.url).href}?${tag}"`);
  const tmp = join(storeDir, "proxy-" + tag + ".mjs");
  fs.writeFileSync(tmp, src);
  return import(tmp);
}

// 1. fallbackChain in "free" mode never offers a credit-costing model
{
  freshStore();
  const q = await load(qUrl);
  q.setPairs([{ freeId: "deepseek-v4.1-flash", paidId: "deepseek-v4.1-flash-sg" }]);
  q.setPromotions([{ enabled: true, discount: { factor: 0 }, modelIds: ["deepseek-v4.1-flash"], schedule: { validFrom: "2026-12-01T00:00:00+08:00", validUntil: "2027-01-01T00:00:00+08:00" } }]);
  const chain = q.fallbackChain("deepseek-v4.1-flash", { twin: true, mode: "free" });
  check("free mode keeps the zero-credit model and drops its paid twin", chain.includes("deepseek-v4.1-flash") && !chain.includes("deepseek-v4.1-flash-sg"), chain.join(" -> "));
  const paidChain = q.fallbackChain("deepseek-v4.1-flash-sg", { twin: true, mode: "free" });
  check("free mode turns a paid request into its zero-credit twin", paidChain[0] === "deepseek-v4.1-flash" && !paidChain.includes("deepseek-v4.1-flash-sg"), paidChain.join(" -> "));
  const none = q.fallbackChain("glm-5.4", { twin: true, mode: "free" });
  check("free mode has no chain for a paid model with no free twin", none.length === 0, none.join(" -> "));
  const prefer = q.fallbackChain("deepseek-v4.1-flash", { twin: true, mode: "prefer" });
  check("prefer mode still offers the paid twin after the free model", prefer[0] === "deepseek-v4.1-flash" && prefer.includes("deepseek-v4.1-flash-sg"), prefer.join(" -> "));
  const credit = q.fallbackChain("deepseek-v4.1-flash-sg", { twin: true, mode: "credit" });
  check("credit mode starts at the named paid model", credit[0] === "deepseek-v4.1-flash-sg", credit.join(" -> "));
}

// 2. canCharge: who may pay in which mode
{
  freshStore();
  const q = await load(qUrl);
  const rich = { credit: { remain: 50 }, creditUntil: 0 };
  const empty = { credit: { remain: 0 }, creditUntil: 0 };
  const unknown = {};
  check("free mode forbids charging any account", q.canCharge(rich, "free") === false);
  check("prefer mode allows an account with credits", q.canCharge(rich, "prefer") === true);
  check("credit mode allows an account with credits", q.canCharge(rich, "credit") === true);
  check("credit mode skips an account whose balance is known empty", q.canCharge(empty, "credit") === false);
  check("credit mode does not reject an account whose balance was never read", q.canCharge(unknown, "credit") === true);
}

// 3. orderedAccounts: "credit" mode puts an empty-balance account behind a funded one
{
  freshStore({ chargeMode: "credit" });
  const p = await load(pUrl);
  p.getStore().accounts[0].credit = { total: 100, remain: 0, at: Date.now(), groups: [] };
  const order = p.orderedAccounts({ model: "glm-5.4" }).map((a) => a.label);
  check("credit mode orders the funded account first", order[0] === "second", order.join(" -> "));
  const freeModelOrder = p.orderedAccounts({ model: "deepseek-v4.1-flash" }).map((a) => a.label);
  check("a zero-credit model is not reordered by the balance", freeModelOrder[0] === "first", freeModelOrder.join(" -> "));
}

// 4. orderedAccounts in "free" mode never puts a paid model on an account that cannot pay
{
  freshStore({ chargeMode: "free" });
  const p = await load(pUrl);
  const order = p.orderedAccounts({ model: "glm-5.4" }).map((a) => a.label);
  check("free mode still returns every live account for the guard to refuse", order.length === 2, order.join(" -> "));
}

// 5. chatCompletion: "free" mode refuses a paid model without a zero-credit twin and sends nothing
{
  freshStore({ chargeMode: "free" });
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async (url) => {
    calls += 1;
    if (String(url).endsWith("/v3/config")) {
      return new Response(JSON.stringify({ code: 0, data: { models: [{ id: "glm-5.4", name: "GLM-5.4", maxInputTokens: 1_000_000, maxOutputTokens: 32_768 }], agents: [{ name: "cli", models: ["glm-5.4"] }], modelPromotions: [{ enabled: true, discount: { factor: 0 }, modelIds: ["deepseek-v4.1-flash"], schedule: { validFrom: "2026-12-01T00:00:00+08:00", validUntil: "2027-01-01T00:00:00+08:00" } }] } }), { status: 200, headers: { "content-type": "application/json" } });
    }
    return new Response("data: [DONE]\n\n", { status: 200, headers: { "content-type": "text/event-stream" } });
  };
  try {
    const { chatCompletion } = await load(new URL("../src/proxy.js", import.meta.url).href);
    let error = null;
    try {
      await chatCompletion({ model: "glm-5.4", messages: [{ role: "user", content: "hi" }] });
    } catch (e) {
      error = e;
    }
    check("free mode refuses a paid model with no zero-credit twin", error !== null && Number(error.status) === 402, error ? `${error.status} ${error.message}` : "no throw");
    check("no chat request was sent upstream", calls === 1, `calls=${calls} (config only)`);
  } finally {
    globalThis.fetch = originalFetch;
  }
}

// 6. chatCompletion: "free" mode answers a paid request with its zero-credit twin
{
  freshStore({ chargeMode: "free" });
  const originalFetch = globalThis.fetch;
  const sent = [];
  globalThis.fetch = async (url, opts) => {
    if (String(url).endsWith("/v3/config")) {
      return new Response(JSON.stringify({ code: 0, data: { models: [{ id: "deepseek-v4.1-flash", name: "Deepseek-V4.1-Flash", maxInputTokens: 1_000_000, maxOutputTokens: 393_216 }, { id: "deepseek-v4.1-flash-sg", name: "Deepseek-V4.1-Flash-SG", maxInputTokens: 1_000_000, maxOutputTokens: 393_216 }], agents: [{ name: "cli", models: ["deepseek-v4.1-flash", "deepseek-v4.1-flash-sg"] }], modelPromotions: [{ enabled: true, discount: { factor: 0 }, modelIds: ["deepseek-v4.1-flash"], schedule: { validFrom: "2026-12-01T00:00:00+08:00", validUntil: "2027-01-01T00:00:00+08:00" } }], productFeaturesConfig: { ModelRateLimitCap: { lines: [{ freeId: "deepseek-v4.1-flash", paidId: "deepseek-v4.1-flash-sg" }] } } } }), { status: 200, headers: { "content-type": "application/json" } });
    }
    sent.push(JSON.parse(opts.body).model);
    return new Response("data: [DONE]\n\n", { status: 200, headers: { "content-type": "text/event-stream" } });
  };
  try {
    const { chatCompletion } = await loadProxy();
    const r = await chatCompletion({ model: "deepseek-v4.1-flash-sg", messages: [{ role: "user", content: "hi" }] });
    check("free mode serves the paid name with the zero-credit twin", r.model === "deepseek-v4.1-flash" && r.requested === "deepseek-v4.1-flash-sg", `${r.requested} -> ${r.model}`);
    check("upstream only saw the zero-credit model", sent.length === 1 && sent[0] === "deepseek-v4.1-flash", sent.join(", "));
  } finally {
    globalThis.fetch = originalFetch;
  }
}

// 7. chatCompletion: "credit" mode sends the named paid model as is
{
  freshStore({ chargeMode: "credit" });
  // pool.js caches the store in its module instance. proxy.js must be loaded
  // first so it shares that instance, then the mode is switched through it.
  const originalFetch = globalThis.fetch;
  const sent = [];
  globalThis.fetch = async (url, opts) => {
    if (String(url).endsWith("/v3/config")) {
      return new Response(JSON.stringify({ code: 0, data: { models: [{ id: "glm-5.4", name: "GLM-5.4", maxInputTokens: 1_000_000, maxOutputTokens: 32_768 }], agents: [{ name: "cli", models: ["glm-5.4"] }] } }), { status: 200, headers: { "content-type": "application/json" } });
    }
    sent.push(JSON.parse(opts.body).model);
    return new Response("data: [DONE]\n\n", { status: 200, headers: { "content-type": "text/event-stream" } });
  };
  try {
    const { chatCompletion } = await loadProxy();
    const r = await chatCompletion({ model: "glm-5.4", messages: [{ role: "user", content: "hi" }] });
    check("credit mode sends the paid model unchanged", r.model === "glm-5.4" && sent[0] === "glm-5.4", sent.join(", "));
  } finally {
    globalThis.fetch = originalFetch;
  }
}

// 8. the dashboard renders the three options with a description each
{
  // the dashboard check runs in its own node process: the scenarios above left
  // a cached pool instance whose store still says "free". A clean process reads
  // the real default from the store, the same way the server does.
  const { execFileSync } = await import("node:child_process");
  const { rmSync, writeFileSync: wf } = await import("node:fs");
  const { fileURLToPath } = await import("node:url");
  rmSync(storePath, { force: true });
  const scriptPath = join(storeDir, "ui-check-" + Math.random().toString(36).slice(2) + ".mjs");
  const uiUrl = new URL("../src/ui.js", import.meta.url).href;
  wf(scriptPath, `
    const ui = await import(${JSON.stringify(uiUrl)} + "?" + Math.random());
    const html = ui.renderHome({ base: "http://127.0.0.1:3000", models: [] });
    const out = {
      card: html.includes('id="creditModeCard"'),
      options: ["free", "prefer", "credit"].filter((m) => html.includes('data-mode="' + m + '"')),
      titles: ["No credits", "Prefer credits", "Credit only"].filter((t) => html.includes(t)),
      descs: ["Never spends credits", "Zero-credit models first", "Always uses the account&#39;s credits"].filter((t) => html.includes(t)),
      on: (html.match(/class="modeopt on" data-mode="([a-z]+)"/) || [])[1] || "",
    };
    console.log(JSON.stringify(out));
  `);
  const out = JSON.parse(execFileSync(process.execPath, [scriptPath], { env: process.env, encoding: "utf8" }).trim().split("\n").pop());
  check("the dashboard has the credit usage card", out.card);
  check("the dashboard offers all three options", out.options.length === 3, out.options.join(", "));
  check("every option carries a title", out.titles.length === 3, out.titles.join(", "));
  check("every option carries a description", out.descs.length === 3, String(out.descs.length));
  check("the default selection is prefer", out.on === "prefer", `selected=${out.on || "none"}`);
}

if (failures) {
  console.log(`${failures} check(s) failed`);
  process.exit(1);
}
console.log("the credit mode contract holds");
