// Combat log module: reads one EVE game log (Documents\EVE\logs\Gamelogs\*.txt) at a time in the browser and summarises it.
// The file is read with the File API only: nothing is uploaded and nothing is saved.
import { nf0, iskTip, esc } from "../shared.js";

/* ---------- parsing ----------
   A game log starts with a header ("Gamelog", "Listener: <character>", "Session Started: yyyy.mm.dd hh:mm:ss"),
   then one entry per line: "[ yyyy.mm.dd hh:mm:ss ] (category) text", times in EVE time (UTC). Combat text is
   marked up with <color>/<b>/<font> tags; the first colour tells the kind of line. A few entries (fleet invites)
   run over several lines: the extra lines have no timestamp and are skipped.
   Formats below were checked against English-client logs (2026-12); lines not recognised are counted, not guessed. */
const ENTRY = /^\[ (\d{4})\.(\d\d)\.(\d\d) (\d\d):(\d\d):(\d\d) \] \((\w+)\) ?(.*)$/;
const TAG = /<[^>]*>/g;
const FIGHT_GAP = 60;   // seconds without a combat line that end a fight (combat time = the fights' length)

const clean = s => s.replace(TAG, "").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();
const tsOf = m => Date.UTC(+m[1], m[2] - 1, +m[3], +m[4], +m[5], +m[6]) / 1000;

