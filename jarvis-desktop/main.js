// VORHER:
// const { app, BrowserWindow, globalShortcut, ipcMain, screen, desktopCapturer, clipboard, shell, dialog, nativeImage, Notification, session } = require('electron');

// NACHHER:
const { app, BrowserWindow, globalShortcut, ipcMain, desktopCapturer, clipboard, shell, dialog, nativeImage, Notification, session } = require('electron');
let screen = null;
const path = require('path');
const fs = require('fs');
const os = require('os');
const { exec, execFile } = require('child_process');
const WebSocket = require('ws');
const { SCAN_PS, APPS_PS } = require('./scan-script');
const { deepScan } = require('./scan-fs');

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

// ---------- Rechte (Tab "Tools") + Einstellungen (Tab "Settings"), bleiben zwischen Starts erhalten ----------
const perms = { cursor: true, files: true, shell: true, screen: true, clipboard: true, mic: true, media: true };

// [Typ, Standard, min/max oder erlaubte Werte]
const PREF_SPEC = {
  skipShellConfirm: ['b', cfg.confirmShell === false], skipFileConfirm: ['b', false], blockDangerous: ['b', true], confirmTimeout: ['n', 60, 15, 300],
  alwaysOnTop: ['b', true], showInTaskbar: ['b', false], opacity: ['n', 100, 40, 100], startHidden: ['b', false], escHides: ['b', true],
  fx: ['e', 'full', ['off', 'subtle', 'full']], scanlines: ['b', false], reduceMotion: ['b', false], sounds: ['b', false],
  accent: ['e', 'cyan', ['cyan', 'blue', 'green', 'magenta', 'orange']],
  autoLook: ['b', cfg.autoScreenDetect !== false], voiceAutoSend: ['b', false],
  scanDepth: ['e', 'normal', ['flach', 'normal', 'tief']], scanDrives: ['e', 'all', ['all', 'c']], scanExclude: ['s', ''],
  maxParallel: ['n', 6, 1, 10], extraLooks: ['n', 2, 0, 5], maxSteps: ['n', 15, 5, 30], facets: ['n', 3, 1, 4],
  replyLength: ['e', 'normal', ['kurz', 'normal', 'ausfuehrlich']], team: ['b', true], useProfile: ['b', true], profileAI: ['b', true],
  autoConnectors: ['b', true], whisperLang: ['e', 'de', ['de', 'en', 'auto']],
};
const PI_KEYS = { maxParallel: 'max_parallel', extraLooks: 'extra_looks', maxSteps: 'max_steps', facets: 'facets', replyLength: 'reply_length', team: 'team',
  useProfile: 'use_profile', profileAI: 'profile_ai', autoConnectors: 'auto_connectors', whisperLang: 'whisper_lang' };
const prefs = {}; const hotkeys = { toggle: cfg.hotkey, look: cfg.lookHotkey, stop: cfg.stopHotkey }; const hotkeyErrors = {};
const prefDefaults = () => Object.fromEntries(Object.entries(PREF_SPEC).map(([k, v]) => [k, v[1]]));
function coercePref(key, val) {
  const sp = PREF_SPEC[key];
  if (!sp) return undefined;
  if (sp[0] === 'b') return !!val;
  if (sp[0] === 'n') { const n = Math.round(Number(val)); return Number.isFinite(n) ? clamp(n, sp[2], sp[3]) : sp[1]; }
  if (sp[0] === 'e') return sp[2].includes(val) ? val : sp[1];
  return String(val ?? '').slice(0, 200);
}
Object.assign(prefs, prefDefaults());

