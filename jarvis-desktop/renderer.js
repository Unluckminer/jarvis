const $ = (id) => document.getElementById(id);
const hud = $('hud'), chat = $('chat'), inp = $('inp');
const ROLE = { research: ['Recherche', '⌕'], browser: ['Browser', '◈'], entry: ['Eintragen', '✎'], system: ['System', '⚙'], team: ['Team', '◎'] };
const STATUS = { queued: ['wartet', 'warn'], running: ['läuft', 'cyan'], done: ['fertig', 'ok'], error: ['Fehler', 'bad'] };
const ACCENT_RGB = { cyan: [61, 240, 255], blue: [90, 160, 255], green: [93, 255, 160], magenta: [255, 106, 213], orange: [255, 179, 71] };
const agents = new Map();
let connected = false;
let perms = { cursor: true, files: true, shell: true, screen: true, clipboard: true, mic: true, media: true, confirmShell: true };
let P = { fx: 'full', accent: 'cyan', voiceAutoSend: false, sounds: false };   // Einstellungen (Quelle: Hauptprozess)
let HK = { toggle: '', look: '', stop: '' }, HKERR = {};
let connStatus = { ics: 0, rss: 0, city: '', github: false, discord: false };

const swarm = new window.Net($('swarmCv'), $('swarmTip'), { mode: 'ring' });
const netg = new window.Net($('netCv'), $('netTip'), { mode: 'force', labels: true });

function escapeHtml(s) { return s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }
function format(text) {
  return escapeHtml(text)
    .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
    .replace(/(https?:\/\/[^\s<)]+)/g, '<a href="$1" target="_blank" rel="noopener">$1</a>')
    .replace(/\n/g, '<br>');
}
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e; };

// ---------- Tabs ----------
const TABS = ['chat', 'net', 'tools', 'models', 'settings'];
let tab = 'chat';
function setTab(t, focusTab) {
  const changed = t !== tab;
  tab = t;
  for (const name of TABS) {
    const on = name === t, btn = document.querySelector(`.tab[data-tab="${name}"]`);
    $('v-' + name).hidden = !on;
    btn.setAttribute('aria-selected', String(on));
    btn.tabIndex = on ? 0 : -1;
    if (on && focusTab) btn.focus();
  }
  closePlus();
  if (t === 'chat') { swarm.start(); inp.focus(); } else swarm.stop();
  if (t === 'net') { netg.start(); showNetView(); } else netg.stop();
  if (t === 'models') requestModels();
  if (changed) { window.FX.dissolve(document.querySelector('.views')); window.FX.blip(520, 40); }
}
document.querySelectorAll('.tab').forEach((b) => { b.onclick = () => setTab(b.dataset.tab); });
$('nav').addEventListener('keydown', (e) => {
  const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key];
  if (!step) return;
  e.preventDefault();
  setTab(TABS[(TABS.indexOf(tab) + step + TABS.length) % TABS.length], true);
});

// ---------- Fenster: Zustand, Controls, Drag ----------
function dockFor(st) { // Menü sitzt auf der Seite des Bildschirmrands, an dem das Fenster klebt (rechter Rand = Menü rechts)
  const s = st.snap || {};
  if (st.max) return 'top';
  if (s.left) return 'left';
  if (s.right) return 'right';
  if (s.bottom) return 'bottom';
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
  if (key && key !== lastSnap) { hud.classList.remove('snapflash'); void hud.offsetWidth; hud.classList.add('snapflash'); window.FX.burst(hud.clientWidth / 2, hud.clientHeight / 2, 10); }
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
  while (chat.children.length > 160) chat.removeChild(chat.firstChild);
  chat.scrollTop = chat.scrollHeight;
  if (kind === 'jarvis' || kind === 'result') { window.FX.glitch(d); window.FX.blip(kind === 'jarvis' ? 880 : 740, 50); }
  if (kind === 'error') window.FX.blip(200, 110);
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

// ---------- Live-Subagent-Netz (mit Sub-Sub-Agenten) ----------
function syncSwarm() {
  const list = [...agents.entries()];
  const busy = list.some(([, a]) => a.status === 'running' || a.status === 'queued');
  const defs = [{
    id: 'main', label: 'Jarvis', r: 9, hub: true, color: connected ? 'cyan' : 'dim', pulse: busy, title: 'Haupt-Agent',
    status: busy ? 'aktiv' : 'bereit', info: list.length ? [`${list.length} Agent${list.length > 1 ? 'en' : ''}`] : [],
  }];
  const links = [];
  for (const [id, a] of list) {
    const [label, icon] = ROLE[a.role] || ['Agent', '•'], [stat, color] = STATUS[a.status] || ['', 'dim'];
    const sub = !!a.parent;
    defs.push({ id, label, r: sub ? 4.2 : a.role === 'team' ? 7 : 5.5, color, pulse: a.status === 'running', title: `${icon} ${sub ? 'Teil-' : ''}${label}`, status: stat, info: [a.goal, a.note] });
    links.push([a.parent && agents.has(a.parent) ? a.parent : 'main', id]);
  }
  swarm.setData(defs, links);
  $('swarm').classList.toggle('idle', list.length === 0);
  hud.classList.toggle('busy', busy);
}
function updateAgent(m) {
  agents.set(m.id, { role: m.role, goal: m.goal, status: m.status, note: m.note, parent: m.parent || null });
  syncSwarm();
  if (m.status === 'done' || m.status === 'error') {
    setTimeout(() => { agents.delete(m.id); syncSwarm(); }, m.status === 'done' ? 25000 : 45000);
  }
}
syncSwarm();

// ---------- Pi-Anfragen mit Antwort ----------
const waiters = {};
function piRequest(type, timeout) {
  return new Promise((resolve) => {
    const t = setTimeout(() => { delete waiters[type]; resolve(null); }, timeout);
    waiters[type] = (m) => { clearTimeout(t); delete waiters[type]; resolve(m); };
    window.jarvis.pi({ type });
  });
}
let reqSeq = 0;
function piCall(tool, args, timeout = 45000) { // Verknüpfung auf dem Pi ausführen
  return new Promise((resolve) => {
    const req = 'r' + (++reqSeq);
    const t = setTimeout(() => { delete waiters[req]; resolve({ ok: false, title: tool, text: 'Der Pi hat nicht rechtzeitig geantwortet. Prüfe die Verbindung (oben „verbunden“?) und versuche es erneut.' }); }, timeout);
    waiters[req] = (m) => { clearTimeout(t); delete waiters[req]; resolve(m); };
    window.jarvis.pi({ type: 'connector_run', req, tool, args }).then((r) => { if (!r || !r.ok) { clearTimeout(t); delete waiters[req]; resolve({ ok: false, title: tool, text: 'Nicht mit dem Pi verbunden. Warte, bis oben „verbunden“ steht, und versuche es erneut.' }); } });
  });
}

// ---------- Netz: System-Scan + "Du" (Wissens-Netz) ----------
let scanned = false, scanning = false, netView = 'sys', profile = null, pcScanning = false;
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
  $('scan').disabled = true; $('scan').classList.add('busy'); window.FX.sweep(true);
  const t0 = performance.now();
  const piP = connected ? piRequest('sysinfo', 7000) : Promise.resolve(null);
  const [pc, pi] = await Promise.all([window.jarvis.scan().catch(() => null), piP]);
  let rtt = null;
  if (pi) rtt = Math.max(1, Math.round((pi.t_recv || performance.now()) - t0 - (pi.proc_ms || 0)));
  const { defs, links } = buildNet(pc, pi, rtt);
  netg.setData(defs, links);
  $('scanMeta').textContent = new Date().toLocaleTimeString('de-DE');
  $('scan').disabled = false; $('scan').classList.remove('busy'); window.FX.sweep(false);
  scanning = false;
}
$('scan').onclick = scan;

