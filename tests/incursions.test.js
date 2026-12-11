// Incursions: parseWallet() and summarize() on made-up wallet journal lines (the English client's journal, copied
// with Ctrl+C: date, type, amount, balance, description, tab-separated).
import "./browser-stub.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseWallet, summarize } from "../js/modules/incursions.js";

const payout = (when, isk, desc = "CONCORD rewarded you for your participation in an incursion") =>
  `2026.12.01 ${when}\tCorporate Reward Payout\t${isk} ISK\t1,000,000,000.00 ISK\t${desc}`;

// Base payouts and the overgrid factor 1 − 0.0725n − 0.0025n² (n pilots over the normal grid)
const VG_HS = "10,395,000.00";        // Vanguard (HS), normal grid
const HQ_HS_OG1 = "29,137,500.00";    // Headquarter (HS) 31,500,000 × 0.925, 41 pilots on a 40-pilot grid
const VG_HS_OG2 = "8,783,775.00";     // Vanguard (HS) 10,395,000 × 0.845, 12 pilots

test("site type, LP and pilots from the exact payout", () => {
  const d = parseWallet([payout("19:00:00", VG_HS), payout("19:10:00", HQ_HS_OG1), payout("19:20:00", VG_HS_OG2)].join("\n"));
  assert.deepEqual(d.raw.map(r => [r.siteType, r.lp, r.onGrid]), [
    ["Vanguard (HS)", 1400, null],
    ["Headquarter (HS)", 6475, 41],
    ["Vanguard (HS)", 1183, 12],
  ]);
  assert.equal(d.lp, 1400 + 6475 + 1183);
});

test("ISK/h leaves out the first site's payout (it starts the clock)", () => {
  const s = summarize(parseWallet([payout("19:00:00", VG_HS), payout("19:10:00", VG_HS), payout("19:20:00", VG_HS)].join("\n")));
  assert.equal(s.isk, 3 * 10395000);
  assert.equal(s.sites, 3);
  assert.equal(s.duration, 1200);
  assert.equal(s.iskPerHour, 62370000);   // 2 × 10,395,000 in 20 minutes
  assert.deepEqual([s.minTime, s.maxTime, s.avgSiteTime], [600, 600, 600]);
});

test("payouts at the same second are alts paid for the same site", () => {
  const d = parseWallet([payout("19:00:00", VG_HS), payout("19:00:00", VG_HS), payout("19:07:00", VG_HS), payout("19:07:00", VG_HS)].join("\n"));
  assert.equal(d.sites, 2);
  assert.equal(d.chars, 2);
  assert.equal(d.isk, 4 * 10395000);
});

test("amounts with comma decimals and dot thousands; times without seconds", () => {
  const d = parseWallet([payout("19:00", "10.395.000,00"), payout("19:05", "10.395.000,00")].join("\n"));
  assert.equal(d.isk, 2 * 10395000);
  assert.equal(d.duration, 300);
  assert.equal(d.raw[0].siteType, "Vanguard (HS)");
});

test("an amount that matches no site still counts as ISK, without LP", () => {
  const d = parseWallet([payout("19:00:00", VG_HS), payout("19:10:00", "12,345,678.00")].join("\n"));
  assert.equal(d.isk, 10395000 + 12345678);
  assert.equal(d.lp, 1400);
  assert.equal(d.raw[1].siteType, null);
});

test("other journal lines are ignored", () => {
  const d = parseWallet([
    payout("19:00:00", VG_HS),
    "2026.12.01 19:03:00\tBounty Prizes\t1,000,000.00 ISK\t1,000,000,000.00 ISK\tSome bounty",
    payout("19:04:00", "5,000,000.00", "Corporate reward for something else"),
    "not a journal line at all",
    payout("19:10:00", VG_HS),
  ].join("\n"));
  assert.equal(d.sites, 2);
  assert.equal(d.isk, 2 * 10395000);
});

test("fewer than two sites gives no result", () => {
  assert.equal(parseWallet(payout("19:00:00", VG_HS)), null);
  assert.equal(parseWallet(""), null);
});
