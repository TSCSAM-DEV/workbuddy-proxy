#!/usr/bin/env node
// test/compact-chunks.mjs — a history too large for one request is summarized
// in pieces.
//
// The service reads a whole prompt before it emits anything, and that grows
// with the prompt: a 3–4 MB compaction never received a first byte inside the
// harness's 300 s window (50 of 54 measured attempts). So the proxy cuts the
// history into chunks small enough to answer, summarizes each, and merges.
//
// This suite checks the pure planning half against a stub upstream through the
// real chatCompletion: the cuts, the piece requests, the merge, and what the
// harness finally receives.
//
// HOME is expected to point at an empty directory.

import { mkdirSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";

const storeDir = join(homedir(), ".workbuddy-proxy");
const storePath = join(storeDir, "store.json");
// run as a child of test/compact-chunks.mjs, which has already written the
// test store under the same HOME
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

const base = new URL("../src/", import.meta.url).href;
const load = (name, tag) => import(base + name + "?" + tag);

// One module graph per scenario: proxy.js, pool.js, quota.js, … must share one
// pool instance, so every relative import is rewritten to carry the same tag.
// `env` is in the environment while the graph is imported, because the modules
// read their constants when they load.
async function loadGraph(tag, env = {}) {
  Object.assign(process.env, env);
  try {
    return await importGraph(tag);
  } finally {
    for (const k of Object.keys(env)) delete process.env[k];
  }
}

async function importGraph(tag) {
  const fs = await import("node:fs");
  const names = ["auth", "store", "quota", "pool", "sse", "credits", "proxy", "compact"];
  const work = join(storeDir, "graph-" + tag);
  mkdirSync(work, { recursive: true });
  for (const n of names) {
    let src = fs.readFileSync(new URL(`../src/${n}.js`, import.meta.url), "utf8");
    src = src.replace(/from "\.\/([a-z]+\.js)"/g, (_, f) => `from "./${f}?${tag}"`);
    if (n === "auth") src = src.replace('endpoint: "https://www.workbuddy.ai"', 'endpoint: "http://127.0.0.1:9"');
    fs.writeFileSync(join(work, n + ".js"), src);
  }
  return { compact: await import(join(work, "compact.js")), proxy: await import(join(work, "proxy.js")) };
}

// A stub upstream that answers at once and records what it was asked. The
// answer echoes the size of the prompt it received, so the merge can be read.
function stubUpstream() {
  const seen = [];
  const sse = (model, text, finish) =>
    "data: " + JSON.stringify({ id: "x", model, choices: [{ index: 0, delta: text ? { content: text } : {}, finish_reason: finish ?? null }] }) + "\n\n";
  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url);
    if (u.endsWith("/v3/config")) {
      return new Response(JSON.stringify({ code: 0, data: { models: [{ id: "m", name: "m", maxInputTokens: 1000000, maxOutputTokens: 393216 }], agents: [{ name: "cli", models: ["m"] }] } }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (!u.endsWith("/v2/chat/completions")) return new Response("no", { status: 404 });
    const body = JSON.parse(opts.body);
    seen.push(body);
    const promptBytes = Buffer.byteLength(JSON.stringify(body.messages));
    const text = `S[${seen.length}]<${promptBytes}b,${body.messages.length}m>`;
    const out = sse("m", text) + sse("m", "", "stop") + "data: " + JSON.stringify({ id: "x", model: "m", choices: [], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }) + "\n\n" + "data: [DONE]\n\n";
    return new Response(out, { status: 200, headers: { "content-type": "text/event-stream" } });
  };
  return seen;
}

// A history shaped like a real compaction: a system prompt, a long alternating
// tool-result/assistant history, and the harness instruction on the last one.
function history(totalBytes, perMessage = 1500) {
  const msgs = [{ role: "system", content: "You are a coding agent. " + "r".repeat(3000) }];
  let size = 0;
  for (let i = 0; size < totalBytes; i++) {
    const text = `[tool_result ${i}] ` + "t".repeat(perMessage);
    msgs.push({ role: i % 2 ? "assistant" : "user", content: text });
    size += text.length;
  }
  msgs[msgs.length - 1] = { role: "user", content: msgs[msgs.length - 1].content + "\n\nYour task is to create a detailed summary of the conversation so far.\nMake it thorough." };
  return { model: "m", stream: true, max_tokens: 32000, tool_choice: "auto", tools: [{ type: "function", function: { name: "t", description: "d", parameters: { type: "object" } } }], messages: msgs };
}

const big = history(900 * 1024);

// 6. a piece that runs out of time is cut in two, and both halves answer
{
  // a piece is given 300 ms here; the first, large piece hangs, its halves do
  // not
  const { compact, proxy } = await loadGraph("run5");
  const sizes = [];
  let hangs = 0;
  // the full-size pieces are the ones that hang; anything cut from one answers
  const plan = compact.runsOf(history(600 * 1024)).runs;
  const fullSize = Math.max(...plan.map((r) => r.length));
  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url);
    if (u.endsWith("/v3/config")) return new Response(JSON.stringify({ code: 0, data: { models: [{ id: "m", name: "m", maxInputTokens: 1000000, maxOutputTokens: 393216 }], agents: [{ name: "cli", models: ["m"] }] } }), { status: 200, headers: { "content-type": "application/json" } });
    const body = JSON.parse(opts.body);
    const ask = body.messages.at(-1).content;
    const sse = (t, f) => "data: " + JSON.stringify({ id: "x", model: "m", choices: [{ index: 0, delta: t ? { content: t } : {}, finish_reason: f ?? null }] }) + "\n\n";
    if (ask.includes("ONE PART")) {
      sizes.push(body.messages.length);
      // only a full-size piece hangs; anything cut from one answers at once
      if (body.messages.length >= fullSize + 1) {
        hangs += 1;
        // headers only, then silence: the piece never begins to answer, which
        // is what the hang limit is for. A piece that has sent a byte is slow,
        // not hung, and is tested separately below.
        return new Response(new ReadableStream({ start() {} }), { status: 200, headers: { "content-type": "text/event-stream" } });
      }
      return new Response(sse("half of a summary") + sse("", "stop") + "data: [DONE]\n\n", { status: 200, headers: { "content-type": "text/event-stream" } });
    }
    return new Response(sse("FINAL") + sse("", "stop") + "data: [DONE]\n\n", { status: 200, headers: { "content-type": "text/event-stream" } });
  };
  await proxy.listModels({ force: true }).catch(() => {});
  const text = await compact.compactChunked(history(600 * 1024), { deadline: Date.now() + 60000 });
  check("the piece that ran out of time was asked, then given up", hangs >= 1, `${hangs} hanging request(s)`);
  check("it was cut in two and the halves answered", sizes.some((n) => n < fullSize + 1), `piece sizes asked: ${[...new Set(sizes)].sort((a, b) => a - b).join(",")} messages`);
  check("the compaction still ends with the merged answer", text === "FINAL", JSON.stringify(text.slice(0, 40)));
}

