// src/anthropic.js — Anthropic Messages API adapter over the OpenAI core.
//
// Layering: this file is the input adapter and the output formatter for
// /v1/messages. The core stays OpenAI Chat Completions; everything Anthropic
// specific lives here so a harness (Claude Code, an Anthropic-compatible SDK)
// can point at this proxy without the core knowing about it.

import { randomBytes } from "node:crypto";

const hex = (n = 12) => randomBytes(n).toString("hex");
const msgId = () => "msg_" + hex(12);

function textOfContent(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((p) => {
      if (typeof p === "string") return p;
      if (p?.type === "text") return p.text ?? "";
      if (p?.type === "image") return "[image]";
      return "";
    })
    .join("");
}

// imageBlockOf returns the OpenAI image part for an Anthropic image block
// ({type:"image", source:{type:"base64", media_type, data}} or
// {type:"url", url}), or null when the block carries no usable image.
function imageBlockOf(block) {
  const src = block?.source;
  if (!src || typeof src !== "object") return null;
  if (src.type === "base64" && src.media_type && src.data) {
    return { type: "image_url", image_url: { url: `data:${src.media_type};base64,${src.data}` } };
  }
  if (src.type === "url" && typeof src.url === "string" && /^https?:\/\//i.test(src.url)) {
    return { type: "image_url", image_url: { url: src.url } };
  }
  return null;
}

// toOpenAIRequest converts an Anthropic Messages request into the OpenAI chat
// body the core understands. Blocks that have no OpenAI equivalent (thinking
// history) are reduced without failing the request; image blocks become
// OpenAI image parts so the model receives the picture itself.
export function toOpenAIRequest(body) {
  const b = body && typeof body === "object" ? body : {};
  const out = { model: b.model };

  if (b.max_tokens !== undefined) out.max_tokens = b.max_tokens;
  if (b.temperature !== undefined) out.temperature = b.temperature;
  if (b.top_p !== undefined) out.top_p = b.top_p;
  if (Array.isArray(b.stop_sequences) && b.stop_sequences.length) out.stop = b.stop_sequences;

  const messages = [];
  // Anthropic's top-level system can be a string or an array of text blocks.
  if (b.system !== undefined && b.system !== null && b.system !== "") {
    messages.push({ role: "system", content: textOfContent(b.system) });
  }

  for (const m of Array.isArray(b.messages) ? b.messages : []) {
    if (!m || typeof m !== "object") continue;
    const role = m.role === "assistant" ? "assistant" : "user";
    const blocks = Array.isArray(m.content) ? m.content : [{ type: "text", text: textOfContent(m.content) }];

    if (role === "assistant") {
      let text = "";
      const toolCalls = [];
      for (const block of blocks) {
        if (!block || typeof block !== "object") continue;
        if (block.type === "text" && typeof block.text === "string") text += block.text;
        // thinking blocks are the model's own prior reasoning: the upstream
        // chat API does not accept them back as input, so they are dropped.
        if (block.type === "tool_use") {
          toolCalls.push({
            id: block.id || "call_" + hex(8),
            type: "function",
            function: {
              name: String(block.name || ""),
              arguments: JSON.stringify(block.input ?? {}),
            },
          });
        }
      }
      const msg = { role: "assistant", content: text };
      if (toolCalls.length) msg.tool_calls = toolCalls;
      if (text || toolCalls.length) messages.push(msg);
      continue;
    }

    // user role: tool_result blocks become tool messages, text becomes a user
    // message. The order the blocks appear in is preserved. Image blocks are
    // kept as parts of a user message so the model sees the picture; other
    // blocks (document, search_result, …) carry no text we can forward.
    let text = "";
    let parts = null;
    const flushText = () => {
      if (parts) {
        if (text) parts.push({ type: "text", text });
        messages.push({ role: "user", content: parts });
        parts = null;
        text = "";
      } else if (text) {
        messages.push({ role: "user", content: text });
        text = "";
      }
    };
    const pushParts = (extra) => {
      if (!parts) parts = [];
      if (text) {
        parts.push({ type: "text", text });
        text = "";
      }
      parts.push(extra);
    };
    for (const block of blocks) {
      if (!block || typeof block !== "object") continue;
      if (block.type === "tool_result") {
        flushText();
        const resultParts = Array.isArray(block.content) ? block.content : null;
        const images = resultParts ? resultParts.map((p) => (p?.type === "image" ? imageBlockOf(p) : null)).filter(Boolean) : [];
        if (images.length) {
          const textPart = textOfContent(block.content);
          messages.push({
            role: "tool",
            tool_call_id: String(block.tool_use_id || ""),
            content: [{ type: "text", text: textPart || "" }, ...images],
          });
        } else {
          messages.push({
            role: "tool",
            tool_call_id: String(block.tool_use_id || ""),
            content: textOfContent(block.content),
          });
        }
      } else if (block.type === "text" && typeof block.text === "string") {
        text += block.text;
      } else if (block.type === "image") {
        const img = imageBlockOf(block);
        if (img) pushParts(img);
      }
    }
    flushText();
    if (!text && !messages.length) messages.push({ role: "user", content: "" });
  }

  out.messages = messages;

  if (Array.isArray(b.tools) && b.tools.length) {
    out.tools = b.tools
      .filter((t) => t && typeof t === "object" && t.name)
      .map((t) => ({
        type: "function",
        function: {
          name: String(t.name),
          description: t.description ? String(t.description) : "",
          parameters: t.input_schema && typeof t.input_schema === "object" ? t.input_schema : { type: "object", properties: {} },
        },
      }));
    if (!out.tools.length) delete out.tools;
  }

  if (b.tool_choice && typeof b.tool_choice === "object") {
    const tc = b.tool_choice;
    if (tc.type === "auto") out.tool_choice = "auto";
    else if (tc.type === "any") out.tool_choice = "required";
    else if (tc.type === "none") out.tool_choice = "none";
    else if (tc.type === "tool" && tc.name) out.tool_choice = { type: "function", function: { name: String(tc.name) } };
  }

  // The proxy core decides stream handling from this flag; the HTTP handler
  // reads the caller's original flag separately.
  out.stream = b.stream === true;
  return out;
}

