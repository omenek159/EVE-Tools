// Appraisal: the market value of pasted items, like Janice: lowest sell, highest buy and split (halfway between).
// Item names come from the server's SDE extract (sde.php?set=market: every item sold on the market, with its
// packaged volume, kept current by cron/sde.php). Market: the app's (Settings → Market prices); the price basis
// doesn't apply, all three are shown. Each item first shows the app's Fuzzwork price (P.want / P.quote; items
// Fuzzwork never priced are fetched on demand), marked "FW" (yellow), until its live price arrives: ESI order books
// read by the server, at most 5 minutes old (P.live: prices.php?live=1, lib/esi.php), shown with no tag. An
// item with neither, and a line that names no known item, stays in the list, dimmed, marked "NO PRICE" (red), and
// is left out of the totals (see Hosting → Live prices in CLAUDE.md). A sell or buy price over OUTLIER times CCP's
// average price (P.average: what the item has traded for lately), a sell price also over OUTLIER times the highest
// buy (sellOutlier), is highlighted (warning colour, the reason after the exact amount on hover) and warned about, but kept in
// the totals: it is what the market holds (e.g. the only sell order left at 770M for a 17k module).
import { nf0, nf2, isk as iskOf, iskTip, esc, store } from "../shared.js";
import * as P from "../prices.js";
import { leaveLink, linkUI, SHARE_BUTTON, LINK_NOTE } from "../links.js";

const SDE_URL = new URL("../../sde.php?set=market", import.meta.url);
const OLD_KEY = "eveTools.appraisal.v1";            // Appraisal's own market, saved before it used the app's: removed

const TEMPLATE = `
  <div class="head">
    <div class="title-row"><h1>Appraisal</h1>${SHARE_BUTTON}</div>
    <span class="sub">What your items are worth on the market: lowest sell, highest buy and split</span>
  </div>
  ${LINK_NOTE}
  <div class="mainc ap-main">
      <section class="panel" id="results" aria-labelledby="h-ap-out" hidden>
        <div class="head"><h2 id="h-ap-out">Value</h2>
          <span class="scan-actions"><span class="sub" id="age" role="status"></span><button class="btn" id="refresh" type="button" disabled>Refresh prices</button><button class="btn" id="clearTop" type="button" title="Clear the pasted items and the results">Clear</button></span></div>
        <div class="tiles" id="tiles"></div>
        <div id="warns"></div>
        <div class="tablewrap"><table class="data sortable" id="itemTable"></table></div>
      </section>

      <section class="panel" aria-labelledby="h-ap-items">
        <div class="head"><h2 id="h-ap-items">Items</h2><span class="sess-sum" id="pasteSum"></span></div>
        <textarea id="paste" class="mono" spellcheck="false" aria-label="Items to appraise" style="height:160px"
          placeholder="Paste items, one per line:&#10;an inventory or contract in list view (Ctrl+A, Ctrl+C),&#10;a fitting,&#10;or names with or without a quantity: Tritanium 1000, 5x Hobgoblin II"></textarea>
        <div class="scan-actions">
          <button class="btn btn-primary" id="calc" type="button">Appraise</button>
          <button class="btn" id="clear" type="button">Clear</button>
          <span class="msg err" id="pasteErr" role="alert" hidden></span>
        </div>
      </section>
  </div>`;

/* ---------- state ---------- */
let D, $, items = null, pasteText = "", link = null, render = () => {};
let sortBy = "sellT", sortDesc = true;
let live = {}, liveErr = "", loading = false, seq = 0;   // live prices of the items (P.live) on `market`
let market = null;                                       // the app's market (Settings) the live prices are for
let avg = {};                                            // CCP's average prices of the items (P.average)

/* ---------- outliers ---------- */
export const OUTLIER = 10;
/** Whether `price` is more than OUTLIER times the item's average price `ref` (no average price: never). */
export const outlier = (price, ref) => price != null && ref > 0 && price > OUTLIER * ref;
/**
 * A lowest sell is an outlier only when it is also over OUTLIER times the highest buy (no buy orders: the average
 * alone). CCP's average lags on items whose price moves fast: a new SKIN traded at 20–40k, then 80k, had an average
 * of 20.8k while sell orders sat at 330k+ over an 80k buy (2026-12-16); a lone mistyped sell is far above both.
 */
