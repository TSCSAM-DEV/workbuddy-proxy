#!/usr/bin/env node
// src/index.js — local server: an OpenAI-compatible endpoint over WorkBuddy AI,
// the browser sign-in pages, an API key for external clients, and a multi-account
// pool that goes primary first and falls back.

import { createServer } from "node:http";
import { randomBytes } from "node:crypto";

import { SITE, WBError, beginSignIn, waitForToken, finishSignIn } from "./auth.js";
import {
  getStore,
  accounts,
  addAccount,
  removeAccount,
  updateAccount,
  setPrimary,
  apiKey,
  summary,
  isTransportError,
  chargeMode,
  setChargeMode,
} from "./pool.js";
import { fromTokens, saveStore, storeFile } from "./store.js";
import {
  listModels,
  invalidateModels,
  openaiModelList,
  chatCompletion,
  collectStream,
  streamHeaders,
  orderPreview,
  errorEvent,
  CHAIN_MAX_MS,
  withStallRetry,
} from "./proxy.js";
import { createSseConverter } from "./sse.js";
import { compactChunked, needsChunking } from "./compact.js";
import { modelReport, outModels, MODES, normalizeMode } from "./quota.js";
import {
  toOpenAIRequest,
  toAnthropicResponse,
  createAnthropicStream,
  anthropicError,
} from "./anthropic.js";
import { refreshAllCredits, poolCredits, creditInfo } from "./credits.js";
import {
  renderHome,
  renderModels,
  renderAccounts,
  renderCapacity,
  renderAbout,
  renderLogin,
  renderLoggedOut,
  renderDocs,
  APP_VERSION,
} from "./ui.js";

const HEARTBEAT_MS = Number(process.env.WB_HEARTBEAT_MS ?? 15000);
const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || "127.0.0.1";
const BASE = `http://${HOST === "0.0.0.0" ? "localhost" : HOST}:${PORT}`;

// ---------------------------------------------------------------------------
// http helpers
// ---------------------------------------------------------------------------

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Authorization, Content-Type, x-api-key, anthropic-version, anthropic-beta, *",
  "Access-Control-Expose-Headers": "*",
};

function sendJson(res, status, body) {
  if (res.headersSent) {
    res.end(JSON.stringify(body, null, 2));
    return;
  }
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...CORS });
  res.end(JSON.stringify(body, null, 2));
}

function sendHtml(res, status, html) {
  res.writeHead(status, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
  res.end(html);
}

function redirect(res, to) {
  res.writeHead(302, { Location: to, ...CORS });
  res.end();
}

// readJsonBody collects the request body. A body over the limit is not a
// reason to cut the connection: the caller is still uploading, and closing the
// socket under it surfaces as EPIPE on its side. Instead the excess is dropped
// without being kept, the upload is drained to its end, and only then does the
// promise reject with 413.
function readJsonBody(req, limit = 64 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const parts = [];
    let size = 0;
    let tooBig = false;

    req.on("data", (c) => {
      size += c.length;
      if (size > limit) {
        tooBig = true;
        parts.length = 0;
        return;
      }
      if (!tooBig) parts.push(c);
    });
    req.on("end", () => {
      if (tooBig) return reject(new WBError("request body too large", 0, 413));
      const buf = Buffer.concat(parts);
      if (!buf.length) return resolve({});
      try {
        resolve(JSON.parse(buf.toString("utf8")));
      } catch (e) {
        reject(new WBError("invalid JSON body: " + e.message, 0, 400));
      }
    });
    req.on("error", reject);
  });
}

// A client that hangs up mid-answer is normal: a cancelled request, a closed
// tab, a client-side timeout. It must never reach the process as an uncaught
// error, and the upstream call must be abandoned with it.
const isDisconnect = (e) => e && (e.code === "EPIPE" || e.code === "ECONNRESET" || e.code === "ERR_STREAM_DESTROYED");

function alive(res) {
  return !res.destroyed && !res.writableEnded;
}

function errorResponse(res, err) {
  // A failure to reach the service is the service being unavailable, not this
  // proxy being broken: 503 tells the client to try again, while 500 reads as
  // a permanent fault and some clients give up without a retry.
  let status = err?.status || 500;
  if (!err?.status && isTransportError(err)) status = 503;
  const message = isTransportError(err) && !err?.status
    ? `WorkBuddy could not be reached: ${err?.message || err}`
    : err?.message || String(err);
  const type =
    status === 401 || status === 403
      ? "authentication_error"
      : status === 429
        ? "rate_limit_error"
        : status >= 500
          ? "server_error"
          : "invalid_request_error";
  sendJson(res, status, {
    error: {
      message,
      type,
      code: err?.code || null,
    },
  });
}

