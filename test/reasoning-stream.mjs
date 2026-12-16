#!/usr/bin/env node
// test/reasoning-stream.mjs — reasoning tokens must stay in one block.
//
// Upstream sends a full delta shape on every chunk: content "", refusal "",
// null function_call/extra_fields and an empty tool_calls array. A client that
// follows the OpenAI streaming contract reads a non-null tool_calls as "a tool
// call started" and closes the current reasoning block; the next reasoning
// chunk then opens a new block, one per token. ZCode persisted thousands of
// reasoning rows per answer that way. The proxy must drop empty placeholders
// so the whole reasoning phase is one block.

const { sanitizeChunk } = await import(new URL("../src/proxy.js", import.meta.url).href + "?" + Math.random());

let failures = 0;
function check(name, ok, detail) {
  if (ok) console.log(`ok   ${name}${detail ? "  (" + detail + ")" : ""}`);
  else {
    console.log(`FAIL ${name}${detail ? "  (" + detail + ")" : ""}`);
    failures += 1;
  }
}

// The exact upstream shape seen on a live reasoning chunk.
{
  const j = {
    id: "abc", model: "deepseek-v4.1-flash", object: "chat.completion.chunk", created: 1,
    choices: [{
      index: 0,
      delta: {
        content: "", reasoning_content: "The", function_call: null, refusal: "",
        tool_calls: [], extra_fields: null,
      },
      logprobs: null, finish_reason: "",
    }],
    usage: null,
  };
  sanitizeChunk(j);
  const d = j.choices[0].delta;
  check("reasoning text is kept", d.reasoning_content === "The");
  check("empty tool_calls is removed", !("tool_calls" in d));
  check("empty content is removed", !("content" in d));
  check("empty refusal is removed", !("refusal" in d));
  check("null function_call is removed", !("function_call" in d));
  check("null extra_fields is removed", !("extra_fields" in d));
  check("empty finish_reason becomes null", j.choices[0].finish_reason === null);
  check("chunk id is untouched", j.id === "abc");
}

// A real tool call and real content must survive.
{
  const j = {
    id: "abc",
    choices: [{
      index: 0,
      delta: {
        content: "Hello",
        tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "Bash", arguments: "" } }],
      },
      finish_reason: "tool_calls",
    }],
  };
  sanitizeChunk(j);
  const d = j.choices[0].delta;
  check("real content is kept", d.content === "Hello");
  check("a real tool call is kept", Array.isArray(d.tool_calls) && d.tool_calls.length === 1);
  check("a real finish_reason is kept", j.choices[0].finish_reason === "tool_calls");
}

// The final chunk carries usage and a finish_reason; usage must not be touched.
{
  const j = {
    id: "abc",
    choices: [{ index: 0, delta: { content: "", reasoning_content: "", tool_calls: [] }, finish_reason: "stop" }],
    usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
  };
  sanitizeChunk(j);
  check("usage is untouched", j.usage.total_tokens === 12);
  check("stop is kept", j.choices[0].finish_reason === "stop");
  check("the final delta keeps no empty placeholders", Object.keys(j.choices[0].delta).length === 0);
}

// A malformed chunk must not throw or be rewritten.
{
  const j = { id: "x", choices: [{ index: 0, delta: { content: "ok" }, finish_reason: null }] };
  const before = JSON.stringify(j);
  sanitizeChunk(j);
  check("a normal chunk is unchanged", JSON.stringify(j) === before);
  check("a non-chunk value is returned as is", sanitizeChunk("x") === "x" && sanitizeChunk(null) === null);
}

