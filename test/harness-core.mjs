#!/usr/bin/env node
// test/harness-core.mjs — harness-agnostic core contract.
//
// The proxy must not guess which harness is calling: it decides from the
// endpoint and the request fields only. These checks cover the input
// normalisation, the Anthropic Messages adapter (request conversion, response
// conversion and the full streaming event sequence), the reasoning format
// switch, and the request allowlist.

const { normalizeBody, reasoningFormat } = await import(new URL("../src/proxy.js", import.meta.url).href + "?" + Math.random());
const {
  toOpenAIRequest,
  toAnthropicResponse,
  createAnthropicStream,
  stopReasonOf,
  anthropicError,
} = await import(new URL("../src/anthropic.js", import.meta.url).href + "?" + Math.random());

let failures = 0;
function check(name, ok, detail) {
  if (ok) console.log(`ok   ${name}${detail ? "  (" + detail + ")" : ""}`);
  else {
    console.log(`FAIL ${name}${detail ? "  (" + detail + ")" : ""}`);
    failures += 1;
  }
}

// ---------------------------------------------------------------------------
// 1. Input normalisation
// ---------------------------------------------------------------------------
{
  const b = normalizeBody({
    model: "hy4flash-free",
    messages: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
  });
  check("array content becomes a string", b.messages[1].content === "hello" && typeof b.messages[1].content === "string");
  check("a system prompt is added when missing", b.messages[0].role === "system");
}

{
  const b = normalizeBody({
    model: "hy4flash-free",
    messages: [{ role: "developer", content: [{ type: "text", text: "be terse" }] }, { role: "user", content: "hi" }],
  });
  check("developer role becomes system", b.messages[0].role === "system" && b.messages[0].content === "be terse");
}

{
  const b = normalizeBody({
    model: "hy4flash-free",
    messages: [{ role: "user", content: "one" }, { role: "user", content: "two" }, { role: "assistant", content: "ok" }],
  });
  check("consecutive same-role messages merge", b.messages.length === 3 && b.messages[1].content === "one\n\ntwo" && b.messages[2].role === "assistant");
}

{
  const b = normalizeBody({
    model: "hy4flash-free",
    messages: [{ role: "user", content: "hi" }],
    store: false,
    metadata: { conversation_id: "c1" },
    parallel_tool_calls: true,
    reasoning_effort: "high",
    stream_options: { include_usage: true },
    max_output_tokens: 123,
    something_unknown: { a: 1 },
  });
  check("unknown parameters are dropped, not rejected", !("store" in b) && !("parallel_tool_calls" in b) && !("reasoning_effort" in b) && !("something_unknown" in b));
  check("max_output_tokens becomes max_tokens", b.max_tokens === 123);
  check("stream_options is preserved", b.stream_options?.include_usage === true);
  check("conversation_id metadata still reaches identity", b.metadata?.conversation_id === "c1");
}

