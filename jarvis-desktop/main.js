const { app, BrowserWindow, globalShortcut, ipcMain, screen, desktopCapturer, clipboard, shell } = require('electron');
const path = require('path');
const fs = require('fs');
const { exec } = require('child_process');
const WebSocket = require('ws');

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
let win = null;
let ws = null;
let wsReady = false;
let lookArmed = false;
let lastCursor = { x: 0, y: 0 };

const ui = (event, data) => { if (win && !win.isDestroyed()) win.webContents.send('ui', event, data); };

// ---------- Fenster ----------
function createWindow() {
  const wa = screen.getPrimaryDisplay().workArea;
  const W = 440, H = 660, M = 16;
  const x = cfg.corner.includes('right') ? wa.x + wa.width - W - M : wa.x + M;
  const y = cfg.corner.includes('bottom') ? wa.y + wa.height - H - M : wa.y + M;
  win = new BrowserWindow({
    width: W, height: H, x, y, frame: false, transparent: true, alwaysOnTop: true, skipTaskbar: true,
    resizable: false, hasShadow: false, show: false,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true },
  });
  win.setAlwaysOnTop(true, 'screen-saver');
  win.setMenuBarVisibility(false);
  win.loadFile('index.html');
  win.once('ready-to-show', () => win.show());
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e) => e.preventDefault());
}

function toggleWindow() {
  if (win.isVisible()) { win.hide(); return; }
  win.show(); win.focus(); ui('focus');
}

// ---------- Lokales Cursor-Tracking (sendet NICHTS) ----------
function startCursorTracking() {
  setInterval(() => {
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
function askConfirm(command) {
  return new Promise((resolve) => {
    const id = Math.random().toString(36).slice(2);
    confirms.set(id, resolve);
    if (!win.isVisible()) win.show();
    ui('confirm', { id, command });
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
        if (cfg.confirmShell && !(await askConfirm(String(a.command)))) return { ok: false, output: 'Vom Nutzer abgelehnt' };
        return await runShell(String(a.command), 'powershell.exe');
      }
      case 'wait':
        await sleep(Math.min(10, Number(a.seconds) || 1) * 1000);
        return { ok: true, output: 'gewartet' };
      case 'look': {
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

// ---------- IPC vom HUD ----------
ipcMain.handle('command', async (_e, text) => {
  if (!wsReady) return { ok: false, error: 'Nicht mit dem Pi verbunden.' };
  let screenshot = null;
  const want = lookArmed || (cfg.autoScreenDetect !== false && SCREEN_HINT.test(text));
  if (want) {
    try { screenshot = await captureAroundCursor(lastCursor); } catch (e) { console.warn('Screenshot fehlgeschlagen', e.message); }
  }
  lookArmed = false; ui('look', { armed: false });
  ws.send(JSON.stringify({ type: 'command', text, screen: screenshot }));
  return { ok: true, usedScreen: !!screenshot };
});
ipcMain.handle('toggle-look', () => { lookArmed = !lookArmed; ui('look', { armed: lookArmed }); return lookArmed; });
ipcMain.handle('stop', () => { if (wsReady) ws.send(JSON.stringify({ type: 'stop' })); });
ipcMain.on('hide', () => win.hide());

// ---------- Start ----------
if (!app.requestSingleInstanceLock()) app.quit();
app.whenReady().then(() => {
  createWindow();
  startCursorTracking();
  connect();
  globalShortcut.register(cfg.hotkey, toggleWindow);
  globalShortcut.register(cfg.lookHotkey, () => { lookArmed = !lookArmed; ui('look', { armed: lookArmed }); });
  globalShortcut.register(cfg.stopHotkey, () => { if (wsReady) ws.send(JSON.stringify({ type: 'stop' })); });
});
app.on('will-quit', () => globalShortcut.unregisterAll());
app.on('window-all-closed', () => app.quit());
