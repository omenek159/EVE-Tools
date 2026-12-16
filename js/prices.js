// Market prices shared by every module: one market and price basis for the whole app (chosen in Settings),
// one copy of the prices, one status (shown in the header and in Settings).
// Prices come only from prices.php on the same server, which serves what the server's price job saved
// (cron/prices.php: Fuzzwork data, fetched when Fuzzwork publishes, about every 30 minutes).
// Modules call want(ids) with the items they need, read price(id), and listen with on(fn).
// Appraisal also asks for live prices with live(ids): ESI order books read by the server (lib/esi.php), at most
// 5 minutes old, kept in memory only.
import { store } from "./shared.js";

const KEY = "eveTools.prices.v1";
const OLD_ORE_KEY = "oreProfitCalc.v1";             // the Ore module kept market, basis and prices before
const PRICES_URL = new URL("../prices.php", import.meta.url);
const MARKETS_URL = new URL("../data/markets.json", import.meta.url);
const SYNC_EVERY = 2 * 60 * 1000;                   // ask for anything newer this often (the price job runs this often too)
const JOB_LATE = 15 * 60 * 1000;                    // the price job hasn't run for this long: prices may be out of date
const RETRY_MIN = [1, 2, 5];                        // minutes to wait after the 1st, 2nd, 3rd+ failure in a row
const KEEP_FIRST = ["34"];                          // no saved copy yet (first visit, on a tool without prices): Tritanium, for the header's status
const LIVE_PART = 300;                              // items per live-price request (the server fetches at most this many from ESI)
export const BASES = {
  sellPct: "Sell, 5th percentile", sellMin: "Sell, lowest", buyMax: "Buy, highest",
  buyPct: "Buy, 5th percentile", split: "Split (buy/sell mid)",
};

/* ---------- saved state: {hub, basis, cache: {hub, at, ids, data}} ---------- */
function load() {
  const s = store.getJSON(KEY, null);
  if (s) return s;
  const ore = store.getJSON(OLD_ORE_KEY, {}) || {};                 // first run: take over the Ore module's choices
  const p = ore.prices && ore.prices.source === "fuzzwork" ? ore.prices : null;
  return { hub: ore.hub || "station:60003760", basis: ore.basis in BASES ? ore.basis : "sellPct",
    cache: p ? { hub: p.hub, at: p.at, ids: Object.keys(p.data || {}), data: p.data || {} } : null };
}
/** This browser had opened EVE Tools before (for the visitor statistics' new/returning count). */
export const returning = store.getJSON(KEY, null) != null;
const S = load();
const save = () => store.setJSON(KEY, S);
save();                                             // keep what was taken over from the Ore module's old settings

let markets = { "station:60003760": "Jita IV-4" };
const wanted = new Set(), listeners = new Set();
let jobAt = null, error = "", noServer = false, syncing = false, pending = false, lastSync = 0, retryStep = 0, retryTimer = null;

export const ready = fetch(MARKETS_URL).then(r => r.ok ? r.json() : null).then(m => { if (m) markets = m; }).catch(() => {});

function emit() { listeners.forEach(fn => { try { fn(); } catch (e) { console.error(e); } }); }
/** Call fn whenever prices, market, basis or status change. Returns a function that stops it. */
export function on(fn) { listeners.add(fn); return () => listeners.delete(fn); }

export const getMarkets = () => markets;
export const hub = () => S.hub;
export const basis = () => S.basis;
export const hubName = (v = S.hub) => markets[v] || v;
export const basisName = () => BASES[S.basis];
export function setHub(v) { if (v === S.hub || !(v in markets)) return; S.hub = v; save(); emit(); sync(); }
export function setBasis(v) { if (v === S.basis || !(v in BASES)) return; S.basis = v; save(); emit(); }

/** Prices of the current market are loaded (possibly from an earlier visit). */
const current = () => S.cache && S.cache.hub === S.hub ? S.cache : null;