// 1b. Images pass through: the upstream is OpenAI-compatible and reads
// image_url parts, so a message carrying one keeps the parts shape; a message
// of text alone still becomes a string (checked above).
{
  const b64 = Buffer.from("fake-png-bytes").toString("base64");
  const dataUrl = `data:image/png;base64,${b64}`;
  const userWithImage = normalizeBody({
    model: "hy4flash-free",
    messages: [{ role: "user", content: [{ type: "text", text: "what is this?" }, { type: "image_url", image_url: { url: dataUrl } }] }],
  });
  const parts = userWithImage.messages[1].content;
  check("an image message keeps the parts shape", Array.isArray(parts) && parts.length === 2 && parts[1].type === "image_url" && parts[1].image_url.url === dataUrl);
  check("the system prompt still leads an image request", userWithImage.messages[0].role === "system" && userWithImage.messages[0].content === "You are a helpful assistant.");

  const bare = normalizeBody({ model: "hy4flash-free", messages: [{ role: "user", content: [{ type: "image_url", image_url: dataUrl }] }] });
  check("a bare data URL image is normalised to the object form", bare.messages[1].content[0].type === "image_url" && bare.messages[1].content[0].image_url.url === dataUrl);

  const anthropicShape = normalizeBody({ model: "hy4flash-free", messages: [{ role: "user", content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: b64 } }] }] });
  check("an Anthropic-style image block becomes an image_url part", anthropicShape.messages[1].content[0].image_url?.url === dataUrl);

  const split = normalizeBody({
    model: "hy4flash-free",
    messages: [
      { role: "user", content: [{ type: "text", text: "before" }, { type: "image_url", image_url: { url: dataUrl } }] },
      { role: "user", content: "after" },
    ],
  });
  check("a text message after an image message joins it in order", Array.isArray(split.messages[1].content) && split.messages[1].content[2]?.text === "after" && split.messages[1].content[1]?.type === "image_url");

  const notAnImage = normalizeBody({ model: "hy4flash-free", messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: "file:///etc/passwd" } }] }] });
  check("a non-http, non-data image source is not forwarded", typeof notAnImage.messages[1].content === "string");

  const remote = normalizeBody({ model: "hy4flash-free", messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: "https://example.com/a.png" } }] }] });
  check("an https image URL is forwarded", remote.messages[1].content[0]?.image_url?.url === "https://example.com/a.png");

  const toolImage = normalizeBody({ model: "hy4flash-free", messages: [{ role: "tool", tool_call_id: "call_1", content: [{ type: "text", text: "read" }, { type: "image_url", image_url: { url: dataUrl } }] }] });
  check("a tool result carrying an image keeps the parts shape", Array.isArray(toolImage.messages[1].content) && toolImage.messages[1].content[1]?.type === "image_url");

  const mixed = normalizeBody({ model: "hy4flash-free", messages: [{ role: "user", content: [{ type: "text", text: "x" }, { type: "audio", data: "AA" }, { type: "image_url", image_url: { url: dataUrl } }] }] });
  check("a non-image part in an image message is still flattened to text", mixed.messages[1].content[1]?.type === "text" && mixed.messages[1].content[1].text === "<audio>");
}

// ---------------------------------------------------------------------------
// 2. Reasoning format
// ---------------------------------------------------------------------------
{
  check("default reasoning format is field", reasoningFormat("hy4flash-free", {}).format === "field");
  const tagEnv = reasoningFormat("hy4flash-free", { REASONING_FORMAT: "tag" });
  check("REASONING_FORMAT=tag switches to tag", tagEnv.format === "tag" && tagEnv.model === "hy4flash-free");
  const suffix = reasoningFormat("hy4flash-free:think-tag", {});
  check(":think-tag suffix switches to tag and is stripped", suffix.format === "tag" && suffix.model === "hy4flash-free");
  const both = reasoningFormat("hy4flash-free:think-tag", { REASONING_FORMAT: "field" });
  check("the suffix wins over the environment", both.format === "tag");
}

// ---------------------------------------------------------------------------
// 3. Anthropic request conversion
// ---------------------------------------------------------------------------
{
  const req = toOpenAIRequest({
    model: "deepseek-v4.1-flash",
    max_tokens: 512,
    stream: true,
    system: [{ type: "text", text: "You are a coder." }],
    messages: [
      { role: "user", content: [{ type: "text", text: "Fix the bug" }] },
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "let me look" },
          { type: "text", text: "I will call the tool." },
          { type: "tool_use", id: "toolu_1", name: "read_file", input: { path: "a.js" } },
        ],
      },
      {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "toolu_1", content: "file body" },
          { type: "text", text: "now fix it" },
        ],
      },
    ],
    tools: [{ name: "read_file", description: "read a file", input_schema: { type: "object", properties: { path: { type: "string" } } } }],
    tool_choice: { type: "auto" },
  });
  check("system blocks become a system message", req.messages[0].role === "system" && req.messages[0].content === "You are a coder.");
  check("assistant tool_use becomes tool_calls", req.messages[2].role === "assistant" && req.messages[2].tool_calls?.[0]?.function?.name === "read_file");
  check("tool input becomes JSON arguments", JSON.parse(req.messages[2].tool_calls[0].function.arguments).path === "a.js");
  check("thinking history is dropped from input", !JSON.stringify(req.messages).includes("let me look"));
  check("tool_result becomes a tool message", req.messages[3].role === "tool" && req.messages[3].tool_call_id === "toolu_1");
  check("the text after a tool_result becomes a user message", req.messages[4].role === "user" && req.messages[4].content === "now fix it");
  check("anthropic tools become OpenAI function tools", req.tools?.[0]?.function?.name === "read_file" && req.tools[0].function.parameters?.type === "object");
  check("tool_choice auto maps to auto", req.tool_choice === "auto");
  check("stream flag is carried", req.stream === true);
  check("max_tokens is carried", req.max_tokens === 512);
}

