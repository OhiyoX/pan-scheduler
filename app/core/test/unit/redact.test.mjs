import test from "node:test";
import assert from "node:assert/strict";
import { redact } from "../../src/util/redact.mjs";
import { log } from "../../src/util/log.mjs";

function captureStdout(fn) {
  const original = process.stdout.write;
  const chunks = [];
  process.stdout.write = (chunk) => {
    chunks.push(String(chunk));
    return true;
  };
  try {
    fn();
  } finally {
    process.stdout.write = original;
  }
  return chunks.join("");
}

test("redacts cookies and tokens", () => {
  const text = 'cookie=BDUSS=abc; STOKEN=def token=bp_secret123';
  const out = redact(text);
  assert.ok(!out.includes("abc"));
  assert.ok(!out.includes("def"));
  assert.ok(!out.includes("bp_secret123"));
  assert.match(out, /\[REDACTED\]/);
});

test("redacts sensitive keys recursively and returns a clone", () => {
  const input = { auth: { bduss: "abc", token: "bp_x" }, user: "alice" };
  const out = redact(input);

  assert.equal(typeof out, "object");
  assert.equal(out.auth.bduss, "[REDACTED]");
  assert.equal(out.auth.token, "[REDACTED]");
  assert.equal(out.user, "alice");
  assert.ok(!JSON.stringify(out).includes("abc"));
  assert.ok(!JSON.stringify(out).includes("bp_x"));
  assert.equal(input.auth.bduss, "abc", "input must not be mutated");

  assert.deepEqual(redact([{ password: "hunter2" }, "token=xyz"]), [
    { password: "[REDACTED]" },
    "token=[REDACTED]",
  ]);
  assert.equal(redact({ PAN_ADAPTER_TOKEN: "adapter-secret" }).PAN_ADAPTER_TOKEN, "[REDACTED]");
});

test("redacts JSON-shaped secrets inside strings", () => {
  const out = redact('{"STOKEN":"def"}');
  assert.ok(!out.includes("def"));
  assert.match(out, /\[REDACTED\]/);
  assert.equal(out, '{"STOKEN":"[REDACTED]"}');

  assert.equal(redact('{"token":"bp_abcdefghij"}'), '{"token":"[REDACTED]"}');
  assert.equal(redact("Authorization: Bearer abcdef123456"), "Authorization: [REDACTED]");
});

test("log represents an Error without leaking its message", () => {
  const out = captureStdout(() => log("error", "upstream.failed", {
    err: new Error("request failed token=bp_secret123"),
    cookie: "BDUSS=zzz",
  }));

  assert.ok(!out.includes("bp_secret123"));
  assert.ok(!out.includes("zzz"));
  assert.match(out, /"err":\{"name":"Error","message":"request failed token=\[REDACTED\]"\}/);
});

test("log survives circular fields without throwing or leaking", () => {
  const node = { label: "root", cookie: "BDUSS=secretvalue" };
  node.self = node;

  assert.doesNotThrow(() => redact(node));

  let out;
  assert.doesNotThrow(() => {
    out = captureStdout(() => log("warn", "cycle", { node }));
  });
  assert.ok(!out.includes("secretvalue"));
  assert.match(out, /\[Circular\]/);
  assert.match(out, /"label":"root"/);
});
