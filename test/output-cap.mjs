#!/usr/bin/env node
// test/output-cap.mjs — proactive, model-aware output reservation.

const { normalizeBody, countPromptTokens, listModels, invalidateModels } = await import(new URL("../src/proxy.js", import.meta.url).href + "?" + Math.random());
invalidateModels();

let failures = 0;
function check(name, ok, detail) {
  if (ok) console.log(`ok   ${name}${detail ? "  (" + detail + ")" : ""}`);
  else {
    console.log(`FAIL ${name}${detail ? "  (" + detail + ")" : ""}`);
    failures += 1;
  }
}

const filler = (bytes) => "a".repeat(bytes);
const oneTurn = (bytes, extra = {}) => ({ model: "deepseek-v4.1-flash", messages: [{ role: "user", content: filler(bytes) }], ...extra });

{
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({ code: 0, data: { models: [{ id: "deepseek-v4.1-flash", name: "Deepseek-V4.1-Flash", maxInputTokens: 1_000_000, maxOutputTokens: 393_216 }], agents: [{ name: "cli", models: ["deepseek-v4.1-flash"] }] } }), { status: 200, headers: { "content-type": "application/json" } });
  try {
    await listModels({ force: true });
  } finally {
    globalThis.fetch = originalFetch;
  }
}

// Short chats and unknown models are unchanged.
{
  check("a short chat is not given a cap", normalizeBody(oneTurn(200)).max_tokens === undefined);
  check("unknown model is not assigned a guessed context", normalizeBody(oneTurn(4_300_096, { model: "custom:unlisted-model" })).max_tokens === undefined);
}

// The measured one-message prompt gets a cap within the reported context.
{
  const input = oneTurn(4_300_096);
  const b = normalizeBody(input);
  const prompt = countPromptTokens(input);
  check("a 4.3 MB prompt gets a fitting cap", b.max_tokens > 0 && prompt + b.max_tokens <= 1_000_000, `prompt~${prompt} max_tokens=${b.max_tokens}`);
}

// Multi-message history uses the same model-specific context, not a hard-coded
// 100k ceiling. A live 4.5 MB history with max_tokens 1000 returned 562515
// prompt tokens, showing that the refusal depends on tokenizer and structure.
{
  const input = { model: "deepseek-v4.1-flash", messages: [
    { role: "user", content: filler(2_150_000) },
    { role: "assistant", content: filler(2_150_000) },
    { role: "user", content: filler(200_000) },
  ], max_tokens: 1000 };
  const b = normalizeBody(input);
  check("a multi-turn prompt keeps a fitting explicit cap", b.max_tokens === 1000);
}

// Caller limits that already fit are kept, while an impossible cap is lowered.
{
  check("a fitting caller cap is kept", normalizeBody(oneTurn(4_300_096, { max_tokens: 1000 })).max_tokens === 1000);
  const b = normalizeBody(oneTurn(4_300_096, { max_tokens: 900_000 }));
  const prompt = countPromptTokens(oneTurn(4_300_096));
  check("an impossible caller cap is corrected", b.max_tokens > 0 && prompt + b.max_tokens <= 1_000_000);
  const completion = normalizeBody(oneTurn(4_300_096, { max_completion_tokens: 900_000 }));
  check("max_completion_tokens is translated and fitted", completion.max_completion_tokens === undefined && completion.max_tokens > 0);
}

// An unfit prompt is left for the service to explain; estimates scale with size.
{
  check("an unfittable prompt is not silently clamped", normalizeBody(oneTurn(4_600_000)).max_tokens === undefined);
  const small = countPromptTokens(oneTurn(440_000));
  const big = countPromptTokens(oneTurn(4_400_000));
  check("the estimate tracks prompt size", big > small * 9);
}

if (failures) {
  console.log(`${failures} check(s) failed`);
  process.exit(1);
}
console.log("the output reservation holds");
