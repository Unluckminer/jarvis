const $ = (id) => document.getElementById(id);
const order = ['settings', 'check', 'node', 'install', 'start'];
const state = {};
let stepFrac = 0;

function updateBar() {
  let done = 0;
  for (const id of order) if (state[id] === 'ok' || state[id] === 'skip') done++;
  const cur = order.find((id) => state[id] === 'run');
  const pct = Math.min(100, ((done + (cur ? stepFrac : 0)) / order.length) * 100);
  $('barfill').style.width = pct + '%';
}

function showOnly(name) {
  $('settings').hidden = name !== 'settings';
  $('error').hidden = name !== 'error';
  $('progress').hidden = name === 'settings';
}

window.launcher.onEvent((type, d) => {
  if (type === 'step') {
    state[d.id] = d.state; stepFrac = 0;
    const li = document.querySelector(`li[data-step="${d.id}"]`);
    li.className = d.state; li.querySelector('em').textContent = d.text || '';
    updateBar();
  } else if (type === 'log') {
    const l = $('log'); l.textContent += d + '\n'; l.scrollTop = l.scrollHeight;
  } else if (type === 'detail') {
    $('detail').textContent = d;
  } else if (type === 'progress') {
    if (d === null) { stepFrac = 0; $('barfill').style.width = '0'; $('done').hidden = true; } else if (d === 1) { $('barfill').style.width = '100%'; } else { stepFrac = d; updateBar(); }
  } else if (type === 'need-settings') {
    fillSettings(d.values, d.first);
  } else if (type === 'hide-error') {
    showOnly('progress');
  } else if (type === 'error') {
    $('e-title').textContent = d.title; $('e-what').textContent = d.what; $('e-fix').textContent = d.fix;
    $('e-details').textContent = d.details || '(keine)';
    $('b-settings').hidden = false;
    const cur = order.find((id) => state[id] === 'run'); if (cur) { state[cur] = 'err'; document.querySelector(`li[data-step="${cur}"]`).className = 'err'; }
    $('detail').textContent = '';
    showOnly('error');
  } else if (type === 'done') {
    $('done').textContent = d; $('done').hidden = false; $('detail').textContent = '';
  }
});

function fillSettings(v, first) {
  $('f-repo').value = v.repo; $('f-branch').value = v.branch || 'main'; $('f-gh').value = v.ghToken;
  $('f-server').value = v.server.replace(/^wss?:\/\//, '').replace(/:8765\/ws$/, ''); $('f-token').value = v.token;
  $('settings-hint').textContent = first ? 'Willkommen! Das brauchst du nur einmal einzutragen.' : 'Änderungen werden gespeichert und die Installation startet neu.';
  $('settings-msg').textContent = '';
  showOnly('settings');
}

$('b-save').onclick = async () => {
  const r = await window.launcher.saveSettings({
    repo: $('f-repo').value, branch: $('f-branch').value, ghToken: $('f-gh').value,
    server: $('f-server').value, token: $('f-token').value,
  });
  if (!r.ok) $('settings-msg').textContent = r.msg; else showOnly('progress');
};
$('b-retry').onclick = () => { showOnly('progress'); window.launcher.retry({}); };
$('b-force').onclick = () => { showOnly('progress'); window.launcher.retry({ force: true }); };
$('b-settings').onclick = async () => fillSettings(await window.launcher.getSettings(), false);
$('b-log').onclick = () => window.launcher.openLog();
$('b-quit').onclick = () => window.launcher.quit();
