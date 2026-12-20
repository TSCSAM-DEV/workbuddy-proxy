#!/usr/bin/env node
// test/stream-idle.mjs — an upstream that falls silent must not hold a request.
//
// The service sometimes takes a request, streams part of the answer and then
// never sends another byte. The socket stays open, so nothing on this side
// noticed: the proxy kept the stream forever and a harness only gave up on its
// own ten-minute idle timer (which keep-alive comments do not reset), and a
// compaction then failed twice — once on the stream and once on its five-minute
// non-streaming retry. This suite runs the real server against a stub that
// stalls on purpose and checks the contract:
//
//   - a silence after the answer began ends the attempt with one error frame
//     and [DONE], and the stalled upstream socket is dropped;
//   - a silence before anything reached the caller reopens the request, and
//     the caller sees one clean answer;
//   - a compaction summary is held back until it is whole, so a summary that
//     stalls halfway is reopened too and half of one is never delivered;
//   - a non-streamed request is reopened as well, whatever it had collected;
//   - the Anthropic surface behaves the same.
//
// HOME is expected to point at an empty directory, so the store written here
// never touches a real sign-in.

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
  if (ok) console.log(`ok   ${name}${detail ? "  (" + detail + ")" : ""}`);
  else {
    console.log(`FAIL ${name}${detail ? "  (" + detail + ")" : ""}`);
    failures += 1;
  }
}

// The scenarios, keyed by model id. Every upstream request for a model plays
// the next step of its plan and repeats the last one afterwards:
//   stall-before   headers, then nothing
//   stall-mid:text headers, one content frame, then nothing
//   ok:parts       a whole answer; parts are "delay ms:text", the delay running
//                  from the previous frame
const PLAN = {
  "idle-live-mid": ["stall-mid:cut off "],
  // a frame, then half of the next one, then silence: the half completes
  // nothing, so nothing is handed on for that read
  "idle-live-half": ["stall-half:kept "],
  "idle-live-first": ["stall-before", "ok:0:second try"],
  "idle-compact": ["stall-mid:first try ", "ok:0:whole summary"],
  "idle-compact-dead": ["stall-mid:a ", "stall-mid:b "],
  "idle-compact-slow": ["ok:0:one , 500:two , 500:three , 500:four , 500:five"],
  "idle-plain": ["stall-mid:half ", "ok:0:whole"],
  "idle-anthropic": ["stall-before", "ok:0:anthropic answer"],
  "idle-anthropic-compact": ["stall-mid:half ", "ok:0:whole anthropic summary"],
  // a first frame that never comes: the attempt must end inside its share of
  // the window and the reopened one must still answer before the harness cuts
  "idle-first-dead": ["stall-before", "stall-before"],
  "idle-first-slow": ["stall-before", "ok:0:late answer"],
  // the connection itself is torn down in the middle of the answer: the
  // service closed the socket after a frame, which reaches the proxy as a
  // bare "terminated", not as a timeout
  "idle-cut-mid": ["cut-mid", "ok:0:after the cut"],
  "idle-cut-first": ["cut-before", "ok:0:after the cut"],
  "idle-cut-plain": ["cut-mid", "ok:0:whole"],
};

