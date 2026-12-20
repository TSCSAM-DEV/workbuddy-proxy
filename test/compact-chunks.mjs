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

// 1. planning: the cuts
{
  const { compact } = await loadGraph("plan1");
  check("a large compaction is served in pieces", compact.needsChunking(big) === true);
  check("a small one is sent as it is", compact.needsChunking(history(40 * 1024)) === false);
  const { system, runs } = compact.runsOf(big);
  check("the leading system prompt is kept apart and goes with every piece", system.length === 1 && runs.every((r) => r[0].role !== "system"));
  // a harness plants system messages in the middle of a conversation; those
  // stay in the history where they are instead of being repeated per piece
  const planted = { ...big, messages: [big.messages[0], big.messages[1], { role: "system", content: "P" + "l".repeat(50000) }, ...big.messages.slice(2)] };
  const plantedRuns = compact.runsOf(planted);
  check("a system message inside the conversation stays in the history once", plantedRuns.system.length === 1 && plantedRuns.runs.flat().filter((m) => m.role === "system").length === 1);
  const sizes = runs.map((r) => r.reduce((a, m) => a + Buffer.byteLength(m.content) + 64, 0));
  check("no piece is over the chunk size", sizes.every((s) => s <= 393216), `largest ${Math.max(...sizes)} B over ${runs.length} pieces`);
  check("every message is in exactly one piece", runs.flat().length === big.messages.length - 1, `${runs.flat().length} messages`);
  const first = runs[0][0];
  const lastOf = runs.flat().at(-1);
  // the last message reaches the pieces without the harness instruction, which
  // is asked for on its own: a piece that read it as conversation summarised it
  const lastText = big.messages.at(-1).content;
  check("the order of the conversation is kept", first === big.messages[1] && lastOf.role === "user" && lastText.startsWith(lastOf.content) && lastOf.content.endsWith("ttttt"), `${lastOf.content.length} of ${lastText.length} chars`);
  check("the harness instruction is not part of any piece", runs.flat().every((m) => !String(m.content).includes("Your task is to create a detailed summary")));
  // the shape ZCode really sends: a tool result, an interruption note, then the
  // instruction, which opens with a "CRITICAL" line some lines above "Your task"
  const zcodeLast = "[tool_result 186:    let finished = false]\n[Request interrupted by user]\n\nCRITICAL: Respond with TEXT ONLY. Do NOT call any tools.\n\n- Tool calls will be REJECTED.\n\nYour task is to create a detailed summary of the conversation so far.\nMake it thorough.";
  const cut = compact.withoutInstruction([{ role: "user", content: zcodeLast }]);
  check("the instruction is cut where it opens, keeping what the conversation ended with", cut.length === 1 && cut[0].content === "[tool_result 186:    let finished = false]\n[Request interrupted by user]", JSON.stringify(cut[0]?.content));
  const onlyInstruction = compact.withoutInstruction([{ role: "assistant", content: "done" }, { role: "user", content: "CRITICAL: Respond with TEXT ONLY.\n\nYour task is to create a detailed summary." }]);
  check("a message that is nothing but the instruction is left out", onlyInstruction.length === 1 && onlyInstruction[0].role === "assistant", onlyInstruction.map((m) => m.role).join(","));
  const plain = compact.withoutInstruction([{ role: "user", content: "please continue with the tests" }]);
  check("a last message without the instruction is left as it is", plain.length === 1 && plain[0].content === "please continue with the tests");
  // one test account, so four slots: a long history is done in waves of four
  check("the width grows with the piece count and stays within the accounts' slots", compact.widthFor(1, 300000, 4) === 1 && compact.widthFor(4, 300000, 4) === 4 && compact.widthFor(13, 300000, 4) === 4 && compact.widthFor(400, 300000, 4) === 4, [1, 4, 13, 400].map((n) => compact.widthFor(n, 300000, 4)).join(","));
  // every slot is used, so the pieces finish in the fewest waves and the merge
  // keeps the rest of the window; never wider than the slots, never more than
  // there are pieces
  check("as many pieces run at once as the accounts take", compact.widthFor(13, 300000, 16) === 13 && compact.widthFor(13, 300000, 8) === 8 && compact.widthFor(13, 300000, 2) === 2 && compact.widthFor(3, 300000, 8) === 3 && compact.widthFor(1, 300000, 8) === 1, [13, 13, 13, 3, 1].map((n, i) => compact.widthFor(n, 300000, [16, 8, 2, 8, 8][i])).join(","));
  // the slots are passed explicitly here: four slots, so four pieces fit in
  // one wave of 150 s; eight need two waves but never more than the pieces'
  // share of the window
  check("a piece's budget covers a wave of waiting behind others", compact.pieceBudget(4, 300000, 4) === 150000 && compact.pieceBudget(8, 300000, 4) === 225000 && compact.pieceBudget(16, 300000, 4) === 225000, [compact.pieceBudget(4, 300000, 4), compact.pieceBudget(8, 300000, 4), compact.pieceBudget(16, 300000, 4)].join(","));
  check("a piece never gets more than the pieces' share of what is left", compact.pieceBudget(8, 200000, 4) === 150000 && compact.pieceBudget(8, 120000, 4) === 90000 && compact.pieceBudget(8, 60000, 4) === 45000, [compact.pieceBudget(8, 200000, 4), compact.pieceBudget(8, 120000, 4), compact.pieceBudget(8, 60000, 4)].join(","));
  // two per live account, never counting a disabled or cooling one
  check("the slots come from the live accounts, two each", compact.accountSlots() === 2, String(compact.accountSlots()));
  // how long one attempt of the final merge may take, by what is left of the
  // window: at least 110 s, at most 150 s, and only while a retry of 70 s
  // still fits after it; with too little left for a retry, it takes all there is
  const attempt = (room) => compact.mergeAttemptMs(room);
  check("a merge attempt gets at least its own time when the window has room", attempt(290000) === 150000 && attempt(250000) === 150000 && attempt(200000) === 130000, [290, 250, 200].map((s) => attempt(s * 1000) / 1000).join(",") + " s of 290, 250, 200 s left");
  check("with too little window for a retry the first merge attempt keeps what is left", attempt(170000) === 170000 && attempt(120000) === 120000 && attempt(110000) === 110000, [170, 120, 110].map((s) => attempt(s * 1000) / 1000).join(",") + " s of 170, 120, 110 s left");
  check("no window, no attempt", attempt(0) === 0 && attempt(-5000) === 0);
  // what the harness finally receives is the summary text, in the form it reads
  check("an analysis block is dropped and the summary block is read", compact.asSummary("<analysis>thinking</analysis>\n<summary>\nthe summary\n</summary>") === "the summary");
  check("an answer without tags is the summary itself", compact.asSummary("just the summary") === "just the summary");
  const instr = compact.instructionOf(big);
  check("the harness instruction is read from the last message", instr.startsWith("Your task is to create a detailed summary") && instr.endsWith("Make it thorough."), `${instr.length} chars`);
  check("a message larger than a chunk is cut by characters", compact.splitMessages([{ role: "user", content: "z".repeat(700000) }], 262144).every((r) => r[0].content.length <= 262144) && compact.splitMessages([{ role: "user", content: "z".repeat(700000) }], 262144).map((r) => r[0].content).join("") === "z".repeat(700000));
}

