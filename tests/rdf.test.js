// RDF: the Fabricator's data formula against values read in game (cargo scans and full corp runs, see CLAUDE.md).
import "./browser-stub.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { threatOf, baseData, totalData, waveGain } from "../js/modules/rdf.js";

const data = (cls, threat, wave) => totalData(baseData(cls, { mult: { Low: 1, Moderate: 2, Severe: 4, Critical: 8 }[threat] }), wave);

test("threat level from the Rampancy on grid", () => {
  const cases = [[0, "Low"], [11, "Low"], [12, "Moderate"], [35, "Moderate"], [36, "Severe"], [71, "Severe"], [72, "Critical"], [500, "Critical"]];
  for (const [r, id] of cases) assert.equal(threatOf(r).id, id, `Rampancy ${r}`);
});

test("data after a wave matches in-game cargo scans", () => {
  const scans = [
    ["C3", "Critical", 1, 32], ["C3", "Critical", 2, 96], ["C3", "Critical", 3, 192], ["C3", "Critical", 7, 896],
    ["C4", "Critical", 8, 1440],
    ["C5", "Critical", 7, 1344], ["C5", "Critical", 8, 1728],
    ["C4", "Severe", 6, 420],
    ["C6", "Severe", 10, 1320],
  ];
  for (const [cls, threat, wave, want] of scans) assert.equal(data(cls, threat, wave), want, `${cls} ${threat} wave ${wave}`);
});

test("data after a wave matches full corp runs (2026-11-20)", () => {
  assert.equal(data("C5", "Critical", 25), 15600);
  assert.equal(data("C5", "Critical", 31), 23808);
});

test("each wave adds m × n", () => {
  const m = baseData("C4", threatOf(80));   // C4 Critical: 5 × 8
  assert.equal(m, 40);
  for (let n = 1; n <= 100; n++) assert.equal(totalData(m, n) - totalData(m, n - 1), waveGain(m, n));
});