// --- Wissens-Netz ("Du") ---
const CATS = { project: ['Projekte', 'cyan', 14], game: ['Spiele', 'violet', 14], app: ['Programme', 'blue', 12], creative: ['Kreativ', 'pink', 8], folder: ['Ordner', 'dim', 6], hardware: ['Hardware', 'warn', 3] };
function buildProfileNet(p) {
  const defs = [{ id: 'me', label: 'Du', r: 13, hub: true, color: 'cyan', title: 'Du', status: `${p.nodes.length} Einträge`, info: [(p.about || '').slice(0, 110)] }], links = [];
  for (const [cat, [name, color, max]] of Object.entries(CATS)) {
    const items = p.nodes.filter((n) => n.cat === cat).sort((a, b) => b.imp - a.imp);
    if (!items.length) continue;
    defs.push({ id: 'c-' + cat, label: name, cat: true, r: 8.5, color, title: name, status: String(items.length), info: [items.slice(0, 4).map((x) => x.label).join(', ')] });
    links.push(['me', 'c-' + cat, { len: 0.17 }]);
    items.slice(0, max).forEach((n) => {
      defs.push({ id: n.id, label: n.label, r: 3.4 + (n.imp / 100) * 2.8, color, title: n.label, status: (n.tags || []).slice(0, 2).join(' · '), info: [n.summary, n.path] });
      links.push(['c-' + cat, n.id, { len: 0.1 }]);
    });
    if (items.length > max) {
      defs.push({ id: 'm-' + cat, label: '', r: 4, color: 'dim', title: `+${items.length - max} weitere`, status: name, info: [items.slice(max, max + 6).map((x) => x.label).join(', ')] });
      links.push(['c-' + cat, 'm-' + cat, { len: 0.1, dash: true }]);
    }
  }
  return { defs, links };
}
function renderAbout() {
  const box = $('aboutBox'); box.textContent = '';
  if (netView !== 'me') { box.hidden = true; return; }
  box.hidden = false;
  if (!profile) {
    box.append(el('b', '', 'Noch kein Wissens-Netz. '),
      document.createTextNode('„PC scannen“ liest nur Datei- und Ordnernamen (nie Inhalte; .env, Schlüssel und Passwörter werden übersprungen). Die Namen gehen zur Auswertung an den Pi und an dein KI-Modell (Groq/NVIDIA …). Das Ergebnis wird nur auf dem Pi gespeichert.'));
    return;
  }
  if (profile.about) box.append(el('b', '', 'Was Jarvis über dich weiß: '), document.createTextNode(profile.about));
  if (profile.facts && profile.facts.length) { const d = el('div'); d.style.marginTop = '4px'; d.textContent = '• ' + profile.facts.slice(0, 6).join('  • '); box.append(d); }
  const m = el('span', 'meta', `Stand ${new Date(profile.updated).toLocaleString('de-DE')} · ${profile.stats && profile.stats.dirs ? profile.stats.dirs.toLocaleString('de-DE') + ' Ordner gelesen' : ''}${profile.ai ? '' : ' · ohne KI-Auswertung'}`);
  box.append(m);
  if (profile.stats && profile.stats.aborted) box.append(el('span', 'warn', `Hinweis: Scan ${profile.stats.aborted}. Für mehr: Settings → PC-Scan → Tiefe „tief“.`));
  for (const w of profile.warnings || []) box.append(el('span', 'warn', '⚠ ' + w));
  const del = el('button', 'del', 'Profil löschen'); del.onclick = () => { window.jarvis.pi({ type: 'profile_clear' }); };
  box.append(del);
}
function showNetView() {
  $('nvSys').setAttribute('aria-pressed', String(netView === 'sys')); $('nvMe').setAttribute('aria-pressed', String(netView === 'me'));
  $('scan').hidden = netView !== 'sys'; $('pcscan').hidden = netView !== 'me';
  netg.labels = netView === 'me' ? 'cats' : true;
  if (netView === 'sys') { $('scanMeta').textContent = ''; if (!scanned) showGhost(); else scan(); }
  else {
    if (connected && !profile) window.jarvis.pi({ type: 'profile_get' });
    if (profile) { const { defs, links } = buildProfileNet(profile); netg.setData(defs, links); }
    else netg.setData([{ id: 'me', label: 'Du', r: 13, hub: true, color: 'dim', title: 'Du', status: 'noch nicht gescannt' }], []);
    $('scanMeta').textContent = '';
  }
  renderAbout();
}
$('nvSys').onclick = () => { netView = 'sys'; showNetView(); };
$('nvMe').onclick = () => { netView = 'me'; showNetView(); };
function setScanBox(text) { $('scanBox').hidden = !text; $('scanTxt').textContent = text || ''; }
$('pcscan').onclick = async () => {
  if (pcScanning) return;
  pcScanning = true; $('pcscan').disabled = true; window.FX.sweep(true); setScanBox('Starte …');
  const r = await window.jarvis.deepScan();
  if (!r.ok) { addMsg('error', 'PC-Scan: ' + r.error); pcScanning = false; $('pcscan').disabled = false; window.FX.sweep(false); setScanBox(''); }
};
$('scanCancel').onclick = () => { window.jarvis.cancelScan(); };
function onScanProg(d) {
  if (d.done && !pcScanning) { setScanBox(''); return; }
  if (d.phase) setScanBox(`${d.phase}${d.dirs ? ` ${d.dirs.toLocaleString('de-DE')} Ordner · ${d.projects} Projekte · ${d.games} Spiele` : ''}`);
}
function onProfile(data) {
  profile = data;
  pcScanning = false; $('pcscan').disabled = false; window.FX.sweep(false); setScanBox('');
  if (data) window.FX.burstAt($('netBox'), 30);
  if (tab === 'net' && netView === 'me') showNetView();
}

