#!/usr/bin/env node
// test/credit-fresh.mjs — the Accounts page shows the live credit meter.
//
// A balance is the meter's answer at the moment it was read. The dashboard
// only refreshed it on /capacity.json and --capacity, so an account that spent
// its credits hours ago still showed the old number ("84.86 / 93.60") on the
// Accounts page, while the site's own page said 0. This suite runs the real
// server against a stub meter, starts with a stale snapshot in the store, and
// proves that visiting /accounts, / and /accounts.json brings the number up to
// the meter's answer.
//
// HOME is expected to point at an empty directory.

import { spawn } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const storeDir = join(homedir(), ".workbuddy-proxy");
const storePath = join(storeDir, "store.json");
if (existsSync(storePath)) {
  console.log(`refusing to run: ${storePath} already exists; run with HOME=<empty directory>`);
  process.exit(2);
}
mkdirSync(storeDir, { recursive: true, mode: 0o700 });
const NOW = Date.now();
const HOUR = 3600 * 1000;
// the stale snapshot: 84.86 of 93.6, read 210 hours ago — the exact shape the
// user reported
writeFileSync(storePath, JSON.stringify({
  version: 2,
  apiKey: "test-key",
  primaryId: "a1",
  chargeMode: "prefer",
  accounts: [
    {
      id: "a1", label: "first", uid: "u1", access: "t1", refresh: "r1", savedAt: 1, expires: NOW + HOUR,
      credit: {
        total: 93.6, remain: 84.86, at: NOW - 210 * HOUR, plan: "Free", paid: false,
        groups: [
          { kind: "plan_base", name: "Plan Base Credits", total: 100, remain: 84.86, used: 15.14 },
          { kind: "benefit", name: "Platform Reward Credits", total: 250, remain: 0, used: 250 },
        ],
      },
    },
    { id: "a2", label: "second", uid: "u2", access: "t2", refresh: "r2", savedAt: 2, expires: NOW + HOUR },
  ],
}));

let failures = 0;
function check(name, ok, detail) {
  if (ok) console.log(`ok   ${name}${detail ? "  (" + detail + ")" : ""}`);
  else {
    console.log(`FAIL ${name}${detail ? "  (" + detail + ")" : ""}`);
    failures += 1;
  }
}

const port = 3990 + Math.floor(Math.random() * 90);
let meterCalls = 0;
const stub = `
  const http = require("node:http");
  let calls = 0;
  const srv = http.createServer((req, res) => {
    if (req.url.endsWith("/v3/config")) {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ code: 0, data: { models: [{ id: "deepseek-v4.1-flash", name: "Deepseek-V4.1-Flash", maxInputTokens: 1000000, maxOutputTokens: 393216 }], agents: [{ name: "cli", models: ["deepseek-v4.1-flash"] }] } }));
    }
    if (req.url.includes("get-user-resource-summary")) {
      calls += 1;
      res.writeHead(200, { "content-type": "application/json" });
      // the live meter says every pool is empty now
      return res.end(JSON.stringify({ code: 0, data: { TotalCredits: "0", SubscriptionPackageName: "Free", IsPaidUser: false,
        CreditGroups: [
          { Kind: "plan_base", Name: "Plan Base Credits", CycleTotalCapacity: "100", CycleRemainCapacity: "0", CycleUsedCapacity: "100" },
          { Kind: "plan_bonus", Name: "Plan Bonus Credits", CycleTotalCapacity: "0", CycleRemainCapacity: "0", CycleUsedCapacity: "0" },
          { Kind: "addon", Name: "Top-up Credits", CycleTotalCapacity: "0", CycleRemainCapacity: "0", CycleUsedCapacity: "0" },
          { Kind: "benefit", Name: "Platform Reward Credits", CycleTotalCapacity: "250", CycleRemainCapacity: "0", CycleUsedCapacity: "250" },
        ] } }));
    }
    if (req.url === "/meter-calls") {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ calls }));
    }
    res.writeHead(404); res.end("no");
  });
  srv.listen(${port + 1}, "127.0.0.1");
  setInterval(() => {}, 1 << 30);
`;