// requireKey checks the proxy's own API key, when one is set and the caller is
// not on the loopback interface. Loopback callers are allowed through so a
// local client never has to be configured.
function authorized(req) {
  const key = apiKey();
  if (!key) return true;
  const given =
    req.headers["x-api-key"] ||
    (String(req.headers.authorization || "").startsWith("Bearer ")
      ? String(req.headers.authorization).slice(7)
      : "");
  if (given && given === key) return true;
  const ip = req.socket.remoteAddress || "";
  return ip === "127.0.0.1" || ip === "::1" || ip === "::ffff:127.0.0.1";
}

// ---------------------------------------------------------------------------
// sign-in session (one at a time)
// ---------------------------------------------------------------------------

let pending = null;

async function startSignIn() {
  if (pending && !pending.done && !pending.error) return pending;
  const { state, url } = await beginSignIn();
  const entry = { state, url, startedAt: Date.now(), done: false, account: null, error: null };
  entry.waiting = waitForToken(state)
    .then((got) => finishSignIn(state, got))
    .then((tokens) => {
      const acc = addAccount(fromTokens(tokens));
      entry.done = true;
      entry.account = acc;
      invalidateModels();
      // prime the credit snapshot so the dashboard shows the real balance as
      // soon as the account appears; a failure here is not a sign-in failure
      refreshAllCredits([acc], { force: true })
        .then(() => saveStore(getStore()))
        .catch(() => {});
      return acc;
    })
    .catch((e) => {
      entry.error = e;
      throw e;
    });
  entry.waiting.catch(() => {});
  pending = entry;
  return entry;
}

// ---------------------------------------------------------------------------
// api
// ---------------------------------------------------------------------------

// querySource reads the tag a harness puts on a call when it sends one. ZCode
// marks every request with x-zcode-query-source: main_turn, compact, …
const querySource = (req) => String(req.headers["x-zcode-query-source"] ?? "").trim().toLowerCase();

// A compaction summary is written over the harness's own context, so half of
// one is worse than none — and it is the one answer nobody watches token by
// token. So the summary is held back until it is complete, and a generation
// that falls silent halfway is opened again in between; the harness receives
// one whole summary or an error, never a cut-off one. The hold ends by itself
// once the request's whole window has been spent (CHAIN_MAX_MS), which is the
// last moment the harness is still listening: past that point whatever is
// coming is streamed live. WB_COMPACT_BUFFER=0 streams every answer live as
// before.
const COMPACT_BUFFER = process.env.WB_COMPACT_BUFFER !== "0";
const COMPACT_BUFFER_MS = Number(process.env.WB_COMPACT_BUFFER_MS ?? CHAIN_MAX_MS);

