#!/usr/bin/env node
// test/sse-stream.mjs — the full SSE converter contract.
//
// One sample stream carries every output kind and the awkward shapes seen from
// the upstream: reasoning, text, a tool call split into fragments, <think> tags
// split across chunks, a malformed frame, and the final finish plus usage.
// The checks pin the nine properties a client depends on:
//
//   1. block state machine: one open block per kind, same index throughout
//   2. constant id / model / tool call id over the whole response
//   3. no chunk carries both reasoning and content, no empty placeholders
//   4. tool arguments concatenate to valid JSON without loss or duplication
//   5. exactly one finish_reason, one usage, one [DONE]
//   6. an abort stops the stream and writes nothing more
//   7. an upstream failure becomes a standard error frame followed by [DONE]
//   8. consecutive deltas of one kind are merged and flushed on time
//   9. malformed frames never reach the client as broken JSON

import { createSseConverter, errorEvent } from "../src/sse.js";

let failures = 0;
function check(name, ok, detail) {
  if (ok) console.log(`ok   ${name}${detail ? "  (" + detail + ")" : ""}`);
  else {
    console.log(`FAIL ${name}${detail ? "  (" + detail + ")" : ""}`);
    failures += 1;
  }
}

// A stream reader that simulates the client parser's view of the output.
function parseOut(text) {
  const chunks = [];
  let done = 0;
  let error = null;
  let badJson = 0;
  let textBytes = 0;
  for (const line of text.split("\n")) {
    if (!line.startsWith("data:")) continue;
    const d = line.slice(5).trim();
    if (d === "[DONE]") {
      done += 1;
      continue;
    }
    let j;
    try {
      j = JSON.parse(d);
    } catch {
      badJson += 1;
      continue;
    }
    if (j.error) {
      error = j.error;
      continue;
    }
    chunks.push(j);
    textBytes += d.length;
  }
  return { chunks, done, error, badJson, textBytes };
}

function collect({ flushMs = 0, model = "deepseek-v4.1-flash", feedText, then } = {}) {
  let out = "";
  let usage = null;
  const conv = createSseConverter({
    flushMs,
    model,
    emit: (t) => {
      out += t;
    },
    onUsage: (u) => {
      usage = u;
    },
  });
  conv.feed(feedText);
  if (then) then(conv);
  else conv.end();
  return { conv, out, usage, ...parseOut(out) };
}

const ev = (obj) => `data: ${JSON.stringify(obj)}\n\n`;
const base = (delta, extra = {}) => ({
  id: "same-id",
  model: "upstream-model",
  object: "chat.completion.chunk",
  created: 1000,
  choices: [{ index: 0, delta, logprobs: null, finish_reason: "" }],
  usage: null,
  ...extra,
});

