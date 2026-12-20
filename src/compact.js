// src/compact.js — summarising a history too large for one request.
//
// A harness compacts a session by sending its whole history to the model with
// a summarisation instruction. The service reads a prompt before it emits
// anything, and that prefill grows with the prompt: measured through this
// proxy, a 0.3 MB history answers in 8–66 s, 0.5 MB in about 72 s, and 1 MB or
// more either takes longer than the harness's own request timeout or never
// answers at all. A compaction is routinely 3–4 MB, so of 54 compaction
// attempts sent as one request, 50 never received a first byte.
//
// The work is therefore done in pieces small enough to answer quickly:
//
//   1. the history is cut into chunks of at most CHUNK_BYTES, never in the
//      middle of a message;
//   2. every chunk is summarised on its own, a few at a time, with no tools;
//   3. the partial summaries are merged, recursively while they are still too
//      large, and the merge is what the harness receives.
//
// Every call goes through chatCompletion, so account fallback, the credit
// policy and the usage ledger apply to each piece exactly as to any other
// request. WB_COMPACT_CHUNK=0 sends a compaction as one request again.

import { chatCompletion, collectStream, textOf, withStallRetry, CHAIN_MAX_MS } from "./proxy.js";
import { getStore } from "./pool.js";

const CHUNK_ENABLED = process.env.WB_COMPACT_CHUNK !== "0";
// A chunk is sized so it answers well inside the window. Reading the prompt
// is the cheap half: a 63 000-token piece began answering after 8–12 s, while
// writing its summary took 15–30 s. So the piece is as large as answers
// quickly — fewer pieces, fewer requests — and what is kept short is the
// summary (see pieceInstruction). A larger chunk than this was measured to
// answer slowly or not at all.
const CHUNK_BYTES = Number(process.env.WB_COMPACT_CHUNK_BYTES ?? 393216);
// Below this the request is sent as it is: it answers quickly enough. A
// direct request produces one long answer under the harness's own budget, so
// it is given less room than a piece, whose summary is deliberately short.
const DIRECT_BYTES = Number(process.env.WB_COMPACT_DIRECT_BYTES ?? 393216);
// The time one piece is expected to take, used to pick a width that finishes
// every piece inside the window. Measured on a real piece with the short
// summary instruction: 23 s total (7 s prefill, 8 s reasoning, 8 s writing).
// The share of the window one piece may take; the rest is left for the merge.
const PIECE_SHARE = 0.75;

// widthFor answers how many pieces to summarise at once so that all of them
// are expected to finish inside the window, with room left for the merge, and
// never wider than the slots the accounts actually have.
export function widthFor(pieces, windowMs = CHAIN_MAX_MS, slots = accountSlots()) {
  if (pieces <= 1) return 1;
  // As many at once as the accounts take, so the pieces finish in the fewest
  // waves and the merge gets the rest of the window. Never wider than the
  // slots: a request beyond them only waits in the account's queue, and it
  // would still be running against the window while it waits.
  return Math.max(1, Math.min(pieces, slots));
}

// accountSlots is how many requests the signed-in accounts take at once. The
// pool allows four in flight per account; disabled and cooling ones take none.
// accountSlots is how many pieces to run at once. The pool lets four requests
// in flight per account, but on live runs four pieces per account at once
// caused a piece to stall mid-answer and added 150 s; two per account did not.
// So a compaction keeps two per live account, four at most across two of them.
export function accountSlots() {
  if (process.env.WB_COMPACT_SLOTS) return Math.max(1, Number(process.env.WB_COMPACT_SLOTS) || 1);
  let live = 0;
  try {
    live = getStore().accounts.filter((a) => !a.disabled && !a.needsLogin && !(a.cooldownUntil > Date.now())).length;
  } catch {}
  return Math.max(1, live * 2);
}

// pieceBudget is how long one piece may take when `width` pieces are in
// flight: enough for the piece itself and for waiting behind the pieces that
// go first when the accounts take fewer at once than the width asks for.
// PIECE_HANG_MS is how long a piece may wait for its first byte before it is
// given up as hung. A piece that has begun to answer is slow, not hung: cutting
// it in two throws the work away and starts over, which cost more than it
// saved on a live run (two slow pieces were cut at 90 s and finished at
// 173 s). So a piece keeps its slot until the pieces' share of the window is
// spent, and only a piece that never began is cut early.
const PIECE_HANG_MS = Number(process.env.WB_COMPACT_PIECE_HANG_MS ?? 60000);

