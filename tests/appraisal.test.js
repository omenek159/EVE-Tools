// Appraisal: the paste parser (parsePaste) with a small made-up item list in place of the SDE extract.
import "./browser-stub.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { parsePaste, byNameOf, outlier, sellOutlier } from "../js/modules/appraisal.js";

// {typeID: [name, packaged m³]}, the shape of sde.php?set=market
const TYPES = {
  34: ["Tritanium", 0.01], 587: ["Rifter", 2500], 2456: ["Hobgoblin II", 5], 484: ["125mm Gatling AutoCannon I", 5],
  185: ["EMP S", 0.0025], 900: ["Item", 1], 901: ["Item 2", 1],
};
const NAMES = byNameOf(TYPES);
const parse = text => parsePaste(text, NAMES);
const qty = (text, names = NAMES) => Object.fromEntries(parsePaste(text, names).list.map(x => [TYPES[x.id][0], x.qty]));

test("list view (inventory, contract): name, quantity, other columns", () => {
  assert.deepEqual(qty([
    "Tritanium\t1,000\tMineral\t\t\t10 m3",
    "Rifter\t\tFrigate\t\t\t2,500 m3",            // empty quantity = 1
    "Hobgoblin II*\t5\tCombat Drone",              // asset lists mark some names with *
  ].join("\n")), { Tritanium: 1000, Rifter: 1, "Hobgoblin II": 5 });
});

test("quantities before or after the name, with any thousands separator", () => {
  for (const line of ["Tritanium 1000", "Tritanium 1,000", "Tritanium 1.000", "Tritanium 1 000", "1000 Tritanium", "1,000x Tritanium", "Tritanium x1000"])
    assert.deepEqual(qty(line), { Tritanium: 1000 }, line);
  assert.deepEqual(qty("5x Hobgoblin II"), { "Hobgoblin II": 5 });
  assert.deepEqual(qty("Hobgoblin II x5"), { "Hobgoblin II": 5 });
  assert.deepEqual(qty("hobgoblin ii"), { "Hobgoblin II": 1 });   // any letter case
});

test("fittings: the ship, modules (charges and /OFFLINE dropped), drones; empty slots skipped", () => {
  const r = parse([
    "[Rifter, My PvP fit]",
    "125mm Gatling AutoCannon I, EMP S",
    "125mm Gatling AutoCannon I /OFFLINE",
    "[Empty High slot]",
    "",
    "Hobgoblin II x2",
  ].join("\n"));
  assert.deepEqual(Object.fromEntries(r.list.map(x => [TYPES[x.id][0], x.qty])), { Rifter: 1, "125mm Gatling AutoCannon I": 2, "Hobgoblin II": 2 });
  assert.deepEqual(r.skipped, []);
});

test("the longest known name wins", () => {
  assert.deepEqual(qty("Item 2 500"), { "Item 2": 500 });
  const onlyItem = byNameOf({ 900: ["Item", 1] });
  assert.deepEqual(qty("Item 2 500", onlyItem), { Item: 2500 });
});

test("the same item on several lines is added up", () => {
  assert.deepEqual(qty("Tritanium 100\nTritanium\t250\n5 Tritanium"), { Tritanium: 355 });
});

test("lines that name no known item are listed", () => {
  const r = parse("Tritanium 10\nSomething Unknown 5\n[Not A Ship, fit]");
  assert.deepEqual(r.skipped, ["Something Unknown 5", "[Not A Ship, fit]"]);
  assert.equal(r.list.length, 1);
});

test("repeated names: the oldest (lowest) type ID wins", () => {
  const m = byNameOf({ 77: ["Same SKIN", 0], 12: ["Same SKIN", 0] });
  assert.equal(m.get("same skin"), "12");
});

test("outliers: a price over 10× the average price", () => {
  assert.equal(outlier(770_000_000, 10_430), true);    // the lone 770M sell order of a ~17k module (2026-12)
  assert.equal(outlier(17_000, 10_430), false);
  assert.equal(outlier(90_190, 103_621), false);       // salvage: fine against the average (its adjusted price is 402)
  assert.equal(outlier(104_301, 10_430), true);        // just over 10×
  assert.equal(outlier(104_300, 10_430), false);       // 10× exactly is not
  assert.equal(outlier(null, 10_430), false);          // no orders
  assert.equal(outlier(770_000_000, undefined), false); // no average price: never flagged
});

test("sell outliers: also over 10× the highest buy", () => {
  assert.equal(sellOutlier(770_000_000, 3_644, 10_430), true);   // lone mistyped sell: far above both
  assert.equal(sellOutlier(329_900, 80_000, 20_807), false);     // new SKIN: the average lags, the buy doesn't (2026-12)
  assert.equal(sellOutlier(770_000_000, null, 10_430), true);    // no buy orders: the average alone
  assert.equal(sellOutlier(300_000, 1, 40_000), false);          // lowball buy, sell under 10× the average
  assert.equal(sellOutlier(770_000_000, 3_644, undefined), false); // no average price: never
});
