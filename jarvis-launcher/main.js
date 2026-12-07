'use strict';
/**
 * JARVIS Launcher – Installer & Auto-Updater (Windows)
 *
 * Bei JEDEM Start:
 *  1. fragt GitHub nach dem neuesten Commit deines Repos
 *  2. ist er neu -> neue Version in einen NEUEN Ordner (apps/<version>) laden und installieren
 *  3. erst wenn alles fertig ist, zeigt der Launcher auf den neuen Ordner und startet Jarvis
 *  4. alte Versionen werden danach im Hintergrund gelöscht; hält Windows sie noch fest, ist das egal
 *     (nächster Start versucht es erneut). Ein Ordner, in dem Jarvis läuft, wird NIE gelöscht.
 *
 * Bleibt erhalten (damit du nichts neu eingeben musst): data/ (Einstellungen, Token) und das portable Node.js.
 */
const { app, BrowserWindow, ipcMain, shell } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { spawn, execFile } = require('child_process');
const AdmZip = require('adm-zip');

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) app.quit();

// ---------- Pfade ----------
const ROOT = path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'JarvisHUD');
const P = {
  root: ROOT,
  app: path.join(ROOT, 'app'), // ALT (bis Version 1.0): wird beim ersten Update aufgeräumt
  apps: path.join(ROOT, 'apps'), // NEU: pro Version ein eigener Ordner
  node: path.join(ROOT, 'node'),
  data: path.join(ROOT, 'data'),
  logs: path.join(ROOT, 'logs'),
  tmp: path.join(ROOT, '_tmp'),
  state: path.join(ROOT, 'data', 'state.json'),
  settings: path.join(ROOT, 'data', 'launcher.json'),
  config: path.join(ROOT, 'data', 'config.json'),
  log: path.join(ROOT, 'logs', 'launcher.log'),
};
for (const d of [P.root, P.data, P.logs]) fs.mkdirSync(d, { recursive: true });

let win = null;
const send = (type, data) => { if (win && !win.isDestroyed()) win.webContents.send('evt', type, data); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function log(msg) {
  const line = `[${new Date().toLocaleTimeString('de-DE')}] ${msg}`;
  try { fs.appendFileSync(P.log, line + '\n'); } catch { /* egal */ }
  send('log', line);
}
const step = (id, state, text) => send('step', { id, state, text });

const readJson = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };
const writeJson = (f, o) => fs.writeFileSync(f, JSON.stringify(o, null, 2));

// ---------- Fehler mit Erklärung ----------
class LauncherError extends Error {
  constructor(title, what, fix, opts = {}) {
    super(title);
    this.title = title; this.what = what; this.fix = fix;
    this.details = opts.details || ''; this.settings = !!opts.settings;
  }
}

function isNetErr(e) {
  const c = (e && e.cause && e.cause.code) || (e && e.code);
  return ['ENOTFOUND', 'EAI_AGAIN', 'ETIMEDOUT', 'ECONNREFUSED', 'ECONNRESET', 'ENETUNREACH', 'EHOSTUNREACH',
    'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_SOCKET', 'UND_ERR_HEADERS_TIMEOUT'].includes(c)
    || (e && (e.name === 'TimeoutError' || e.name === 'AbortError')) || (e && e.message === 'fetch failed');
}

function netError(e, url) {
  return new LauncherError(
    'Keine Verbindung zum Internet / zu GitHub',
    `Der Launcher konnte ${new URL(url).hostname} nicht erreichen. Meistens ist der Laptop gerade offline, ein VPN/Firewall blockiert die Verbindung oder die Verbindung war zu langsam (Zeitüberschreitung).`,
    'Prüfe deine Internetverbindung (Browser öffnen, github.com laden). Schalte ein VPN testweise aus und erlaube "Jarvis" in der Firewall/im Virenscanner. Dann unten auf "Erneut versuchen" klicken.',
    { details: String((e && e.cause && (e.cause.code || e.cause.message)) || e.message || e) });
}