export function pieceBudget(width, windowMs = CHAIN_MAX_MS, slots = accountSlots()) {
  // The pieces have this share of the window between them. A piece may wait
  // behind other pieces when the accounts take fewer requests at once than the
  // width asks for, so it gets the time of one wave per wave of waiting, but
  // never more than the share itself: the merge needs the rest.
  const share = Math.floor(windowMs * PIECE_SHARE);
  const waves = Math.max(1, Math.ceil(width / slots));
  return Math.min(PIECE_MAX_MS * waves, share);
}
// The output a piece summary may have. This has to cover the model's
// reasoning as well as its text: these models reason before they answer, and a
// piece of real history set one reasoning for 16 000 characters with 4096
// tokens as the cap — it ran out mid-thought and answered with no text at all
// (finish_reason "length"), which is what made every piece fail at first.
// A summary of one piece is a few thousand tokens of text, so this leaves the
// reasoning several times that.
const PIECE_MAX_TOKENS = Number(process.env.WB_COMPACT_PIECE_TOKENS ?? 24000);
// Time one piece may take in all. Pieces wait for a slot on an account before
// they are even sent — an account takes four requests at once — so a piece
// that waits gets the time of the wave ahead of it as well. Measured through
// this proxy, a piece answered in 23–75 s when it had a slot at once and in
// up to 125 s when eight ran against two accounts.
const PIECE_MAX_MS = Number(process.env.WB_COMPACT_PIECE_MS ?? 150000);

const bytesOf = (s) => Buffer.byteLength(String(s ?? ""));

// instructionOf returns the harness's own summarisation instruction from the
// last user message, or "" when the message does not carry one.
//
// ZCode appends a fixed instruction to the last tool result. It begins at the
// first line that starts with "Your task is to create a detailed summary"; it
// runs to the end of the message. Other harnesses put the instruction in the
// whole last message, so a last message that is short counts as one too.
export function instructionOf(body) {
  const msgs = Array.isArray(body?.messages) ? body.messages : [];
  for (let i = msgs.length - 1; i >= 0; i--) {
    if (msgs[i]?.role !== "user") continue;
    const text = textOf(msgs[i].content);
    const at = text.indexOf("Your task is to create a detailed summary");
    if (at !== -1) return text.slice(at).trim();
    if (bytesOf(text) <= 8192) return text.trim();
    return "";
  }
  return "";
}

// The piece instruction asks for the same things the harness asks for, about
// one part of the conversation, and names what is left out.
function pieceInstruction(original) {
  const base = original || "Your task is to create a detailed summary of the conversation so far.";
  return [
    "You are summarising ONE PART of a long conversation that has been cut into pieces.",
    "A later step merges your summary with the summaries of the other parts, so write for that reader: it has not seen this part.",
    "Order: the most important things first. A later step keeps only the first part of what you write, so anything that matters must not be last.",
    "Keep every concrete detail a continuation needs: requests, decisions, file names, paths, identifiers, commands, error messages and their fixes, and any constraint stated verbatim.",
    "Mark clearly where this part begins or ends in the middle of something, and never invent what happened in the other parts.",
    "Write at most 600 words, as one compact summary in plain prose. Do not write the sections, the <analysis> block or the <summary> tags the instruction below asks for: those belong to the final summary, not to this one.",
    "Do not reason at length: think in at most three short sentences, then write. Do not call any tool.",
    "",
    "For orientation only, this is the instruction the final summary has to satisfy. Take its idea of what matters, not its format:",
    "",
    base,
  ].join("\n");
}

// splitMessages cuts messages into runs of at most `limit` bytes without
// splitting a message, except for a single message larger than the limit,
// which is cut by characters. The first message (the system prompt) is kept
// apart and is not part of the runs: the model receives it with every piece.
export function splitMessages(messages, limit = CHUNK_BYTES) {
  const runs = [];
  let current = [];
  let size = 0;
  const push = () => {
    if (current.length) runs.push(current);
    current = [];
    size = 0;
  };
  for (const m of messages) {
    const n = bytesOf(textOf(m?.content)) + 64;
    if (n > limit) {
      push();
      const text = textOf(m.content);
      for (let at = 0; at < text.length; at += limit) {
        runs.push([{ ...m, content: text.slice(at, at + limit) }]);
      }
      continue;
    }
    if (size + n > limit) push();
    current.push(m);
    size += n;
  }
  push();
  return runs;
}

// runsOf is the whole plan for one body: the history split into pieces, and
// the system prompt that goes with every one of them.
//
// Only the leading system prompt is repeated with every piece. A harness also
// plants system messages in the middle of a conversation (reminders, tool
// notes); those belong where they are and stay in the history, in order —
// repeating 200 KB of them with every piece turned a 256 KB piece into one of
// 465 KB, which is exactly the size that answers slowly or not at all.
//
// The harness's instruction is taken out of the last message. It is asked for
// separately (see instructionOf and pieceInstruction), so a piece that read it
// as part of the conversation summarised it: live summaries ended with the
// instruction quoted back as if it were something the conversation was about.
export function runsOf(body) {
  const msgs = (Array.isArray(body?.messages) ? body.messages : []).filter(Boolean);
  const system = [];
  const rest = [];
  let leading = true;
  for (const m of msgs) {
    const isSystem = m.role === "system" || m.role === "developer";
    if (leading && isSystem) {
      system.push(m);
      continue;
    }
    leading = false;
    rest.push(m);
  }
  return { system, runs: splitMessages(withoutInstruction(rest)) };
}