// Reads the log into events [{t, k, n, sub}] (k: dealt, taken, missOut, missIn, repIn, repOut, neutIn, scram, disrupt,
// jam, bounty, unknown) and system visits [{name, from, to}]; summarize() adds them up for the whole log or one system.
export function parseLog(text) {
  const lines = text.split(/\r\n|\r|\n/);
  const head = lines.slice(0, 8).join("\n");
  if (!/Gamelog/.test(head)) return null;
  const listener = (head.match(/Listener:\s*(.+)/) || [])[1]?.trim() || "";
  const started = head.match(/Session Started:\s*(\d{4})\.(\d\d)\.(\d\d) (\d\d):(\d\d):(\d\d)/);

  const r = { listener, start: started ? tsOf(started) : null, end: null, entries: 0, events: [], visits: [], unknownSamples: [] };
  const arrive = (name, at) => { if (r.visits.at(-1)?.name !== name) r.visits.push({ name, from: at }); };
  const ev = (t, k, n = 0, sub, who, w) => r.events.push({ t, k, n, sub, who, w });

  for (const line of lines) {
    const m = ENTRY.exec(line);
    if (!m) continue;
    const t = tsOf(m), cat = m[7], raw = m[8], txt = clean(raw);
    r.entries++; r.end = t;
    if (r.start == null) r.start = t;

    if (cat === "None") {
      let s = /^Jumping from (.+) to (.+)$/.exec(txt);
      if (s) { if (!r.visits.length) arrive(s[1], r.start); arrive(s[2], t); continue; }   // the first jump also names where the log began
      s = /^Undocking from .* to (.+) solar system\.$/.exec(txt);
      if (s) arrive(s[1], t);
      continue;
    }
    if (cat === "bounty") {
      const b = /^([\d\s.,]+) ISK added to next bounty payout/.exec(txt);
      if (b) ev(t, "bounty", +b[1].replace(/\D/g, ""));
      continue;
    }
    if (cat !== "combat") continue;

    // "<n> to <target> - <weapon> - <quality>" (you hit) / "<n> from <attacker> - [<weapon> - ]<quality>" (you were hit)
    let d = /^(\d+) (to|from) (.+) - (Wrecks|Smashes|Penetrates|Hits|Glances Off|Grazes)$/.exec(txt);
    if (d) {
      // outgoing always names the weapon ("<target> - <weapon>"); incoming only sometimes (missiles, players)
      const i = d[3].lastIndexOf(" - "), who = i < 0 ? d[3] : d[3].slice(0, i), w = i < 0 ? null : d[3].slice(i + 3);
      ev(t, d[2] === "to" ? "dealt" : "taken", +d[1], d[4], who, w); continue;
    }
    if ((d = /^(.+?) misses you completely(?: - (.+))?$/.exec(txt))) { ev(t, "missIn", 0, null, d[1], d[2] || null); continue; }
    if ((d = /^Your (?:group of )?(.+?) misses (.+) completely(?: - (.+))?$/.exec(txt))) { ev(t, "missOut", 0, null, d[2], d[3] || d[1]); continue; }
    // "<n> remote armor repaired by <who> - <module>" (received) / "... to <who> ..." (given)
    d = /^(\d+) remote (armor|shield|hull|structure|capacitor) \w+ (by|to) /.exec(txt);
    if (d) { ev(t, d[3] === "by" ? "repIn" : "repOut", +d[1], d[2] === "structure" ? "hull" : d[2]); continue; }
    d = /^(\d+) GJ energy neutralized /.exec(txt);
    if (d && /^<color=0xffe57f7f>/i.test(raw)) { ev(t, "neutIn", +d[1]); continue; }
    if (/^Warp scramble attempt from .+ to you!$/.test(txt)) { ev(t, "scram"); continue; }
    if (/^Warp disruption attempt from .+ to you!$/.test(txt)) { ev(t, "disrupt"); continue; }
    if (/^You're jammed by /.test(txt)) { ev(t, "jam"); continue; }
    if (/^Warp (scramble|disruption) attempt from /.test(txt)) continue;   // aimed at someone else (fleet, drones)
    ev(t, "unknown");
    if (r.unknownSamples.length < 5) r.unknownSamples.push(txt);
  }
  if (r.end == null) r.end = r.start;
  r.visits.forEach((v, i) => v.to = r.visits[i + 1]?.from ?? r.end);   // a visit lasts until the next arrival or the log's end
  r.unknown = r.events.filter(e => e.k === "unknown").length;
  // Systems for the dropdown: each one once, in order of first arrival, with its visits' total time.
  const by = new Map();
  for (const v of r.visits) { const s = by.get(v.name) || { name: v.name, sec: 0, visits: 0 }; s.sec += v.to - v.from; s.visits++; by.set(v.name, s); }
  r.systems = [...by.values()];
  return r;
}

// Totals for the whole log (sys null) or for the time spent in one system (an event at the second of a jump
// belongs to the system arrived in).
export function summarize(L, sys) {
  const visits = sys ? L.visits.filter(v => v.name === sys) : null;
  const inSys = t => !visits || visits.some(v => t >= v.from && (t < v.to || (t === v.to && v.to === L.end)));
  const side = () => ({ total: 0, hits: 0, misses: 0, max: 0 });
  const s = { dealt: side(), taken: side(), repIn: {}, repOut: {}, neutIn: { total: 0, n: 0 },
              ewarIn: { scram: 0, disrupt: 0, jam: 0 }, bounty: { total: 0, n: 0 }, fights: 0, combatSec: 0,
              timeSec: visits ? visits.reduce((a, v) => a + v.to - v.from, 0) : L.end - L.start };
  const hit = (o, n) => { o.total += n; o.hits++; if (n > o.max) o.max = n; };
  // Damage tables: your weapons (dealt) and who shot you (taken), with the weapons they used when the log names them.
  s.byWeapon = new Map(); s.byAttacker = new Map();
  const row = (map, name) => { let x = map.get(name); if (!x) map.set(name, x = { name, ...side(), weapons: new Set() }); return x; };
  const rep = (o, kind, n) => { const k = o[kind] ||= { total: 0, n: 0 }; k.total += n; k.n++; };
  const combat = [];
  for (const e of L.events) {
    if (!inSys(e.t)) continue;
    if (e.k !== "bounty") combat.push(e.t);
    switch (e.k) {
      case "dealt": hit(s.dealt, e.n); hit(row(s.byWeapon, e.w || "Unknown"), e.n); break;
      case "taken": { hit(s.taken, e.n); const a = row(s.byAttacker, e.who); hit(a, e.n); if (e.w) a.weapons.add(e.w); break; }
      case "missOut": s.dealt.misses++; row(s.byWeapon, e.w || "Unknown").misses++; break;
      case "missIn": { s.taken.misses++; const a = row(s.byAttacker, e.who); a.misses++; if (e.w) a.weapons.add(e.w); break; }
      case "repIn": case "repOut": rep(s[e.k], e.sub, e.n); break;
      case "neutIn": s.neutIn.total += e.n; s.neutIn.n++; break;
      case "scram": case "disrupt": case "jam": s.ewarIn[e.k]++; break;
      case "bounty": s.bounty.total += e.n; s.bounty.n++; break;
    }
  }
  // Fights: combat lines closer than FIGHT_GAP apart; combat time = their summed length (at least 1 s each).
  for (let i = 0, a = null, prev = null; i <= combat.length; i++) {
    const t = combat[i];
    if (t == null || (prev != null && t - prev > FIGHT_GAP)) { if (a != null) { s.fights++; s.combatSec += Math.max(1, prev - a); } a = t; }
    else if (a == null) a = t;
    prev = t;
  }
  return s;
}

/* ---------- formatting ---------- */
const two = n => String(n).padStart(2, "0");
function fmtTime(sec) {
  const d = new Date(sec * 1000);
  return `${d.getUTCFullYear()}-${two(d.getUTCMonth() + 1)}-${two(d.getUTCDate())} ${two(d.getUTCHours())}:${two(d.getUTCMinutes())}`;
}
function fmtDur(sec) {
  if (!(sec > 0)) return "0s";
  const h = Math.floor(sec / 3600), m = Math.floor(sec % 3600 / 60), s = Math.round(sec % 60);
  return h ? `${h}h ${m}min` : m ? `${m}min ${s}s` : `${s}s`;
}
const fmtSize = b => b < 1024 * 1024 ? `${nf0.format(b / 1024)} KB` : `${(b / 1048576).toFixed(1)} MB`;
const plural = (n, w) => `${nf0.format(n)} ${w}${n === 1 ? "" : "s"}`;
const sum = o => Object.values(o).reduce((a, k) => a + k.total, 0);
const REP_ORDER = ["shield", "armor", "hull", "capacitor"];
const repSplit = o => REP_ORDER.filter(k => o[k]).map(k => `${k} ${nf0.format(o[k].total)}`).join(" · ");

/* ---------- page ---------- */
const TEMPLATE = `
  <div class="head">
    <div class="title-row"><h1>Combat log</h1><span class="tag">WIP</span></div>
    <span class="sub">Damage, repairs and more from your EVE game logs.</span>
  </div>
  <div class="layout">
    <aside class="side">
      <section class="panel" aria-labelledby="h-cl-files">
        <h2 id="h-cl-files">Log file</h2>
        <label class="dropzone" id="clDrop">
          <input type="file" id="clFile" accept=".txt,text/plain">
          <b>Choose a log file</b>
          <span class="sub">or drop it here</span>
        </label>
        <span class="sub">Game logs are in <b>Documents\\EVE\\logs\\Gamelogs</b>, one file per character per session (name = start time in EVE time).
          The file is read in your browser: nothing is uploaded or saved. English client.</span>
        <span class="msg" id="clStatus" role="status"></span>
      </section>
      <section class="panel" id="clInfo" aria-labelledby="h-cl-info" hidden>
        <div class="title-row"><h2 id="h-cl-info">File</h2><button type="button" class="btn-link" id="clClose">Close</button></div>
        <dl class="kv one" id="clInfoKv"></dl>
      </section>
    </aside>
    <div class="mainc">
      <section class="panel" id="clHead" aria-live="polite"></section>
      <section class="panel" id="clSumPanel" aria-labelledby="h-cl-sum" hidden>
        <details class="fold" open>
          <summary><h3 id="h-cl-sum">Summary</h3><span class="sum" id="clSumSum"></span></summary>
          <div class="fold-body" id="clSummary"></div>
        </details>
      </section>
      <section class="panel" id="clDmgPanel" aria-labelledby="h-cl-dmg" hidden>
        <details class="fold" open>
          <summary><h3 id="h-cl-dmg">Damage</h3><span class="sum" id="clDmgSum"></span></summary>
          <div class="fold-body" id="clDamage"></div>
        </details>
      </section>
    </div>
  </div>`;

let $, cur = null;   // the open log: {name, size, log}, or null

function renderInfo() {
  const f = cur;
  $("clInfo").hidden = !f;
  if (!f) return;
  const L = f.log;
  $("clInfoKv").innerHTML = `
    <div><dt>File</dt><dd class="cl-wrap">${esc(f.name)}</dd></div>
    <div><dt>Character</dt><dd>${esc(L.listener || "Unknown")}</dd></div>
    <div><dt>Size</dt><dd>${fmtSize(f.size)}</dd></div>
    <div><dt>Log lines</dt><dd>${nf0.format(L.entries)}</dd></div>
    <div><dt>Combat lines not recognised</dt><dd>${nf0.format(L.unknown)}</dd></div>
    ${L.unknownSamples.length ? `<div><dt>Examples</dt><dd class="cl-wrap cl-samples">${L.unknownSamples.map(esc).join("<br>")}</dd></div>` : ""}`;
}

function tile(label, value, small, lead) {
  return `<div class="tile${lead ? " lead" : ""}"><span>${label}</span><b>${value}</b>${small ? `<small>${small}</small>` : ""}</div>`;
}

let sysSel = "";   // the system picked in the dropdown ("" = all)
const sorts = { weapon: ["total", true], attacker: ["total", true] };   // per table: [column, descending]

// "Name[TICKER](Ship)" (players) -> name with the ticker and ship in small text; NPC names as they are.
function whoCell(name, extra) {
  const m = /^(.+?)\[([^\]]*)\]\((.+)\)$/.exec(name);
  const sub = [m ? `[${m[2]}] ${m[3]}` : "", extra].filter(Boolean).map(esc).join(" · ");
  return `${esc(m ? m[1] : name)}${sub ? `<small>${sub}</small>` : ""}`;
}

