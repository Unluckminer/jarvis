// Pixel-Effekte: grob gerasterte Partikel, Pixel-Auflösung beim Tab-Wechsel, Scan-Streifen, Staub, Glitch, kleine Klänge.
// Leistung: eigene kleine Canvas (1 Pixel = 3 Bildschirmpixel), läuft nur solange etwas zu sehen ist.
(() => {
  'use strict';
  const SCALE = 3;
  const hud = document.getElementById('hud');
  const cv = document.getElementById('fx');
  const ctx = cv.getContext('2d');
  const sysReduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  let level = 'full', reduce = sysReduce, accent = [61, 240, 255];
  let w = 0, h = 0, raf = 0, last = 0, ambientAcc = 0, sweepOn = false, sweepY = 0, soundOn = false, actx = null;
  const parts = []; const blocks = []; const dust = [];
  const rgba = (c, a) => `rgba(${c[0]},${c[1]},${c[2]},${a})`;
  const on = () => level !== 'off' && !reduce;

  function size() {
    const r = hud.getBoundingClientRect();
    w = Math.max(1, Math.ceil(r.width / SCALE)); h = Math.max(1, Math.ceil(r.height / SCALE));
    if (cv.width !== w || cv.height !== h) { cv.width = w; cv.height = h; }
    if (!dust.length) for (let i = 0; i < 34; i++) dust.push({ x: Math.random() * w, y: Math.random() * h, v: 1.5 + Math.random() * 4, a: 0.1 + Math.random() * 0.25 });
  }
  new ResizeObserver(size).observe(hud); size();

  function wake() { if (!raf && on()) { last = performance.now(); raf = requestAnimationFrame(frame); } }
  function frame(now) {
    raf = 0;
    const dt = Math.min(0.05, (now - last) / 1000); last = now;
    ctx.clearRect(0, 0, w, h);
    const ambient = level === 'full' && !document.hidden;
    if (ambient) { // Staub: nur 15 Bilder/s neu berechnen, sonst reicht Zeichnen
      for (const d of dust) { d.y -= d.v * dt; if (d.y < 0) { d.y = h; d.x = Math.random() * w; } ctx.fillStyle = rgba(accent, d.a); ctx.fillRect(d.x | 0, d.y | 0, 1, 1); }
    }
    for (let i = parts.length - 1; i >= 0; i--) {
      const p = parts[i]; p.life -= dt;
      if (p.life <= 0) { parts.splice(i, 1); continue; }
      p.vy += 60 * dt; p.x += p.vx * dt; p.y += p.vy * dt;
      ctx.fillStyle = rgba(p.c, Math.min(1, p.life / p.max * 1.4)); ctx.fillRect(p.x | 0, p.y | 0, p.s, p.s);
    }
    for (let i = blocks.length - 1; i >= 0; i--) {
      const b = blocks[i]; b.delay -= dt;
      if (b.delay > 0) { ctx.fillStyle = rgba([5, 11, 20], 0.9); ctx.fillRect(b.x, b.y, b.s, b.s); continue; }
      b.life -= dt;
      if (b.life <= 0) { blocks.splice(i, 1); continue; }
      const a = b.life / b.max; ctx.fillStyle = b.hot ? rgba(accent, a * 0.8) : rgba([5, 11, 20], a * 0.9); ctx.fillRect(b.x, b.y, b.s, b.s);
    }
    if (sweepOn) {
      sweepY += 55 * dt; if (sweepY > h + 6) sweepY = -4;
      for (let t = 0; t < 5; t++) { const yy = (sweepY - t * 1.2) | 0; for (let x = 0; x < w; x++) if (Math.random() < 0.55 - t * 0.1) { ctx.fillStyle = rgba(accent, 0.5 - t * 0.09); ctx.fillRect(x, yy, 1, 1); } }
    }
    if (ambient || parts.length || blocks.length || sweepOn) raf = requestAnimationFrame(frame);
  }

  const FX = {
    setLevel(l, reduceMotion) { level = l; reduce = sysReduce || !!reduceMotion; if (!on()) { parts.length = blocks.length = 0; ctx.clearRect(0, 0, w, h); sweepOn = false; } else wake(); },
    setAccent(rgb) { accent = rgb; },
    setSound(v) { soundOn = !!v; },
    burst(x, y, n = 14, color) { // x, y in Bildschirmpixeln relativ zum HUD
      if (!on()) return;
      const c = color || accent, max = 0.55;
      for (let i = 0; i < n; i++) { const a = Math.random() * 6.283, v = 12 + Math.random() * 38; parts.push({ x: x / SCALE, y: y / SCALE, vx: Math.cos(a) * v, vy: Math.sin(a) * v - 14, life: max * (0.5 + Math.random() * 0.5), max, c, s: Math.random() < 0.25 ? 2 : 1 }); }
      wake();
    },
    burstAt(el, n, color) { if (!el) return; const r = el.getBoundingClientRect(), hr = hud.getBoundingClientRect(); this.burst(r.left - hr.left + r.width / 2, r.top - hr.top + r.height / 2, n, color); },
    dissolve(el) { // Pixel-Übergang über einem Bereich (z. B. beim Tab-Wechsel)
      if (!on() || level === 'off') return;
      const r = el.getBoundingClientRect(), hr = hud.getBoundingClientRect(), cell = 3;
      const x0 = Math.floor((r.left - hr.left) / SCALE), y0 = Math.floor((r.top - hr.top) / SCALE), cw = Math.ceil(r.width / SCALE), ch = Math.ceil(r.height / SCALE);
      for (let y = 0; y < ch; y += cell) for (let x = 0; x < cw; x += cell) blocks.push({ x: x0 + x, y: y0 + y, s: cell, delay: Math.random() * 0.22 + (x / cw) * 0.12, life: 0.28, max: 0.28, hot: Math.random() < 0.12 });
      wake();
    },
    sweep(v) { sweepOn = !!v && on(); if (sweepOn) { sweepY = -4; wake(); } },
    glitch(el) { if (level !== 'full' || reduce || !el) return; el.classList.remove('glitch'); void el.offsetWidth; el.classList.add('glitch'); },
    blip(freq = 660, ms = 60) {
      if (!soundOn) return;
      try {
        actx = actx || new (window.AudioContext || window.webkitAudioContext)();
        const o = actx.createOscillator(), g = actx.createGain();
        o.type = 'square'; o.frequency.value = freq; g.gain.value = 0.015;
        o.connect(g); g.connect(actx.destination); o.start(); o.stop(actx.currentTime + ms / 1000);
      } catch { /* Audio nicht verfügbar */ }
    },
  };
  document.addEventListener('visibilitychange', () => { if (!document.hidden) wake(); });
  window.FX = FX;
})();