// The instruction ZCode appends to the last tool result opens with this line
// and runs to the end of the message; "Your task is to create a detailed
// summary" comes a few lines into it.
const INSTRUCTION_OPEN = "CRITICAL: Respond with TEXT ONLY.";
const INSTRUCTION_MARK = "Your task is to create a detailed summary";

// instructionStart answers where the summarisation instruction begins inside
// the text of the last user message, or -1 when the message carries none.
function instructionStart(text) {
  const open = text.indexOf(INSTRUCTION_OPEN);
  if (open !== -1 && text.indexOf(INSTRUCTION_MARK) > open) return open;
  return text.indexOf(INSTRUCTION_MARK);
}

// withoutInstruction takes the harness's instruction out of the last user
// message, leaving what the conversation actually ended with (the last tool
// result, a note that the request was interrupted) for the pieces to summarise.
// A message that is nothing but the instruction is left out.
export function withoutInstruction(messages) {
  const out = messages.slice();
  for (let i = out.length - 1; i >= 0; i--) {
    if (out[i]?.role !== "user") continue;
    const text = textOf(out[i].content);
    const at = instructionStart(text);
    if (at === -1) return out;
    const head = text.slice(0, at).trimEnd();
    if (head) out[i] = { ...out[i], content: head };
    else out.splice(i, 1);
    return out;
  }
  return out;
}

// needsChunking answers whether this request is better served in pieces.
export function needsChunking(body) {
  if (!CHUNK_ENABLED) return false;
  return bytesOf(JSON.stringify(body?.messages ?? "")) > DIRECT_BYTES;
}

// answerText reads one whole answer through the usual path and returns its
// text. Every piece and the merge are asked in "free": in "credit" mode a
// request for the twin's paid half was sent to every account first, answered
// with "credits exhausted" on the ones without a balance, and only then served
// by the zero-credit twin — one wasted upload of the whole piece per account.
// These are the proxy's own requests, so they never spend credits. A piece
// carries no tools, so the answer is always text.
//
// `reopen` is how many times a stalled answer is opened again here. A piece
// passes 0, because summarizePiece decides a piece's retries itself and moves
// them to another account; the merge passes 1, as any request does.
//
// An answer is refused when it carries no text: the service opened the stream
// and closed it without writing anything, or — more often — the model spent its
// whole output budget on reasoning and was cut off before the answer
// (finish_reason "length"). Such an answer is marked `exhausted` so the caller
// does not mistake it for a piece that was too big to read.
// A piece is a short summary: once it has begun to write, a healthy stream
// sends a frame every second or two. Two minutes of silence is already odd on
// a regular chat; on a piece of a compaction a minute means it is done.
const PIECE_IDLE_MS = Number(process.env.WB_COMPACT_PIECE_IDLE_MS ?? 60000);
// How many pieces one account is asked at once. The pool lets an account take
// four requests at a time, and with the first account always chosen first, all
// four pieces of a wave landed on it: on live runs that account began every
// piece and then fell silent on one of them, while the second account sat
// idle. Two per account spreads a wave over both, and leaves each account
// room to answer what it is asked. Primary-first order is kept: the first
// account takes its two, then the next one is used.
const PIECE_PER_ACCOUNT = Number(process.env.WB_COMPACT_PER_ACCOUNT ?? 2);

async function answerText(body, { signal, maxTokens, deadline, onBegin, onAnswer, skip, onAccount, onHandle, inflight, reopen = 0 }) {
  const attempt = { ...body, max_tokens: maxTokens, stream: true };
  delete attempt.tools;
  delete attempt.tool_choice;
  attempt.stream_options = { include_usage: true };
  // The account serving each attempt is reported as soon as the pool picks it,
  // before the headers arrive, so even a piece that hung before its first byte
  // knows which account it was on. What has arrived when an attempt fails is
  // kept the same way, so the reason can be told apart: nothing at all, a
  // little, or a long reasoning that never reached its text.
  let handle = null;
  try {
    return await withStallRetry(
      (until) => chatCompletion(attempt, { signal, deadline, until, mode: "free", onFirstByte: onBegin, idleMs: PIECE_IDLE_MS, skip, onAttempt: (a) => onAccount?.(a?.id ?? null), inflight }),
      async (h) => {
        handle = h;
        onHandle?.(h);
        const whole = await collectStream(h.res, { model: h.model });
        const finish = whole?.choices?.[0]?.finish_reason ?? null;
        const content = whole?.choices?.[0]?.message?.content ?? "";
        const text = typeof content === "string" ? content : textOf(content);
        const reasoning = whole?.choices?.[0]?.message?.reasoning_content ?? "";
        onAnswer?.({ finish, text: text.length, reasoning: reasoning.length, usage: whole?.usage ?? null });
        if (!text.trim()) throw emptyAnswer(finish);
        return text;
      },
      { signal, deadline, max: reopen },
    );
  } catch (e) {
    if (e && typeof e === "object" && handle?.res?.stats) e.stats = handle.res.stats;
    throw e;
  }
}

