// Combat log module: reads one EVE game log (Documents\EVE\logs\Gamelogs\*.txt) at a time in the browser and summarises it.
// The file is read with the File API only: nothing is uploaded and nothing is saved.
import { nf0, iskTip, esc, showTip, hideTip, fightGap } from "../shared.js";

/* ---------- parsing ----------
   A game log starts with a header ("Gamelog", "Listener: <character>", "Session Started: yyyy.mm.dd hh:mm:ss"),
   then one entry per line: "[ yyyy.mm.dd hh:mm:ss ] (category) text", times in EVE time (UTC). Combat text is
   marked up with <color>/<b>/<font> tags; the first colour tells the kind of line. A few entries (fleet invites)
   run over several lines: the extra lines have no timestamp and are skipped.
   Formats below were checked against English-client logs (2026-12); lines not recognised are counted, not guessed. */
const ENTRY = /^\[ (\d{4})\.(\d\d)\.(\d\d) (\d\d):(\d\d):(\d\d) \] \((\w+)\) ?(.*)$/;
const TAG = /<[^>]*>/g;

const clean = s => s.replace(TAG, "").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();
const tsOf = m => Date.UTC(+m[1], m[2] - 1, +m[3], +m[4], +m[5], +m[6]) / 1000;

// Reads the log into events [{t, k, n, sub}] (k: dealt, taken, missOut, missIn, repIn, repOut, neutIn, scram, disrupt,
// jam, bounty, unknown) and system visits [{name, from, to}]; summarize() adds them up for the whole log or one system.
// The other side of a remote repair. A player is written "<b>Pilot</b> <b>Ship type</b> [CORP][ALLIANCE] - Ship name"
// (each part in its own <font>/<color>), then " - <module>"; returned as "Pilot[CORP][ALLIANCE](Ship type)" like the
// damage lines' players, with the module. Anything else (NPCs): "<who> - <module>" as written.
function repWho(raw, rest) {
  const i = rest.lastIndexOf(" - "), mod = i < 0 ? null : rest.slice(i + 3), whoTxt = i < 0 ? rest : rest.slice(0, i);
  const b = [...raw.matchAll(/<b>([^<>]+)<\/b>/g)].map(m => m[1].trim());   // [amount, pilot, ship type] for a player
  if (b.length >= 3 && whoTxt.startsWith(b[1] + " " + b[2])) {
    const tickers = (whoTxt.slice(b[1].length + b[2].length + 1).match(/\[[^\]]*\]/g) || []).join("");
    return [`${b[1]}${tickers || "[]"}(${b[2]})`, mod];
  }
  return [whoTxt, mod];
}

