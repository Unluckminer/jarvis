const $ = (id) => document.getElementById(id);
const hud = $('hud'), chat = $('chat'), inp = $('inp');
const ROLE = { research: ['Recherche', '⌕'], browser: ['Browser', '◈'], entry: ['Eintragen', '✎'], system: ['System', '⚙'] };
const STATUS = { queued: ['wartet', 'warn'], running: ['läuft', 'cyan'], done: ['fertig', 'ok'], error: ['Fehler', 'bad'] };
const agents = new Map();
let connected = false;
let perms = { cursor: true, files: true, shell: true, confirmShell: true };

const swarm = new window.Net($('swarmCv'), $('swarmTip'), { mode: 'ring' });
const netg = new window.Net($('netCv'), $('netTip'), { mode: 'force', labels: true });

function escapeHtml(s) { return s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }
function format(text) {
  return escapeHtml(text)
    .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
    .replace(/(https?:\/\/[^\s<)]+)/g, '<a href="$1" target="_blank" rel="noopener">$1</a>')
    .replace(/\n/g, '<br>');
}

// ---------- Tabs ----------
const TABS = ['chat', 'net', 'tools', 'models'];
let tab = 'chat';
function setTab(t, focusTab) {
  tab = t;
  for (const name of TABS) {
    const on = name === t, btn = document.querySelector(`.tab[data-tab="${name}"]`);
    $('v-' + name).hidden = !on;
    btn.setAttribute('aria-selected', String(on));
    btn.tabIndex = on ? 0 : -1;
    if (on && focusTab) btn.focus();
  }
  if (t === 'chat') { swarm.start(); inp.focus(); } else swarm.stop();
  if (t === 'net') { netg.start(); if (!scanned) showGhost(); } else netg.stop();
  if (t === 'models') requestModels();
}
document.querySelectorAll('.tab').forEach((b) => { b.onclick = () => setTab(b.dataset.tab); });
$('nav').addEventListener('keydown', (e) => {
  const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key];
  if (!step) return;
  e.preventDefault();
  setTab(TABS[(TABS.indexOf(tab) + step + TABS.length) % TABS.length], true);
});

// ---------- Fenster: Zustand, Controls, Drag ----------
function dockFor(st) { // Menü wandert zur Bildschirm-Innenseite
  const s = st.snap || {};
  if (st.max) return 'top';
  if (s.left) return 'right';
  if (s.right) return 'left';
  if (s.top) return 'bottom';
  return 'top';
}
let lastSnap = '';
function applyWin(st) {
  const names = ['left', 'right', 'top', 'bottom'].filter((k) => (st.snap || {})[k]);
  const dock = dockFor(st), vertical = dock === 'left' || dock === 'right';
  hud.classList.toggle('max', !!st.max);
  hud.dataset.snap = names.join(' ');
  hud.dataset.dock = dock;
  $('nav').setAttribute('aria-orientation', vertical ? 'vertical' : 'horizontal');
  $('wMax').title = $('wMax').ariaLabel = st.max ? 'Wiederherstellen' : 'Maximieren';
  const key = names.join();
  if (key && key !== lastSnap) { hud.classList.remove('snapflash'); void hud.offsetWidth; hud.classList.add('snapflash'); }
  lastSnap = key;
}
$('wMin').onclick = () => window.jarvis.win.min();
$('wMax').onclick = () => window.jarvis.win.max();
$('wClose').onclick = () => window.jarvis.win.close();

const topBar = $('top');
let press = null;
topBar.addEventListener('pointerdown', (e) => {
  if (e.button !== 0 || e.target.closest('button')) return;
  press = { x: e.screenX, y: e.screenY, drag: false };
  topBar.setPointerCapture(e.pointerId);
});
topBar.addEventListener('pointermove', (e) => {
  if (!press || press.drag) return;
  if (Math.hypot(e.screenX - press.x, e.screenY - press.y) > 4) { press.drag = true; hud.classList.add('dragging'); window.jarvis.win.dragStart(); }
});
function endPress() {
  if (!press) return;
  if (press.drag) window.jarvis.win.dragEnd();
  press = null; hud.classList.remove('dragging');
}
['pointerup', 'pointercancel', 'lostpointercapture'].forEach((n) => topBar.addEventListener(n, endPress));
topBar.addEventListener('dblclick', (e) => { if (!e.target.closest('button')) window.jarvis.win.max(); });