// ---------------------------------------------------------------------------
// 1. Block state machine, identity, and placeholders over a full stream
// ---------------------------------------------------------------------------
{
  const frames = [
    // upstream's noisy delta shape on every chunk
    base({ role: "assistant", content: "", reasoning_content: "", function_call: null, refusal: "", tool_calls: [], extra_fields: null }),
    base({ content: "", reasoning_content: "Let", function_call: null, refusal: "", tool_calls: [], extra_fields: null }),
    base({ content: "", reasoning_content: " me", function_call: null, refusal: "", tool_calls: [], extra_fields: null }),
    base({ content: "", reasoning_content: " think.", function_call: null, refusal: "", tool_calls: [], extra_fields: null }),
    base({ content: "The", reasoning_content: "", function_call: null, refusal: "", tool_calls: [], extra_fields: null }),
    base({ content: " answer", reasoning_content: "", function_call: null, refusal: "", tool_calls: [], extra_fields: null }),
    base({ content: " is 9.", reasoning_content: "", function_call: null, refusal: "", tool_calls: [], extra_fields: null }),
    base({ role: "assistant", content: "", reasoning_content: "", tool_calls: [] }, { usage: { prompt_tokens: 7, completion_tokens: 5, total_tokens: 12, quota: { percent: 3, reset_at: "1797415563" } }, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }),
  ];
  const { conv, out, chunks, done, badJson, usage } = collect({ feedText: frames.map(ev).join("") + "data: [DONE]\n\n" });

  // Replay the client's block parser: a block opens when the kind changes and
  // closes when another kind appears. Count how many blocks each kind makes.
  let current = null;
  const blocks = [];
  for (const j of chunks) {
    const d = j.choices[0].delta;
    let kind = null;
    if (typeof d.reasoning_content === "string" && d.reasoning_content) kind = "reasoning";
    else if (typeof d.content === "string" && d.content) kind = "text";
    else if (Array.isArray(d.tool_calls) && d.tool_calls.length) kind = "tool";
    if (!kind) continue;
    if (current !== kind) {
      blocks.push({ kind, text: "", ids: new Set(), indexes: new Set() });
      current = kind;
    }
    const b = blocks.at(-1);
    b.ids.add(j.id);
    if (kind === "reasoning") b.text += d.reasoning_content;
    if (kind === "text") b.text += d.content;
    if (kind === "tool") for (const tc of d.tool_calls) b.indexes.add(tc.index);
  }
  const kinds = blocks.map((b) => b.kind);
  check("blocks open in order reasoning, text", kinds.join(",") === "reasoning,text", kinds.join(","));
  check("one reasoning block for the whole reasoning phase", blocks.filter((b) => b.kind === "reasoning").length === 1);
  check("one text block for the whole answer", blocks.filter((b) => b.kind === "text").length === 1);
  check("reasoning text is complete", blocks[0]?.text === "Let me think.");
  check("answer text is complete", blocks[1]?.text === "The answer is 9.");
  check("one chunk id for the whole response", new Set(chunks.map((j) => j.id)).size === 1, `ids=${new Set(chunks.map((j) => j.id)).size}`);
  check("the chunk id came from upstream", chunks[0]?.id === "same-id");
  check("one model for the whole response", new Set(chunks.map((j) => j.model)).size === 1);
  check("the model follows the request, not upstream", chunks[0]?.model === "deepseek-v4.1-flash");
  check("no chunk carries both reasoning and content", chunks.every((j) => {
    const d = j.choices[0]?.delta ?? {};
    return !(d.reasoning_content && d.content);
  }));
  check("no chunk carries an empty placeholder", chunks.every((j) => {
    const d = j.choices[0]?.delta ?? {};
    return !("tool_calls" in d) && d.content !== "" && d.reasoning_content !== "" && !("refusal" in d) && !("function_call" in d);
  }));
  check("finish_reason appears exactly once", chunks.filter((j) => j.choices[0]?.finish_reason).length === 1, `finish=${chunks.filter((j) => j.choices[0]?.finish_reason).length}`);
  check("the finish reason is stop", chunks.find((j) => j.choices[0]?.finish_reason)?.choices[0].finish_reason === "stop");
  check("usage appears exactly once", chunks.filter((j) => j.usage).length === 1);
  check("usage totals are intact", usage?.total_tokens === 12 && chunks.find((j) => j.usage)?.usage.total_tokens === 12);
  check("[DONE] appears exactly once", done === 1, `done=${done}`);
  check("every output frame is valid JSON", badJson === 0, `bad=${badJson}`);
  check("the converter reports it finished", conv.finished === true);
}

