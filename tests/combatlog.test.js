// Combat log: parseLog() and summarize() on small made-up logs. The lines copy the markup of real English-client
// game logs (2026-12); pilot, corp and ship names here are invented.
import "./browser-stub.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseLog, summarize } from "../js/modules/combatlog.js";

const HEADER = [
  "------------------------------------------------------------",
  "  Gamelog",
  "  Listener: Test Pilot",
  "  Session Started: 2026.12.01 19:00:00",
  "------------------------------------------------------------",
];
// "19:00:05" -> "[ 2026.12.01 19:00:05 ]"
const at = hms => `[ 2026.12.01 ${hms} ]`;
const log = (...lines) => parseLog([...HEADER, ...lines].join("\r\n"));

// Line builders, in the game's markup
const dealt = (hms, n, target, weapon, q = "Hits") =>
  `${at(hms)} (combat) <color=0xff00ffff><b>${n}</b> <color=0x77ffffff><font size=10>to</font> <b><color=0xffffffff>${target}</b><font size=10><color=0x77ffffff> - ${weapon} - ${q}`;
const taken = (hms, n, attacker, q = "Hits", weapon) =>
  `${at(hms)} (combat) <color=0xffcc0000><b>${n}</b> <color=0x77ffffff><font size=10>from</font> <b><color=0xffffffff>${attacker}</b><font size=10><color=0x77ffffff> - ${weapon ? `${weapon} - ` : ""}${q}`;
const missIn = (hms, who) => `${at(hms)} (combat) ${who} misses you completely`;
const missOut = (hms, weapon, target) => `${at(hms)} (combat) Your group of ${weapon} misses ${target} completely - ${weapon}`;
const player = (pilot, ship, tickers, shipName) =>
  `<font size=12><color=0xFFFFFFFF><b>${pilot}</b> </color></font><font size=12><color=0xFF9FFF40><b>${ship}</b></color></font> <font size=12><color=0xFFFFB300>${tickers}</color></font><font size=10> - ${shipName}`;
const rep = (hms, n, kind, verb, dir, who, module) =>
  `${at(hms)} (combat) <color=0xffccff66><b>${n}</b><color=0x77ffffff><font size=10> remote ${kind} ${verb} ${dir} </font><b><color=0xffffffff>${who}</font></b><color=0x77ffffff><font size=10> - ${module}</font>`;
const neut = (hms, gj, who, color = "0xffe57f7f") =>
  `${at(hms)} (combat) <color=${color}><b>${gj} GJ</b><color=0x77ffffff><font size=10> energy neutralized </font><b><color=0xffffffff>${who}</b><color=0x77ffffff><font size=10> - ${who}</font>`;
const scram = (hms, from, to = "you!") =>
  `${at(hms)} (combat) <color=0xffffffff><b>Warp scramble attempt</b> <color=0x77ffffff><font size=10>from</font> <color=0xffffffff><b>${from}</b> <color=0x77ffffff><font size=10>to <b><color=0xffffffff></font>${to}`;
const jam = (hms, who) =>
  `${at(hms)} (combat) <color=0x77ffffff><font size=10>You're</font> <color=0xffffffff><b>jammed</b> <color=0x77ffffff><font size=10>by</font> <color=0xffffffff><b>${who}</b><color=0x77ffffff><font size=10> - ${who}</font>`;
const bounty = (hms, isk) => `${at(hms)} (bounty) <font size=12><b><color=0xff00aa00>${isk} ISK</b><color=0x77ffffff> added to next bounty payout`;
const jump = (hms, from, to) => `${at(hms)} (None) Jumping from ${from} to ${to}`;
const undock = (hms, sys) => `${at(hms)} (None) Undocking from ${sys} IV - Moon 1 - Test Station to ${sys} solar system.`;

test("a file that isn't a game log is refused", () => {
  assert.equal(parseLog("just some text\nnothing here"), null);
});

test("header: character and session start", () => {
  const L = log(dealt("19:00:05", 100, "Test Rat", "Test Cannon"));
  assert.equal(L.listener, "Test Pilot");
  assert.equal(L.start, Date.UTC(2026, 11, 1, 19, 0, 0) / 1000);
  assert.equal(L.end, Date.UTC(2026, 11, 1, 19, 0, 5) / 1000);
});