// progress describes what an answer that was given up on had received, for
// the trace: it tells a request that was sent nothing from one that reasoned
// for its whole time without reaching its text.
const progress = (s) =>
  s ? `${s.bytes} B in ${s.frames} frames, ${s.reasoning} chars of reasoning, ${s.content} of text, last read ${s.lastAt ? Math.round((Date.now() - s.lastAt) / 1000) : "-"} s ago, ${s.pulls} read(s), ${s.started - s.ended} still open` : "nothing received";


// emptyAnswer is an answer that carried no text: the service opened the stream
// and closed it without writing anything, or — more often — the model spent
// its whole output budget on reasoning and was cut off before the answer
// (finish_reason "length"). It is marked `exhausted` so the caller does not
// mistake it for a piece that was too big to read, and `stalled` so it is
// reopened once like any other failed attempt.
function emptyAnswer(finish) {
  const e = new Error(
    finish === "length"
      ? "WorkBuddy used the whole output budget on reasoning and wrote no summary"
      : "WorkBuddy returned an empty summary",
  );
  e.code = "stream_stalled";
  e.status = 502;
  e.stalled = true;
  e.exhausted = finish === "length";
  return e;
}

// MERGE_BYTES is the most the single merge is asked to read. Above it the
// summaries are halved first. The harness's own instruction is about 6 KB of
// this; eight summaries of 600 words are about 25 KB.
const MERGE_BYTES = Number(process.env.WB_COMPACT_MERGE_BYTES ?? 65536);
// SUMMARY_CHARS is the most of a piece's answer that is kept. The model is
// asked for 600 words and on a live run wrote 7 500–9 500 characters (about
// 1 200 words) anyway; the merge does not need the rest, and keeping it made
// the merge three times the size. 4 000 characters is about 650 words.
const SUMMARY_CHARS = Number(process.env.WB_COMPACT_SUMMARY_CHARS ?? 4000);

// clip keeps the head of a piece's answer, where a summary puts its
// substance, and marks that it was cut so the merge does not read it as whole.
export function clip(text, limit = SUMMARY_CHARS) {
  const t = String(text ?? "").trim();
  if (t.length <= limit) return t;
  const cut = t.slice(0, limit);
  const at = cut.lastIndexOf("\n");
  return `${at > limit * 0.6 ? cut.slice(0, at) : cut}\n[... this part's summary was longer and is cut here]`;
}


// bounded reads one answer under its own timer: when the time is up the
// upstream request is dropped with it, and the caller learns that the answer
// took too long instead of waiting for the harness to cut the request. The
// merge is not cut in two — it is already the smallest form — so a merge that
// runs out of time is given up with a clear error.
// MERGE_ATTEMPT_MS is the least ONE attempt of the final merge is given. On
// live runs a healthy merge finished 58–110 s after it began, and wrote
// 35 000 characters of text doing it; one that was still running at 220 s
// never finished at all. An attempt cut at 110 s while it was writing was
// measured to have all but finished, so it is given more when the window has it.
const MERGE_ATTEMPT_MS = Number(process.env.WB_COMPACT_MERGE_MS ?? 110000);
// MERGE_MAX_MS is the most one attempt is given, and MERGE_RETRY_MS is what a
// second attempt on another account needs: on live runs that answered in
// about 60 s. So an attempt gets up to MERGE_MAX_MS only while enough window
// is left for a retry after it; with too little for a retry, the first
// attempt keeps all that is left, because cutting it would leave nothing to
// replace it with.
const MERGE_MAX_MS = Number(process.env.WB_COMPACT_MERGE_MAX_MS ?? 150000);
const MERGE_RETRY_MS = Number(process.env.WB_COMPACT_MERGE_RETRY_MS ?? 70000);
// A merge reads about 40 KB, which a healthy account begins to answer in about
// ten seconds, so an attempt that has not begun after PIECE_HANG_MS is given
// up as early as a piece is.

// mergeAttemptMs is how long this attempt of the merge may take, given what is
// left of the window.
export function mergeAttemptMs(room) {
  if (room <= 0) return 0;
  // too little window for a retry after this attempt: it takes all there is
  if (room - MERGE_RETRY_MS < MERGE_ATTEMPT_MS) return room;
  return Math.min(MERGE_MAX_MS, room - MERGE_RETRY_MS);
}

