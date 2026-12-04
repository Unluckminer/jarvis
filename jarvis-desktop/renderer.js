const $ = (id) => document.getElementById(id);
const hud = $('hud'), chat = $('chat'), inp = $('inp');
const ROLE = { research: ['Recherche', '⌕'], browser: ['Browser', '◈'], entry: ['Eintragen', '✎'], system: ['System', '⚙'] };
const agents = new Map();

function escapeHtml(s) { return s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }
function format(text) {
  return escapeHtml(text)
    .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
    .replace(/(https?:\/\/[^\s<)]+)/g, '<a href="$1" target="_blank" rel="noopener">$1</a>')
    .replace(/\n/g, '<br>');
}
function addMsg(kind, text, tag) {
  const d = document.createElement('div');
  d.className = `msg ${kind} enter`;
  d.innerHTML = (tag ? `<span class="tag">${escapeHtml(tag)}</span>` : '') + format(text);
  chat.appendChild(d);
  chat.scrollTop = chat.scrollHeight;
}

// ---------- Agenten-Badges ----------
function renderAgents() {
  const list = $('agentList');
  list.innerHTML = '';
  for (const [id, a] of agents) {
    const [label, icon] = ROLE[a.role] || ['Agent', '•'];
    const el = document.createElement('div');
    el.className = `badge ${a.status}`;
    el.innerHTML = `<span class="dot"></span><span class="name"><em>${icon}</em>${escapeHtml(label)}: ${escapeHtml(a.goal)}</span><span class="note">${escapeHtml(a.note || '')}</span>`;
    list.appendChild(el);
  }
  $('agents').hidden = agents.size === 0;
  const busy = [...agents.values()].some((a) => a.status === 'running' || a.status === 'queued');
  hud.classList.toggle('busy', busy);
}
function updateAgent(m) {
  agents.set(m.id, { role: m.role, goal: m.goal, status: m.status, note: m.note });
  renderAgents();
  if (m.status === 'done' || m.status === 'error') {
    setTimeout(() => { agents.delete(m.id); renderAgents(); }, m.status === 'done' ? 25000 : 45000);
  }
}

// ---------- Ereignisse vom Hauptprozess ----------
window.jarvis.on((event, data) => {
  if (event === 'conn') {
    $('conn').textContent = data.ok ? 'verbunden' : 'getrennt';
    $('conn').className = 'conn ' + (data.ok ? 'on' : 'off');
    hud.classList.toggle('offline', !data.ok);
  } else if (event === 'look') {
    $('look').setAttribute('aria-pressed', String(data.armed));
    $('lookflag').hidden = !data.armed;
  } else if (event === 'focus') {
    inp.focus();
  } else if (event === 'confirm') {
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
$('hide').onclick = () => window.jarvis.hide();
function answer(ok) { window.jarvis.confirm($('modal').dataset.id, ok); $('modal').hidden = true; inp.focus(); }
$('allow').onclick = () => answer(true);
$('deny').onclick = () => answer(false);
inp.focus();