// 2. the whole path through the real chatCompletion against a stub upstream
{
  const { compact, proxy } = await loadGraph("run1");
  const seen = stubUpstream();
  await proxy.listModels({ force: true }).catch(() => {});
  const text = await compact.compactChunked(big, { deadline: Date.now() + 60000 });
  const { runs } = compact.runsOf(big);
  const pieces = seen.filter((b) => b.messages.at(-1)?.content?.includes("ONE PART"));
  // halving merges only appear when the summaries are too many to read at once
  const merges = seen.filter((b) => b.messages.at(-1)?.content?.includes("Merge them into ONE"));
  const finals = seen.filter((b) => b.messages.at(-1)?.content?.includes("partial summaries are below"));
  check("every piece was asked on its own", pieces.length >= 3, `${pieces.length} pieces`);
  check("each piece carries no tools", seen.every((b) => b.tools === undefined));
  check("each piece carries the system prompt and the history run", pieces.every((b) => b.messages[0]?.role === "system" && b.messages.length >= 2));
  const pieceBytes = pieces.map((b) => Buffer.byteLength(JSON.stringify(b.messages)));
  check("each piece request stays under the direct threshold", pieceBytes.every((s) => s <= 393216), `largest ${Math.max(...pieceBytes)} B`);
  check("the pieces are asked with the harness instruction", pieces.every((b) => b.messages.at(-1).content.includes("Your task is to create a detailed summary")));
  // messages are rebuilt on the way through normalizeBody, so the pieces are
  // matched by content. Pieces are asked a few at a time, so the order they
  // reach the upstream in is not the conversation order; what must hold is that
  // every run is asked exactly once.
  const firstText = (b) => b.messages.find((m) => m.role !== "system")?.content ?? "";
  const asked = pieces.map((b) => runs.findIndex((r) => firstText(b).startsWith(r[0].content.slice(0, 60))));
  check("every piece is asked exactly once", pieces.length === runs.length && new Set(asked).size === runs.length && asked.every((i) => i !== -1), `upstream order ${asked.map((i) => i + 1).join(",")}`);
  // short summaries are merged in one request, and it is the harness's own
  // summary: every part in it, in conversation order
  const finalAsk = finals[0]?.messages.at(-1)?.content ?? "";
  const orderOf = (t) => [...t.matchAll(/### Part (\d+) of/g)].map((m) => Number(m[1]));
  check("short summaries are merged in one request", merges.length === 0 && finals.length === 1, `${merges.length} halving merges, ${finals.length} final`);
  check("every partial summary reaches the merge in conversation order", orderOf(finalAsk).join("+") === runs.map((_, i) => i + 1).join("+"), orderOf(finalAsk).join("+"));
  // the merge is the harness's own summary and has to cover the model's
  // reasoning as well as the document, so it gets the harness's own budget
  check("the final merge gets the harness's own output budget", finals[0]?.max_tokens === 32000, String(finals[0]?.max_tokens));
  check("the final merge follows the harness's instruction", finalAsk.includes("Your task is to create a detailed summary") && finalAsk.includes("<summary>"));
  check("what the harness receives is the final merged answer", text.startsWith("S[") && text.includes("<"), JSON.stringify(text.slice(0, 60)));
}

// 2b. every piece and the merge are asked in "free": the proxy's own requests
//     never spend the account's credits, even when the dashboard says "credit"
{
  const { compact, proxy } = await loadGraph("free1");
  const seen = [];
  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url);
    if (u.endsWith("/v3/config")) {
      // a twin pair: the paid half costs credits, the free half costs none
      return new Response(JSON.stringify({ code: 0, data: {
        models: [{ id: "paid", name: "paid", maxInputTokens: 1000000, maxOutputTokens: 393216 }, { id: "free", name: "free", maxInputTokens: 1000000, maxOutputTokens: 393216 }],
        agents: [{ name: "cli", models: ["paid", "free"] }],
        productFeaturesConfig: { ModelRateLimitCap: { lines: [{ freeId: "free", paidId: "paid" }] } },
        // "free" is on a zero-credit promotion right now, which is what makes
        // it the zero-credit half of the pair
        modelPromotions: [{ enabled: true, discount: { factor: 0 }, modelIds: ["free"], schedule: { validFrom: "2026-01-01T00:00:00+08:00", validUntil: "2099-01-01T00:00:00+08:00" } }],
      } }), { status: 200, headers: { "content-type": "application/json" } });
    }
    const body = JSON.parse(opts.body);
    seen.push(body.model);
    const sse = (t, f) => "data: " + JSON.stringify({ id: "x", model: body.model, choices: [{ index: 0, delta: t ? { content: t } : {}, finish_reason: f ?? null }] }) + "\n\n";
    return new Response(sse("summary text") + sse("", "stop") + "data: [DONE]\n\n", { status: 200, headers: { "content-type": "text/event-stream" } });
  };
  await proxy.listModels({ force: true }).catch(() => {});
  const asked = { ...history(600 * 1024), model: "paid" };
  const text = await compact.compactChunked(asked, { deadline: Date.now() + 60000 });
  check("in credit mode the pieces still go to the zero-credit twin", seen.length >= 3 && seen.every((m) => m === "free"), [...new Set(seen)].join(","));
  check("the compaction is answered", text.length > 0);
  // a paid model with no twin falls back to the dashboard policy instead of failing
  seen.length = 0;
  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url);
    if (u.endsWith("/v3/config")) return new Response(JSON.stringify({ code: 0, data: { models: [{ id: "lonely", name: "lonely", maxInputTokens: 1000000, maxOutputTokens: 393216 }], agents: [{ name: "cli", models: ["lonely"] }] } }), { status: 200, headers: { "content-type": "application/json" } });
    const body = JSON.parse(opts.body);
    seen.push(body.model);
    const sse = (t, f) => "data: " + JSON.stringify({ id: "x", model: body.model, choices: [{ index: 0, delta: t ? { content: t } : {}, finish_reason: f ?? null }] }) + "\n\n";
    return new Response(sse("summary text") + sse("", "stop") + "data: [DONE]\n\n", { status: 200, headers: { "content-type": "text/event-stream" } });
  };
  await proxy.listModels({ force: true }).catch(() => {});
  let error = null;
  try {
    await compact.compactChunked({ ...history(600 * 1024), model: "lonely" }, { deadline: Date.now() + 60000 });
  } catch (e) {
    error = e;
  }
  check("a paid model with no free twin is still served, not refused", error === null && seen.length >= 3 && seen.every((m) => m === "lonely"), error ? error.message.slice(0, 80) : [...new Set(seen)].join(","));
}

