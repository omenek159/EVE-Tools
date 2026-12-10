// Appraisal: the market value of pasted items, like Janice: lowest sell, highest buy and split (halfway between).
// Item names come from the server's SDE extract (sde.php?set=market: every item sold on the market, with its
// packaged volume, kept current by cron/sde.php). Prices come from the app's shared price service (js/prices.js:
// the market chosen in Settings; the price basis doesn't apply, all three are shown). Items the server has never
// priced are fetched from Fuzzwork by prices.php on demand (see Hosting → Prices in CLAUDE.md).
import { nf0, nf2, isk, fullIsk, esc, showTip, hideTip } from "../shared.js";
import * as P from "../prices.js";
import { leaveLink, linkUI, SHARE_BUTTON, LINK_NOTE } from "../links.js";

const SDE_URL = new URL("../../sde.php?set=market", import.meta.url);

const TEMPLATE = `
  <div class="head">
    <div class="title-row"><h1>Appraisal</h1>${SHARE_BUTTON}</div>
    <span class="sub">What your items are worth on the market: lowest sell, highest buy and split</span>
  </div>
  ${LINK_NOTE}
  <div class="mainc">
    <section class="panel" aria-labelledby="h-ap-items">
      <div class="head"><h2 id="h-ap-items">Items</h2><span class="sess-sum" id="pasteSum"></span></div>
      <textarea id="paste" class="mono" spellcheck="false" aria-label="Items to appraise" style="height:160px"
        placeholder="Paste items: an inventory or contract in list view (Ctrl+A, Ctrl+C), a fitting, or one item per line, with or without a quantity (Tritanium 1000, 5x Hobgoblin II)."></textarea>
      <div class="scan-actions">
        <button class="btn btn-primary" id="calc" type="button">Appraise</button>
        <button class="btn" id="clear" type="button">Clear</button>
        <span class="msg err" id="pasteErr" role="alert" hidden></span>
      </div>
    </section>

    <section class="panel" id="results" aria-labelledby="h-ap-out" hidden>
      <h2 id="h-ap-out">Value</h2>
      <div class="tiles" id="tiles"></div>
      <div id="warns"></div>
      <div class="tablewrap"><table class="data sortable" id="itemTable"></table></div>
    </section>
  </div>`;

/* ---------- state ---------- */
let D, $, items = null, pasteText = "", link = null;
let sortBy = "sellT", sortDesc = true;

