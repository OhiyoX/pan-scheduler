import test from "node:test";
import assert from "node:assert/strict";
import { createOAuthLimiters, createRateLimiter } from "../../src/oauth/limit.mjs";

test("a bucket allows exactly max hits and then reports the wait", () => {
  let now = 1_000_000;
  const bucket = createRateLimiter({ max: 3, windowMs: 60_000, now: () => now });
  assert.deepEqual(bucket.take("ip").limited, false);
  assert.deepEqual(bucket.take("ip").limited, false);
  assert.deepEqual(bucket.take("ip").limited, false);
  const limited = bucket.take("ip");
  assert.equal(limited.limited, true);
  assert.equal(limited.remaining, 0);
  assert.ok(limited.retryAfterMs > 0 && limited.retryAfterMs <= 60_000);
});

test("windows reset on their own deadline and keys are independent", () => {
  let now = 0;
  const bucket = createRateLimiter({ max: 1, windowMs: 1_000, now: () => now });
  assert.equal(bucket.take("a").limited, false);
  assert.equal(bucket.take("a").limited, true);
  assert.equal(bucket.take("b").limited, false, "another address has its own window");
  now = 1_000;
  assert.equal(bucket.take("a").limited, false, "the window expired");
});

test("reset clears one key", () => {
  let now = 0;
  const bucket = createRateLimiter({ max: 1, windowMs: 1_000, now: () => now });
  bucket.take("a");
  bucket.take("b");
  bucket.reset("a");
  assert.equal(bucket.take("a").limited, false, "reset forgets the count");
  assert.equal(bucket.take("b").limited, true, "other keys keep their count");
});

test("expired entries are pruned so the map cannot grow forever", () => {
  let now = 0;
  const bucket = createRateLimiter({ max: 1, windowMs: 1_000, now: () => now });
  for (let i = 0; i < 300; i += 1) bucket.take(`ip-${i}`);
  now = 2_000;
  bucket.take("fresh");
  assert.ok(bucket.size < 10, `pruned to ${bucket.size} entries`);
});

test("bad limits are rejected instead of silently allowing everything", () => {
  assert.throws(() => createRateLimiter({ max: 0, windowMs: 1_000 }), /max/);
  assert.throws(() => createRateLimiter({ max: 1, windowMs: 0 }), /windowMs/);
  assert.throws(() => createRateLimiter({ max: "x", windowMs: 1_000 }), /max/);
});

test("the published OAuth limits match the design", () => {
  let now = 0;
  const limiters = createOAuthLimiters({ now: () => now });
  for (let i = 0; i < 10; i += 1) assert.equal(limiters.register.take("ip").limited, false);
  assert.equal(limiters.register.take("ip").limited, true);
  for (let i = 0; i < 60; i += 1) assert.equal(limiters.token.take("ip").limited, false);
  assert.equal(limiters.token.take("ip").limited, true);
  for (let i = 0; i < 30; i += 1) assert.equal(limiters.authorize.take("ip").limited, false);
  assert.equal(limiters.authorize.take("ip").limited, true);
});