// ---------- Chat: kurze Karten ----------
function addMsg(kind, text, tag) {
  const d = document.createElement('div');
  d.className = `msg ${kind} enter`;
  d.innerHTML = '<div class="mc">' + (tag ? `<span class="tag">${escapeHtml(tag)}</span>` : '') + format(text) + '</div>';
  chat.appendChild(d);
  chat.scrollTop = chat.scrollHeight;
  if (kind !== 'sys') {
    requestAnimationFrame(() => {
      const mc = d.firstChild;
      if (mc.scrollHeight > mc.clientHeight + 2) {
        d.classList.add('more');
        d.insertAdjacentHTML('beforeend', '<i class="chev"></i>');
        d.onclick = (e) => { if (!e.target.closest('a')) d.classList.toggle('open'); };
      }
    });
  }
}

// ---------- Live-Subagent-Netz ----------
function syncSwarm() {
  const list = [...agents.entries()];
  const busy = list.some(([, a]) => a.status === 'running' || a.status === 'queued');
  const defs = [{
    id: 'main', label: 'Jarvis', r: 9, hub: true, color: connected ? 'cyan' : 'dim', pulse: busy, title: 'Haupt-Agent',
    status: busy ? 'aktiv' : 'bereit', info: list.length ? [`${list.length} Sub-Agent${list.length > 1 ? 'en' : ''}`] : [],
  }];
  const links = [];
  for (const [id, a] of list) {
    const [label, icon] = ROLE[a.role] || ['Agent', '•'], [stat, color] = STATUS[a.status] || ['', 'dim'];
    defs.push({ id, label, r: 5.5, color, pulse: a.status === 'running', title: `${icon} ${label}`, status: stat, info: [a.goal, a.note] });
    links.push(['main', id]);
  }
  swarm.setData(defs, links);
  $('swarm').classList.toggle('idle', list.length === 0);
  hud.classList.toggle('busy', busy);
}
function updateAgent(m) {
  agents.set(m.id, { role: m.role, goal: m.goal, status: m.status, note: m.note });
  syncSwarm();
  if (m.status === 'done' || m.status === 'error') {
    setTimeout(() => { agents.delete(m.id); syncSwarm(); }, m.status === 'done' ? 25000 : 45000);
  }
}
syncSwarm();

// ---------- Netz: Einmalscan ----------
let scanned = false, scanning = false;
const waiters = {};
function piRequest(type, timeout) {
  return new Promise((resolve) => {
    const t = setTimeout(() => { delete waiters[type]; resolve(null); }, timeout);
    waiters[type] = (m) => { clearTimeout(t); delete waiters[type]; resolve(m); };
    window.jarvis.pi({ type });
  });
}
const gb = (b) => (b / 1073741824).toFixed(1);
function dur(s) {
  const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60);
  return d ? `${d} d ${h} h` : h ? `${h} h ${m} min` : `${m} min`;
}
const PORT_NAMES = { 22: 'SSH', 80: 'HTTP', 443: 'HTTPS', 3000: 'Dev', 3306: 'MySQL', 3389: 'RDP', 5173: 'Vite', 5432: 'Postgres', 8000: 'Dev', 8080: 'HTTP-Alt', 8765: 'Jarvis', 11434: 'Ollama', 27017: 'MongoDB' };
const SVC_STATE = { active: ['läuft', 'ok'], inactive: ['aus', 'bad'], failed: ['Fehler', 'bad'], activating: ['startet', 'warn'] };