async function bounded(body, { signal, deadline, budget, maxTokens, onAnswer, onRetry }) {
  let skip;
  for (let round = 0; ; round += 1) {
    // every attempt gets its own ceiling, so one stuck attempt cannot spend
    // the whole window and leave the retry with nothing
    const left = Math.min(budget ?? deadline - Date.now(), mergeAttemptMs(deadline - Date.now()), deadline - Date.now());
    if (left <= 0) throw new Error("WorkBuddy did not answer in time");
    const own = new AbortController();
    // referenced on purpose: while this answer is waited on, the process has
    // work to do and must not exit underneath it
    const timer = setTimeout(() => own.abort(pieceTimeout()), left);
    let began = false;
    const hang = setTimeout(() => {
      if (!began) own.abort(pieceTimeout());
    }, Math.min(PIECE_HANG_MS, left));
    const joined = signal ? AbortSignal.any([signal, own.signal]) : own.signal;
    // the account serving this attempt, known before the headers arrive
    let used = null;
    let stats = null;
    // the merge's own silence watch, for the reason a piece has one
    const watch = watchSilence({
      began: () => began,
      lastAt: () => stats?.lastAt ?? 0,
      limit: PIECE_IDLE_MS,
      onStall: (quiet) => own.abort(silenceError(quiet)),
    });
    try {
      return await answerText(body, {
        signal: joined,
        maxTokens,
        deadline,
        skip,
        // the retry is decided here, where the account is known and left out
        reopen: 0,
        onAnswer,
        onHandle: (h) => { stats = h?.res?.stats ?? stats; },
        onBegin: () => { began = true; },
        onAccount: (id) => { used = id; },
        inflight: PIECE_PER_ACCOUNT,
      });
    } catch (err) {
      // this attempt's own timer fired: that is a stalled answer like any
      // other, and it is what makes the retry on another account worthwhile
      const e = own.signal.aborted && !signal?.aborted ? Object.assign(own.signal.reason, stats ? { stats } : {}) : err;
      // A merge that stalled is asked once more. The account it stalled on is
      // left out when another one is left to serve it: the same small request
      // answers in about a minute on a healthy account, so the account is what
      // was wrong. With no other account the retry takes any of them.
      const next = new Set([...(skip ?? []), used].filter(Boolean));
      const received = e?.stats ?? stats;
      if (round === 0 && e?.stalled && !e?.exhausted && !signal?.aborted) {
        onRetry?.({ account: used, began, message: e?.message, received: progress(received) });
        skip = used && anotherAccount(next) ? next : skip;
        continue;
      }
      throw e;
    } finally {
      watch();
      clearTimeout(timer);
      clearTimeout(hang);
    }
  }
}

