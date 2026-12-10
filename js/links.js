// Shared links: a tool's inputs and settings saved on the server (link.php, MySQL) under a short code.
// A link is <page>#<tool>/<id>; app.js opens the tool and calls its openLink(id).
// A tool puts SHARE_BUTTON next to its title and LINK_NOTE under its head, then wires both with linkUI().
import { esc } from "./shared.js";
import * as P from "./prices.js";

const LINK_URL = new URL("../link.php", import.meta.url);

async function call(url, opts) {
  let r;
  try { r = await fetch(url, { cache: "no-store", headers: { Accept: "application/json" }, ...opts }); }
  catch (_) { throw new Error("Couldn't reach the server."); }
  const j = await r.json().catch(() => null);
  if (!r.ok || !j || j.error) throw new Error(j?.error || `link.php isn't available here (HTTP ${r.status}).`);
  return j;
}

/** Save a tool's state on the server; resolves to the link's full URL. Throws an Error with a message for the page. */
export async function createLink(tool, state) {
  const j = await call(LINK_URL, { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({ module: tool, state }) });
  return new URL(`#${tool}/${j.id}`, location.href).href;
}

/** The state behind a link: { module, createdAt, state }. A link saved by another tool opens that tool instead
 *  (resolves to null). Throws an Error with a message for the page. */
export async function readLink(id, tool) {
  const j = await call(`${LINK_URL}?id=${encodeURIComponent(id)}`);
  if (j.module !== tool) { location.replace(`#${j.module}/${id}`); return null; }
  return j;
}

/** Back to the tool's plain address (#tool) once the page no longer shows what the link held. */
export function leaveLink(tool) {
  if (location.hash.startsWith(`#${tool}/`)) history.replaceState(null, "", `#${tool}`);
}

/** Copy to the clipboard; false when the browser doesn't allow it. `text` may be a promise (e.g. text that needs a
 *  link from the server): the copy is started right away, while the click still counts (Safari refuses a copy
 *  started after waiting for the server), and fills in once the text is ready. */
export async function copyText(text) {
  if (typeof text !== "string" && window.ClipboardItem && navigator.clipboard?.write) {
    try {
      await navigator.clipboard.write([new ClipboardItem({ "text/plain": Promise.resolve(text).then(t => new Blob([t], { type: "text/plain" })) })]);
      return true;
    } catch (_) { /* try the plain way below */ }
  }
  try { await navigator.clipboard.writeText(await text); return true; } catch (_) { return false; }
}

/* ---------- page parts ---------- */
export const SHARE_BUTTON = `<button class="btn" data-share type="button" title="Save what's on this page on the server and copy a link to it">Copy link</button>
  <span class="msg share-msg" data-share-msg role="status"></span>`;
export const LINK_NOTE = `<div class="shared-note" data-link-note hidden><p></p><div class="note-btns" hidden></div></div>`;

/** Wire a tool's Copy link button and shared-link note (inside `el`).
 *  getState() -> the state to share, or [state, " (extra words for 'Link copied')"], or [null, "why there's nothing to share"]
 *  apply(state) -> show a link's state (may be async); return false if it couldn't be used
 *  what: the note's text after "Opened from a shared link (date): "
 *  buttons: [[label, onClick], ...] for the note (each onClick should end with close()); the usual pair is
 *    "Recalculate with my settings" (own settings, the link's inputs) and "Cancel" (the tool as normally opened)
 *  Returns { open(id), close(), shown() }. State should carry m/b (market, basis) for the market note (m alone: a tool that shows every basis). */
export function linkUI(el, tool, { getState, apply, what, buttons }) {
  const btn = el.querySelector("[data-share]"), msg = el.querySelector("[data-share-msg]");
  const note = el.querySelector("[data-link-note]"), text = note.querySelector("p"), nb = note.querySelector(".note-btns");
  const say = (html, cls = "") => { msg.className = "msg share-msg " + cls; msg.innerHTML = html; };
  btn.addEventListener("click", async () => {
    let s = getState(), extra = "";
    if (Array.isArray(s)) [s, extra] = s;
    if (!s) { say(esc(extra), "err"); return; }
    btn.disabled = true; say("Creating the link…");
    try {
      const urlP = createLink(tool, s), copied = copyText(urlP), url = await urlP;
      if (await copied) say(`Link copied${esc(extra)}.`, "ok");
      else { say(`Copy this link: <input type="text" readonly class="mono" value="${esc(url)}">`); msg.querySelector("input").select(); }
    } catch (e) { say(esc(e.message), "err"); }
    btn.disabled = false;
  });
  for (const [label, fn] of buttons) {
    const b = document.createElement("button");
    b.className = "btn"; b.type = "button"; b.textContent = label; b.addEventListener("click", fn);
    nb.appendChild(b);
  }

  const close = () => { note.hidden = true; };
  async function open(id) {
    note.hidden = false; nb.hidden = true; text.className = ""; text.textContent = "Opening the shared link…";
    let j;
    try { j = await readLink(id, tool); }
    catch (e) { text.className = "warn"; text.textContent = `Couldn't open the shared link: ${e.message}`; leaveLink(tool); return; }
    if (!j) { close(); return; }                  // another tool's link: that tool opens it
    await P.ready;                                // market names for the note
    const st = j.state || {};
    if (await apply(st) === false) { text.className = "warn"; text.textContent = "Couldn't open the shared link: this page can't read it."; leaveLink(tool); return; }
    const when = new Date(j.createdAt * 1000).toLocaleString([], { year: "numeric", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
    // A state without b (a tool that shows every basis, e.g. Appraisal) names only the market.
    const market = !st.m ? "" : !("b" in st) ? (st.m !== P.hub() ? ` The sender used ${esc(P.hubName(st.m))} prices; you see ${esc(P.hubName())}, set in Settings.` : "")
      : (st.m !== P.hub() || st.b !== P.basis()) && P.BASES[st.b]
      ? ` The sender used ${esc(P.hubName(st.m))} prices (${esc(P.BASES[st.b].toLowerCase())}); you see ${esc(P.hubName())} (${esc(P.basisName().toLowerCase())}), set in Settings.` : "";
    text.innerHTML = `<b>Opened from a shared link</b> (${esc(when)}): ${what}${market}`;
    nb.hidden = false;
  }
  return { open, close, shown: () => !note.hidden };
}