// ---------------------------------------------------------------------------
// 2. Tool call arguments: split fragments, real call id, valid JSON
// ---------------------------------------------------------------------------
{
  const toolFrames = [
    base({ role: "assistant" }),
    base({ tool_calls: [{ id: "call_abc", type: "function", function: { name: "get_weather", arguments: "" }, index: 0 }] }),
    base({ tool_calls: [{ function: { name: "", arguments: "{\"" }, index: 0 }] }),
    base({ tool_calls: [{ function: { name: "", arguments: "city" }, index: 0 }] }),
    base({ tool_calls: [{ function: { name: "", arguments: "\": \"" }, index: 0 }] }),
    base({ tool_calls: [{ function: { name: "", arguments: "Teh" }, index: 0 }] }),
    base({ tool_calls: [{ function: { name: "", arguments: "ran\"}" }, index: 0 }] }),
    { ...base({}), choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }], usage: { prompt_tokens: 20, completion_tokens: 9, total_tokens: 29 } },
  ];
  const { chunks, done, badJson } = collect({ feedText: toolFrames.map(ev).join("") + "data: [DONE]\n\n" });
  let name = "";
  let args = "";
  const ids = new Set();
  const indexes = new Set();
  for (const j of chunks) {
    for (const tc of j.choices[0]?.delta?.tool_calls ?? []) {
      if (tc.id) ids.add(tc.id);
      if (typeof tc.function?.name === "string") name += tc.function.name;
      if (typeof tc.function?.arguments === "string") args += tc.function.arguments;
      indexes.add(tc.index);
    }
  }
  let parsed = null;
  try {
    parsed = JSON.parse(args);
  } catch {}
  check("tool name is assembled once", name === "get_weather", `name=${name}`);
  check("tool arguments concatenate to valid JSON", parsed !== null && parsed.city === "Tehran", `args=${args}`);
  check("tool arguments are not duplicated", args.split("Tehran").length === 2);
  check("one tool call id for the call", ids.size === 1 && ids.has("call_abc"), [...ids].join(","));
  check("one tool index for the call", indexes.size === 1 && indexes.has(0), [...indexes].join(","));
  check("finish_reason is tool_calls once", chunks.filter((j) => j.choices[0]?.finish_reason === "tool_calls").length === 1);
  check("a tool stream still ends with one [DONE]", done === 1);
  check("a tool stream has no broken JSON frames", badJson === 0);
}