test("damage dealt and taken: totals, hits, max, weapons", () => {
  const S = summarize(log(
    dealt("19:00:01", 1017, "Test Rat", "Test Cannon", "Hits"),
    dealt("19:00:02", 1292, "Test Rat", "Test Cannon", "Smashes"),
    dealt("19:00:03", 50, "Other Rat", "Test Drone", "Grazes"),
    taken("19:00:04", 853, "Test Rat", "Hits"),
    taken("19:00:05", 300, "Missile Rat", "Penetrates", "Test Missile"),
  ), null, null);
  assert.deepEqual([S.dealt.total, S.dealt.hits, S.dealt.max], [2359, 3, 1292]);
  assert.deepEqual([S.taken.total, S.taken.hits, S.taken.max], [1153, 2, 853]);
  assert.equal(S.byWeapon.get("Test Cannon").total, 2309);
  assert.equal(S.byTarget.get("Test Rat").hits, 2);
  assert.deepEqual([...S.byTarget.get("Test Rat").weapons], ["Test Cannon"]);
  assert.deepEqual([...S.byAttacker.get("Missile Rat").weapons], ["Test Missile"]);   // incoming lines may name the weapon
  assert.equal(S.timeline.length, 5);
});

test("misses count on both sides, with the weapon and target", () => {
  const S = summarize(log(
    missIn("19:00:01", "Test Rat"),
    missOut("19:00:02", "Test Cannon", "Other Rat"),
  ), null, null);
  assert.equal(S.taken.misses, 1);
  assert.equal(S.dealt.misses, 1);
  assert.equal(S.byWeapon.get("Test Cannon").misses, 1);
  assert.equal(S.byTarget.get("Other Rat").misses, 1);
  assert.equal(S.byAttacker.get("Test Rat").misses, 1);
});

test("remote repairs: players named Pilot[TICKERS](Ship), capacitor kept out of HP", () => {
  const who = player("Logi Friend", "Test Logi", "[ABC][XYZ]", "My Ship Name");
  const S = summarize(log(
    rep("19:00:01", 900, "armor", "repaired", "by", who, "Large Remote Armor Repairer II"),
    rep("19:00:02", 0, "armor", "repaired", "by", who, "Large Remote Armor Repairer II"),
    rep("19:00:03", 104, "capacitor", "transmitted", "to", who, "Large Remote Capacitor Transmitter II"),
  ), null, null);
  const src = S.bySource.get("Logi Friend[ABC][XYZ](Test Logi)");
  assert.ok(src, "source named Pilot[TICKERS](Ship); the ship's own name is left out");
  assert.deepEqual([src.cycles, src.armor, src.hp, src.max], [2, 900, 900, 900]);
  assert.deepEqual([...src.modules], ["Large Remote Armor Repairer II"]);
  assert.equal(S.repIn.armor.total, 900);
  const rcp = S.byRecipient.get("Logi Friend[ABC][XYZ](Test Logi)");
  assert.deepEqual([rcp.capacitor, rcp.hp, rcp.hpCycles], [104, 0, 0]);   // GJ, not HP
  assert.equal(S.repOut.capacitor.total, 104);
});

test("neuts on you count; other energy lines don't", () => {
  const S = summarize(log(
    neut("19:00:01", 438, "Test Neuter"),
    neut("19:00:02", 99, "Test Neuter"),
    neut("19:00:03", 50, "Test Neuter", "0xff7fffff"),   // not the "on you" colour
  ), null, null);
  assert.deepEqual(S.neutIn, { total: 537, n: 2 });
});

test("e-war: scrams and jams on you count; scrams on others are ignored, not unknown", () => {
  const L = log(
    scram("19:00:01", "Test Tackler"),
    scram("19:00:02", "Police Captain", player("Someone Else", "Test Ship", "[ABC]", "Their Ship")),
    jam("19:00:03", "Test Jammer"),
  );
  const S = summarize(L, null, null);
  assert.deepEqual(S.ewarIn, { scram: 1, disrupt: 0, jam: 1 });
  assert.equal(L.unknown, 0);
  assert.equal(S.fights, 1);
});

test("bounties: amounts with spaces, not counted as combat", () => {
  const S = summarize(log(
    bounty("19:00:01", "250 000"),
    bounty("19:00:30", "1 234 567"),
  ), null, null);
  assert.deepEqual(S.bounty, { total: 1484567, n: 2 });
  assert.equal(S.fights, 0);
});

test("lines that aren't recognised are counted and sampled", () => {
  const L = log(`${at("19:00:01")} (combat) Something new the parser doesn't know`);
  assert.equal(L.unknown, 1);
  assert.deepEqual(L.unknownSamples, ["Something new the parser doesn't know"]);
});