async function handleChat(req, res) {
  let body;
  try {
    body = await readJsonBody(req);
  } catch (e) {
    return errorResponse(res, e);
  }
  const wantsStream = body?.stream === true;
  const buffer = wantsStream && COMPACT_BUFFER && querySource(req) === "compact";
  const arrivedAt = Date.now();

  // The upstream stream is abandoned when the client goes away, so a closed
  // tab does not leave a request running against the allowance.
  const stop = new AbortController();
  res.on("close", () => {
    if (!res.writableFinished) stop.abort();
  });

  // A streaming client (a harness) starts its own "headers timeout" the moment
  // the request leaves. A compaction-sized prompt (4 MB, thousands of
  // messages) can keep the upstream silent for minutes before its first byte,
  // and waiting for that byte before writing headers makes the client give up
  // with "Headers Timeout Error" and reconnect. So for a stream the headers go
  // out at once and a keep-alive comment is written every HEARTBEAT_MS while
  // the upstream is still being picked and read; the real frames follow the
  // moment the first upstream byte arrives. The stream keep-alive in the loop
  // below keeps them coming after that. It runs for every attempt, so a
  // reopened request is covered just the same.
  let earlyHeartbeat = null;
  const startEarlyHeartbeat = () => {
    if (!wantsStream || earlyHeartbeat || !alive(res)) return;
    if (!res.headersSent) {
      res.writeHead(200, { ...streamHeaders(), ...CORS });
      res.flushHeaders?.();
    }
    const earlyBeat = () => {
      if (!alive(res)) return;
      try {
        res.write(": keep-alive\n\n");
      } catch {}
    };
    earlyBeat();
    earlyHeartbeat = setInterval(earlyBeat, HEARTBEAT_MS);
    earlyHeartbeat.unref?.();
  };
  const stopEarlyHeartbeat = () => {
    if (earlyHeartbeat) {
      clearInterval(earlyHeartbeat);
      earlyHeartbeat = null;
    }
  };

  // Every attempt, opened or reopened, shares this ceiling, and `written`
  // counts what the caller has received of the answer: a stalled upstream is
  // retried only while that is still nothing (see withStallRetry).
  const deadline = arrivedAt + CHAIN_MAX_MS;
  let written = 0;
  // A history too large for one request is summarized in pieces (compact.js);
  // the harness then receives the merged summary as one ordinary answer.
  const chunked = wantsStream && querySource(req) === "compact" && needsChunking(body);
  try {
    if (chunked) {
      startEarlyHeartbeat();
      let text;
      try {
        text = await compactChunked(body, { signal: stop.signal, deadline });
      } finally {
        stopEarlyHeartbeat();
      }
      if (!alive(res)) return;
      // The merged summary goes out exactly like a direct answer: one body of
      // frames built by the converter, written through the same loop. Only the
      // first and last frame of an answer are made here; the text is one piece.
      const conv = createSseConverter({ model: body?.model ?? "", emit: (frame) => frames.push(frame) });
      const frames = [];
      const id = "chatcmpl-" + randomBytes(12).toString("hex");
      conv.feed(`data: ${JSON.stringify({ id, model: body?.model ?? "", choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }] })}\n\n`);
      conv.feed(`data: ${JSON.stringify({ id, model: body?.model ?? "", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`);
      conv.feed("data: [DONE]\n\n");
      for (const frame of frames) {
        if (!alive(res)) return;
        res.write(frame);
        written += frame.length;
      }
      if (alive(res)) res.end();
      return;
    }
    await withStallRetry(
      async (until) => {
        startEarlyHeartbeat();
        try {
          return await chatCompletion(body, { signal: stop.signal, deadline, until });
        } finally {
          stopEarlyHeartbeat();
        }
      },
      async ({ res: upstream, model, requested, account }) => {
        if (!wantsStream) {
          const whole = await collectStream(upstream, { model });
          if (model !== requested) whole.workbuddy = { requested, served: model, account: account?.label ?? "" };
          if (alive(res)) sendJson(res, 200, whole);
          return;
        }
        // The headers went out before the model was known; the model an answer
        // actually used is named in each streamed frame by the converter.
        if (!upstream.body) return res.end();
        const reader = upstream.body.getReader();
        // A silent model must not look like a dead socket to a client with its
        // own idle timer: one SSE comment every 15 s, for as long as the read
        // is pending. A one-shot timeout only covered the first interval; a
        // model that paused for minutes after some output left the client with
        // no bytes at all until its own idle timeout closed the connection.
        const beat = () => {
          if (!alive(res)) return;
          try {
            res.write(": keep-alive\n\n");
          } catch {}
        };
        let heartbeat = setInterval(beat, HEARTBEAT_MS);
        heartbeat.unref?.();
        // frames of a compaction summary, held back until the answer is complete
        let held = buffer ? [] : null;
        const release = () => {
          if (!held) return;
          const frames = held;
          held = null;
          if (!frames.length || !alive(res)) return;
          try {
            const out = Buffer.concat(frames.map((f) => Buffer.from(f)));
            res.write(out);
            written += out.length;
          } catch {}
        };
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            if (!alive(res)) {
              // the reader hangs up: stop pulling, tell upstream, and leave
              stop.abort();
              await reader.cancel().catch(() => {});
              return;
            }
            if (held) {
              held.push(value);
              if (Date.now() - arrivedAt >= COMPACT_BUFFER_MS) release();
            } else {
              res.write(value);
              written += value.length;
            }
          }
          release();
        } catch (e) {
          // A stalled upstream is not answered here: while nothing has reached
          // the caller the request is opened again, and otherwise the outer
          // handler writes the one error frame.
          if (e?.stalled) throw e;
          if (!isDisconnect(e) && alive(res)) {
            release();
            res.write(errorEvent(e));
            res.write("data: [DONE]\n\n");
          }
        } finally {
          clearInterval(heartbeat);
          heartbeat = null;
        }
        if (alive(res)) res.end();
      },
      { canRetry: () => written === 0, deadline, signal: stop.signal },
    );
  } catch (e) {
    stopEarlyHeartbeat();
    if (isDisconnect(e)) return; // the caller is gone; nothing to answer
    // The caller cancelled: there is nobody left to read an error, and writing
    // one only fails again on the closed socket.
    if (e?.name === "AbortError" || stop.signal.aborted) return;
    if (res.headersSent) {
      if (alive(res)) {
        res.write(errorEvent(e));
        res.write("data: [DONE]\n\n");
      }
      if (alive(res)) res.end();
      return;
    }
    errorResponse(res, e);
  }
}