// summarizePiece summarizes one run. A piece that runs out of time is cut in
// two and each half is summarized on its own, down to a single message. An
// answer that carried no text is not cut: the size of the piece is not what
// went wrong, so a smaller piece would answer the same way.
async function summarizePiece(run, { body, system, instruction, signal, deadline, until, budget, depth = 0, onBegin, retried = false, skip }) {
  const messages = [...system, ...run, { role: "user", content: instruction }];
  const piece = { model: body.model, messages, temperature: body.temperature, top_p: body.top_p };
  // `budget` is what this piece may take in all, retries and halves included;
  // `until` is the end of the pieces' share of the window, which a piece must
  // not run past, or the merge would have nothing left. A piece that is asked
  // again or cut hands on what is left of its own budget, so nothing a failed
  // piece starts can run into the merge's share.
  const room = Math.min(until ?? deadline, deadline) - Date.now();
  const left = Math.min(budget ?? PIECE_MAX_MS, room);
  if (left <= 0) throw new Error("WorkBuddy did not answer in time");
  // The piece gets its own abort: when its time is up, the upstream request is
  // dropped with it instead of running on against the account behind us. The
  // timer is referenced on purpose: while a piece is being waited on, this
  // process has work to do and must not exit underneath it.
  const own = new AbortController();
  const limit = left;
  let began = false;
  const timer = setTimeout(() => own.abort(pieceTimeout()), limit);
  const hang = setTimeout(() => {
    if (!began) own.abort(pieceTimeout());
  }, Math.min(PIECE_HANG_MS, limit));
  const startedAt = Date.now();
  const joined = signal ? AbortSignal.any([signal, own.signal]) : own.signal;
  // the account whose request this is, known as soon as the pool has picked one
  let used = null;
  let handle = null;
  // A silence watch of its own, as a second line behind the stream's idle
  // deadline. That deadline lives inside the read that waits on upstream, and
  // it was found not to be running at all on live runs: a pull that handed on
  // nothing was never repeated (fixed in recordUsage, which now reads on), so
  // no read was waiting and a piece sat silent until its whole budget was
  // gone. This measures the silence from the outside instead, so that a piece
  // which has begun and received nothing for PIECE_IDLE_MS is given up on
  // whatever became of the read.
  const watch = watchSilence({
    began: () => began,
    lastAt: () => handle?.res?.stats?.lastAt ?? 0,
    limit: PIECE_IDLE_MS,
    onStall: (quiet) => own.abort(silenceError(quiet)),
  });
  try {
    try {
      return await answerText(piece, {
        signal: joined,
        maxTokens: PIECE_MAX_TOKENS,
        deadline,
        skip,
        onAccount: (id) => { used = id; },
        onBegin: () => { began = true; onBegin?.(); },
        onHandle: (h) => { handle = h; },
        inflight: PIECE_PER_ACCOUNT,
      });
    } catch (e) {
      // The piece's own timer fired. Upstream that reads as a cancelled
      // request; here it means the piece is too big for its time. What had
      // arrived by then is carried over, for the trace.
      if (own.signal.aborted && !signal?.aborted) {
        const own_ = own.signal.reason;
        own_.stats = e?.stats ?? handle?.res?.stats ?? null;
        throw own_;
      }
      throw e;
    }
  } catch (e) {
    if (signal?.aborted) throw e;
    if (e && typeof e === "object" && used && !e.account) e.account = used;
    const again = e?.stalled && deadline - Date.now() > 0;
    const leftOut = new Set([...(skip ?? []), e?.account].filter(Boolean));
    const elsewhere = anotherAccount(leftOut);
    // what is left of this piece's own budget once this attempt is done for,
    // and of the pieces' share of the window
    const spent = Date.now() - startedAt;
    const spare = left - spent;
    const roomLeft = room - spent;
    const took = `after ${(spent / 1000).toFixed(1)} s${began ? ", it had begun to answer" : ", it never began"} [${progress(e?.stats)}]`;
    // An answer that spent its whole budget on reasoning is not the account's
    // fault, so it is asked again on any account and is never cut: the size of
    // the piece is not what went wrong.
    // A piece that hung is asked again on another account whenever one is
    // left. Cutting it instead says the piece was too big, and on live runs
    // that was not what was wrong: a piece that had begun and then fell silent
    // had spent most of its budget by then, so the retry gets at least two
    // hang limits even beyond what the first attempt left of the piece's
    // budget — never beyond the pieces' share of the window, which the merge
    // needs. Only when less than one hang limit is left is there no room for a
    // retry that could even wait for its first byte.
    const move = !e?.exhausted && elsewhere;
    // (capped by what is left of the pieces' share when the piece is asked again)
    const retryBudget = Math.max(spare, 2 * PIECE_HANG_MS);
    if (again && !retried && (e?.exhausted || roomLeft >= PIECE_HANG_MS)) {
      log(`piece ${e?.exhausted ? "reasoned too long" : "hung"} ${took} (${run.length} messages, account ${e?.account ?? "?"}): ${e?.message ?? e}; asking it again${move ? " on another account" : ""}`);
      return summarizePiece(run, { body, system, instruction, signal, deadline, until, budget: Math.min(retryBudget, roomLeft), depth, retried: true, skip: move ? leftOut : skip, onBegin });
    }
    // Only a piece that hung twice is cut: an upstream error or a second
    // answer without text is not about the size of the piece.
    if (again && !e?.exhausted && run.length > 1 && depth < 6) {
      // the halves inherit the left-out accounts while that still leaves one
      // to serve them; with none left, a half is small enough to try anywhere
      const carry = anotherAccount(leftOut) ? leftOut : skip;
      // The halves are asked at the same time, so each gets what is left of
      // the pieces' share, and at least two hang limits: a half can still be
      // asked again before it is given up on.
      const halfBudget = Math.max(2 * PIECE_HANG_MS, roomLeft);
      log(`cutting a piece that hung ${took} (${run.length} messages, account ${e?.account ?? "?"}): ${e?.message ?? e}`);
      const half = (part) => summarizePiece(part, { body, system, instruction, signal, deadline, until, budget: halfBudget, depth: depth + 1, skip: carry, onBegin });
      const [first, second] = await Promise.all([half(run.slice(0, mid(run))), half(run.slice(mid(run)))]);
      return `${first}\n\n--- continued ---\n\n${second}`;
    }
    log(`piece giving up ${took} (${run.length} messages, account ${e?.account ?? "?"}): ${e?.message ?? e}`);
    throw e;
  } finally {
    watch();
    clearTimeout(timer);
    clearTimeout(hang);
  }
}

// watchSilence gives up on an answer that has begun and then stopped
// receiving anything, measured from outside the read: it looks at when the
// last chunk arrived, not at what the reader is doing. It returns its own stop
// function. The timer is referenced on purpose: while it guards an answer,
// the process has work to do.
function watchSilence({ began, lastAt, limit, onStall }) {
  const beat = setInterval(() => {
    const last = lastAt();
    if (!last || !began()) return;
    const quiet = Date.now() - last;
    if (quiet >= limit) onStall(quiet);
  }, Math.min(1000, limit));
  return () => clearInterval(beat);
}