// A piece that has begun to answer is slow, not hung. It is never cut at the
// hang limit: cutting it throws the answer away and starts over, which on a
// live run cost 80 s more than waiting. Here the big piece sends its first
// frame at once and its last one long after the hang limit.
{
  const { compact, proxy } = await loadGraph("run6");
  let asked = 0;
  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url);
    if (u.endsWith("/v3/config")) return new Response(JSON.stringify({ code: 0, data: { models: [{ id: "m", name: "m", maxInputTokens: 1000000, maxOutputTokens: 393216 }], agents: [{ name: "cli", models: ["m"] }] } }), { status: 200, headers: { "content-type": "application/json" } });
    const body = JSON.parse(opts.body);
    const sse = (t, f) => "data: " + JSON.stringify({ id: "x", model: "m", choices: [{ index: 0, delta: t ? { content: t } : {}, finish_reason: f ?? null }] }) + "\n\n";
    if (body.messages.at(-1).content.includes("ONE PART")) {
      asked += 1;
      // first frame at once, the end 900 ms later: three times the hang limit
      const enc = new TextEncoder();
      let closed = false;
      const stream = new ReadableStream({
        start(c) {
          c.enqueue(enc.encode(sse("slow but alive ")));
          setTimeout(() => {
            if (closed) return;
            closed = true;
            c.enqueue(enc.encode(sse("", "stop") + "data: [DONE]\n\n"));
            c.close();
          }, 900);
        },
        cancel() {
          closed = true;
        },
      });
      return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
    }
    return new Response(sse("FINAL") + sse("", "stop") + "data: [DONE]\n\n", { status: 200, headers: { "content-type": "text/event-stream" } });
  };
  await proxy.listModels({ force: true }).catch(() => {});
  const text = await compact.compactChunked(history(300 * 1024), { deadline: Date.now() + 60000 });
  check("a piece that has begun is not cut at the hang limit", asked === 1, `${asked} piece request(s)`);
  check("its whole answer is used", text === "FINAL", JSON.stringify(text.slice(0, 40)));
}