// 2c. a piece that hangs on one account is asked again on ANOTHER account,
//     not on the same one. The stub answers account a1 with headers and then
//     silence, and a2 at once. With one healthy account left, every piece must
//     be asked at most once on a1 and the compaction must still succeed.
{
  const { compact, proxy } = await loadGraph("move1", { WB_COMPACT_PIECE_HANG_MS: "300" });
  const { readFileSync, writeFileSync: put } = await import("node:fs");
  const store = JSON.parse(readFileSync(storePath, "utf8"));
  store.accounts.push({ id: "a2", label: "test2", uid: "test-uid-2", access: "test-access-2", refresh: "", expires: 0, savedAt: Date.now() });
  put(storePath, JSON.stringify(store));
  // the graph keeps its own copy of the pool: it has to read the second
  // account in. pool.js is the module that owns the store, so it is loaded
  // from the same graph tag as compact.js and proxy.js
  const pool = await import(join(storeDir, "graph-move1", "pool.js"));
  pool.reloadStore();
  const seen = [];
  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url);
    if (u.endsWith("/v3/config")) return new Response(JSON.stringify({ code: 0, data: { models: [{ id: "m", name: "m", maxInputTokens: 1000000, maxOutputTokens: 393216 }], agents: [{ name: "cli", models: ["m"] }] } }), { status: 200, headers: { "content-type": "application/json" } });
    const body = JSON.parse(opts.body);
    const who = new Headers(opts.headers).get("x-user-id");
    seen.push({ who, piece: body.messages.at(-1).content.includes("ONE PART") });
    const sse = (t, f) => "data: " + JSON.stringify({ id: "x", model: "m", choices: [{ index: 0, delta: t ? { content: t } : {}, finish_reason: f ?? null }] }) + "\n\n";
    if (who === "test-uid") {
      // headers at once, then nothing: a request that has begun and hangs
      return new Response(new ReadableStream({ start() {} }), { status: 200, headers: { "content-type": "text/event-stream" } });
    }
    return new Response(sse("summary") + sse("", "stop") + "data: [DONE]\n\n", { status: 200, headers: { "content-type": "text/event-stream" } });
  };
  await proxy.listModels({ force: true }).catch(() => {});
  const asked = history(600 * 1024);
  let text = null;
  let error = null;
  try {
    text = await compact.compactChunked(asked, { deadline: Date.now() + 60000 });
  } catch (e) {
    error = e;
  }
  const pieces = compact.runsOf(asked).runs.length;
  const onA1 = seen.filter((s) => s.who === "test-uid" && s.piece);
  check("a piece that hangs is asked again and the compaction succeeds", error === null && text === "summary", error ? error.message.slice(0, 90) : JSON.stringify(text));
  // every piece lands on a1 first (it is the primary), hangs, and is asked
  // again on a2: so a1 sees each piece exactly once and never twice
  check("the hung account is never asked the same piece twice", onA1.length === pieces, `${onA1.length} piece requests on the hung account for ${pieces} pieces`);
  check("every retry landed on the other account", seen.filter((s) => s.who === "test-uid-2" && s.piece).length === pieces, `${seen.filter((s) => s.who === "test-uid-2" && s.piece).length} piece requests on the healthy account`);
  // the merge, asked after the pieces, is served by a1 first and hangs there
  // too; it must move to a2 as well instead of spending the window
  check("the merge that hangs is asked again on the other account", seen.filter((s) => !s.piece).length === 2, `${seen.filter((s) => !s.piece).length} merge requests`);
  // the second account is removed again so the later scenarios keep their
  // single-account plan
  store.accounts.pop();
  put(storePath, JSON.stringify(store));
  pool.reloadStore();
}