const port = 3900 + Math.floor(Math.random() * 90);
const stub = `
  const http = require("node:http");
  const PLAN = ${JSON.stringify(PLAN)};
  const models = Object.keys(PLAN);
  const seen = {};       // model -> upstream requests
  const dropped = {};    // model -> stalled responses the proxy closed
  const frame = (model, text, finish) => "data: " + JSON.stringify({ id: "x", model, choices: [{ index: 0, delta: text ? { content: text } : {}, finish_reason: finish || null }] }) + "\\n\\n";
  const srv = http.createServer((req, res) => {
    req.on("error", () => {});
    res.on("error", () => {});
    if (req.url.endsWith("/v3/config")) {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ code: 0, data: { models: models.map((id) => ({ id, name: id, maxInputTokens: 1000000, maxOutputTokens: 393216 })), agents: [{ name: "cli", models }] } }));
    }
    if (req.url === "/counts") {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ seen, dropped }));
    }
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      let model = "";
      try { model = JSON.parse(body).model; } catch {}
      const plan = PLAN[model] || ["ok:0:fallback"];
      const step = plan[Math.min(seen[model] || 0, plan.length - 1)];
      seen[model] = (seen[model] || 0) + 1;
      res.writeHead(200, { "content-type": "text/event-stream" });
      if (step === "stall-before") {
        // the service sends its headers at once and its content only after the
        // prefill; here the content never comes
        res.flushHeaders();
        res.on("close", () => { dropped[model] = (dropped[model] || 0) + 1; });
        return;
      }
      if (step.startsWith("stall-mid:")) {
        res.write(frame(model, step.slice("stall-mid:".length)));
        res.on("close", () => { dropped[model] = (dropped[model] || 0) + 1; });
        return; // one frame, then silence
      }
      if (step.startsWith("stall-half:")) {
        // one whole frame, a moment later the first half of the next one, and
        // then nothing: the half is a read that completes no frame
        res.write(frame(model, step.slice("stall-half:".length)));
        setTimeout(() => res.write(frame(model, "never ").slice(0, 24)), 60);
        res.on("close", () => { dropped[model] = (dropped[model] || 0) + 1; });
        return;
      }
      if (step === "cut-before" || step === "cut-mid") {
        // the socket is destroyed under the answer: once with nothing sent,
        // once after a frame that was certainly delivered. The frame is
        // flushed and given time to reach the proxy before the cut, so the
        // test is about what the proxy has already passed on, not about a race.
        if (step === "cut-mid") {
          res.write(frame(model, "before the cut "));
          res.flushHeaders();
          setTimeout(() => res.socket.destroy(), 400);
          return;
        }
        res.write(": half");
        setTimeout(() => res.socket.destroy(), 30);
        return;
      }
      const timers = [];
      res.on("close", () => { for (const t of timers) clearTimeout(t); });
      let at = 0;
      for (const part of step.slice(3).split(", ")) {
        const i = part.indexOf(":");
        at += Number(part.slice(0, i));
        const text = part.slice(i + 1);
        timers.push(setTimeout(() => res.write(frame(model, text)), at));
      }
      timers.push(setTimeout(() => {
        res.write(frame(model, "", "stop"));
        res.write("data: " + JSON.stringify({ id: "x", model, choices: [], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }) + "\\n\\n");
        res.end("data: [DONE]\\n\\n");
      }, at + 20));
    });
  });
  srv.listen(${port + 1}, "127.0.0.1");
  setInterval(() => {}, 1 << 30);
`;

// The proxy talks to SITE.endpoint; point it at the stub by giving the child a
// copy of src whose auth.js names the stub.
const fs = await import("node:fs");
const work = join(storeDir, "stream-idle-test");
rmSync(work, { recursive: true, force: true });
mkdirSync(join(work, "src"), { recursive: true });
fs.cpSync(new URL("../src", import.meta.url), join(work, "src"), { recursive: true });
const authPath = join(work, "src", "auth.js");
fs.writeFileSync(authPath, fs.readFileSync(authPath, "utf8").replace('endpoint: "https://www.workbuddy.ai"', `endpoint: "http://127.0.0.1:${port + 1}"`));

