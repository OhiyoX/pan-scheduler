import test from "node:test";
import assert from "node:assert/strict";
import {
  formatCookies, missingCookie, originFor, selectCookies,
} from "../../../../browser-extension/lib/cookies.mjs";

const FUTURE = Math.floor(Date.now() / 1000) + 3600;

test("keeps only the adapter cookie names and prefers the pan host", () => {
  const cookies = [
    { name: "BDUSS", value: "parent", domain: ".baidu.com", expirationDate: FUTURE },
    { name: "BDUSS", value: "host", domain: ".pan.baidu.com", expirationDate: FUTURE },
    { name: "BAIDUID", value: "id", domain: ".baidu.com", expirationDate: FUTURE },
    { name: "UNRELATED", value: "x", domain: ".baidu.com", expirationDate: FUTURE },
  ];
  const selected = selectCookies(cookies, "baidu");
  assert.deepEqual(selected.map((cookie) => `${cookie.name}=${cookie.value}`), [
    "BDUSS=host", "BAIDUID=id",
  ]);
  assert.equal(formatCookies(cookies, "baidu"), "BDUSS=host; BAIDUID=id");
});

test("drops expired cookies and reports a missing login marker", () => {
  const expired = [{ name: "BDUSS", value: "old", domain: ".baidu.com", expirationDate: 1 }];
  assert.equal(selectCookies(expired, "baidu").length, 0);
  assert.match(missingCookie(expired, "baidu"), /BDUSS/);
  assert.equal(missingCookie([
    { name: "BDUSS", value: "ok", domain: ".baidu.com", expirationDate: FUTURE },
  ], "baidu"), null);
});

test("quark uses __puus as its marker and keeps its cookie order", () => {
  const cookies = [
    { name: "__uid", value: "u", domain: ".quark.cn", expirationDate: FUTURE },
    { name: "__puus", value: "token", domain: ".quark.cn", expirationDate: FUTURE },
  ];
  assert.equal(formatCookies(cookies, "quark"), "__puus=token; __uid=u");
  assert.equal(missingCookie(cookies, "quark"), null);
});

test("originFor accepts http(s) bases only", () => {
  assert.equal(originFor("http://localhost:5277"), "http://localhost:5277");
  assert.equal(originFor("https://example.com/app"), "https://example.com");
  assert.equal(originFor("ftp://example.com"), null);
  assert.equal(originFor("not a url"), null);
});