// Headers and a few keep-alive lines are not an answer. A service that sends
// those and then falls silent has not begun, so the piece is given up at the
// hang limit and asked again — it is not held for the rest of its budget on
// the strength of bytes that carried nothing.
{
  const { compact, proxy } = await loadGraph("run8");
  const { readFileSync, writeFileSync: put } = await import("node:fs");
  const store = JSON.parse(readFileSync(storePath, "utf8"));
  store.accounts.push({ id: "a2", label: "test2", uid: "test-uid-2", access: "test-access-2", refresh: "", expires: 0, savedAt: Date.now() });
  put(storePath, JSON.stringify(store));
  const pool = await import(join(storeDir, "graph-run8", "pool.js"));
  pool.reloadStore();
  let asked = 0;
  let healthy = 0;
  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url);
    if (u.endsWith("/v3/config")) return new Response(JSON.stringify({ code: 0, data: { models: [{ id: "m", name: "m", maxInputTokens: 1000000, maxOutputTokens: 393216 }], agents: [{ name: "cli", models: ["m"] }] } }), { status: 200, headers: { "content-type": "application/json" } });
    const body = JSON.parse(opts.body);
    const who = new Headers(opts.headers).get("x-user-id");
    const sse = (t, f) => "data: " + JSON.stringify({ id: "x", model: "m", choices: [{ index: 0, delta: t ? { content: t } : {}, finish_reason: f ?? null }] }) + "\n\n";
    if (body.messages.at(-1).content.includes("ONE PART") && who === "test-uid") {
      asked += 1;
      const enc = new TextEncoder();
      // two keep-alive lines at once, then nothing more
      return new Response(new ReadableStream({
        start(c) {
          c.enqueue(enc.encode(": keep-alive\n\n: keep-alive\n\n"));
        },
      }), { status: 200, headers: { "content-type": "text/event-stream" } });
    }
    if (body.messages.at(-1).content.includes("ONE PART")) healthy += 1;
    return new Response(sse("the summary") + sse("", "stop") + "data: [DONE]\n\n", { status: 200, headers: { "content-type": "text/event-stream" } });
  };
  await proxy.listModels({ force: true }).catch(() => {});
  const startedAt = Date.now();
  const text = await compact.compactChunked(history(300 * 1024), { deadline: Date.now() + 60000 });
  const took = Date.now() - startedAt;
  // one piece: asked on the first account, given up after the 300 ms hang
  // limit, asked again on the second and answered there
  check("keep-alive lines do not count as the answer having begun", asked === 1 && healthy === 1, `${asked} request(s) on the silent account, ${healthy} on the healthy one`);
  check("it was given up at the hang limit, not held for its whole budget", took < 5000, `${took} ms`);
  check("the compaction ends with the merged answer", text === "the summary", JSON.stringify(text.slice(0, 40)));
  store.accounts.pop();
  put(storePath, JSON.stringify(store));
  pool.reloadStore();
}