// handleAnthropicMessages is the Anthropic Messages API surface. The request
// is converted to the OpenAI core, the core runs with the same account pool and
// failover, and the answer is formatted back into Anthropic events or a message.
async function handleAnthropicMessages(req, res) {
  let body;
  try {
    body = await readJsonBody(req);
  } catch (e) {
    const { status, body: errBody } = anthropicError(e);
    return sendJson(res, status, errBody);
  }
  const wantsStream = body?.stream === true;
  const buffer = wantsStream && COMPACT_BUFFER && querySource(req) === "compact";
  const arrivedAt = Date.now();

  const stop = new AbortController();
  res.on("close", () => {
    if (!res.writableFinished) stop.abort();
  });

  // Same early-header rule as handleChat: a streamed answer sends its headers
  // and keep-alive pings at once, while the upstream is still being chosen and
  // read, so a long prefill cannot trip the client's headers timeout. The
  // ping runs for every attempt, reopened ones included.
  let earlyHeartbeat = null;
  const startEarlyHeartbeat = () => {
    if (!wantsStream || earlyHeartbeat || !alive(res)) return;
    if (!res.headersSent) {
      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
        ...CORS,
      });
      res.flushHeaders?.();
    }
    const earlyBeat = () => {
      if (!alive(res)) return;
      try {
        res.write("event: ping\ndata: {\"type\":\"ping\"}\n\n");
      } catch {}
    };
    earlyBeat();
    earlyHeartbeat = setInterval(earlyBeat, HEARTBEAT_MS);
    earlyHeartbeat.unref?.();
  };
  const stopEarlyHeartbeat = () => {
    if (earlyHeartbeat) {
      clearInterval(earlyHeartbeat);
      earlyHeartbeat = null;
    }
  };

  const deadline = arrivedAt + CHAIN_MAX_MS;
  let written = 0;
  // Same as handleChat: a compaction history too large for one request is
  // summarized in pieces, and the merged summary is one ordinary answer.
  const openaiBody = toOpenAIRequest(body);
  const chunked = wantsStream && querySource(req) === "compact" && needsChunking(openaiBody);
  try {
    if (chunked) {
      startEarlyHeartbeat();
      let text;
      try {
        text = await compactChunked(openaiBody, { signal: stop.signal, deadline });
      } finally {
        stopEarlyHeartbeat();
      }
      if (!alive(res)) return;
      const stream = createAnthropicStream({ model: body?.model ?? "", emit: (frame) => frames.push(frame) });
      const frames = [];
      stream.feed(`data: ${JSON.stringify({ id: "msg_" + randomBytes(12).toString("hex"), model: body?.model ?? "", choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }] })}\n\n`);
      stream.feed(`data: ${JSON.stringify({ id: "", model: body?.model ?? "", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`);
      stream.feed("data: [DONE]\n\n");
      stream.end();
      for (const frame of frames) {
        if (!alive(res)) return;
        res.write(frame);
        written += frame.length;
      }
      if (alive(res)) res.end();
      return;
    }
    await withStallRetry(
      async (until) => {
        startEarlyHeartbeat();
        try {
          return await chatCompletion(openaiBody, { signal: stop.signal, deadline, until });
        } finally {
          stopEarlyHeartbeat();
        }
      },
      async ({ res: upstream, model, requested, account }) => {
        if (!wantsStream) {
          const whole = await collectStream(upstream, { model });
          if (model !== requested) whole.workbuddy = { requested, served: model, account: account?.label ?? "" };
          const out = toAnthropicResponse(whole, { model });
          if (alive(res)) sendJson(res, 200, out);
          return;
        }
        if (!upstream.body) return res.end();
        const reader = upstream.body.getReader();
        const decoder = new TextDecoder();
        // events of a compaction summary, held back until the answer is complete
        let held = buffer ? [] : null;
        const stream = createAnthropicStream({
          model,
          emit: (text) => {
            if (!alive(res)) return;
            if (held) {
              held.push(text);
              return;
            }
            try {
              res.write(text);
              written += text.length;
            } catch {}
          },
        });
        const release = () => {
          if (!held) return;
          const events = held;
          held = null;
          if (!events.length || !alive(res)) return;
          try {
            const out = Buffer.from(events.join(""));
            res.write(out);
            written += out.length;
          } catch {}
        };
        // One ping every HEARTBEAT_MS for as long as the upstream is silent,
        // not just the first interval: a model that pauses for minutes after
        // some output still has to look alive to the client's idle timer.
        const beat = () => {
          if (!alive(res)) return;
          try {
            res.write("event: ping\ndata: {\"type\":\"ping\"}\n\n");
          } catch {}
        };
        let heartbeat = setInterval(beat, HEARTBEAT_MS);
        heartbeat.unref?.();
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            if (!alive(res)) {
              stop.abort();
              await reader.cancel().catch(() => {});
              return;
            }
            stream.feed(decoder.decode(value, { stream: true }));
            if (held && Date.now() - arrivedAt >= COMPACT_BUFFER_MS) release();
          }
          stream.feed(decoder.decode());
          stream.end();
          release();
        } catch (e) {
          // a stalled upstream is reopened while nothing was written; otherwise
          // the outer handler sends the error event
          if (e?.stalled) throw e;
          if (!isDisconnect(e) && alive(res)) {
            stream.abort();
            res.write(`event: error\ndata: ${JSON.stringify({ type: "error", error: { type: "api_error", message: e.message } })}\n\n`);
          }
        } finally {
          clearInterval(heartbeat);
          heartbeat = null;
        }
        if (alive(res)) res.end();
      },
      { canRetry: () => written === 0, deadline, signal: stop.signal },
    );
  } catch (e) {
    stopEarlyHeartbeat();
    if (isDisconnect(e)) return;
    if (e?.name === "AbortError" || stop.signal.aborted) return;
    const { status, body: errBody } = anthropicError(e);
    if (res.headersSent) {
      if (alive(res)) {
        res.write(`event: error\ndata: ${JSON.stringify(errBody)}\n\n`);
        res.end();
      }
      return;
    }
    sendJson(res, status, errBody);
  }
}