// 3b. An Anthropic image block becomes an OpenAI image part, in place.
{
  const b64 = Buffer.from("fake-png-bytes").toString("base64");
  const req = toOpenAIRequest({
    model: "hy4flash-free",
    max_tokens: 128,
    messages: [
      { role: "user", content: [{ type: "text", text: "describe" }, { type: "image", source: { type: "base64", media_type: "image/png", data: b64 } }, { type: "text", text: "please" }] },
      { role: "assistant", content: [{ type: "text", text: "A blue square." }] },
      { role: "user", content: [{ type: "text", text: "plain" }] },
    ],
  });
  const parts = req.messages[0].content;
  check("an image block becomes an image_url part in order", Array.isArray(parts) && parts[0].text === "describe" && parts[1].type === "image_url" && parts[1].image_url.url === `data:image/png;base64,${b64}` && parts[2].text === "please");
  check("a text-only user message is still a string", req.messages[2].content === "plain" && typeof req.messages[2].content === "string");
  const urlImage = toOpenAIRequest({ model: "hy4flash-free", max_tokens: 16, messages: [{ role: "user", content: [{ type: "image", source: { type: "url", url: "https://example.com/a.png" } }] }] });
  check("a url image block is forwarded as an https image part", urlImage.messages[0].content[0]?.image_url?.url === "https://example.com/a.png");
  const noSource = toOpenAIRequest({ model: "hy4flash-free", max_tokens: 16, messages: [{ role: "user", content: [{ type: "text", text: "x" }, { type: "image", source: { type: "base64", data: "" } }] }] });
  check("an image block without a source is dropped, not turned into text", noSource.messages[0].content === "x");
}

// ---------------------------------------------------------------------------
// 4. Anthropic non-streaming response
// ---------------------------------------------------------------------------
{
  const openai = {
    id: "abc123",
    model: "deepseek-v4.1-flash",
    choices: [{
      finish_reason: "tool_calls",
      message: {
        role: "assistant",
        content: "calling",
        reasoning_content: "thinking...",
        tool_calls: [{ id: "call_1", type: "function", function: { name: "read_file", arguments: "{\"path\":\"a.js\"}" } }],
      },
    }],
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
  };
  const out = toAnthropicResponse(openai, { model: "deepseek-v4.1-flash" });
  check("message type is message", out.type === "message" && out.role === "assistant");
  check("thinking content block is present", out.content[0]?.type === "thinking" && out.content[0].thinking === "thinking...");
  check("text content block is present", out.content[1]?.type === "text" && out.content[1].text === "calling");
  check("tool_use block has parsed input", out.content[2]?.type === "tool_use" && out.content[2].input.path === "a.js");
  check("stop_reason maps tool_calls to tool_use", out.stop_reason === "tool_use");
  check("usage is mapped", out.usage.input_tokens === 10 && out.usage.output_tokens === 5);
  check("stop reason stop maps to end_turn", stopReasonOf("stop") === "end_turn");
  check("stop reason length maps to max_tokens", stopReasonOf("length") === "max_tokens");
}