// ---------- Tools: Rechte ----------
function applyPerms(p) {
  perms = { ...perms, ...p };
  document.querySelectorAll('.sw[data-perm]').forEach((b) => b.setAttribute('aria-checked', String(!!perms[b.dataset.perm])));
  $('look').disabled = !perms.cursor;
  $('mic').disabled = !perms.mic;
  $('shellTag').textContent = perms.confirmShell ? 'mit Bestätigung' : 'OHNE Bestätigung (Settings)';
}
document.querySelectorAll('.sw[data-perm]').forEach((b) => {
  b.onclick = () => {
    const next = b.getAttribute('aria-checked') !== 'true';
    b.setAttribute('aria-checked', String(next));
    window.jarvis.setPerm(b.dataset.perm, next);
  };
});
window.jarvis.perms().then(applyPerms);

// ---------- Modelle (Haupt-Agent, Sub-Agenten, Cursor-Blick) ----------
const M = { prefs: {}, catalog: {}, vision: {}, rec: {}, keys: {}, defaults: {}, view: {} };
const ROLES3 = ['main', 'agent', 'vision'];
const shortModel = (m) => (m || '').split('/').pop();
function requestModels() { if (connected) window.jarvis.pi({ type: 'models_get' }); }
function renderModels() {
  for (const role of ROLES3) {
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
    const pool = (role === 'vision' ? M.vision : M.catalog)[prov] || [], active = pref && pref.provider === prov;
    const recs = ((M.rec[role] || {})[prov] || []).filter((m) => pool.includes(m) || !pool.length);
    if (M.keys[prov] === false) { add('__none', 'API-Key fehlt (Pi-.env)', { disabled: true, selected: true }); sel.disabled = true; }
    else {
      sel.disabled = !connected;
      if (!active && pref) add('__pick', 'Wählen …', { disabled: true, selected: true });
      add('', 'Standard (.env)', { selected: !pref });
      for (const m of recs) add(m, '★ ' + m, { selected: active && pref.model === m });
      for (const m of pool) if (!recs.includes(m)) add(m, m, { selected: active && pref.model === m });
      if (active && !pool.includes(pref.model)) add(pref.model, pref.model, { selected: true });
    }
    $('cur-' + role).textContent = pref ? shortModel(pref.model) : (M.defaults[role] ? shortModel(M.defaults[role]) : '–');
    $('cur-' + role).classList.toggle('custom', !!pref);
  }
  const vh = $('visionHint');
  if (connected && M.keys.groq === false && M.keys.nvidia_nim === false) vh.textContent = 'Kein Groq- oder NVIDIA-Key auf dem Pi. Trage GROQ_API_KEY oder NVIDIA_NIM_API_KEY in die Pi-.env ein.';
  else vh.textContent = '★ = empfohlen und beim Anbieter gerade verfügbar. Es werden nur Modelle mit Bild-Eingabe gelistet. Klappt der Cursor-Blick nicht, steht der genaue Grund im Chat.';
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

// ---------- Settings ----------
const ONOFF = [];
const SCHEMA = [
  { id: 'sec', title: 'Sicherheit', rows: [
    { k: 'skipShellConfirm', t: 'b', label: 'Shell ohne Bestätigung', sub: 'Skip cmd permissions: PowerShell-Befehle laufen sofort', danger: true },
    { k: 'skipFileConfirm', t: 'b', label: 'Dateien ohne Bestätigung schreiben', sub: 'Jarvis darf Dateien ohne Rückfrage anlegen/überschreiben', danger: true },
    { k: 'blockDangerous', t: 'b', label: 'Gefährliches immer bestätigen', sub: 'format, Systemordner löschen, Herunterfahren … auch bei „ohne Bestätigung“' },
    { k: 'confirmTimeout', t: 'n', label: 'Bestätigung läuft ab nach', min: 15, max: 300, step: 15, unit: ' s' },
  ] },
  { id: 'win', title: 'Fenster', rows: [
    { k: 'alwaysOnTop', t: 'b', label: 'Immer im Vordergrund' },
    { k: 'showInTaskbar', t: 'b', label: 'In der Taskleiste zeigen' },
    { k: 'opacity', t: 'n', label: 'Deckkraft', min: 40, max: 100, step: 5, unit: ' %' },
    { k: 'startHidden', t: 'b', label: 'Versteckt starten', sub: 'Öffnen mit dem Tastenkürzel' },
    { k: 'escHides', t: 'b', label: 'Esc blendet Jarvis aus' },
    { t: 'btn', label: 'Position zurücksetzen', run: () => window.jarvis.resetPosition() },
  ] },
  { id: 'fx', title: 'Effekte', rows: [
    { k: 'fx', t: 'e', label: 'Pixel-Effekte', opts: [['off', 'Aus'], ['subtle', 'Dezent'], ['full', 'Voll']] },
    { k: 'accent', t: 'e', label: 'Akzentfarbe', opts: [['cyan', 'Cyan'], ['blue', 'Blau'], ['green', 'Grün'], ['magenta', 'Magenta'], ['orange', 'Orange']] },
    { k: 'scanlines', t: 'b', label: 'Scanlines (Röhren-Look)' },
    { k: 'sounds', t: 'b', label: 'Kleine Klänge' },
    { k: 'reduceMotion', t: 'b', label: 'Animationen reduzieren', sub: 'Schaltet alle Bewegungen ab' },
  ] },
  { id: 'ai', title: 'KI & Agenten', rows: [
    { k: 'autoLook', t: 'b', label: 'Cursor-Blick automatisch', sub: 'Bei Wörtern wie „hier“, „dort“, „Cursor“' },
    { k: 'replyLength', t: 'e', label: 'Antwortlänge', opts: [['kurz', 'Kurz'], ['normal', 'Normal'], ['ausfuehrlich', 'Ausführlich']] },
    { k: 'team', t: 'b', label: 'Team-Antwort', sub: 'Mehrere Agenten → EINE gemeinsame Antwort' },
    { k: 'facets', t: 'n', label: 'Recherche-Teil-Agenten', min: 1, max: 4, step: 1, sub: '1 = keine Sub-Sub-Agenten' },
    { k: 'maxParallel', t: 'n', label: 'Parallele Agenten', min: 1, max: 10, step: 1 },
    { k: 'maxSteps', t: 'n', label: 'Max. Schritte pro Agent', min: 5, max: 30, step: 1 },
    { k: 'extraLooks', t: 'n', label: 'Extra-Blicke pro Agent', min: 0, max: 5, step: 1 },
    { k: 'autoConnectors', t: 'b', label: 'Verknüpfungen selbst nutzen', sub: 'Jarvis ruft Kalender, Wetter usw. selbst ab' },
    { k: 'useProfile', t: 'b', label: 'Wissens-Netz in Antworten nutzen' },
    { t: 'btn', label: 'Recherche testen', run: () => { addMsg('sys', 'Teste Suchmaschinen …'); window.jarvis.pi({ type: 'diag_search' }); setTab('chat'); } },
  ] },
  { id: 'voice', title: 'Sprache', rows: [
    { k: 'whisperLang', t: 'e', label: 'Sprache der Eingabe', opts: [['de', 'Deutsch'], ['en', 'Englisch'], ['auto', 'Automatisch']] },
    { k: 'voiceAutoSend', t: 'b', label: 'Gesprochenes sofort senden' },
  ] },
  { id: 'scan', title: 'PC-Scan', rows: [
    { k: 'scanDepth', t: 'e', label: 'Tiefe', opts: [['flach', 'Flach (schnell)'], ['normal', 'Normal'], ['tief', 'Tief (langsam)']] },
    { k: 'scanDrives', t: 'e', label: 'Laufwerke', opts: [['all', 'Alle'], ['c', 'Nur C:']] },
    { k: 'scanExclude', t: 'text', label: 'Ordner ausschließen', sub: 'Namensteile, mit Komma getrennt', ph: 'z. B. privat, backup' },
    { k: 'profileAI', t: 'b', label: 'KI wertet den Scan aus', sub: 'Aus = Namen gehen NICHT an ein KI-Modell, Einordnung bleibt einfach' },
    { t: 'btn', label: 'Wissens-Netz löschen', run: () => window.jarvis.pi({ type: 'profile_clear' }) },
  ] },
  { id: 'conn', title: 'Verknüpfungen', conn: true },
  { id: 'keys', title: 'Tastenkürzel', keys: true },
  { id: 'sys', title: 'System', rows: [
    { t: 'btn', label: 'Verbindung neu aufbauen', run: () => window.jarvis.reconnect() },
    { t: 'btn', label: 'Daten-Ordner öffnen', run: () => window.jarvis.openData() },
    { t: 'btn', label: 'Alles zurücksetzen', run: () => { if (confirmReset) { window.jarvis.resetPrefs(); confirmReset = false; } else { confirmReset = true; addMsg('sys', 'Zum Zurücksetzen aller Einstellungen noch einmal klicken.'); setTimeout(() => { confirmReset = false; }, 6000); } } },
  ] },
];
let confirmReset = false;
const CONN_ROWS = [
  { key: 'city', label: 'Standardort (Wetter)', ph: 'z. B. Berlin', secret: false },
  { key: 'ics', label: 'Kalender-Link (ICS)', ph: 'https://… (Google: „Geheime Adresse im iCal-Format“)', secret: true, count: 'ics' },
  { key: 'rss', label: 'RSS-Feeds', ph: 'https://… (mehrere mit Komma)', secret: false, count: 'rss' },
  { key: 'github_token', label: 'GitHub-Token', ph: 'github_pat_… (nur Leserechte)', secret: true, flag: 'github', pw: true },
  { key: 'discord_webhook', label: 'Discord-Webhook', ph: 'https://discord.com/api/webhooks/…', secret: true, flag: 'discord', pw: true },
];
const openGroups = new Set(['sec']);

function ctl(row) {
  const k = row.k, v = P[k];
  if (row.t === 'b') {
    const b = el('button', 'sw'); b.setAttribute('role', 'switch'); b.setAttribute('aria-checked', String(!!v)); b.setAttribute('aria-label', row.label);
    b.onclick = () => window.jarvis.setPref(k, b.getAttribute('aria-checked') !== 'true');
    return b;
  }
  if (row.t === 'n') {
    const w = el('div'); w.style.cssText = 'display:flex;align-items:center;gap:8px';
    const r = el('input'); r.type = 'range'; r.min = row.min; r.max = row.max; r.step = row.step; r.value = v; r.setAttribute('aria-label', row.label);
    const val = el('span', 'val', v + (row.unit || ''));
    r.oninput = () => { val.textContent = r.value + (row.unit || ''); };
    r.onchange = () => window.jarvis.setPref(k, Number(r.value));
    w.append(r, val); return w;
  }
  if (row.t === 'e') {
    const s = el('select'); s.setAttribute('aria-label', row.label);
    for (const [val, text] of row.opts) { const o = el('option', '', text); o.value = val; o.selected = val === v; s.append(o); }
    s.onchange = () => window.jarvis.setPref(k, s.value); return s;
  }
  if (row.t === 'text') {
    const i = el('input'); i.type = 'text'; i.value = v || ''; i.placeholder = row.ph || ''; i.setAttribute('aria-label', row.label);
    i.onchange = () => window.jarvis.setPref(k, i.value); return i;
  }
  const b = el('button', 'btn sm', row.label); b.onclick = row.run; return b;
}
function renderSettings() {
  const body = $('sbody'), top = $('v-settings').scrollTop;
  body.textContent = '';
  for (const g of SCHEMA) {
    const d = el('details', 'sgrp'); d.open = openGroups.has(g.id);
    d.addEventListener('toggle', () => { if (d.open) openGroups.add(g.id); else openGroups.delete(g.id); });
    d.append(el('summary', '', g.title));
    if (g.conn) {
      for (const c of CONN_ROWS) {
        const set = c.count ? connStatus[c.count] > 0 : c.flag ? connStatus[c.flag] : !!connStatus[c.key];
        const row = el('div', 'srow wide'); const lbl = el('div', 'lbl'); lbl.append(el('strong', '', c.label));
        if (c.secret || c.count) lbl.append(el('small', '', set ? (c.count ? `${connStatus[c.count]} gespeichert ✓` : 'gespeichert ✓ (neu eingeben zum Ändern)') : 'nicht verbunden'));
        const i = el('input'); i.type = c.pw ? 'password' : 'text'; i.placeholder = c.ph; i.setAttribute('aria-label', c.label); i.autocomplete = 'off';
        if (c.key === 'city') i.value = connStatus.city || '';
        i.onchange = () => { if (c.key === 'city' || i.value.trim()) window.jarvis.pi({ type: 'connector_set', key: c.key, value: i.value.trim() }); i.value = c.key === 'city' ? i.value : ''; };
        row.append(lbl, i);
        if (set && c.key !== 'city') { const x = el('button', 'btn sm', 'Entfernen'); x.style.alignSelf = 'flex-start'; x.onclick = () => window.jarvis.pi({ type: 'connector_set', key: c.key, value: '' }); row.append(x); }
        d.append(row);
      }
      d.append(el('div', 'hint', 'Zugangsdaten bleiben auf dem Pi (nie im HUD). Kalender per ICS-Link; Google Mail/Drive/Spotify brauchen eine eigene OAuth-App und sind nicht eingebaut.'));
      d.lastChild.style.padding = '0 16px 12px';
    } else if (g.keys) {
      for (const [name, label] of [['toggle', 'Ein-/Ausblenden'], ['look', 'Cursor-Blick'], ['stop', 'Notbremse']]) {
        const row = el('div', 'srow'); const lbl = el('div', 'lbl'); lbl.append(el('strong', '', label));
        if (HKERR[name]) lbl.append(el('small', 'bad', 'Kombination belegt – bitte ändern'));
        const i = el('input'); i.type = 'text'; i.value = HK[name] || ''; i.setAttribute('aria-label', label);
        const msg = el('span', 'bad'); lbl.append(msg);
        i.onchange = async () => { const r = await window.jarvis.setHotkey(name, i.value); msg.textContent = r.ok ? '' : r.error; if (!r.ok) i.value = HK[name]; };
        row.append(lbl, i); d.append(row);
      }
      d.append(el('div', 'hint', 'Format: Control+Alt+J, Shift+F9 …')); d.lastChild.style.padding = '0 16px 12px';
    } else {
      const btns = g.rows.filter((r) => r.t === 'btn');
      for (const row of g.rows.filter((r) => r.t !== 'btn')) {
        const r = el('div', 'srow' + (row.danger ? ' danger' : '')); const lbl = el('div', 'lbl'); lbl.append(el('strong', '', row.label));
        if (row.sub) lbl.append(el('small', '', row.sub));
        r.append(lbl, ctl(row)); d.append(r);
      }
      if (btns.length) { const w = el('div', 'sbtns'); for (const b of btns) w.append(ctl(b)); d.append(w); }
    }
    body.append(d);
  }
  $('v-settings').scrollTop = top;
}
function applyPrefs(d) {
  P = { ...P, ...d.prefs }; HK = d.hotkeys || HK; HKERR = d.hotkeyErrors || {};
  const root = document.documentElement;
  root.dataset.accent = P.accent; root.dataset.scanlines = P.scanlines ? 'on' : 'off'; root.dataset.reduce = P.reduceMotion ? 'on' : 'off';
  window.Net.setAccent(ACCENT_RGB[P.accent] || ACCENT_RGB.cyan);
  window.FX.setAccent(ACCENT_RGB[P.accent] || ACCENT_RGB.cyan); window.FX.setLevel(P.fx, P.reduceMotion); window.FX.setSound(P.sounds);
  renderSettings();
}
window.jarvis.prefs().then(applyPrefs);

// ---------- Anhänge (Chips) ----------
const attachments = [];
function renderChips() {
  const box = $('chips'); box.textContent = ''; box.hidden = attachments.length === 0;
  attachments.forEach((a, i) => {
    const c = el('div', 'chip'); c.append(el('span', '', ({ image: '🖼 ', text: '📄 ', data: '🔗 ', file: '📎 ' }[a.kind] || '') + a.name));
    const x = el('button', '', '×'); x.title = 'Entfernen'; x.setAttribute('aria-label', a.name + ' entfernen'); x.onclick = () => { attachments.splice(i, 1); renderChips(); };
    c.append(x); box.append(c);
  });
}
function addAttachments(items) { for (const a of items || []) { if (attachments.length < 6) attachments.push(a); } renderChips(); window.FX.blip(700, 40); }
async function attachFrom(promise) {
  const r = await promise;
  if (!r.ok) { addMsg('error', r.error); return; }
  addAttachments(r.items);
  for (const n of r.notes || []) addMsg('sys', n);
}
async function piData(tool, args, name) { // Verknüpfung abrufen und als Chip anhängen
  addMsg('sys', `${name} wird abgerufen …`);
  const r = await piCall(tool, args);
  if (!r.ok) { addMsg('error', `${r.title || name}: ${r.text}`); return; }
  addAttachments([{ kind: 'data', name: r.title || name, text: r.text }]);
}
async function piAct(tool, args) { // Aktion sofort ausführen
  const r = await piCall(tool, args);
  addMsg(r.ok ? 'sys' : 'error', r.ok ? `${r.title}: ${r.text}` : `${r.title}: ${r.text}`);
}
async function localAct(a, okText) {
  const r = await window.jarvis.local(a);
  if (!r.ok) addMsg('error', r.output); else if (okText) addMsg('sys', okText);
}
const openUrl = (u) => localAct({ type: 'open_url', url: u });

// ---------- Das "+" ----------
const PLUS = [
  { g: 'Anhängen', items: [
    { i: '📎', b: 'Datei', s: 'Text · Code · Bild', run: () => attachFrom(window.jarvis.attach.files()) },
    { i: '📁', b: 'Ordner', s: 'Inhalt auflisten', run: () => attachFrom(window.jarvis.attach.folder()) },
    { i: '📋', b: 'Zwischenablage', s: 'Text oder Bild', run: () => attachFrom(window.jarvis.attach.clipboard()) },
    { i: '🖥', b: 'Bildschirm', s: 'Screenshot auswerten', run: () => attachFrom(window.jarvis.attach.screen()) },
    { i: '🪟', b: 'Aktives Fenster', s: 'Programm & Titel', run: () => attachFrom(window.jarvis.attach.window()) },
    { i: '🌐', b: 'Webseite', s: 'Adresse lesen', ask: { label: 'Adresse der Webseite', ph: 'https://…' }, run: (v) => piData('web', { url: v }, 'Webseite') },
  ] },
  { g: 'Abrufen', items: [
    { i: '🗓', b: 'Kalender', s: 'heute + 7 Tage', run: () => piData('calendar', { days: 7 }, 'Kalender') },
    { i: '☁', b: 'Wetter', s: 'Ort oder Standardort', ask: { label: 'Ort (leer = Standardort)', ph: 'z. B. Berlin', optional: true }, run: (v) => piData('weather', { place: v }, 'Wetter') },
    { i: '📰', b: 'Schlagzeilen', s: 'RSS-Feeds', run: () => piData('rss', {}, 'Schlagzeilen') },
    { i: '🐙', b: 'GitHub Repos', s: 'zuletzt aktiv', run: () => piData('github', { what: 'repos' }, 'GitHub') },
    { i: '🐛', b: 'GitHub Issues', s: 'mir zugewiesen', run: () => piData('github', { what: 'issues' }, 'GitHub Issues') },
    { i: '📝', b: 'Notizen', s: 'lesen', run: () => piData('notes', {}, 'Notizen') },
    { i: '✅', b: 'To-dos', s: 'offene', run: () => piData('todos', {}, 'To-dos') },
    { i: '🧠', b: 'Mein Profil', s: 'was Jarvis weiß', run: () => piData('profile', { query: '' }, 'Profil') },
    { i: '📡', b: 'Pi-Status', s: 'CPU · Temp · Dienste', run: () => piData('sysinfo', {}, 'Pi-Status') },
    { i: '🕒', b: 'Uhrzeit', s: 'Datum & Zeit', run: () => piData('time', {}, 'Uhrzeit') },
  ] },
  { g: 'Aktionen', items: [
    { i: '✍', b: 'Notiz speichern', s: 'auf dem Pi', ask: { label: 'Notiz', ph: 'Text …' }, run: (v) => piAct('note_add', { text: v }) },
    { i: '➕', b: 'To-do anlegen', s: 'auf dem Pi', ask: { label: 'To-do', ph: 'Text …' }, run: (v) => piAct('todo_add', { text: v }) },
    { i: '⏰', b: 'Erinnerung', s: 'in X Minuten', ask: { label: 'Minuten und Text', ph: 'z. B. 10 Pizza rausholen' }, run: (v) => { const m = v.match(/^(\d+)\s*(.*)$/); if (!m) { addMsg('error', 'Format: Minuten, dann Text – z. B. „10 Pizza rausholen“.'); return; } localAct({ type: 'timer', seconds: Number(m[1]) * 60, text: m[2] || 'Zeit ist um' }, `Erinnerung in ${m[1]} min gesetzt (gilt, solange Jarvis läuft).`); } },
    { i: '💬', b: 'Discord senden', s: 'in deinen Kanal', ask: { label: 'Nachricht', ph: 'Text …' }, run: (v) => piAct('discord', { text: v }) },
    { i: '⏯', b: 'Play / Pause', s: 'Musik', run: () => localAct({ type: 'media', key: 'playpause' }) },
    { i: '⏭', b: 'Nächster Titel', s: 'Musik', run: () => localAct({ type: 'media', key: 'next' }) },
    { i: '⏮', b: 'Vorheriger Titel', s: 'Musik', run: () => localAct({ type: 'media', key: 'prev' }) },
    { i: '🔊', b: 'Lauter', s: 'Lautstärke', run: () => localAct({ type: 'media', key: 'volup' }) },
    { i: '🔉', b: 'Leiser', s: 'Lautstärke', run: () => localAct({ type: 'media', key: 'voldown' }) },
    { i: '🔇', b: 'Stumm', s: 'Ton an/aus', run: () => localAct({ type: 'media', key: 'mute' }) },
    { i: '▶', b: 'YouTube-Suche', s: 'im Browser', ask: { label: 'Suchbegriff', ph: 'Was suchen?' }, run: (v) => openUrl('https://www.youtube.com/results?search_query=' + encodeURIComponent(v)) },
    { i: '🔍', b: 'Google-Suche', s: 'im Browser', ask: { label: 'Suchbegriff', ph: 'Was suchen?' }, run: (v) => openUrl('https://www.google.com/search?q=' + encodeURIComponent(v)) },
  ] },
];
const plus = $('plus');
function closePlus() { plus.hidden = true; $('plusBtn').setAttribute('aria-expanded', 'false'); }
function openPlus() {
  plus.textContent = '';
  for (const g of PLUS) {
    plus.append(el('h4', '', g.g));
    const grid = el('div', 'pgrid');
    for (const it of g.items) {
      const b = el('button', 'pi'); b.setAttribute('role', 'menuitem'); b.append(el('i', '', it.i));
      const t = el('div'); t.append(el('b', '', it.b), el('small', '', it.s)); b.append(t);
      b.onclick = () => (it.ask ? askPlus(it) : (closePlus(), it.run()));
      grid.append(b);
    }
    plus.append(grid);
  }
  plus.hidden = false; $('plusBtn').setAttribute('aria-expanded', 'true');
  plus.querySelector('.pi').focus();
}
function askPlus(it) {
  plus.textContent = '';
  const f = el('div', 'ask'); f.append(el('label', '', it.b + ' – ' + it.ask.label));
  const i = el('input'); i.type = 'text'; i.placeholder = it.ask.ph || ''; i.setAttribute('aria-label', it.ask.label);
  const go = () => { const v = i.value.trim(); if (!v && !it.ask.optional) return; closePlus(); it.run(v); };
  i.onkeydown = (e) => { if (e.key === 'Enter') go(); if (e.key === 'Escape') { e.stopPropagation(); closePlus(); inp.focus(); } };
  const r = el('div', 'r'); const ok = el('button', 'btn sm', 'OK'); ok.onclick = go;
  const back = el('button', 'btn sm', 'Zurück'); back.onclick = openPlus;
  r.append(i, ok, back); f.append(r); plus.append(f); i.focus();
}
$('plusBtn').onclick = () => (plus.hidden ? openPlus() : closePlus());
document.addEventListener('pointerdown', (e) => { if (!plus.hidden && !e.target.closest('#plus, #plusBtn')) closePlus(); });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !plus.hidden) { e.stopPropagation(); closePlus(); inp.focus(); } }, true);