const STOP_TO_ANTHROPIC = {
  stop: "end_turn",
  length: "max_tokens",
  tool_calls: "tool_use",
  content_filter: "end_turn",
  function_call: "tool_use",
};

export function stopReasonOf(finish) {
  return STOP_TO_ANTHROPIC[String(finish || "stop")] || "end_turn";
}

function safeJsonParse(s, fallback = {}) {
  try {
    const v = JSON.parse(s);
    return v && typeof v === "object" ? v : fallback;
  } catch {
    return fallback;
  }
}

// toAnthropicResponse converts a completed OpenAI chat.completion object into
// an Anthropic message object.
export function toAnthropicResponse(openai, { model = "" } = {}) {
  const choice = openai?.choices?.[0];
  const msg = choice?.message ?? {};
  const content = [];
  if (typeof msg.reasoning_content === "string" && msg.reasoning_content) {
    content.push({ type: "thinking", thinking: msg.reasoning_content });
  }
  if (typeof msg.content === "string" && msg.content) {
    content.push({ type: "text", text: msg.content });
  }
  for (const tc of Array.isArray(msg.tool_calls) ? msg.tool_calls : []) {
    content.push({
      type: "tool_use",
      id: tc.id || "toolu_" + hex(10),
      name: tc.function?.name || "",
      input: safeJsonParse(tc.function?.arguments || "{}"),
    });
  }
  const u = openai?.usage ?? {};
  const out = {
    id: openai?.id ? "msg_" + String(openai.id).slice(0, 24) : msgId(),
    type: "message",
    role: "assistant",
    model: model || openai?.model || "",
    content,
    stop_reason: stopReasonOf(choice?.finish_reason),
    stop_sequence: null,
    usage: {
      input_tokens: Number(u.prompt_tokens) || 0,
      output_tokens: Number(u.completion_tokens) || 0,
    },
  };
  return out;
}

// ---------------------------------------------------------------------------
// streaming formatter: OpenAI SSE in, Anthropic SSE out
// ---------------------------------------------------------------------------

