'use strict'

// ---------------------------------------------------------------------------
// The control dashboard: single page, no build step, no dependencies.
//
// It is emitted from a template literal, which imposes three rules on the
// client code inside it:
//
//   * NO BACKTICKS — one would terminate the literal.
//   * A literal backslash must be doubled: writing \\s in this file renders
//     as \s in the served page, and \u0001 as the escape the browser parses.
//   * ${...} interpolates SERVER-SIDE, so only config values belong there.
//     Any stray ${ in client code is evaluated here and blows up the request.
//
// ---------------------------------------------------------------------------
// PERFORMANCE — why this is diff-based rather than a plain innerHTML rebuild
//
// The page polls /status every 2 seconds. The previous version rebuilt the
// ENTIRE <tbody> and the speaker <select> on every tick regardless of whether
// anything had changed, and wrote every stat even when its value was
// identical. At 250 bots that is 250 rows of HTML parsed twice a minute plus a
// full layout invalidation — spent re-displaying data that had not moved.
//
// Rendering is now keyed and diffed:
//   * table rows and player chips live in a Map keyed by name and are created
//     once, then updated in place;
//   * a cell is written only when its text actually differs;
//   * containers whose membership is unchanged are skipped outright.
//
// A poll where nothing moved costs a few thousand string comparisons instead
// of a DOM rebuild. Rows are only reordered when the ORDER genuinely changes,
// because re-appending an existing node is far cheaper than recreating it.
// ---------------------------------------------------------------------------

const { STRUCTURES, STRUCTURE_NAMES } = require('./build')

// Pre-rendered <option> list for the Builder card — generated server-side
// once, so the client never has to know the structure library.
const BUILD_OPTIONS = STRUCTURE_NAMES
  .map(n => `<option value="${n}">${n}: ${STRUCTURES[n].desc}</option>`)
  .join('')

