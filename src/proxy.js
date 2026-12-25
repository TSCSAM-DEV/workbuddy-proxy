// src/proxy.js — OpenAI-compatible surface over WorkBuddy AI's chat API.

import { createHash, randomBytes } from "node:crypto";
import { createSseConverter, errorEvent, sanitizeChunk } from "./sse.js";
import { SITE, WBError, domainOf, enterpriseHeaders } from "./auth.js";
import { refreshCredits, spendCredits } from "./credits.js";
import { runWithFallback, orderedAccounts, outFor, persist, chargeMode } from "./pool.js";
export { sanitizeChunk, errorEvent } from "./sse.js";
import {
  setPairs,
  setPromotions,
  fallbackChain,
  noteUsage,
  noteSuccess,
  isGoneError,
  isQuotaError,
  isCreditError,
  isFreeModel,
  resetOf,
} from "./quota.js";

const OPENAI_SDK = "6.25.0";
const NODE = "v22.21.1";
const SDK_OS = { darwin: "MacOS", win32: "Windows", linux: "Linux", freebsd: "FreeBSD", openbsd: "OpenBSD", android: "Android" };
const SDK_ARCH = { x64: "x64", arm64: "arm64", arm: "arm", ia32: "x32", x32: "x32" };

const chatUrl = () => SITE.endpoint + "/v2/chat/completions";
const hex = (n = 16) => randomBytes(n).toString("hex");

// WorkBuddy's chat API expects a system prompt in the first slot. Clients that
// open with a user message get this one prepended.
const DEFAULT_SYSTEM = "You are a helpful assistant.";

// WorkBuddy advertises a 1M context window, but error 11115's message
// "100001 tokens > 100000 maximum" has an unrelated, misleading threshold.
// Live probes found the same 4.3 MB payload can pass at 978 502 actual tokens
// when max_tokens is 1000, while a multi-message history can fail even at 1000
// yet pass at 8192 depending on message boundaries and repeated text. There is
// no safe token estimate based on character count alone.
//
// Keep a model-limit-based cap for requests whose estimated prompt + output
// would exceed that model's advertised context, then use one evidence-based
// retry at 8192 only after an actual 11115. All other requests and errors are
// unchanged; 11115 does not cool accounts. Disable this behavior with
// WB_AUTO_OUTPUT=0, or set a different retry cap with WB_RESCUE_MAX_TOKENS.
const AUTO_OUTPUT = process.env.WB_AUTO_OUTPUT !== "0";
const RESCUE_MAX_TOKENS = Number(process.env.WB_RESCUE_MAX_TOKENS ?? 8192);
const OUTPUT_MARGIN = 4096;
const MIN_OUT_TOKENS = 512;
const BYTES_PER_TOKEN = 4.4;
const MODELS_READY_MS = Number(process.env.WB_MODELS_READY_MS ?? 30000);

// countPromptTokens returns a byte-based proxy for prompt size, not a tokenizer.
// It is used only for a conservative output cap on a single large message.
export function countPromptTokens(body) {
  let bytes = 0;
  for (const m of Array.isArray(body?.messages) ? body.messages : []) {
    const content = typeof m?.content === "string" ? m.content : textOf(m?.content);
    bytes += Buffer.byteLength(JSON.stringify({ ...m, content }));
  }
  if (Array.isArray(body?.tools)) bytes += Buffer.byteLength(JSON.stringify(body.tools));
  return Math.ceil(bytes / BYTES_PER_TOKEN);
}

function modelLimits(model) {
  const live = modelsCache?.models?.find((m) => m.id === model);
  if (live && Number(live.context) > 0) {
    return { context: Number(live.context), output: Number(live.output) || 0 };
  }
  const fallback = FALLBACK_MODELS.find(([id]) => id === model);
  return fallback ? { context: fallback[2], output: fallback[3] } : null;
}

// fitOutput preserves every request that fits the reported model limits. For a
// large prompt that would overflow, it reduces only the output reservation. The
// estimate is based on the live observed bytes/token ratio; if a multi-message
// prompt tokenizes differently, the 11115 one-retry path below remains the
// fallback instead of applying a speculative fixed 100k limit.
function fitOutput(b) {
  if (!AUTO_OUTPUT) return;
  const limits = modelLimits(b.model);
  if (!limits?.context) return;
  const prompt = countPromptTokens(b);
  if (!prompt) return;

  const asked = Number(b.max_tokens);
  const reserve = Number.isFinite(asked) && asked > 0 ? asked : 0;
  const outputLimit = Number(limits.output) || 0;
  const requestedOutput = reserve || outputLimit;
  if (!reserve && !outputLimit) return;
  if (requestedOutput > 0 && prompt + requestedOutput <= limits.context - OUTPUT_MARGIN) return;

  const room = limits.context - prompt - OUTPUT_MARGIN;
  if (room < MIN_OUT_TOKENS) return;
  b.max_tokens = room;
}

// tooLongRescue returns a copy with the smallest output cap proven to rescue a
// refused large prompt. A caller who already asked for that amount or less has
// no cap to reduce, so retrying cannot help.
export function tooLongRescue(body) {
  if (!AUTO_OUTPUT) return null;
  const asked = Number(body?.max_tokens);
  if (Number.isFinite(asked) && asked > 0 && asked <= RESCUE_MAX_TOKENS) return null;
  return { ...body, max_tokens: RESCUE_MAX_TOKENS };
}

// isTooLongError identifies WorkBuddy's prompt-plus-output length refusal.
export function isTooLongError(e) {
  if (!e || Number(e.status) !== 400) return false;
  if (Number(e.code) === 11115) return true;
  return /prompt is too long/i.test(String(e.message || ""));
}

// ---------------------------------------------------------------------------
// headers
// ---------------------------------------------------------------------------

function baseHeaders(a) {
  const h = new Headers();
  h.set("Authorization", "Bearer " + a.access);
  h.set("X-User-Id", a.uid ?? "");
  h.set("X-Domain", domainOf(a));
  h.set("X-Product", "SaaS");
  h.set("X-IDE-Type", "WorkBuddy");
  h.set("User-Agent", `WorkBuddy/${SITE.app} ${SITE.appName}/${SITE.app} CLI/${SITE.cli}`);
  h.set("X-Requested-With", "XMLHttpRequest");
  h.set("X-Agent-Intent", "craft");
  h.set("X-Agent-Purpose", "conversation");
  h.set("X-IDE-Name", "WorkBuddy");
  h.set("X-IDE-Version", SITE.app);
  for (const [k, v] of Object.entries(enterpriseHeaders(a))) h.set(k, v);
  return h;
}

