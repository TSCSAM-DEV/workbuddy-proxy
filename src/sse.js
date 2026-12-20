// src/sse.js — the Server-Sent Events converter between WorkBuddy and a client.
//
// WorkBuddy streams full delta objects on every chunk: empty content and
// refusal strings, null function_call/extra_fields and an empty tool_calls
// array. A standard OpenAI stream parser reads `tool_calls != null` as "a tool
// call started" and closes the open reasoning block, so one answer became one
// reasoning block per token. This module turns that stream into clean chunks:
//
//   - one block per kind (reasoning, text, tool call), opened once and kept on
//     one index until the output kind changes or the answer ends;
//   - one constant id, model and created stamp for every chunk of a response;
//   - no empty placeholders and no chunk that carries both reasoning and text;
//   - tool call arguments concatenated in order, one stable index per call id;
//   - <think>...</think> tags that upstream may send inside content are split
//     across chunk boundaries safely and routed to reasoning_content;
//   - exactly one finish_reason and exactly one [DONE] at the end, even when
//     upstream closes early, plus one usage block;
//   - small consecutive deltas of the same kind are merged over a short window
//     (30 ms by default) to spare the client one write per token.

import { randomBytes } from "node:crypto";

const DEFAULT_FLUSH_MS = Number(process.env.WB_STREAM_FLUSH_MS ?? 30);
const MAX_PENDING_CHARS = 16 * 1024;
const THINK_OPEN = "<think>";
const THINK_CLOSE = "</think>";

const hex = (n = 12) => randomBytes(n).toString("hex");

// sanitizeChunk drops the empty placeholders upstream sends on every chunk.
// It is kept exported for callers that only need the per-chunk cleanup.
export function sanitizeChunk(j) {
  if (!j || typeof j !== "object" || !Array.isArray(j.choices)) return j;
  for (const c of j.choices) {
    if (!c || typeof c !== "object") continue;
    if (c.finish_reason === "") c.finish_reason = null;
    const d = c.delta;
    if (!d || typeof d !== "object") continue;
    if (Array.isArray(d.tool_calls) && d.tool_calls.length === 0) delete d.tool_calls;
    if (d.content === "") delete d.content;
    if (d.reasoning_content === "") delete d.reasoning_content;
    if (d.reasoning === "") delete d.reasoning;
    if (d.refusal === "") delete d.refusal;
    if (d.extra_fields === null) delete d.extra_fields;
    if (
      d.function_call === null ||
      (d.function_call &&
        typeof d.function_call === "object" &&
        !d.function_call.name &&
        !d.function_call.arguments)
    ) {
      delete d.function_call;
    }
  }
  return j;
}

function errorInfo(err) {
  const status = Number(err?.status) || 0;
  const type =
    err?.type ||
    (status === 401 || status === 403
      ? "authentication_error"
      : status === 429
        ? "rate_limit_error"
        : status >= 400 && status < 500
          ? "invalid_request_error"
          : "server_error");
  return {
    message: err?.message ? String(err.message) : String(err ?? "upstream error"),
    type,
    param: null,
    code: err?.code ?? null,
  };
}

// errorEvent is the standard SSE error frame used when the response headers
// are already sent and the status line can no longer change.
export function errorEvent(err) {
  return `data: ${JSON.stringify({ error: errorInfo(err) })}\n\n`;
}