/** Unit price of an item on the current market and basis, or null (no orders / not loaded). */
export function price(id) {
  const c = current(), d = c && c.data[id]; if (!d) return null;
  const n = v => (v == null || v === "") ? null : parseFloat(v);
  const s = d.sell || {}, b = d.buy || {};
  let v;
  switch (S.basis) {
    case "sellPct": v = n(s.percentile); break;
    case "sellMin": v = n(s.min); break;
    case "buyMax": v = n(b.max); break;
    case "buyPct": v = n(b.percentile); break;
    case "split": { const x = n(b.max), y = n(s.min); v = (x == null || y == null) ? null : (x + y) / 2; break; }
  }
  return (v == null || isNaN(v) || v <= 0) ? null : v;
}

/** Lowest sell and highest buy of an item on the current market, whatever the basis: {sell, buy}, each a
 *  number or null (no orders / not loaded). For tools that show both sides (Appraisal). */
export function quote(id) {
  const c = current(), d = c && c.data[id];
  const n = v => { const x = v == null || v === "" ? NaN : parseFloat(v); return x > 0 ? x : null; };
  return { sell: n(d?.sell?.min), buy: n(d?.buy?.max) };
}

/**
 * Where prices stand, for status lines:
 * state "ok" | "old" (job late or prices > 6 h old) | "loading" | "err" | "none" (no prices and not loading)
 */
export function status() {
  const c = current();
  return { state: noServer ? "err" : c ? (jobAt != null && Date.now() - jobAt > JOB_LATE) || Date.now() - c.at > 6 * 36e5 ? "old" : "ok" : error ? "err" : "loading",
    hub: S.hub, at: c ? c.at : null, items: c ? Object.keys(c.data).length : 0, jobAt,
    jobLate: jobAt != null && Date.now() - jobAt > JOB_LATE, error, noServer };
}

/** The items a module needs prices for. Loads them if they aren't in the saved copy yet. */
export function want(ids) {
  let added = false;
  for (const id of ids) { const k = String(id); if (!wanted.has(k)) { wanted.add(k); added = true; } }
  if (added) { if (!lastSync) setTimeout(sync, 0); else sync(); }
}

async function request(ids, since, keep) {
  // POST: the item list (over a thousand items once Reprocessing or Appraisal is open) is too long for a URL.
  const body = new URLSearchParams({ market: S.hub, types: ids.join(",") });
  if (since) body.set("since", since);
  if (keep) body.set("keep", 1);
  return post(body, 20);
}
async function post(body, seconds) {
  const ctl = new AbortController(); const to = setTimeout(() => ctl.abort(), seconds * 1000);
  let r, json;
  // The timer covers reading the body too: a connection that stalls mid-reply (sleep, network change) would
  // otherwise leave sync() waiting for good, and every later check would only queue behind it.
  try {
    r = await fetch(PRICES_URL, { method: "POST", body, signal: ctl.signal, headers: { Accept: "application/json" }, cache: "no-store" });
    try { json = await r.json(); }
    catch (err) {
      if (!(err instanceof SyntaxError)) throw err;   // timeout or lost connection: retried, not "no server"
      const e = new Error(r.status === 404 ? "prices.php wasn't found on this server." : `The server answered with HTTP ${r.status} instead of price data. Check that PHP is enabled for prices.php.`);
      e.noServer = true; throw e;
    }
  } finally { clearTimeout(to); }
  if (!r.ok || json.error) throw new Error(json.error || `The server answered with HTTP ${r.status}.`);
  return json;
}
const errText = e => e.name === "AbortError" ? "The server didn't answer in time."
  : e instanceof TypeError ? "Couldn't reach your server. Check your connection." : e.message;

/**
 * Ask prices.php for anything newer (all of it when the market changed or new items are wanted).
 * Until a tool has asked for prices (the page opened on a tool without them, e.g. Combat log), the items of the
 * saved copy are kept up to date instead ("keep"; just Tritanium without one), so the header, Settings and the next
 * price tool opened show current prices.
 * Keep requests don't make the server fetch items it lacks or count them as asked for, so old pastes still expire.
 */
