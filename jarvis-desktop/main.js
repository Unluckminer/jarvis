const { app, BrowserWindow, globalShortcut, ipcMain, screen, desktopCapturer, clipboard, shell } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { exec, execFile } = require('child_process');
const WebSocket = require('ws');
const { SCAN_PS } = require('./scan-script');

// ---------- Maus/Tastatur (optional, native) ----------
let nut = null;
try {
  nut = require('@nut-tree-fork/nut-js');
  nut.keyboard.config.autoDelayMs = 15;
  nut.mouse.config.autoDelayMs = 15;
} catch (e) {
  console.warn('[jarvis] nut-js nicht verfügbar – Maus/Tastatur-Steuerung deaktiviert:', e.message);
}

// ---------- Konfiguration ----------
function loadConfig() {
  const defaults = {
    server: 'ws://127.0.0.1:8765/ws', token: '', hotkey: 'Control+Alt+Space', lookHotkey: 'Control+Alt+C',
    stopHotkey: 'Control+Alt+K', corner: 'bottom-right', confirmShell: true, autoScreenDetect: true,
  };
  for (const f of ['config.json', 'config.example.json']) {
    try { return { ...defaults, ...JSON.parse(fs.readFileSync(path.join(__dirname, f), 'utf8')) }; } catch { /* nächste */ }
  }
  return defaults;
}
const cfg = loadConfig();

// Nur bei diesen Hinweisen im Befehl wird (ohne Toggle) automatisch EIN kleiner Screenshot gemacht.
const SCREEN_HINT = /(\bhier\b|\bdort\b|\bda (drauf|rauf|unten|oben)\b|\bdas da\b|cursor|\bmaus\b|bildschirm|siehst du|was ist das\b|klick(e)? (hier|da|das|darauf))/i;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

// ---------- Rechte (Tab "Tools"), bleiben zwischen Starts erhalten ----------
const perms = { cursor: true, files: true, shell: true };
const settingsFile = () => path.join(app.getPath('userData'), 'settings.json');
function loadSettings() {
  try {
    const saved = JSON.parse(fs.readFileSync(settingsFile(), 'utf8')).perms || {};
    for (const k of Object.keys(perms)) if (typeof saved[k] === 'boolean') perms[k] = saved[k];
  } catch { /* erster Start */ }
}
function saveSettings() {
  try { fs.mkdirSync(path.dirname(settingsFile()), { recursive: true }); fs.writeFileSync(settingsFile(), JSON.stringify({ perms })); }
  catch (e) { console.warn('Einstellungen nicht gespeichert:', e.message); }
}
const permsPayload = () => ({ ...perms, confirmShell: cfg.confirmShell !== false });
const DENIED = (what) => ({ ok: false, output: `${what} ist in Jarvis ausgeschaltet (Tab Tools).` });

// ---------- Fenster-Zustand ----------
const WIN_W = 440, WIN_H = 660, MARGIN = 16;
const SNAP = 24; // magnetischer Fangbereich in px
let size = { w: WIN_W, h: WIN_H };
let maximized = false;
let normalBounds = null;
let drag = null;
let win = null;
let ws = null;
let wsReady = false;
let lookArmed = false;
let lastCursor = { x: 0, y: 0 };

const ui = (event, data) => { if (win && !win.isDestroyed()) win.webContents.send('ui', event, data); };

// ---------- Fenster ----------
function createWindow() {
  const wa = screen.getPrimaryDisplay().workArea;
  const x = cfg.corner.includes('right') ? wa.x + wa.width - WIN_W - MARGIN : wa.x + MARGIN;
  const y = cfg.corner.includes('bottom') ? wa.y + wa.height - WIN_H - MARGIN : wa.y + MARGIN;
  win = new BrowserWindow({
    width: WIN_W, height: WIN_H, x, y, frame: false, transparent: true, alwaysOnTop: true, skipTaskbar: true,
    resizable: false, hasShadow: false, show: false,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true },
  });
  win.setAlwaysOnTop(true, 'screen-saver');
  win.setMenuBarVisibility(false);
  win.loadFile('index.html');
  win.once('ready-to-show', () => win.show());
  win.webContents.on('did-finish-load', () => { ui('conn', { ok: wsReady }); ui('perms', permsPayload()); pushState(); });
  win.on('restore', () => { win.setSkipTaskbar(true); pushState(); }); // Taskbar-Button nur solange minimiert
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e) => e.preventDefault());
}