// A second tool call in the same response gets its own index and id.
{
  const frames = [
    base({ tool_calls: [{ id: "call_1", type: "function", function: { name: "a", arguments: "{}" }, index: 0 }] }),
    base({ tool_calls: [{ id: "call_2", type: "function", function: { name: "b", arguments: "{}" }, index: 1 }] }),
    { ...base({}), choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
  ];
  const { chunks } = collect({ feedText: frames.map(ev).join("") + "data: [DONE]\n\n" });
  const seen = new Map();
  for (const j of chunks) {
    for (const tc of j.choices[0]?.delta?.tool_calls ?? []) {
      if (tc.id) seen.set(tc.id, tc.index);
    }
  }
  check("two calls get two stable indexes", seen.get("call_1") !== seen.get("call_2") && seen.size === 2, JSON.stringify([...seen]));
}

// ---------------------------------------------------------------------------
// 3. <think> tags split across chunk boundaries never leak into text
// ---------------------------------------------------------------------------
{
  const frames = [
    base({ content: "<thi" }),
    base({ content: "nk>internal " }),
    base({ content: "thought</thi" }),
    base({ content: "nk>Visible answer" }),
    { ...base({}), choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
  ];
  const { chunks } = collect({ feedText: frames.map(ev).join("") + "data: [DONE]\n\n" });
  let reasoning = "";
  let text = "";
  for (const j of chunks) {
    const d = j.choices[0]?.delta ?? {};
    if (d.reasoning_content) reasoning += d.reasoning_content;
    if (d.content) text += d.content;
  }
  check("a split <think> open tag becomes reasoning", reasoning === "internal thought", `reasoning=${reasoning}`);
  check("a split </think> close tag does not leak into text", text === "Visible answer", `text=${text}`);
  check("no chunk carries a half tag in content", chunks.every((j) => {
    const c = j.choices[0]?.delta?.content ?? "";
    return !c.includes("<thi") && !c.includes("</thi");
  }));
}

// A literal '<' that is not a tag still passes through unchanged.
{
  const frames = [base({ content: "a < b and 3<4" }), { ...base({}), choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }];
  const { chunks } = collect({ feedText: frames.map(ev).join("") + "data: [DONE]\n\n" });
  const text = chunks.map((j) => j.choices[0]?.delta?.content ?? "").join("");
  check("a plain less-than sign passes through", text === "a < b and 3<4", `text=${text}`);
}

// ---------------------------------------------------------------------------
// 4. Clean end: upstream closes without finish_reason or [DONE]
// ---------------------------------------------------------------------------
{
  const frames = [base({ content: "partial" })];
  const { chunks, done, badJson } = collect({ feedText: frames.map(ev).join("") });
  const finish = chunks.filter((j) => j.choices[0]?.finish_reason);
  check("a missing finish_reason is added on end", finish.length === 1 && finish[0].choices[0].finish_reason === "stop");
  check("a missing [DONE] is added on end", done === 1);
  check("a truncated stream still has valid JSON", badJson === 0);
  check("the partial text was not lost", chunks.map((j) => j.choices[0]?.delta?.content ?? "").join("") === "partial");
}

// Upstream sends finish twice; the client must see it once.
{
  const frames = [
    base({ content: "x" }),
    { ...base({}), choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
    { ...base({}), choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
  ];
  const { chunks } = collect({ feedText: frames.map(ev).join("") + "data: [DONE]\n\n" });
  check("a duplicated finish_reason is sent once", chunks.filter((j) => j.choices[0]?.finish_reason).length === 1);
}

// A usage-only trailing chunk after finish still reaches the client once.
{
  const frames = [
    base({ content: "x" }),
    { ...base({}), choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
    { id: "same-id", model: "m", choices: [], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } },
  ];
  const { chunks, usage } = collect({ feedText: frames.map(ev).join("") + "data: [DONE]\n\n" });
  check("a trailing usage chunk reaches the client", chunks.filter((j) => j.usage).length === 1 && usage?.total_tokens === 2);
}

// ---------------------------------------------------------------------------
// 5. Upstream error and malformed frames
// ---------------------------------------------------------------------------
{
  const text = [
    ev(base({ content: "before" })),
    "data: {not json\n\n",
    "data: {\"error\":{\"message\":\"upstream overloaded\",\"type\":\"server_error\",\"status\":502}}\n\n",
  ].join("");
  const { chunks, done, error, badJson, out } = collect({ feedText: text });
  check("an upstream error becomes one error frame", error?.message === "upstream overloaded" && error?.type === "server_error");
  check("an error frame is followed by one [DONE]", done === 1);
  check("the content before the error is kept", chunks.map((j) => j.choices[0]?.delta?.content ?? "").join("") === "before");
  check("no broken JSON frame is forwarded", badJson === 0);
  check("an error ends the stream", out.endsWith("data: [DONE]\n\n"));
  check("errorEvent is the standard shape", JSON.parse(errorEvent({ message: "x", status: 429, code: 6004 }).slice(6)).error.type === "rate_limit_error");
}

// A read failure after headers (converter.error) writes one error frame, not a
// raw text line.
{
  let out = "";
  const conv = createSseConverter({ flushMs: 0, emit: (t) => (out += t) });
  conv.feed(ev(base({ content: "a" })));
  const e = new Error("socket hang up");
  e.name = "Error";
  conv.error(e);
  const parsed = parseOut(out);
  check("a mid-stream failure becomes a standard error frame", parsed.error?.message === "socket hang up");
  check("a mid-stream failure ends with [DONE]", parsed.done === 1);
}

// ---------------------------------------------------------------------------
// 6. Abort writes nothing more
// ---------------------------------------------------------------------------
{
  let out = "";
  const conv = createSseConverter({ flushMs: 0, emit: (t) => (out += t) });
  conv.feed(ev(base({ content: "a" })));
  const before = out.length;
  conv.abort();
  conv.feed(ev(base({ content: "b" })));
  conv.end();
  check("an aborted converter writes nothing more", out.length === before, `before=${before} after=${out.length}`);
}

// ---------------------------------------------------------------------------
// 7. Batching: consecutive deltas of one kind are merged
// ---------------------------------------------------------------------------
{
  let out = "";
  const conv = createSseConverter({ flushMs: 30, emit: (t) => (out += t) });
  for (let i = 0; i < 10; i++) conv.feed(ev(base({ content: "t" + i })));
  conv.end();
  const { chunks } = parseOut(out);
  const textChunks = chunks.filter((j) => j.choices[0]?.delta?.content);
  check("ten tiny deltas are merged into one text chunk", textChunks.length === 1, `chunks=${textChunks.length}`);
  check("the merged text is complete", textChunks[0]?.choices[0].delta.content === "t0t1t2t3t4t5t6t7t8t9");
}

// A 30 ms window flushes on its own, before the stream ends.
{
  let out = "";
  let usage = null;
  const conv = createSseConverter({ flushMs: 30, emit: (t) => (out += t), onUsage: (u) => (usage = u) });
  conv.feed(ev(base({ content: "quick" })));
  const early = out.length;
  await new Promise((r) => setTimeout(r, 80));
  const after = out.length;
  conv.end();
  const { chunks } = parseOut(out);
  check("the flush timer emits within the window", early === 0 && after > 0, `early=${early} after=${after}`);
  check("the timed flush carries the text once", chunks.filter((j) => j.choices[0]?.delta?.content).length === 1);
  check("no text is repeated after the timed flush", chunks.map((j) => j.choices[0]?.delta?.content ?? "").join("") === "quick");
}

// A kind change flushes the pending block at once.
{
  let out = "";
  const conv = createSseConverter({ flushMs: 1000, emit: (t) => (out += t) });
  conv.feed(ev(base({ reasoning_content: "think" })));
  const beforeSwitch = out.length;
  conv.feed(ev(base({ content: "answer" })));
  const afterSwitch = out.length;
  conv.end();
  check("a kind change flushes the reasoning block immediately", beforeSwitch === 0 && afterSwitch > 0);
  const { chunks } = parseOut(out);
  const kinds = chunks.filter((j) => j.choices[0]?.delta && (j.choices[0].delta.reasoning_content || j.choices[0].delta.content));
  check("reasoning then text in order", kinds.map((j) => (j.choices[0].delta.reasoning_content ? "r" : "t")).join(",") === "r,t");
}

// ---------------------------------------------------------------------------
// 8. Fragmented SSE framing: one byte at a time, CRLF, comments
// ---------------------------------------------------------------------------
{
  const wire =
    ": heartbeat\r\n\r\n" +
    "data: " + JSON.stringify(base({ content: "one" })) + "\r\n\r\n" +
    "data: " + JSON.stringify(base({ content: " two" })) + "\r\n\r\n" +
    "data: " + JSON.stringify({ ...base({}), choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }) + "\r\n\r\n" +
    "data: [DONE]\r\n\r\n";
  let out = "";
  const conv = createSseConverter({ flushMs: 0, emit: (t) => (out += t) });
  for (const ch of wire) conv.feed(ch);
  conv.end();
  const parsed = parseOut(out);
  const text = parsed.chunks.map((j) => j.choices[0]?.delta?.content ?? "").join("");
  check("a byte-at-a-time stream is parsed", text === "one two", `text=${text}`);
  check("comments and heartbeats are not forwarded", !out.includes("heartbeat"));
  check("a byte-at-a-time stream ends cleanly", parsed.done === 1 && parsed.badJson === 0);
  check("finish and usage are not duplicated on end", parsed.chunks.filter((j) => j.choices[0]?.finish_reason).length === 1 && parsed.chunks.filter((j) => j.usage).length === 1);
}

// ---------------------------------------------------------------------------
// 9. A reasoning-only answer keeps one block and still finishes
// ---------------------------------------------------------------------------
{
  const frames = [
    base({ reasoning_content: "only" }),
    base({ reasoning_content: " thinking" }),
    { ...base({}), choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
  ];
  const { chunks, done } = collect({ feedText: frames.map(ev).join("") + "data: [DONE]\n\n" });
  const reason = chunks.map((j) => j.choices[0]?.delta?.reasoning_content ?? "").join("");
  check("a reasoning-only answer streams in one block", reason === "only thinking" && chunks.filter((j) => j.choices[0]?.delta?.reasoning_content).length === 1);
  check("a reasoning-only answer ends with one finish and [DONE]", chunks.filter((j) => j.choices[0]?.finish_reason).length === 1 && done === 1);
}

if (failures) {
  console.log(`${failures} check(s) failed`);
  process.exit(1);
}
console.log("the sse stream contract holds");