function dmgTable(id, title, label, map, total, extraOf) {
  const [k, desc] = sorts[id];
  const rows = [...map.values()].map(x => ({ ...x, avg: x.hits ? x.total / x.hits : 0, share: total ? x.total / total : 0 }));
  rows.sort((a, b) => k === "name" ? (desc ? b.name.localeCompare(a.name) : a.name.localeCompare(b.name)) : (desc ? b[k] - a[k] : a[k] - b[k]) || a.name.localeCompare(b.name));
  const cols = [["name", label], ["hits", "Hits"], ["misses", "Misses"], ["total", "Damage"], ["avg", "Average"], ["max", "Max"], ["share", "Share"]];
  const head = cols.map(([c, t]) => `<th data-sort="${c}" aria-sort="${c === k ? (desc ? "descending" : "ascending") : "none"}">${t}${c === k ? (desc ? " ▾" : " ▴") : ""}</th>`).join("");
  const body = rows.length ? rows.map(x => `<tr><td class="cl-who">${whoCell(x.name, extraOf?.(x))}</td><td>${nf0.format(x.hits)}</td><td>${nf0.format(x.misses)}</td>
      <td>${nf0.format(x.total)}</td><td>${nf0.format(x.avg)}</td><td>${nf0.format(x.max)}</td>
      <td><span class="share">${(x.share * 100).toFixed(1)}%<span class="bar"><i style="width:${(x.share * 100).toFixed(1)}%"></i></span></span></td></tr>`).join("")
    : `<tr><td colspan="7">None in this log${sysSel ? " in this system" : ""}.</td></tr>`;
  return `<h3 class="tbl-title">${title}</h3>
    <div class="tablewrap"><table class="data sortable cl-dmg" data-table="${id}"><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table></div>`;
}