function chatHeaders(a, ids) {
  const h = baseHeaders(a);
  h.set("Content-Type", "application/json");
  h.set("Accept", "application/json");
  h.set("X-Agent-Type", "main");
  h.set("X-Agent-Runtime", SITE.runtime);
  h.set("X-Stainless-Retry-Count", "0");
  h.set("X-Stainless-Timeout", "1200");
  h.set("X-Stainless-Lang", "js");
  h.set("X-Stainless-Package-Version", OPENAI_SDK);
  h.set("X-Stainless-OS", SDK_OS[process.platform] ?? `Other:${process.platform}`);
  h.set("X-Stainless-Arch", SDK_ARCH[process.arch] ?? `other:${process.arch}`);
  h.set("X-Stainless-Runtime", "node");
  h.set("X-Stainless-Runtime-Version", NODE);
  if (ids) {
    h.set("X-Conversation-ID", ids.conversation);
    h.set("X-Conversation-Request-ID", ids.turn);
    h.set("X-Conversation-Message-ID", ids.message);
    h.set("X-Request-ID", ids.message);
  }
  return h;
}

// ---------------------------------------------------------------------------
// conversation identity
// ---------------------------------------------------------------------------

const SALT = "workbuddy-proxy";

function idFor(kind, parts) {
  const h = createHash("sha256").update(`${SALT}|${kind}|`);
  for (const p of parts) h.update(String(p));
  return h.digest("hex").slice(0, 32);
}

export function textOf(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((p) => (typeof p === "string" ? p : p?.type === "text" ? p.text ?? "" : p?.type ? `<${p.type}>` : ""))
    .join("");
}