// 3. a long piece answer is trimmed to what the merge needs, and summaries
//    too many to read at once are halved before the one merge
{
  const { compact, proxy } = await loadGraph("run2");
  const seen = [];
  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url);
    if (u.endsWith("/v3/config")) return new Response(JSON.stringify({ code: 0, data: { models: [{ id: "m", name: "m", maxInputTokens: 1000000, maxOutputTokens: 393216 }], agents: [{ name: "cli", models: ["m"] }] } }), { status: 200, headers: { "content-type": "application/json" } });
    const body = JSON.parse(opts.body);
    seen.push(body);
    const ask = body.messages.at(-1).content;
    const text = ask.includes("ONE PART") ? "p".repeat(30000) : ask.includes("Merge them into ONE") ? "short".repeat(200) : "FINAL";
    const sse = (t, f) => "data: " + JSON.stringify({ id: "x", model: "m", choices: [{ index: 0, delta: t ? { content: t } : {}, finish_reason: f ?? null }] }) + "\n\n";
    return new Response(sse(text) + sse("", "stop") + "data: [DONE]\n\n", { status: 200, headers: { "content-type": "text/event-stream" } });
  };
  await proxy.listModels({ force: true }).catch(() => {});
  // enough history for about 24 pieces: 24 clipped summaries are about 100 KB,
  // well over the 64 KB a single merge is asked to read
  const text = await compact.compactChunked(history(24 * 393 * 1024), { deadline: Date.now() + 120000 });
  const pairs = seen.filter((b) => b.messages.at(-1).content.includes("Merge them into ONE"));
  const finals = seen.filter((b) => b.messages.at(-1).content.includes("partial summaries are below"));
  // a piece wrote 30 000 chars; no request ever carries more than 4 000 of it
  check("a piece's long answer is trimmed before it reaches any merge", seen.filter((b) => b.messages.at(-1).content.includes("Merge them into ONE") || b.messages.at(-1).content.includes("partial summaries are below")).every((b) => !b.messages.at(-1).content.includes("p".repeat(4100))), `${Math.max(...seen.filter((b) => !b.messages.at(-1).content.includes("ONE PART")).map((b) => Buffer.byteLength(b.messages.at(-1).content)))} B largest merge ask`);
  check("too many summaries are halved before the one final merge", pairs.length >= 2 && finals.length === 1, `${pairs.length} halving merges, ${finals.length} final`);
  // every halving merge joins exactly two neighbours and asks for a short
  // result; a summary without a neighbour is carried over, not asked
  check("every halving merge joins exactly two summaries and asks for a short one", pairs.every((b) => { const n = (b.messages.at(-1).content.match(/--- summary \d+ ---/g) || []).length; return n === 2 && /at most about 600 words/.test(b.messages.at(-1).content); }));
  check("the final merge stays under the merge limit", Buffer.byteLength(finals[0].messages.at(-1).content) <= 65536, `${Buffer.byteLength(finals[0]?.messages.at(-1).content ?? "")} B`);
  check("the harness receives the final merged answer", text === "FINAL");
  check("clip keeps the head and marks the cut", compact.clip("x".repeat(5000)).length < 4100 && compact.clip("x".repeat(5000)).endsWith("cut here]") && compact.clip("whole") === "whole");
}