// silenceError is what the watch gives an answer up with: marked `stalled`,
// like a silence the stream itself measured, so it is asked again on another
// account.
function silenceError(quietMs) {
  const e = new Error(`WorkBuddy stopped answering: no data for ${Math.round(quietMs / 1000)} s after it began`);
  e.code = "stream_stalled";
  e.status = 504;
  e.stalled = true;
  return e;
}

// mid is where a run is cut in two.
const mid = (run) => Math.floor(run.length / 2);

// anotherAccount answers whether any account is left to serve a retry once
// `skip` is left out: a disabled, refused or cooling account is no choice.
function anotherAccount(skip) {
  try {
    return getStore().accounts.some((a) => !a.disabled && !a.needsLogin && !(a.cooldownUntil > Date.now()) && !skip.has(a.id));
  } catch {
    return false;
  }
}

// pieceTimeout is what a piece is answered with when its own time runs out.
// It is marked `stalled`, like a measured silence: the piece is cut smaller.
function pieceTimeout() {
  const e = new Error("WorkBuddy stopped answering: a piece of the summary took too long");
  e.code = "stream_stalled";
  e.status = 504;
  e.stalled = true;
  return e;
}

// pool runs `fn` over the items, `width` at a time. Every item is run even
// when one of them fails: the others are separate requests that answer on
// their own, and their results are what a retry of the failed one is merged
// with. The first failure is rethrown once all of them have finished.
async function pool(items, width, fn) {
  const out = new Array(items.length);
  let next = 0;
  let firstError = null;
  const worker = async () => {
    for (;;) {
      const i = next++;
      if (i >= items.length) return;
      try {
        out[i] = await fn(items[i], i);
      } catch (e) {
        firstError ??= e;
        // a cancelled request ends everything; anything else leaves the
        // other pieces to finish
        if (e?.name === "AbortError") throw e;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(width, items.length) }, worker));
  if (firstError) throw firstError;
  return out;
}

// log traces one compaction in the service journal: how it was cut, every
// piece as it finishes, and the merge. A compaction that fails leaves nothing
// else behind, because nothing reaches the harness until it is complete.
const log = (msg) => {
  if (process.env.WB_QUIET === "1") return;
  console.log(`  compact: ${msg}`);
};