// imageOf returns one browser-viewable image URL from a content part, or ""
// when the part is not an image or carries no usable source. WorkBuddy's chat
// API is OpenAI-compatible and takes the part as {type:"image_url",
// image_url:{url}}; a harness that sends the source as a bare data URL or as
// an Anthropic-style {type:"image", source:{...}} block is normalised to it.
export function imageOf(part) {
  if (!part || typeof part !== "object") return "";
  let url = "";
  if (part.type === "image_url") {
    url = typeof part.image_url === "string" ? part.image_url : part.image_url?.url || "";
  } else if (part.type === "image" || part.type === "input_image") {
    url = part.image_url?.url ?? part.image_url ?? part.url ?? "";
    const src = part.source;
    if (!url && src && typeof src === "object" && src.type === "base64" && src.media_type && src.data) {
      url = `data:${src.media_type};base64,${src.data}`;
    }
  }
  if (typeof url !== "string") return "";
  url = url.trim();
  if (!url) return "";
  // only what the upstream fetches or decodes itself: an http(s) URL or an
  // inline data URL. Anything else (file paths, javascript:, blank) would be
  // refused by the upstream parser or is not an image.
  if (/^https?:\/\//i.test(url) || /^data:image\/[a-z0-9.+-]+;base64,[a-z0-9+/=\s]+$/i.test(url)) return url;
  return "";
}

// contentOf turns a message's content into the form WorkBuddy accepts: a
// plain string when there is nothing but text, or the OpenAI-style parts array
// when an image part is present, so the model actually receives the image.
// Non-image parts are still flattened to text (see textOf).
export function contentOf(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts = [];
  for (const p of content) {
    if (typeof p === "string") {
      if (p) parts.push({ type: "text", text: p });
      continue;
    }
    if (!p || typeof p !== "object") continue;
    if (p.type === "text") {
      if (p.text) parts.push({ type: "text", text: String(p.text) });
      continue;
    }
    const url = imageOf(p);
    if (url) {
      parts.push({ type: "image_url", image_url: { url } });
      continue;
    }
    if (p.type === "image" || p.type === "image_url" || p.type === "input_image") continue; // an image without a usable source is dropped, not turned into text
    parts.push({ type: "text", text: `<${p.type}>` });
  }
  if (!parts.some((p) => p.type === "image_url")) return parts.map((p) => p.text).join("");
  return parts;
}

function conversationParts(body) {
  const given =
    body?.conversation_id ||
    body?.metadata?.conversation_id ||
    (typeof body?.user === "string" && body.user.trim() ? body.user.trim() : "");
  if (given) return ["conversation:", String(given)];
  const msgs = Array.isArray(body?.messages) ? body.messages : [];
  for (const m of msgs) {
    if (m?.role !== "user") continue;
    const t = textOf(m.content);
    if (t) return ["first:", t.slice(0, 4000)];
  }
  return [];
}

function turnParts(body) {
  const msgs = Array.isArray(body?.messages) ? body.messages : [];
  for (let i = msgs.length - 1; i >= 0; i--) {
    if (msgs[i]?.role !== "user") continue;
    const t = textOf(msgs[i].content);
    if (t) return [`u${i}:`, t.slice(0, 4000)];
  }
  return [];
}

function idsFor(body, who = "") {
  const conv = conversationParts(body);
  const turn = turnParts(body);
  const own = (kind, parts) => (who ? idFor(kind, [`account:${who}|`, ...parts]) : idFor(kind, parts));
  return {
    conversation: conv.length ? own("conversation", conv) : "",
    turn: turn.length ? own("turn", [...conv, "|", ...turn]) : hex(),
    message: hex(),
  };
}

// ---------------------------------------------------------------------------
// body rewriting
// ---------------------------------------------------------------------------

// toolChoiceOf rewrites tool_choice into the only form WorkBuddy accepts.
//
// The OpenAI surface allows an object — {type:"function", function:{name}} — to
// force one named tool. WorkBuddy's request parser types that field as a plain
// string and answers code 11101 ("cannot unmarshal object into Go struct field
// Request.tool_choice") when it gets an object. A named tool is expressed
// upstream by dropping the other tools and leaving "auto": with one function
// declared, auto is the same request. "none" is expressed by sending no tools
// at all, which is also what the model then sees.
function toolChoiceOf(b) {
  const choice = b.tool_choice;
  if (choice === undefined || choice === null) return;

  if (typeof choice === "object") {
    const name = choice?.function?.name ?? choice?.name ?? "";
    if (name && Array.isArray(b.tools)) {
      const only = b.tools.filter((t) => t?.function?.name === name);
      if (only.length) {
        b.tools = only;
        b.tool_choice = "auto";
        return;
      }
    }
    // an object that names no known tool is the same as no preference
    b.tool_choice = "auto";
    return;
  }

  if (choice === "none") {
    delete b.tools;
    delete b.tool_choice;
    return;
  }
  if (choice === "required") {
    // upstream has no "must call" mode; auto over the declared tools is the
    // closest thing it understands
    b.tool_choice = "auto";
  }
}

// countPromptTokens is defined with the output-budget guard above normalizeBody.

// normalizeBody rewrites a request into the shape WorkBuddy accepts, without
// changing what the caller asked for. Everything the upstream does not
// understand is dropped here rather than being sent and rejected.
// Fields the proxy understands or forwards. Anything else a harness adds
// (store, metadata, parallel_tool_calls, reasoning_effort, stream_options, …)
// is dropped here instead of being sent upstream where a strict parser could
// refuse the whole request with 400.
const KNOWN_FIELDS = new Set([
  "model", "messages", "tools", "tool_choice", "max_tokens", "temperature",
  "top_p", "stop", "stream", "stream_options", "presence_penalty",
  "frequency_penalty", "seed", "response_format", "user", "conversation_id",
  "metadata", "functions", "function_call", "max_completion_tokens",
  "max_output_tokens", "reasoning_effort", "n", "logprobs", "top_logprobs",
]);

export function normalizeBody(body) {
  const b = {};
  for (const k of Object.keys(body ?? {})) {
    if (KNOWN_FIELDS.has(k)) b[k] = body[k];
  }
  if (b.max_completion_tokens !== undefined) {
    if (b.max_tokens === undefined) b.max_tokens = b.max_completion_tokens;
    delete b.max_completion_tokens;
  }
  // Some harnesses send the budget under the Responses API name.
  if (b.max_output_tokens !== undefined) {
    if (b.max_tokens === undefined) b.max_tokens = b.max_output_tokens;
    delete b.max_output_tokens;
  }
  // reasoning_effort is an OpenAI reasoning knob; the model list already knows
  // which models think, so the value is dropped rather than sent and refused.
  if (b.reasoning_effort !== undefined) delete b.reasoning_effort;

  if (Array.isArray(b.messages)) {
    const mapped = b.messages.map((m) => {
      let msg = m;
      if (msg?.role === "developer") msg = { ...msg, role: "system" };
      // Content is flattened to a string for every role, because WorkBuddy's
      // parser expects text and a harness may send the array form on any role.
      // A message carrying an image keeps the OpenAI parts shape instead: the
      // upstream is OpenAI-compatible and reads image_url parts, so the model
      // can see them; flattening would replace the image with "<image_url>".
      if (msg && msg.content !== undefined && typeof msg.content !== "string") {
        msg = { ...msg, content: contentOf(msg.content) };
      }
      // a tool result must carry the id of the call it answers
      if (msg?.role === "tool" && !msg.tool_call_id && msg.name) {
        msg = { ...msg, tool_call_id: String(msg.name) };
      }
      return msg;
    });

    // Consecutive messages of the same role are merged: some upstream parsers
    // expect strictly alternating turns, and merging changes nothing the model
    // sees. Tool messages keep their own identity and are never merged.
    const merged = [];
    for (const msg of mapped) {
      const prev = merged[merged.length - 1];
      if (
        prev &&
        prev.role === msg.role &&
        msg.role !== "tool" &&
        typeof prev.content === "string" &&
        typeof msg.content === "string" &&
        !msg.tool_calls &&
        !prev.tool_calls
      ) {
        merged[merged.length - 1] = { ...prev, content: prev.content ? prev.content + "\n\n" + msg.content : msg.content };
        continue;
      }
      merged.push(msg);
    }
    // A message that kept its parts is one image turn between text turns of
    // the same role (a harness splits a user turn around an attachment). The
    // parts are concatenated in order into one array, so the merge rule above
    // still holds for the messages around an image.
    const joined = [];
    for (const msg of merged) {
      const prev = joined[joined.length - 1];
      const bothArrays = Array.isArray(prev?.content) && Array.isArray(msg?.content);
      const oneArray = Array.isArray(prev?.content) !== Array.isArray(msg?.content);
      if (prev && (bothArrays || oneArray) && prev.role === msg.role && msg.role !== "tool" && !msg.tool_calls && !prev.tool_calls) {
        const toParts = (c) => (Array.isArray(c) ? c : c ? [{ type: "text", text: String(c) }] : []);
        joined[joined.length - 1] = { ...prev, content: [...toParts(prev.content), ...toParts(msg.content)] };
        continue;
      }
      joined.push(msg);
    }
    b.messages = joined;

    // WorkBuddy refuses a conversation whose first message is not a system
    // prompt (code 11128), so lead with one when the client did not.
    if (b.messages[0]?.role !== "system") {
      b.messages = [{ role: "system", content: DEFAULT_SYSTEM }, ...b.messages];
    }
  }

  toolChoiceOf(b);

  // WorkBuddy always answers one choice; a client asking for more would get a
  // silently shorter answer, so the count is dropped rather than promised.
  if (b.n !== undefined) delete b.n;
  // these are accepted but not honoured upstream; leaving them in would make a
  // client believe it got deterministic sampling or token-level scores
  if (b.logprobs !== undefined) delete b.logprobs;
  if (b.top_logprobs !== undefined) delete b.top_logprobs;

  // WorkBuddy refuses a non-streamed chat, so the upstream call is always
  // streamed; the proxy decides whether to hand the stream to the caller.
  b.stream = true;
  if (b.stream_options === undefined) b.stream_options = { include_usage: true };

  fitOutput(b);
  return b;
}

// reasoningFormat reads the requested reasoning shape: the REASONING_FORMAT
// environment variable (field | tag, default field) and a per-request
// ":think-tag" model suffix, which wins when present. A suffix is stripped
// before the model id reaches upstream.
export function reasoningFormat(model = "", env = process.env) {
  const suffix = String(model).endsWith(":think-tag");
  const id = suffix ? String(model).slice(0, -":think-tag".length) : String(model);
  const envFmt = String(env.REASONING_FORMAT || "field").toLowerCase();
  const format = suffix || envFmt === "tag" ? "tag" : "field";
  return { model: id, format };
}

// ---------------------------------------------------------------------------
// models
// ---------------------------------------------------------------------------

// FALLBACK_MODELS mirrors the free plan's catalog, used only when /v3/config
// cannot be read. [id, name, context, max out, images, reasoning]
const FALLBACK_MODELS = [
  ["auto", "Auto", 176000, 24000, true, false],
  ["max-model", "Max", 272000, 72000, true, true],
  ["hy4std", "Hy4", 960000, 64000, true, true],
  ["hy4flash", "Hy4 flash", 960000, 64000, true, true],
  ["hy4flash-free", "Hy4 flash (free)", 960000, 64000, true, true],
  ["deepseek-v4.1-flash", "Deepseek-V4.1-Flash", 1000000, 393216, true, true],
  ["deepseek-v4.1-flash-sg", "Deepseek-V4.1-Flash SG", 1000000, 128000, true, true],
  ["gpt-6.2-astra", "GPT-6.2-Astra", 1000000, 128000, true, true],
  ["gpt-6-astra", "GPT-6-Astra", 1000000, 128000, true, true],
  ["gpt-6.2-sol", "GPT-6.2-Sol", 1000000, 128000, true, true],
  ["gpt-6.1-sol", "GPT-6.1-Sol", 1000000, 128000, true, true],
  ["gpt-6-sol", "GPT-6-Sol", 1000000, 128000, true, true],
  ["gpt-6.1-terra", "GPT-6.1-Terra", 1000000, 128000, true, true],
  ["gpt-6-luna", "GPT-6-Luna", 1000000, 128000, true, true],
  ["gpt-5.6-sol", "GPT-5.6-Sol", 1000000, 128000, true, true],
  ["gpt-5.6-terra", "GPT-5.6-Terra", 1000000, 128000, true, true],
  ["gpt-5.6-luna", "GPT-5.6-Luna", 1000000, 128000, true, true],
  ["grok-4.7", "Grok-4.7", 500000, 128000, true, true],
  ["gemini-3.8-flash", "Gemini-3.8-Flash", 1000000, 65536, true, true],
  ["gemini-4-hydrogen", "Gemini-4-Hydrogen", 1000000, 65536, true, true],
  ["gemini-4-argon", "Gemini-4-Argon", 1000000, 65536, true, true],
  ["glm-5.4", "GLM-5.4", 1000000, 32768, true, true],
  ["glm-5.3", "GLM-5.3", 1000000, 64000, true, true],
  ["glm-5.3-flash", "GLM-5.3-Flash", 1000000, 131072, true, true],
  ["kimi-k3.1-pro", "Kimi-K3.1-Pro", 1000000, 32000, true, true],
  ["kimi-k3.1-pro-highspeed", "Kimi-K3.1-Pro-Highspeed", 1000000, 32000, true, true],
  ["kimi-k3", "Kimi-K3", 1000000, 32000, true, true],
  ["step-5", "Step-5", 1000000, 64000, true, true],
  ["minimax-m3.1-flash", "MiniMax-M3.1-Flash", 1000000, 128000, true, true],
];

let modelsCache = { at: 0, models: null };

// listModels reads the signed-in plan's own model list from /v3/config, and
// falls back to the built-in table when that cannot be read.
export async function listModels({ ttlMs = 5 * 60 * 1000, force = false } = {}) {
  if (!force && modelsCache.models && Date.now() - modelsCache.at < ttlMs) return modelsCache.models;

  let models = null;
  try {
    const { result } = await runWithFallback(async (a) => {
      const h = baseHeaders(a);
      h.set("Accept", "application/json");
      const res = await fetch(SITE.endpoint + "/v3/config", { headers: h, signal: AbortSignal.timeout(15000) });
      if (!res.ok) throw new WBError(`config: HTTP ${res.status}`, 0, res.status, true);
      const env = await res.json().catch(() => ({}));
      if (env.code) throw new WBError(`config: ${env.msg || "error"} (${env.code})`, env.code, res.status, true);
      return env.data ?? {};
    });

    const cfg = result ?? {};
    // the plan's own free/paid twin table decides which models may stand in for
    // each other when one runs out
    setPairs(cfg.productFeaturesConfig?.ModelRateLimitCap?.lines);
    // and its promotion schedule decides which models cost no credits right now
    setPromotions(cfg.modelPromotions);
    const byId = new Map((cfg.models ?? []).filter((m) => m?.id).map((m) => [m.id, m]));
    const out = [];
    const seen = new Set();
    const add = (id) => {
      if (seen.has(id)) return;
      seen.add(id);
      const d = byId.get(id);
      out.push({
        id,
        name: d?.name || id,
        context: d?.maxInputTokens ?? 0,
        output: d?.maxOutputTokens ?? 0,
        images: d?.supportsImages === true,
        reasoning: !!d?.supportsReasoning,
        free: /-free$/.test(id),
      });
    };
    for (const agent of cfg.agents ?? []) {
      if (agent?.name !== "cli") continue;
      for (const id of agent.models ?? []) add(id);
    }
    for (const d of cfg.models ?? []) {
      if (typeof d?.id === "string" && d.id.startsWith("custom:")) add(d.id);
    }
    if (out.length) models = out;
  } catch {
    models = null;
  }

  if (!models) {
    models = FALLBACK_MODELS.map(([id, name, context, output, images, reasoning]) => ({
      id,
      name,
      context,
      output,
      images,
      reasoning,
      free: /-free$/.test(id),
    }));
  }

  modelsCache = { at: Date.now(), models };
  return models;
}

export function invalidateModels() {
  modelsCache = { at: 0, models: null };
}

export function openaiModelList(models) {
  return {
    object: "list",
    data: models.map((m) => ({
      id: m.id,
      object: "model",
      created: 0,
      owned_by: "workbuddy",
    })),
  };
}

// ---------------------------------------------------------------------------
// chat
// ---------------------------------------------------------------------------

// Cost control: a model with an empty bucket can be served by its free/paid
// twin from the site's own ModelRateLimitCap table. Set WB_TWIN=0 to keep every
// request on exactly the model the client named.
const TWIN_ENABLED = process.env.WB_TWIN !== "0";
// When every account is out for a model but capacity returns within this many
// milliseconds, one request waits for it instead of failing.
const WAIT_MAX_MS = Number(process.env.WB_WAIT_MAX ?? 15000);
// How long an upstream connection may stay silent before the first byte of the
// answer. This is not a network timeout: a project-sized prompt has to be read
// and prefilled before the service emits anything, and that legitimately takes
// minutes. A flat short budget mistook slow reading for a dead socket, and on a
// heavy request it killed the attempt, moved to the next account, killed that
// one too, and rested the whole pool — which is why a big project could not get
// an answer while a one-line chat worked.
const FIRST_BYTE_MIN_MS = Number(process.env.WB_FIRST_BYTE_MS ?? 30000);
const FIRST_BYTE_MAX_MS = Number(process.env.WB_FIRST_BYTE_MAX_MS ?? 180000);

// The service spends roughly a second of prefill per few kilobytes of prompt, so
// the budget grows with the work the request actually contains: a short chat
// waits half a minute, a project context waits minutes. The cap keeps a truly
// dead socket from holding the caller forever. Of 2 600 measured answers the
// slowest first frame took 173 s, so none of them was ever cut.
function firstByteBudget(body) {
  const size = Buffer.byteLength(JSON.stringify(body?.messages ?? ""));
  return Math.min(FIRST_BYTE_MAX_MS, FIRST_BYTE_MIN_MS + Math.round(size / 4096) * 1000);
}

// The whole chain — every model, every account, every reopened attempt — shares
// one ceiling, so a request that cannot be served fails in bounded time instead
// of spending a full budget on each of a dozen combinations.
//
// 5 minutes is not an arbitrary choice: it is the request timeout of the
// harness this proxy serves — ZCode gives every model request 300 s and cuts
// the connection when it fires. Of 26 failed compactions, 17 ended at exactly
// 300.7–307 s: the proxy was still waiting for the service, and the harness's
// timer, not the proxy's, ended the request. So every budget here is drawn from
// this one and stays inside it: a request the proxy ends a little earlier is
// retried by the harness, and one the harness cuts is simply lost.
export const CHAIN_MAX_MS = Number(process.env.WB_CHAIN_MAX_MS ?? 5 * 60 * 1000);

// How long an answer that has already begun may stay silent before the attempt
// is given up. The service sometimes accepts a request, streams part of it and
// then never sends another byte: no error, no close, nothing. The socket looked
// alive from here, so the proxy held it open forever, and a client's own idle
// timer — ZCode's is ten minutes and counts model events, not keep-alive
// comments — was the only thing that ended it. A model generating text sends a
// frame many times a second; the longest healthy pause seen in 2 600 measured
// answers was 93 s, and this is 120.
const STREAM_IDLE_MS = Number(process.env.WB_STREAM_IDLE_MS ?? 120000);

// A stalled attempt is opened again at most this many times when nothing has
// reached the caller yet.
const STALL_RETRIES = Number(process.env.WB_STALL_RETRIES ?? 1);

const abortError = () => {
  const e = new Error("request cancelled");
  e.name = "AbortError";
  return e;
};

// isBodyCut answers whether an error is the upstream connection ending in the
// middle of the answer: the service closed the socket, or the network dropped
// it, after the headers were sent. Node reports this as a bare TypeError
// ("terminated", or "fetch failed" with UND_ERR_SOCKET / UND_ERR_CLOSED under
// .cause), which matched none of the transport patterns, so it reached the
// caller as a final error instead of reopening a request that had delivered
// nothing yet.
function isBodyCut(e) {
  if (!e || e.name === "AbortError" || e?.stalled) return false;
  if (/^terminated$/i.test(String(e.message || "").trim())) return true;
  for (let cur = e, depth = 0; cur && depth < 5; cur = cur.cause, depth++) {
    if (cur.code === "UND_ERR_SOCKET" || cur.code === "UND_ERR_CLOSED") return true;
  }
  return false;
}

// stallError reports a silence the proxy measured itself. `stalled` marks it as
// a fault of the moment rather than of the request: a caller that has passed
// nothing on yet may simply open the request again.
function stallError(ms, phase) {
  const e = new WBError(
    `WorkBuddy stopped answering: no data for ${Math.round(ms / 1000)} s ${phase}`,
    "stream_stalled",
    504,
    true,
  );
  e.stalled = true;
  return e;
}

// cutError is a connection that ended mid-answer, in the shape a caller can
// act on: a 502 marked `stalled`, so it is reopened like a measured silence.
function cutError(cause) {
  const e = new WBError("WorkBuddy closed the connection while answering", "stream_stalled", 502, true);
  e.stalled = true;
  e.cause = cause;
  return e;
}

// withStallRetry answers a request through `open` and `read`. When the upstream
// falls silent and `canRetry` says the caller has seen nothing of this attempt,
// the request is opened once more instead of being failed: a stalled generation
// is the service's bad moment, and the same request usually answers at once.
// Once anything has been handed to the caller, a second attempt could not be
// spliced onto it, so the stall is passed on as an error. Each attempt gets its
// own deadline: an equal share of the time left, so that one more attempt still
// fits after it — a retry that starts with nothing left of the harness's window
// would be cut by the harness, not answered.
export async function withStallRetry(
  open,
  read,
  { canRetry = () => true, deadline, signal, max = STALL_RETRIES } = {},
) {
  for (let tries = 0; ; tries += 1) {
    const left = deadline ? deadline - Date.now() : Infinity;
    const after = Math.max(1, max - tries + 1);
    const until = Number.isFinite(left) ? Date.now() + left / after : undefined;
    const handle = await open(until);
    try {
      return await read(handle);
    } catch (e) {
      const rest = deadline ? deadline - Date.now() : Infinity;
      if (!e?.stalled || tries >= max || rest <= 0 || signal?.aborted || !canRetry()) throw e;
    }
  }
}

// sleep waits, but a client cancel ends the wait at once instead of holding the
// request (and its upstream slot) for the rest of the interval.
const sleep = (ms, signal) =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortError());
    let timer = null;
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError());
    };
    timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });

function parseError(text, res) {
  let msg = String(text || "").slice(0, 400);
  let code = 0;
  let resetAt = 0;
  try {
    const env = JSON.parse(text);
    code = Number.parseInt(env.code, 10) || 0;
    // displayMsg is the sentence the service writes for a person ("Your
    // account has been restricted due to unusual activity"); prefer it over
    // the terse internal msg ("request illegal")
    const friendly = env.displayMsg?.en || env.displayMsg?.[Object.keys(env.displayMsg ?? {})[0]];
    msg = friendly || env.msg || env.message || env.error?.message || msg;
    resetAt = Number(env.resetAt) || 0;
  } catch {}
  const err = new WBError(
    `WorkBuddy: ${msg || res.statusText} (HTTP ${res.status}${code ? `, code ${code}` : ""})`,
    code,
    res.status,
    true,
  );
  if (resetAt) err.resetAt = resetAt;
  return err;
}

// recordUsage reads the SSE stream on its way through and keeps the ledger
// current: the last chunk carries usage.quota and usage.credit. Every frame is
// also rebuilt by the converter in sse.js, so the client receives clean chunks:
// one block per output kind, a constant id and model, no empty placeholders,
// tool arguments in order, and exactly one finish and one [DONE].
//
// With `idle` ({ firstMs, idleMs, abort }) every upstream read is bounded: the
// first frame of the answer may take firstMs (a large prompt is prefilled
// before anything is emitted), and once the answer has begun, idleMs of silence
// ends the attempt. The deadline covers connect and headers only up to here, so
// without this a service that went quiet halfway held the stream open forever.
//
// With `signal`, the caller's cancel reaches the body too. Once chatCompletion
// has returned, the pool has released the account and nothing else is listening
// to that signal: a reader of the body — collectStream in the chunked
// compaction — would otherwise wait on a stream nobody was going to end.
function recordUsage(upstream, account, model, { reasoningFormat = "field", idle = null, signal = null, onFirstByte = null } = {}) {
  if (!upstream.body) return upstream;
  const reader = upstream.body.getReader();
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  // What has arrived so far. A piece that is given up on reports it, and the
  // chunked compaction measures a piece's silence from it (see watchSilence
  // in compact.js): bytes and reads are what came, frames what was handed on.
  const stats = { bytes: 0, frames: 0, content: 0, reasoning: 0, lastAt: 0, pulls: 0, started: 0, ended: 0 };
  let usage = null;
  let settled = false;
  let cancelled = false;
  let ctrl = null;
  // the first frame has until this moment; later gaps are measured from the last byte
  const firstBy = idle ? Date.now() + idle.firstMs : 0;
  // the caller cancelling ends the upstream read with an error, not with an
  // empty answer: whoever is reading must learn that this answer was abandoned
  const onAbort = () => {
    if (cancelled || settled) return;
    cancelled = true;
    conv.abort();
    settle();
    reader.cancel(signal.reason).catch(() => {});
    try {
      ctrl?.error(signal.reason ?? abortError());
    } catch {}
    try {
      idle?.abort?.();
    } catch {}
  };
  if (signal) {
    if (signal.aborted) {
      // already cancelled before the body was read: nothing is handed on
      cancelled = true;
    } else signal.addEventListener("abort", onAbort, { once: true });
  }

  const settle = () => {
    if (settled) return;
    settled = true;
    if (!usage) return;
    try {
      // clear a stale mark first, then write what this answer just reported —
      // the order matters when the answer is the one that filled the bucket
      noteSuccess(account, model);
      noteUsage(account, model, usage);
      // a charged answer comes off the last credit snapshot
      spendCredits(account, usage.credit);
      persist();
    } catch {}
  };

  const conv = createSseConverter({
    model,
    reasoningFormat,
    emit: (text) => {
      if (!ctrl || cancelled) return;
      stats.frames += 1;
      try {
        ctrl.enqueue(encoder.encode(text));
      } catch {}
    },
    onUsage: (u) => {
      usage = u;
    },
  });

  // readNext waits for the next upstream frame under the silence deadline. The
  // first frame's budget is a total, not an idle gap: a service that keeps
  // sending comment lines without ever answering must still run out of time.
  async function readNext() {
    if (!idle) return reader.read();
    const budget = conv.arrived ? idle.idleMs : firstBy - Date.now();
    if (budget <= 0) throw stallError(idle.firstMs, "before it began");
    let timer = null;
      const lapse = new Promise((_, reject) => {
        timer = setTimeout(() => reject(stallError(budget, conv.arrived ? "after it began" : "before it began")), budget);
      timer.unref?.();
    });
    try {
      return await Promise.race([reader.read(), lapse]);
    } finally {
      clearTimeout(timer);
    }
  }

  const body = new ReadableStream({
    start(controller) {
      ctrl = controller;
      // cancelled before the body was ever read: the reader must not hang
      if (cancelled) {
        try {
          controller.error(signal?.reason ?? abortError());
        } catch {}
      }
    },
    async pull(controller) {
      stats.started += 1;
      try {
        await readChunk(controller);
      } finally {
        stats.ended += 1;
      }
    },
    cancel(reason) {
      cancelled = true;
      conv.abort();
      settle();
      return reader.cancel(reason).catch(() => {});
    },
  });

  // readChunk is the body of `pull`: it reads upstream into the converter and
  // the stream the caller reads, until this pull has handed something on.
  //
  // It reads on past a chunk that completes no frame. The stream asks for the
  // next pull only once a pull has enqueued something — a pull that enqueues
  // nothing is not repeated — so a read that produced nothing used to be the
  // last one: nothing then waited for the next chunk, the silence deadline
  // inside it was never armed, and the answer hung until its whole budget was
  // gone. On live runs that held one piece of every compaction for 90–150 s:
  // the service's last chunk was half a frame, or a frame without a delta.
  // Reading on inside the pull keeps exactly one read waiting on upstream,
  // which is what the silence deadline needs.
  async function readChunk(controller) {
    const framesBefore = stats.frames;
    for (;;) {
      // a cancel that arrived between two frames ends the read here, without
      // asking upstream for another frame
      if (cancelled) {
        settle();
        return;
      }
      try {
        const { done, value } = await readNext();
        if (cancelled) return;
        if (done) {
          conv.feed(decoder.decode());
          conv.end();
          settle();
          try {
            controller.close();
          } catch {}
          return;
        }
        conv.feed(decoder.decode(value, { stream: true }));
        stats.pulls += 1;
        stats.bytes += value?.length ?? 0;
        stats.lastAt = Date.now();
        stats.content = conv.counts.content;
        stats.reasoning = conv.counts.reasoning;
        // The answer has begun at the first frame that carried something — a
        // reasoning token as much as a word of text. It is reported once, so
        // a caller can tell a slow answer from a hung one: a service that sent
        // its headers and a few keep-alive lines and then fell silent has not
        // begun, however many bytes arrived.
        if (conv.arrived && onFirstByte) {
          onFirstByte();
          onFirstByte = null;
        }
        // this pull has handed something on (now, or by a flush while it
        // waited): the stream will ask for the next one
        if (stats.frames > framesBefore) return;
        // nothing yet: read on rather than end a pull that enqueued nothing
      } catch (e) {
        if (cancelled) {
          settle();
          return;
        }
        if (e?.stalled) {
          // The answer is over: the generation is not coming back, so its
          // socket is dropped now rather than when the service notices. The
          // failure is handed on as a rejection, not as frames, because the
          // caller may still be able to open the request again — unless this
          // stream already delivered its [DONE], in which case nothing is wrong.
          try {
            idle.abort?.(e);
          } catch {}
          settle();
          reader.cancel().catch(() => {});
          try {
            if (conv.finished) controller.close();
            else controller.error(e);
          } catch {}
          return;
        }
        // The connection ended in the middle of the answer. That is the
        // moment's fault, not the request's, so it is handed on exactly like a
        // measured silence: while nothing of the answer has been emitted, as a
        // rejection, so the caller may open the request again; once something
        // was emitted, as an error frame after the frames already received.
        if (isBodyCut(e)) {
          try {
            idle.abort?.(e);
          } catch {}
          e = cutError(e);
        }
        if (e?.stalled) {
          try {
            idle.abort?.(e);
          } catch {}
          settle();
          reader.cancel().catch(() => {});
          try {
            if (conv.finished) controller.close();
            else controller.error(e);
          } catch {}
          return;
        }
        // A client abort writes nothing; any other failure becomes one
        // standard error frame followed by [DONE], so the client never hangs
        // on a half-open stream and never reads a raw text error.
        if (e?.name === "AbortError") conv.abort();
        else conv.error(e);
        settle();
        try {
          controller.close();
        } catch {}
        return;
      }
    }
  }

  const headers = new Headers(upstream.headers);
  headers.delete("content-length");
  headers.delete("content-encoding");
  headers.set("content-type", "text/event-stream; charset=utf-8");
  const recorded = new Response(body, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers,
  });
  recorded.stats = stats;
  return recorded;
}

