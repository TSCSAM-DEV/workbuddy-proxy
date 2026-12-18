#!/usr/bin/env node
// test/early-headers.mjs — a streamed request must get its headers at once.
//
// A compaction-sized prompt keeps the upstream silent for minutes before its
// first byte. The harness starts its headers timeout when the request leaves
// and gives up with "Headers Timeout Error" if nothing comes back. So a
// streaming request receives its SSE headers and a keep-alive comment right
// away, the real frames follow when the upstream answers, and a failure after
// the headers is still delivered as an SSE error frame, not a dropped socket.

import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const storeDir = join(homedir(), ".workbuddy-proxy");
mkdirSync(storeDir, { recursive: true, mode: 0o700 });
writeFileSync(join(storeDir, "store.json"), JSON.stringify({
  version: 2,
  apiKey: "test-key",
  primaryId: "a1",
  chargeMode: "credit",
  accounts: [{ id: "a1", label: "test", uid: "test-uid", access: "test-access", refresh: "", expires: 0, savedAt: Date.now() }],
}));

let failures = 0;
function check(name, ok, detail) {
  if (ok) console.log(`ok   ${name}${detail ? "  (" + detail + ")" : ""}`);
  else {
    console.log(`FAIL ${name}${detail ? "  (" + detail + ")" : ""}`);
    failures += 1;
  }
}

// The real server in a child process with a slow fake upstream: the upstream
// answers the plan config at once and holds the chat for 3 seconds before its
// first byte. HEARTBEAT is shortened to 300 ms so the test stays quick.
const port = 3900 + Math.floor(Math.random() * 90);
const stub = `
  const http = require("node:http");
  const srv = http.createServer((req, res) => {
    if (req.url.endsWith("/v3/config")) {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ code: 0, data: { models: [{ id: "deepseek-v4.1-flash", name: "Deepseek-V4.1-Flash", maxInputTokens: 1000000, maxOutputTokens: 393216 }], agents: [{ name: "cli", models: ["deepseek-v4.1-flash"] }] } }));
    }
    req.resume();
    req.on("end", () => {
      setTimeout(() => {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write("data: " + JSON.stringify({ id: "x", model: "deepseek-v4.1-flash", choices: [{ index: 0, delta: { role: "assistant", content: "hi" }, finish_reason: null }] }) + "\\n\\n");
        // a long pause after the first frame: the proxy must keep sending
        // keep-alive comments for the whole pause, not just once
        setTimeout(() => {
          res.write("data: " + JSON.stringify({ id: "x", model: "deepseek-v4.1-flash", choices: [{ index: 0, delta: { content: "!" }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }) + "\\n\\n");
          res.end("data: [DONE]\\n\\n");
        }, 2500);
      }, 3000);
    });
  });
  srv.listen(${port + 1}, "127.0.0.1");
  setInterval(() => {}, 1 << 30);
`;
// The proxy talks to SITE.endpoint; point it at the stub by editing the URL
// through an env var is not available, so the test starts the stub on a port
// and the proxy child imports auth.js with SITE.endpoint replaced in a copy.
const fs = await import("node:fs");
const work = join(storeDir, "early-test");
mkdirSync(join(work, "src"), { recursive: true });
fs.cpSync(new URL("../src", import.meta.url), join(work, "src"), { recursive: true });
const authPath = join(work, "src", "auth.js");
let auth = fs.readFileSync(authPath, "utf8");
auth = auth.replace('endpoint: "https://www.workbuddy.ai"', `endpoint: "http://127.0.0.1:${port + 1}"`);
fs.writeFileSync(authPath, auth);

const stubProc = spawn(process.execPath, ["-e", stub], { stdio: "ignore" });
const proxyProc = spawn(process.execPath, [join(work, "src", "index.js")], {
  env: { ...process.env, PORT: String(port), HOST: "127.0.0.1", WB_HEARTBEAT_MS: "300" },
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
    const started = Date.now();
    const res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer test-key" },
      body: JSON.stringify({ model: "deepseek-v4.1-flash", stream: true, messages: [{ role: "user", content: "hi" }] }),
    });
    const headerMs = Date.now() - started;
    check("headers arrive before the upstream first byte", res.ok && headerMs < 1500, `${headerMs} ms`);
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let text = "";
    const firstByteAt = [];
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = dec.decode(value, { stream: true });
      if (!text.trim()) firstByteAt.push(Date.now() - started);
      text += chunk;
    }
    const total = Date.now() - started;
    check("at least one keep-alive comment comes before the first frame", text.includes(": keep-alive"), `first read at ${firstByteAt[0]} ms`);
    check("the stream still ends with the answer and [DONE]", text.includes("hi") && text.includes("data: [DONE]"), `${text.length} bytes in ${total} ms; tail=${JSON.stringify(text.slice(-160))}`);
    check("a keep-alive arrived while waiting for the upstream", /: keep-alive/.test(text.slice(0, text.indexOf("data:"))), "comment before first data frame");
    const between = text.slice(text.indexOf('"content":"hi"'), text.indexOf('"content":"!"'));
    const gapBeats = (between.match(/: keep-alive/g) || []).length;
    check("keep-alives continue through a long mid-stream pause", gapBeats >= 2, `${gapBeats} comments during a 2.5 s pause`);
  }
} finally {
  proxyProc.kill();
  stubProc.kill();
}

if (failures) {
  console.log(`${failures} check(s) failed`);
  process.exit(1);
}
console.log("the early headers contract holds");