async function handleModelsApi(res, url) {
  try {
    const models = await listModels({ force: url.searchParams.get("refresh") === "1" });
    sendJson(res, 200, openaiModelList(models));
  } catch (e) {
    errorResponse(res, e);
  }
}

// ---------------------------------------------------------------------------
// server
// ---------------------------------------------------------------------------

const server = createServer(async (req, res) => {
  const url = new URL(req.url, BASE);
  const path = url.pathname.replace(/\/+$/, "") || "/";
  const method = req.method || "GET";

  // A socket can be torn down by the other side between the moment the request
  // was read and the moment the answer is written. Node emits that as an error
  // event on the response, and an error event with no listener throws. One
  // listener here turns every such teardown into a quiet close, which is what
  // it is: the caller is gone, nobody will read the answer.
  res.on("error", (e) => {
    if (!isDisconnect(e)) console.error("  response error: " + (e?.message ?? e));
  });
  req.on("error", () => {}); // the same for a request that dies mid-upload

  if (method === "OPTIONS") {
    res.writeHead(204, CORS);
    return res.end();
  }

  try {
    // ---- pages ----
    // The credit meter is the site's own number. The dashboard's snapshots are
    // only refreshed by /capacity.json and the --capacity command, so an account
    // whose balance changed hours ago kept showing the old "84.86 / 93.60" on
    // the Accounts page. Every page that shows credits reads the meter first,
    // with the same 60 s TTL as the rest, so a visit is never a full re-read per
    // click but a stale snapshot (anything older than a minute) is brought up
    // to date before the page is rendered.
    const freshCredits = async () => {
      const list = accounts();
      await refreshAllCredits(list).catch(() => {});
      saveStore(getStore());
    };
    if (method === "GET" && (path === "/" || path === "/index.html")) {
      const models = await listModels().catch(() => []);
      await freshCredits();
      return sendHtml(res, 200, renderHome({ base: BASE, models }));
    }
    if (method === "GET" && path === "/models") {
      const models = await listModels({ force: url.searchParams.get("refresh") === "1" });
      return sendHtml(res, 200, renderModels({ models, base: BASE }));
    }
    if (method === "GET" && path === "/accounts") {
      await freshCredits();
      return sendHtml(res, 200, renderAccounts({ base: BASE }));
    }
    if (method === "GET" && path === "/capacity") {
      // the capacity view now lives inside the Models tab; keep the old link
      // alive with a clean redirect instead of a 404
      return redirect(res, "/models");
    }
    if (method === "GET" && path === "/docs") {
      const models = await listModels().catch(() => []);
      return sendHtml(res, 200, renderDocs({ base: BASE, models }));
    }
    if (method === "GET" && path === "/about") {
      return sendHtml(res, 200, renderAbout({ base: BASE }));
    }
    if (method === "GET" && path === "/health") {
      const s = summary();
      return sendJson(res, 200, {
        status: "ok",
        service: "workbuddy-proxy",
        version: APP_VERSION,
        uptime: Math.round(process.uptime()),
        accounts: s.length,
        usable: s.filter((a) => !a.disabled && !a.needsLogin && !a.cooling).length,
        baseUrl: `${BASE}/v1`,
      });
    }

    // ---- sign in / out ----
    if (method === "GET" && path === "/login") {
      if (url.searchParams.get("force") === "1") pending = null;
      const entry = await startSignIn();
      return sendHtml(res, 200, renderLogin({ url: entry.url }));
    }
    if (method === "GET" && path === "/login/status") {
      if (!pending) {
        const done = accounts().length > 0;
        return sendJson(res, 200, { done, error: null, account: done ? accounts()[accounts().length - 1].label : null });
      }
      return sendJson(res, 200, {
        done: pending.done,
        error: pending.error ? pending.error.message : null,
        account: pending.account ? pending.account.label : null,
      });
    }
    if (method === "GET" && path === "/logout") {
      const id = url.searchParams.get("id");
      if (id) {
        removeAccount(id);
        invalidateModels();
        return redirect(res, "/accounts");
      }
      // no id: a full reset is the accounts page's job, so this never wipes
      // every account by accident
      return sendHtml(res, 200, renderLoggedOut({ base: BASE }));
    }

    // ---- account actions ----
    if (method === "POST" && path === "/accounts/primary") {
      const b = await readJsonBody(req);
      setPrimary(String(b.id || ""));
      invalidateModels();
      return sendJson(res, 200, { ok: true });
    }
    if (method === "POST" && path === "/accounts/toggle") {
      const b = await readJsonBody(req);
      updateAccount(String(b.id || ""), { disabled: b.disabled === true });
      invalidateModels();
      return sendJson(res, 200, { ok: true });
    }
    if (method === "POST" && path === "/accounts/remove") {
      const b = await readJsonBody(req);
      removeAccount(String(b.id || ""));
      invalidateModels();
      return sendJson(res, 200, { ok: true });
    }
    if (method === "POST" && path === "/accounts/reset-cooldown") {
      const b = await readJsonBody(req);
      const patch = { cooldownUntil: 0, needsLogin: false, restrictedUntil: 0, lastError: "" };
      // Reset also clears the capacity ledger when asked to, so a stale mark
      // can be dropped without editing the store by hand.
      if (b.clearQuota === true) Object.assign(patch, { quota: {}, creditUntil: 0 });
      updateAccount(String(b.id || ""), patch);
      return sendJson(res, 200, { ok: true });
    }
    if (method === "POST" && path === "/apikey/rotate") {
      const b = await readJsonBody(req);
      const key = String(b.key || "").trim();
      const s = getStore();
      s.apiKey = key || "wbp-" + (await import("node:crypto")).randomBytes(24).toString("base64url");
      saveStore(s);
      return sendJson(res, 200, { apiKey: s.apiKey });
    }
    if (method === "GET" && path === "/settings.json") {
      return sendJson(res, 200, { chargeMode: chargeMode(), modes: MODES });
    }
    if (method === "POST" && path === "/settings/charge-mode") {
      const b = await readJsonBody(req);
      const next = String(b.mode || "");
      if (!MODES.includes(next)) {
        return sendJson(res, 400, { error: { message: `mode must be one of ${MODES.join(", ")}`, type: "invalid_request_error" } });
      }
      setChargeMode(next);
      return sendJson(res, 200, { ok: true, chargeMode: chargeMode() });
    }
    if (method === "GET" && path === "/accounts.json") {
      await freshCredits();
      return sendJson(res, 200, { accounts: summary(), primaryId: getStore().primaryId, order: orderPreview() });
    }
    if (method === "GET" && path === "/capacity.json") {
      const models = await listModels();
      const list = accounts();
      await refreshAllCredits(list).catch(() => {});
      saveStore(getStore());
      const rows = models
        .map((m) => ({ id: m.id, name: m.name, free: m.free, ...modelReport(list, m.id) }))
        .filter((r) => r.out > 0 || r.blocked > 0 || r.ready < list.filter((a) => !a.disabled).length);
      return sendJson(res, 200, { models: rows, accounts: summary(), credits: poolCredits(list) });
    }

    // ---- OpenAI surface ----
    if (method === "GET" && (path === "/v1/models" || path === "/models.json")) return await handleModelsApi(res, url);
    if (method === "GET" && /^\/v1\/models\/.+$/.test(path)) {
      const id = decodeURIComponent(path.split("/").pop());
      const models = await listModels();
      const m = models.find((x) => x.id === id);
      if (!m) return sendJson(res, 404, { error: { message: "model not found", type: "invalid_request_error" } });
      return sendJson(res, 200, { id: m.id, object: "model", created: 0, owned_by: "workbuddy" });
    }
    if (method === "POST" && (path === "/v1/chat/completions" || path === "/chat/completions")) {
      if (!authorized(req)) {
        return sendJson(res, 401, { error: { message: "invalid proxy API key", type: "authentication_error" } });
      }
      return await handleChat(req, res);
    }
    if (method === "POST" && (path === "/v1/messages" || path === "/messages")) {
      if (!authorized(req)) {
        return sendJson(res, 401, { type: "error", error: { type: "authentication_error", message: "invalid proxy API key" } });
      }
      return await handleAnthropicMessages(req, res);
    }
    if (method === "GET" && path === "/v1/key") {
      return sendJson(res, 200, { apiKey: apiKey() });
    }
    if (method === "POST" && path === "/v1/completions") {
      return sendJson(res, 404, {
        error: {
          message: "the legacy /v1/completions endpoint is not supported; use /v1/chat/completions",
          type: "invalid_request_error",
        },
      });
    }

    sendJson(res, 404, { error: { message: `no route for ${method} ${path}`, type: "invalid_request_error" } });
  } catch (e) {
    if (!res.headersSent) errorResponse(res, e);
    else res.end();
  }
});

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