function showGhost() {
  netg.setData([
    { id: 'pc', label: 'PC', r: 13, hub: true, color: 'dim', title: 'PC', status: 'nicht gescannt' },
    { id: 'pi', label: 'Pi 5', r: 13, hub: true, color: 'dim', title: 'Raspberry Pi 5', status: 'nicht gescannt' },
  ], [['pc', 'pi', { len: 0.5, dash: true }]]);
}
function buildNet(pc, pi, rtt) {
  const defs = [], links = [];
  if (pc) {
    defs.push({ id: 'pc', label: 'PC', r: 13, hub: true, color: pc.cpu > 90 ? 'warn' : 'cyan', title: pc.host, status: `CPU ${pc.cpu}%`,
      info: [`RAM ${gb(pc.ramUsed)} / ${gb(pc.ramTotal)} GB`, `${pc.cores} Kerne · ${dur(pc.uptime)}`, pc.os] });
    defs.push(pc.win
      ? { id: 'win', label: 'Fenster', r: 7, color: 'blue', title: pc.win.app, status: 'aktiv', info: [pc.win.title.slice(0, 80)] }
      : { id: 'win', label: 'Fenster', r: 7, color: 'dim', title: 'Aktives Fenster', status: 'keins erkannt' });
    defs.push(pc.cursor
      ? { id: 'cur', label: 'Cursor', r: 6, color: 'blue', title: 'Cursor', status: 'lokal', info: [`x ${pc.cursor.x} · y ${pc.cursor.y}`, `${pc.displays} Bildschirm${pc.displays > 1 ? 'e' : ''}`] }
      : { id: 'cur', label: 'Cursor', r: 6, color: 'dim', title: 'Cursor', status: 'Tracking aus' });
    const ts = pc.tailscale;
    defs.push({ id: 'ts', label: 'Tailscale', r: 6, color: ts === 'Running' ? 'ok' : ts ? 'bad' : 'dim', title: 'Tailscale', status: ts === 'Running' ? 'läuft' : ts ? 'gestoppt' : 'nicht gefunden' });
    const named = pc.ports.filter((p) => PORT_NAMES[p]).map((p) => `${p} ${PORT_NAMES[p]}`);
    const info = []; for (let i = 0; i < named.length && info.length < 3; i += 3) info.push(named.slice(i, i + 3).join(' · '));
    defs.push({ id: 'ports', label: 'Ports', r: 6, color: 'blue', title: 'Lokale Ports', status: `${pc.ports.length} offen`, info });
    for (const id of ['win', 'cur', 'ts', 'ports']) links.push(['pc', id, { len: 0.2 }]);
  } else {
    defs.push({ id: 'pc', label: 'PC', r: 13, hub: true, color: 'dim', title: 'PC', status: 'keine Daten' });
  }
  if (pi) {
    defs.push({ id: 'pi', label: 'Pi 5', r: 13, hub: true, color: pi.temp > 75 || pi.cpu > 85 ? 'warn' : 'cyan', title: pi.host, status: `CPU ${pi.cpu}%`,
      info: [pi.temp != null ? `${pi.temp} °C` : '', `RAM ${gb(pi.mem_used)} / ${gb(pi.mem_total)} GB · Disk ${pi.disk_pct}%`, dur(pi.uptime)] });
    for (const [name, state] of Object.entries(pi.svc || {})) {
      const [txt, color] = SVC_STATE[state] || ['unbekannt', 'dim'];
      defs.push({ id: 'svc-' + name, label: name, r: 6, color, title: name, status: txt });
      links.push(['pi', 'svc-' + name, { len: 0.2 }]);
    }
  } else {
    defs.push({ id: 'pi', label: 'Pi 5', r: 13, hub: true, color: connected ? 'bad' : 'dim', title: 'Raspberry Pi 5', status: connected ? 'keine Antwort' : 'getrennt' });
  }
  links.push(['pc', 'pi', { len: 0.5, flow: !!pi, dash: !pi, label: rtt != null ? `${rtt} ms` : '' }]);
  return { defs, links };
}
async function scan() {
  if (scanning) return;
  scanning = true; scanned = true;
  $('scan').disabled = true; $('scan').classList.add('busy');
  const t0 = performance.now();
  const piP = connected ? piRequest('sysinfo', 7000) : Promise.resolve(null);
  const [pc, pi] = await Promise.all([window.jarvis.scan().catch(() => null), piP]);
  let rtt = null;
  if (pi) rtt = Math.max(1, Math.round((pi.t_recv || performance.now()) - t0 - (pi.proc_ms || 0)));
  const { defs, links } = buildNet(pc, pi, rtt);
  netg.setData(defs, links);
  $('scanMeta').textContent = new Date().toLocaleTimeString('de-DE');
  $('scan').disabled = false; $('scan').classList.remove('busy');
  scanning = false;
}
$('scan').onclick = scan;

// ---------- Tools: Rechte ----------
function applyPerms(p) {
  perms = { ...perms, ...p };
  document.querySelectorAll('.sw').forEach((b) => b.setAttribute('aria-checked', String(!!perms[b.dataset.perm])));
  $('look').disabled = !perms.cursor;
  $('shellTag').textContent = perms.confirmShell ? 'mit Bestätigung' : 'ohne Bestätigung (config.json)';
}
document.querySelectorAll('.sw').forEach((b) => {
  b.onclick = () => {
    const next = b.getAttribute('aria-checked') !== 'true';
    b.setAttribute('aria-checked', String(next));
    window.jarvis.setPerm(b.dataset.perm, next);
  };
});
window.jarvis.perms().then(applyPerms);