function ghHttpError(res, s) {
  const code = res.status;
  const left = res.headers.get('x-ratelimit-remaining');
  if (code === 404) return new LauncherError(
    'Repository oder Branch nicht gefunden (404)',
    `GitHub kennt "${s.repo}" mit dem Branch "${s.branch}" nicht – oder das Repository ist privat und es ist kein passender Zugangs-Token hinterlegt (GitHub sagt dann aus Sicherheitsgründen auch "404").`,
    'Prüfe die Schreibweise "benutzername/repository" und den Branch-Namen (meist "main"). Bei einem PRIVATEN Repo: GitHub → Settings → Developer settings → Personal access tokens → Fine-grained token mit Leserecht "Contents: Read-only" erstellen und hier eintragen.',
    { settings: true });
  if (code === 401) return new LauncherError(
    'GitHub-Token ungültig (401)',
    'GitHub lehnt den hinterlegten Token ab. Er ist abgelaufen, falsch kopiert oder wurde gelöscht.',
    'Erstelle einen neuen Token (Contents: Read-only) und trage ihn in den Einstellungen ein.',
    { settings: true });
  if (code === 403 && left === '0') return new LauncherError(
    'GitHub-Anfragelimit erreicht (403)',
    'Ohne Token erlaubt GitHub nur 60 Abfragen pro Stunde pro Internetanschluss. Das Limit ist gerade aufgebraucht.',
    'Warte etwa eine Stunde – oder trage in den Einstellungen einen GitHub-Token ein (dann sind es 5000 pro Stunde).',
    { settings: true });
  if (code === 403) return new LauncherError(
    'Zugriff verweigert (403)',
    'Der Token hat keine Berechtigung für dieses Repository.',
    'Erstelle den Token neu und wähle genau dieses Repo mit "Contents: Read-only".',
    { settings: true });
  return new LauncherError(`GitHub hat mit Fehler ${code} geantwortet`,
    'GitHub hatte ein Problem oder die Anfrage war ungültig.',
    'Versuche es in ein paar Minuten erneut. Wenn es bleibt, schau auf githubstatus.com.',
    { details: `${res.status} ${res.statusText} – ${res.url}` });
}

function describeError(e) {
  if (e instanceof LauncherError) return e;
  const code = e && e.code;
  if (isNetErr(e)) return netError(e, 'https://github.com');
  if (['EPERM', 'EBUSY', 'EACCES', 'ENOTEMPTY'].includes(code)) return new LauncherError(
    'Dateien sind gesperrt',
    'Windows erlaubt dem Launcher nicht, Dateien anzulegen oder zu verschieben. Meist hält dein Virenscanner (z. B. Defender) frisch entpackte Dateien kurz fest, oder ein Explorer-Fenster ist im Ordner offen. (Alte Versionen werden nicht mehr gelöscht – daran liegt es nicht.)',
    `Schließe Explorer-Fenster im Ordner ${P.root}, nimm den Ordner in Windows-Sicherheit → Virenschutz → Ausschlüsse auf und klicke auf "Erneut versuchen". Hilft das nicht: Windows neu starten und den Launcher als Erstes öffnen.`,
    { details: `${code}: ${e.message}` });
  if (code === 'ENOSPC') return new LauncherError('Speicherplatz voll',
    'Auf der Festplatte ist nicht genug Platz für die Installation (Jarvis braucht etwa 600 MB).',
    'Schaffe Platz auf Laufwerk C: (Datenträgerbereinigung) und versuche es erneut.', { details: e.message });
  return new LauncherError('Unerwarteter Fehler',
    'Dabei ist etwas passiert, das der Launcher nicht einordnen kann.',
    `Klicke auf "Erneut versuchen". Wenn der Fehler bleibt, schicke mir den Text unter "Technische Details" (oder die Datei ${P.log}).`,
    { details: (e && e.stack) || String(e) });
}

// ---------- Netzwerk ----------
const ghHeaders = (s, accept) => ({
  'User-Agent': 'jarvis-launcher', Accept: accept || 'application/vnd.github+json',
  ...(s.ghToken ? { Authorization: `Bearer ${s.ghToken}` } : {}),
});