const argv = process.argv.slice(2);
const flag = (name) => argv.find((a) => a === `--${name}` || a.startsWith(`--${name}=`));
const valueOf = (f) => (f && f.includes("=") ? f.slice(f.indexOf("=") + 1) : "");

if (argv.includes("--key")) {
  console.log(apiKey());
  process.exit(0);
}

if (argv.includes("--accounts")) {
  for (const a of summary()) {
    const mark = a.primary ? "*" : " ";
    const state = a.disabled
      ? "disabled"
      : a.needsLogin
        ? "needs login"
        : a.restricted
          ? `restricted (re-check at ${new Date(a.restrictedUntil).toISOString().slice(11, 16)} UTC)`
          : a.cooling
            ? `cooling ${a.cooldownSeconds}s`
            : "ready";
    const out = a.out.length ? `  out: ${a.out.map((x) => x.model).join(", ")}` : "";
    console.log(`${mark} ${a.id}  ${a.label}  [${state}]${out}`);
  }
  process.exit(0);
}

// --logout without a value lists the accounts; with an id it removes just that
// one, so nothing is wiped by mistake.
if (flag("logout")) {
  const id = valueOf(flag("logout"));
  if (!id) {
    const list = summary();
    if (!list.length) console.log("no accounts");
    else {
      console.log("accounts:");
      for (const a of list) console.log(`  ${a.id}  ${a.label}${a.primary ? "  (primary)" : ""}`);
      console.log("");
      console.log("remove one with:  node src/index.js --logout=<id>");
    }
  } else {
    removeAccount(id);
    console.log(`removed ${id}`);
  }
  process.exit(0);
}