// requestedModelOf is the model a request names, without its reasoning suffix.
function requestedModelOf(body) {
  return reasoningFormat(body?.model ?? "").model;
}

// chainFor builds the order of models to try for one request; see
// fallbackChain in quota.js for the reasoning behind the order. The credit
// policy from the dashboard switch decides whether the paid half of a twin
// pair may appear in the chain at all.
function chainFor(requested, mode = chargeMode()) {
  return fallbackChain(requested, { twin: TWIN_ENABLED, mode });
}

// chatCompletion sends a chat upstream, always streamed. It picks an account
// with primary-first fallback and returns the upstream SSE Response.
//
// The candidate list is ordered by the per-model ledger, so an account whose
// allowance for this model is already known to be empty is tried last instead
// of first. When every account is out, the other zero-credit models of the plan
// and then the site's free/paid twin are offered, because each of them draws on
// a separate allowance.
export async function chatCompletion(rawBody, { signal, deadline, until, mode: modeWanted, onFirstByte, idleMs, skip, onAttempt, inflight } = {}) {
  // Model input/output limits come from the signed-in plan's /v3/config.
  // Load them before normalization so a large first request can be budgeted
  // without waiting for the user to visit the models page first. Config is
  // best-effort and must not hold a chat longer than its own bounded budget.
  if (!modelsCache.models || Date.now() - modelsCache.at >= 5 * 60 * 1000) {
    let modelTimer;
    try {
      await Promise.race([
        listModels(),
        new Promise((resolve) => {
          modelTimer = setTimeout(resolve, MODELS_READY_MS);
          modelTimer.unref?.();
        }),
      ]);
    } finally {
      clearTimeout(modelTimer);
    }
  }
  const fmt = reasoningFormat(rawBody?.model ?? "");
  const raw = fmt.model !== rawBody?.model ? { ...rawBody, model: fmt.model } : rawBody;
  const body = normalizeBody(raw);
  if (!body.model) throw new WBError("model is required", 0, 400);
  if (!Array.isArray(body.messages) || !body.messages.length) throw new WBError("messages is required", 0, 400);

  const requested = body.model;
  // `mode` lets a caller hold one request to a stricter policy than the
  // dashboard's: the chunked compaction asks every piece in "free", because a
  // piece is the proxy's own request and must not spend the account's credits
  // on work the zero-credit twin does just as well.
  // A request held to "free" whose model has no zero-credit twin would have
  // nothing to send; it falls back to the dashboard's policy rather than fail,
  // because the caller asked for that model and it can be served.
  const mode = modeWanted === "free" && !fallbackChain(requestedModelOf(rawBody), { twin: true, mode: "free" }).length
    ? chargeMode()
    : modeWanted ?? chargeMode();
  // In "free" mode a model that costs credits is never sent upstream: only a
  // zero-credit twin of it is offered. When it has none there is nothing to
  // try, and the caller is told why instead of being charged.
  const chain = chainFor(requested, mode);
  if (mode === "free" && !chain.length) {
    throw new WBError(
      `credit mode is "free": ${requested} costs credits and has no zero-credit twin; switch the credit mode on the dashboard to "Prefer credits" or "Credit only"`,
      0,
      402,
    );
  }
  // Every attempt in the chain draws from this one budget. A stall spends a
  // whole first-byte budget on one account, so without a ceiling a prompt that
  // cannot be served would walk every account of every model and hold the
  // caller for the sum of all of them. A caller that reopens a stalled request
  // passes its own deadline, so the reopened attempt shares the same ceiling;
  // `until` is the share of it this one attempt may use.
  const chainDeadline = deadline ?? Date.now() + CHAIN_MAX_MS;
  const attemptEnd = Math.min(chainDeadline, until ?? chainDeadline);
  // 0 means the chain is out of time and no attempt may start. The floor of
  // five seconds is only for an attempt that still has time left: applying it
  // past the deadline let the chain keep starting attempts indefinitely, which
  // is how a 10-minute silence was possible with an 8-minute ceiling.
  const budgetFor = (b) => {
    const left = Math.min(chainDeadline, attemptEnd) - Date.now();
    if (left <= 0) return 0;
    return Math.min(firstByteBudget(b), left);
  };

  let lastErr = null;
  let waitUntil = 0;
  let rescuedPrompt = false;

  for (const model of chain) {
    const last = model === chain[chain.length - 1];
    // A model the ledger already knows is empty on every account is skipped
    // untouched: the request would only spend one attempt to be told the same
    // thing, and a later model in the chain draws on a separate allowance.
    // The last model is always attempted, because the ledger can be stale and
    // a fresh answer is better than an invented one.
    if (!last && outFor(model).all) continue;

    let attempt = model === requested ? body : { ...body, model };
    let err = null;
    let waited = false;
    for (let round = 0; round < 3; round++) {
      if (signal?.aborted) throw abortError();
      // On the last model there is nothing else to try. When the ledger says
      // every account is out but the first allowance returns within the wait
      // budget, sleeping is cheaper than handing the client a 429 it has to
      // retry itself.
      if (round === 0 && last) {
        const known = outFor(model);
        const late = known.until - Date.now();
        if (known.all && late > 0 && late <= WAIT_MAX_MS) {
          waited = true;
          await sleep(late + 250, signal);
        }
      }

      // The chain has a hard ceiling. Once it is spent, no further attempt may
      // start: the caller must get an answer, even when that answer is "no".
      if (budgetFor(attempt) === 0) {
        throw new WBError("WorkBuddy did not answer in time", 0, 504, true);
      }

      try {
        const { result, account } = await runWithFallback(
          async (a) => {
            const ids = idsFor(attempt, `${a.uid ?? ""}|${a.enterpriseId ?? ""}`);
            // A connection that opens but never answers — a tunnel that
            // silently dropped, a middlebox holding the socket — would
            // otherwise sit until the 20-minute backstop, and the client would
            // just watch nothing happen. The deadline below covers connect and
            // headers only: it is cleared the moment the answer starts, so a
            // long but healthy stream is never cut.
            const first = new AbortController();
            const stall = () => {
              const why = new Error("upstream did not answer in time");
              why.name = "TimeoutError";
              first.abort(why);
            };
            const deadline = setTimeout(stall, budgetFor(attempt));
            const guard = signal ? AbortSignal.any([signal, first.signal]) : first.signal;
            // The 20-minute backstop covers connect and headers only. It is
            // cleared the moment the answer starts, so a long but healthy
            // stream is never cut in the middle of its answer.
            const total = new AbortController();
            const totalTimer = setTimeout(() => {
              const why = new Error("upstream did not answer in time");
              why.name = "TimeoutError";
              total.abort(why);
            }, 20 * 60 * 1000);
            totalTimer.unref?.();
            // `live` is the one handle that outlives the headers: once the
            // answer has begun, only it can still drop a generation that falls
            // silent halfway (recordUsage holds it).
            const live = new AbortController();
            try {
              const res = await fetch(chatUrl(), {
                method: "POST",
                headers: chatHeaders(a, ids),
                body: JSON.stringify(attempt),
                signal: AbortSignal.any([guard, total.signal, live.signal]),
              });
              if (!res.ok) throw parseError(await res.text().catch(() => ""), res);
              // A 200 with a JSON body is an error envelope, not a stream: it
              // must be translated like any other upstream failure instead of
              // being fed to the SSE parser, which would end in an empty answer.
              const ct = String(res.headers.get("content-type") || "").toLowerCase();
              if (ct.includes("application/json")) {
                const err = parseError(await res.text().catch(() => ""), res);
                err.status = 502;
                throw err;
              }
              return { res, live };
            } finally {
              clearTimeout(deadline);
              clearTimeout(totalTimer);
            }
          },
          { model, signal, mode, skip, onAttempt, inflight },
        );
        return {
          res: recordUsage(result.res, result.account, model, {
            reasoningFormat: fmt.format,
            signal,
            onFirstByte,
            // the first frame gets the same budget as the headers did, but
            // never more than this attempt has left: the service answers a
            // large prompt with headers at once and its content only after
            // the prefill, which takes just as long
            idle: {
              firstMs: Math.max(1000, budgetFor(attempt)),
              idleMs: idleMs ?? STREAM_IDLE_MS,
              abort: () => result.live.abort(),
            },
          }),
          body: attempt,
          model,
          requested,
          reasoningFormat: fmt.format,
          account: result.account,
        };
      } catch (e) {
        err = e;
        // One code 11115 retry can recover a prompt whose output reservation
        // caused the overflow. It repeats on the same model/account chain with
        // an explicit cap; the permanent-request branch in pool.js ensures the
        // refused first attempt did not cool or advance any healthy account.
        if (!rescuedPrompt && isTooLongError(e)) {
          const smaller = tooLongRescue(attempt);
          if (smaller) {
            rescuedPrompt = true;
            attempt = smaller;
            round -= 1;
            continue;
          }
        }
        // The caller hung up: stop the whole chain, no other account is worth
        // spending on a request nobody is waiting for. This is checked first,
        // because a client abort and our own stall deadline both surface here
        // and only one of them means the request is still wanted.
        if (signal?.aborted) throw e;
        // Our own first-byte deadline fired: the socket sat silent, so the
        // next attempt belongs on the next candidate rather than back here.
        if (e?.name === "TimeoutError") {
          err = new WBError("WorkBuddy did not answer in time", 0, 504, true);
        }
        // a missing model is the same answer on every account and every twin
        if (isGoneError(e)) throw e;
        // capacity returns soon: one bounded wait beats a 429 the client must
        // handle itself. An empty credit balance is not a wait — it refills on
        // its own schedule, so the next model is the cheaper answer.
        if (round === 0 && !waited && last && isQuotaError(e) && !isCreditError(e)) {
          const st = resetOf(e);
          waitUntil = waitUntil || st;
          const late = waitUntil - Date.now();
          if (late > 0 && late <= WAIT_MAX_MS) {
            waited = true;
            await sleep(late + 250, signal);
            continue;
          }
        }
        break;
      }
    }
    lastErr = err;
  }

  throw lastErr ?? new WBError("no account could serve this model", 0, 429);
}