function renderMain() {
  const f = cur;
  $("clSumPanel").hidden = $("clDmgPanel").hidden = !f;
  if (!f) { $("clHead").innerHTML = `<h2>Combat log</h2><p class="sub" style="margin:0">Choose a game log to see what's in it.</p>`; return; }
  const L = f.log;
  if (sysSel && !L.systems.some(x => x.name === sysSel)) sysSel = "";
  const S = summarize(L, sysSel || null), cs = S.combatSec;
  const opts = L.systems.map(x => `<option value="${esc(x.name)}"${x.name === sysSel ? " selected" : ""}>${esc(x.name)} (${fmtDur(x.sec)}${x.visits > 1 ? `, ${x.visits} visits` : ""})</option>`).join("");
  $("clHead").innerHTML = `
    <div class="cl-sumhead">
      <div><h2>${esc(L.listener || "Unknown character")}</h2><span class="sub">${fmtTime(L.start)} – ${fmtTime(L.end).slice(11)} ET</span></div>
      <label class="fld cl-sys">System
        <select id="clSys"${L.systems.length ? "" : " disabled"}>
          <option value="">${L.systems.length ? `All systems (${L.systems.length})` : "Not known (no jumps or undocks in this log)"}</option>${opts}
        </select></label>
    </div>`;
  $("clSys").addEventListener("change", e => { sysSel = e.target.value; renderMain(); });

  // Summary
  const perSec = v => cs ? `${nf0.format(v / cs)}/s in combat` : "";
  const sideSmall = (s, extra) => [plural(s.hits, "hit"), `${nf0.format(s.misses)} miss${s.misses === 1 ? "" : "es"}`, s.hits ? `max ${nf0.format(s.max)}` : "", extra].filter(Boolean).join(" · ");
  const repIn = sum(S.repIn), repOut = sum(S.repOut);
  const ew = [S.ewarIn.scram && plural(S.ewarIn.scram, "scram"), S.ewarIn.disrupt && plural(S.ewarIn.disrupt, "disruption"), S.ewarIn.jam && plural(S.ewarIn.jam, "jam")].filter(Boolean);
  $("clSumSum").innerHTML = `dealt <b>${nf0.format(S.dealt.total)}</b> · taken <b>${nf0.format(S.taken.total)}</b>`;
  $("clSummary").innerHTML = `
    <dl class="kv">
      <div><dt>${sysSel ? "Time in system" : "Duration"}</dt><dd>${fmtDur(S.timeSec)}</dd></div>
      <div><dt>Combat time</dt><dd>${fmtDur(cs)}</dd></div>
      <div><dt>Fights</dt><dd>${nf0.format(S.fights)}</dd></div>
    </dl>
    <div class="tiles">
      ${tile("Damage dealt", nf0.format(S.dealt.total), sideSmall(S.dealt, perSec(S.dealt.total)), true)}
      ${tile("Damage taken", nf0.format(S.taken.total), sideSmall(S.taken, perSec(S.taken.total)), true)}
      ${tile("Repairs received", nf0.format(repIn), repIn ? repSplit(S.repIn) : "none")}
      ${tile("Repairs given", nf0.format(repOut), repOut ? repSplit(S.repOut) : "none")}
      ${tile("Neutralized on you", `${nf0.format(S.neutIn.total)} GJ`, S.neutIn.n ? plural(S.neutIn.n, "cycle") : "none")}
      ${tile("E-war on you", nf0.format(S.ewarIn.scram + S.ewarIn.disrupt + S.ewarIn.jam), ew.join(" · ") || "none")}
      ${tile("Bounties", S.bounty.total ? iskTip(S.bounty.total) : "0", S.bounty.n ? plural(S.bounty.n, "payout") : "none")}
    </div>`;

  // Damage
  $("clDmgSum").innerHTML = `<b>${nf0.format(S.byWeapon.size)}</b> weapon${S.byWeapon.size === 1 ? "" : "s"} · <b>${nf0.format(S.byAttacker.size)}</b> attacker${S.byAttacker.size === 1 ? "" : "s"}`;
  $("clDamage").innerHTML =
    dmgTable("weapon", "By weapon (damage dealt)", "Weapon", S.byWeapon, S.dealt.total) +
    dmgTable("attacker", "By attacker (damage taken)", "Attacker", S.byAttacker, S.taken.total, x => [...x.weapons].join(", "));
}

