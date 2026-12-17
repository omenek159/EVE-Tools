// Shared helpers used by every module: number formatting, escaping, tooltip, browser storage.

export const r2 = x => Math.round((x + Number.EPSILON) * 100) / 100;
export const nf2 = new Intl.NumberFormat("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
export const nf0 = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });

/** Compact ISK: 1.23B, 4.5M, 12.3k */
export function isk(v) {
  if (v == null) return "—";
  const a = Math.abs(v);
  if (a >= 1e9) return (v / 1e9).toFixed(2) + "B";
  if (a >= 1e6) return (v / 1e6).toFixed(1) + "M";
  if (a >= 1e3) return (v / 1e3).toFixed(1) + "k";
  return nf2.format(v);
}
export const fullIsk = v => v == null ? "no orders" : nf2.format(v) + " ISK";
export const esc = s => String(s).replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
/**
 * isk(v) as HTML: a shortened value (1.2M, 3.40B, 12.5k) shows the exact amount on hover (handler below).
 * With `note` (plain text), the value is highlighted (.odd: warning colour, a "!" before it) and the note follows the
 * exact amount in the tooltip, whatever the size of the value (Appraisal's outlier prices).
 */
export const iskTip = (v, note = "") => v == null || (!note && Math.abs(v) < 1e3) ? isk(v)
  : `<span class="isk-full${note ? " odd" : ""}" data-isk="${v}"${note ? ` data-note="${esc(note)}"` : ""}>${note ? `<b class="odd-mark" aria-hidden="true">!</b>` : ""}${isk(v)}</span>`;

/* ---------- tooltip (one shared element) ---------- */
const tip = document.getElementById("tip");
export function hideTip() { tip.hidden = true; }
/** Show the tooltip next to `anchor` (to its right), or under it with { below: true }. */
export function showTip(anchor, html, { below = false } = {}) {
  tip.innerHTML = html;
  tip.hidden = false;
  const r = anchor.getBoundingClientRect(), tw = tip.offsetWidth, th = tip.offsetHeight;
  if (below) {
    const x = Math.min(Math.max(8, r.left), innerWidth - tw - 8);
    let y = r.bottom + 6; if (y + th > innerHeight - 8) y = r.top - th - 6;
    tip.style.left = x + "px"; tip.style.top = Math.max(8, y) + "px";
    return;
  }
  let x = r.right + 8, y = r.top;
  if (x + tw > innerWidth - 8) x = r.left - tw - 8;
  if (x < 8) { x = Math.max(8, Math.min(innerWidth - tw - 8, r.left)); y = r.bottom + 6; if (y + th > innerHeight - 8) y = r.top - th - 6; }
  y = Math.max(8, Math.min(y, innerHeight - th - 8));
  tip.style.left = x + "px"; tip.style.top = y + "px";
}
addEventListener("scroll", hideTip, { passive: true });
// Exact amount of any iskTip() value, in every tool (on tap too: touch browsers send mouseover).
document.addEventListener("mouseover", e => {
  const v = e.target.closest?.("[data-isk]");
  if (v) showTip(v, fullIsk(+v.dataset.isk) + (v.dataset.note ? `<div class="tip-note">${esc(v.dataset.note)}</div>` : ""), { below: true });
});
document.addEventListener("mouseout", e => {
  const v = e.target.closest?.("[data-isk]");
  if (v && !v.contains(e.relatedTarget)) hideTip();
});

/* ---------- storage (this browser only; may be unavailable) ---------- */
export const store = {
  getJSON(key, fallback) { try { return JSON.parse(localStorage.getItem(key) || "null") ?? fallback; } catch (e) { return fallback; } },
  setJSON(key, val) { try { localStorage.setItem(key, JSON.stringify(val)); } catch (e) {} },
  get(key, fallback = "") { try { return localStorage.getItem(key) ?? fallback; } catch (e) { return fallback; } },
  set(key, val) { try { localStorage.setItem(key, val); } catch (e) {} },
  remove(key) { try { localStorage.removeItem(key); } catch (e) {} },
};

/* ---------- app version (update check in app.js) ----------
   VERSION_RE reads APP_VERSION out of js/version.js's text. cmpVersion compares versions part by part (so 2026.12.10
   is newer than 2026.12.9, and 2026.12.1 newer than the old 1.5; a missing part counts as 0): >0 when a is newer. */
export const VERSION_RE = /APP_VERSION\s*=\s*["']?(\d+(?:\.\d+)*)/;
export function cmpVersion(a, b) {
  const pa = String(a).split(".").map(Number), pb = String(b).split(".").map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) { const d = (pa[i] || 0) - (pb[i] || 0); if (d) return d; }
  return 0;
}

/* ---------- Combat log: fight gap (Settings) ----------
   Seconds without a combat line that end a fight. Set in Settings (app.js), read by Combat log; saved only when it
   isn't the default. A change fires "eve:fightgap". */
export const FIGHT_GAP = { KEY: "eveTools.combatlog.v1", DEF: 60, MIN: 5, MAX: 3600 };
export function fightGap() {
  const v = store.getJSON(FIGHT_GAP.KEY, {})?.fightGap;
  return Number.isInteger(v) && v >= FIGHT_GAP.MIN && v <= FIGHT_GAP.MAX ? v : FIGHT_GAP.DEF;
}
export function setFightGap(v) {
  v = Math.round(+v);
  v = Number.isFinite(v) ? Math.min(FIGHT_GAP.MAX, Math.max(FIGHT_GAP.MIN, v)) : FIGHT_GAP.DEF;
  if (v === FIGHT_GAP.DEF) store.remove(FIGHT_GAP.KEY); else store.setJSON(FIGHT_GAP.KEY, { fightGap: v });
  dispatchEvent(new CustomEvent("eve:fightgap"));
  return v;
}

/* ---------- hand-off between tools ----------
   sendTo("reprocessing", data) leaves data for that tool and opens its tab; the tool picks it up with
   takeFor("reprocessing") when it mounts, and on the "eve:handoff" event if it's already loaded. */
const inbox = new Map();
export function sendTo(tool, data) {
  inbox.set(tool, data);
  dispatchEvent(new CustomEvent("eve:handoff", { detail: tool }));
  location.hash = "#" + tool;
}
export function takeFor(tool) { const d = inbox.get(tool); inbox.delete(tool); return d; }