// 4. an answer with no text is not mistaken for a piece that was too big
{
  const { compact, proxy } = await loadGraph("run3");
  let pieceCalls = 0;
  const sse = (t, f) => "data: " + JSON.stringify({ id: "x", model: "m", choices: [{ index: 0, delta: t ? { content: t } : { reasoning_content: "thinking" }, finish_reason: f ?? null }] }) + "\n\n";
  // every piece answers with reasoning only and runs out of budget: the
  // model spent its whole output on thinking, which is what a real piece did
  // with 4096 tokens as the cap
  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url);
    if (u.endsWith("/v3/config")) return new Response(JSON.stringify({ code: 0, data: { models: [{ id: "m", name: "m", maxInputTokens: 1000000, maxOutputTokens: 393216 }], agents: [{ name: "cli", models: ["m"] }] } }), { status: 200, headers: { "content-type": "application/json" } });
    const body = JSON.parse(opts.body);
    if (body.messages.at(-1).content.includes("ONE PART")) {
      pieceCalls += 1;
      return new Response(sse("") + sse("", "length") + "data: [DONE]\n\n", { status: 200, headers: { "content-type": "text/event-stream" } });
    }
    return new Response(sse("ok") + sse("", "stop") + "data: [DONE]\n\n", { status: 200, headers: { "content-type": "text/event-stream" } });
  };
  await proxy.listModels({ force: true }).catch(() => {});
  let error = null;
  try {
    await compact.compactChunked(history(600 * 1024), { deadline: Date.now() + 60000 });
  } catch (e) {
    error = e;
  }
  check("a piece that only reasoned ends the compaction with an error", error !== null, error ? error.message.slice(0, 90) : "no throw");
  check("the error says the output budget was spent on reasoning", /output budget/.test(error?.message ?? ""), error?.message ?? "");
  // 2 pieces, each asked once more after the first empty answer, and never cut
  check("such a piece is reopened once and never cut smaller", pieceCalls === 4, `${pieceCalls} piece requests for 2 pieces`);
}

