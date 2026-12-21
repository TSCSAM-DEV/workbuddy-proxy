#!/usr/bin/env node
// test/image-pass.mjs — an image sent by a client reaches the upstream as an
// image, in the real server, on both the OpenAI and the Anthropic surface.
//
// The upstream is OpenAI-compatible and reads image_url parts (a live probe
// with a blue/red/green test image came back described correctly), but the
// proxy used to flatten every content array to a string, replacing the image
// with "<image_url>". This suite runs the real server against a stub upstream
// that records the body it receives and checks:
//
//   - an OpenAI chat request with an image_url part arrives with that part
//     (data URL intact), not a placeholder;
//   - a text-only request still arrives with a plain string content;
//   - a non-streamed request is forwarded and answered as a whole;
//   - an Anthropic /v1/messages request with an image block arrives as an
//     image_url part;
//   - a split user turn (text, image message, text) arrives as one message
//     with the parts in order.
//
// HOME is expected to point at an empty directory.

import { spawn } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const storeDir = join(homedir(), ".workbuddy-proxy");
const storePath = join(storeDir, "store.json");
if (existsSync(storePath)) {
  console.log(`refusing to run: ${storePath} already exists; run with HOME=<empty directory>`);
  process.exit(2);
}
mkdirSync(storeDir, { recursive: true, mode: 0o700 });
writeFileSync(storePath, JSON.stringify({
  version: 2,
  apiKey: "test-key",
  primaryId: "a1",
  chargeMode: "prefer",
  accounts: [{ id: "a1", label: "test", uid: "test-uid", access: "test-access", refresh: "", expires: 0, savedAt: Date.now() }],
}));

let failures = 0;
function check(name, ok, detail) {
  if (ok) console.log(`ok   ${name}${detail ? "  (" + detail + ") " : ""}`);
  else {
    console.log(`FAIL ${name}${detail ? "  (" + detail + ")" : ""}`);
    failures += 1;
  }
}

const port = 3980 + Math.floor(Math.random() * 90);
const stub = `
  const http = require("node:http");
  const seen = [];
  const srv = http.createServer((req, res) => {
    if (req.url.endsWith("/v3/config")) {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ code: 0, data: { models: [{ id: "img-model", name: "img-model", maxInputTokens: 1000000, maxOutputTokens: 393216 }], agents: [{ name: "cli", models: ["img-model"] }] } }));
    }
    if (req.url === "/seen") {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify(seen));
    }
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      let parsed = null;
      try { parsed = JSON.parse(body); } catch {}
      seen.push(parsed);
      const model = parsed?.model || "img-model";
      const frame = (text, finish) => "data: " + JSON.stringify({ id: "x", model, choices: [{ index: 0, delta: text ? { content: text } : {}, finish_reason: finish || null }] }) + "\\n\\n";
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(frame("noted"));
      res.write(frame("", "stop"));
      res.write("data: " + JSON.stringify({ id: "x", model, choices: [], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }) + "\\n\\n");
      res.end("data: [DONE]\\n\\n");
    });
  });
  srv.listen(${port + 1}, "127.0.0.1");
  setInterval(() => {}, 1 << 30);
`;

const fs = await import("node:fs");
const work = join(storeDir, "image-pass-test");
rmSync(work, { recursive: true, force: true });
mkdirSync(join(work, "src"), { recursive: true });
fs.cpSync(new URL("../src", import.meta.url), join(work, "src"), { recursive: true });
const authPath = join(work, "src", "auth.js");
fs.writeFileSync(authPath, fs.readFileSync(authPath, "utf8").replace('endpoint: "https://www.workbuddy.ai"', `endpoint: "http://127.0.0.1:${port + 1}"`));