export function parseLog(text) {
  const lines = text.split(/\r\n|\r|\n/);
  const head = lines.slice(0, 8).join("\n");
  if (!/Gamelog/.test(head)) return null;
  const listener = (head.match(/Listener:\s*(.+)/) || [])[1]?.trim() || "";
  const started = head.match(/Session Started:\s*(\d{4})\.(\d\d)\.(\d\d) (\d\d):(\d\d):(\d\d)/);

  const r = { listener, start: started ? tsOf(started) : null, end: null, entries: 0, events: [], visits: [], unknownSamples: [] };
  const arrive = (name, at) => { if (r.visits.at(-1)?.name !== name) r.visits.push({ name, from: at }); };
  const ev = (t, k, n = 0, sub, who, w) => r.events.push({ t, k, n, sub, who, w });
  let wormholes = 0;

  for (const line of lines) {
    const m = ENTRY.exec(line);
    if (!m) continue;
    const t = tsOf(m), cat = m[7], raw = m[8], txt = clean(raw);
    r.entries++; r.end = t;
    if (r.start == null) r.start = t;

    // A wormhole jump writes no "Jumping from" line, and the log never names a wormhole system. The one trace is this
    // notice on arriving in a wormhole system with an effect (Pulsar, Wolf-Rayet, ...): each one starts an unnamed
    // "Wormhole n" visit. A wormhole without an effect leaves nothing, so its time stays with the system before it.
    if (cat === "notify" && /^Local spatial phenomena may cause strange effects on your ship systems/.test(txt)) {
      if (!r.visits.length) r.visits.push({ name: "Unknown system", from: r.start });   // where the log began isn't known
      r.visits.push({ name: `Wormhole ${++wormholes}`, from: t });
      continue;
    }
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
    d = /^(\d+) remote (armor|shield|hull|structure|capacitor) \w+ (by|to) (.+)$/.exec(txt);
    if (d) { const [who, mod] = repWho(raw, d[4]); ev(t, d[3] === "by" ? "repIn" : "repOut", +d[1], d[2] === "structure" ? "hull" : d[2], who, mod); continue; }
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
  for (const v of r.visits) { const s = by.get(v.name) || { name: v.name, sec: 0, visits: 0, events: 0 }; s.sec += v.to - v.from; s.visits++; by.set(v.name, s); }
  // events per system (same rule as summarize(): a line at the second of a jump counts for the system arrived in),
  // so the dropdown lists only systems with something to show
  for (let i = 0, j = 0; i < r.events.length; i++) {
    const e = r.events[i];
    if (e.k === "unknown") continue;
    while (j < r.visits.length && e.t >= r.visits[j].to && !(e.t === r.visits[j].to && j === r.visits.length - 1)) j++;
    const v = r.visits[j];
    if (v && e.t >= v.from) by.get(v.name).events++;
  }
  r.systems = [...by.values()];
  return r;
}

// Totals for the whole log (sys null) or for the time spent in one system, optionally only within range {from, to}
// (unix seconds, both included) (an event at the second of a jump
// belongs to the system arrived in).
export function summarize(L, sys, range) {
  const visits = sys ? L.visits.filter(v => v.name === sys) : null;
  const inSys = t => (!range || (t >= range.from && t <= range.to)) &&
    (!visits || visits.some(v => t >= v.from && (t < v.to || (t === v.to && v.to === L.end))));
  // time covered: the system's visits (or the whole log), cut to the range
  const spans = visits || [{ from: L.start, to: L.end }];
  const side = () => ({ total: 0, hits: 0, misses: 0, max: 0 });
  const s = { dealt: side(), taken: side(), repIn: {}, repOut: {}, neutIn: { total: 0, n: 0 },
              ewarIn: { scram: 0, disrupt: 0, jam: 0 }, bounty: { total: 0, n: 0 }, fights: 0, combatSec: 0,
              timeSec: spans.reduce((a, v) => a + Math.max(0, Math.min(v.to, range ? range.to : v.to) - Math.max(v.from, range ? range.from : v.from)), 0) };
  const hit = (o, n) => { o.total += n; o.hits++; if (n > o.max) o.max = n; };
  // Damage tables: your weapons and what you shot (dealt, with the weapons you used on each), and who shot you (taken,
  // with the weapons they used when the log names them).
  s.byWeapon = new Map(); s.byTarget = new Map(); s.byAttacker = new Map();
  // Remote repairs per ship: received (bySource) and given (byRecipient): {name, cycles, hpCycles, shield, armor, hull, capacitor, hp, max, modules}
  s.bySource = new Map(); s.byRecipient = new Map();
  const repRow = (map, e) => {
    let x = map.get(e.who);
    if (!x) map.set(e.who, x = { name: e.who, cycles: 0, hpCycles: 0, shield: 0, armor: 0, hull: 0, capacitor: 0, hp: 0, max: 0, modules: new Set() });
    x.cycles++; x[e.sub] += e.n; if (e.w) x.modules.add(e.w);
    if (e.sub !== "capacitor") { x.hp += e.n; x.hpCycles++; if (e.n > x.max) x.max = e.n; }   // capacitor is GJ, not HP
  };
  const row = (map, name) => { let x = map.get(name); if (!x) map.set(name, x = { name, ...side(), weapons: new Set() }); return x; };
  const rep = (o, kind, n) => { const k = o[kind] ||= { total: 0, n: 0 }; k.total += n; k.n++; };
  const combat = [];
  s.timeline = [];   // [{t, k: "dealt"|"taken", n}] for the damage-over-time chart
  for (const e of L.events) {
    if (!inSys(e.t)) continue;
    if (e.k !== "bounty") combat.push(e.t);
    switch (e.k) {
      case "dealt": { s.timeline.push(e); hit(s.dealt, e.n); hit(row(s.byWeapon, e.w || "Unknown"), e.n);
        const tg = row(s.byTarget, e.who); hit(tg, e.n); if (e.w) tg.weapons.add(e.w); break; }
      case "taken": { s.timeline.push(e); hit(s.taken, e.n); const a = row(s.byAttacker, e.who); hit(a, e.n); if (e.w) a.weapons.add(e.w); break; }
      case "missOut": { s.dealt.misses++; row(s.byWeapon, e.w || "Unknown").misses++;
        const tg = row(s.byTarget, e.who); tg.misses++; if (e.w) tg.weapons.add(e.w); break; }
      case "missIn": { s.taken.misses++; const a = row(s.byAttacker, e.who); a.misses++; if (e.w) a.weapons.add(e.w); break; }
      case "repIn": rep(s.repIn, e.sub, e.n); repRow(s.bySource, e); break;
      case "repOut": rep(s.repOut, e.sub, e.n); repRow(s.byRecipient, e); break;
      case "neutIn": s.neutIn.total += e.n; s.neutIn.n++; break;
      case "scram": case "disrupt": case "jam": s.ewarIn[e.k]++; break;
      case "bounty": s.bounty.total += e.n; s.bounty.n++; break;
    }
  }
  // Fights: combat lines closer than the fight gap apart (Settings, default 60 s); combat time = their summed length (at least 1 s each).
  s.fightList = [];   // [{from, to}]: first and last combat line of each fight
  const gap = fightGap();
  for (let i = 0, a = null, prev = null; i <= combat.length; i++) {
    const t = combat[i];
    if (t == null || (prev != null && t - prev > gap)) { if (a != null) { s.fights++; s.combatSec += Math.max(1, prev - a); s.fightList.push({ from: a, to: prev }); } a = t; }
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
const sum = o => Object.entries(o).reduce((a, [k, v]) => k === "capacitor" ? a : a + v.total, 0);   // HP only: capacitor is GJ
const REP_ORDER = ["shield", "armor", "hull", "capacitor"];
const repSplit = o => REP_ORDER.filter(k => o[k]).map(k => `${k} ${nf0.format(o[k].total)}${k === "capacitor" ? " GJ" : ""}`).join(" · ");

/* ---------- page ---------- */
const TEMPLATE = `
  <div class="head">
    <div class="title-row"><h1>Combat log</h1></div>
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
      <section class="panel" id="clChartPanel" aria-labelledby="h-cl-chart" hidden>
        <details class="fold" open>
          <summary><h3 id="h-cl-chart">Damage over time</h3><span class="sum" id="clChartSum"></span></summary>
          <div class="fold-body" id="clChart"></div>
        </details>
      </section>
      <section class="panel" id="clDmgPanel" aria-labelledby="h-cl-dmg" hidden>
        <details class="fold">
          <summary><h3 id="h-cl-dmg">Damage</h3><span class="sum" id="clDmgSum"></span></summary>
          <div class="fold-body" id="clDamage"></div>
        </details>
      </section>
      <section class="panel" id="clRepPanel" aria-labelledby="h-cl-rep" hidden>
        <details class="fold">
          <summary><h3 id="h-cl-rep">Repairs</h3><span class="sum" id="clRepSum"></span></summary>
          <div class="fold-body" id="clRepairs"></div>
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
let range = null;  // the time range picked on the chart or in From/To ({from, to}, unix seconds, both included; null = all)
let focus = null;  // an enemy picked in the target or attacker table: the chart shows only hits to and from it (not saved)
const scope = () => range ? " in this time range" : sysSel ? " in this system" : " in this log";
const sorts = { weapon: ["total", true], target: ["total", true], attacker: ["total", true], source: ["hp", true], recipient: ["hp", true] };   // per table: [column, descending]

// "Name[TICKER][ALLIANCE](Ship)" (players) -> name with the ticker and ship in small text; NPC names as they are.
function whoCell(name, extra, icon = true) {   // icon: a bracket icon (ships, NPCs), not for weapons
  const m = /^(.+?)((?:\[[^\]]*\])+)\((.+)\)$/.exec(name);
  const sub = [m ? `${m[2] === "[]" ? "" : m[2] + " "}${m[3]}` : "", extra].filter(Boolean).map(esc).join(" · ");
  // an empty slot keeps names lined up when a name has no icon (once the bracket list is loaded)
  const br = !icon ? "" : bracket(name) || (brackets ? `<i class="cl-br none"></i>` : "");
  return `${br}${esc(m ? m[1] : name)}${sub ? `<small>${sub}</small>` : ""}`;
}

/* ---------- overview bracket icons ----------
   Ship, NPC and drone names -> overview bracket class, from sde.php?set=ships (extracted by cron/sde.php); the icons
   are CCP's bracket icons (img/brackets/<class>.png, white glyphs used as a CSS mask, in the text colour). Loaded in the background when the tool opens; without it (not extracted yet) there are no icons. */
let brackets = null;   // Map: name -> class
async function loadBrackets() {
  try {
    const r = await fetch("sde.php?set=ships", { headers: { Accept: "application/json" } });
    const j = r.ok ? await r.json() : null;
    if (!j?.classes) return;
    brackets = new Map();
    for (const [c, names] of Object.entries(j.classes)) if (/^[a-z_]+$/.test(c)) for (const n of names) brackets.set(n, c);
    if (cur) renderMain();
  } catch (_) { /* no icons */ }
}
// players "Name[TICKERS](Ship type)": by ship type; anything else is an NPC (or drone) name
function bracket(name) {
  if (!brackets || !name) return "";
  const m = /^(.+?)((?:\[[^\]]*\])+)\((.+)\)$/.exec(name);
  const c = brackets.get(m ? m[3] : name);
  return c ? `<i class="cl-br" style="-webkit-mask-image:url(img/brackets/${c}.png);mask-image:url(img/brackets/${c}.png)" title="${c.replace(/_/g, " ")}"></i>` : "";
}

// Sorts rows by the table's column (names A–Z / Z–A, numbers) and builds its clickable header.
function sortRows(id, rows, cols) {
  const [k, desc] = sorts[id];
  rows.sort((a, b) => k === "name" ? (desc ? b.name.localeCompare(a.name) : a.name.localeCompare(b.name)) : (desc ? b[k] - a[k] : a[k] - b[k]) || a.name.localeCompare(b.name));
  return cols.map(([c, t]) => `<th data-sort="${c}" aria-sort="${c === k ? (desc ? "descending" : "ascending") : "none"}">${t}${c === k ? (desc ? " ▾" : " ▴") : ""}</th>`).join("");
}
const shareCell = sh => `<td><span class="share">${(sh * 100).toFixed(1)}%<span class="bar"><i style="width:${(sh * 100).toFixed(1)}%"></i></span></span></td>`;

function dmgTable(id, title, label, map, total, extraOf) {
  const rows = [...map.values()].map(x => ({ ...x, avg: x.hits ? x.total / x.hits : 0, share: total ? x.total / total : 0 }));
  const head = sortRows(id, rows, [["name", label], ["hits", "Hits"], ["misses", "Misses"], ["total", "Damage"], ["avg", "Average"], ["max", "Max"], ["share", "Share"]]);
  // target and attacker rows can be picked: the chart then shows only that enemy, the other rows are dimmed
  const pick = id === "target" || id === "attacker";
  const tr = x => !pick ? "<tr>" : `<tr class="pick${focus ? (x.name === focus ? " sel" : " dim") : ""}" data-who="${esc(x.name)}" tabindex="0"
      title="${x.name === focus ? "Show every enemy on the chart" : "Show only this enemy on the chart"}">`;
  const body = rows.length ? rows.map(x => `${tr(x)}<td class="cl-who">${whoCell(x.name, extraOf?.(x), id !== "weapon")}</td><td>${nf0.format(x.hits)}</td><td>${nf0.format(x.misses)}</td>
      <td>${nf0.format(x.total)}</td><td>${nf0.format(x.avg)}</td><td>${nf0.format(x.max)}</td>
      ${shareCell(x.share)}</tr>`).join("")
    : `<tr><td colspan="7">None${scope()}.</td></tr>`;
  return `<h3 class="tbl-title">${title}</h3>
    <div class="tablewrap"><table class="data sortable cl-dmg" data-table="${id}"><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table></div>`;
}

// Remote repairs received, per source: HP by type (columns only for types that occur), cycles, average and largest
// HP cycle, share of the HP; capacitor (GJ) in its own column, outside the HP numbers.
function repTable(id, map) {
  const given = id === "recipient";
  const all = [...map.values()], totalHp = all.reduce((a, x) => a + x.hp, 0);
  const types = REP_ORDER.filter(k => all.some(x => x[k]));
  const hpTypes = types.filter(k => k !== "capacitor");
  const rows = all.map(x => ({ ...x, avg: x.hpCycles ? x.hp / x.hpCycles : 0, share: totalHp ? x.hp / totalHp : 0 }));
  const cap = k => k[0].toUpperCase() + k.slice(1);
  // one HP type: its column is the total (sorts as "hp"); several: one column each plus Total HP
  const cols = [["name", given ? "Recipient" : "Source"], ["cycles", "Cycles"], ...(hpTypes.length === 1 ? [["hp", cap(hpTypes[0])]] : [...hpTypes.map(k => [k, cap(k)]), ["hp", "Total HP"]]),
    ["avg", "Average"], ["max", "Max"], ["share", "Share"],
    ...(types.includes("capacitor") ? [["capacitor", "Capacitor GJ"]] : [])];
  const head = sortRows(id, rows, cols);
  const cell = (x, c) => c === "name" ? `<td class="cl-who">${whoCell(x.name, [...x.modules].filter(m => m !== x.name).join(", "))}</td>` : c === "share" ? shareCell(x.share) : `<td>${nf0.format(x[c])}</td>`;
  const body = rows.length ? rows.map(x => `<tr>${cols.map(([c]) => cell(x, c)).join("")}</tr>`).join("")
    : `<tr><td colspan="${cols.length}">No remote repairs ${given ? "given" : "received"}${scope()}.</td></tr>`;
  return `<h3 class="tbl-title">${given ? "By recipient (repairs given)" : "By source (repairs received)"}</h3>
    <div class="tablewrap"><table class="data sortable cl-dmg" data-table="${id}"><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table></div>`;
}

/* ---------- damage over time ----------
   Damage per second, dealt and taken, in time bins from the first to the last hit in the log (or in the picked
   system). The bin size is the smallest "round" one that keeps the chart under MAX_BINS bins, so a short fight shows
   short fights in 5 s steps and a long session in minutes. SVG drawn at the panel's width; redrawn when the panel resizes.
   Series colours (--cl-dealt / --cl-taken) checked with the dataviz palette validator for both themes. */
const BIN_SIZES = [5, 10, 15, 30, 60, 120, 300, 600, 900, 1800];   // 5 s at least: weapons cycle every few seconds, so 1 s steps are mostly spikes
const MAX_BINS = 240;
const SERIES = [["dealt", "Dealt"], ["taken", "Taken"]];
let chartData = null;   // the summary the chart shows (null = no file)

function niceMax(v) {
  if (!(v > 0)) return 10;
  const p = 10 ** Math.floor(Math.log10(v)), f = v / p;
  return [1, 1.2, 1.6, 2, 2.4, 3, 4, 5, 6, 8, 10].find(m => f <= m) * p;   // all divide by 4 for the grid lines
}
const hm = t => { const d = new Date(t * 1000); return `${two(d.getUTCHours())}:${two(d.getUTCMinutes())}`; };
const hms = t => `${hm(t)}:${two(new Date(t * 1000).getUTCSeconds())}`;
const fmtBin = b => b < 60 ? `${b} s` : `${b / 60} min`;

let fightList = [];        // the fights of the whole log or the picked system (not cut by the range), numbered from 1
let showFights = false;    // "Fight lines" checkbox: dashed lines at each fight's start and end (not saved)
let chartMode = "rate";   // "rate": damage per second in time steps; "hits": every hit as a dot (not saved)

function renderChart() {
  const box = $("clChart"), S = chartData;
  if (!S) return;
  const tl = focus ? S.timeline.filter(e => e.who === focus) : S.timeline;
  if (!tl.length) {
    $("clChartSum").textContent = "";
    box.innerHTML = `<p class="sub" style="margin:0">No damage dealt or taken${scope()}.${range ? ` <button type="button" class="btn-link" data-all>Show all</button>` : ""}</p>`;
    return;
  }
  const hits = chartMode === "hits";
  // x axis: the picked range, or the first to the last hit
  const t0 = range ? range.from : tl[0].t, t1 = range ? range.to : tl.at(-1).t;
  // "rate": bins of `bin` seconds; "hits": 1-second slots, one dot per hit
  const bin = hits ? 1 : BIN_SIZES.find(b => (t1 - t0 + 1) / b <= MAX_BINS) || 3600;
  const start = range ? t0 : Math.floor(t0 / bin) * bin, n = Math.floor((t1 - start) / bin) + 1;
  const val = { dealt: new Float64Array(hits ? 0 : n), taken: new Float64Array(hits ? 0 : n) };
  let peak, maxHit = { dealt: 0, taken: 0 };
  if (hits) { for (const e of tl) if (e.n > maxHit[e.k]) maxHit[e.k] = e.n; peak = Math.max(maxHit.dealt, maxHit.taken); }
  else {
    for (const e of tl) val[e.k][Math.floor((e.t - start) / bin)] += e.n;
    for (const k in val) for (let i = 0; i < n; i++) val[k][i] /= bin;   // per second
    peak = Math.max(...SERIES.map(([k]) => Math.max(...val[k])));
  }
  const ymax = niceMax(peak);

  const cs = getComputedStyle(box), W = Math.max(320, box.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight)), H = 260, ml = 52, mr = 12, mt = 10, mb = 26, pw = W - ml - mr, ph = H - mt - mb;
  const x = i => ml + (n === 1 ? pw / 2 : i / (n - 1) * pw), y = v => mt + ph - v / ymax * ph;
  const grid = [0, .25, .5, .75, 1].map(f => `<line x1="${ml}" x2="${W - mr}" y1="${y(f * ymax)}" y2="${y(f * ymax)}" class="g${f ? "" : " base"}"/>
      <text x="${ml - 8}" y="${y(f * ymax) + 4}" text-anchor="end">${nf0.format(f * ymax)}</text>`).join("");
  // Time labels: about one per 110 px, on whole multiples of a round step.
  const span = (n - 1) * bin || bin, step = [60, 120, 300, 600, 900, 1800, 3600, 7200].find(s => span / s <= pw / 110) || 14400;
  let ticks = "";
  if (span < 60) ticks = [0, n - 1].map(i => `<text x="${x(i)}" y="${H - 6}" text-anchor="middle">${hms(start + i * bin)}</text>`).join("");
  else for (let t = Math.ceil(start / step) * step; t <= start + span; t += step)
    ticks += `<text x="${x((t - start) / bin)}" y="${H - 6}" text-anchor="middle">${hm(t)}</text>`;

  // Fight lines: a dashed line at each fight's start and end inside the chart, numbered at the top where there's room.
  let fl = "";
  if (showFights) {
    const xt = t => x((t - start) / bin), last = start + span;
    let prevNum = -Infinity;
    fightList.forEach((f, i) => {
      if (f.to < start || f.from > last) return;
      const a = f.from >= start ? xt(f.from) : null, b = f.to <= last ? xt(f.to) : null;
      if (a != null) fl += `<line class="fight" x1="${a.toFixed(1)}" x2="${a.toFixed(1)}" y1="${mt}" y2="${mt + ph}"/>`;
      if (b != null && (a == null || b - a >= 2)) fl += `<line class="fight" x1="${b.toFixed(1)}" x2="${b.toFixed(1)}" y1="${mt}" y2="${mt + ph}"/>`;
      const lx = a ?? ml;
      if (lx - prevNum >= 22) { fl += `<text class="fightno" x="${(lx + 3).toFixed(1)}" y="${mt + 11}">${i + 1}</text>`; prevNum = lx; }
    });
    fl = `<g class="fights">${fl}</g>`;
  }
  const seg = `<div class="seg cl-mode" role="group" aria-label="Chart shows">${[["rate", "Per second"], ["hits", "Every hit"]]
    .map(([m, l]) => `<button type="button" data-mode="${m}" aria-pressed="${chartMode === m}">${l}</button>`).join("")}</div>`;
  let marks, hov, label, note;
  if (hits) {
    // every hit as a dot: one path per series of zero-length segments with round caps (cheap for thousands of hits);
    // taken drawn first so your own hits stay on top
    const pts = tl.map(e => ({ e, px: x(e.t - start), py: y(e.n) }));
    marks = ["taken", "dealt"].map(k => `<path class="dots cl-${k}" d="${pts.filter(p => p.e.k === k).map(p => `M${p.px.toFixed(1)},${p.py.toFixed(1)}h0`).join("")}"/>`).join("");
    hov = `<g class="hov" hidden><circle r="5"/></g>`;
    label = `Every hit over time: biggest hit dealt ${nf0.format(maxHit.dealt)}, taken ${nf0.format(maxHit.taken)}`;
    note = "Damage of each hit; EVE time; drag across the chart to pick a time range";
    $("clChartSum").innerHTML = `biggest hit <b>${nf0.format(peak)}</b> · ${plural(tl.length, "hit")}`;
    chartHover = (px, py) => {
      let best = null, bd = 14 * 14;   // nearest dot within 14 px
      for (const p of pts) { const d = (p.px - px) ** 2 + (p.py - py) ** 2; if (d < bd) { bd = d; best = p; } }
      return best;
    };
    chartPts = pts;
  } else {
    const line = k => [...val[k]].map((v, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${y(v).toFixed(1)}`).join("");
    marks = SERIES.map(([k]) => `<path d="${line(k)}" class="ln cl-${k}"/>`).join("");
    hov = `<g class="hov" hidden><line class="cross" y1="${mt}" y2="${mt + ph}"/>${SERIES.map(([k]) => `<circle r="4" class="cl-${k}"/>`).join("")}</g>`;
    label = `Damage per second over time: dealt peaks at ${nf0.format(Math.max(...val.dealt))}, taken at ${nf0.format(Math.max(...val.taken))}`;
    note = `Damage per second, averaged over ${fmtBin(bin)}; EVE time; drag across the chart to pick a time range`;
    $("clChartSum").innerHTML = `peak <b>${nf0.format(peak)}</b>/s · ${fmtBin(bin)} steps`;
  }

  box.innerHTML = `
    <div class="cl-charthead">${seg}
      <label class="check cl-fightchk"><input type="checkbox" id="clFightLines"${showFights ? " checked" : ""}> Fight lines</label>${focus ? `
      <span class="cl-rangenote">Only ${esc(focus)} <button type="button" class="btn-link" data-unfocus>Every enemy</button></span>` : ""}${range ? `
      <span class="cl-rangenote">Range ${hms(range.from)} – ${hms(range.to)} ET <button type="button" class="btn-link" data-all>Show all</button></span>` : ""}
      <div class="legend cl-legend">${SERIES.map(([k, l]) => `<span><i class="cl-key cl-${k}${hits ? " dot" : ""}"></i>${l}</span>`).join("")}<span>${note}</span></div></div>
    <svg class="cl-chart" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img" aria-label="${label}">
      <g class="ax">${grid}${ticks}</g>
      ${fl}
      ${marks}
      ${hov}
      <rect class="sel" y="${mt}" height="${ph}" width="0" hidden/>
      <rect class="hit" x="${ml}" y="${mt}" width="${pw}" height="${ph}"/>
    </svg>`;

  $("clFightLines").addEventListener("change", e => { showFights = e.target.checked; renderChart(); });
  const svg = box.querySelector("svg"), hv = svg.querySelector(".hov"), hit = svg.querySelector(".hit");
  const off = () => { hv.setAttribute("hidden", ""); hideTip(); };
  let show;
  if (hits) {
    const ring = hv.querySelector("circle");
    show = e => {
      const r = svg.getBoundingClientRect(), p = chartHover(e.clientX - r.left, e.clientY - r.top);
      if (!p) return off();
      const { e: h } = p, dealt = h.k === "dealt";
      hv.removeAttribute("hidden");
      ring.setAttribute("cx", p.px); ring.setAttribute("cy", p.py); ring.setAttribute("class", `cl-${h.k}`);
      // same side, same second: the other hits landed at the same moment
      const same = chartPts.filter(q => q.e.t === h.t && q.e.k === h.k);
      const secTotal = same.reduce((a, q) => a + q.e.n, 0);
      showTip(ring, `<h4>${hms(h.t)} ET</h4>
        <div class="grp cl-hit"><span><i class="cl-key cl-${h.k}"></i>${dealt ? "Dealt to" : "Taken from"}</span><span class="v t">${bracket(h.who)}${esc(h.who)}</span>
        ${h.w ? `<span>Weapon</span><span class="v t">${esc(h.w)}</span>` : ""}
        <span>Damage</span><span class="v">${nf0.format(h.n)}${h.sub ? ` · ${esc(h.sub)}` : ""}</span>
        <span>${dealt ? "Dealt" : "Taken"} this second</span><span class="v">${nf0.format(secTotal)}${same.length > 1 ? ` (${same.length} hits)` : ""}</span></div>`);
    };
  } else {
    const cross = hv.querySelector("line"), dots = hv.querySelectorAll("circle");
    show = e => {
      const r = svg.getBoundingClientRect(), px = e.clientX - r.left;
      const i = Math.max(0, Math.min(n - 1, n === 1 ? 0 : Math.round((px - ml) / pw * (n - 1))));
      hv.removeAttribute("hidden");   // SVG elements have no .hidden property
      cross.setAttribute("x1", x(i)); cross.setAttribute("x2", x(i));
      SERIES.forEach(([k], j) => { dots[j].setAttribute("cx", x(i)); dots[j].setAttribute("cy", y(val[k][i])); });
      const t = start + i * bin;
      showTip(cross, `<h4>${bin < 60 ? hms(t) : hm(t)}${bin > 1 ? ` – ${bin < 60 ? hms(t + bin) : hm(t + bin)}` : ""} ET</h4>
        <div class="grp">${SERIES.map(([k, l]) => `<span><i class="cl-key cl-${k}"></i>${l}</span><span class="v">${nf0.format(val[k][i])}/s</span>`).join("")}
        <span>Total in this step</span><span class="v">${SERIES.map(([k]) => nf0.format(val[k][i] * bin)).join(" / ")}</span></div>`);
    };
  }
  // Drag across the chart to pick a time range (a tap or a move under 5 px only shows the tooltip).
  const sel = svg.querySelector(".sel"), clampX = px => Math.max(ml, Math.min(ml + pw, px));
  const tAt = px => start + (n === 1 ? 0 : (clampX(px) - ml) / pw * (n - 1) * bin);
  let drag = null;   // {x0, moved}
  hit.addEventListener("pointerdown", e => {
    if (e.button) return;
    e.preventDefault();   // no text selection while dragging
    drag = { x0: e.clientX - svg.getBoundingClientRect().left, moved: false };
    hit.setPointerCapture(e.pointerId);
    show(e);
  });
  hit.addEventListener("pointermove", e => {
    if (!drag) return show(e);
    const px = e.clientX - svg.getBoundingClientRect().left;
    if (!drag.moved && Math.abs(px - drag.x0) < 5) return show(e);
    drag.moved = true; off();
    const a = clampX(Math.min(px, drag.x0)), b = clampX(Math.max(px, drag.x0));
    sel.removeAttribute("hidden"); sel.setAttribute("x", a); sel.setAttribute("width", b - a);
  });
  const end = e => {
    if (!drag) return;
    const d = drag; drag = null;
    if (!d.moved || e.type === "pointercancel") { sel.setAttribute("hidden", ""); return; }
    const px = e.clientX - svg.getBoundingClientRect().left;
    let from = Math.floor(tAt(Math.min(px, d.x0))), to = Math.ceil(tAt(Math.max(px, d.x0)));
    if (!hits && clampX(Math.max(px, d.x0)) >= ml + pw) to = start + n * bin - 1;   // up to the end of the last step
    setRange(from, Math.max(from + 1, to));
  };
  hit.addEventListener("pointerup", end);
  hit.addEventListener("pointercancel", end);
  hit.addEventListener("pointerleave", () => { if (!drag) off(); });
}
let chartHover = null, chartPts = [];