const settingsFile = () => path.join(app.getPath('userData'), 'settings.json');
function loadSettings() {
  try {
    const raw = JSON.parse(fs.readFileSync(settingsFile(), 'utf8'));
    for (const k of Object.keys(perms)) if (typeof (raw.perms || {})[k] === 'boolean') perms[k] = raw.perms[k];
    for (const k of Object.keys(PREF_SPEC)) if (k in (raw.prefs || {})) prefs[k] = coercePref(k, raw.prefs[k]);
    for (const k of Object.keys(hotkeys)) if (typeof (raw.hotkeys || {})[k] === 'string' && raw.hotkeys[k]) hotkeys[k] = raw.hotkeys[k];
  } catch { /* erster Start */ }
}
function saveSettings() {
  try { fs.mkdirSync(path.dirname(settingsFile()), { recursive: true }); fs.writeFileSync(settingsFile(), JSON.stringify({ perms, prefs, hotkeys })); }
  catch (e) { console.warn('Einstellungen nicht gespeichert:', e.message); }
}
const permsPayload = () => ({ ...perms, confirmShell: !prefs.skipShellConfirm });
const prefsPayload = () => ({ prefs: { ...prefs }, hotkeys: { ...hotkeys }, hotkeyErrors: { ...hotkeyErrors } });
const DENIED = (what) => ({ ok: false, output: `${what} ist in Jarvis ausgeschaltet (Tab Tools). Schalte es dort ein, wenn Jarvis das tun darf.` });

// Befehle/Pfade, bei denen IMMER bestätigt wird – auch wenn "ohne Bestätigung" an ist (solange "Gefährliches immer bestätigen" an ist)
const DANGEROUS_CMD = /(\bformat(-volume)?\b|\bdiskpart\b|\bcipher\s+\/w|\bbcdedit\b|\bvssadmin\b|\breg(\.exe)?\s+delete\b|\bStop-Computer\b|\bRestart-Computer\b|\bshutdown\b|\bSet-ExecutionPolicy\b|-EncodedCommand|\b(iex|Invoke-Expression)\b|\b(rm|rd|rmdir|del|erase|Remove-Item)\b[^\n]*(\s[a-z]:\\?(\s|$|\*)|\\windows\b|\\system32\b|\\users\\?(\s|$)|\\program files|-recurse[^\n]*\s\*|\s\/s\b)|\b(curl|wget|iwr|Invoke-WebRequest)\b[^\n]*\|\s*(iex|sh|bash|powershell))/i;
const DANGEROUS_PATH = /(\\windows\\|\\system32\\|\\program files|\\programdata\\|\\startup\\|\\\.ssh\\|\\appdata\\roaming\\microsoft\\windows\\start menu|\.(exe|dll|bat|cmd|ps1|vbs|sys|reg|lnk)$)/i;
const SECRET_FILE = /(^\.env|\.(pem|key|pfx|p12|kdbx|ppk|jks|keystore|gpg|asc)$|^id_(rsa|ed25519|dsa|ecdsa)|secret|credential|passw|token)/i;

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
    width: WIN_W, height: WIN_H, x, y, frame: false, transparent: true, alwaysOnTop: prefs.alwaysOnTop, skipTaskbar: !prefs.showInTaskbar,
    resizable: false, hasShadow: false, show: false,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true },
  });
  applyWinPrefs();
  win.setMenuBarVisibility(false);
  win.loadFile('index.html');
  win.once('ready-to-show', () => { if (!prefs.startHidden) win.show(); });
  win.webContents.on('did-finish-load', () => { ui('conn', { ok: wsReady }); ui('perms', permsPayload()); ui('prefs', prefsPayload()); pushState(); });
  win.on('restore', () => { win.setSkipTaskbar(!prefs.showInTaskbar); pushState(); }); // Taskbar-Button sonst nur solange minimiert
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e) => e.preventDefault());
}

