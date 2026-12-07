'use strict';
/**
 * PC-Scan für das Wissens-Netz. Liest NUR Datei-/Ordnernamen (readdir) und Änderungsdaten von Projektordnern.
 * Es wird nie eine Datei geöffnet. .env, Schlüssel, Passwort-Dateien und Credential-Ordner werden komplett übersprungen
 * (nicht einmal der Name taucht auf).
 */
const fs = require('fs');
const path = require('path');
const os = require('os');

const SECRET_FILE = /(^\.env|\.(pem|key|pfx|p12|kdbx|ppk|jks|keystore|gpg|asc)$|^id_(rsa|ed25519|dsa|ecdsa)|secret|credential|passw|token)/i;
const SECRET_DIR = new Set(['.ssh', '.aws', '.azure', '.kube', '.gnupg', '.gpg', 'secrets', '.secrets', 'credentials']);
const SKIP_DIR = new Set(['node_modules', '.git', '.venv', 'venv', '__pycache__', 'site-packages', 'dist', 'build', 'target', '.next', '.nuxt',
  '.cache', '.gradle', '.idea', 'pods', 'vendor', 'bower_components', '.terraform', '$recycle.bin', 'system volume information', 'windows',
  'windows.old', 'winsxs', 'programdata', 'appdata', 'recovery', 'perflogs', 'msocache', 'config.msi', 'boot', 'drivers', 'temp', 'tmp',
  'onedrivetemp', '$windows.~bt', '$winreagent', 'intel', 'amd', 'nvidia', 'documents and settings']);
const PROGRAM_DIRS = new Set(['program files', 'program files (x86)']);
const LAUNCHER_DIRS = new Set(['epic games', 'gog games', 'riot games', 'xboxgames', 'ea games', 'origin games', 'ubisoft game launcher', 'rockstar games', 'games', 'itch']);
const STRONG = { 'package.json': 'package.json', 'requirements.txt': 'requirements.txt', 'pyproject.toml': 'pyproject.toml', 'setup.py': 'setup.py',
  'cargo.toml': 'Cargo.toml', 'go.mod': 'go.mod', 'pom.xml': 'pom.xml', 'build.gradle': 'build.gradle', 'build.gradle.kts': 'build.gradle.kts',
  'cmakelists.txt': 'CMakeLists.txt', 'platformio.ini': 'platformio.ini', 'project.godot': 'project.godot', 'composer.json': 'composer.json',
  'gemfile': 'Gemfile', 'pubspec.yaml': 'pubspec.yaml', 'projectsettings': 'ProjectSettings', '.git': '.git', 'wrangler.toml': 'wrangler.toml',
  'render.yaml': 'render.yaml', 'vercel.json': 'vercel.json', 'docker-compose.yml': 'docker-compose.yml' };
const WEAK = { 'index.html': 'index.html', 'dockerfile': 'Dockerfile', 'tsconfig.json': 'tsconfig.json', 'makefile': 'Makefile', 'main.py': 'main.py', 'bot.py': 'bot.py' };
const STRONG_EXT = { '.sln': '.sln', '.csproj': '.csproj', '.uproject': '.uproject' };
const CREATIVE_EXT = new Set(['.prproj', '.drp', '.aep', '.kdenlive', '.blend', '.psd', '.xcf', '.kra', '.flp', '.als', '.unitypackage', '.fig']);
const CODE_EXT = new Set(['py', 'js', 'ts', 'html', 'css', 'java', 'cs', 'cpp', 'c', 'rs', 'go', 'gd', 'lua', 'php', 'kt', 'swift', 'sh']);
const DOT_TOOLS = new Set(['.vscode', '.cursor', '.docker', '.ollama', '.minecraft', '.platformio', '.android', '.conda', '.nvm', '.cargo', '.rustup', '.npm', '.gradle', '.arduino15', '.thunderbird', '.obs-studio']);
const USER_DIRS = ['Desktop', 'Documents', 'Downloads', 'Pictures', 'Videos', 'Music'];
const NOISE_APPDATA = /(cache|crash|temp|logs?|telemetry|microsoft|packages|programs|^d3d|^nvidia|^intel|^amd|^npm|^pip|^python|^pypoetry|^nuget|^electron|^squirrel)/i;

const depthOf = { flach: 4, normal: 6, tief: 9 };
const tick = () => new Promise((r) => setImmediate(r));
const mtimeIso = (p) => { try { return fs.statSync(p).mtime.toISOString(); } catch { return ''; } };
const safeRead = (d) => { try { return fs.readdirSync(d, { withFileTypes: true }); } catch { return null; } };

function detect(ents) {
  const markers = []; let weak = 0;
  for (const e of ents) {
    const n = e.name.toLowerCase();
    if (STRONG[n]) markers.push(STRONG[n]);
    else if (WEAK[n]) { weak++; markers.push(WEAK[n]); }
    else if (e.isFile()) { const x = path.extname(n); if (STRONG_EXT[x]) markers.push(STRONG_EXT[x]); }
  }
  const strong = markers.filter((m) => !Object.values(WEAK).includes(m)).length;
  return strong >= 1 || weak >= 2 ? markers : null;
}