// 5. an upstream error on a piece ends the compaction; it is not cut smaller
//    and no half summary is handed on
{
  const { compact, proxy } = await loadGraph("run4");
  let pieceCalls = 0;
  const seen = [];
  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url);
    if (u.endsWith("/v3/config")) return new Response(JSON.stringify({ code: 0, data: { models: [{ id: "m", name: "m", maxInputTokens: 1000000, maxOutputTokens: 393216 }], agents: [{ name: "cli", models: ["m"] }] } }), { status: 200, headers: { "content-type": "application/json" } });
    const body = JSON.parse(opts.body);
    if (body.messages.at(-1).content.includes("ONE PART")) {
      pieceCalls += 1;
      seen.push(body.messages.length);
      return new Response("data: " + JSON.stringify({ error: { message: "boom", status: 502 } }) + "\n\n", { status: 200, headers: { "content-type": "text/event-stream" } });
    }
    const sse = (t, f) => "data: " + JSON.stringify({ id: "x", model: "m", choices: [{ index: 0, delta: t ? { content: t } : {}, finish_reason: f ?? null }] }) + "\n\n";
    return new Response(sse("ok") + sse("", "stop") + "data: [DONE]\n\n", { status: 200, headers: { "content-type": "text/event-stream" } });
  };
  await proxy.listModels({ force: true }).catch(() => {});
  const asked = history(600 * 1024);
  const { system: sys, runs: planned } = compact.runsOf(asked);
  let error = null;
  try {
    await compact.compactChunked(asked, { deadline: Date.now() + 60000 });
  } catch (e) {
    error = e;
  }
  check("an upstream error on a piece ends the compaction with that error", error !== null && /boom/.test(error.message), error ? error.message.slice(0, 80) : "no throw");
  // every piece is asked once per usable account and then given up; none of
  // them is answered by cutting it in two. Message counts upstream can run one
  // or two below the plan (consecutive same-role messages are merged on the
  // way through), so the check is that every asked size is at least as large
  // as the smallest planned piece and no larger than the largest.
  const plannedSizes = planned.map((r) => r.length + sys.length + 1);
  const lo = Math.min(...plannedSizes);
  const hi = Math.max(...plannedSizes);
  check("the failing piece is never cut smaller", seen.length > 0 && seen.every((n) => n >= lo - 2 && n <= hi), `asked ${[...new Set(seen)].sort((a, b) => a - b).join(",")} vs planned ${lo}..${hi}`);
}