const stubProc = spawn(process.execPath, ["-e", stub], { stdio: "ignore" });
const proxyProc = spawn(process.execPath, [join(work, "src", "index.js")], {
  env: { ...process.env, PORT: String(port), HOST: "127.0.0.1", WB_HEARTBEAT_MS: "200" },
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

async function seen() {
  const r = await fetch(`http://127.0.0.1:${port + 1}/seen`);
  return r.json();
}

async function post(path, body) {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer test-key", "x-api-key": "test-key", "anthropic-version": "2023-06-01" },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, text };
}

const b64 = Buffer.from("fake-png-bytes").toString("base64");
const dataUrl = `data:image/png;base64,${b64}`;

try {
  const up = await waitFor(`http://127.0.0.1:${port}/health`, 8000);
  check("the test proxy is listening", up);
  if (up) {
    // 1. OpenAI surface, streaming, with an image part
    {
      const r = await post("/v1/chat/completions", {
        model: "img-model",
        stream: true,
        max_tokens: 64,
        messages: [{ role: "user", content: [{ type: "text", text: "what is this?" }, { type: "image_url", image_url: { url: dataUrl } }] }],
      });
      const last = (await seen()).at(-1);
      const parts = last?.messages?.at(-1)?.content;
      check("an OpenAI image request is answered", r.status === 200 && r.text.includes("noted"), `status ${r.status}`);
      check("the upstream receives the image_url part", Array.isArray(parts) && parts[1]?.type === "image_url" && parts[1].image_url?.url === dataUrl, JSON.stringify(parts)?.slice(0, 120));
      check("the image is not replaced by a placeholder", !JSON.stringify(last?.messages ?? []).includes("<image_url>"));
    }

    // 2. a text-only request still goes as a plain string
    {
      await post("/v1/chat/completions", { model: "img-model", stream: true, max_tokens: 64, messages: [{ role: "user", content: [{ type: "text", text: "hello" }] }] });
      const last = (await seen()).at(-1);
      check("a text-only request still arrives as a string", last?.messages?.at(-1)?.content === "hello", JSON.stringify(last?.messages?.at(-1)?.content));
    }

    // 3. non-streamed request with an image: the whole answer comes back
    {
      const r = await post("/v1/chat/completions", {
        model: "img-model",
        stream: false,
        max_tokens: 64,
        messages: [{ role: "user", content: [{ type: "text", text: "describe" }, { type: "image_url", image_url: { url: dataUrl } }] }],
      });
      let whole = null;
      try { whole = JSON.parse(r.text); } catch {}
      check("a non-streamed image request returns a whole answer", whole?.choices?.[0]?.message?.content === "noted", r.text.slice(0, 120));
      const last = (await seen()).at(-1);
      check("a non-streamed image request also carries the image_url part", Array.isArray(last?.messages?.at(-1)?.content) && last.messages.at(-1).content[1]?.type === "image_url");
    }

    // 4. Anthropic surface: an image block becomes an image_url part
    {
      const r = await post("/v1/messages", {
        model: "img-model",
        stream: true,
        max_tokens: 64,
        messages: [{ role: "user", content: [{ type: "text", text: "describe" }, { type: "image", source: { type: "base64", media_type: "image/png", data: b64 } }] }],
      });
      const last = (await seen()).at(-1);
      const parts = last?.messages?.at(-1)?.content;
      check("an Anthropic image request is answered", r.status === 200 && r.text.includes("noted"), `status ${r.status}`);
      check("the Anthropic image block reaches the upstream as an image_url part", Array.isArray(parts) && parts[1]?.type === "image_url" && parts[1].image_url?.url === dataUrl, JSON.stringify(parts)?.slice(0, 120));
    }

    // 5. a split user turn: text message, image message, text message → one message in order
    {
      await post("/v1/chat/completions", {
        model: "img-model",
        stream: true,
        max_tokens: 64,
        messages: [
          { role: "user", content: "before" },
          { role: "user", content: [{ type: "image_url", image_url: { url: dataUrl } }] },
          { role: "user", content: "after" },
        ],
      });
      const last = (await seen()).at(-1);
      const userMsgs = (last?.messages ?? []).filter((m) => m.role === "user");
      check("a split user turn becomes one message with the parts in order", userMsgs.length === 1 && Array.isArray(userMsgs[0].content) && userMsgs[0].content[0]?.text === "before" && userMsgs[0].content[1]?.type === "image_url" && userMsgs[0].content[2]?.text === "after", JSON.stringify(userMsgs.map((m) => m.content))?.slice(0, 140));
    }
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
console.log("the image pass-through contract holds");
process.exit(0);