test("fights: a gap over 60 s starts a new fight", () => {
  const S = summarize(log(
    dealt("19:00:00", 10, "Rat", "Gun"),
    dealt("19:01:00", 10, "Rat", "Gun"),   // 60 s later: same fight
    dealt("19:02:01", 10, "Rat", "Gun"),   // 61 s later: new fight
    dealt("19:02:11", 10, "Rat", "Gun"),
    dealt("19:10:00", 10, "Rat", "Gun"),   // a one-line fight counts 1 s
  ), null, null);
  assert.equal(S.fights, 3);
  assert.equal(S.combatSec, 60 + 10 + 1);
  assert.deepEqual(S.fightList.map(f => f.to - f.from), [60, 10, 0]);
});

test("fights: the fight gap from Settings is used", () => {
  const saved = globalThis.localStorage;
  globalThis.localStorage = { getItem: k => k === "eveTools.combatlog.v1" ? JSON.stringify({ fightGap: 120 }) : null };
  try {
    const S = summarize(log(dealt("19:00:00", 10, "Rat", "Gun"), dealt("19:01:30", 10, "Rat", "Gun")), null, null);
    assert.equal(S.fights, 1);   // 90 s apart: one fight with a 120 s gap
  } finally { globalThis.localStorage = saved; }
});

test("systems: visits from jumps and undocks, activity per system, summary per system", () => {
  const L = log(
    undock("19:00:00", "Alpha"),
    dealt("19:00:10", 100, "Rat", "Gun"),
    jump("19:01:00", "Alpha", "Beta"),          // travel only
    jump("19:02:00", "Beta", "Gamma"),
    dealt("19:02:00", 7, "Rat", "Gun"),         // at the second of the jump: counts for Gamma
    bounty("19:03:00", "1 000"),
  );
  assert.deepEqual(L.visits.map(v => v.name), ["Alpha", "Beta", "Gamma"]);
  assert.deepEqual(L.systems.map(s => [s.name, s.events]), [["Alpha", 1], ["Beta", 0], ["Gamma", 2]]);
  assert.equal(summarize(L, "Alpha", null).dealt.total, 100);
  assert.equal(summarize(L, "Beta", null).dealt.total, 0);
  assert.equal(summarize(L, "Gamma", null).dealt.total, 7);
  assert.equal(summarize(L, "Gamma", null).bounty.total, 1000);
});

test("systems: a wormhole jump writes no line; the spatial phenomena notice starts an unnamed wormhole visit", () => {
  const phenomena = hms => `${at(hms)} (notify) Local spatial phenomena may cause strange effects on your ship systems.`;
  const L = log(
    jump("19:00:00", "Alpha", "Beta"),
    dealt("19:00:30", 5, "Rat", "Gun"),
    phenomena("19:01:00"),                      // through a wormhole from Beta
    dealt("19:01:10", 100, "Sleeper", "Gun"),
    phenomena("19:02:00"),                      // on into another wormhole
    dealt("19:02:10", 20, "Sleeper", "Gun"),
    undock("19:03:00", "Gamma"),
  );
  assert.deepEqual(L.visits.map(v => v.name), ["Alpha", "Beta", "Wormhole 1", "Wormhole 2", "Gamma"]);
  assert.deepEqual(L.systems.map(s => [s.name, s.events]), [["Alpha", 0], ["Beta", 1], ["Wormhole 1", 1], ["Wormhole 2", 1], ["Gamma", 0]]);
  assert.equal(summarize(L, "Beta", null).dealt.total, 5);
  assert.equal(summarize(L, "Wormhole 1", null).dealt.total, 100);
  assert.equal(summarize(L, "Wormhole 2", null).dealt.total, 20);
  // a log that begins in a wormhole system: the time before the notice is an unknown system
  assert.deepEqual(log(dealt("19:00:10", 1, "Rat", "Gun"), phenomena("19:01:00")).visits.map(v => v.name), ["Unknown system", "Wormhole 1"]);
});

test("time range: only lines inside it, both ends included", () => {
  const L = log(
    dealt("19:00:00", 1, "Rat", "Gun"),
    dealt("19:00:10", 10, "Rat", "Gun"),
    dealt("19:00:20", 100, "Rat", "Gun"),
    dealt("19:00:30", 1000, "Rat", "Gun"),
  );
  const t = hms => Date.UTC(2026, 11, 1, 19, 0, hms) / 1000;
  const S = summarize(L, null, { from: t(10), to: t(20) });
  assert.equal(S.dealt.total, 110);
  assert.equal(S.timeSec, 10);
});