// The full page is a ~40KB template whose ONLY config-dependent value is the
// host:port banner inside it; rebuilding it per request was pure waste.
// setServer() mutates config.host/port, and the key covers exactly that, so
// the page still refreshes when the target server switches.
let cachedHtml = null
let cachedKey = null
function dashboardHtml (config) {
  const key = `${config.host}:${config.port}`
  if (cachedHtml !== null && cachedKey === key) return cachedHtml
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Bot Farm Control</title>
<style>
  :root {
    --bg:#0b0d12; --panel:#141924; --panel2:#1a2130; --line:#252d3d;
    --txt:#e6ebf2; --dim:#8b94a7; --acc:#7ee787; --blue:#79c0ff;
    --warn:#f0883e; --bad:#ff7b72; --chip:#212838;
  }
  * { box-sizing:border-box; }
  body {
    margin:0; padding:0 20px 40px; background:var(--bg); color:var(--txt);
    font:14px/1.5 ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif;
  }
  a { color:var(--blue); }
  .wrap { max-width:1220px; margin:0 auto; }

  /* ---- sticky top bar ---- */
  .top {
    position:sticky; top:0; z-index:20; background:rgba(11,13,18,.94);
    backdrop-filter:blur(8px); border-bottom:1px solid var(--line);
    margin:0 -20px 16px; padding:12px 20px;
    display:flex; align-items:center; gap:14px; flex-wrap:wrap;
  }
  .brand { font-size:17px; font-weight:700; letter-spacing:.2px; white-space:nowrap; }
  .brand b { color:var(--acc); }
  .topmeta { display:flex; align-items:center; gap:12px; flex-wrap:wrap; font-size:12.5px; color:var(--dim); }
  .topmeta b { color:var(--txt); font-weight:600; }
  #growthnote { font-size:12px; }
  .livedot { width:8px; height:8px; border-radius:50%; background:var(--acc); box-shadow:0 0 0 0 rgba(126,231,135,.6); animation:pulse 2s infinite; }
  .livedot.down { background:var(--bad); animation:none; box-shadow:none; }
  @keyframes pulse {
    0% { box-shadow:0 0 0 0 rgba(126,231,135,.5); }
    70% { box-shadow:0 0 0 7px rgba(126,231,135,0); }
    100% { box-shadow:0 0 0 0 rgba(126,231,135,0); }
  }

  /* ---- stat strip ---- */
  .stats { display:grid; grid-template-columns:repeat(auto-fit,minmax(130px,1fr)); gap:10px; margin:0 0 16px; }
  .stat { background:var(--panel); border:1px solid var(--line); border-radius:11px; padding:11px 13px; position:relative; overflow:hidden; }
  .stat::before { content:''; position:absolute; left:0; top:0; bottom:0; width:3px; background:var(--line); }
  .stat.g::before { background:var(--acc); } .stat.b::before { background:var(--blue); } .stat.o::before { background:var(--warn); }
  .stat .k { color:var(--dim); font-size:11px; text-transform:uppercase; letter-spacing:.7px; }
  .stat .v { font-size:22px; font-weight:700; margin-top:2px; font-variant-numeric:tabular-nums; }
  .stat .v.g { color:var(--acc); } .stat .v.b { color:var(--blue); } .stat .v.o { color:var(--warn); }

  /* ---- cards ---- */
  .card { background:var(--panel); border:1px solid var(--line); border-radius:12px; padding:16px; margin-bottom:14px; }
  .card h2 {
    font-size:12.5px; margin:0 0 12px; color:var(--dim); text-transform:uppercase;
    letter-spacing:.9px; font-weight:600; display:flex; align-items:center; gap:9px;
  }
  .card h2 .pill { margin-left:auto; }
  .grid2 { display:grid; grid-template-columns:1fr 1fr; gap:14px; }
  @media (max-width:820px){ .grid2 { grid-template-columns:1fr; } }

  /* ---- controls ---- */
  .row { display:flex; gap:7px; align-items:center; flex-wrap:wrap; margin:8px 0; }
  input, select {
    background:#0a0c10; border:1px solid var(--line); color:var(--txt);
    border-radius:8px; padding:8px 10px; font:inherit; min-width:0;
  }
  input:focus, select:focus { outline:none; border-color:#3b465c; }
  input::placeholder { color:#5b6479; }
  .grow { flex:1; }
  button {
    background:var(--chip); border:1px solid var(--line); color:var(--txt);
    border-radius:8px; padding:8px 14px; cursor:pointer; font:inherit; font-weight:600;
    transition:background .12s, border-color .12s, transform .05s;
  }
  button:hover { background:#2a3346; border-color:#39445b; }
  button:active { transform:translateY(1px); }
  button.go { background:#1f6a34; border-color:#2a8a45; color:#fff; }
  button.go:hover { background:#24803e; }
  button.stop { background:#6d2020; border-color:#8c2a2a; color:#fff; }
  button.stop:hover { background:#7d2626; }
  button.atk { background:#6b2f1c; border-color:#8a3d24; color:#fff; }
  button.atk:hover { background:#7c3720; }
  .hint { color:var(--dim); font-size:12px; margin-top:6px; line-height:1.55; }
  .hint code { background:#0a0c10; padding:1px 5px; border-radius:4px; border:1px solid var(--line); }

  /* ---- log ---- */
  #msg { margin-top:11px; font-family:ui-monospace, "Cascadia Code", monospace; font-size:12px;
         color:var(--blue); min-height:19px; word-break:break-word; }
  #msg.err { color:var(--bad); }

  /* ---- players ---- */
  .chips { display:flex; flex-wrap:wrap; gap:6px; margin-top:10px; max-height:260px; overflow-y:auto; padding-bottom:2px; }
  .chip { background:var(--panel2); border:1px solid var(--line); border-radius:20px; padding:3px 11px; font-size:12.5px; cursor:pointer; }
  .chip:hover { border-color:#39445b; }
  .chip.bot { border-color:#2d4a33; color:#a9dfb0; }
  .chip.leader { border-color:#2b4a6b; color:var(--blue); }
  .chip.human { border-color:#5a4a2b; color:var(--warn); }
  .legend { display:flex; gap:14px; color:var(--dim); font-size:12px; margin-top:10px; flex-wrap:wrap; }
  .dot { display:inline-block; width:8px; height:8px; border-radius:50%; margin-right:5px; vertical-align:middle; }

  /* ---- table ---- */
  .tblwrap { overflow-x:auto; max-height:520px; overflow-y:auto; }
  table { border-collapse:collapse; width:100%; font-size:12.5px; }
  th, td { text-align:left; padding:6px 10px; border-bottom:1px solid var(--line); white-space:nowrap; }
  th { color:var(--dim); font-weight:600; position:sticky; top:0; background:var(--panel); cursor:pointer; user-select:none; z-index:1; }
  th:hover { color:var(--txt); }
  tbody tr:hover { background:#171c26; }
  td.num { font-variant-numeric:tabular-nums; }
  .badge { display:inline-block; padding:1px 7px; border-radius:5px; font-size:11px; font-weight:600;
           background:var(--chip); border:1px solid var(--line); }
  .badge.attack { background:#4a1f1f; border-color:#6b2b2b; color:#ffb4ab; }
  .badge.follow { background:#1f3a52; border-color:#2b4f6b; color:#a5d6ff; }
  .badge.bodyguard { background:#2a4a1f; border-color:#3d6b2b; color:#c5f0c0; }
  .badge.idle { color:var(--dim); }
  .badge.raid { background:#4a2a1f; border-color:#6b3d2b; color:#ffd0a5; }
  .off { opacity:.45; }
  .empty { color:var(--dim); padding:14px 0; text-align:center; }

  /* ---- toast ---- */
  #toast { position:fixed; bottom:18px; right:18px; background:var(--panel2); border:1px solid var(--line);
           border-left:3px solid var(--acc); border-radius:8px; padding:10px 14px; font-size:13px;
           opacity:0; transform:translateY(8px); transition:all .2s; pointer-events:none; max-width:340px; z-index:40; }
  #toast.show { opacity:1; transform:translateY(0); }
  #toast.err { border-left-color:var(--bad); }

  .pill { font-size:11px; padding:1px 8px; border-radius:10px; background:var(--chip); border:1px solid var(--line); color:var(--dim); white-space:nowrap; }
  .pill.on { color:var(--acc); border-color:#2d4a33; }
  .pill.danger { color:#ffb4ab; border-color:#6b2b2b; background:#3a1f1f; }
</style>
</head>
<body>
<div class="wrap">

  <div class="top">
    <div class="brand">Bot Farm <b id="online">…</b></div>
    <div class="topmeta">
      <span class="livedot" id="livedot"></span>
      <span>server <b id="server">–</b></span>
      <span>order <b id="order">idle</b></span>
      <span class="pill" id="shardpill">–</span>
      <span id="growthnote"></span>
    </div>
  </div>

  <div class="stats">
    <div class="stat g"><div class="k">Bots online</div><div class="v g" id="s-online">–</div></div>
    <div class="stat b"><div class="k">Players seen</div><div class="v b" id="s-players">–</div></div>
    <div class="stat o"><div class="k">Humans</div><div class="v o" id="s-humans">–</div></div>
    <div class="stat"><div class="k">Uptime</div><div class="v" id="s-uptime">–</div></div>
    <div class="stat"><div class="k">Capacity</div><div class="v" id="s-cap">–</div></div>
    <div class="stat"><div class="k">Perf</div><div class="v" id="s-perf">–</div></div>
  </div>

  <div class="card">
    <h2>Server <span class="pill" id="srvnow">–</span></h2>
    <div class="row">
      <input id="srvhost" class="grow" placeholder="host (e.g. wenstonsmp.fun)">
      <input id="srvport" style="width:80px" placeholder="port">
      <input id="srvver" style="width:90px" placeholder="version">
    </div>
    <div class="row">
      <button onclick="pingServer()">Ping first</button>
      <button class="go" onclick="switchServer()">Switch &amp; reconnect</button>
    </div>
    <div class="hint" id="srvmsg">
      Leave <code>version</code> blank to auto-detect. Pinging is optional but tells you
      the real version and player count before you move the swarm. Switching disconnects
      every bot and reconnects them to the new host — credentials are stored per server,
      so bots re-register cleanly rather than reusing an old password.
    </div>
  </div>

  <div class="grid2">
    <div class="card">
      <h2>Swarm orders</h2>
      <div class="row">
        <button class="go" onclick="post('/follow',{player:LEADER})">Follow me</button>
        <button onclick="post('/come')">Come</button>
        <button onclick="post('/hold')">Hold</button>
        <button class="stop" onclick="post('/stop')">Stop all</button>
      </div>
      <div class="row">
        <button onclick="post('/scatter',{dist:Number(val('dist')||12)})">Scatter</button>
        <input id="dist" value="12" style="width:62px" placeholder="dist">
        <button onclick="post('/circle',{radius:Number(val('radius')||5)})">Circle</button>
        <input id="radius" value="5" style="width:62px" placeholder="r">
      </div>
      <div class="row">
        <button onclick="post('/jump',{seconds:Number(val('jumpsec')||5)})">Jump</button>
        <input id="jumpsec" value="5" style="width:52px">
        <button onclick="post('/dance',{seconds:Number(val('dancesec')||5)})">Dance</button>
        <input id="dancesec" value="5" style="width:52px">
      </div>
      <div class="hint">Scatter takes a distance; circle a radius; jump/dance a duration in seconds.</div>
    </div>

    <div class="card">
      <h2>Targeted</h2>
      <div class="row">
        <input id="target" class="grow" placeholder="player name(s)">
      </div>
      <div class="row">
        <button class="atk" onclick="send('attack')">Attack</button>
        <button onclick="send('follow')">Follow</button>
        <button class="go" onclick="send('bodyguard')">Bodyguard</button>
      </div>
      <div class="row">
        <button onclick="send('unguard')">Unguard</button>
      </div>
      <div class="hint">Accepts <b>several names</b>, comma or space separated. Hover a player chip below to click-fill.</div>
      <div class="row" style="margin-top:9px">
        <select id="persona">
          <option value="">persona…</option>
          <option value="guard">guard</option>
          <option value="wanderer">wanderer</option>
          <option value="scout">scout</option>
          <option value="hunter">hunter</option>
        </select>
        <button onclick="setPersona()">Set persona</button>
      </div>
    </div>
  </div>

  <div class="grid2">
    <div class="card">
      <h2>Move</h2>
      <div class="row">
        x <input id="x" style="width:78px"> y <input id="y" style="width:78px"> z <input id="z" style="width:78px">
        <button onclick="goto()">Go to</button>
      </div>
      <div class="hint">Coords also come from clicking a player chip.</div>
    </div>

    <div class="card">
      <h2>Idle aggression <span class="pill" id="aggstate">–</span></h2>
      <div class="row">
        <button class="atk" onclick="setAggro('on')">Rampage on</button>
        <button onclick="setAggro('off')">Off</button>
        <input id="aggradius" value="26" style="width:64px" placeholder="radius">
        <button onclick="setAggro('radius')">Set radius</button>
      </div>
      <div class="hint">
        With no order running, bots sprint around and attack the nearest player —
        <b>including our own bots</b>. The leader, bodyguard protectees and whitelisted
        players are never targeted. This is the live control for <code>!aggression</code>.
      </div>
    </div>

    <div class="card">
      <h2>AI brain <span class="pill" id="brainstate">–</span></h2>
      <div class="row">
        <button onclick="post('/brain',{enabled:true})">Brain on</button>
        <button onclick="post('/brain',{enabled:false})">Off</button>
      </div>
      <div class="hint">
        One shared AI speaks for the swarm: bots chat on their own, answer people,
        shout battle calls, and <b>whitelisted players can order them in plain
        speech</b> ("everyone follow me") — no ! needed. The pill shows answered /
        failed counts; hover it for the last API error. Live control for
        <code>!brain</code>.
      </div>
    </div>

    <div class="card">
      <h2>Builder</h2>
      <div class="row">
        <select id="buildsel">${BUILD_OPTIONS}</select>
        <button class="go" onclick="post('/build',{structure:val('buildsel')})">Build here</button>
      </div>
      <div class="hint">
        Bots dig their own material (hand-breakable blocks near them), walk over
        the drops and place the structure at the leader's feet, bottom-up.
        The live control for <code>!build</code>; bots return to idle when done.
      </div>
    </div>
  </div>

  <div class="card">
    <h2>Chat &amp; commands</h2>
    <div class="row">
      <select id="chatfrom">
        <option value="">one bot (round-robin)</option>
        <option value="all">ALL online bots</option>
      </select>
      <input id="chatsay" class="grow" placeholder="chat message…  (Enter to send)"
             onkeydown="if(event.key==='Enter')sendChat()">
      <button class="go" onclick="sendChat()">Send chat</button>
    </div>
    <div class="row">
      <input id="cmdin" class="grow" placeholder="/command …  (e.g. /spawn, /home, /kit)"
             onkeydown="if(event.key==='Enter')sendCmd()">
      <button onclick="sendCmd()">Run as 1 bot</button>
      <button class="atk" onclick="sendCmdAll()">Run as ALL</button>
    </div>
    <div class="hint">
      Chat is visible to everyone. Commands start with <code>/</code> and are
      private to that bot. "ALL" sends are <b>staggered</b> (250&nbsp;ms apart,
      capped at 20) so a burst doesn't get the swarm kicked for flooding.
      Pick a specific bot from the table below to speak as them.
    </div>
    <div class="chips" id="speakers" style="margin-top:9px; max-height:none"></div>
    <div id="msg"></div>
  </div>

  <div class="card">
    <h2>Whitelist <span class="pill" id="wlpill">–</span></h2>
    <div class="row">
      <input id="wlplayer" class="grow" placeholder="player name">
      <button class="go" onclick="wl('add')">Add</button>
      <button onclick="wl('remove')">Remove</button>
      <button onclick="wl('list')">Refresh</button>
    </div>
    <div class="hint">Only players here (plus the leader) can use commands. Leader can never be removed.</div>
    <div class="chips" id="wllist" style="max-height:none"></div>
  </div>

  <div class="card">
    <h2>Players in server <span id="pcount" style="color:var(--acc)">…</span></h2>
    <div class="hint" id="pbreak"></div>
    <div class="row" style="margin-top:9px">
      <label class="sub"><input type="checkbox" id="phumans" onchange="loadPlayers()"> humans only</label>
      <input id="pfilter" class="grow" placeholder="filter…" oninput="drawPlayers()">
    </div>
    <div class="chips" id="players"></div>
    <div class="legend">
      <span><span class="dot" style="background:var(--acc)"></span>our bot</span>
      <span><span class="dot" style="background:var(--blue)"></span>leader</span>
      <span><span class="dot" style="background:var(--warn)"></span>human</span>
      <span>click a name to use it above</span>
    </div>
  </div>

  <div class="card">
    <h2>Bots <span class="pill" id="botcount">–</span></h2>
    <div class="row"><input id="botfilter" class="grow" placeholder="filter bots…" oninput="drawBots()"></div>
    <div class="tblwrap">
      <table id="bots">
        <thead><tr>
          <th data-k="name">name</th><th data-k="mode">mode</th><th data-k="target">target</th>
          <th data-k="health">hp</th><th data-k="pos">position</th><th data-k="ping">ping</th><th data-k="proxy">proxy</th>
        </tr></thead>
        <tbody></tbody>
      </table>
    </div>
  </div>

</div>

<div id="toast"></div>

<script>
var LEADER = ${JSON.stringify(config.leader || '')};
var HOST = ${JSON.stringify(`${config.host}:${config.port}`)};
document.getElementById('target').placeholder = LEADER ? (LEADER + ' or other name(s)') : 'player name(s)';
document.getElementById('server').textContent = HOST;

var lastStatus = null, lastPlayers = null, sortKey = 'name', sortAsc = true;

function val(id) { var e = document.getElementById(id); return e ? e.value.trim() : ''; }
function esc(s) { return String(s).replace(/[&<>"]/g, function(c){ return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]; }); }

// Write only when the value actually differs. Assigning identical text still
// invalidates layout, and there are a dozen of these per 2 s poll.
function setTxt(id, v) {
  var e = document.getElementById(id);
  if (!e || e.textContent === v) return;
  e.textContent = v;
}
function setCell(td, v) { if (td.textContent !== v) td.textContent = v; }

function toast(msg, isErr) {
  var t = document.getElementById('toast');
  t.textContent = msg;
  t.className = 'show' + (isErr ? ' err' : '');
  clearTimeout(t._h);
  t._h = setTimeout(function(){ t.className = ''; }, 3200);
}

async function post(path, body) {
  try {
    var r = await fetch(path, { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify(body || {}) });
    var t = await r.text();
    var box = document.getElementById('msg');
    box.textContent = '-> ' + t;
    box.className = r.ok ? '' : 'err';
    try { var j = JSON.parse(t); if (j.ok) toast(j.action + (j.bots !== undefined ? ' -> ' + j.bots + ' bot(s)' : '')); } catch(_){}
    if (!r.ok) toast(t, true);
    refresh(); loadPlayers();
  } catch (e) { toast(e.message, true); }
}

function send(action) {
  var names = val('target');
  if (!names) { toast('enter a player name first', true); return; }
  var body = {};
  body.player = names.split(/[\\s,]+/).filter(Boolean);
  post('/' + action, body);
}

function goto() {
  var x = Number(val('x')), y = Number(val('y')), z = Number(val('z'));
  if ([x,y,z].some(isNaN)) { toast('x, y and z must all be numbers', true); return; }
  post('/goto', { x:x, y:y, z:z });
}

// ---- idle aggression ----
function setAggro(action) {
  var body = { action: action };
  if (action === 'radius') {
    var r = Number(val('aggradius'));
    if (!isFinite(r) || r <= 0) { toast('radius must be a positive number', true); return; }
    body.radius = r;
  }
  post('/aggression', body);
}

// Paint the aggression pill from /status. Deliberately skips DOM writes when
// nothing changed, and never overwrites the radius box while the operator has
// the caret in it — fighting a user for the input is worse than a stale digit.
function paintAggression(a) {
  var pill = document.getElementById('aggstate');
  if (!pill) return;
  if (!a) {
    if (pill.textContent !== '–') { pill.textContent = '–'; pill.className = 'pill'; }
    return;
  }
  var want = a.on ? ('ON · r' + a.radius) : 'OFF';
  var cls = 'pill' + (a.on ? ' danger' : '');
  if (pill.textContent !== want) pill.textContent = want;
  if (pill.className !== cls) pill.className = cls;
  var ar = document.getElementById('aggradius');
  if (ar && document.activeElement !== ar && String(a.radius) !== ar.value) ar.value = a.radius;
}

// Paint the brain pill from /status. Hover shows the last API error.
function paintBrain(b) {
  var pill = document.getElementById('brainstate');
  if (!pill) return;
  if (!b) {
    if (pill.textContent !== '–') { pill.textContent = '–'; pill.className = 'pill'; }
    return;
  }
  var want = (b.enabled ? 'on' : 'off') + (b.cooling ? ' · cooling' : '') +
    ' · ' + (b.answered || 0) + ' ok / ' + (b.failed || 0) + ' fail';
  var cls = 'pill' + (b.enabled && !b.cooling ? ' on' : '');
  if (pill.textContent !== want) pill.textContent = want;
  if (pill.className !== cls) pill.className = cls;
  pill.title = b.lastError ? ('last error: ' + b.lastError) : '';
}

// ---- server switching ----
function pingServer() {
  var h = val('srvhost'), p = val('srvport');
  var body = {};
  if (h) body.host = h;
  if (p) body.port = Number(p);
  var box = document.getElementById('srvmsg');
  box.textContent = 'pinging ' + (h || 'current host') + ':' + (p || 'current port') + ' …';
  fetch('/ping', { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify(body) })
    .then(function(r){ return r.json(); })
    .then(function(j){
      if (!j.ok) { box.innerHTML = '<span style="color:var(--bad)">ping failed: ' + esc(j.error || 'unknown') + '</span>'; return; }
      if (j.versionName && !val('srvver')) {
        var m = String(j.versionName).match(/(\\d+\\.\\d+(?:\\.\\d+)?)/);
        if (m) document.getElementById('srvver').value = m[1];
      }
      box.innerHTML = '<b>' + esc(j.host) + ':' + esc(j.port) + '</b> is up — version <b>' +
        esc(j.versionName || 'unknown') + '</b>, players <b>' + j.online + '/' + j.max + '</b>' +
        (j.motd ? '<br>motd: ' + esc(String(j.motd).replace(/§./g, '').trim().slice(0,120)) : '');
    })
    .catch(function(e){ box.innerHTML = '<span style="color:var(--bad)">ping failed: ' + esc(e.message) + '</span>'; });
}

async function switchServer() {
  var h = val('srvhost'), p = val('srvport'), v = val('srvver');
  if (!h) { toast('enter a host first', true); return; }
  var body = { host: h };
  if (p) body.port = Number(p);
  if (v) body.version = v;
  var box = document.getElementById('srvmsg');
  box.textContent = 'switching every bot to ' + h + (p ? ':' + p : '') + ' …';
  try {
    var r = await fetch('/server', { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify(body) });
    var j = await r.json();
    if (!j.ok) { box.innerHTML = '<span style="color:var(--bad)">' + esc(j.error || 'failed') + '</span>'; toast(j.error || 'switch failed', true); return; }
    box.innerHTML = 'now connected to <b>' + esc(j.host) + ':' + esc(j.port) + '</b> (version ' +
      esc(j.version) + ', ' + j.shards + ' shard(s)); bots are rejoining…';
    toast('switched to ' + j.host + ':' + j.port);
    document.getElementById('server').textContent = j.host + ':' + j.port;
    refresh(); loadPlayers();
  } catch (e) { box.innerHTML = '<span style="color:var(--bad)">' + esc(e.message) + '</span>'; toast(e.message, true); }
}

async function loadServer() {
  try {
    var s = await (await fetch('/server')).json();
    setTxt('srvnow', s.host + ':' + s.port);
    document.getElementById('srvhost').placeholder = s.host;
    document.getElementById('srvport').placeholder = String(s.port);
    document.getElementById('srvver').placeholder = s.version || 'auto';
  } catch (e) {}
}

// ---- chat & commands ----
function speakerValue() { return val('chatfrom'); }

function pickSpeaker(name) {
  var sel = document.getElementById('chatfrom');
  var exists = false;
  for (var i = 0; i < sel.options.length; i++) if (sel.options[i].value === name) exists = true;
  if (!exists) {
    var o = document.createElement('option');
    o.value = name; o.textContent = name;
    sel.appendChild(o);
  }
  sel.value = name;
  toast('speaking as ' + name);
}

async function sendChat() {
  var m = val('chatsay');
  if (!m) { toast('type a message first', true); return; }
  var body = { message: m };
  var from = speakerValue();
  if (from) body.from = from;
  await post('/say', body);
  document.getElementById('chatsay').value = '';
}

async function sendCmd() {
  var c = val('cmdin');
  if (!c) { toast('type a command first', true); return; }
  var body = { command: c };
  var from = speakerValue();
  if (from) body.from = from;
  await post('/command', body);
}

async function sendCmdAll() {
  var c = val('cmdin');
  if (!c) { toast('type a command first', true); return; }
  await post('/command', { command: c, from: 'all' });
}

// Rebuild the speaker <select> ONLY when the set of online bots actually
// changes. This used to run every 2 s and reset the dropdown for no reason.
var lastSpeakerSig = null;
function drawSpeakers() {
  if (!lastStatus) return;
  var sel = document.getElementById('chatfrom');
  var online = lastStatus.bots.filter(function(b){ return b.online; });
  var sig = online.map(function(b){ return b.name; }).join('\\u0001');
  if (sig === lastSpeakerSig) return;
  lastSpeakerSig = sig;
  var current = sel.value;
  var html = '<option value="">one bot (round-robin)</option><option value="all">ALL online bots</option>';
  online.forEach(function(b){
    html += '<option value="' + esc(b.name) + '">' + esc(b.name) + '</option>';
  });
  sel.innerHTML = html;
  if (current) sel.value = current;
}

function setPersona() {
  var p = val('persona');
  if (!p) { toast('pick a persona', true); return; }
  post('/persona', { persona: p });
}

async function wl(action) {
  var body = { action: action };
  if (action !== 'list') {
    var n = val('wlplayer');
    if (!n) { toast('enter a player name first', true); return; }
    body.player = n;
  }
  var r = await fetch('/whitelist', { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify(body) });
  var j = await r.json();
  if (j.ok && j.list) {
    document.getElementById('wllist').innerHTML = j.list.map(function(n){
      return '<span class="chip' + (n === LEADER ? ' leader' : '') + '">' + esc(n) + (n === LEADER ? ' · leader' : '') + '</span>';
    }).join('');
    setTxt('wlpill', j.list.length + ' trusted');
    toast('whitelist ' + action);
  } else toast(j.error || 'failed', true);
}

function fmtUptime(s) {
  if (s < 60) return s + 's';
  if (s < 3600) return Math.floor(s/60) + 'm ' + (s%60) + 's';
  return Math.floor(s/3600) + 'h ' + Math.floor((s%3600)/60) + 'm';
}

function clickName(n) {
  document.getElementById('target').value = n;
  toast('target set to ' + n);
}

// ---- players (keyed chips) ----
var playerChips = new Map();
var lastPlayerSig = null;

function makeChip(p) {
  var s = document.createElement('span');
  s.className = 'chip ' + (p.isBot ? 'bot' : (p.name === LEADER ? 'leader' : 'human'));
  s.textContent = p.name;
  s.addEventListener('click', function(){ clickName(p.name); });
  playerChips.set(p.name, s);
  return s;
}
function chipTitle(p) { return p.pos ? (p.pos.x + ',' + p.pos.y + ',' + p.pos.z) : ''; }

function drawPlayers() {
  if (!lastPlayers) return;
  var f = (document.getElementById('pfilter').value || '').toLowerCase();
  var list = lastPlayers.players.filter(function(p){ return !f || p.name.toLowerCase().indexOf(f) >= 0; });
  var sig = f + '\\u0001' + list.map(function(p){
    return p.name + ':' + (p.isBot ? 'b' : (p.name === LEADER ? 'L' : 'h'));
  }).join('\\u0001');

  var host = document.getElementById('players');

  // Membership unchanged: the roster didn't move, only hover coords may have.
  // Refresh those in place instead of rebuilding every chip.
  if (sig === lastPlayerSig) {
    for (var i = 0; i < list.length; i++) {
      var el = playerChips.get(list[i].name);
      if (el) el.title = chipTitle(list[i]);
    }
    return;
  }
  lastPlayerSig = sig;

  host.innerHTML = '';
  playerChips.clear();
  if (!list.length) { host.innerHTML = '<div class="empty">no players match</div>'; return; }
  var frag = document.createDocumentFragment();
  for (var j = 0; j < list.length; j++) {
    var c = makeChip(list[j]);
    c.title = chipTitle(list[j]);
    frag.appendChild(c);
  }
  host.appendChild(frag);
}

async function loadPlayers() {
  try {
    var q = document.getElementById('phumans').checked ? '?humans=1' : '';
    lastPlayers = await (await fetch('/players' + q)).json();
    setTxt('pcount', lastPlayers.total + ' online');
    setTxt('pbreak', lastPlayers.humans + ' human(s) · ' + lastPlayers.bots + ' of ours · unioned from every bot\\'s view');
    setTxt('s-players', String(lastPlayers.total));
    setTxt('s-humans', String(lastPlayers.humans));
    drawPlayers();
  } catch (e) { setTxt('pcount', 'unreachable'); }
}

// ---- bots (keyed table rows) ----
var botRows = new Map();
var lastBotSig = null;
var emptyRow = null;

function makeRow(name) {
  var tr = document.createElement('tr');
  var t = [];
  for (var i = 0; i < 7; i++) { var td = document.createElement('td'); tr.appendChild(td); t.push(td); }
  t[3].className = 'num'; t[4].className = 'num'; t[5].className = 'num';
  var a = document.createElement('a');
  a.href = '#'; a.textContent = name; a.title = 'speak as this bot';
  a.addEventListener('click', function(ev){ ev.preventDefault(); pickSpeaker(name); });
  t[0].appendChild(a);
  var badge = document.createElement('span');
  t[1].appendChild(badge);
  var row = { tr: tr, t: t, badge: badge };
  botRows.set(name, row);
  return row;
}

function emptyRowEl() {
  if (!emptyRow) {
    emptyRow = document.createElement('tr');
    var td = document.createElement('td');
    td.colSpan = 7; td.className = 'empty'; td.textContent = 'no bots match';
    emptyRow.appendChild(td);
  }
  return emptyRow;
}

function paintRow(r, b) {
  if (r.badge.textContent !== b.mode) r.badge.textContent = b.mode;
  var bc = 'badge ' + b.mode;
  if (r.badge.className !== bc) r.badge.className = bc;
  setCell(r.t[2], b.target || '–');
  setCell(r.t[3], (b.health === null || b.health === undefined) ? '–' : String(b.health));
  setCell(r.t[4], b.pos ? (b.pos.x + ' ' + b.pos.y + ' ' + b.pos.z) : '–');
  setCell(r.t[5], (b.ping === null || b.ping === undefined) ? '–' : String(b.ping));
  setCell(r.t[6], b.proxy || 'direct');
  var oc = b.online ? '' : 'off';
  if (r.tr.className !== oc) r.tr.className = oc;
}

function botCmp(a, b) {
  var av, bv;
  if (sortKey === 'pos') { av = a.pos ? a.pos.x : -1e9; bv = b.pos ? b.pos.x : -1e9; }
  else if (sortKey === 'health') { av = a.health === null ? -1 : a.health; bv = b.health === null ? -1 : b.health; }
  else {
    av = (a[sortKey] === null || a[sortKey] === undefined) ? '' : a[sortKey];
    bv = (b[sortKey] === null || b[sortKey] === undefined) ? '' : b[sortKey];
  }
  if (typeof av === 'string') return sortAsc ? av.localeCompare(bv) : bv.localeCompare(av);
  return sortAsc ? av - bv : bv - av;
}

function drawBots() {
  if (!lastStatus) return;
  var f = (document.getElementById('botfilter').value || '').toLowerCase();
  var list = lastStatus.bots.filter(function(b){
    return !f || b.name.toLowerCase().indexOf(f) >= 0 || b.mode.indexOf(f) >= 0;
  });
  list.sort(botCmp);
  setTxt('botcount', lastStatus.bots.length + ' total');

  var tbody = document.querySelector('#bots tbody');
  if (!tbody) return;

  var sig = list.map(function(b){ return b.name; }).join('\\u0001');

  if (sig !== lastBotSig) {
    lastBotSig = sig;
    var keep = {};
    for (var i = 0; i < list.length; i++) keep[list[i].name] = 1;
    // Detach rows for bots that disconnected or fell out of the filter.
    botRows.forEach(function(r, name){
      if (!keep[name]) { if (r.tr.parentNode) r.tr.parentNode.removeChild(r.tr); botRows.delete(name); }
    });
    var frag = document.createDocumentFragment();
    for (var j = 0; j < list.length; j++) {
      frag.appendChild((botRows.get(list[j].name) || makeRow(list[j].name)).tr);
    }
    if (!list.length) frag.appendChild(emptyRowEl());
    // Wipe and re-attach. Re-appending an EXISTING node moves it rather than
    // recreating it, so unchanged rows survive as objects with listeners intact.
    while (tbody.firstChild) tbody.removeChild(tbody.firstChild);
    tbody.appendChild(frag);
  }

  // Always reconcile cell text — health, position and ping move constantly
  // even when membership does not, and this is a compare, not a rebuild.
  for (var k = 0; k < list.length; k++) {
    var r = botRows.get(list[k].name);
    if (r) paintRow(r, list[k]);
  }
}

document.querySelectorAll('#bots th').forEach(function(th){
  th.addEventListener('click', function(){
    var k = th.dataset.k;
    if (sortKey === k) sortAsc = !sortAsc; else { sortKey = k; sortAsc = true; }
    drawBots();
  });
});

var refreshBusy = false;
async function refresh() {
  // Overlap guard: if the API stalls, the 2s interval would otherwise queue
  // fetches indefinitely until they all landed at once.
  if (refreshBusy) return;
  refreshBusy = true;
  try {
    lastStatus = await (await fetch('/status')).json();
    var s = lastStatus;
    setTxt('online', s.online + '/' + s.wanted);
    setTxt('s-online', String(s.online));
    setTxt('s-uptime', fmtUptime(s.uptimeSec || 0));
    setTxt('s-cap', String(s.maxBots || s.wanted));
    // Engine-room at a glance: tick cost per slice + coordinator heap.
    // Stands in for a profiler — if "ms" creeps toward the tick interval the
    // farm is CPU-bound; if MB creeps up we have a leak.
    setTxt('s-perf', s.perf ? (s.perf.tickAvgMs + 'ms · ' + s.perf.heapMB + 'MB') : '–');
    setTxt('shardpill', (s.shards || 1) + ' shard(s)');
    var sp = document.getElementById('shardpill');
    var spc = 'pill' + (s.growthPaused ? '' : ' on');
    if (sp.className !== spc) sp.className = spc;
    // Say WHY the swarm stopped growing — "registration quota" and
    // "server is full" need completely different fixes from the operator.
    var gn = document.getElementById('growthnote');
    if (gn) {
      var gt = s.growthPaused ? ('growth paused: ' + (s.pauseReason || 'unknown reason')) : '';
      if (gn.textContent !== gt) {
        gn.textContent = gt;
        gn.style.color = s.growthPaused ? '#ff9f6b' : '';
      }
    }
    setTxt('order', s.order ? (s.order.mode + (s.order.target ? ' ' + [].concat(s.order.target).join(', ') : '')) : 'idle');
    paintAggression(s.aggression);
    paintBrain(s.brain);
    drawBots();
    drawSpeakers();
    var dot = document.getElementById('livedot');
    if (dot && dot.className !== 'livedot') dot.className = 'livedot';
  } catch (e) {
    setTxt('online', 'API unreachable');
    var d = document.getElementById('livedot');
    if (d && d.className !== 'livedot down') d.className = 'livedot down';
  } finally {
    refreshBusy = false;
  }
}

let _poll=null,_pollP=null;
function startPoll(){ if(_poll) return; _poll=setInterval(refresh,2000); _pollP=setInterval(loadPlayers,5000); }
function stopPoll(){ if(_poll){clearInterval(_poll);_poll=null;} if(_pollP){clearInterval(_pollP);_pollP=null;} }
document.addEventListener('visibilitychange',()=>{ if(document.hidden) stopPoll(); else { startPoll(); refresh(); loadPlayers(); } });
startPoll();
refresh(); loadPlayers(); wl('list'); loadServer();
</script>
</body>
</html>`
  cachedKey = key
  cachedHtml = html
  return html
}

module.exports = { dashboardHtml }