async function getRemoteSha(s) {
  const url = `https://api.github.com/repos/${s.repo}/commits/${encodeURI(s.branch)}`;
  let res;
  try { res = await fetch(url, { headers: ghHeaders(s, 'application/vnd.github.sha'), signal: AbortSignal.timeout(20000) }); }
  catch (e) { if (isNetErr(e)) { const n = netError(e, url); n.offline = true; throw n; } throw e; }
  if (!res.ok) throw ghHttpError(res, s);
  const sha = (await res.text()).trim();
  if (!/^[0-9a-f]{40}$/.test(sha)) throw new LauncherError('Unerwartete Antwort von GitHub', 'GitHub hat keine gültige Versionsnummer geliefert.', 'Versuche es erneut.', { details: sha.slice(0, 200) });
  return sha;
}

async function download(url, { headers = {}, gh = null, progressStep = null, label = '' } = {}) {
  let res;
  try {
    res = await fetch(url, { headers: { 'User-Agent': 'jarvis-launcher', ...headers }, redirect: 'follow', signal: AbortSignal.timeout(15 * 60 * 1000) });
  } catch (e) { if (isNetErr(e)) throw netError(e, url); throw e; }
  if (!res.ok) {
    if (gh) throw ghHttpError(res, gh);
    throw new LauncherError(`Download fehlgeschlagen (${res.status})`, `Die Datei ${label || url} konnte nicht geladen werden.`, 'Versuche es erneut; bleibt der Fehler, ist die Seite evtl. kurzzeitig down.', { details: url });
  }
  const total = Number(res.headers.get('content-length')) || 0;
  const chunks = []; let got = 0; let lastTick = 0;
  const reader = res.body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(Buffer.from(value)); got += value.length;
      if (Date.now() - lastTick > 300) {
        lastTick = Date.now();
        const mb = (got / 1048576).toFixed(1);
        send('detail', `${label} ${mb} MB${total ? ' / ' + (total / 1048576).toFixed(1) + ' MB' : ''}`);
        if (progressStep && total) send('progress', got / total);
      }
    }
  } catch (e) { if (isNetErr(e)) throw netError(e, url); throw e; }
  return Buffer.concat(chunks);
}

// ---------- Hilfsfunktionen ----------
function findDir(root, name, maxDepth = 4) {
  const q = [[root, 0]];
  while (q.length) {
    const [d, depth] = q.shift();
    let ents; try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { continue; }
    for (const e of ents) {
      if (!e.isDirectory() || e.name === 'node_modules' || e.name === '.git') continue;
      const p = path.join(d, e.name);
      if (e.name === name) return p;
      if (depth < maxDepth) q.push([p, depth + 1]);
    }
  }
  return null;
}
const rmrf = (p) => fs.rmSync(p, { recursive: true, force: true, maxRetries: 6, retryDelay: 500 });
const electronExe = (desktopDir) => path.join(desktopDir, 'node_modules', 'electron', 'dist', 'electron.exe');
function desktopDirOf() {
  const st = readJson(P.state) || {};
  if (st.dir && fs.existsSync(st.dir)) { const d = findDir(st.dir, 'jarvis-desktop'); if (d) return d; }
  return fs.existsSync(P.app) ? findDir(P.app, 'jarvis-desktop') : null; // Installation aus Version 1.0
}