// Simulate the ZCode client parser over a sequence of sanitized chunks: all
// reasoning tokens must land in one block.
{
  const raw = [
    { reasoning_content: "Let", content: "", tool_calls: [], function_call: null, refusal: "", extra_fields: null },
    { reasoning_content: " me", content: "", tool_calls: [], function_call: null, refusal: "", extra_fields: null },
    { reasoning_content: " think", content: "", tool_calls: [], function_call: null, refusal: "", extra_fields: null },
    { reasoning_content: ".", content: "", tool_calls: [], function_call: null, refusal: "", extra_fields: null },
    { reasoning_content: "", content: "Answer", tool_calls: [], function_call: null, refusal: "", extra_fields: null },
    { reasoning_content: "", content: " is 9", tool_calls: [], function_call: null, refusal: "", extra_fields: null },
  ].map((delta) => sanitizeChunk({ id: "same-id", choices: [{ index: 0, delta, finish_reason: "" }] }));

  let reasoningOpen = false;
  const reasoningBlocks = [];
  let current = null;
  let text = "";
  let textBlocks = 0;
  for (const j of raw) {
    const d = j.choices[0].delta;
    if (d.reasoning_content) {
      if (!reasoningOpen) {
        current = { text: "" };
        reasoningBlocks.push(current);
        reasoningOpen = true;
      }
      current.text += d.reasoning_content;
    }
    if (d.content) {
      if (reasoningOpen) reasoningOpen = false;
      textBlocks += 1;
      text += d.content;
    }
    if (d.tool_calls != null) reasoningOpen = false;
  }
  check("all reasoning tokens land in one block", reasoningBlocks.length === 1, `blocks=${reasoningBlocks.length}`);
  check("the reasoning text is complete", reasoningBlocks[0]?.text === "Let me think.");
  check("the answer text is intact", text === "Answer is 9");
  check("one chunk id stays constant", raw.every((j) => j.id === "same-id"));
}

if (failures) {
  console.log(`${failures} check(s) failed`);
  process.exit(1);
}

// End to end through chatCompletion and the usage-tracking stream wrapper: the
// bytes a client receives must already be free of the empty placeholders.
{
  const { mkdirSync, writeFileSync } = await import("node:fs");
  const { homedir } = await import("node:os");
  const { join } = await import("node:path");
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
  const rawChunks = [
    { id: "stream-1", model: "deepseek-v4.1-flash", choices: [{ index: 0, delta: { role: "assistant", content: "", reasoning_content: "", function_call: null, refusal: "", tool_calls: [], extra_fields: null }, finish_reason: "" }], usage: null },
    { id: "stream-1", model: "deepseek-v4.1-flash", choices: [{ index: 0, delta: { content: "", reasoning_content: "Let", function_call: null, refusal: "", tool_calls: [], extra_fields: null }, finish_reason: "" }], usage: null },
    { id: "stream-1", model: "deepseek-v4.1-flash", choices: [{ index: 0, delta: { content: "", reasoning_content: " me", function_call: null, refusal: "", tool_calls: [], extra_fields: null }, finish_reason: "" }], usage: null },
    { id: "stream-1", model: "deepseek-v4.1-flash", choices: [{ index: 0, delta: { content: "", reasoning_content: " think", function_call: null, refusal: "", tool_calls: [], extra_fields: null }, finish_reason: "" }], usage: null },
    { id: "stream-1", model: "deepseek-v4.1-flash", choices: [{ index: 0, delta: { content: "Answer", reasoning_content: "", function_call: null, refusal: "", tool_calls: [], extra_fields: null }, finish_reason: "" }], usage: null },
    { id: "stream-1", model: "deepseek-v4.1-flash", choices: [{ index: 0, delta: { content: "", reasoning_content: "", function_call: null, refusal: "", tool_calls: [], extra_fields: null }, finish_reason: "stop" }], usage: { prompt_tokens: 5, completion_tokens: 4, total_tokens: 9 } },
  ];
  const sse = rawChunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n";
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
  try {
    const { res } = await chatCompletion({ model: "deepseek-v4.1-flash", messages: [{ role: "user", content: "hi" }] });
    const received = await res.text();
    const dataLines = received.split("\n").filter((l) => l.startsWith("data:") && !l.includes("[DONE]"));
    const parsed = dataLines.map((l) => JSON.parse(l.slice(5).trim()));
    const deltas = parsed.map((j) => j.choices[0].delta);
    check("no chunk carries an empty tool_calls array", deltas.every((d) => !("tool_calls" in d) || d.tool_calls.length > 0), `chunks=${parsed.length}`);
    check("no chunk carries an empty content string", deltas.every((d) => !("content" in d) || d.content !== ""));
    check("reasoning text reaches the client", deltas.map((d) => d.reasoning_content || "").join("") === "Let me think");
    check("the stream keeps one chunk id", new Set(parsed.map((j) => j.id)).size === 1);
    check("usage still arrives", parsed.at(-1)?.usage?.total_tokens === 9);
  } finally {
    globalThis.fetch = originalFetch;
  }
}

if (failures) {
  console.log(`${failures} check(s) failed`);
  process.exit(1);
}
console.log("the reasoning stream holds");
