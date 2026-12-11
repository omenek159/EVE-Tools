// App shell: module registry, menu, hash routing, lazy module loading, settings drawer.
import { hideTip, store, esc, fightGap, setFightGap, VERSION_RE, cmpVersion } from "./shared.js";
import { APP_VERSION } from "./version.js";
import * as P from "./prices.js";

/* ---------- module registry ----------
   To add a tool: create js/modules/<name>.js exporting mount(el) and optionally reset(), unsavedNote() and
   openLink(id) (shows a shared link's state: js/links.js, link.php),
   then add one entry here. `tag` (optional) is a small label next to the name in the menu, e.g. "WIP". `keys` are the browser-storage keys the module uses (for Settings → reset). */
const MODULES = [
  { id: "mining", label: "Mining calc", file: "./modules/ore.js",
    resetLabel: "Reset mining calculator", keys: ["oreProfitCalc.v1"] },
  { id: "reprocessing", label: "Reprocessing", file: "./modules/reprocessing.js",
    resetLabel: "Reset reprocessing settings", keys: ["eveTools.reprocessing.v1"] },
  { id: "appraisal", label: "Appraisal", file: "./modules/appraisal.js",
    resetLabel: "Reset appraisal market", keys: ["eveTools.appraisal.v1"] },
  { id: "incursions", label: "Incursions", file: "./modules/incursions.js", keys: [] },   // saves nothing
  { id: "combat-log", label: "Combat log", file: "./modules/combatlog.js",
    resetLabel: "Reset combat log fight gap", keys: ["eveTools.combatlog.v1"] },   // only the fight gap (Settings)
  { id: "rdf", label: "RDF", file: "./modules/rdf.js",
    resetLabel: "Reset RDF Nanoswarm order", keys: ["eveTools.rdf.v2"] },
];
const LIVE = MODULES.filter(m => !m.soon);

/* ---------- settings state ---------- */
const APP_KEY = "eveTools.app.v1";
// last: the tool on screen when the page was last used (saved on every tab change); it opens when the URL names no tool.
const APP = Object.assign({ theme: "auto" }, store.getJSON(APP_KEY, {}));
const saveApp = () => store.setJSON(APP_KEY, APP);
if ("start" in APP) { if (!APP.last) APP.last = APP.start; delete APP.start; saveApp(); }   // the old "Start page" setting (removed) seeds the first "last"

function applyTheme() {
  if (APP.theme === "auto") delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = APP.theme;
  document.querySelectorAll("#setTheme button").forEach(b => b.setAttribute("aria-pressed", b.dataset.theme === APP.theme));
}

/* ---------- menu + view containers ---------- */
const menu = document.getElementById("menuItems");
const views = document.getElementById("views");
menu.innerHTML = MODULES.map(m => m.soon
  ? `<a class="soon" aria-disabled="true">${m.label}<span class="tag">soon</span></a>`
  : `<a href="#${m.id}" data-view="${m.id}">${m.label}${m.tag ? `<span class="tag">${m.tag}</span>` : ""}</a>`).join("");

/* ---------- lazy loading ---------- */
const loaded = new Map(); // id -> Promise<module>
function load(m) {
  if (loaded.has(m.id)) return loaded.get(m.id);
  const el = document.createElement("div");
  el.className = "inner wrap";
  el.dataset.viewPanel = m.id;
  el.innerHTML = `<p class="sub">Loading ${m.label}…</p>`;
  views.appendChild(el);
  const p = import(m.file)
    .catch(err => { err.importFailed = true; throw err; })
    .then(async mod => { await mod.mount(el); el.querySelectorAll(".side").forEach(watchSide); onceDone(); return mod; })
    .catch(err => {
      console.error(err);
      // After an update, a tool opened for the first time comes from the server while the files this page loaded
      // earlier stay in memory, so they may not fit together (e.g. "does not provide an export named ..."): refresh
      // the cached files and reload, once per tab. A real outage still ends in the message below.
      if (err.importFailed && navigator.onLine !== false && reloadOnce()) return new Promise(() => {});
      el.innerHTML = `<p class="msg err">Couldn't load ${m.label}. Reload the page to try again.</p>`;
      loaded.delete(m.id);
      throw err;
    });
  loaded.set(m.id, p);
  return p;
}