// ---------- Magnetisches Einrasten, Maximieren, Dock-Zustand ----------
const neighborCache = new Map();
function hasNeighbor(d, side) {
  const key = d.id + side;
  if (neighborCache.has(key)) return neighborCache.get(key);
  const b = d.bounds;
  const probe = {
    left: { x: b.x - 2, y: b.y + b.height / 2 }, right: { x: b.x + b.width + 2, y: b.y + b.height / 2 },
    top: { x: b.x + b.width / 2, y: b.y - 2 }, bottom: { x: b.x + b.width / 2, y: b.y + b.height + 2 },
  }[side];
  const res = screen.getAllDisplays().some((o) => o.id !== d.id && probe.x >= o.bounds.x && probe.x < o.bounds.x + o.bounds.width
    && probe.y >= o.bounds.y && probe.y < o.bounds.y + o.bounds.height);
  neighborCache.set(key, res);
  return res;
}

// Rastet an Außenkanten des Arbeitsbereichs ein (Kanten zu Nachbar-Monitoren bleiben frei).
function magnet(x, y, d) {
  const wa = d.workArea, snap = {};
  if (!hasNeighbor(d, 'left') && x < wa.x + SNAP) { x = wa.x; snap.left = true; }
  else if (!hasNeighbor(d, 'right') && x + size.w > wa.x + wa.width - SNAP) { x = wa.x + wa.width - size.w; snap.right = true; }
  if (!hasNeighbor(d, 'top') && y < wa.y + SNAP) { y = wa.y; snap.top = true; }
  else if (!hasNeighbor(d, 'bottom') && y + size.h > wa.y + wa.height - SNAP) { y = wa.y + wa.height - size.h; snap.bottom = true; }
  return { x: Math.round(x), y: Math.round(y), snap };
}
function snapOf(b) {
  const d = screen.getDisplayMatching(b), wa = d.workArea, t = 2;
  return {
    left: Math.abs(b.x - wa.x) <= t && !hasNeighbor(d, 'left'),
    right: Math.abs(b.x + b.width - (wa.x + wa.width)) <= t && !hasNeighbor(d, 'right'),
    top: Math.abs(b.y - wa.y) <= t && !hasNeighbor(d, 'top'),
    bottom: Math.abs(b.y + b.height - (wa.y + wa.height)) <= t && !hasNeighbor(d, 'bottom'),
  };
}
function pushState() {
  if (!win || win.isDestroyed()) return;
  ui('win', { max: maximized, snap: maximized ? {} : snapOf(win.getBounds()) });
}

// anchor: beim Herausziehen aus dem Maximiert-Zustand bleibt der Cursor proportional an derselben Stelle.
function setMax(on, anchor) {
  if (on === maximized || !win) return;
  if (on) {
    normalBounds = win.getBounds();
    const wa = screen.getDisplayMatching(normalBounds).workArea;
    maximized = true;
    win.setBounds(wa);
    // Oberfläche (inkl. Menü) wächst mit der Fenstergröße mit
    win.webContents.setZoomFactor(clamp(Math.min(wa.width / 1100, wa.height / 760), 1, 1.5));
  } else {
    maximized = false;
    win.webContents.setZoomFactor(1);
    const nb = normalBounds || win.getBounds();
    let x = nb.x, y = nb.y;
    if (anchor) { x = anchor.x - size.w * anchor.ratio; y = anchor.y - 18; }
    const wa = screen.getDisplayNearestPoint(anchor || { x: x + size.w / 2, y: y + size.h / 2 }).workArea;
    x = clamp(x, wa.x, Math.max(wa.x, wa.x + wa.width - size.w));
    y = clamp(y, wa.y, Math.max(wa.y, wa.y + wa.height - size.h));
    win.setBounds({ x: Math.round(x), y: Math.round(y), width: size.w, height: size.h });
  }
  pushState();
}