function ps(command) {
  return new Promise((resolve) => execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command],
    { windowsHide: true, timeout: 30000 }, (err, out) => resolve((out || '').trim())));
}
const psq = (p) => p.replace(/'/g, "''");
// Jarvis-Prozesse = alles, was aus apps\ oder dem alten app\ gestartet wurde (Programmpfad ODER Befehlszeile)
const procFilter = () => 'Get-CimInstance Win32_Process | Where-Object { $e = $_.ExecutablePath; $c = $_.CommandLine; ' +
  [P.apps, P.app].map((d) => `($e -like '${psq(d)}\\*') -or ($c -like '*${psq(d)}\\*')`).join(' -or ') + ' }';
async function jarvisRunning() { return Number(await ps(`(${procFilter()} | Measure-Object).Count`)) > 0; }
async function stopJarvis() {
  await ps(`${procFilter()} | ForEach-Object { & taskkill.exe /F /T /PID $_.ProcessId 2>$null | Out-Null }`);
  await sleep(1200);
}

// Ordner verschieben; blockiert ein Virenscanner das Umbenennen, wird stattdessen kopiert.
function moveDir(src, dst) {
  try { fs.renameSync(src, dst); }
  catch (e) {
    if (['EPERM', 'EBUSY', 'EXDEV', 'EACCES'].includes(e.code)) { log(`Verschieben nicht möglich (${e.code}) – kopiere stattdessen …`); fs.cpSync(src, dst, { recursive: true }); try { rmrf(src); } catch { /* egal */ } }
    else throw e;
  }
}

// Oberster Versionsordner (apps\<version>) zu einem Pfad darin
function topOf(dir) {
  let d = path.resolve(dir);
  while (path.dirname(d) !== P.apps && path.dirname(d) !== d) d = path.dirname(d);
  return d;
}

// Alte Versionen im Hintergrund löschen (eigener Prozess, läuft nach dem Beenden des Launchers weiter).
// Scheitert das (Windows hält Dateien fest), bleibt der Ordner liegen und wird beim nächsten Start erneut versucht.
function cleanupOld(keepDir) {
  const keep = keepDir ? topOf(keepDir) : null;
  const targets = [];
  if (fs.existsSync(P.app)) targets.push(P.app);
  if (fs.existsSync(P.apps)) for (const n of fs.readdirSync(P.apps)) { const p = path.join(P.apps, n); if (p !== keep) targets.push(p); }
  if (fs.existsSync(P.tmp)) targets.push(P.tmp);
  if (!targets.length) return;
  log(`Räume ${targets.length} alte Version(en) im Hintergrund auf …`);
  const cmd = targets.map((t) => `rd /s /q "\\\\?\\${t}"`).join(' & ');
  try { spawn('cmd.exe', ['/d', '/s', '/c', `"${cmd}"`], { detached: true, stdio: 'ignore', windowsHide: true, windowsVerbatimArguments: true }).unref(); }
  catch (e) { log('Aufräumen nicht gestartet: ' + e.message); }
}

function extractZip(buf, dest) {
  try { new AdmZip(buf).extractAllTo(dest, true); }
  catch (e) {
    if (e && ['EPERM', 'EBUSY', 'EACCES', 'ENOSPC'].includes(e.code)) throw e;
    throw new LauncherError('Die heruntergeladene ZIP-Datei ist beschädigt',
      'Der Download ist unvollständig angekommen oder wurde von einem Virenscanner verändert.',
      'Versuche es erneut. Bleibt es so, Virenscanner kurz pausieren.', { details: String(e && e.message) });
  }
}

// ---------- Node.js (portabel, kein Admin nötig) ----------
async function ensureNode() {
  const nodeExe = path.join(P.node, 'node.exe');
  if (fs.existsSync(nodeExe) && fs.existsSync(path.join(P.node, 'node_modules', 'npm', 'bin', 'npm-cli.js'))) {
    step('node', 'ok', 'Node.js vorhanden'); return;
  }
  step('node', 'run', 'Node.js wird heruntergeladen …');
  const arch = process.arch === 'arm64' ? 'arm64' : 'x64';
  const idx = JSON.parse((await download('https://nodejs.org/dist/index.json', { label: 'Node-Versionsliste' })).toString('utf8'));
  const entry = idx.find((r) => r.lts && r.version.startsWith('v22.') && r.files.includes(`win-${arch}-zip`))
    || idx.find((r) => r.lts && r.files.includes(`win-${arch}-zip`));
  if (!entry) throw new LauncherError('Keine passende Node.js-Version gefunden', 'nodejs.org hat keine Windows-ZIP-Version für dein System gelistet.', 'Installiere Node.js LTS manuell von nodejs.org und starte den Launcher erneut.');
  log(`Node.js ${entry.version} wird geladen …`);
  const buf = await download(`https://nodejs.org/dist/${entry.version}/node-${entry.version}-win-${arch}.zip`, { progressStep: 'node', label: `Node.js ${entry.version}` });
  step('node', 'run', 'Node.js wird entpackt …');
  const tmpN = path.join(P.root, '_tmp_node');
  rmrf(tmpN); rmrf(P.node);
  extractZip(buf, tmpN);
  const inner = fs.readdirSync(tmpN).find((n) => n.startsWith('node-'));
  fs.renameSync(path.join(tmpN, inner), P.node);
  rmrf(tmpN);
  step('node', 'ok', `Node.js ${entry.version} installiert`);
}

// ---------- npm install ----------
function analyzeNpmFailure(code, tail) {
  const t = tail.join('\n');
  const details = tail.slice(-18).join('\n');
  if (/ETIMEDOUT|ENOTFOUND|EAI_AGAIN|ECONNRESET|network|socket hang up/i.test(t)) return new LauncherError('Pakete konnten nicht geladen werden (Netzwerk)',
    'Während der Installation brach die Verbindung zu npm/GitHub ab oder war zu langsam.', 'Internet prüfen, VPN aus, dann "Erneut versuchen".', { details });
  if (/EPERM|EBUSY|EACCES/i.test(t)) return new LauncherError('Windows blockiert die Installation (Zugriff verweigert)',
    'Meist stört der Virenscanner (z. B. Defender) beim Schreiben von Programmdateien.', `Füge den Ordner ${P.root} in Windows-Sicherheit → Virenschutz → Ausschlüsse hinzu, dann "Erneut versuchen".`, { details });
  if (/ENOSPC/i.test(t)) return new LauncherError('Speicherplatz voll', 'Die Festplatte ist voll.', 'Platz schaffen und erneut versuchen.', { details });
  if (/electron/i.test(t) && /(download|install\.js|checksum|HTTPError)/i.test(t)) return new LauncherError('Electron konnte nicht heruntergeladen werden',
    'Electron (die Grundlage der Jarvis-Oberfläche, ~100 MB) wird von GitHub geladen. Das ist fehlgeschlagen.', 'Internet/VPN/Firewall prüfen und "Erneut versuchen".', { details });
  return new LauncherError(`npm-Installation fehlgeschlagen (Code ${code})`,
    'Ein Paket konnte nicht installiert werden. Die letzten Zeilen der Ausgabe stehen unter "Technische Details".', 'Klicke auf "Neu installieren". Bleibt es so, schicke mir die Details.', { details });
}

function runNpm(cwd, args) {
  return new Promise((resolve, reject) => {
    const nodeExe = path.join(P.node, 'node.exe');
    const npmCli = path.join(P.node, 'node_modules', 'npm', 'bin', 'npm-cli.js');
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    const pk = Object.keys(env).find((k) => k.toLowerCase() === 'path') || 'PATH';
    env[pk] = P.node + path.delimiter + (env[pk] || '');
    env.npm_config_update_notifier = 'false'; env.npm_config_fund = 'false'; env.npm_config_audit = 'false';
    const child = spawn(nodeExe, [npmCli, ...args], { cwd, env, windowsHide: true });
    const tail = []; let buf = '';
    const feed = (d) => {
      buf += d.toString(); const lines = buf.split(/\r?\n/); buf = lines.pop();
      for (const l of lines) { if (!l.trim()) continue; tail.push(l); if (tail.length > 80) tail.shift(); log('npm: ' + l); }
    };
    child.stdout.on('data', feed); child.stderr.on('data', feed);
    const killer = setTimeout(() => child.kill(), 20 * 60 * 1000);
    child.on('error', (e) => { clearTimeout(killer); reject(new LauncherError('Node.js konnte nicht gestartet werden', 'Die portable Node.js-Datei ist beschädigt oder wird blockiert.', 'Lösche den Ordner "node" unter ' + P.root + ' und starte neu (wird neu geladen).', { details: e.message })); });
    child.on('close', (code) => { clearTimeout(killer); code === 0 ? resolve() : reject(analyzeNpmFailure(code, tail)); });
  });
}

// ---------- Konfiguration ----------
function writeDesktopConfig(desktopDir) {
  const base = readJson(path.join(desktopDir, 'config.example.json')) || {};
  const user = readJson(P.config) || {};
  writeJson(path.join(desktopDir, 'config.json'), { ...base, ...user });
}

function normalizeServer(v) {
  v = (v || '').trim();
  if (!v) return '';
  if (/^wss?:\/\//i.test(v)) return v;
  if (v.includes(':')) return `ws://${v}/ws`;
  return `ws://${v}:8765/ws`;
}

// ---------- Hauptablauf ----------
let running = false;
async function run({ force = false } = {}) {
  if (running) return;
  running = true;
  ['settings', 'check', 'node', 'install', 'start'].forEach((id) => step(id, 'idle', ''));
  send('hide-error'); send('progress', null);
  try {
    if (process.platform !== 'win32') throw new LauncherError('Nur für Windows', 'Dieser Launcher ist für Windows gebaut.', 'Starte ihn auf dem Windows-Laptop.');

    // 1) Einstellungen
    step('settings', 'run', 'Einstellungen prüfen …');
    const s = readJson(P.settings);
    const user = readJson(P.config) || {};
    if (!s || !s.repo || !user.server || !user.token) {
      step('settings', 'wait', 'Bitte Einstellungen eintragen');
      send('need-settings', { values: currentSettings(), first: true });
      return;
    }
    step('settings', 'ok', `Repo: ${s.repo} (${s.branch})`);

    // 2) Update suchen
    step('check', 'run', 'Suche nach Updates auf GitHub …');
    const st = readJson(P.state) || {};
    let desktopDir = desktopDirOf();
    const installed = !!(desktopDir && fs.existsSync(electronExe(desktopDir)) && st.sha);
    let remoteSha = null; let offline = false;
    try { remoteSha = await getRemoteSha(s); }
    catch (e) {
      if (e.offline && installed) { offline = true; log('Kein Internet – starte die vorhandene Version.'); }
      else throw e;
    }
    const needUpdate = force || !installed || (remoteSha && st.sha !== remoteSha);
    step('check', 'ok', offline ? 'Offline – vorhandene Version wird genutzt'
      : needUpdate ? (installed ? 'Neue Version gefunden!' : 'Erstinstallation') : 'Du hast die neueste Version');

    if (needUpdate) {
      // 3) Code laden (erst laden, dann löschen -> bei Fehler bleibt die alte Version heil)
      step('install', 'run', 'Neue Version wird heruntergeladen …');
      rmrf(P.tmp); fs.mkdirSync(P.tmp, { recursive: true });
      const zip = await download(`https://api.github.com/repos/${s.repo}/zipball/${encodeURI(s.branch)}`,
        { headers: ghHeaders(s), gh: s, progressStep: 'install', label: 'Jarvis-Code' });
      step('install', 'run', 'Entpacken …');
      extractZip(zip, P.tmp);
      const top = fs.readdirSync(P.tmp).map((n) => path.join(P.tmp, n)).find((p) => fs.statSync(p).isDirectory());
      if (!top || !findDir(top, 'jarvis-desktop')) throw new LauncherError('Ordner "jarvis-desktop" fehlt im Repository',
        'Der Download war erfolgreich, aber im Repo liegt kein Ordner namens "jarvis-desktop".', 'Lade deinen Projektordner so hoch, dass "jarvis-desktop" und "jarvis-pi" direkt im Repo liegen (siehe Anleitung).');

      // 4) Node
      await ensureNode();

      // 5) Neue Version in einen NEUEN Ordner stellen – die alte Version wird nicht angefasst (kein "Ordner gesperrt" mehr)
      step('install', 'run', 'Jarvis wird beendet …');
      await stopJarvis();
      fs.mkdirSync(P.apps, { recursive: true });
      const newTop = path.join(P.apps, `${(remoteSha || 'local').slice(0, 7)}-${Date.now().toString(36)}`);
      step('install', 'run', 'Neue Version wird eingerichtet …');
      moveDir(top, newTop);
      rmrf(P.tmp);
      desktopDir = findDir(newTop, 'jarvis-desktop');
      step('install', 'run', 'Electron & Pakete werden installiert (kann 2–5 Minuten dauern) …');
      await runNpm(desktopDir, ['install', '--omit=dev', '--no-audit', '--no-fund']);
      if (!fs.existsSync(electronExe(desktopDir))) throw new LauncherError('Electron fehlt nach der Installation',
        'npm lief durch, aber die Datei electron.exe wurde nicht angelegt (meist hat der Virenscanner sie sofort entfernt).', `Ordner ${P.root} im Virenschutz ausnehmen und "Neu installieren" klicken.`);
      writeDesktopConfig(desktopDir);
      writeJson(P.state, { sha: remoteSha, dir: newTop, installedAt: new Date().toISOString() }); // erst jetzt zeigt der Launcher auf die neue Version
      step('install', 'ok', 'Installation abgeschlossen');
    } else {
      step('node', 'skip', 'Nicht nötig'); step('install', 'skip', 'Nicht nötig');
      writeDesktopConfig(desktopDir); // Einstellungen immer aktuell halten
    }

    // 6) Starten
    step('start', 'run', 'Jarvis wird gestartet …');
    if (!needUpdate && await jarvisRunning()) {
      step('start', 'ok', 'Jarvis läuft bereits');
    } else {
      const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
      const child = spawn(electronExe(desktopDir), ['.'], { cwd: desktopDir, detached: true, stdio: 'ignore', env });
      child.on('error', (e) => log('Start-Fehler: ' + e.message));
      child.unref();
      step('start', 'ok', 'Jarvis gestartet');
    }
    send('progress', 1);
    send('done', needUpdate ? 'Fertig – Jarvis ist auf dem neuesten Stand und läuft.' : 'Jarvis läuft.');
    try { cleanupOld(desktopDir); } catch (e) { log('Aufräumen übersprungen: ' + e.message); }
    await sleep(2500);
    app.quit();
  } catch (e) {
    const info = describeError(e);
    log(`FEHLER: ${info.title} – ${info.details || ''}`);
    send('error', { title: info.title, what: info.what, fix: info.fix, details: info.details, settings: info.settings });
  } finally {
    running = false;
  }
}

function currentSettings() {
  const s = readJson(P.settings) || {}; const u = readJson(P.config) || {};
  return { repo: s.repo || '', branch: s.branch || 'main', ghToken: s.ghToken || '', server: u.server || '', token: u.token || '' };
}

// ---------- Fenster & IPC ----------
function createWindow() {
  win = new BrowserWindow({
    width: 640, height: 720, resizable: false, autoHideMenuBar: true, title: 'Jarvis Setup', backgroundColor: '#070d14',
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true },
  });
  win.setMenuBarVisibility(false);
  win.loadFile('index.html');
  win.webContents.once('did-finish-load', () => run({ force: process.argv.includes('--force') }));
}

ipcMain.handle('get-settings', () => currentSettings());
ipcMain.handle('save-settings', (_e, v) => {
  const repo = String(v.repo || '').trim().replace(/^https?:\/\/github\.com\//i, '').replace(/\.git$/i, '').replace(/\/$/, '');
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) return { ok: false, msg: 'Repo bitte als "benutzername/repository" angeben (z. B. jonas/jarvis).' };
  const server = normalizeServer(v.server);
  const token = String(v.token || '').trim();
  if (!server) return { ok: false, msg: 'Bitte die Tailscale-IP des Raspberry Pi angeben (z. B. 100.64.12.34).' };
  if (!token) return { ok: false, msg: 'Bitte den Jarvis-Token angeben (derselbe wie JARVIS_TOKEN auf dem Pi).' };
  writeJson(P.settings, { repo, branch: String(v.branch || 'main').trim() || 'main', ghToken: String(v.ghToken || '').trim() });
  writeJson(P.config, { ...(readJson(P.config) || {}), server, token });
  setImmediate(() => run());
  return { ok: true };
});
ipcMain.handle('retry', (_e, opts) => { run(opts || {}); });
ipcMain.handle('open-log', () => shell.openPath(P.log));
ipcMain.handle('open-folder', () => shell.openPath(P.root));
ipcMain.handle('quit', () => app.quit());

if (gotLock) app.whenReady().then(createWindow);
app.on('window-all-closed', () => app.quit());