/* ---------- sticky side column ----------
   .side sticks under the menu (css: top: var(--side-top, 58px)). A side column taller than the window would hide
   its bottom until the main column had scrolled to its end (e.g. RDF's Nanoswarms below a long wave list), so its
   sticky top follows the scroll instead: scrolling down moves it up with the page until its bottom is in view,
   scrolling up moves it back down until its top is under the menu again. */
const SIDE_TOP = 58, SIDE_GAP = 16;
const sideTop = new WeakMap();   // side -> current sticky top (px)
let lastY = scrollY;
function placeSides(dy = 0) {
  document.querySelectorAll("[data-view-panel]:not([hidden]) .side").forEach(side => {
    const min = Math.min(SIDE_TOP, innerHeight - side.offsetHeight - SIDE_GAP);
    const t = Math.max(min, Math.min(SIDE_TOP, (sideTop.get(side) ?? SIDE_TOP) - dy));
    if (t === sideTop.get(side)) return;
    sideTop.set(side, t);
    if (t === SIDE_TOP) side.style.removeProperty("--side-top"); else side.style.setProperty("--side-top", `${t}px`);
  });
}
const sideSize = typeof ResizeObserver === "function" ? new ResizeObserver(() => placeSides()) : null;
function watchSide(side) { sideSize?.observe(side); placeSides(); }
addEventListener("scroll", () => { const y = scrollY; placeSides(y - lastY); lastY = y; }, { passive: true });
addEventListener("resize", () => placeSides());

// #<tool> opens a tool; #<tool>/<id> also opens a shared link (js/links.js) in it.
function route() {
  const [h, linkId] = location.hash.slice(1).split("/");
  const m = LIVE.find(x => x.id === h) || LIVE.find(x => x.id === APP.last) || LIVE[0];   // a saved tool that no longer exists (e.g. the old "ore-prices"): the first tool
  if (APP.last !== m.id) { APP.last = m.id; saveApp(); }
  load(m).then(mod => {
    if (!linkId || m.id !== h) return;
    if (mod.openLink) mod.openLink(linkId); else history.replaceState(null, "", `#${m.id}`);
  }).catch(() => {});
  views.querySelectorAll("[data-view-panel]").forEach(p => p.hidden = p.dataset.viewPanel !== m.id);
  placeSides();
  menu.querySelectorAll("a[data-view]").forEach(a => a.dataset.view === m.id ? a.setAttribute("aria-current", "page") : a.removeAttribute("aria-current"));
  hideTip();
  if (m.id !== shownTool) { shownTool = m.id; beat(); }
}
addEventListener("hashchange", route);

/* ---------- visitor statistics heartbeat ----------
   Tells the server which tool is on screen: when the page loads, when the tab changes, every 2 minutes while the
   page is visible, and once (no tool) when it's hidden or closed. Logged by prices.php (lib/usage.php), shown on
   stats.php. PAGE_ID is random per page load and lives in memory only. POST to prices.php so it isn't mistaken
   for an ad tracker and blocked. */
const BEAT_URL = new URL("../prices.php", import.meta.url);
const PAGE_ID = Array.from(crypto.getRandomValues(new Uint8Array(12)), b => "abcdefghijklmnopqrstuvwxyz0123456789"[b % 36]).join("");
let shownTool = "", firstBeat = true;
function beat(hidden = false) {
  if (hidden ? firstBeat : document.visibilityState !== "visible") return;   // nothing to close before the first beat
  const p = new URLSearchParams({ beat: "1", pv: PAGE_ID, tool: hidden ? "" : shownTool, m: P.hub() });
  if (firstBeat && !hidden) { p.set("n", "1"); if (P.returning) p.set("r", "1"); firstBeat = false; }
  try {
    if (!(navigator.sendBeacon && navigator.sendBeacon(BEAT_URL, p)))
      fetch(BEAT_URL, { method: "POST", body: p, keepalive: true }).catch(() => {});
  } catch (_) {}
}
setInterval(() => beat(), 2 * 60 * 1000);
document.addEventListener("visibilitychange", () => beat(document.visibilityState !== "visible"));