function dragTick() {
  if (!drag || !win || win.isDestroyed()) return endDrag();
  const p = screen.getCursorScreenPoint();
  const m = magnet(p.x - drag.dx, p.y - drag.dy, screen.getDisplayNearestPoint(p));
  const pos = m.x + ',' + m.y;
  if (pos !== drag.pos) { win.setBounds({ x: m.x, y: m.y, width: size.w, height: size.h }); drag.pos = pos; }
  const sk = JSON.stringify(m.snap);
  if (sk !== drag.snap) { drag.snap = sk; ui('win', { max: false, snap: m.snap }); }
}
function endDrag() {
  if (!drag) return;
  clearInterval(drag.timer); drag = null;
  pushState();
}
ipcMain.on('drag-start', () => {
  if (!win || drag) return;
  const cur = screen.getCursorScreenPoint();
  if (maximized) { // Herausziehen = Wiederherstellen (wie bei Windows)
    const b = win.getBounds();
    setMax(false, { x: cur.x, y: cur.y, ratio: clamp((cur.x - b.x) / b.width, 0, 1) });
  }
  const b = win.getBounds();
  drag = { dx: cur.x - b.x, dy: cur.y - b.y, pos: '', snap: '' };
  drag.timer = setInterval(dragTick, 8);
});
ipcMain.on('drag-end', endDrag);
ipcMain.on('win-min', () => { if (win) { win.setSkipTaskbar(false); win.minimize(); } });
ipcMain.on('win-max', () => setMax(!maximized));
ipcMain.on('win-close', () => app.quit());

function toggleWindow() {
  if (win.isMinimized()) { win.restore(); win.focus(); ui('focus'); return; }
  if (win.isVisible()) { win.hide(); return; }
  win.show(); win.focus(); ui('focus');
}

// ---------- Lokales Cursor-Tracking (sendet NICHTS) ----------
function startCursorTracking() {
  setInterval(() => {
    if (!perms.cursor) return;
    const p = screen.getCursorScreenPoint();
    if (win && win.isVisible()) {
      const b = win.getBounds();
      if (p.x >= b.x && p.x <= b.x + b.width && p.y >= b.y && p.y <= b.y + b.height) return; // Cursor im HUD ignorieren
    }
    lastCursor = p;
  }, 200);
}

async function captureAroundCursor(pt) {
  const wasVisible = win && win.isVisible();
  if (wasVisible) { win.setOpacity(0); await sleep(130); } // HUD kurz ausblenden
  try {
    const disp = screen.getDisplayNearestPoint(pt);
    const sf = disp.scaleFactor;
    const full = { width: Math.round(disp.size.width * sf), height: Math.round(disp.size.height * sf) };
    const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: full });
    const src = sources.find((s) => String(s.display_id) === String(disp.id)) || sources[0];
    const img = src.thumbnail;
    const { width: iw, height: ih } = img.getSize();
    const cx = Math.round((pt.x - disp.bounds.x) * sf);
    const cy = Math.round((pt.y - disp.bounds.y) * sf);
    const cw = Math.min(800, iw), ch = Math.min(500, ih);
    const x = Math.max(0, Math.min(iw - cw, Math.round(cx - cw / 2)));
    const y = Math.max(0, Math.min(ih - ch, Math.round(cy - ch / 2)));
    const crop = img.crop({ x, y, width: cw, height: ch });
    return { image: crop.toJPEG(70).toString('base64'), cursor: { x: pt.x, y: pt.y } };
  } finally {
    if (wasVisible) win.setOpacity(1);
  }
}