// collectStream drains an SSE chat stream into one non-streamed answer.
export async function collectStream(res, { model: echo = "" } = {}) {
  const text = await res.text();
  let content = "";
  let reasoning = "";
  let role = "assistant";
  let finish = null;
  let usage = null;
  let model = "";
  let id = "";
  let created = Math.floor(Date.now() / 1000);
  const tools = new Map();

  const handle = (v) => {
    if (v.id) id = v.id;
    if (v.model) model = v.model;
    if (v.created) created = v.created;
    if (v.usage) usage = v.usage;
    const c = v.choices?.[0];
    if (!c) return;
    const d = c.delta ?? {};
    if (d.role) role = d.role;
    if (typeof d.content === "string") content += d.content;
    if (typeof d.reasoning_content === "string") reasoning += d.reasoning_content;
    else if (typeof d.reasoning === "string") reasoning += d.reasoning;
    if (Array.isArray(d.tool_calls)) {
      for (const tc of d.tool_calls) {
        const i = tc.index ?? 0;
        const cur = tools.get(i) ?? { id: "", type: "function", function: { name: "", arguments: "" } };
        if (tc.id) cur.id = tc.id;
        if (tc.type) cur.type = tc.type;
        if (tc.function?.name) cur.function.name += tc.function.name;
        if (typeof tc.function?.arguments === "string") cur.function.arguments += tc.function.arguments;
        tools.set(i, cur);
      }
    }
    if (c.finish_reason) finish = c.finish_reason;
  };

  for (const line of text.split("\n")) {
    const s = line.trim();
    if (!s.startsWith("data:")) continue;
    const data = s.slice(5).trim();
    if (!data || data === "[DONE]") continue;
    let j;
    try {
      j = JSON.parse(data);
    } catch {
      continue;
    }
    if (j?.error) {
      // an upstream failure in the middle of the answer must not be returned
      // as a quietly truncated success
      const err = new WBError(j.error.message || "upstream error", j.error.code ?? 0, Number(j.error.status) || 502, true);
      // the error frame carries the proxy's own mark for "the moment's fault":
      // a reader that has passed nothing on may open the request again
      if (j.error.code === "stream_stalled") err.stalled = true;
      throw err;
    }
    handle(j);
  }

  const message = { role, content: content || null };
  if (reasoning) message.reasoning_content = reasoning;
  if (tools.size) {
    message.tool_calls = [...tools.entries()].sort((a, b) => a[0] - b[0]).map(([, v]) => v);
  }
  const out = {
    id: id || "chatcmpl-" + hex(12),
    object: "chat.completion",
    created,
    model: echo || model,
    choices: [{ index: 0, message, finish_reason: finish ?? (tools.size ? "tool_calls" : "stop") }],
  };
  if (usage) out.usage = usage;
  return out;
}

export function streamHeaders() {
  return {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  };
}

// orderPreview is the selection order as the UI shows it.
export function orderPreview(model = "") {
  return orderedAccounts({ includeCooling: true, model }).map((a) => ({
    id: a.id,
    label: a.label,
  }));
}