// ---------- Spracheingabe (Mikrofon -> Groq Whisper auf dem Pi) ----------
let rec = null, recChunks = [], recTimer = 0, micBusy = false;
function micError(e) {
  const n = e && e.name;
  if (n === 'NotAllowedError' || n === 'SecurityError') return 'Mikrofon-Zugriff blockiert. Prüfe: (1) Tab Tools → „Mikrofon“ an, (2) Windows → Einstellungen → Datenschutz → Mikrofon → „Desktop-Apps den Zugriff erlauben“ an.';
  if (n === 'NotFoundError' || n === 'OverconstrainedError') return 'Kein Mikrofon gefunden. Schließe eines an oder wähle es in Windows als Standard-Eingabegerät.';
  if (n === 'NotReadableError') return 'Das Mikrofon wird gerade von einem anderen Programm benutzt. Schließe das andere Programm und versuche es erneut.';
  return `Aufnahme nicht möglich (${n || 'Fehler'}). Starte Jarvis neu und prüfe das Mikrofon in Windows.`;
}
async function startRec() {
  if (!connected) { addMsg('error', 'Nicht mit dem Pi verbunden – die Spracherkennung läuft dort. Warte, bis oben „verbunden“ steht.'); return; }
  let stream;
  try { stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } }); }
  catch (e) { addMsg('error', micError(e)); return; }
  const mime = ['audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus'].find((m) => MediaRecorder.isTypeSupported(m)) || '';
  recChunks = []; rec = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
  rec.ondataavailable = (e) => { if (e.data.size) recChunks.push(e.data); };
  rec.onstop = async () => {
    stream.getTracks().forEach((t) => t.stop()); clearTimeout(recTimer);
    $('mic').setAttribute('aria-pressed', 'false');
    const blob = new Blob(recChunks, { type: rec.mimeType || 'audio/webm' }); rec = null;
    if (blob.size < 1500) { addMsg('error', 'Die Aufnahme war zu kurz. Klicke auf das Mikrofon, sprich, und klicke erneut zum Beenden.'); return; }
    micBusy = true; $('mic').classList.add('busy');
    const b64 = await new Promise((res) => { const r = new FileReader(); r.onload = () => res(String(r.result).split(',')[1]); r.readAsDataURL(blob); });
    const ok = await window.jarvis.pi({ type: 'transcribe', audio: b64, mime: blob.type });
    if (!ok || !ok.ok) { micBusy = false; $('mic').classList.remove('busy'); addMsg('error', 'Die Aufnahme konnte nicht zum Pi gesendet werden (Verbindung weg oder zu lang). Versuche eine kürzere Aufnahme.'); }
  };
  rec.start(); $('mic').setAttribute('aria-pressed', 'true'); window.FX.blip(900, 50);
  recTimer = setTimeout(() => { if (rec && rec.state === 'recording') rec.stop(); }, 60000); // max. 60 s
}
$('mic').onclick = () => {
  if (micBusy) return;
  if (rec && rec.state === 'recording') rec.stop(); else startRec();
};
function onTranscript(m) {
  micBusy = false; $('mic').classList.remove('busy');
  if (!m.ok) { addMsg('error', m.text); return; }
  inp.value = (inp.value ? inp.value + ' ' : '') + m.text; inp.focus();
  if (P.voiceAutoSend) send();
}