// A wave of pieces is spread over the accounts: with two accounts and a limit
// of two per account, four pieces at once land two on each. The first account
// is still preferred — it takes its two before the second is used — but no
// piece waits in a full account's queue while another account sits idle.
{
  const { compact, proxy } = await loadGraph("run9");
  const { readFileSync, writeFileSync: put } = await import("node:fs");
  const store = JSON.parse(readFileSync(storePath, "utf8"));
  store.accounts.push({ id: "a2", label: "test2", uid: "test-uid-2", access: "test-access-2", refresh: "", expires: 0, savedAt: Date.now() });
  put(storePath, JSON.stringify(store));
  const pool = await import(join(storeDir, "graph-run9", "pool.js"));
  pool.reloadStore();
  // per account: how many piece requests were in flight at once, at the most
  const live = { "test-uid": 0, "test-uid-2": 0 };
  const peak = { "test-uid": 0, "test-uid-2": 0 };
  const perAccount = { "test-uid": 0, "test-uid-2": 0 };
  let release;
  const gate = new Promise((r) => { release = r; });
  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url);
    if (u.endsWith("/v3/config")) return new Response(JSON.stringify({ code: 0, data: { models: [{ id: "m", name: "m", maxInputTokens: 1000000, maxOutputTokens: 393216 }], agents: [{ name: "cli", models: ["m"] }] } }), { status: 200, headers: { "content-type": "application/json" } });
    const body = JSON.parse(opts.body);
    const who = new Headers(opts.headers).get("x-user-id");
    const sse = (t, f) => "data: " + JSON.stringify({ id: "x", model: "m", choices: [{ index: 0, delta: t ? { content: t } : {}, finish_reason: f ?? null }] }) + "\n\n";
    if (body.messages.at(-1).content.includes("ONE PART")) {
      perAccount[who] += 1;
      live[who] += 1;
      peak[who] = Math.max(peak[who], live[who]);
      // the first four pieces are held until all of them have started, so the
      // whole first wave is in flight at once and where each landed can be
      // counted; the gate opens for everyone after that
      await gate;
      live[who] -= 1;
    }
    return new Response(sse("summary") + sse("", "stop") + "data: [DONE]\n\n", { status: 200, headers: { "content-type": "text/event-stream" } });
  };
  await proxy.listModels({ force: true }).catch(() => {});
  const asked = history(1500 * 1024);
  const plan = compact.runsOf(asked).runs.length;
  const running = compact.compactChunked(asked, { deadline: Date.now() + 60000 });
  // the first wave is four pieces wide (two accounts, two each)
  const until = Date.now() + 5000;
  while (perAccount["test-uid"] + perAccount["test-uid-2"] < 4 && Date.now() < until) await new Promise((r) => setTimeout(r, 20));
  const wave = { ...perAccount };
  release();
  const text = await running;
  check("a wave of pieces is spread over the accounts, two on each", wave["test-uid"] === 2 && wave["test-uid-2"] === 2, `${wave["test-uid"]} on the first, ${wave["test-uid-2"]} on the second`);
  check("no account is asked more than two pieces at once", peak["test-uid"] <= 2 && peak["test-uid-2"] <= 2, `most at once: ${peak["test-uid"]} and ${peak["test-uid-2"]}`);
  check("every piece was asked, and the compaction ends with the merged answer", perAccount["test-uid"] + perAccount["test-uid-2"] === plan && text === "summary", `${perAccount["test-uid"] + perAccount["test-uid-2"]} pieces for ${plan}`);
  store.accounts.pop();
  put(storePath, JSON.stringify(store));
  pool.reloadStore();
}

// A piece that hangs on EVERY account is cut after it has been tried on each:
// asked on the first, asked again on the second, and only then cut in two. It
// is never asked a third time whole, and never left without an answer.
{
  const { compact, proxy } = await loadGraph("run7");
  const { readFileSync, writeFileSync: put } = await import("node:fs");
  const store = JSON.parse(readFileSync(storePath, "utf8"));
  store.accounts.push({ id: "a2", label: "test2", uid: "test-uid-2", access: "test-access-2", refresh: "", expires: 0, savedAt: Date.now() });
  put(storePath, JSON.stringify(store));
  const pool = await import(join(storeDir, "graph-run7", "pool.js"));
  pool.reloadStore();
  const plan = compact.runsOf(history(600 * 1024)).runs;
  const fullSize = Math.max(...plan.map((r) => r.length));
  const whole = [];
  const halves = [];
  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url);
    if (u.endsWith("/v3/config")) return new Response(JSON.stringify({ code: 0, data: { models: [{ id: "m", name: "m", maxInputTokens: 1000000, maxOutputTokens: 393216 }], agents: [{ name: "cli", models: ["m"] }] } }), { status: 200, headers: { "content-type": "application/json" } });
    const body = JSON.parse(opts.body);
    const who = new Headers(opts.headers).get("x-user-id");
    const sse = (t, f) => "data: " + JSON.stringify({ id: "x", model: "m", choices: [{ index: 0, delta: t ? { content: t } : {}, finish_reason: f ?? null }] }) + "\n\n";
    if (body.messages.at(-1).content.includes("ONE PART")) {
      // a whole piece hangs on both accounts; a half answers at once. A whole
      // piece carries the system prompt and the instruction around its run,
      // so its message count is the planned run plus two.
      const runLength = body.messages.length - 2;
      if (runLength > fullSize / 2) {
        whole.push(who);
        return new Response(new ReadableStream({ start() {} }), { status: 200, headers: { "content-type": "text/event-stream" } });
      }
      halves.push(who);
      return new Response(sse("half of a summary") + sse("", "stop") + "data: [DONE]\n\n", { status: 200, headers: { "content-type": "text/event-stream" } });
    }
    return new Response(sse("FINAL") + sse("", "stop") + "data: [DONE]\n\n", { status: 200, headers: { "content-type": "text/event-stream" } });
  };
  await proxy.listModels({ force: true }).catch(() => {});
  const text = await compact.compactChunked(history(600 * 1024), { deadline: Date.now() + 60000 });
  const perAccount = { a1: whole.filter((w) => w === "test-uid").length, a2: whole.filter((w) => w === "test-uid-2").length };
  check("the piece that hangs everywhere is asked on each account once", perAccount.a1 === plan.length && perAccount.a2 === plan.length, `whole pieces asked: ${perAccount.a1} on the first account, ${perAccount.a2} on the second, for ${plan.length} pieces`);
  check("then it is cut in two and every half answers", halves.length === 2 * plan.length, `${halves.length} halves asked`);
  check("the compaction still ends with the merged answer", text === "FINAL", JSON.stringify(text.slice(0, 40)));
  store.accounts.pop();
  put(storePath, JSON.stringify(store));
  pool.reloadStore();
}