// A time of day typed in From/To ("hh:mm" or "hh:mm:ss", EVE time) as unix seconds: on the first day at or after
// `after` where it falls inside the log, else the nearest; null when empty.
function todAt(v, after) {
  const m = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(v || "");
  if (!m || !cur) return null;
  const L = cur.log, sod = +m[1] * 3600 + +m[2] * 60 + +(m[3] || 0), day0 = Math.floor(L.start / 86400) * 86400;
  let best = null;
  for (let t = day0 + sod; t <= L.end + 86400; t += 86400) {
    if (t >= after && t <= L.end) return t;
    if (best == null || Math.abs(t - after) < Math.abs(best - after)) best = t;
  }
  return Math.max(L.start, Math.min(L.end, best));
}
function setRange(from, to) {
  const L = cur.log;
  if (from > to) [from, to] = [to, from];
  from = Math.max(L.start, from); to = Math.min(L.end, to);
  range = from === L.start && to === L.end ? null : { from, to };
  renderMain();
}

function renderMain() {
  const f = cur;
  $("clSumPanel").hidden = $("clChartPanel").hidden = $("clDmgPanel").hidden = $("clRepPanel").hidden = !f;
  chartData = null;
  if (!f) { $("clHead").innerHTML = `<h2>Combat log</h2><p class="sub" style="margin:0">Choose a game log to see what's in it.</p>`; return; }
  const L = f.log;
  if (sysSel && !L.systems.some(x => x.name === sysSel)) sysSel = "";
  const S = summarize(L, sysSel || null, range), cs = S.combatSec;
  if (focus && !S.byTarget.has(focus) && !S.byAttacker.has(focus)) focus = null;   // not in this system or range
  fightList = range ? summarize(L, sysSel || null, null).fightList : S.fightList;
  const fightAt = range ? fightList.findIndex(x => x.from === range.from && range.to === Math.max(x.from + 1, x.to)) : -1;
  const fopts = fightList.map((x, i) => `<option value="${i}"${i === fightAt ? " selected" : ""}>${i + 1}. ${hms(x.from)} – ${hms(x.to)} (${fmtDur(Math.max(1, x.to - x.from))})</option>`).join("");
  const shown = L.systems.filter(x => x.events);   // systems with nothing to show (travel) are left out
  const opts = shown.map(x => `<option value="${esc(x.name)}"${x.name === sysSel ? " selected" : ""}>${esc(x.name)} (${fmtDur(x.sec)}${x.visits > 1 ? `, ${x.visits} visits` : ""})</option>`).join("");
  $("clHead").innerHTML = `
    <div class="cl-sumhead">
      <div><h2>${esc(L.listener || "Unknown character")}</h2><span class="sub">${fmtTime(L.start)} – ${fmtTime(L.end).slice(11)} ET</span></div>
      <label class="fld cl-sys">System
        <select id="clSys"${shown.length ? "" : " disabled"}>
          <option value="">${!L.systems.length ? "Not known (no jumps or undocks in this log)" : !shown.length ? `No activity in any of ${plural(L.systems.length, "system")}`
            : `All systems (${nf0.format(shown.length)} of ${nf0.format(L.systems.length)} with activity)`}</option>${opts}
        </select></label>
      <label class="fld cl-sys">Fight
        <select id="clFight"${fightList.length ? "" : " disabled"}>
          <option value="">${!fightList.length ? `No fights${sysSel ? " in this system" : " in this log"}` : range && fightAt < 0 ? "Time range picked" : `All fights (${fightList.length})`}</option>${fopts}
        </select></label>
      <div class="cl-range">
        <label class="fld">From (ET)<input type="time" step="1" id="clFrom" value="${range ? hms(range.from) : ""}"></label>
        <label class="fld">To (ET)<input type="time" step="1" id="clTo" value="${range ? hms(range.to) : ""}"></label>
        <button type="button" class="btn-link" id="clRangeAll"${range ? "" : " hidden"}>Whole ${sysSel ? "system" : "log"}</button>
      </div>
    </div>`;
  $("clSys").addEventListener("change", e => { sysSel = e.target.value; range = null; renderMain(); });
  $("clFight").addEventListener("change", e => {
    const x = fightList[e.target.value];
    range = x ? { from: x.from, to: Math.max(x.from + 1, x.to) } : null;   // at least 1 s, so a one-line fight still has a span
    renderMain();
  });
  const typed = () => {
    // a field left as shown keeps its exact time (the range may be on a later day of a long log)
    const keep = (v, t) => range && v === hms(t) ? t : null;
    const a = keep($("clFrom").value, range?.from) ?? todAt($("clFrom").value, L.start);
    const b = keep($("clTo").value, range?.to) ?? todAt($("clTo").value, a ?? L.start);
    if (a == null && b == null) { if (range) { range = null; renderMain(); } return; }
    setRange(a ?? L.start, b ?? L.end);
  };
  $("clFrom").addEventListener("change", typed);
  $("clTo").addEventListener("change", typed);
  $("clRangeAll").addEventListener("click", () => { range = null; renderMain(); });

  // Summary
  const perSec = v => cs ? `${nf0.format(v / cs)}/s in combat` : "";
  const sideSmall = (s, extra) => [plural(s.hits, "hit"), `${nf0.format(s.misses)} miss${s.misses === 1 ? "" : "es"}`, s.hits ? `max ${nf0.format(s.max)}` : "", extra].filter(Boolean).join(" · ");
  const repIn = sum(S.repIn), repOut = sum(S.repOut);
  const ew = [S.ewarIn.scram && plural(S.ewarIn.scram, "scram"), S.ewarIn.disrupt && plural(S.ewarIn.disrupt, "disruption"), S.ewarIn.jam && plural(S.ewarIn.jam, "jam")].filter(Boolean);
  $("clSumSum").innerHTML = `dealt <b>${nf0.format(S.dealt.total)}</b> · taken <b>${nf0.format(S.taken.total)}</b>`;
  $("clSummary").innerHTML = `
    <dl class="kv">
      <div><dt>${range ? "Time in range" : sysSel ? "Time in system" : "Duration"}</dt><dd>${fmtDur(S.timeSec)}</dd></div>
      <div><dt>Combat time</dt><dd>${fmtDur(cs)}</dd></div>
      <div><dt>Fights</dt><dd>${nf0.format(S.fights)}</dd></div>
    </dl>
    <div class="tiles">
      ${tile("Damage dealt", nf0.format(S.dealt.total), sideSmall(S.dealt, perSec(S.dealt.total)), true)}
      ${tile("Damage taken", nf0.format(S.taken.total), sideSmall(S.taken, perSec(S.taken.total)), true)}
      ${tile("Repairs received", nf0.format(repIn), Object.keys(S.repIn).length ? repSplit(S.repIn) : "none")}
      ${tile("Repairs given", nf0.format(repOut), Object.keys(S.repOut).length ? repSplit(S.repOut) : "none")}
      ${tile("Neutralized on you", `${nf0.format(S.neutIn.total)} GJ`, S.neutIn.n ? plural(S.neutIn.n, "cycle") : "none")}
      ${tile("E-war on you", nf0.format(S.ewarIn.scram + S.ewarIn.disrupt + S.ewarIn.jam), ew.join(" · ") || "none")}
      ${tile("Bounties", S.bounty.total ? iskTip(S.bounty.total) : "0", S.bounty.n ? plural(S.bounty.n, "payout") : "none")}
    </div>`;

  // Damage over time
  chartData = S; renderChart();

  // Damage
  $("clDmgSum").innerHTML = `<b>${nf0.format(S.byWeapon.size)}</b> weapon${S.byWeapon.size === 1 ? "" : "s"} · <b>${nf0.format(S.byTarget.size)}</b> target${S.byTarget.size === 1 ? "" : "s"} · <b>${nf0.format(S.byAttacker.size)}</b> attacker${S.byAttacker.size === 1 ? "" : "s"}`;
  $("clDamage").innerHTML =
    dmgTable("weapon", "By weapon (damage dealt)", "Weapon", S.byWeapon, S.dealt.total) +
    dmgTable("target", "By target (damage dealt)", "Target", S.byTarget, S.dealt.total, x => [...x.weapons].join(", ")) +
    dmgTable("attacker", "By attacker (damage taken)", "Attacker", S.byAttacker, S.taken.total, x => [...x.weapons].join(", "));

  // Repairs
  $("clRepSum").innerHTML = `received <b>${nf0.format(repIn)}</b> HP · given <b>${nf0.format(repOut)}</b> HP`;
  $("clRepairs").innerHTML = repTable("source", S.bySource) + repTable("recipient", S.byRecipient);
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
  cur = { name: file.name, size: file.size, log }; sysSel = ""; range = null; focus = null;
  st.textContent = list.length > 1 ? `One file at a time: opened ${file.name}` : "";
  render();
}