/* ---------- settings drawer ---------- */
const drawer = document.getElementById("settings"), scrim = document.getElementById("scrim"), opener = document.getElementById("openSettings");
const resetMsg = document.getElementById("resetMsg");
function openSettings() { gapIn.value = fightGap(); drawer.hidden = false; scrim.hidden = false; document.getElementById("closeSettings").focus(); }
function closeSettings() { drawer.hidden = true; scrim.hidden = true; resetMsg.textContent = ""; opener.focus(); }
opener.addEventListener("click", openSettings);
document.getElementById("closeSettings").addEventListener("click", closeSettings);
scrim.addEventListener("click", closeSettings);
addEventListener("keydown", e => { if (e.key === "Escape" && !drawer.hidden) closeSettings(); });

document.querySelectorAll("#setTheme button").forEach(b => b.addEventListener("click", () => { APP.theme = b.dataset.theme; saveApp(); applyTheme(); }));

// Combat log fight gap (shared.js): saved on change, Combat log re-renders on "eve:fightgap"
const gapIn = document.getElementById("setFightGap");
gapIn.addEventListener("change", () => { gapIn.value = setFightGap(gapIn.value); });

const resets = document.getElementById("resetButtons");
resets.innerHTML = LIVE.filter(m => m.resetLabel).map(m => `<button class="btn danger" type="button" data-reset="${m.id}">${m.resetLabel}</button>`).join("");
resets.addEventListener("click", async e => {
  const b = e.target.closest("[data-reset]"); if (!b) return;
  const m = LIVE.find(x => x.id === b.dataset.reset);
  m.keys.forEach(k => store.remove(k));
  if (loaded.has(m.id)) { try { (await loaded.get(m.id)).reset?.(); } catch (_) {} }
  gapIn.value = fightGap();
  resetMsg.className = "msg ok"; resetMsg.textContent = `${m.label}: done.`;
});

/* ---------- market prices (shared by every tool): status in the header, choices in Settings ---------- */
const hubSel = document.getElementById("setHub"), basisSel = document.getElementById("setBasis");
basisSel.innerHTML = Object.entries(P.BASES).map(([v, t]) => `<option value="${v}">${esc(t)}</option>`).join("");
hubSel.addEventListener("change", () => P.setHub(hubSel.value));
basisSel.addEventListener("change", () => P.setBasis(basisSel.value));
document.getElementById("priceRetry").addEventListener("click", () => P.retry());
document.getElementById("priceStatus").addEventListener("click", () => { openSettings(); hubSel.focus(); });
const fmtWhen = t => { const d = new Date(t); return d.toLocaleString([], d.toDateString() === new Date().toDateString()
  ? { hour: "numeric", minute: "2-digit" } : { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }); };
function renderPrices() {
  const s = P.status(), btn = document.getElementById("priceStatus");
  if (hubSel.options.length !== Object.keys(P.getMarkets()).length)
    hubSel.innerHTML = Object.entries(P.getMarkets()).map(([v, t]) => `<option value="${esc(v)}">${esc(t)}</option>`).join("");
  hubSel.value = P.hub(); basisSel.value = P.basis();
  for (const id of ["priceDot", "priceDot2"]) document.getElementById(id).className = "dot " + (s.state === "loading" || s.state === "none" ? "" : s.state);
  const short = s.at ? `${P.hubName()} · ${fmtWhen(s.at)}` : s.noServer ? "No prices" : s.error ? "Prices: error" : "Loading prices…";
  document.getElementById("priceShort").textContent = short + (s.jobLate ? " ⚠" : "");
  btn.title = s.at ? `${P.hubName()} prices (${P.basisName().toLowerCase()}), updated ${fmtWhen(s.at)}${s.jobLate ? ". The server's price job hasn't run for a while, so they may be out of date." : ""}. Click to change.` : short;
  document.getElementById("priceLong").innerHTML = s.at
    ? `${esc(P.hubName())}, ${s.items} items. Updated ${esc(fmtWhen(s.at))}. ` + (s.jobLate
      ? `<span class="warnsum">⚠ The server's price job hasn't run since ${esc(fmtWhen(s.jobAt))}, so these prices may be out of date.</span>` : "They refresh automatically.")
    : s.noServer ? "No prices." : `Loading ${esc(P.hubName())} prices…`;
  document.getElementById("priceErrText").textContent = s.error;
  document.getElementById("priceErr").hidden = !s.error;
}
P.on(renderPrices);
P.ready.then(renderPrices);
renderPrices();