const stubProc = spawn(process.execPath, ["-e", stub], { stdio: "ignore" });
const proxyProc = spawn(process.execPath, [join(work, "src", "index.js")], {
  env: {
    ...process.env,
    PORT: String(port),
    HOST: "127.0.0.1",
    WB_HEARTBEAT_MS: "200",
    WB_STREAM_IDLE_MS: "700",
    WB_FIRST_BYTE_MS: "600",
    WB_CHAIN_MAX_MS: "3000",
    WB_COMPACT_BUFFER_MS: "1500",
  },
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

async function counts() {
  const r = await fetch(`http://127.0.0.1:${port + 1}/counts`);
  return r.json();
}

// chat sends one chat request and returns the whole streamed text with timing.
async function chat(model, { stream = true, source = "", anthropic = false } = {}) {
  const headers = { "Content-Type": "application/json", Authorization: "Bearer test-key", "x-api-key": "test-key", "anthropic-version": "2023-06-01" };
  if (source) headers["x-zcode-query-source"] = source;
  const started = Date.now();
  const res = await fetch(`http://127.0.0.1:${port}${anthropic ? "/v1/messages" : "/v1/chat/completions"}`, {
    method: "POST",
    headers,
    body: JSON.stringify(
      anthropic
        ? { model, stream, max_tokens: 256, messages: [{ role: "user", content: "hi" }] }
        : { model, stream, messages: [{ role: "user", content: "hi" }] },
    ),
  });
  const text = await res.text();
  return { status: res.status, text, ms: Date.now() - started };
}

const frames = (text) => text.split("\n").filter((l) => l.startsWith("data: ")).map((l) => l.slice(6));
const contents = (text) =>
  frames(text)
    .filter((d) => d !== "[DONE]")
    .map((d) => JSON.parse(d))
    .map((j) => j.choices?.[0]?.delta?.content ?? "")
    .join("");
const errors = (text) => frames(text).filter((d) => d !== "[DONE]" && d.startsWith('{"error"'));

try {
  const up = await waitFor(`http://127.0.0.1:${port}/health`, 8000);
  check("the test proxy is listening", up);
  if (up) {
    // 1. the answer began and the upstream went quiet: one error frame, [DONE], and the socket is dropped
    {
      const r = await chat("idle-live-mid");
      const c = await counts();
      check("a stall after the answer began ends the stream quickly", r.ms < 4000, `${r.ms} ms`);
      check("the caller keeps the part it received", contents(r.text) === "cut off ", JSON.stringify(contents(r.text)));
      check("the caller gets exactly one error frame and [DONE]", errors(r.text).length === 1 && frames(r.text).includes("[DONE]"), `${errors(r.text).length} error frame(s); tail=${JSON.stringify(r.text.slice(-120))}`);
      check("the error frame names the silence", /stopped answering/.test(errors(r.text)[0] || ""), (errors(r.text)[0] || "").slice(0, 120));
      check("the stalled upstream was not retried behind the caller's back", c.seen["idle-live-mid"] === 1, `upstream requests=${c.seen["idle-live-mid"]}`);
      check("the stalled upstream socket was dropped", c.dropped["idle-live-mid"] === 1, `dropped=${c.dropped["idle-live-mid"]}`);
    }

    // 1b. the last thing to arrive was half a frame: it completes nothing, so
    //     nothing is handed on for that read. The stream used to stop asking
    //     for the next read right there — a pull that enqueues nothing is not
    //     repeated — so the silence deadline was never armed and the stream
    //     hung until the chain's own ceiling. It must end like any other stall.
    {
      const r = await chat("idle-live-half");
      const c = await counts();
      check("a half frame before the silence still ends the stream quickly", r.ms < 4000, `${r.ms} ms (the chain ceiling is 3000 ms)`);
      check("the caller keeps the whole frame it received", contents(r.text) === "kept ", JSON.stringify(contents(r.text)));
      check("and gets one error frame naming the silence", errors(r.text).length === 1 && /stopped answering/.test(errors(r.text)[0] || ""), `${errors(r.text).length} error frame(s); tail=${JSON.stringify(r.text.slice(-100))}`);
      check("the silent upstream was not retried behind the caller's back", c.seen["idle-live-half"] === 1, `upstream requests=${c.seen["idle-live-half"]}`);
      check("the silent upstream socket was dropped", c.dropped["idle-live-half"] === 1, `dropped=${c.dropped["idle-live-half"]}`);
    }
    // 2. the upstream went quiet before anything came: reopened, one clean answer
    {
      const r = await chat("idle-live-first");
      const c = await counts();
      check("a stall before the answer began is reopened", c.seen["idle-live-first"] === 2, `upstream requests=${c.seen["idle-live-first"]}`);
      check("the caller sees one whole answer and no error", contents(r.text) === "second try" && errors(r.text).length === 0 && frames(r.text).includes("[DONE]"), `${JSON.stringify(contents(r.text))}; ${errors(r.text).length} error frame(s)`);
      check("the reopened answer arrives in bounded time", r.ms < 5000, `${r.ms} ms`);
    }

    // 3. a compaction summary that stalls halfway is reopened; half of one is never delivered
    {
      const r = await chat("idle-compact", { source: "compact" });
      const c = await counts();
      check("a stalled compaction summary is reopened", c.seen["idle-compact"] === 2, `upstream requests=${c.seen["idle-compact"]}`);
      check("the caller receives only the whole summary", contents(r.text) === "whole summary" && errors(r.text).length === 0 && frames(r.text).includes("[DONE]"), `${JSON.stringify(contents(r.text))}; ${errors(r.text).length} error frame(s)`);
      check("the stalled first attempt was dropped", c.dropped["idle-compact"] === 1, `dropped=${c.dropped["idle-compact"]}`);
    }

    // 4. every attempt stalls: bounded retries, then one error and nothing of the halves
    {
      const r = await chat("idle-compact-dead", { source: "compact" });
      const c = await counts();
      check("a request is reopened once, not forever", c.seen["idle-compact-dead"] === 2, `upstream requests=${c.seen["idle-compact-dead"]}`);
      check("nothing of either half reaches the caller", contents(r.text) === "", JSON.stringify(contents(r.text)));
      check("the caller gets one error frame and [DONE]", errors(r.text).length === 1 && frames(r.text).includes("[DONE]"), `${errors(r.text).length} error frame(s)`);
      check("it fails in bounded time", r.ms < 5000, `${r.ms} ms`);
    }

    // 5. a summary longer than the hold window streams live after it
    {
      const r = await chat("idle-compact-slow", { source: "compact" });
      check("a long summary is delivered whole and in order", contents(r.text) === "one two three four five" && errors(r.text).length === 0 && frames(r.text).includes("[DONE]"), JSON.stringify(contents(r.text)));
    }

    // 6. a non-streamed request is reopened whatever it had collected
    {
      const r = await chat("idle-plain", { stream: false });
      const c = await counts();
      let content = "";
      try { content = JSON.parse(r.text).choices?.[0]?.message?.content ?? ""; } catch {}
      check("a stalled non-streamed request is reopened", c.seen["idle-plain"] === 2, `upstream requests=${c.seen["idle-plain"]}`);
      check("the caller gets the whole answer as JSON", r.status === 200 && content === "whole", `${r.status} ${JSON.stringify(content)}`);
    }

    // 7. the Anthropic surface reopens a stalled stream the same way
    {
      const r = await chat("idle-anthropic", { anthropic: true });
      const c = await counts();
      const starts = (r.text.match(/event: message_start/g) || []).length;
      check("an Anthropic stream that stalled is reopened", c.seen["idle-anthropic"] === 2, `upstream requests=${c.seen["idle-anthropic"]}`);
      check("the caller gets one message with the whole answer", starts === 1 && /event: message_stop/.test(r.text) && r.text.includes("anthropic answer") && !/event: error/.test(r.text), `message_start=${starts}; tail=${JSON.stringify(r.text.slice(-80))}`);
    }

    // 8. and an Anthropic compaction summary is held back too
    {
      const r = await chat("idle-anthropic-compact", { anthropic: true, source: "compact" });
      const c = await counts();
      const starts = (r.text.match(/event: message_start/g) || []).length;
      check("a stalled Anthropic summary is reopened", c.seen["idle-anthropic-compact"] === 2, `upstream requests=${c.seen["idle-anthropic-compact"]}`);
      check("only the whole summary is delivered", starts === 1 && r.text.includes("whole anthropic summary") && !r.text.includes("half") && /event: message_stop/.test(r.text), `message_start=${starts}`);
    }

    // 9. the window: a request whose first frame never comes ends inside the
    //    window (3 s here), not at whatever each attempt's own budget allows
    {
      const r = await chat("idle-first-dead");
      const c = await counts();
      check("a request with no first frame is reopened once", c.seen["idle-first-dead"] === 2, `upstream requests=${c.seen["idle-first-dead"]}`);
      check("each attempt gets a share of the window, not a whole budget", r.ms < 3200, `${r.ms} ms for two attempts in a 3 s window`);
      check("it ends with one error frame and [DONE]", errors(r.text).length === 1 && frames(r.text).includes("[DONE]"), `${errors(r.text).length} error frame(s)`);
    }

    // 10. the reopened attempt still has room to answer
    {
      const r = await chat("idle-first-slow");
      check("the reopened attempt answers inside the window", contents(r.text) === "late answer" && errors(r.text).length === 0 && r.ms < 3200, `${JSON.stringify(contents(r.text))} in ${r.ms} ms`);
    }

    // 11. the upstream connection is torn down before anything came: reopened
    {
      const r = await chat("idle-cut-first");
      const c = await counts();
      check("a connection cut before the answer is reopened", c.seen["idle-cut-first"] === 2, `upstream requests=${c.seen["idle-cut-first"]}`);
      check("the caller sees one whole answer and no error", contents(r.text) === "after the cut" && errors(r.text).length === 0 && frames(r.text).includes("[DONE]"), `${JSON.stringify(contents(r.text))}; ${errors(r.text).length} error frame(s)`);
      check("it is answered quickly, not after an idle deadline", r.ms < 2500, `${r.ms} ms`);
    }

    // 12. the connection is torn down after the answer began: what came is
    //     kept, followed by one error frame naming the cut
    {
      const r = await chat("idle-cut-mid");
      const c = await counts();
      check("a cut after the answer began is not retried behind the caller's back", c.seen["idle-cut-mid"] === 1, `upstream requests=${c.seen["idle-cut-mid"]}`);
      check("the part that arrived is kept", contents(r.text) === "before the cut ", JSON.stringify(contents(r.text)));
      check("one error frame names the closed connection", errors(r.text).length === 1 && /closed the connection/.test(errors(r.text)[0] || ""), (errors(r.text)[0] || "").slice(0, 110));
      check("the stream ends with [DONE]", frames(r.text).includes("[DONE]") && r.ms < 4000, `${r.ms} ms`);
    }

    // 13. a non-streamed request is reopened after a cut
    {
      const r = await chat("idle-cut-plain", { stream: false });
      const c = await counts();
      let content = "";
      try { content = JSON.parse(r.text).choices?.[0]?.message?.content ?? ""; } catch {}
      check("a non-streamed request is reopened after its connection was cut", c.seen["idle-cut-plain"] === 2 && r.status === 200 && content === "whole", `upstream requests=${c.seen["idle-cut-plain"]}; ${JSON.stringify(content)}`);
    }
  }
} finally {
  proxyProc.kill();
  stubProc.kill();
  rmSync(work, { recursive: true, force: true });
}

if (failures) {
  console.log(`${failures} check(s) failed`);
  process.exit(1);
}
console.log("the stream idle contract holds");