export function mount(el) {
  el.innerHTML = TEMPLATE;
  loadBrackets();
  $ = id => el.querySelector("#" + id);
  const input = $("clFile"), drop = $("clDrop");
  input.addEventListener("change", () => { openFile([...input.files]); input.value = ""; });
  drop.addEventListener("dragover", e => { e.preventDefault(); drop.classList.add("over"); });
  drop.addEventListener("dragleave", () => drop.classList.remove("over"));
  drop.addEventListener("drop", e => { e.preventDefault(); drop.classList.remove("over"); openFile([...e.dataTransfer.files]); });
  let lastW = 0;
  addEventListener("eve:fightgap", () => { if (cur) renderMain(); });   // the fight gap changed in Settings
  new ResizeObserver(() => { const w = $("clChart").clientWidth; if (w && w !== lastW) { lastW = w; renderChart(); } }).observe($("clChart"));
  const onSort = e => {
    const th = e.target.closest("th[data-sort]"); if (!th) return;
    const id = th.closest("table").dataset.table, c = th.dataset.sort, st = sorts[id];
    if (st[0] === c) st[1] = !st[1]; else { st[0] = c; st[1] = c !== "name"; }
    renderMain();
  };
  $("clDamage").addEventListener("click", onSort);
  // pick an enemy (target or attacker row) for the chart; again to show every enemy
  const onPick = e => {
    const r = e.target.closest("tr.pick");
    if (!r || e.target.closest("a, button")) return;
    if (e.type === "keydown") { if (e.key !== "Enter" && e.key !== " ") return; e.preventDefault(); }
    const who = r.dataset.who;
    focus = focus === who ? null : who;
    renderMain();
    $("clDamage").querySelector(`tr.pick[data-who="${CSS.escape(who)}"]`)?.focus({ preventScroll: true });
  };
  $("clDamage").addEventListener("click", onPick);
  $("clDamage").addEventListener("keydown", onPick);
  $("clRepairs").addEventListener("click", onSort);
  $("clChart").addEventListener("click", e => {
    if (e.target.closest("[data-all]")) { range = null; renderMain(); return; }
    if (e.target.closest("[data-unfocus]")) { focus = null; renderMain(); return; }
    const b = e.target.closest(".cl-mode button");
    if (!b || b.dataset.mode === chartMode) return;
    chartMode = b.dataset.mode; hideTip(); renderChart();
  });
  $("clClose").addEventListener("click", () => { cur = null; $("clStatus").textContent = ""; render(); });
  render();
}

/** For the update bar: what would be lost by reloading the page now. */
export function reset() { if (cur) renderMain(); }   // Settings cleared the fight gap

export function unsavedNote() {
  return cur ? "opened log file" : null;
}