// ---------- Ereignisse vom Hauptprozess ----------
let confirmTimer = 0;
function hideConfirm() { clearInterval(confirmTimer); $('modal').hidden = true; }
window.jarvis.on((event, data) => {
  if (event === 'conn') {
    connected = data.ok;
    $('conn').textContent = data.ok ? 'verbunden' : 'getrennt';
    $('conn').className = 'conn ' + (data.ok ? 'on' : 'off');
    hud.classList.toggle('offline', !data.ok);
    syncSwarm();
    if (data.ok && tab === 'models') requestModels(); else renderModels();
    if (data.ok && tab === 'net' && netView === 'me' && !profile) window.jarvis.pi({ type: 'profile_get' });
  } else if (event === 'win') {
    applyWin(data);
  } else if (event === 'perms') {
    applyPerms(data);
  } else if (event === 'prefs') {
    applyPrefs(data);
  } else if (event === 'scanprog') {
    onScanProg(data);
  } else if (event === 'look') {
    $('look').setAttribute('aria-pressed', String(data.armed));
    $('lookflag').hidden = !data.armed;
  } else if (event === 'focus') {
    setTab('chat');
  } else if (event === 'confirm') {
    $('modalTitle').textContent = data.kind === 'file' ? 'Jarvis will diese Datei schreiben:' : 'Jarvis will diesen PowerShell-Befehl ausführen:';
    $('modalCmd').textContent = data.command;
    $('modalWarn').hidden = !data.danger; document.querySelector('#modal .card').classList.toggle('danger', !!data.danger);
    $('modal').hidden = false; $('modal').dataset.id = data.id; $('deny').focus();
    let left = data.seconds || 60; $('modalCd').textContent = `${left} s`; clearInterval(confirmTimer);
    confirmTimer = setInterval(() => { left -= 1; $('modalCd').textContent = left > 0 ? `${left} s` : ''; if (left <= 0) clearInterval(confirmTimer); }, 1000);
    window.FX.blip(330, 90);
  } else if (event === 'confirm-expired') {
    if ($('modal').dataset.id === data.id) { hideConfirm(); addMsg('sys', 'Bestätigung abgelaufen – Befehl wurde nicht ausgeführt.'); }
  } else if (event === 'server') {
    const m = data;
    if (m.type === 'hello') addMsg('sys', m.text);
    else if (m.type === 'reply') addMsg('jarvis', m.text);
    else if (m.type === 'status') addMsg('sys', m.text);
    else if (m.type === 'error') addMsg('error', m.text);
    else if (m.type === 'agent') updateAgent(m);
    else if (m.type === 'result') addMsg('result', m.text, `${(ROLE[m.role] || ['Agent'])[0]} fertig`);
    else if (m.type === 'sysinfo') { if (waiters.sysinfo) waiters.sysinfo({ ...m.data, t_recv: performance.now() }); }
    else if (m.type === 'connector_result') { if (waiters[m.req]) waiters[m.req](m); }
    else if (m.type === 'transcript') onTranscript(m);
    else if (m.type === 'profile') onProfile(m.data);
    else if (m.type === 'profile_progress') { if (m.error) { pcScanning = false; $('pcscan').disabled = false; window.FX.sweep(false); setScanBox(''); } else if (m.text) setScanBox(m.text); }
    else if (m.type === 'settings') { connStatus = m.connectors || connStatus; if (tab === 'settings') renderSettings(); }
    else if (m.type === 'models') { M.prefs = m.prefs || {}; M.catalog = m.catalog || {}; M.vision = m.vision || {}; M.rec = m.recommended || {}; M.keys = m.keys || {}; M.defaults = m.defaults || {}; renderModels(); }
  }
});