const render = () => { renderInfo(); renderMain(); };

// Opens one file, replacing the one shown; a file that isn't a game log leaves the current one open.
async function openFile(list) {
  const st = $("clStatus"), file = list[0];
  if (!file) return;
  st.className = "msg"; st.textContent = "Reading…";
  let log = null;
  try { log = parseLog(await file.text()); } catch (e) { console.error(e); }
  if (!log) { st.className = "msg err"; st.textContent = `Not a game log: ${file.name}`; return; }
  cur = { name: file.name, size: file.size, log }; sysSel = "";
  st.textContent = list.length > 1 ? `One file at a time: opened ${file.name}` : "";
  render();
}

export function mount(el) {
  el.innerHTML = TEMPLATE;
  $ = id => el.querySelector("#" + id);
  const input = $("clFile"), drop = $("clDrop");
  input.addEventListener("change", () => { openFile([...input.files]); input.value = ""; });
  drop.addEventListener("dragover", e => { e.preventDefault(); drop.classList.add("over"); });
  drop.addEventListener("dragleave", () => drop.classList.remove("over"));
  drop.addEventListener("drop", e => { e.preventDefault(); drop.classList.remove("over"); openFile([...e.dataTransfer.files]); });
  $("clDamage").addEventListener("click", e => {
    const th = e.target.closest("th[data-sort]"); if (!th) return;
    const id = th.closest("table").dataset.table, c = th.dataset.sort, st = sorts[id];
    if (st[0] === c) st[1] = !st[1]; else { st[0] = c; st[1] = c !== "name"; }
    renderMain();
  });
  $("clClose").addEventListener("click", () => { cur = null; $("clStatus").textContent = ""; render(); });
  render();
}

/** For the update bar: what would be lost by reloading the page now. */
export function unsavedNote() {
  return cur ? "opened log file" : null;
}
