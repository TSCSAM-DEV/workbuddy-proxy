#!/usr/bin/env node
// test/rescue.mjs — exercise the real chatCompletion retry without network access.

import { mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

process.env.WB_TWIN = "0";
const storeDir = join(homedir(), ".workbuddy-proxy");
const storePath = join(storeDir, "store.json");
mkdirSync(storeDir, { recursive: true, mode: 0o700 });
writeFileSync(storePath, JSON.stringify({
  version: 2,
  apiKey: "test-key",
  primaryId: "a1",
  accounts: [{
    id: "a1", label: "test", uid: "test-uid", access: "test-access", refresh: "",
    expires: 0, savedAt: Date.now(),
  }],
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

const originalFetch = globalThis.fetch;
const calls = [];
let mode = "rescue";
globalThis.fetch = async (_url, options) => {
  const body = JSON.parse(options.body);
  calls.push({ body, requestId: options.headers.get("X-Conversation-Request-ID") });
  if (mode === "rescue" && calls.length === 1) {
    return new Response(JSON.stringify({ code: 11115, msg: "prompt is too long: 100001 tokens > 100000 maximum" }), {
      status: 400, headers: { "content-type": "application/json" },
    });
  }
  if (mode === "already-small" || mode === "other-400") {
    const code = mode === "already-small" ? 11115 : 11133;
    return new Response(JSON.stringify({ code, msg: "request refused" }), {
      status: 400, headers: { "content-type": "application/json" },
    });
  }
  return new Response("data: [DONE]\n\n", {
    status: 200, headers: { "content-type": "text/event-stream" },
  });
};

try {
  // A 11115 gets exactly one retry with the proven cap; turn identity and
  // caller-owned input stay the same.
  const input = { model: "deepseek-v4.1-flash", messages: [{ role: "user", content: "small synthetic prompt" }] };
  const result = await chatCompletion(input);
  await result.res.body?.cancel();
  check("11115 retry succeeds", calls.length === 2 && result.model === input.model, `calls=${calls.length}`);
  check("only the retry adds max_tokens", calls[0]?.body.max_tokens === undefined && calls[1]?.body.max_tokens === 8192);
  check("retry preserves conversation identity", calls[0]?.requestId === calls[1]?.requestId);
  check("caller request object stays unchanged", input.max_tokens === undefined);
  check("result reflects the successful retry body", result.body.max_tokens === 8192);

  // If the caller already asked for the proven cap and still receives 11115,
  // there is no smaller evidence-based retry to make.
  calls.length = 0;
  mode = "already-small";
  let smallError;
  try {
    await chatCompletion({ ...input, max_tokens: 1000 });
  } catch (e) {
    smallError = e;
  }
  check("an already-small cap is not retried", calls.length === 1 && smallError?.code === 11115);

  // A different client error is still returned on the first attempt.
  calls.length = 0;
  mode = "other-400";
  let otherError;
  try {
    await chatCompletion(input);
  } catch (e) {
    otherError = e;
  }
  check("other 400 errors are not retried", calls.length === 1 && otherError?.code === 11133);

  const store = JSON.parse(readFileSync(storePath, "utf8"));
  check("request errors do not rest the test account", !(store.accounts[0].cooldownUntil > Date.now()));
} finally {
  globalThis.fetch = originalFetch;
}

if (failures) {
  console.log(`${failures} check(s) failed`);
  process.exit(1);
}
console.log("the live retry path holds");