async function deepScan({ depth = 'normal', drives = 'all', exclude = [], onProgress = () => {}, isCancelled = () => false, extra = {} } = {}) {
  const t0 = Date.now();
  const maxDepth = depthOf[depth] || 6;
  const budgetMs = depth === 'tief' ? 240000 : depth === 'flach' ? 45000 : 120000;
  const home = os.homedir();
  const homeRe = new RegExp(home.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi');
  const anon = (p) => String(p).replace(homeRe, '~').replace(/\\/g, '/');
  const userName = path.basename(home);
  const excl = (exclude || []).map((x) => String(x).trim().toLowerCase()).filter(Boolean);
  const out = { version: 1, host: os.hostname().slice(0, 3) + '…', user: '~', projects: [], games: [], apps: extra.apps || [], startmenu: [], appdata: [], creative: [], folders: {}, hw: extra.hw || {}, stats: {} };
  let dirs = 0; let files = 0; let last = 0; let aborted = '';
  const gameSeen = new Set(); const projSeen = new Set(); const creativeSeen = new Set();

  const addGame = (name, source, p) => { const k = name.toLowerCase(); if (!gameSeen.has(k) && !SECRET_FILE.test(name) && out.games.length < 200) { gameSeen.add(k); out.games.push({ name, source, path: anon(p) }); } };
  const listGames = (dir, source) => { const ents = safeRead(dir); if (ents) for (const e of ents) if (e.isDirectory() && !SKIP_DIR.has(e.name.toLowerCase())) addGame(e.name, source, path.join(dir, e.name)); };

  const progress = () => { const now = Date.now(); if (now - last > 400) { last = now; onProgress({ dirs, files, projects: out.projects.length, games: out.games.length, ms: now - t0 }); } };
  const limit = () => {
    if (isCancelled()) { aborted = 'abgebrochen'; return true; }
    if (Date.now() - t0 > budgetMs) { aborted = 'Zeitlimit erreicht (Ergebnis ist unvollständig)'; return true; }
    if (dirs > 400000) { aborted = 'Eintragslimit erreicht'; return true; }
    return false;
  };

  function addProject(dir, ents, markers) {
    const key = dir.toLowerCase();
    if (projSeen.has(key) || out.projects.length >= 250) return;
    projSeen.add(key);
    const langs = {}; const top = []; const sub = [];
    for (const e of ents) {
      if (SECRET_FILE.test(e.name) || SECRET_DIR.has(e.name.toLowerCase())) continue;
      if (top.length < 25) top.push(e.isDirectory() ? e.name + '/' : e.name);
      if (e.isFile()) { const x = path.extname(e.name).slice(1).toLowerCase(); if (CODE_EXT.has(x)) langs[x] = (langs[x] || 0) + 1; }
      else if (e.isDirectory() && sub.length < 12 && !SKIP_DIR.has(e.name.toLowerCase()) && !SECRET_DIR.has(e.name.toLowerCase())) {
        const inner = safeRead(path.join(dir, e.name)); const m = inner && detect(inner);
        if (m) sub.push({ name: e.name, markers: m.slice(0, 4) });
      }
    }
    out.projects.push({ path: anon(dir), name: path.basename(dir), markers: markers.slice(0, 6), langs, top, sub, mtime: mtimeIso(dir), files: ents.length });
  }

  async function walk(dir, d, isProgramDir) {
    if (limit()) return;
    const ents = safeRead(dir);
    if (!ents) return;
    dirs++; files += ents.length;
    if (dirs % 150 === 0) { progress(); await tick(); }

    const base = path.basename(dir).toLowerCase();
    if (base === 'steamapps') { listGames(path.join(dir, 'common'), 'Steam'); return; }
    if (LAUNCHER_DIRS.has(base) && d > 0) { listGames(dir, path.basename(dir)); return; }

    for (const e of ents) { // Kreativ-Projektdateien (nur Namen)
      if (e.isFile() && CREATIVE_EXT.has(path.extname(e.name).toLowerCase()) && !SECRET_FILE.test(e.name) && out.creative.length < 80 && !creativeSeen.has(path.join(dir, e.name)) && creativeSeen.add(path.join(dir, e.name)))
        out.creative.push({ name: e.name, ext: path.extname(e.name), where: anon(dir) });
    }
    if (!isProgramDir) {
      const markers = detect(ents);
      if (markers) { addProject(dir, ents, markers); return; }
    }
    if (d >= maxDepth) return;
    for (const e of ents) {
      if (!e.isDirectory()) continue;
      const n = e.name.toLowerCase();
      if (SKIP_DIR.has(n) && !PROGRAM_DIRS.has(n)) continue;
      if (SECRET_DIR.has(n) || n.startsWith('.') || excl.some((x) => n.includes(x) || path.join(dir, e.name).toLowerCase().includes(x))) continue;
      if (PROGRAM_DIRS.has(n)) { await programDir(path.join(dir, e.name)); continue; }
      await walk(path.join(dir, e.name), d + 1, false);
      if (limit()) return;
    }
  }

  // Program Files: nur Launcher-/Steam-Ordner betrachten (Programmnamen kommen aus der Registry)
  async function programDir(dir) {
    const ents = safeRead(dir) || [];
    for (const e of ents) {
      if (!e.isDirectory()) continue;
      const n = e.name.toLowerCase();
      if (n === 'steam') { const sa = path.join(dir, e.name, 'steamapps'); if (fs.existsSync(sa)) listGames(path.join(sa, 'common'), 'Steam'); }
      else if (LAUNCHER_DIRS.has(n)) listGames(path.join(dir, e.name), e.name);
      else if (out.startmenu.length < 250 && !SECRET_FILE.test(e.name)) out.startmenu.push(e.name);
    }
  }

  // ---------- Laufwerke ----------
  let roots = [];
  for (let c = 67; c <= 90; c++) { const r = String.fromCharCode(c) + ':\\'; if (drives === 'c' && c !== 67) continue; if (fs.existsSync(r)) roots.push(r); }
  if (process.platform !== 'win32') roots = [home];

  // 1) Benutzerordner zuerst (wichtigste Daten), mit Dateistatistik
  for (const name of USER_DIRS) {
    const dir = path.join(home, name); const ents = safeRead(dir);
    if (!ents) continue;
    const exts = {}; const topNames = [];
    for (const e of ents) {
      if (SECRET_FILE.test(e.name) || SECRET_DIR.has(e.name.toLowerCase())) continue;
      if (e.isFile()) { const x = path.extname(e.name).slice(1).toLowerCase() || 'ohne'; exts[x] = (exts[x] || 0) + 1; }
      if (topNames.length < 30) topNames.push(e.isDirectory() ? e.name + '/' : e.name);
    }
    out.folders[name] = { count: ents.length, exts: Object.fromEntries(Object.entries(exts).sort((a, b) => b[1] - a[1]).slice(0, 8)), top: topNames };
  }
  for (const n of [path.join(home, 'Documents', 'My Games'), path.join(home, 'Saved Games')]) listGames(n, 'Windows');
  const hd = safeRead(home) || [];
  for (const e of hd) if (e.isDirectory() && DOT_TOOLS.has(e.name.toLowerCase())) out.appdata.push(e.name.slice(1));
  for (const base of [path.join(home, 'AppData', 'Roaming'), path.join(home, 'AppData', 'Local')]) { // nur Ordnernamen als Hinweis auf genutzte Programme
    for (const e of safeRead(base) || []) if (e.isDirectory() && !NOISE_APPDATA.test(e.name) && !SECRET_FILE.test(e.name) && out.appdata.length < 150) out.appdata.push(e.name);
  }
  // Startmenü-Verknüpfungen (Programmnamen)
  for (const sm of [path.join(process.env.ProgramData || 'C:\\ProgramData', 'Microsoft', 'Windows', 'Start Menu', 'Programs'), path.join(process.env.APPDATA || '', 'Microsoft', 'Windows', 'Start Menu', 'Programs')]) {
    const stack = [[sm, 0]];
    while (stack.length && out.startmenu.length < 250) {
      const [d0, dd] = stack.pop(); const ents = safeRead(d0) || [];
      for (const e of ents) { if (e.isDirectory() && dd < 2) stack.push([path.join(d0, e.name), dd + 1]); else if (e.isFile() && /\.lnk$/i.test(e.name) && !/uninstall|deinstall|readme|hilfe|help/i.test(e.name)) out.startmenu.push(e.name.replace(/\.lnk$/i, '')); }
    }
  }

  // 2) Dateisystem durchlaufen: erst das Benutzerverzeichnis, dann die Laufwerke
  await walk(home, 0, false);
  for (const r of roots) {
    if (limit()) break;
    const top = safeRead(r) || [];
    if (r.toLowerCase().startsWith('c')) { /* C: nur Wurzel-Ordner, das Benutzerverzeichnis ist schon dran */ }
    for (const e of top) {
      if (!e.isDirectory() || limit()) continue;
      const n = e.name.toLowerCase(); const full = path.join(r, e.name);
      if (n === 'users') continue;
      if (PROGRAM_DIRS.has(n)) { await programDir(full); continue; }
      if (SKIP_DIR.has(n) || SECRET_DIR.has(n) || n.startsWith('.')) continue;
      if (n === 'steamlibrary' || n === 'steam') { listGames(path.join(full, 'steamapps', 'common'), 'Steam'); continue; }
      if (excl.some((x) => n.includes(x))) continue;
      await walk(full, 1, false);
    }
  }
  progress();
  out.stats = { dirs, files, projects: out.projects.length, games: out.games.length, ms: Date.now() - t0, depth, aborted, user: userName ? '(anonymisiert)' : '' };
  return out;
}

module.exports = { deepScan };