// compactChunked answers a compaction request in pieces and returns the final
// summary text.
export async function compactChunked(body, { signal, deadline = Date.now() + CHAIN_MAX_MS } = {}) {
  const startedAt = Date.now();
  const elapsed = () => ((Date.now() - startedAt) / 1000).toFixed(1) + " s";
  const { system, runs } = runsOf(body);
  const instruction = instructionOf(body);
  const pieceAsk = pieceInstruction(instruction);

  // 1. every run summarized on its own, several at a time, in order
  const windowLeft = deadline - Date.now();
  const width = widthFor(runs.length, windowLeft);
  // the pieces get their share of the window; the budget shrinks with it, so
  // a piece started late is not given the time of one started first
  const piecesUntil = Date.now() + windowLeft * PIECE_SHARE;
  log(`${(bytesOf(JSON.stringify(body?.messages ?? "")) / 1048576).toFixed(2)} MB cut into ${runs.length} pieces, ${width} at a time`);
  let done = 0;
  const parts = await pool(runs, width, (run, i) => {
    if (signal?.aborted) throw Object.assign(new Error("request cancelled"), { name: "AbortError" });
    const size = run.reduce((a, m) => a + bytesOf(textOf(m?.content)) + 64, 0);
    const left = piecesUntil - Date.now();
    const budget = Math.min(pieceBudget(width, deadline - Date.now()), left);
    const beganAt = { at: 0 };
    return summarizePiece(run, { body, system, instruction: pieceAsk, signal, deadline, until: piecesUntil, budget, onBegin: () => { beganAt.at = Date.now(); } })
      .then((text) => {
        done += 1;
        const kept = clip(text);
        const first = beganAt.at ? ((beganAt.at - startedAt) / 1000).toFixed(1) : "-";
        log(`piece ${i + 1} done at ${elapsed()} (first byte at ${first} s): ${size} B -> ${text.length} chars, ${kept.length} kept (${done}/${runs.length})`);
        return `### Part ${i + 1} of ${runs.length}\n\n${kept}`;
      })
      .catch((e) => {
        log(`piece ${i + 1} FAILED at ${elapsed()} (${size} B, ${run.length} messages): ${e?.message ?? e}`);
        throw e;
      });
  });

  // 2. the partial summaries merged into the one answer the harness receives.
  //
  // The merge has to be ONE small request. Folding the summaries pairwise was
  // tried and was worse: every fold was still a request of its own, so eight
  // pieces meant three rounds of 30–50 s, and the window ran out before the
  // last one. What makes the single merge reliable is the size of what it
  // reads, and that is decided by the pieces: each is asked for a short
  // summary and trimmed to it (see pieceInstruction and clip), so eight of
  // them are about 25 KB, which merges in about 20 s.
  const summary = await mergeOnce(parts);
  log(`merged summary ready at ${elapsed()}: ${summary.length} chars`);
  return summary;

  // mergeOnce merges the partial summaries into one; while there are too many
  // to merge at once, the extras are merged into the last one first.
  async function mergeOnce(level) {
    if (deadline - Date.now() <= 0) throw new Error("WorkBuddy did not answer in time");
    const ask = mergeAsk(level, instruction);
    if (bytesOf(ask) <= MERGE_BYTES || level.length <= 2) {
      log(`merging ${level.length} partial summaries (${bytesOf(ask)} B) at ${elapsed()}`);
      const merged = { model: body.model, messages: [...system, { role: "user", content: ask }], temperature: body.temperature, top_p: body.top_p };
      // the merge is the one answer the harness receives, so it gets a share
      // of the harness's own output budget, under its own deadline
      // The merge is the harness's own summary, so it gets the harness's own
      // output budget: it has to cover the model's reasoning as well as a
      // document with nine sections, and a third of the budget spent on
      // reasoning alone left the merge with no text at all.
      const maxTokens = body.max_tokens ?? 32000;
      return asSummary(
        await bounded(merged, {
          signal,
          deadline,
          budget: deadline - Date.now(),
          maxTokens,
          onAnswer: (a) => log(`merge answered: finish ${a.finish}, ${a.text} chars of text, ${a.reasoning} chars of reasoning`),
          onRetry: (r) => log(`merge ${r.began ? "stalled after it began" : "hung before it began"} (account ${r.account ?? "?"}) [${r.received}] at ${elapsed()}; asking it again on another account`),
        }),
      );
    }
    // too much to read at once: merge the summaries two at a time into half
    // as many, in parallel, then merge those
    const pairs = [];
    const carried = [];
    for (let i = 0; i < level.length; i += 2) {
      if (i + 1 < level.length) pairs.push(level.slice(i, i + 2));
      else carried.push(level[i]);
    }
    log(`${bytesOf(ask)} B is too much for one merge; halving ${level.length} into ${pairs.length} at ${elapsed()}${carried.length ? ` (+${carried.length} carried over)` : ""}`);
    // A summary left without a neighbour is carried over as it is: asking it to
    // merge with nothing would spend a request and change nothing.
    const half = await pool(pairs, width, async (pair) => {
      const merged = { model: body.model, messages: [...system, { role: "user", content: mergeAsk(pair, instruction, true) }], temperature: body.temperature, top_p: body.top_p };
      return (await bounded(merged, { signal, deadline, budget: deadline - Date.now(), maxTokens: PIECE_MAX_TOKENS, onRetry: () => log(`a fold stalled at ${elapsed()}; asking it again on another account`) })).trim();
    });
    return mergeOnce([...half, ...carried]);
  }
}

// mergeAsk is the message that merges partial summaries into one. With
// `intermediate` it merges a pair into one shorter summary for the next round:
// every round halves the count, so the text has to shrink with it, or the
// final merge would be as large as the one this fold replaced.
export function mergeAsk(parts, instruction, intermediate = false) {
  const lines = intermediate
    ? [
        "Below are summaries of adjacent parts of one long conversation. Merge them into ONE continuous summary of at most about 600 words.",
        "Keep every concrete detail a continuation needs: requests, decisions, file names, paths, identifiers, commands, errors and fixes, and constraints stated verbatim. Do not drop facts and do not invent any. Keep the order.",
        "Do not reason at length: think in at most three short sentences, then write. Plain text only, no tools.",
        "",
        ...parts.flatMap((p, i) => [`--- summary ${i + 1} ---`, p, ""]),
      ]
    : [
        "The conversation below was too long to read at once, so it was cut into parts and each part was summarized separately. The partial summaries are below in order. Write ONE summary of the WHOLE conversation from them.",
        "",
        ...parts.flatMap((p) => [p, ""]),
        "=== the instruction ===",
        instruction || "Your task is to create a detailed summary of the conversation so far.",
        "",
        "Output format: respond with plain text only, no tools. Write only the summary, wrapped in <summary> and </summary>; do not write the <analysis> block. Reason briefly before you write. The <summary> block is required: the caller reads only that block.",
      ];
  return lines.filter(Boolean).join("\n");
}

// asSummary makes sure the merged answer is in the form a harness reads.
//
// ZCode takes the text between <summary> and </summary> and drops an
// <analysis> block; an answer that has neither is taken as a whole, but only
// when it made no tool calls. The merge is asked for that form, and this makes
// certain of it: an answer without the block is the summary itself.
export function asSummary(text) {
  let t = String(text ?? "").trim();
  t = t.replace(/<analysis>[\s\S]*?<\/analysis>/g, "").trim();
  const block = t.match(/<summary>([\s\S]*?)<\/summary>/);
  if (block) return block[1].trim();
  return t;
}

