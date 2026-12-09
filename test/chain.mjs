#!/usr/bin/env node
// test/chain.mjs — the chain ceiling is a hard deadline.
//
// The eight-minute ceiling used to apply a five-second floor to a negative
// remaining budget, so attempts kept starting after the deadline was spent: a
// caller could sit far past the ceiling with no answer. Once the deadline
// passes, no attempt may start.

import { mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

// A zero-length deadline: loading the plan configuration is allowed, but the
// first chat attempt must be refused before its account-specific fetch begins.
process.env.WB_CHAIN_MAX_MS = "0";
process.env.WB_TWIN = "0";

const storeDir = join(homedir(), ".workbuddy-proxy");
mkdirSync(storeDir, { recursive: true, mode: 0o700 });
writeFileSync(join(storeDir, "store.json"), JSON.stringify({
  version: 2,
  apiKey: "test-key",
  primaryId: "a1",
  accounts: [{ id: "a1", label: "test", uid: "test-uid", access: "test-access", refresh: "", expires: 0, savedAt: Date.now() }],
}));

const { chatCompletion } = await import(new URL("../src/proxy.js", import.meta.url).href + "?" + Math.random());

let failures = 0;
function check(name, ok, detail) {
  if (ok) console.log(`ok   ${name}${detail ? "  (" + detail + ")" : ""}`);
  else {
    console.log(`FAIL ${name}${detail ? "  (" + detail + ")" : ""}`);
    failures += 1;
  }
}

let calls = 0;
const originalFetch = globalThis.fetch;
globalThis.fetch = async (url) => {
  calls += 1;
  if (String(url).endsWith("/v3/config")) {
    return new Response(JSON.stringify({ code: 0, data: { models: [{ id: "deepseek-v4.1-flash", name: "Deepseek-V4.1-Flash", maxInputTokens: 1_000_000, maxOutputTokens: 393_216 }], agents: [{ name: "cli", models: ["deepseek-v4.1-flash"] }] } }), { status: 200, headers: { "content-type": "application/json" } });
  }
  return new Response("data: [DONE]\n\n", { status: 200, headers: { "content-type": "text/event-stream" } });
};

try {
  let error = null;
  const started = Date.now();
  try {
    await chatCompletion({ model: "deepseek-v4.1-flash", messages: [{ role: "user", content: "hello" }] });
  } catch (e) {
    error = e;
  }
  const elapsed = Date.now() - started;
  check("an expired ceiling throws", error !== null, error ? `${error.status} ${error.message}` : "no throw");
  check("it answers 504, not a request error", Number(error?.status) === 504);
  check("only the plan configuration is fetched", calls === 1, `calls=${calls}`);
  check("it fails at once, not after a budget", elapsed < 2000, `${elapsed} ms`);
} finally {
  globalThis.fetch = originalFetch;
}

if (failures) {
  console.log(`${failures} check(s) failed`);
  process.exit(1);
}
console.log("the chain ceiling holds");