// A read that completes no frame must not stop the reading. The stream the
// piece is read through only asks for the next chunk once it has handed one
// on: a pull that enqueues nothing is not repeated. So when the last chunk to
// arrive completed nothing — half a frame, a keep-alive line, a frame without a
// delta — the reading stopped right there. Nothing was waiting for the next
// chunk, so no silence deadline was ever armed, and the piece sat until its
// whole budget was gone. On live runs this is what held one piece of every
// compaction for 90–150 s.
{
  const { compact, proxy } = await loadGraph("run10");
  let silent = 0;
  const sse = (t, f) => "data: " + JSON.stringify({ id: "x", model: "m", choices: [{ index: 0, delta: t ? { content: t } : {}, finish_reason: f ?? null }] }) + "\n\n";
  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url);
    if (u.endsWith("/v3/config")) return new Response(JSON.stringify({ code: 0, data: { models: [{ id: "m", name: "m", maxInputTokens: 1000000, maxOutputTokens: 393216 }], agents: [{ name: "cli", models: ["m"] }] } }), { status: 200, headers: { "content-type": "application/json" } });
    const body = JSON.parse(opts.body);
    const enc = new TextEncoder();
    if (body.messages.at(-1).content.includes("ONE PART")) {
      silent += 1;
      // the first piece request: one whole frame, then the first half of the
      // next one, and then nothing with the stream left open
      if (silent === 1) {
        const frame = sse("second ");
        return new Response(new ReadableStream({
          start(c) {
            c.enqueue(enc.encode(sse("first ")));
            // later than the converter's flush interval, so the whole frame has
            // been handed on well before the half arrives
            setTimeout(() => c.enqueue(enc.encode(frame.slice(0, 30))), 150);
          },
        }), { status: 200, headers: { "content-type": "text/event-stream" } });
      }
    }
    return new Response(sse("the summary") + sse("", "stop") + "data: [DONE]\n\n", { status: 200, headers: { "content-type": "text/event-stream" } });
  };
  await proxy.listModels({ force: true }).catch(() => {});
  // the silence deadline's timer does not keep the process alive; keep this
  // test process up for it (the service has its listening socket for that)
  const alive = setInterval(() => {}, 1000);
  const startedAt = Date.now();
  let text = null;
  let error = null;
  try {
    text = await compact.compactChunked(history(300 * 1024), { deadline: Date.now() + 60000 });
  } catch (e) {
    error = e;
  } finally {
    clearInterval(alive);
  }
  const took = Date.now() - startedAt;
  // the piece idle limit is read when the module loads; this suite runs with
  // WB_COMPACT_PIECE_IDLE_MS set short by its parent
  check("a read that completes no frame does not stop the piece from being read", took < 12000, `${took} ms (the idle limit is ${Number(process.env.WB_COMPACT_PIECE_IDLE_MS ?? 60000)} ms)`);
  check("the silent attempt was given up on and the piece asked again", silent === 2, `${silent} piece request(s)`);
  check("the compaction ends with the merged answer", text === "the summary", error ? error.message.slice(0, 80) : JSON.stringify(text.slice(0, 40)));
}

if (failures) {
  console.log(`${failures} check(s) failed`);
  process.exit(1);
}
console.log("the piece timeout contract holds");