const fs = await import("node:fs");
const work = join(storeDir, "credit-fresh-test");
rmSync(work, { recursive: true, force: true });
mkdirSync(join(work, "src"), { recursive: true });
fs.cpSync(new URL("../src", import.meta.url), join(work, "src"), { recursive: true });
const authPath = join(work, "src", "auth.js");
fs.writeFileSync(authPath, fs.readFileSync(authPath, "utf8").replace('endpoint: "https://www.workbuddy.ai"', `endpoint: "http://127.0.0.1:${port + 1}"`));

const stubProc = spawn(process.execPath, ["-e", stub], { stdio: "ignore" });
const proxyProc = spawn(process.execPath, [join(work, "src", "index.js")], {
  env: { ...process.env, PORT: String(port), HOST: "127.0.0.1" },
  stdio: "ignore",
});

async function waitFor(url, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try {
      const r = await fetch(url);
      if (r.ok) return true;
    } catch {}
    await new Promise((r) => setTimeout(r, 150));
  }
  return false;
}

try {
  const up = await waitFor(`http://127.0.0.1:${port}/health`, 8000);
  check("the test proxy is listening", up);
  if (up) {
    // the store still holds the old snapshot before any visit
    const before = JSON.parse(readFileSync(storePath, "utf8")).accounts[0].credit;
    check("the stale snapshot is in the store before the visit", before.remain === 84.86, `${before.remain}`);

    // visiting the Accounts page must refresh the meter before rendering
    const html = await (await fetch(`http://127.0.0.1:${port}/accounts`)).text();
    check("the Accounts page shows the live zero, not the stale 84.86", html.includes("0.00") && !html.includes("84.86"), "page rendered");
    check("the Accounts page says the snapshot was just read", html.includes("read just now") || html.includes("read 0 min ago") || /read (just now|\d+ min ago)/.test(html));
    const after = JSON.parse(readFileSync(storePath, "utf8")).accounts[0].credit;
    check("the store now holds the meter's zero with a fresh timestamp", after.remain === 0 && after.total === 350 && Date.now() - after.at < 60000, `remain=${after.total === 350 ? 0 : after.remain} total=${after.total} age=${Math.round((Date.now() - after.at) / 1000)}s`);
    const calls = (await (await fetch(`http://127.0.0.1:${port + 1}/meter-calls`)).json()).calls;
    check("the meter was actually read", calls >= 2, `meter calls=${calls}`);

    // the second visit inside the 60 s TTL does not re-read the meter
    await (await fetch(`http://127.0.0.1:${port}/accounts`)).text();
    const calls2 = (await (await fetch(`http://127.0.0.1:${port + 1}/meter-calls`)).json()).calls;
    check("a second visit inside the TTL is served from the fresh snapshot", calls2 === calls, `meter calls=${calls2}`);

    // the overview and the JSON view refresh too
    const home = await (await fetch(`http://127.0.0.1:${port}/`)).text();
    check("the Overview page shows the live credit total", home.includes("0.00") && !home.includes("84.86"), "overview rendered");
    const j = await (await fetch(`http://127.0.0.1:${port}/accounts.json`)).json();
    check("accounts.json reports the live snapshot", j.accounts[0].credit.remain === 0 && j.accounts[0].credit.total === 350, JSON.stringify(j.accounts[0].credit?.remain));
  }
} catch (e) {
  console.log("FAIL unexpected error:", e?.stack || e);
  failures += 1;
} finally {
  try { proxyProc.kill(); } catch {}
  try { stubProc.kill(); } catch {}
}

if (failures) {
  console.log(`${failures} check(s) failed`);
  process.exit(1);
}
console.log("the credit freshness contract holds");
process.exit(0);
