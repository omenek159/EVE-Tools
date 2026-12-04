// Shared links: a tool's inputs and settings saved on the server (link.php, MySQL) under a short code.
// A link is <page>#<tool>/<id>; app.js opens the tool and calls its openLink(id).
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

/** Copy to the clipboard; false when the browser doesn't allow it. */
export async function copyText(text) {
  try { await navigator.clipboard.writeText(text); return true; } catch (_) { return false; }
}