// --login-only runs the browser sign-in in the terminal and exits.
if (argv.includes("--login-only")) {
  const entry = await startSignIn();
  console.log("open this page and sign in:");
  console.log("");
  console.log("  " + entry.url);
  console.log("");
  console.log("waiting…");
  try {
    const acc = await entry.waiting;
    console.log("");
    console.log("signed in: " + acc.label);
    if (acc.email && acc.email !== acc.label) console.log("email:     " + acc.email);
    console.log("accounts:  " + summary().length);
  } catch (e) {
    console.error("sign-in failed: " + e.message);
    process.exitCode = 1;
  }
  process.exit();
}

// --capacity prints which models are exhausted on which account, and what the
// credit meter says about each account.
if (argv.includes("--capacity")) {
  const models = await listModels();
  const list = accounts();
  const live = list.filter((a) => !a.disabled).length;
  await refreshAllCredits(list).catch(() => {});
  saveStore(getStore());

  for (const a of list) {
    if (a.disabled) continue;
    const c = creditInfo(a);
    const usage = c ? `${c.remain.toFixed(2)}/${c.total.toFixed(2)} credits${c.plan ? ` (${c.plan})` : ""}` : "credits not read";
    const out = outModels(a).map((x) => x.model);
    console.log(`${a.label}${a.id === getStore().primaryId ? " *" : "  "}`);
    console.log(`  ${usage}${out.length ? `  out: ${out.join(", ")}` : ""}`);
  }

  let any = false;
  for (const m of models) {
    const r = modelReport(list, m.id);
    if (r.ready === live) continue;
    any = true;
    const bits = [`ready ${r.ready}/${live}`];
    if (r.out) bits.push(`out ${r.out}`);
    if (r.blocked) bits.push(`blocked ${r.blocked}`);
    if (r.nextResetAt) bits.push(`reset ${new Date(r.nextResetAt).toLocaleString()}`);
    console.log(`${m.id.padEnd(28)} ${bits.join("  ")}`);
  }
  if (!any) console.log("every model is available on every account");
  process.exit(0);
}