// ---------- Eingabe ----------
async function send() {
  let text = inp.value.trim();
  if (!text && !attachments.length) return;
  if (!text) text = 'Sieh dir den Anhang an und fasse ihn kurz zusammen.';
  const atts = attachments.splice(0); renderChips(); closePlus();
  inp.value = '';
  addMsg('user', text + (atts.length ? `\n[Anhang: ${atts.map((a) => a.name).join(', ')}]` : ''));
  window.FX.burstAt($('send'), 12); window.FX.blip(620, 40);
  const r = await window.jarvis.send(text, atts);
  if (!r.ok) addMsg('error', r.error || 'Senden fehlgeschlagen.');
  else if (r.usedScreen) addMsg('sys', 'Cursor-Blick mitgesendet (1 kleiner Screenshot).');
}
$('send').onclick = send;
inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') send(); if (e.key === 'Escape') window.jarvis.hide(); });
$('look').onclick = () => window.jarvis.toggleLook();
$('stop').onclick = () => window.jarvis.stop();
function answer(ok) { window.jarvis.confirm($('modal').dataset.id, ok); hideConfirm(); if (tab === 'chat') inp.focus(); }
$('allow').onclick = () => answer(true);
$('deny').onclick = () => answer(false);
renderModels();
renderSettings();
setTab('chat');