// ---------------------------------------------------------------------------
// 5. Anthropic streaming event sequence
// ---------------------------------------------------------------------------
{
  const events = [];
  let usage = null;
  const stream = createAnthropicStream({
    model: "deepseek-v4.1-flash",
    emit: (t) => events.push(t),
    onUsage: (u) => (usage = u),
  });
  const chunks = [
    { id: "sid", model: "m", choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }] },
    { id: "sid", model: "m", choices: [{ index: 0, delta: { reasoning_content: "Let" }, finish_reason: null }] },
    { id: "sid", model: "m", choices: [{ index: 0, delta: { reasoning_content: " me" }, finish_reason: null }] },
    { id: "sid", model: "m", choices: [{ index: 0, delta: { reasoning_content: " think." }, finish_reason: null }] },
    { id: "sid", model: "m", choices: [{ index: 0, delta: { content: "Hello" }, finish_reason: null }] },
    { id: "sid", model: "m", choices: [{ index: 0, delta: { content: " world" }, finish_reason: null }] },
    { id: "sid", model: "m", choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "read_file", arguments: "" } }] }, finish_reason: null }] },
    { id: "sid", model: "m", choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: "{\"path\":" } }] }, finish_reason: null }] },
    { id: "sid", model: "m", choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: "\"a.js\"}" } }] }, finish_reason: null }] },
    { id: "sid", model: "m", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }], usage: { prompt_tokens: 4, completion_tokens: 6, total_tokens: 10 } },
  ];
  stream.feed(chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n");
  stream.end();
  const parsed = events.map((e) => {
    const [evLine, dataLine] = e.split("\n");
    return { event: evLine.replace(/^event: /, ""), data: JSON.parse(dataLine.replace(/^data: /, "")) };
  });
  const names = parsed.map((p) => p.event);
  const starts = parsed.filter((p) => p.event === "content_block_start");
  const deltas = parsed.filter((p) => p.event === "content_block_delta");
  const stops = parsed.filter((p) => p.event === "content_block_stop");

  check("message_start comes first", names[0] === "message_start");
  check("message_stop comes last", names.at(-1) === "message_stop");
  check("message_delta precedes message_stop", names.at(-2) === "message_delta");
  check("exactly one message_start", names.filter((n) => n === "message_start").length === 1);
  check("exactly one message_stop", names.filter((n) => n === "message_stop").length === 1);
  check("three blocks open: thinking, text, tool_use", starts.map((s) => s.data.content_block.type).join(",") === "thinking,text,tool_use");
  check("blocks are indexed 0,1,2", starts.map((s) => s.data.index).join(",") === "0,1,2");
  check("every started block is stopped once", stops.length === 3 && stops.map((s) => s.data.index).join(",") === "0,1,2");
  check("all thinking deltas share block 0", deltas.filter((d) => d.data.delta.type === "thinking_delta").every((d) => d.data.index === 0));
  check("all text deltas share block 1", deltas.filter((d) => d.data.delta.type === "text_delta").every((d) => d.data.index === 1));
  check("all input_json deltas share block 2", deltas.filter((d) => d.data.delta.type === "input_json_delta").every((d) => d.data.index === 2));
  check("thinking text is complete", deltas.filter((d) => d.data.delta.type === "thinking_delta").map((d) => d.data.delta.thinking).join("") === "Let me think.");
  check("text is complete", deltas.filter((d) => d.data.delta.type === "text_delta").map((d) => d.data.delta.text).join("") === "Hello world");
  const toolJson = deltas.filter((d) => d.data.delta.type === "input_json_delta").map((d) => d.data.delta.partial_json).join("");
  let toolInput = null;
  try {
    toolInput = JSON.parse(toolJson);
  } catch {}
  check("tool input JSON is valid", toolInput?.path === "a.js", toolJson);
  check("the tool_use block keeps one id", starts.find((s) => s.data.content_block.type === "tool_use")?.data.content_block.id === "call_1");
  check("message_delta carries the tool_use stop reason", parsed.find((p) => p.event === "message_delta")?.data.delta.stop_reason === "tool_use");
  check("usage reaches message_delta", parsed.find((p) => p.event === "message_delta")?.data.usage.input_tokens === 4);
  check("onUsage saw the usage", usage?.total_tokens === 10);
  check("no event is emitted after message_stop", names.at(-1) === "message_stop");
}

// A stream that ends without finish still emits a clean message_stop.
{
  const events = [];
  const stream = createAnthropicStream({ model: "m", emit: (t) => events.push(t) });
  stream.feed(`data: ${JSON.stringify({ id: "x", choices: [{ index: 0, delta: { content: "hi" }, finish_reason: null }] })}\n\n`);
  stream.end();
  const names = events.map((e) => e.split("\n")[0].replace(/^event: /, ""));
  check("a truncated stream still ends with message_stop", names.at(-1) === "message_stop" && names.includes("message_delta"));
  check("a truncated stream still closes its text block", names.filter((n) => n === "content_block_stop").length === 1);
}

// An upstream error frame becomes an Anthropic error event.
{
  const events = [];
  const stream = createAnthropicStream({ model: "m", emit: (t) => events.push(t) });
  stream.feed(`data: ${JSON.stringify({ error: { message: "rate limited", type: "rate_limit_error" } })}\n\n`);
  const last = events.at(-1);
  const data = JSON.parse(last.split("\n")[1].replace(/^data: /, ""));
  check("an upstream error becomes an Anthropic error event", last.startsWith("event: error") && data.error.type === "rate_limit_error");
}