// ---------- Verbindung zum Pi ----------
function connect() {
  const url = `${cfg.server}?token=${encodeURIComponent(cfg.token)}`;
  ws = new WebSocket(url, { maxPayload: 32 * 1024 * 1024 });
  ws.on('open', () => { wsReady = true; ui('conn', { ok: true }); });
  ws.on('message', (raw) => {
    let msg; try { msg = JSON.parse(raw.toString()); } catch { return; }
    if (msg.type === 'action') {
      execAction(msg.action).then((res) =>
        ws.readyState === WebSocket.OPEN && ws.send(JSON.stringify({ type: 'action_result', req_id: msg.req_id, ...res })));
    } else {
      ui('server', msg);
    }
  });
  ws.on('close', () => { wsReady = false; ui('conn', { ok: false }); setTimeout(connect, 3000); });
  ws.on('error', () => { /* close folgt */ });
}
setInterval(() => { if (wsReady) ws.ping(); }, 20000);

// ---------- Aktionen auf dem Laptop ----------
const confirms = new Map();
function askConfirm(command, kind = 'shell') {
  return new Promise((resolve) => {
    const id = Math.random().toString(36).slice(2);
    confirms.set(id, resolve);
    if (win.isMinimized()) win.restore();
    if (!win.isVisible()) win.show();
    ui('confirm', { id, command, kind });
    setTimeout(() => { if (confirms.has(id)) { confirms.delete(id); resolve(false); } }, 60000);
  });
}
ipcMain.on('confirm-response', (_e, { id, ok }) => {
  const r = confirms.get(id);
  if (r) { confirms.delete(id); r(!!ok); }
});

function pick(...names) { for (const n of names) if (nut.Key[n] !== undefined) return nut.Key[n]; throw new Error('Taste nicht verfügbar'); }
function toKey(name) {
  const n = String(name).toLowerCase();
  const map = {
    ctrl: ['LeftControl'], control: ['LeftControl'], alt: ['LeftAlt'], shift: ['LeftShift'],
    win: ['LeftWin', 'LeftSuper', 'LeftMeta'], super: ['LeftWin', 'LeftSuper', 'LeftMeta'],
    enter: ['Enter'], return: ['Enter'], tab: ['Tab'], esc: ['Escape'], escape: ['Escape'], space: ['Space'],
    backspace: ['Backspace'], delete: ['Delete'], up: ['Up'], down: ['Down'], left: ['Left'], right: ['Right'],
    home: ['Home'], end: ['End'], pageup: ['PageUp'], pagedown: ['PageDown'],
  };
  if (map[n]) return pick(...map[n]);
  if (/^f([1-9]|1[0-2])$/.test(n)) return pick(n.toUpperCase());
  if (/^[a-z]$/.test(n)) return pick(n.toUpperCase());
  if (/^[0-9]$/.test(n)) return pick('Num' + n);
  throw new Error('Unbekannte Taste: ' + name);
}

const userPath = (p) => path.resolve(String(p || '').replace(/^~(?=$|[\\/])/, os.homedir()));

function runShell(command, shellName) {
  return new Promise((resolve) => {
    exec(command, { shell: shellName, timeout: 30000, windowsHide: true, maxBuffer: 1024 * 1024 }, (err, stdout, stderr) => {
      const out = `${stdout || ''}${stderr || ''}`.trim().slice(0, 800);
      resolve(err ? { ok: false, output: out || err.message } : { ok: true, output: out || 'ok' });
    });
  });
}