/* ---------- update check ----------
   Re-read js/version.js from the server, bypassing the browser cache. When its APP_VERSION is newer than the one
   this page loaded, offer a reload. Versions are "YEAR.MONTH.MINOR" (older ones "MAJOR.MINOR"; a missing part counts as 0). */
const VERSION_URL = new URL("./version.js", import.meta.url);
const SHELL_FILES = ["../index.html", "../css/app.css", "./app.js", "./shared.js", "./prices.js", "./links.js", "./version.js", "../data/ores.json", "../data/markets.json", "../data/rdf.json"];
let lastCheck = 0, checking = false, noServer = false, dismissed = "";
document.getElementById("appVer").textContent = APP_VERSION;

async function unsavedNotes() {
  const notes = [];
  for (const p of loaded.values()) { try { const n = (await p).unsavedNote?.(); if (n) notes.push(n); } catch (_) {} }
  return notes;
}
async function checkVersion() {
  if (checking || noServer) return; checking = true; lastCheck = Date.now();
  try {
    const r = await fetch(VERSION_URL, { cache: "no-store" });
    const m = r.ok && VERSION_RE.exec(await r.text());
    if (!m) { noServer = true; return; }
    const latest = m[1];
    if (cmpVersion(latest, APP_VERSION) > 0 && latest !== dismissed) {
      const notes = await unsavedNotes();
      document.getElementById("updText").innerHTML = `<b>Version ${latest} is available.</b> You're using version ${APP_VERSION}. Your settings are kept${notes.length ? `, but ${notes.join(" and ")} will need to be pasted again` : ""}.`;
      document.getElementById("updBar").dataset.latest = latest;
      document.getElementById("updWrap").hidden = false;
    }
  } catch (_) { /* offline: try again next time */ }
  finally { checking = false; }
}
// Refresh the browser's cached copies first, so the reload can't mix old and new files.
async function freshReload() {
  const urls = [...SHELL_FILES, ...LIVE.map(m => m.file)].map(f => new URL(f, import.meta.url));
  urls.push(new URL(location.pathname, location.href));   // the page as it was opened ("/" as well as "/index.html")
  await Promise.all(urls.map(u => fetch(u, { cache: "reload" }).catch(() => {})));
  location.reload();
}
document.getElementById("updReload").addEventListener("click", freshReload);
// A tool that couldn't load reloads the page once per tab (sessionStorage flag, cleared once a tool loads).
const RELOAD_FLAG = "eveTools.reloadedForTool";
function reloadOnce() {
  try { if (sessionStorage.getItem(RELOAD_FLAG)) return false; sessionStorage.setItem(RELOAD_FLAG, "1"); }
  catch (_) { return false; }      // no sessionStorage: no way to stop a reload loop, so don't reload
  freshReload();
  return true;
}
function onceDone() { try { sessionStorage.removeItem(RELOAD_FLAG); } catch (_) {} }
document.getElementById("updLater").addEventListener("click", () => {
  dismissed = document.getElementById("updBar").dataset.latest || "";    // don't ask again for this version
  document.getElementById("updWrap").hidden = true;
});
setInterval(checkVersion, 5 * 60 * 1000);
document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible" && Date.now() - lastCheck > 2 * 60 * 1000) checkVersion(); });
setTimeout(checkVersion, 3000);

applyTheme();
route();