// ---------------------------------------------------------------------------
// 6. Anthropic error envelope
// ---------------------------------------------------------------------------
{
  const a = anthropicError(Object.assign(new Error("bad input"), { status: 400 }));
  check("400 maps to invalid_request_error", a.status === 400 && a.body.type === "error" && a.body.error.type === "invalid_request_error");
  const b = anthropicError(Object.assign(new Error("no account"), { status: 401 }));
  check("401 maps to authentication_error", b.body.error.type === "authentication_error");
  const c = anthropicError(Object.assign(new Error("slow down"), { status: 429 }));
  check("429 maps to rate_limit_error", c.body.error.type === "rate_limit_error");
  const d = anthropicError(new Error("boom"));
  check("a bare error maps to api_error with 500", d.status === 500 && d.body.error.type === "api_error");
}

// ---------------------------------------------------------------------------
// 7. Panel compatibility and error parsing
// ---------------------------------------------------------------------------
{
  const { parseWorkBuddyError, renderHome, renderAccounts, renderModels, renderDocs, renderAbout } = await import(
    new URL("../src/ui.js", import.meta.url).href + "?" + Math.random()
  );
  const raw = 'WorkBuddy: {"error":{"data":{"code":14018,"msg":"Credits exhausted. Please visit the link below to purchase add-on packs and get more credits: https://www.codebuddy.ai/profile/usage "}}}';
  check("a raw JSON credit error becomes a short label", parseWorkBuddyError(raw)?.short === "Credits exhausted");
  const rate = parseWorkBuddyError("WorkBuddy: usage exceeds frequency limit, but don't worry, your usage will reset at 2026-12-17 06:00:26 UTC+8, alternatively, you can switch to the other models to continue using it. (HTTP 429, code 6004)");
  check("a rate-limit error becomes a readable sentence", rate?.short.startsWith("Rate limited until"), rate?.short);
  check("the full error text is kept for the tooltip", raw.length < 600 ? rate?.full.length > 20 : true);

  const home = renderHome({ base: "http://127.0.0.1:3000", models: [{ id: "deepseek-v4.1-flash", name: "DeepSeek", reasoning: true, free: true }] });
  const acc = renderAccounts({ base: "http://127.0.0.1:3000" });
  const mdl = renderModels({ models: [{ id: "deepseek-v4.1-flash", name: "DeepSeek", context: 1000000, output: 393216, reasoning: true, free: true }], base: "http://127.0.0.1:3000" });
  const docs = renderDocs({ base: "http://127.0.0.1:3000", models: [{ id: "deepseek-v4.1-flash" }] });
  const about = renderAbout({ base: "http://127.0.0.1:3000" });
  const tabCount = (html) => ["Overview", "Accounts", "Models", "Connect"].filter((t) => html.includes(`>${t}</a>`)).length;
  check("every page carries the four main tabs", [home, acc, mdl, docs].every((h) => tabCount(h) === 4));
  check("the old About and Sign in tabs are gone from the nav", !home.includes(">About</a>") && !home.includes(">Sign in</a>"));
  check("the About modal is present on every page", [home, acc, mdl, docs].every((h) => h.includes("aboutModal")));
  check("the version chip opens the modal", home.includes("openAbout()"));
  check("the overview has Quick connect and Test connection", home.includes("Quick connect") && home.includes("Test connection"));
  check("the overview shows both base URLs", home.includes("/v1</code>") && home.includes("Anthropic base URL"));
  check("the accounts page has Add account and the credit summary", acc.includes("+ Add account") && acc.includes("Total credits left") && acc.includes("Plan Base Credits") && acc.includes("Platform Reward Credits"));
  check("the models page has search, filters and raw JSON", mdl.includes('id="q"') && mdl.includes("0 Credit") && mdl.includes("Thinking") && mdl.includes("Raw JSON"));
  check("the connect page lists the harness tabs", docs.includes("Claude Code") && docs.includes("Open WebUI") && docs.includes("ZCode") && docs.includes("/v1/messages"));
  check("the about page still renders standalone", about.includes("Version") && about.includes("MIT") && about.includes("digitkey.online"));
  check("the pages are well-formed html", [home, acc, mdl, docs, about].every((h) => h.trim().endsWith("</html>")));
}

if (failures) {
  console.log(`${failures} check(s) failed`);
  process.exit(1);
}
console.log("the harness core contract holds");