async function execAction(a) {
  try {
    switch (a.type) {
      case 'open_app': {
        const name = String(a.name || '').replace(/["&|<>^%\r\n]/g, '');
        if (!name) return { ok: false, output: 'Kein Programmname' };
        return await runShell(`start "" "${name}"`, 'cmd.exe');
      }
      case 'open_url': {
        if (!/^https?:\/\//i.test(a.url || '')) return { ok: false, output: 'Nur http(s)-URLs erlaubt' };
        await shell.openExternal(a.url);
        return { ok: true, output: 'geöffnet' };
      }
      case 'run_command': {
        if (!perms.shell) return DENIED('Shell-Zugriff');
        if (cfg.confirmShell && !(await askConfirm(String(a.command)))) return { ok: false, output: 'Vom Nutzer abgelehnt' };
        return await runShell(String(a.command), 'powershell.exe');
      }
      case 'wait':
        await sleep(Math.min(10, Number(a.seconds) || 1) * 1000);
        return { ok: true, output: 'gewartet' };
      case 'list_dir': {
        if (!perms.files) return DENIED('Dateizugriff');
        const items = fs.readdirSync(userPath(a.path || '~'), { withFileTypes: true }).slice(0, 60)
          .map((d) => (d.isDirectory() ? '[D] ' : '    ') + d.name);
        return { ok: true, output: items.join('\n') || '(leer)' };
      }
      case 'read_file': {
        if (!perms.files) return DENIED('Dateizugriff');
        const p = userPath(a.path);
        const st = fs.statSync(p);
        if (!st.isFile() || st.size > 2 * 1024 * 1024) return { ok: false, output: 'Keine Datei oder größer als 2 MB' };
        return { ok: true, output: fs.readFileSync(p, 'utf8').slice(0, 1200) };
      }
      case 'write_file': {
        if (!perms.files) return DENIED('Dateizugriff');
        const p = userPath(a.path), text = String(a.text ?? '');
        if (!(await askConfirm(`${p}\n\n${text.slice(0, 400)}${text.length > 400 ? ' …' : ''}`, 'file'))) return { ok: false, output: 'Vom Nutzer abgelehnt' };
        fs.mkdirSync(path.dirname(p), { recursive: true });
        fs.writeFileSync(p, text, 'utf8');
        return { ok: true, output: 'geschrieben' };
      }
      case 'look': {
        if (!perms.cursor) return DENIED('Cursor-Tracking');
        const shot = await captureAroundCursor(screen.getCursorScreenPoint());
        return { ok: true, output: 'screenshot', ...shot };
      }
    }
    if (!nut) return { ok: false, output: 'Maus/Tastatur-Steuerung nicht installiert (nut-js fehlt)' };
    switch (a.type) {
      case 'type_text': {
        const old = clipboard.readText();
        clipboard.writeText(String(a.text ?? ''));
        const keys = [toKey('ctrl'), toKey('v')];
        await nut.keyboard.pressKey(...keys); await nut.keyboard.releaseKey(...keys);
        setTimeout(() => clipboard.writeText(old), 400);
        return { ok: true, output: 'getippt' };
      }
      case 'hotkey': {
        const keys = (a.keys || []).map(toKey);
        await nut.keyboard.pressKey(...keys); await nut.keyboard.releaseKey(...keys);
        return { ok: true, output: 'gedrückt' };
      }
      case 'click': {
        if (a.x !== undefined && a.y !== undefined) {
          const p = screen.dipToScreenPoint({ x: Math.round(a.x), y: Math.round(a.y) });
          await nut.mouse.setPosition(new nut.Point(p.x, p.y));
        }
        const btn = a.button === 'right' ? nut.Button.RIGHT : nut.Button.LEFT;
        if (a.double) await nut.mouse.doubleClick(btn); else await nut.mouse.click(btn);
        return { ok: true, output: 'geklickt' };
      }
      case 'scroll': {
        const n = Number(a.amount) || 0;
        if (n > 0) await nut.mouse.scrollUp(n); else await nut.mouse.scrollDown(-n);
        return { ok: true, output: 'gescrollt' };
      }
      default:
        return { ok: false, output: 'Unbekannte Aktion: ' + a.type };
    }
  } catch (e) {
    return { ok: false, output: String(e.message || e).slice(0, 300) };
  }
}

// ---------- Netz-Scan (einmalig, nur lokal) ----------
async function cpuUsage() {
  const a = os.cpus(); await sleep(250); const b = os.cpus();
  let idle = 0, total = 0;
  b.forEach((c, i) => {
    idle += c.times.idle - a[i].times.idle;
    total += Object.keys(c.times).reduce((sum, k) => sum + c.times[k] - a[i].times[k], 0);
  });
  return total ? Math.round(100 * (1 - idle / total)) : 0;
}
function psScan() {
  return new Promise((resolve) => {
    if (process.platform !== 'win32') return resolve({});
    const enc = Buffer.from(SCAN_PS.replace('__SELF__', String(process.pid)), 'utf16le').toString('base64');
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', enc],
      { timeout: 12000, windowsHide: true, maxBuffer: 1024 * 1024 }, (_err, stdout) => {
        try { resolve(JSON.parse(String(stdout).trim().split(/\r?\n/).pop())); } catch { resolve({}); }
      });
  });
}
ipcMain.handle('scan', async () => {
  const [cpu, ps] = await Promise.all([cpuUsage(), psScan()]);
  const cpus = os.cpus();
  return {
    host: os.hostname(), os: `${os.type()} ${os.release()}`, cores: cpus.length, cpu,
    ramUsed: os.totalmem() - os.freemem(), ramTotal: os.totalmem(), uptime: os.uptime(),
    win: ps.win || null, tailscale: ps.tailscale || null, ports: [].concat(ps.ports || []),
    cursor: perms.cursor ? { x: lastCursor.x, y: lastCursor.y } : null, displays: screen.getAllDisplays().length,
  };
});

// ---------- IPC vom HUD ----------
ipcMain.handle('command', async (_e, text) => {
  if (!wsReady) return { ok: false, error: 'Nicht mit dem Pi verbunden.' };
  let screenshot = null;
  const want = perms.cursor && (lookArmed || (cfg.autoScreenDetect !== false && SCREEN_HINT.test(text)));
  if (want) {
    try { screenshot = await captureAroundCursor(lastCursor); } catch (e) { console.warn('Screenshot fehlgeschlagen', e.message); }
  }
  lookArmed = false; ui('look', { armed: false });
  ws.send(JSON.stringify({ type: 'command', text, screen: screenshot }));
  return { ok: true, usedScreen: !!screenshot };
});
ipcMain.handle('toggle-look', () => {
  if (!perms.cursor) { lookArmed = false; ui('look', { armed: false }); return false; }
  lookArmed = !lookArmed; ui('look', { armed: lookArmed }); return lookArmed;
});
ipcMain.handle('stop', () => { if (wsReady) ws.send(JSON.stringify({ type: 'stop' })); });
ipcMain.on('hide', () => win.hide());

// Rechte (Tools-Tab)
ipcMain.handle('perms-get', () => permsPayload());
ipcMain.handle('perm-set', (_e, { key, value }) => {
  if (!(key in perms)) return permsPayload();
  perms[key] = !!value;
  if (key === 'cursor' && !perms.cursor) { lookArmed = false; ui('look', { armed: false }); }
  saveSettings();
  ui('perms', permsPayload());
  return permsPayload();
});

// Nur diese Nachrichten dürfen vom HUD an den Pi (Scan + Modellwahl)
ipcMain.handle('pi', (_e, msg) => {
  if (!wsReady || !msg) return { ok: false };
  if (msg.type === 'sysinfo' || msg.type === 'models_get') ws.send(JSON.stringify({ type: msg.type }));
  else if (msg.type === 'models_set') {
    ws.send(JSON.stringify({ type: 'models_set', role: String(msg.role), provider: String(msg.provider), model: String(msg.model || '') }));
  } else return { ok: false };
  return { ok: true };
});

// ---------- Start ----------
// ---------- Start ----------
if (!app.requestSingleInstanceLock()) app.quit();
app.whenReady().then(() => {
  // NUR DIESE 3 ZEILEN NEU HINZUFÜGEN (und oben unter hasNeighbor löschen):
  screen.on('display-added', () => neighborCache.clear());
  screen.on('display-removed', () => neighborCache.clear());
  screen.on('display-metrics-changed', () => neighborCache.clear());

  // ALLES HIERUNTER BLEIBT GENAU SO WIE ES WAR:
  loadSettings();
  createWindow();
  startCursorTracking();
  connect();
  globalShortcut.register(cfg.hotkey, toggleWindow);
  globalShortcut.register(cfg.lookHotkey, () => {
    lookArmed = perms.cursor && !lookArmed; ui('look', { armed: lookArmed });
  });
  globalShortcut.register(cfg.stopHotkey, () => { if (wsReady) ws.send(JSON.stringify({ type: 'stop' })); });
});
app.on('will-quit', () => globalShortcut.unregisterAll());
app.on('window-all-closed', () => app.quit());