export const sellOutlier = (sell, buy, avg) => outlier(sell, avg) && (buy == null || outlier(sell, buy));

/* ---------- paste ---------- */
// Quantities: 1000, 1,000, 1.000, 1 000 (game and browser separators); with an optional x before or after (5x, x5).
const clean = s => s.replace(/[   ]/g, " ").replace(/\s+/g, " ").trim();
const QTY = /^(?:x ?)?(\d{1,3}(?:[,. ']\d{3})+|\d+)(?: ?x)?$/i;
function qtyOf(s) { const m = clean(s).match(QTY); return m ? parseInt(m[1].replace(/\D/g, ""), 10) : NaN; }
// Item name (lower case) -> typeID, from the SDE extract's {typeID: [name, m³]}; a few SKIN names repeat: the oldest
// (lowest) type wins.
export function byNameOf(types) {
  const m = new Map();
  for (const [id, [name]] of Object.entries(types)) { const k = name.toLowerCase(); if (!m.has(k)) m.set(k, id); }
  return m;
}
// Asset and contract lists mark some names with a trailing *; fittings add /OFFLINE to offline modules.
const idOfIn = byName => name => byName.get(clean(name).replace(/\s*\*$/, "").replace(/\s*\/offline$/i, "").toLowerCase());

/** One line of the paste -> [typeID, quantity], "skip" (a line that names no item, e.g. "[Empty High slot]"), or null. */
function parseLine(raw, idOf) {
  const cols = raw.split("\t");
  if (cols.length > 1) {                                     // list view: name, quantity (empty = 1), group, ...
    const id = idOf(cols[0]);
    if (id) { const q = clean(cols[1]) === "" ? 1 : qtyOf(cols[1]); return [id, q > 0 ? q : 1]; }
  }
  const line = clean(raw.replace(/\t/g, " "));
  if (/^\[empty .* slot\]$/i.test(line)) return "skip";
  const eft = line.match(/^\[(.+?),.*\]$/);                  // fitting header: [Ship, fit name]
  if (eft) { const id = idOf(eft[1]); return id ? [id, 1] : null; }
  let id = idOf(line);
  if (id) return [id, 1];
  // A quantity after the name or before it. The longest known name wins ("Item 2 500": "Item 2" × 500 if that
  // item exists, else "Item" × 2,500).
  const w = line.split(" ");
  for (let k = 1; k < w.length; k++) {
    let q = qtyOf(w.slice(w.length - k).join(" "));
    if (q > 0 && (id = idOf(w.slice(0, w.length - k).join(" ")))) return [id, q];
    q = qtyOf(w.slice(0, k).join(" "));
    if (q > 0 && (id = idOf(w.slice(k).join(" ")))) return [id, q];
  }
  const fit = line.match(/^(.+?), (.+)$/);                   // fitting: module, loaded charge (the module is counted)
  if (fit && (id = idOf(fit[1]))) return [id, 1];
  return null;
}
/** The paste -> {list: [{id, qty}] (the same item on several lines added up), skipped: [lines not recognised]}. */
export function parsePaste(text, byName = D.byName) {
  const idOf = idOfIn(byName), byId = new Map(), skipped = [];
  for (const raw of text.split(/\r?\n/)) {
    if (!raw.trim()) continue;
    const r = parseLine(raw, idOf);
    if (r === "skip") continue;
    if (!r) { skipped.push(clean(raw)); continue; }
    byId.set(r[0], (byId.get(r[0]) || 0) + r[1]);
  }
  return { list: [...byId].map(([id, qty]) => ({ id, qty })), skipped };
}
// Items as "name<tab>quantity" lines (what a shared link's paste box shows).
const itemsText = list => list.map(([id, q]) => `${D.types[id][0]}\t${q}`).join("\n");

// A shortened ISK value (1.43B) that shows the exact amount on hover (iskTip in shared.js).
const iskFull = (v, note) => v == null ? `<span class="muted">—</span>` : iskTip(v, note);

/* ---------- prices ---------- */
// Sell/buy of an item: the live price ("esi"), else the app's Fuzzwork copy, or the server's Fuzzwork price sent with
// the live reply ("fw"), else none ("none": no price yet while loading, NO PRICE once done).
function quoteOf(id) {
  const q = live[id];
  if (q && q.src === "esi") return q.sell == null && q.buy == null ? { ...q, src: "none" } : q;   // ESI: no orders at all
  const f = P.quote(id), at = P.status().at;            // the app's copy: also has items Fuzzwork priced on demand
  const sell = f.sell ?? q?.sell ?? null, buy = f.buy ?? q?.buy ?? null;
  return { sell, buy, at: at ? at / 1000 : q?.at ?? null, src: sell == null && buy == null ? "none" : "fw", why: q?.why || liveErr || "" };
}
const ago = s => { const m = Math.max(0, Math.round((Date.now() / 1000 - s) / 60)); return m < 1 ? "under a minute" : m < 90 ? `${m} min` : `${Math.round(m / 60)} h`; };

/* ---------- calculation ---------- */
function compute() {
  let sell = 0, buy = 0, split = 0, vol = 0, units = 0;
  const noSell = [], noBuy = [];
  const rows = items.list.map(({ id, qty }) => {
    const [name, v] = D.types[id], q = quoteOf(id);
    const sp = q.sell != null && q.buy != null ? (q.sell + q.buy) / 2 : null;
    const r = { id, name, qty, vol: v * qty, sell: q.sell, buy: q.buy, src: q.src, at: q.at, why: q.why, avg: avg[id],
      oddSell: sellOutlier(q.sell, q.buy, avg[id]), oddBuy: outlier(q.buy, avg[id]),
      sellT: q.sell == null ? null : q.sell * qty, buyT: q.buy == null ? null : q.buy * qty, splitT: sp == null ? null : sp * qty };
    if (r.src === "none") return r;                     // no price: listed, left out of every total
    if (r.sellT == null) noSell.push(name); else sell += r.sellT;
    if (r.buyT == null) noBuy.push(name); else buy += r.buyT;
    if (r.splitT != null) split += r.splitT;
    return r;
  });
  for (const r of rows) { vol += r.vol; units += r.qty; }
  return { rows, sell, buy, split, vol, units, noSell, noBuy };
}

/** Get live prices for the pasted items (only those past ESI's refresh time are fetched again). */
async function fetchLive() {
  if (!items) return;
  const n = ++seq, ids = items.list.map(e => e.id);
  P.want(ids);                                       // Fuzzwork prices first (fetched on demand if never priced)
  P.average(ids).then(a => { if (n === seq) { avg = a; render(); } }, () => {});   // none: no outlier tags
  loading = true; liveErr = ""; render();
  try { const got = await P.live(ids, market); if (n === seq) live = got; }
  catch (e) { if (n === seq) { live = {}; liveErr = e.message; } }
  if (n !== seq) return;
  loading = false;
  render();
}

/* ===================================================================== */
export async function mount(el) {
  el.innerHTML = `<div class="panel"><p class="note">Loading item names…</p></div>`;
  let r;
  try { r = await fetch(SDE_URL, { headers: { Accept: "application/json" } }); }
  catch (_) { el.innerHTML = `<div class="panel"><p class="warn">Couldn't reach the server for the item names.</p></div>`; return; }
  const json = await r.json().catch(() => null);
  if (!r.ok || !json || json.error || !json.types) {
    el.innerHTML = `<div class="panel"><p class="warn">${esc(json?.error || `sde.php isn't available here (HTTP ${r.status}). Open EVE Tools on your PHP server.`)}</p></div>`;
    return;
  }
  D = json;
  D.byName = byNameOf(D.types);

  el.innerHTML = TEMPLATE;
  $ = id => el.querySelector("#" + id);
  // Market: the app's (Settings). A change there fetches that market's live prices.
  store.remove(OLD_KEY);
  await P.ready; market = P.hub();
  P.on(() => { if (P.hub() !== market) { market = P.hub(); live = {}; fetchLive(); } render(); });

  function appraise() {
    pasteText = $("paste").value;
    items = parsePaste(pasteText);
    const err = $("pasteErr");
    err.hidden = !!items.list.length;
    err.textContent = items.list.length ? "" : pasteText.trim() ? "No item in the paste was recognised." : "Paste items first.";
    if (!items.list.length) items = null;
    live = {}; fetchLive(); render();
  }
  $("calc").addEventListener("click", appraise);
  $("paste").addEventListener("keydown", e => { if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) { e.preventDefault(); appraise(); } });
  $("paste").addEventListener("input", e => { pasteText = e.target.value; leaveLink("appraisal"); });
  $("clear").addEventListener("click", () => { $("paste").value = pasteText = ""; items = null; live = {}; seq++; loading = false; $("pasteErr").hidden = true; leaveLink("appraisal"); render(); });
  $("refresh").addEventListener("click", fetchLive);
  $("clearTop").addEventListener("click", () => { $("clear").click(); $("paste").focus(); });   // same as Clear under the paste box
  setInterval(() => { if (items && !$("results").hidden) renderAge(); }, 15000);   // the Refresh button
  $("itemTable").addEventListener("click", e => {
    const th = e.target.closest("th[data-sort]"); if (!th) return;
    const k = th.dataset.sort;
    if (k === sortBy) sortDesc = !sortDesc; else { sortBy = k; sortDesc = k !== "name"; }
    render();
  });

  /* ----- shared links: the appraised items, at current prices on the visitor's market ----- */
  link = linkUI(el, "appraisal", {
    // m: the sender's market, named in the note when it isn't the visitor's (links made before 2026.12 have
    // `market` instead: Appraisal had its own market then; not named).
    getState: () => items ? { v: 1, items: items.list.map(e => [+e.id, e.qty]), m: market } : [null, "Appraise some items first."],
    apply: st => {
      const list = (Array.isArray(st.items) ? st.items : []).filter(x => Array.isArray(x) && D.types[x[0]] && Number.isInteger(x[1]) && x[1] > 0);
      $("paste").value = pasteText = itemsText(list);
      appraise();
    },
    what: "the sender's items, at today's prices on your market.",
    buttons: [["Cancel", () => { link.close(); leaveLink("appraisal"); $("clear").click(); }]],
  });

  /* ----- results ----- */
  // The update indicator ("Getting live prices", flashing, only while a fetch runs; nothing once it's done)
  // and whether ESI has newer prices yet (Refresh prices).
  function renderAge() {
    const esi = items.list.map(e => live[e.id]).filter(q => q?.src === "esi"), now = Date.now() / 1000;
    const due = items.list.some(e => !(live[e.id]?.src === "esi" && live[e.id].exp > now));
    $("refresh").disabled = loading || !due;
    $("refresh").title = loading ? "" : due ? "Get the latest prices from ESI" : `ESI has newer prices in ${Math.max(1, Math.ceil((Math.min(...esi.map(q => q.exp)) - now) / 60))} min`;
    $("age").textContent = loading ? "Getting live prices" : "";
    $("age").classList.toggle("busy", loading);
  }
  render = function () {
    $("results").hidden = !items;
    $("pasteSum").innerHTML = items ? `<b>${nf0.format(items.list.length)}</b> item type${items.list.length === 1 ? "" : "s"}` : "";
    if (!items) return;
    const c = compute(), where = esc(P.hubName(market));
    const tile = (label, v, small = "", lead = false) => `<div class="tile${lead ? " lead" : ""}"><span>${label}</span><b>${v}</b>${small ? `<small>${small}</small>` : ""}</div>`;
    $("tiles").innerHTML = tile("Sell", iskFull(c.sell), `lowest sell, ${where}`)
      + tile("Buy", iskFull(c.buy), `highest buy, ${where}`)
      + tile("Split", iskFull(c.split), "halfway between buy and sell")
      + tile("Volume", `${c.vol >= 100 ? nf0.format(c.vol) : nf2.format(c.vol)} m³`, `${nf0.format(c.units)} unit${c.units === 1 ? "" : "s"}, packaged`);

    renderAge();
    const w = [];
    const none = loading ? items.skipped : [...c.rows.filter(r => r.src === "none").map(r => r.name), ...items.skipped];
    if (none.length) w.push("Some items have no price and are left out of the totals (marked NO PRICE in the list).");
    const fw = c.rows.filter(r => r.src === "fw");
    if (!loading && fw.length) {
      const why = [...new Set(fw.map(r => r.why).filter(Boolean))].join("; ");
      w.push(`${fw.length === c.rows.length ? "All items have" : `${fw.length} item${fw.length === 1 ? " has" : "s have"}`} Fuzzwork prices instead of live ones (marked FW${fw[0].at ? `, ${ago(fw[0].at)} old` : ""})${why ? `: ${esc(why)}` : ""}.`);
    }
    const odd = c.rows.filter(r => r.oddSell || r.oddBuy);
    if (odd.length) w.push(`${odd.length === 1 ? "1 item has a price" : `${odd.length} items have prices`} over ${OUTLIER}× what ${odd.length === 1 ? "it has" : "they have"} traded for lately (highlighted): ${odd.length === 1 ? "its value" : "their value"} may be much too high. Check before trusting the totals.`);
    $("warns").innerHTML = w.map(t => `<p class="warn">${t}</p>`).join("");

    const k = sortBy, rows = c.rows.slice().sort((a, b) => {
      if (k === "name") return sortDesc ? b.name.localeCompare(a.name) : a.name.localeCompare(b.name);
      const x = a[k] ?? -1, y = b[k] ?? -1;                 // no price sorts as lowest
      return sortDesc ? y - x : x - y;
    });
    const cols = [["name", "Item"], ["qty", "Quantity"], ["vol", "m³"], ["sell", "Sell"], ["buy", "Buy"], ["sellT", "Sell total"], ["buyT", "Buy total"], ["splitT", "Split total"]];
    const money = iskFull, dash = `<span class="muted">—</span>`;   // shortened like the totals, exact amount on hover
    // FW (yellow) until the live price arrives, then no tag; NO PRICE (red) once nothing has a price.
    const tag = r => r.src === "esi" ? ""
      : r.src === "fw" ? ` <span class="mkt" title="Fuzzwork price${r.at ? `, ${ago(r.at)} old` : ""}${loading ? ": getting the live price" : `: no live price from ESI${r.why ? ` (${esc(r.why)})` : ""}`}">FW</span>`
      : loading ? "" : ` <span class="mkt none" title="No sell or buy orders on ${where}">NO PRICE</span>`;
    // A sell or buy price over OUTLIER × the average price (a sell also over OUTLIER × the highest buy) and its row
    // total are highlighted; hovering shows the exact amount, then why (iskTip's note).
    const why = (r, side) => r[side === "sell" ? "oddSell" : "oddBuy"]
      ? `${side === "sell" ? "Lowest sell" : "Highest buy"} is ${nf0.format(Math.round(r[side] / r.avg))}× what this item has traded for lately (about ${iskOf(r.avg)}, CCP's average price)${side === "sell" && r.buy != null ? ` and ${nf0.format(Math.round(r.sell / r.buy))}× the highest buy` : ""}: the ${side} value may be much too high.` : "";
    const none1 = ` <span class="mkt none" title="Not recognised: not an item sold on the market, or a line this page can't read">NO PRICE</span>`;
    $("itemTable").innerHTML = `<thead><tr>${cols.map(([key, t]) => `<th data-sort="${key}" aria-sort="${key === k ? (sortDesc ? "descending" : "ascending") : "none"}">${t}${key === k ? (sortDesc ? " ▾" : " ▴") : ""}</th>`).join("")}</tr></thead><tbody>`
      + rows.map(r => `<tr${r.src === "none" && !loading ? ` class="noprice"` : ""}><td><span class="nm">${esc(r.name)}</span>${tag(r)}</td><td>${nf0.format(r.qty)}</td><td>${r.vol >= 100 ? nf0.format(r.vol) : nf2.format(r.vol)}</td>`
        + `<td>${money(r.sell, why(r, "sell"))}</td><td>${money(r.buy, why(r, "buy"))}</td><td>${iskFull(r.sellT, why(r, "sell"))}</td><td>${iskFull(r.buyT, why(r, "buy"))}</td><td>${iskFull(r.splitT)}</td></tr>`).join("")
      + items.skipped.map(t => `<tr class="noprice"><td><span class="nm">${esc(t)}</span>${none1}</td>${`<td>${dash}</td>`.repeat(7)}</tr>`).join("")
      + `<tr class="total"><td>Total</td><td>${nf0.format(c.units)}</td><td>${c.vol >= 100 ? nf0.format(c.vol) : nf2.format(c.vol)}</td><td></td><td></td><td>${iskFull(c.sell)}</td><td>${iskFull(c.buy)}</td><td>${iskFull(c.split)}</td></tr></tbody>`;
  }
}

export function openLink(id) { return link?.open(id); }
export function unsavedNote() { return pasteText.trim() ? "pasted items" : null; }