// 5b. the reading itself: a chunk that completes no frame must not end it.
//
// The stream a piece is read through asks for its next chunk only once a pull
// has handed something on; a pull that enqueues nothing is not repeated. A
// pull used to read exactly one upstream chunk, so whenever the last chunk to
// arrive completed nothing — half a frame, a keep-alive line, a frame without
// a delta — the reading stopped there: nothing waited for the next chunk, the
// silence deadline was never armed, and the piece sat until its whole budget
// was gone. On live runs that held one piece of every compaction for 90–150 s.
{
  const { proxy } = await loadGraph("read1");
  const sse = (t, f) => "data: " + JSON.stringify({ id: "x", model: "m", choices: [{ index: 0, delta: t ? { content: t } : {}, finish_reason: f ?? null }] }) + "\n\n";
  // the live pattern: many frames arrive back to back, each split over two
  // writes that are already buffered, and the last chunk completes nothing
  const chunks = [];
  for (let i = 0; i < 40; i++) {
    const f = sse("word" + i + " ");
    chunks.push(f.slice(0, 60), f.slice(60));
  }
  chunks.push('data: {"id":"x","model":"m","choices":[{"index":0,"delta":{"con');
  const enc = new TextEncoder();
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.endsWith("/v3/config")) return new Response(JSON.stringify({ code: 0, data: { models: [{ id: "m", name: "m", maxInputTokens: 1000000, maxOutputTokens: 393216 }], agents: [{ name: "cli", models: ["m"] }] } }), { status: 200, headers: { "content-type": "application/json" } });
    return new Response(new ReadableStream({ start(c) { for (const ch of chunks) c.enqueue(enc.encode(ch)); } }), { status: 200, headers: { "content-type": "text/event-stream" } });
  };
  await proxy.listModels({ force: true }).catch(() => {});
  const startedAt = Date.now();
  const handle = await proxy.chatCompletion({ model: "m", stream: true, max_tokens: 200, messages: [{ role: "user", content: "hi" }] }, { deadline: Date.now() + 8000, idleMs: 700 });
  let out = null;
  // what the stream looked like while upstream was silent: sampled while the
  // answer is being waited on, because afterwards every read has ended
  let waiting = null;
  // the silence deadline's timer does not keep the process alive (the service
  // always has its listening socket to do that); this test process needs
  // something of its own or Node exits before the timer fires
  const alive = setInterval(() => {
    const s = handle.res.stats ?? {};
    waiting = { started: s.started ?? 0, ended: s.ended ?? 0, reads: s.pulls ?? 0 };
  }, 100);
  try {
    await proxy.collectStream(handle.res, { model: "m" });
    out = "resolved";
  } catch (e) {
    out = e.message;
  } finally {
    clearInterval(alive);
  }
  const took = Date.now() - startedAt;
  // with the silence deadline armed, the attempt ends about 0.7 s after the
  // last chunk; without it nothing is ever waiting and it ends only at the
  // chain's ceiling, 8 s here
  check("a chunk that completes no frame does not stop the reading", /stopped answering/.test(out ?? "") && took < 3500, `${took} ms: ${out}`);
  // the last sample: every buffered chunk read, and one read still open on upstream
  check("one read is always waiting on upstream while it is silent", waiting && waiting.started > waiting.ended && waiting.reads === 81, waiting ? `pulls ${waiting.started} started, ${waiting.ended} ended, ${waiting.reads} chunks read of 81` : "no sample");
}

// 6. a piece that runs out of time is cut in two, and both halves answer. The
//    piece timeout is read when the module loads, so this one runs in a child
//    process of its own: test/compact-piece-timeout.mjs (wired into the build).
{
  const { execFileSync } = await import("node:child_process");
  const { fileURLToPath } = await import("node:url");
  let out = "";
  try {
    out = execFileSync(process.execPath, [fileURLToPath(new URL("./compact-piece-timeout.mjs", import.meta.url))], {
      env: { ...process.env, WB_COMPACT_PIECE_HANG_MS: "300", WB_COMPACT_PIECE_IDLE_MS: "1000", WB_QUIET: "1" },
      encoding: "utf8",
      timeout: 60000,
    });
  } catch (e) {
    out = `${e.stdout ?? ""}${e.stderr ?? ""}\nchild exited with ${e.status}`;
  }
  check("a piece that runs out of time is cut in two and both halves answer", /the piece timeout contract holds/.test(out) && !/FAIL/.test(out), out.trim().split("\n").at(-1));
}

if (failures) {
  console.log(`${failures} check(s) failed`);
  process.exit(1);
}
console.log("the chunked compaction contract holds");
