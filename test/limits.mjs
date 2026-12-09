#!/usr/bin/env node
// test/limits.mjs — the prompt-length recovery contract.
//
// Preserve every successful request unchanged. If WorkBuddy rejects a request
// with code 11115, retry once with the smallest output cap verified on both
// one-message and multi-message live prompts.

const { isTooLongError, tooLongRescue, normalizeBody } = await import(new URL("../src/proxy.js", import.meta.url).href + "?" + Math.random());

let failures = 0;
function check(name, ok, detail) {
  if (ok) console.log(`ok   ${name}${detail ? "  (" + detail + ")" : ""}`);
  else {
    console.log(`FAIL ${name}${detail ? "  (" + detail + ")" : ""}`);
    failures += 1;
  }
}

const body = { model: "deepseek-v4.1-flash", messages: [{ role: "user", content: "a".repeat(200) }] };

// Normalization leaves short, successful requests alone.
{
  const short = normalizeBody(body);
  check("successful request is not given an automatic output cap", short.max_tokens === undefined);
  check("successful request keeps its messages", short.messages.length === 2 && short.messages[1].content === body.messages[0].content);
}

check("11115 is recognized", isTooLongError(Object.assign(new Error("prompt is too long"), { status: 400, code: 11115 })));
check("other 400 is not recognized", !isTooLongError(Object.assign(new Error("bad parameters"), { status: 400, code: 11133 })));
check("other status is not recognized", !isTooLongError(Object.assign(new Error("prompt is too long"), { status: 503 })));

{
  const rescued = tooLongRescue(body);
  check("rescue uses the verified 8192-token cap", rescued?.max_tokens === 8192, `max_tokens=${rescued?.max_tokens}`);
  check("rescue preserves the prompt", rescued?.messages === body.messages);
  check("original body is unchanged", body.max_tokens === undefined);
}

{
  const alreadySmall = tooLongRescue({ ...body, max_tokens: 8192 });
  check("an already-rescued caller cap is not retried", alreadySmall === null);
}

{
  const larger = tooLongRescue({ ...body, max_tokens: 20000 });
  check("a larger caller cap can be reduced", larger?.max_tokens === 8192);
}

if (process.env.WB_AUTO_OUTPUT === "0") {
  check("the recovery can be disabled", tooLongRescue(body) === null);
}

if (failures) {
  console.log(`${failures} check(s) failed`);
  process.exit(1);
}
console.log("the prompt-length recovery contract holds");