function applyWinPrefs() {
  if (!win || win.isDestroyed()) return;
  win.setAlwaysOnTop(!!prefs.alwaysOnTop, 'screen-saver');
  if (!win.isMinimized()) win.setSkipTaskbar(!prefs.showInTaskbar);
  win.setOpacity(prefs.opacity / 100);
}
function resetPosition() {
  if (!win) return;
  if (maximized) setMax(false);
  const wa = screen.getPrimaryDisplay().workArea;
  const x = cfg.corner.includes('right') ? wa.x + wa.width - size.w - MARGIN : wa.x + MARGIN;
  const y = cfg.corner.includes('bottom') ? wa.y + wa.height - size.h - MARGIN : wa.y + MARGIN;
  win.setBounds({ x, y, width: size.w, height: size.h }); pushState();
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

// JPEG möglichst klein halten (manche NVIDIA-Vision-Modelle erlauben nur ~180 KB pro Bild)
function jpegUnder(img, maxBytes = 170000) {
  let cur = img;
  for (let q = 72, i = 0; i < 6; i++, q = Math.max(35, q - 12)) {
    const buf = cur.toJPEG(q);
    if (buf.length <= maxBytes) return buf.toString('base64');
    if (i >= 2) { const sz = cur.getSize(); cur = cur.resize({ width: Math.round(sz.width * 0.8) }); }
  }
  return cur.toJPEG(35).toString('base64');
}
async function grabDisplay(pt) {
  const disp = screen.getDisplayNearestPoint(pt);
  const sf = disp.scaleFactor;
  const full = { width: Math.round(disp.size.width * sf), height: Math.round(disp.size.height * sf) };
  const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: full });
  const src = sources.find((s) => String(s.display_id) === String(disp.id)) || sources[0];
  return { img: src.thumbnail, disp, sf };
}
async function withHudHidden(fn) {
  const wasVisible = win && win.isVisible();
  if (wasVisible) { win.setOpacity(0); await sleep(130); } // HUD kurz ausblenden
  try { return await fn(); } finally { if (wasVisible) win.setOpacity(prefs.opacity / 100); }
}
async function captureAroundCursor(pt) {
  return withHudHidden(async () => {
    const { img, disp, sf } = await grabDisplay(pt);
    const { width: iw, height: ih } = img.getSize();
    const cx = Math.round((pt.x - disp.bounds.x) * sf);
    const cy = Math.round((pt.y - disp.bounds.y) * sf);
    const cw = Math.min(800, iw), ch = Math.min(500, ih);
    const x = Math.max(0, Math.min(iw - cw, Math.round(cx - cw / 2)));
    const y = Math.max(0, Math.min(ih - ch, Math.round(cy - ch / 2)));
    return { image: jpegUnder(img.crop({ x, y, width: cw, height: ch })), cursor: { x: pt.x, y: pt.y } };
  });
}
async function captureScreen() { // ganzer Bildschirm (verkleinert) für "+ → Bildschirm"
  return withHudHidden(async () => {
    const { img } = await grabDisplay(screen.getCursorScreenPoint());
    const sz = img.getSize();
    return jpegUnder(sz.width > 1400 ? img.resize({ width: 1400 }) : img);
  });
}

