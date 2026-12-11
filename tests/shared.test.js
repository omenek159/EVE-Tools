// shared.js: number formatting, escaping, the update check's version comparison, the Combat log fight gap setting.
import "./browser-stub.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { isk, r2, esc, cmpVersion, VERSION_RE, fightGap, setFightGap, FIGHT_GAP } from "../js/shared.js";

test("isk(): shortened ISK values", () => {
  assert.equal(isk(1234567890), "1.23B");
  assert.equal(isk(4500000), "4.5M");
  assert.equal(isk(12345), "12.3k");
  assert.equal(isk(999.5), "999.50");
  assert.equal(isk(-2500000), "-2.5M");
  assert.equal(isk(0), "0.00");
  assert.equal(isk(null), "—");
});

test("r2(): rounds to 2 decimals without float surprises", () => {
  assert.equal(r2(1.005), 1.01);
  assert.equal(r2(0.1 + 0.2), 0.3);
  assert.equal(r2(-1.234), -1.23);
});

test("esc(): HTML special characters", () => {
  assert.equal(esc(`<b>"Tom" & Jerry</b>`), "&lt;b&gt;&quot;Tom&quot; &amp; Jerry&lt;/b&gt;");
});

test("cmpVersion(): newer versions compare greater, part by part", () => {
  const newer = [
    ["2026.12.1", "1.5"],          // the switch to YEAR.MONTH.MINOR
    ["2026.12.10", "2026.12.9"],   // numbers, not text
    ["2027.1.1", "2026.12.5"],
    ["1.5", "1.4"],
    ["1.5.1", "1.5"],              // a missing part counts as 0
  ];
  for (const [a, b] of newer) {
    assert.ok(cmpVersion(a, b) > 0, `${a} newer than ${b}`);
    assert.ok(cmpVersion(b, a) < 0, `${b} older than ${a}`);
  }
  assert.equal(cmpVersion("2026.12.1", "2026.12.1"), 0);
  assert.equal(cmpVersion("1.5", "1.5.0"), 0);
});

test("VERSION_RE reads APP_VERSION from js/version.js", () => {
  const text = readFileSync(new URL("../js/version.js", import.meta.url), "utf8");
  const m = VERSION_RE.exec(text);
  assert.ok(m, "APP_VERSION found");
  assert.match(m[1], /^\d+(\.\d+)+$/);
  assert.equal(VERSION_RE.exec('export const APP_VERSION = "2026.12.1";')[1], "2026.12.1");
});

test("fight gap: default, limits, saved only when not the default", () => {
  const saved = {};
  globalThis.localStorage = {
    getItem: k => saved[k] ?? null, setItem: (k, v) => { saved[k] = String(v); }, removeItem: k => { delete saved[k]; },
  };
  try {
    assert.equal(fightGap(), FIGHT_GAP.DEF);
    assert.equal(setFightGap(120), 120);
    assert.equal(fightGap(), 120);
    assert.equal(setFightGap(2), FIGHT_GAP.MIN);
    assert.equal(setFightGap(99999), FIGHT_GAP.MAX);
    assert.equal(setFightGap("abc"), FIGHT_GAP.DEF);
    assert.equal(saved[FIGHT_GAP.KEY], undefined, "the default isn't saved");
  } finally { delete globalThis.localStorage; }
});