// createAnthropicStream turns the proxy's clean OpenAI SSE stream into the
// Anthropic event sequence: message_start, then per content block
// content_block_start / content_block_delta / content_block_stop, then
// message_delta and message_stop. All thinking tokens share one thinking
// block, all text shares one text block, and each tool call has its own block.
export function createAnthropicStream({ model = "", emit = () => {}, onUsage = () => {} } = {}) {
  let buf = "";
  let started = false;
  let finished = false;
  let closed = false;
  let nextIndex = 0;
  // active block: { kind: "thinking"|"text"|"tool", index, toolKey? }
  let active = null;
  let id = msgId();
  let modelId = model;
  let finish = null;
  let usage = null;
  let outputChars = 0;
  const toolBlocks = new Map(); // tool index (OpenAI) -> Anthropic block index

  const send = (event, data) => {
    if (closed) return;
    try {
      emit(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    } catch {
      closed = true;
    }
  };

  function ensureStarted() {
    if (started) return;
    started = true;
    send("message_start", {
      type: "message_start",
      message: {
        id,
        type: "message",
        role: "assistant",
        model: modelId,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 0, output_tokens: 0 },
      },
    });
  }

  function closeBlock() {
    if (!active) return;
    send("content_block_stop", { type: "content_block_stop", index: active.index });
    active = null;
  }

  function openBlock(kind, block) {
    closeBlock();
    ensureStarted();
    const index = nextIndex++;
    active = { kind, index };
    send("content_block_start", { type: "content_block_start", index, content_block: block });
    return index;
  }

  function pushThinking(text) {
    if (!text) return;
    if (!active || active.kind !== "thinking") {
      openBlock("thinking", { type: "thinking", thinking: "" });
    }
    outputChars += text.length;
    send("content_block_delta", {
      type: "content_block_delta",
      index: active.index,
      delta: { type: "thinking_delta", thinking: text },
    });
  }

  function pushText(text) {
    if (!text) return;
    if (!active || active.kind !== "text") {
      openBlock("text", { type: "text", text: "" });
    }
    outputChars += text.length;
    send("content_block_delta", {
      type: "content_block_delta",
      index: active.index,
      delta: { type: "text_delta", text },
    });
  }

  function pushTool(tc) {
    if (!tc || typeof tc !== "object") return;
    // The OpenAI stream identifies a call by its index; the id is only on the
    // first fragment. A continuation fragment with no id must join the block
    // the first fragment opened, not open a second one.
    const oaiIndex = tc.index !== undefined ? String(tc.index) : "";
    const key = oaiIndex !== "" ? "i:" + oaiIndex : tc.id ? "id:" + tc.id : "i:0";
    let blockIndex = toolBlocks.get(key);
    if (blockIndex === undefined) {
      // a new tool call closes the previous block and opens its own tool_use
      blockIndex = openBlock("tool", {
        type: "tool_use",
        id: tc.id || "toolu_" + hex(10),
        name: tc.function?.name || "",
        input: {},
      });
      toolBlocks.set(key, blockIndex);
      if (tc.id) toolBlocks.set("id:" + tc.id, blockIndex);
      active.toolKey = key;
      active.toolName = tc.function?.name || "";
    } else if (tc.function?.name && active && active.kind === "tool" && !active.toolName) {
      active.toolName = tc.function.name;
    }
    const args = tc.function?.arguments;
    if (typeof args === "string" && args) {
      outputChars += args.length;
      send("content_block_delta", {
        type: "content_block_delta",
        index: blockIndex,
        delta: { type: "input_json_delta", partial_json: args },
      });
    }
  }

  function handleChunk(j) {
    if (!started) {
      if (j.id) id = "msg_" + String(j.id).slice(0, 24);
      if (j.model) modelId = model ? model : String(j.model);
    }
    if (j.usage) {
      usage = j.usage;
      try {
        onUsage(j.usage);
      } catch {}
    }
    const c = j.choices?.[0];
    if (c) {
      const d = c.delta ?? {};
      if (typeof d.reasoning_content === "string" && d.reasoning_content) pushThinking(d.reasoning_content);
      if (typeof d.content === "string" && d.content) pushText(d.content);
      if (Array.isArray(d.tool_calls)) for (const tc of d.tool_calls) pushTool(tc);
      if (c.finish_reason) finish = c.finish_reason;
    }
  }

  function finishStream() {
    if (finished) return;
    finished = true;
    ensureStarted();
    closeBlock();
    const u = usage || {};
    send("message_delta", {
      type: "message_delta",
      delta: { stop_reason: stopReasonOf(finish), stop_sequence: null },
      usage: {
        input_tokens: Number(u.prompt_tokens) || 0,
        output_tokens: Number(u.completion_tokens) || outputChars,
      },
    });
    send("message_stop", { type: "message_stop" });
    closed = true;
  }

  function handleLine(line) {
    const s = line.trim();
    if (!s.startsWith("data:")) return;
    const data = s.slice(5).trim();
    if (!data) return;
    if (data === "[DONE]") {
      finishStream();
      return;
    }
    let j;
    try {
      j = JSON.parse(data);
    } catch {
      return;
    }
    if (j?.error) {
      // an upstream failure mid-stream is forwarded as an Anthropic error event
      send("error", {
        type: "error",
        error: {
          type: j.error.type === "rate_limit_error" ? "rate_limit_error" : "api_error",
          message: j.error.message || "upstream error",
        },
      });
      finished = true;
      closed = true;
      return;
    }
    handleChunk(j);
  }

  function feed(text) {
    if (closed || !text) return;
    buf += text;
    let at;
    while ((at = buf.indexOf("\n")) !== -1) {
      let line = buf.slice(0, at);
      buf = buf.slice(at + 1);
      if (line.endsWith("\r")) line = line.slice(0, -1);
      handleLine(line);
      if (closed) return;
    }
  }

  function end() {
    if (closed) return;
    if (buf) {
      const line = buf.endsWith("\r") ? buf.slice(0, -1) : buf;
      buf = "";
      handleLine(line);
    }
    finishStream();
  }

  function ping() {
    if (closed || finished) return;
    send("ping", { type: "ping" });
  }

  function abort() {
    closed = true;
  }

  return { feed, end, ping, abort, get finished() { return finished; } };
}

// errorBody formats an error in the Anthropic envelope.
export function anthropicError(err) {
  const status = Number(err?.status) || 500;
  const type =
    status === 401 || status === 403
      ? "authentication_error"
      : status === 429
        ? "rate_limit_error"
        : status === 400 || status === 404 || status === 413
          ? "invalid_request_error"
          : status === 529
            ? "overloaded_error"
            : "api_error";
  return {
    status,
    body: {
      type: "error",
      error: {
        type,
        message: err?.message ? String(err.message) : String(err ?? "error"),
      },
    },
  };
}