// createSseConverter returns a push parser for one upstream response.
//
//   feed(text)  parse incoming SSE text; may emit chunks now or on the flush
//               timer
//   end()       upstream closed: flush, add a missing finish and [DONE]
//   error(err)  upstream failed: flush what was received, then emit a
//               standard error frame and [DONE]
//   abort()     the client is gone: drop everything without writing
export function createSseConverter({
  flushMs = DEFAULT_FLUSH_MS,
  model = "",
  reasoningFormat = "field",
  emit = () => {},
  onUsage = () => {},
} = {}) {
  const asTag = reasoningFormat === "tag";
  let buf = "";
  let dataLines = [];
  let pending = null;
  let active = null; // "reasoning" | "text" | "tool"
  let locked = false; // first event emitted; identity fields are fixed now
  let began = false; // first frame carrying content: the answer itself has begun
  let arrived = false; // first frame carrying content has ARRIVED from upstream
  // how much of each kind has arrived, for whoever has to say why an answer
  // that was given up on looked the way it did
  const arrivedChars = { content: 0, reasoning: 0, tools: 0 };
  let id = "chatcmpl-" + hex(12);
  let modelId = String(model || "");
  let createdAt = 0;
  const defaultCreated = Math.floor(Date.now() / 1000);
  let object = "chat.completion.chunk";
  let roleSent = false;
  let finishSeen = false;
  let finishReason = null;
  let usage = null;
  let usageSent = false;
  let doneSent = false;
  let closed = false;
  let errored = false;
  let timer = null;
  let thinkBuf = "";
  let inThink = false;

  const toolsById = new Map();
  const toolsByIndex = new Map();
  let nextToolIndex = 0;
  let currentToolIndex = null;

  function emitEvent(j) {
    if (closed) return;
    locked = true;
    try {
      emit(`data: ${JSON.stringify(j)}\n\n`);
      // a bare role frame says the answer opened, not that it began: content
      // is what proves the service is generating
      const d = j?.choices?.[0]?.delta;
      if (d && (d.content || d.reasoning_content || d.tool_calls)) began = true;
    } catch {
      closed = true;
    }
  }

  function clearTimer() {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  }

  function schedule() {
    if (flushMs <= 0 || timer) return;
    timer = setTimeout(() => {
      timer = null;
      flushPending();
    }, flushMs);
    timer.unref?.();
  }

  function baseChunk(delta, finish = null) {
    return {
      id,
      object,
      created: createdAt || defaultCreated,
      model: modelId,
      choices: [{ index: 0, delta, logprobs: null, finish_reason: finish }],
      usage: null,
    };
  }

  function ensurePending() {
    if (!pending) pending = { role: "", reasoning: "", content: "", tools: new Map(), chars: 0 };
    return pending;
  }

  function flushPending() {
    clearTimer();
    if (!pending) return;
    const p = pending;
    pending = null;
    const delta = {};
    if (p.role && !roleSent) {
      delta.role = p.role;
      roleSent = true;
    }
    if (p.reasoning) delta.reasoning_content = p.reasoning;
    if (p.content) delta.content = p.content;
    if (p.tools.size) {
      const list = [];
      for (const [index, entry] of [...p.tools.entries()].sort((a, b) => a[0] - b[0])) {
        const out = { index };
        let touched = false;
        if (entry.id && !entry.emittedId) {
          out.id = entry.id;
          out.type = entry.type || "function";
          entry.emittedId = true;
          touched = true;
        } else if (entry.type && !entry.emittedType && !entry.emittedId) {
          out.type = entry.type;
          entry.emittedType = true;
          touched = true;
        }
        const fn = {};
        if (entry.name && !entry.emittedName) {
          fn.name = entry.name;
          entry.emittedName = true;
          touched = true;
        }
        const fresh = entry.args.slice(entry.emittedArgs);
        if (fresh) {
          fn.arguments = fresh;
          entry.emittedArgs = entry.args.length;
          touched = true;
        } else if (touched && !("arguments" in fn)) {
          fn.arguments = "";
        }
        if (touched) {
          out.function = fn;
          list.push(out);
        }
      }
      if (list.length) delta.tool_calls = list;
    }
    if (!Object.keys(delta).length) return;
    emitEvent(baseChunk(delta));
  }

  function pushReasoning(text) {
    if (!text) return;
    if (asTag) {
      // old harnesses read only content: the reasoning phase becomes one
      // <think>...</think> run in the text channel, with the same batching.
      const wrapped = (active === "reasoning" ? "" : THINK_OPEN) + text;
      if (active !== "reasoning") {
        flushPending();
        active = "reasoning";
      }
      const p = ensurePending();
      p.content += wrapped;
      p.chars += wrapped.length;
      if (p.chars >= MAX_PENDING_CHARS) flushPending();
      else schedule();
      return;
    }
    if (active !== "reasoning") {
      flushPending();
      active = "reasoning";
    }
    const p = ensurePending();
    p.reasoning += text;
    p.chars += text.length;
    if (p.chars >= MAX_PENDING_CHARS) flushPending();
    else schedule();
  }

  function pushText(text) {
    if (!text) return;
    if (active !== "text") {
      flushPending();
      if (asTag && active === "reasoning") {
        active = "text";
        const p = ensurePending();
        p.content += THINK_CLOSE;
        p.chars += THINK_CLOSE.length;
        if (p.chars >= MAX_PENDING_CHARS) flushPending();
      }
      active = "text";
    }
    const p = ensurePending();
    p.content += text;
    p.chars += text.length;
    if (p.chars >= MAX_PENDING_CHARS) flushPending();
    else schedule();
  }

  // A partial tag at the tail of a chunk must wait for the next chunk instead
  // of leaking half of "<think>" into the visible answer.
  function partialTagSuffix(s) {
    const tail = s.slice(-THINK_CLOSE.length).toLowerCase();
    for (const tag of [THINK_OPEN, THINK_CLOSE]) {
      for (let k = Math.min(tag.length - 1, tail.length); k >= 1; k--) {
        if (tail.endsWith(tag.slice(0, k))) return s.slice(-k);
      }
    }
    return "";
  }

  function emitRouted(text) {
    if (!text) return;
    if (inThink) pushReasoning(text);
    else pushText(text);
  }

  function routeContent(text) {
    thinkBuf += text;
    for (;;) {
      const lower = thinkBuf.toLowerCase();
      const open = lower.indexOf(THINK_OPEN);
      const close = lower.indexOf(THINK_CLOSE);
      let at = -1;
      let isOpen = false;
      if (open !== -1 && (close === -1 || open < close)) {
        at = open;
        isOpen = true;
      } else if (close !== -1) {
        at = close;
        isOpen = false;
      }
      if (at === -1) {
        const keep = partialTagSuffix(thinkBuf);
        const head = keep ? thinkBuf.slice(0, thinkBuf.length - keep.length) : thinkBuf;
        if (head) emitRouted(head);
        thinkBuf = keep;
        return;
      }
      if (at > 0) emitRouted(thinkBuf.slice(0, at));
      thinkBuf = thinkBuf.slice(at + (isOpen ? THINK_OPEN.length : THINK_CLOSE.length));
      inThink = isOpen;
    }
  }

  function flushThink() {
    if (!thinkBuf) return;
    const rest = thinkBuf;
    thinkBuf = "";
    emitRouted(rest);
  }

  function pushTool(tc) {
    if (!tc || typeof tc !== "object") return;
    const givenId = typeof tc.id === "string" && tc.id ? tc.id : "";
    let index;
    let fresh = false;
    if (givenId) {
      if (toolsById.has(givenId)) {
        index = toolsById.get(givenId);
      } else {
        index = nextToolIndex++;
        toolsById.set(givenId, index);
        toolsByIndex.set(index, {
          id: givenId,
          type: "",
          name: "",
          args: "",
          emittedId: false,
          emittedType: false,
          emittedName: false,
          emittedArgs: 0,
        });
        fresh = true;
      }
      currentToolIndex = index;
    } else {
      index = currentToolIndex ?? (Number.isInteger(tc.index) ? tc.index : 0);
      if (!toolsByIndex.has(index)) {
        toolsByIndex.set(index, {
          id: "call_" + hex(8),
          type: "function",
          name: "",
          args: "",
          emittedId: false,
          emittedType: false,
          emittedName: false,
          emittedArgs: 0,
        });
      }
    }
    const entry = toolsByIndex.get(index);
    if (givenId && !entry.id) entry.id = givenId;
    if (typeof tc.type === "string" && tc.type && !entry.type) entry.type = tc.type;
    const fn = tc.function && typeof tc.function === "object" ? tc.function : {};
    if (typeof fn.name === "string" && fn.name && !entry.name) entry.name = fn.name;
    if (typeof fn.arguments === "string" && fn.arguments) entry.args += fn.arguments;

    // A new call starts its own chunk so its id and name are not merged into
    // the previous call's argument chunk.
    if (fresh && pending && pending.tools.size) flushPending();
    if (active !== "tool") {
      flushPending();
      active = "tool";
    }
    const p = ensurePending();
    p.tools.set(index, entry);
    p.chars += (typeof fn.arguments === "string" ? fn.arguments.length : 0) + 8;
    if (p.chars >= MAX_PENDING_CHARS) flushPending();
    else schedule();
  }

  function emitFinish(fr) {
    finishSeen = true;
    finishReason = fr;
    const out = baseChunk({}, fr);
    if (usage && !usageSent) {
      out.usage = usage;
      usageSent = true;
    }
    emitEvent(out);
  }

  function emitUsageOnly() {
    if (!usage || usageSent) return;
    usageSent = true;
    emitEvent({
      id,
      object,
      created: createdAt || defaultCreated,
      model: modelId,
      choices: [],
      usage,
    });
  }

  function emitDone() {
    if (doneSent) return;
    doneSent = true;
    try {
      emit("data: [DONE]\n\n");
    } catch {
      closed = true;
    }
  }

  function closeTagIfOpen() {
    if (asTag && active === "reasoning") {
      const p = ensurePending();
      p.content += THINK_CLOSE;
      p.chars += THINK_CLOSE.length;
      active = "text";
    }
  }

  function handleFinish(fr, chunkUsage) {
    if (finishSeen) return;
    flushThink();
    closeTagIfOpen();
    flushPending();
    finishSeen = true;
    finishReason = fr;
    const out = baseChunk({}, fr);
    const u = chunkUsage || usage;
    if (u && !usageSent) {
      out.usage = u;
      usageSent = true;
    }
    emitEvent(out);
  }

  function handleChunk(j) {
    if (!locked) {
      if (j.id) id = String(j.id);
      // the request's model wins when the caller named one: the upstream echo
      // can be a different spelling (hy4-flash-free vs hy4flash-free)
      if (j.model && !model) modelId = String(j.model);
      if (j.created) createdAt = Number(j.created) || 0;
      if (j.object) object = String(j.object);
    }
    if (j.usage) {
      usage = j.usage;
      try {
        onUsage(j.usage);
      } catch {}
    }
    const choices = Array.isArray(j.choices) ? j.choices : [];
    if (!choices.length) {
      if (finishSeen) emitUsageOnly();
      return;
    }
    const c = choices[0];
    if (!c || typeof c !== "object") return;
    const d = c.delta && typeof c.delta === "object" ? c.delta : {};
    const role = typeof d.role === "string" ? d.role : "";

    let reasoning = "";
    if (typeof d.reasoning_content === "string") reasoning += d.reasoning_content;
    if (typeof d.reasoning === "string" && d.reasoning !== d.reasoning_content) reasoning += d.reasoning;
    if (reasoning) pushReasoning(reasoning);

    const hasContent = typeof d.content === "string" && d.content.length > 0;
    if (hasContent) routeContent(d.content);

    const toolList = Array.isArray(d.tool_calls) && d.tool_calls.length ? d.tool_calls : null;
    if (toolList) for (const tc of toolList) pushTool(tc);

    arrivedChars.reasoning += reasoning.length;
    arrivedChars.content += hasContent ? d.content.length : 0;
    arrivedChars.tools += toolList ? toolList.length : 0;

    // The service has begun to answer with the first frame that carried
    // anything — a reasoning token as much as a word of text or a tool call.
    // This is about what ARRIVED: text can sit in the pending buffer for a
    // while (an open <think> block, a batched flush), and `emitted` stays
    // false until it is handed on. Keep-alive lines and a bare role frame
    // carry nothing and do not count.
    if (reasoning || hasContent || toolList) arrived = true;

    if (role && !roleSent) {
      if (!reasoning && !hasContent && !toolList) {
        flushPending();
        roleSent = true;
        emitEvent(baseChunk({ role }));
      } else {
        ensurePending().role = role;
      }
    }

    const fr = typeof c.finish_reason === "string" && c.finish_reason ? c.finish_reason : "";
    if (fr) handleFinish(fr, j.usage);
  }

  function handleData(data) {
    const s = String(data || "").trim();
    if (!s || closed) return;
    if (s === "[DONE]") {
      flushThink();
      flushPending();
      if (!finishSeen) {
        emitFinish(active === "tool" ? "tool_calls" : "stop");
      }
      emitUsageOnly();
      emitDone();
      return;
    }
    let j;
    try {
      j = JSON.parse(s);
    } catch {
      return; // a malformed frame must not reach the client as broken JSON
    }
    if (!j || typeof j !== "object") return;
    if (j.error && !Array.isArray(j.choices)) {
      const err = new Error(j.error.message || "upstream error");
      err.type = j.error.type;
      err.code = j.error.code ?? null;
      err.status = Number(j.error.status) || 502;
      fail(err);
      return;
    }
    handleChunk(j);
  }

  function processLine(line) {
    if (line === "") {
      if (dataLines.length) {
        const data = dataLines.join("\n");
        dataLines = [];
        handleData(data);
      }
      return;
    }
    if (line.startsWith(":")) return; // comment / heartbeat
    if (line.startsWith("data:")) {
      let d = line.slice(5);
      if (d.startsWith(" ")) d = d.slice(1);
      dataLines.push(d);
    }
    // event:, id:, retry: carry no payload this proxy needs
  }

  function fail(err) {
    if (closed || errored) return;
    errored = true;
    flushThink();
    flushPending();
    if (!closed) {
      try {
        emit(errorEvent(err));
      } catch {
        closed = true;
      }
      emitDone();
    }
    closed = true;
    clearTimer();
  }

  function feed(text) {
    if (closed || !text) return;
    buf += text;
    let at;
    while ((at = buf.indexOf("\n")) !== -1) {
      let line = buf.slice(0, at);
      buf = buf.slice(at + 1);
      if (line.endsWith("\r")) line = line.slice(0, -1);
      processLine(line);
      if (closed) return;
    }
    if (flushMs <= 0) flushPending();
  }

  function end() {
    if (closed) return;
    if (buf) {
      let line = buf;
      buf = "";
      if (line.endsWith("\r")) line = line.slice(0, -1);
      processLine(line);
    }
    if (dataLines.length) {
      const data = dataLines.join("\n");
      dataLines = [];
      handleData(data);
    }
    if (closed) return;
    flushThink();
    closeTagIfOpen();
    flushPending();
    if (!finishSeen) emitFinish(active === "tool" ? "tool_calls" : "stop");
    emitUsageOnly();
    emitDone();
    closed = true;
    clearTimer();
  }

  function abort() {
    closed = true;
    clearTimer();
    pending = null;
    dataLines = [];
    buf = "";
  }

  return {
    feed,
    end,
    error: fail,
    abort,
    get usage() {
      return usage;
    },
    get finished() {
      return closed;
    },
    // true once a frame carrying content has been handed to the client: the
    // service is generating, and from here on a second attempt could not be
    // spliced onto this one either
    get emitted() {
      return began;
    },
    // true once a frame carrying content has arrived from upstream, whether or
    // not it has been handed on yet: the service is generating
    get arrived() {
      return arrived;
    },
    get counts() {
      return arrivedChars;
    },
    get finishReason() {
      return finishReason;
    },
  };
}