// ---------- Verbindung zum Pi ----------
function connect() {
  const url = `${cfg.server}?token=${encodeURIComponent(cfg.token)}`;
  ws = new WebSocket(url, { maxPayload: 32 * 1024 * 1024 });
  ws.on('open', () => { wsReady = true; ui('conn', { ok: true }); pushPiSettings(); piSend({ type: 'settings_get' }); });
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
const piSend = (obj) => { if (wsReady) { try { ws.send(JSON.stringify(obj)); return true; } catch { /* Verbindung weg */ } } return false; };
function pushPiSettings() {
  const patch = {};
  for (const [k, piKey] of Object.entries(PI_KEYS)) patch[piKey] = prefs[k];
  piSend({ type: 'settings_set', patch });
}

// ---------- Aktionen auf dem Laptop ----------
const confirms = new Map();
function askConfirm(command, kind = 'shell', danger = false) {
  return new Promise((resolve) => {
    const id = Math.random().toString(36).slice(2);
    confirms.set(id, resolve);
    if (win.isMinimized()) win.restore();
    if (!win.isVisible()) win.show();
    ui('confirm', { id, command, kind, danger, seconds: prefs.confirmTimeout });
    setTimeout(() => { if (confirms.has(id)) { confirms.delete(id); resolve(false); ui('confirm-expired', { id }); } }, prefs.confirmTimeout * 1000);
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
        const cmd = String(a.command);
        const danger = prefs.blockDangerous && DANGEROUS_CMD.test(cmd);
        if ((!prefs.skipShellConfirm || danger) && !(await askConfirm(cmd, 'shell', danger && prefs.skipShellConfirm)))
          return { ok: false, output: 'Vom Nutzer abgelehnt (oder Zeit für die Bestätigung abgelaufen).' };
        return await runShell(cmd, 'powershell.exe');
      }
      case 'wait':
        await sleep(Math.min(10, Number(a.seconds) || 1) * 1000);
        return { ok: true, output: 'gewartet' };
      case 'list_dir': {
        if (!perms.files) return DENIED('Dateizugriff');
        const items = fs.readdirSync(userPath(a.path || '~'), { withFileTypes: true }).filter((d) => !SECRET_FILE.test(d.name)).slice(0, 60)
          .map((d) => (d.isDirectory() ? '[D] ' : '    ') + d.name);
        return { ok: true, output: items.join('\n') || '(leer)' };
      }
      case 'read_file': {
        if (!perms.files) return DENIED('Dateizugriff');
        const p = userPath(a.path);
        if (SECRET_FILE.test(path.basename(p))) return { ok: false, output: 'Aus Sicherheitsgründen liest Jarvis keine .env-, Schlüssel- oder Passwort-Dateien.' };
        const st = fs.statSync(p);
        if (!st.isFile() || st.size > 2 * 1024 * 1024) return { ok: false, output: 'Keine Datei oder größer als 2 MB' };
        return { ok: true, output: fs.readFileSync(p, 'utf8').slice(0, 1200) };
      }
      case 'write_file': {
        if (!perms.files) return DENIED('Dateizugriff');
        const p = userPath(a.path), text = String(a.text ?? '');
        const risky = prefs.blockDangerous && DANGEROUS_PATH.test(p);
        if ((!prefs.skipFileConfirm || risky) && !(await askConfirm(`${p}\n\n${text.slice(0, 400)}${text.length > 400 ? ' …' : ''}`, 'file', risky && prefs.skipFileConfirm)))
          return { ok: false, output: 'Vom Nutzer abgelehnt (oder Zeit für die Bestätigung abgelaufen).' };
        fs.mkdirSync(path.dirname(p), { recursive: true });
        fs.writeFileSync(p, text, 'utf8');
        return { ok: true, output: 'geschrieben' };
      }
      case 'media': {
        if (!perms.media) return DENIED('Medien-Steuerung');
        const code = { playpause: 179, next: 176, prev: 177, mute: 173, voldown: 174, volup: 175 }[String(a.key)];
        if (!code) return { ok: false, output: 'Unbekannte Medientaste (playpause, next, prev, mute, volup, voldown)' };
        const times = clamp(Number(a.times) || (/vol/.test(a.key) ? 5 : 1), 1, 25);
        return await runShell(`$w = New-Object -ComObject WScript.Shell; 1..${times} | ForEach-Object { $w.SendKeys([char]${code}) }`, 'powershell.exe');
      }
      case 'notify': {
        new Notification({ title: String(a.title || 'Jarvis').slice(0, 80), body: String(a.text || '').slice(0, 300) }).show();
        return { ok: true, output: 'angezeigt' };
      }
      case 'timer': {
        const sec = clamp(Number(a.seconds) || 60, 1, 86400), text = String(a.text || 'Zeit ist um').slice(0, 200);
        setTimeout(() => { new Notification({ title: 'Jarvis – Erinnerung', body: text }).show(); ui('server', { type: 'status', text: `⏰ ${text}` }); }, sec * 1000);
        return { ok: true, output: `Erinnerung in ${sec} s gesetzt (gilt nur, solange Jarvis läuft).` };
      }
      case 'clipboard_read': {
        if (!perms.clipboard) return DENIED('Zwischenablage');
        return { ok: true, output: clipboard.readText().slice(0, 1200) || '(leer)' };
      }
      case 'clipboard_write': {
        if (!perms.clipboard) return DENIED('Zwischenablage');
        clipboard.writeText(String(a.text ?? '')); return { ok: true, output: 'kopiert' };
      }
      case 'active_window': {
        const ps = await psScan();
        return ps.win ? { ok: true, output: `${ps.win.app}: ${ps.win.title}` } : { ok: false, output: 'Kein Fenster erkannt' };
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
function psJson(script, timeout = 25000) {
  return new Promise((resolve) => {
    if (process.platform !== 'win32') return resolve(null);
    const enc = Buffer.from(script, 'utf16le').toString('base64');
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', enc],
      { timeout, windowsHide: true, maxBuffer: 8 * 1024 * 1024 }, (_err, stdout) => {
        try { resolve(JSON.parse(String(stdout).trim().split(/\r?\n/).pop())); } catch { resolve(null); }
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
const cleanAtt = (list) => (Array.isArray(list) ? list : []).slice(0, 6).map((a) => ({
  kind: ['text', 'image', 'file', 'data'].includes(a && a.kind) ? a.kind : 'file', name: String((a && a.name) || 'Anhang').slice(0, 80),
  text: a && a.text ? String(a.text).slice(0, 14000) : undefined, image: a && a.kind === 'image' && typeof a.image === 'string' && a.image.length < 900000 ? a.image : undefined,
  size: Number(a && a.size) || undefined,
}));
ipcMain.handle('command', async (_e, text, attachments) => {
  if (!wsReady) return { ok: false, error: 'Nicht mit dem Pi verbunden. Prüfe, ob der Pi läuft (Tailscale an?) – Jarvis verbindet sich automatisch neu.' };
  let screenshot = null;
  const want = perms.cursor && (lookArmed || (prefs.autoLook && SCREEN_HINT.test(text)));
  if (want) {
    try { screenshot = await captureAroundCursor(lastCursor); } catch (e) { console.warn('Screenshot fehlgeschlagen', e.message); }
  }
  lookArmed = false; ui('look', { armed: false });
  piSend({ type: 'command', text, screen: screenshot, attachments: cleanAtt(attachments) });
  return { ok: true, usedScreen: !!screenshot };
});
ipcMain.handle('toggle-look', () => {
  if (!perms.cursor) { lookArmed = false; ui('look', { armed: false }); return false; }
  lookArmed = !lookArmed; ui('look', { armed: lookArmed }); return lookArmed;
});
ipcMain.handle('stop', () => { piSend({ type: 'stop' }); });
ipcMain.on('hide', () => { if (prefs.escHides) win.hide(); });

// Rechte + Einstellungen
ipcMain.handle('perms-get', () => permsPayload());
ipcMain.handle('perm-set', (_e, { key, value }) => {
  if (!(key in perms)) return permsPayload();
  perms[key] = !!value;
  if (key === 'cursor' && !perms.cursor) { lookArmed = false; ui('look', { armed: false }); }
  saveSettings();
  ui('perms', permsPayload());
  return permsPayload();
});
ipcMain.handle('prefs-get', () => prefsPayload());
ipcMain.handle('pref-set', (_e, { key, value }) => {
  if (!(key in PREF_SPEC)) return prefsPayload();
  prefs[key] = coercePref(key, value);
  if (['alwaysOnTop', 'showInTaskbar', 'opacity'].includes(key)) applyWinPrefs();
  if (key in PI_KEYS) pushPiSettings();
  saveSettings();
  ui('perms', permsPayload()); ui('prefs', prefsPayload());
  return prefsPayload();
});
ipcMain.handle('prefs-reset', () => {
  Object.assign(prefs, prefDefaults());
  for (const k of Object.keys(perms)) perms[k] = true;
  hotkeys.toggle = cfg.hotkey; hotkeys.look = cfg.lookHotkey; hotkeys.stop = cfg.stopHotkey;
  applyWinPrefs(); registerHotkeys(); pushPiSettings(); saveSettings();
  ui('perms', permsPayload()); ui('prefs', prefsPayload());
  return prefsPayload();
});
ipcMain.handle('hotkey-set', (_e, { name, accel }) => {
  if (!(name in hotkeys)) return { ok: false, error: 'Unbekannte Tastenkombination' };
  const a = String(accel || '').trim();
  if (!a) return { ok: false, error: 'Leer – nutze z. B. Control+Alt+J' };
  if (!/(Control|Ctrl|Alt|Shift|Super|Command|CommandOrControl)\+/i.test(a)) return { ok: false, error: 'Mindestens eine Zusatztaste nötig (Control, Alt oder Shift), z. B. Control+Alt+J' };
  const old = hotkeys[name]; hotkeys[name] = a;
  registerHotkeys();
  if (hotkeyErrors[name]) { hotkeys[name] = old; registerHotkeys(); return { ok: false, error: 'Diese Kombination ist ungültig oder von einem anderen Programm belegt.' }; }
  saveSettings(); ui('prefs', prefsPayload());
  return { ok: true };
});
ipcMain.handle('reset-position', () => { resetPosition(); });
ipcMain.handle('reconnect', () => { try { if (ws) ws.terminate(); } catch { /* egal */ } });
ipcMain.handle('open-data', () => shell.openPath(app.getPath('userData')));

// Anhänge für das "+"
const TEXT_EXT = new Set(['.txt', '.md', '.json', '.js', '.ts', '.jsx', '.tsx', '.py', '.html', '.css', '.csv', '.log', '.yml', '.yaml', '.toml', '.ini', '.xml', '.java', '.c', '.cpp', '.cs', '.go', '.rs', '.sh', '.bat', '.ps1', '.sql', '.lua', '.php', '.rb', '.kt', '.swift', '.gd', '.cfg', '.conf', '.tsv', '.srt', '.vtt']);
const IMG_EXT = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp']);
function readAttachment(p) {
  const name = path.basename(p), ext = path.extname(p).toLowerCase();
  if (SECRET_FILE.test(name)) return { kind: 'file', name, error: 'Übersprungen: .env-, Schlüssel- und Passwort-Dateien liest Jarvis nie.' };
  const st = fs.statSync(p);
  if (!st.isFile()) return { kind: 'file', name, error: 'Das ist keine Datei.' };
  if (IMG_EXT.has(ext)) {
    if (st.size > 15 * 1024 * 1024) return { kind: 'file', name, size: st.size, error: 'Bild ist größer als 15 MB.' };
    const img = nativeImage.createFromPath(p);
    if (img.isEmpty()) return { kind: 'file', name, size: st.size, error: 'Bild konnte nicht gelesen werden (Format nicht unterstützt).' };
    const sz = img.getSize();
    return { kind: 'image', name, size: st.size, image: jpegUnder(sz.width > 1280 ? img.resize({ width: 1280 }) : img) };
  }
  if (st.size <= 400 * 1024 || TEXT_EXT.has(ext)) {
    const fd = fs.openSync(p, 'r'); const buf = Buffer.alloc(Math.min(st.size, 200 * 1024));
    try { fs.readSync(fd, buf, 0, buf.length, 0); } finally { fs.closeSync(fd); }
    if (!buf.includes(0)) return { kind: 'text', name, size: st.size, text: buf.toString('utf8').slice(0, 12000) + (st.size > 12000 ? '\n… (gekürzt)' : '') };
  }
  return { kind: 'file', name, size: st.size };
}
ipcMain.handle('attach-files', async () => {
  if (!perms.files) return { ok: false, error: DENIED('Dateizugriff').output };
  const r = await dialog.showOpenDialog(win, { title: 'Datei(en) für Jarvis auswählen', properties: ['openFile', 'multiSelections'] });
  if (r.canceled) return { ok: true, items: [] };
  const items = []; const notes = [];
  for (const p of r.filePaths.slice(0, 6)) {
    try { const a = readAttachment(p); if (a.error) notes.push(`${a.name}: ${a.error}`); if (!a.error || a.kind === 'file') items.push(a); } catch (e) { notes.push(`${path.basename(p)}: ${e.code === 'EBUSY' || e.code === 'EPERM' ? 'Datei ist gesperrt/in Benutzung' : e.message}`); }
  }
  return { ok: true, items: items.filter((a) => !a.error), notes };
});
ipcMain.handle('attach-folder', async () => {
  if (!perms.files) return { ok: false, error: DENIED('Dateizugriff').output };
  const r = await dialog.showOpenDialog(win, { title: 'Ordner für Jarvis auswählen', properties: ['openDirectory'] });
  if (r.canceled) return { ok: true, items: [] };
  const ents = fs.readdirSync(r.filePaths[0], { withFileTypes: true }).filter((d) => !SECRET_FILE.test(d.name));
  const lines = ents.slice(0, 120).map((d) => (d.isDirectory() ? '[Ordner] ' : '') + d.name);
  return { ok: true, items: [{ kind: 'data', name: path.basename(r.filePaths[0]) + '/', text: `Inhalt von ${r.filePaths[0]} (${ents.length} Einträge, nur Namen):\n${lines.join('\n')}` }] };
});
ipcMain.handle('attach-clipboard', () => {
  if (!perms.clipboard) return { ok: false, error: DENIED('Zwischenablage').output };
  const img = clipboard.readImage();
  if (!img.isEmpty()) { const sz = img.getSize(); return { ok: true, items: [{ kind: 'image', name: 'Zwischenablage-Bild', image: jpegUnder(sz.width > 1280 ? img.resize({ width: 1280 }) : img) }] }; }
  const t = clipboard.readText();
  return t.trim() ? { ok: true, items: [{ kind: 'text', name: 'Zwischenablage', text: t.slice(0, 12000) }] } : { ok: false, error: 'Die Zwischenablage ist leer.' };
});
ipcMain.handle('attach-screen', async () => {
  if (!perms.screen) return { ok: false, error: DENIED('Bildschirm-Screenshot').output };
  try { return { ok: true, items: [{ kind: 'image', name: 'Bildschirm', image: await captureScreen() }] }; }
  catch (e) { return { ok: false, error: 'Screenshot fehlgeschlagen: ' + e.message }; }
});
ipcMain.handle('attach-window', async () => {
  const w = (await psScan()).win;
  return w ? { ok: true, items: [{ kind: 'data', name: 'Aktives Fenster', text: `Vorderstes Fenster: Programm "${w.app}", Titel "${w.title}"` }] } : { ok: false, error: 'Kein Fenster erkannt.' };
});
ipcMain.handle('local-action', async (_e, a) => (a && ['media', 'notify', 'timer', 'open_url', 'open_app', 'clipboard_write'].includes(a.type) ? execAction(a) : { ok: false, output: 'Nicht erlaubt' }));

// PC-Scan für das Wissens-Netz
let scanRunning = false, scanCancel = false;
ipcMain.handle('deep-scan', async () => {
  if (!wsReady) return { ok: false, error: 'Nicht mit dem Pi verbunden – die Auswertung läuft dort. Prüfe Tailscale/Pi und versuche es erneut.' };
  if (scanRunning) return { ok: false, error: 'Ein Scan läuft bereits.' };
  scanRunning = true; scanCancel = false;
  try {
    ui('scanprog', { phase: 'Programme & Hardware lesen …' });
    const extra = (await psJson(APPS_PS, 25000)) || {};
    const raw = await deepScan({
      depth: prefs.scanDepth, drives: prefs.scanDrives, exclude: prefs.scanExclude.split(','), extra: { apps: extra.apps || [], hw: { ...(extra.hw || {}), cpu: (os.cpus()[0] || {}).model || '', ramGB: Math.round(os.totalmem() / 1073741824) } },
      onProgress: (p) => ui('scanprog', { phase: 'Durchsuche den PC …', ...p }), isCancelled: () => scanCancel,
    });
    if (scanCancel) { ui('scanprog', { done: true }); return { ok: false, error: 'Scan abgebrochen.' }; }
    ui('scanprog', { phase: 'Sende Namen an den Pi …' });
    const sent = piSend({ type: 'profile_scan', raw });
    if (!sent) return { ok: false, error: 'Die Verbindung zum Pi ist während des Scans abgebrochen. Bitte erneut starten.' };
    return { ok: true, stats: raw.stats };
  } catch (e) {
    return { ok: false, error: `Scan fehlgeschlagen (${e.code || e.name}): ${String(e.message).slice(0, 160)}` };
  } finally { scanRunning = false; ui('scanprog', { done: true }); }
});
ipcMain.handle('scan-cancel', () => { scanCancel = true; });

// Nur diese Nachrichten dürfen vom HUD an den Pi
const REL = { sysinfo: [], models_get: [], profile_get: [], profile_clear: [], diag_search: [], settings_get: [] };
ipcMain.handle('pi', (_e, msg) => {
  if (!msg || typeof msg.type !== 'string') return { ok: false };
  if (msg.type in REL) return { ok: piSend({ type: msg.type }) };
  switch (msg.type) {
    case 'models_set': return { ok: piSend({ type: 'models_set', role: String(msg.role), provider: String(msg.provider), model: String(msg.model || '') }) };
    case 'connector_set': return { ok: piSend({ type: 'connector_set', key: String(msg.key), value: String(msg.value ?? '').slice(0, 4000) }) };
    case 'connector_run': return { ok: piSend({ type: 'connector_run', req: String(msg.req || ''), tool: String(msg.tool || ''), args: msg.args && typeof msg.args === 'object' ? msg.args : {} }) };
    case 'transcribe': return typeof msg.audio === 'string' && msg.audio.length < 11e6
      ? { ok: piSend({ type: 'transcribe', audio: msg.audio, mime: String(msg.mime || ''), lang: prefs.whisperLang }) } : { ok: false };
    default: return { ok: false };
  }
});

// ---------- Tastenkürzel ----------
function registerHotkeys() {
  globalShortcut.unregisterAll();
  const defs = { toggle: toggleWindow, look: () => { lookArmed = perms.cursor && !lookArmed; ui('look', { armed: lookArmed }); }, stop: () => { piSend({ type: 'stop' }); } };
  for (const [name, fn] of Object.entries(defs)) {
    let ok = false;
    try { ok = globalShortcut.register(hotkeys[name], fn); } catch { ok = false; }
    if (ok) delete hotkeyErrors[name]; else hotkeyErrors[name] = true;
  }
}

// ---------- Start ----------
if (!app.requestSingleInstanceLock()) app.quit();
app.whenReady().then(() => {
  screen = require('electron').screen;
  screen.on('display-added', () => neighborCache.clear());
  screen.on('display-removed', () => neighborCache.clear());
  screen.on('display-metrics-changed', () => neighborCache.clear());

  loadSettings();
  // Mikrofon nur erlauben, wenn der Schalter in Tools an ist (für die Sprach-Eingabe)
  session.defaultSession.setPermissionRequestHandler((_wc, permission, cb) => cb(permission === 'media' && perms.mic));
  session.defaultSession.setPermissionCheckHandler((_wc, permission) => permission === 'media' && perms.mic);
  createWindow();
  startCursorTracking();
  connect();
  registerHotkeys();
});
app.on('will-quit', () => globalShortcut.unregisterAll());
app.on('window-all-closed', () => app.quit());