export async function sync() {
  const keep = !wanted.size, ids = keep ? (S.cache && S.cache.ids.length ? S.cache.ids : KEEP_FIRST) : [...wanted];
  if (noServer || !ids.length) return;
  if (syncing) { pending = true; return; }
  syncing = true; pending = false; lastSync = Date.now();
  clearTimeout(retryTimer); retryTimer = null;
  const hubAsked = S.hub;
  try {
    const c = current(), complete = c && ids.every(id => c.ids.includes(id));
    const json = await request(ids, complete ? Math.floor(c.at / 1000) : 0, keep);
    if (hubAsked === S.hub) {
      jobAt = json.jobAt ? json.jobAt * 1000 : null;
      if (json.data) { S.cache = { hub: S.hub, at: json.fetchedAt * 1000, ids, data: json.data }; save(); }
    }
    error = ""; retryStep = 0;
  } catch (e) {
    if (e.noServer) { noServer = true; error = "prices.php isn't available here. EVE Tools loads prices only through prices.php, so open it on your PHP server."; }
    else {
      const wait = RETRY_MIN[Math.min(retryStep, RETRY_MIN.length - 1)]; retryStep++;
      error = `${errText(e)} Trying again in ${wait} minute${wait > 1 ? "s" : ""}.`;
      retryTimer = setTimeout(sync, wait * 60 * 1000);
    }
  } finally {
    syncing = false; emit();
    if (pending) sync();
  }
}
/* ---------- live prices (ESI, through prices.php?live=1) ---------- */
const liveCache = {};                               // {market: {typeID: {sell, buy, at, exp, src, why?}}}

/**
 * Live lowest sell and highest buy of `ids` on `market` (default: the app's market; Appraisal passes its own): {typeID: {sell, buy, at (unix s: when ESI
 * produced them), exp (unix s: when ESI has newer ones), src: "esi" | "fw", why?}}. src "fw": the server
 * couldn't get it from ESI (why says why) and sent the price job's Fuzzwork price. Asks the server only for items
 * past their `exp`. Throws an Error with a message for the page when the server can't be reached.
 */
export async function live(ids, market = S.hub) {
  const c = liveCache[market] || (liveCache[market] = {}), now = Date.now() / 1000;
  const due = [...new Set(ids.map(String))].filter(id => !(c[id]?.exp > now));
  for (let i = 0; i < due.length; i += LIVE_PART) {
    let json;
    try { json = await post(new URLSearchParams({ live: 1, market, types: due.slice(i, i + LIVE_PART).join(",") }), 90); }
    catch (e) { throw new Error(errText(e)); }
    for (const [id, q] of Object.entries(json.data || {})) c[id] = q.src === "fw" && json.why ? { ...q, why: json.why } : q;
  }
  return Object.fromEntries(ids.map(id => [id, c[id]]).filter(([, q]) => q));
}

/* ---------- CCP's average prices (ESI /markets/prices, saved hourly by the price job) ---------- */
const avgCache = {};                                // {typeID: average price | null (none)}
let avgAt = 0;                                      // when the server's copy was fetched (unix s)
/**
 * CCP's average prices of `ids` ({typeID: ISK}; items without one are left out): what each item has traded for
 * lately across New Eden. Appraisal uses them to spot sell or buy orders far from the usual price. Not the adjusted
 * price: for salvage it is far below the market (Tangled Power Conduit: adjusted 402, average 103,621, Jita ~90k,
 * 2026-12). Asks the server only for items it hasn't asked about in the last hour. Throws when the server can't
 * answer.
 */
export async function average(ids) {
  const fresh = Date.now() / 1000 - avgAt < 3600;
  const due = [...new Set(ids.map(String))].filter(id => !fresh || !(id in avgCache));
  for (let i = 0; i < due.length; i += 5000) {
    const part = due.slice(i, i + 5000);
    const json = await post(new URLSearchParams({ adjusted: 1, types: part.join(",") }), 30);
    for (const id of part) avgCache[id] = json.average?.[id] || null;
    avgAt = json.fetchedAt || avgAt;
  }
  return Object.fromEntries(ids.map(id => [id, avgCache[id]]).filter(([, a]) => a > 0));
}

/** "Try again" after an error. */
export function retry() { noServer = false; retryStep = 0; error = ""; emit(); sync(); }

setInterval(sync, SYNC_EVERY);
// A page that opens on a tool without prices still refreshes the saved copy (keep mode, see sync()). Waits a moment
// so a price tool opening now asks first, in one request.
setTimeout(() => { if (!lastSync) sync(); }, 3000);
document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible" && Date.now() - lastSync > 60 * 1000) sync(); });