/* ---------- paste ---------- */
// Quantities: 1000, 1,000, 1.000, 1 000 (game and browser separators); with an optional x before or after (5x, x5).
const clean = s => s.replace(/[   ]/g, " ").replace(/\s+/g, " ").trim();
const QTY = /^(?:x ?)?(\d{1,3}(?:[,. ']\d{3})+|\d+)(?: ?x)?$/i;
function qtyOf(s) { const m = clean(s).match(QTY); return m ? parseInt(m[1].replace(/\D/g, ""), 10) : NaN; }
// Asset and contract lists mark some names with a trailing *; fittings add /OFFLINE to offline modules.
const idOf = name => D.byName.get(clean(name).replace(/\s*\*$/, "").replace(/\s*\/offline$/i, "").toLowerCase());

/** One line of the paste -> [typeID, quantity], "skip" (a line that names no item, e.g. "[Empty High slot]"), or null. */
function parseLine(raw) {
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
function parsePaste(text) {
  const byId = new Map(), skipped = [];
  for (const raw of text.split(/\r?\n/)) {
    if (!raw.trim()) continue;
    const r = parseLine(raw);
    if (r === "skip") continue;
    if (!r) { skipped.push(clean(raw)); continue; }
    byId.set(r[0], (byId.get(r[0]) || 0) + r[1]);
  }
  return { list: [...byId].map(([id, qty]) => ({ id, qty })), skipped };
}
// Items as "name<tab>quantity" lines (what a shared link's paste box shows).
const itemsText = list => list.map(([id, q]) => `${D.types[id][0]}\t${q}`).join("\n");

// A shortened ISK value (1.43B) that shows the exact amount on hover (see the tooltip in mount).
const iskFull = v => v == null ? `<span class="muted">—</span>` : `<span class="isk-full" data-isk="${v}">${isk(v)}</span>`;

/* ---------- calculation ---------- */
function compute() {
  let sell = 0, buy = 0, split = 0, vol = 0, units = 0;
  const noSell = [], noBuy = [];
  const rows = items.list.map(({ id, qty }) => {
    const [name, v] = D.types[id], q = P.quote(id);
    const sp = q.sell != null && q.buy != null ? (q.sell + q.buy) / 2 : null;
    const r = { id, name, qty, vol: v * qty, sell: q.sell, buy: q.buy,
      sellT: q.sell == null ? null : q.sell * qty, buyT: q.buy == null ? null : q.buy * qty, splitT: sp == null ? null : sp * qty };
    if (r.sellT == null) noSell.push(name); else sell += r.sellT;
    if (r.buyT == null) noBuy.push(name); else buy += r.buyT;
    if (r.splitT != null) split += r.splitT;
    vol += r.vol; units += qty;
    return r;
  });
  return { rows, sell, buy, split, vol, units, noSell, noBuy };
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
  D.byName = new Map();
  for (const [id, [name]] of Object.entries(D.types)) { const k = name.toLowerCase(); if (!D.byName.has(k)) D.byName.set(k, id); }   // a few SKIN names repeat: the oldest type wins

  el.innerHTML = TEMPLATE;
  $ = id => el.querySelector("#" + id);
  P.on(() => render());

  function appraise() {
    pasteText = $("paste").value;
    items = parsePaste(pasteText);
    P.want(items.list.map(e => e.id));     // the server fetches prices it has never had
    const err = $("pasteErr");
    err.hidden = !!items.list.length;
    err.textContent = items.list.length ? "" : pasteText.trim() ? "No item in the paste was recognised." : "Paste items first.";
    if (!items.list.length) items = null;
    render();
  }
  $("calc").addEventListener("click", appraise);
  $("paste").addEventListener("keydown", e => { if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) { e.preventDefault(); appraise(); } });
  $("paste").addEventListener("input", e => { pasteText = e.target.value; leaveLink("appraisal"); });
  $("clear").addEventListener("click", () => { $("paste").value = pasteText = ""; items = null; $("pasteErr").hidden = true; leaveLink("appraisal"); render(); });
  $("itemTable").addEventListener("click", e => {
    const th = e.target.closest("th[data-sort]"); if (!th) return;
    const k = th.dataset.sort;
    if (k === sortBy) sortDesc = !sortDesc; else { sortBy = k; sortDesc = k !== "name"; }
    render();
  });

  // Exact amount of a shortened value, on hover (and on tap: touch browsers send mouseover).
  $("results").addEventListener("mouseover", e => {
    const v = e.target.closest("[data-isk]");
    if (v) showTip(v, fullIsk(+v.dataset.isk), { below: true });
  });
  $("results").addEventListener("mouseout", e => { if (e.target.closest("[data-isk]")) hideTip(); });

  /* ----- shared links: the appraised items; the visitor's own market and current prices ----- */
  link = linkUI(el, "appraisal", {
    getState: () => items ? { v: 1, items: items.list.map(e => [+e.id, e.qty]), m: P.hub() } : [null, "Appraise some items first."],
    apply: st => {
      const list = (Array.isArray(st.items) ? st.items : []).filter(x => Array.isArray(x) && D.types[x[0]] && Number.isInteger(x[1]) && x[1] > 0);
      $("paste").value = pasteText = itemsText(list);
      appraise();
    },
    what: "the sender's items, at today's prices.",
    buttons: [["Cancel", () => { link.close(); leaveLink("appraisal"); $("clear").click(); }]],
  });

  /* ----- results ----- */
  function render() {
    $("results").hidden = !items;
    $("pasteSum").innerHTML = items ? `<b>${nf0.format(items.list.length)}</b> item type${items.list.length === 1 ? "" : "s"}` : "";
    if (!items) return;
    const c = compute(), where = esc(P.hubName());
    const tile = (label, v, small = "", lead = false) => `<div class="tile${lead ? " lead" : ""}"><span>${label}</span><b>${v}</b>${small ? `<small>${small}</small>` : ""}</div>`;
    $("tiles").innerHTML = tile("Sell", iskFull(c.sell), `lowest sell, ${where}`)
      + tile("Buy", iskFull(c.buy), `highest buy, ${where}`)
      + tile("Split", iskFull(c.split), "halfway between buy and sell", true)
      + tile("Volume", `${c.vol >= 100 ? nf0.format(c.vol) : nf2.format(c.vol)} m³`, `${nf0.format(c.units)} unit${c.units === 1 ? "" : "s"}, packaged`);

    const w = [], names = a => a.slice(0, 12).map(esc).join(", ") + (a.length > 12 ? ` and ${a.length - 12} more` : "");
    const st = P.status();
    if (!st.at) w.push(st.error ? esc(st.error) : "Loading prices…");
    else {
      if (c.noSell.length) w.push(`No sell orders on ${where}, left out of Sell and Split: ${names(c.noSell)}.`);
      const buyOnly = c.noBuy.filter(n => !c.noSell.includes(n));
      if (buyOnly.length) w.push(`No buy orders on ${where}, left out of Buy and Split: ${names(buyOnly)}.`);
    }
    if (items.skipped.length) w.push(`Not recognised (not an item sold on the market, or a line this page can't read): ${names(items.skipped)}.`);
    $("warns").innerHTML = w.map(t => `<p class="warn">${t}</p>`).join("");

    const k = sortBy, rows = c.rows.slice().sort((a, b) => {
      if (k === "name") return sortDesc ? b.name.localeCompare(a.name) : a.name.localeCompare(b.name);
      const x = a[k] ?? -1, y = b[k] ?? -1;                 // no price sorts as lowest
      return sortDesc ? y - x : x - y;
    });
    const cols = [["name", "Item"], ["qty", "Quantity"], ["vol", "m³"], ["sell", "Sell"], ["buy", "Buy"], ["sellT", "Sell total"], ["buyT", "Buy total"], ["splitT", "Split total"]];
    const money = v => v == null ? `<span class="muted">—</span>` : nf2.format(v);
    $("itemTable").innerHTML = `<thead><tr>${cols.map(([key, t]) => `<th data-sort="${key}" aria-sort="${key === k ? (sortDesc ? "descending" : "ascending") : "none"}">${t}${key === k ? (sortDesc ? " ▾" : " ▴") : ""}</th>`).join("")}</tr></thead><tbody>`
      + rows.map(r => `<tr><td>${esc(r.name)}</td><td>${nf0.format(r.qty)}</td><td>${r.vol >= 100 ? nf0.format(r.vol) : nf2.format(r.vol)}</td>`
        + `<td>${money(r.sell)}</td><td>${money(r.buy)}</td><td>${iskFull(r.sellT)}</td><td>${iskFull(r.buyT)}</td><td>${iskFull(r.splitT)}</td></tr>`).join("")
      + `<tr class="total"><td>Total</td><td>${nf0.format(c.units)}</td><td>${c.vol >= 100 ? nf0.format(c.vol) : nf2.format(c.vol)}</td><td></td><td></td><td>${iskFull(c.sell)}</td><td>${iskFull(c.buy)}</td><td>${iskFull(c.split)}</td></tr></tbody>`;
  }
}

export function openLink(id) { return link?.open(id); }
export function unsavedNote() { return pasteText.trim() ? "pasted items" : null; }