server.listen(PORT, HOST, () => {
  getStore();
  const s = summary();
  console.log("");
  console.log("  WorkBuddy Proxy " + APP_VERSION);
  console.log("  ──────────────────────────────────────────────────────────");
  console.log("  Dashboard     " + BASE + "/");
  console.log("  Models        " + BASE + "/models");
  console.log("  Accounts      " + BASE + "/accounts");
  console.log("  Capacity      " + BASE + "/capacity");
  console.log("  About         " + BASE + "/about");
  console.log("  Sign in       " + BASE + "/login");
  console.log("  OpenAI base   " + BASE + "/v1");
  console.log("  API key       " + apiKey());
  console.log("  Store         " + storeFile);
  console.log("  Accounts      " + (s.length ? `${s.length} (primary: ${s.find((a) => a.primary)?.label ?? "—"})` : "none — open /login"));
  console.log("");
});

// ---------------------------------------------------------------------------
// process safety
// ---------------------------------------------------------------------------
//
// A proxy holds many long-lived sockets, and every one of them can end in a
// way the other side did not announce: a cancelled request, a closed tab, a
// client that times out. Those surface as EPIPE, ECONNRESET or a destroyed
// stream on the response, on the request, or on a socket the server handed
// out. None of them is a reason to stop serving everyone else, so they are
// handled and logged once per kind instead of being allowed to crash the
// process.

server.on("clientError", (err, socket) => {
  // a malformed request line or a client that vanished mid-headers
  if (socket && !socket.destroyed) socket.destroy();
});

// The idle-connection window is the other half of the EPIPE story. Node closes
// an idle keep-alive socket after 5 seconds by default, while a client keeps it
// in its pool for minutes and only discovers it is gone when it writes the next
// request — which is exactly the "write EPIPE" a caller sees.
//
// A fixed timeout only moves the race: any number the server picks will be
// shorter than some client's pool lifetime. 0 disables the close altogether, so
// the socket stays usable for as long as either side wants it, and a peer that
// really is gone is detected by TCP itself rather than by a timer here.
server.keepAliveTimeout = 0;
// with no keep-alive deadline there is nothing for this to sit above; a slow
// header is bounded by the socket, not by a 408
server.headersTimeout = 0;
// a slow but living request is not cut off; a dead one is caught by the socket
server.requestTimeout = 0;
server.timeout = 0;

// With no idle deadline, a peer that disappears without closing (a laptop that
// sleeps, a cable pulled) would leave its socket open here forever. TCP
// keepalive probes it instead: the first probe after two minutes idle, then one
// a minute, and the connection is dropped after a few unanswered ones. That is
// long enough never to disturb a client sitting between turns, and short enough
// that a truly dead peer does not hold a slot.
server.on("connection", (socket) => {
  socket.setKeepAlive(true, 120 * 1000);
});

server.on("error", (err) => {
  if (err?.code === "EADDRINUSE") {
    console.error(`\n  Port ${PORT} is already in use. Start with PORT=<other> or stop the other process.\n`);
    process.exit(1);
  }
  console.error("  server error: " + (err?.message ?? err));
});

const seen = new Set();
function noteDisconnect(e) {
  const code = e?.code || e?.name || "unknown";
  if (seen.has(code)) return;
  seen.add(code);
  console.error(`  a client connection ended early (${code}); the server keeps running`);
}

process.on("uncaughtException", (e) => {
  if (isDisconnect(e)) return noteDisconnect(e);
  console.error("  unexpected error: " + (e?.stack || e?.message || e));
  // an unknown fault leaves the process in an unknown state; a service manager
  // restarts it, which is better than serving from a broken state
  process.exit(1);
});

process.on("unhandledRejection", (e) => {
  if (isDisconnect(e)) return noteDisconnect(e);
  console.error("  unexpected rejection: " + (e?.stack || e?.message || e));
});

// A service manager stops the process with a signal on Linux and with a
// console event on Windows. Both arrive as SIGINT/SIGTERM here, so one handler
// covers systemd, OpenRC, the Windows service wrapper and a plain Ctrl+C.
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.on(signal, () => {
    server.close(() => process.exit(0));
    // an open stream must not keep the process alive past the stop request
    setTimeout(() => process.exit(0), 3000).unref();
  });
}