// ---------- Modelle ----------
const M = { prefs: {}, catalog: {}, keys: {}, defaults: {}, view: {} };
const shortModel = (m) => (m || '').split('/').pop();
function requestModels() { if (connected) window.jarvis.pi({ type: 'models_get' }); }
function renderModels() {
  for (const role of ['main', 'agent']) {
    const row = $('m-' + role), pref = M.prefs[role], sel = row.querySelector('select');
    const prov = M.view[role] || (pref && pref.provider) || 'groq';
    row.classList.toggle('off', !connected);
    row.querySelectorAll('.seg button').forEach((b) => {
      b.setAttribute('aria-pressed', String(b.dataset.prov === prov));
      b.classList.toggle('nokey', M.keys[b.dataset.prov] === false);
      b.disabled = !connected;
    });
    sel.textContent = '';
    const add = (value, text, extra = {}) => { const o = document.createElement('option'); o.value = value; o.textContent = text; Object.assign(o, extra); sel.appendChild(o); return o; };
    const list = M.catalog[prov] || [], active = pref && pref.provider === prov;
    if (M.keys[prov] === false) { add('__none', 'API-Key fehlt (.env)', { disabled: true, selected: true }); sel.disabled = true; }
    else {
      sel.disabled = !connected;
      if (!active && pref) add('__pick', 'Wählen …', { disabled: true, selected: true });
      add('', 'Standard (.env)', { selected: !pref });
      for (const m of list) add(m, shortModel(m) === m ? m : m, { selected: active && pref.model === m });
      if (active && !list.includes(pref.model)) add(pref.model, shortModel(pref.model), { selected: true });
    }
    $('cur-' + role).textContent = pref ? shortModel(pref.model) : (M.defaults[role] ? shortModel(M.defaults[role]) : '–');
    $('cur-' + role).classList.toggle('custom', !!pref);
  }
}
document.querySelectorAll('.mrow').forEach((row) => {
  const role = row.dataset.role;
  row.querySelectorAll('.seg button').forEach((b) => { b.onclick = () => { M.view[role] = b.dataset.prov; renderModels(); }; });
  row.querySelector('select').onchange = (e) => {
    const prov = M.view[role] || (M.prefs[role] && M.prefs[role].provider) || 'groq', model = e.target.value;
    if (model === '__pick' || model === '__none') return;
    M.prefs[role] = model ? { provider: prov, model } : null;
    window.jarvis.pi({ type: 'models_set', role, provider: prov, model });
    renderModels();
  };
});

// ---------- Ereignisse vom Hauptprozess ----------
window.jarvis.on((event, data) => {
  if (event === 'conn') {
    connected = data.ok;
    $('conn').textContent = data.ok ? 'verbunden' : 'getrennt';
    $('conn').className = 'conn ' + (data.ok ? 'on' : 'off');
    hud.classList.toggle('offline', !data.ok);
    syncSwarm();
    if (data.ok && tab === 'models') requestModels(); else renderModels();
  } else if (event === 'win') {
    applyWin(data);
  } else if (event === 'perms') {
    applyPerms(data);
  } else if (event === 'look') {
    $('look').setAttribute('aria-pressed', String(data.armed));
    $('lookflag').hidden = !data.armed;
  } else if (event === 'focus') {
    setTab('chat');
  } else if (event === 'confirm') {
    $('modalTitle').textContent = data.kind === 'file' ? 'Jarvis will diese Datei schreiben:' : 'Jarvis will diesen PowerShell-Befehl ausführen:';
    $('modalCmd').textContent = data.command;
    $('modal').hidden = false;
    $('modal').dataset.id = data.id;
    $('deny').focus();
  } else if (event === 'server') {
    const m = data;
    if (m.type === 'hello') addMsg('sys', m.text);
    else if (m.type === 'reply') addMsg('jarvis', m.text);
    else if (m.type === 'status') addMsg('sys', m.text);
    else if (m.type === 'error') addMsg('error', m.text);
    else if (m.type === 'agent') updateAgent(m);
    else if (m.type === 'result') addMsg('result', m.text, `${(ROLE[m.role] || ['Agent'])[0]} fertig`);
    else if (m.type === 'sysinfo') { if (waiters.sysinfo) waiters.sysinfo({ ...m.data, t_recv: performance.now() }); }
    else if (m.type === 'models') { M.prefs = m.prefs || {}; M.catalog = m.catalog || {}; M.keys = m.keys || {}; M.defaults = m.defaults || {}; renderModels(); }
  }
});

// ---------- Eingabe ----------
async function send() {
  const text = inp.value.trim();
  if (!text) return;
  inp.value = '';
  addMsg('user', text);
  const r = await window.jarvis.send(text);
  if (!r.ok) addMsg('error', r.error || 'Senden fehlgeschlagen.');
  else if (r.usedScreen) addMsg('sys', 'Cursor-Blick mitgesendet (1 kleiner Screenshot).');
}
$('send').onclick = send;
inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') send(); if (e.key === 'Escape') window.jarvis.hide(); });
$('look').onclick = () => window.jarvis.toggleLook();
$('stop').onclick = () => window.jarvis.stop();
function answer(ok) { window.jarvis.confirm($('modal').dataset.id, ok); $('modal').hidden = true; if (tab === 'chat') inp.focus(); }
$('allow').onclick = () => answer(true);
$('deny').onclick = () => answer(false);
renderModels();
setTab('chat');
