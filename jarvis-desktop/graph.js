// Kleine Canvas-Graph-Engine für Subagent-Netz (mode "ring") und System-Netz (mode "force").
(() => {
  'use strict';
  const TAU = Math.PI * 2;
  const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const PAL = { cyan: [61, 240, 255], blue: [47, 123, 255], ok: [93, 255, 192], warn: [255, 183, 74], bad: [255, 93, 115], dim: [126, 164, 187], violet: [176, 124, 255], pink: [255, 120, 200] };
  const rgba = (c, a) => `rgba(${c[0]},${c[1]},${c[2]},${a})`;

  class Net {
    constructor(canvas, tip, opts = {}) {
      this.cv = canvas; this.ctx = canvas.getContext('2d'); this.tip = tip; this.box = canvas.parentElement;
      this.mode = opts.mode || 'force'; this.labels = opts.labels === 'cats' ? 'cats' : !!opts.labels;
      this.nodes = new Map(); this.links = [];
      this.hover = null; this.pin = null; this.tipId = null;
      this.w = 0; this.h = 0; this.dpr = 1; this.t = 0; this.last = 0; this.raf = 0; this.active = false; this.until = 0;
      new ResizeObserver(() => this.resize()).observe(this.box);
      canvas.addEventListener('pointermove', (e) => {
        const id = this.pick(e);
        if (id !== this.hover) { this.hover = id; canvas.classList.toggle('hit', !!id); this.showTip(); this.wake(); }
      });
      canvas.addEventListener('pointerleave', () => { this.hover = null; canvas.classList.remove('hit'); this.showTip(); this.wake(); });
      canvas.addEventListener('click', (e) => {
        const id = this.pick(e);
        this.pin = id && id !== this.pin ? id : null;
        this.showTip(); this.wake();
      });
      this.resize();
    }

    resize() {
      const r = this.box.getBoundingClientRect();
      const w = Math.max(0, Math.round(r.width)), h = Math.max(0, Math.round(r.height));
      const dpr = window.devicePixelRatio || 1;
      if (w === this.w && h === this.h && dpr === this.dpr) return;
      this.w = w; this.h = h; this.dpr = dpr;
      this.cv.width = Math.round(w * dpr); this.cv.height = Math.round(h * dpr);
      this.wake();
    }

    // defs: [{id,label,r,color,hub,pulse,title,status,info[]}], links: [[a,b,{len,label,flow,dash}]]
    setData(defs, links) {
      const seen = new Set();
      for (const d of defs) {
        seen.add(d.id);
        let n = this.nodes.get(d.id);
        if (!n) {
          const cx = this.w / 2, cy = this.h / 2;
          n = { id: d.id, x: cx + (Math.random() - 0.5) * 24, y: cy + (Math.random() - 0.5) * 24, vx: 0, vy: 0, a: 0, phase: Math.random() * TAU };
          this.nodes.set(d.id, n);
        }
        Object.assign(n, { hub: false, pulse: false, info: [], status: '', title: '', label: '' }, d, { dying: false });
      }
      for (const n of this.nodes.values()) if (!seen.has(n.id)) n.dying = true;
      this.links = links || [];
      this.tipId = null; this.showTip(); this.wake();
    }

    start() { if (this.active) return; this.active = true; this.last = performance.now(); this.resize(); this.wake(); }
    stop() { this.active = false; cancelAnimationFrame(this.raf); this.raf = 0; }
    wake() {
      this.until = performance.now() + 1800;
      if (this.active && !this.raf) this.raf = requestAnimationFrame((t) => this.frame(t));
    }
    frame(now) {
      this.raf = 0;
      if (!this.active) return;
      const dt = Math.min(0.05, (now - this.last) / 1000); this.last = now; this.t += dt;
      if (this.w > 0 && this.h > 0) {
        for (const n of this.nodes.values()) {
          n.a += ((n.dying ? 0 : 1) - n.a) * Math.min(1, dt * 5);
          if (n.dying && n.a < 0.03) { this.nodes.delete(n.id); if (this.pin === n.id) this.pin = null; if (this.hover === n.id) this.hover = null; }
        }
        if (this.mode === 'ring') this.stepRing(dt); else this.stepForce(dt);
        this.draw();
        const sel = this.nodes.get(this.pin || this.hover);
        if (sel) this.place(sel); else if (!this.tip.hidden) this.showTip();
      }
      if (!reduce || now < this.until) this.raf = requestAnimationFrame((t) => this.frame(t));
    }

    stepRing(dt) {
      const cx = this.w / 2, cy = this.h / 2;
      const sats = [...this.nodes.values()].filter((n) => !n.hub);
      const rx = Math.max(24, this.w * 0.36), ry = Math.max(16, this.h * 0.34);
      sats.forEach((n, i) => {
        const a = -Math.PI / 2 + (i / sats.length) * TAU;
        n.tx = cx + Math.cos(a) * rx; n.ty = cy + Math.sin(a) * ry;
      });
      const e = Math.min(1, dt * 6), fl = reduce ? 0 : 3;
      for (const n of this.nodes.values()) {
        if (n.hub) { n.tx = cx; n.ty = cy; }
        n.x += (n.tx + Math.sin(this.t * 0.9 + n.phase) * fl - n.x) * e;
        n.y += (n.ty + Math.cos(this.t * 0.75 + n.phase * 1.3) * fl - n.y) * e;
      }
    }

    stepForce(dt) {
      const nodes = [...this.nodes.values()], m = Math.min(this.w, this.h);
      const sc = Math.max(0.5, m / 380), k = dt * 60, cx = this.w / 2, cy = this.h / 2;
      for (const n of nodes) { n.fx = 0; n.fy = 0; }
      for (let i = 0; i < nodes.length; i++) {
        for (let j = i + 1; j < nodes.length; j++) {
          const a = nodes[i], b = nodes[j];
          const dx = b.x - a.x, dy = b.y - a.y, d2 = dx * dx + dy * dy + 60, d = Math.sqrt(d2);
          const f = (3400 * sc * sc) / d2, fx = (f * dx) / d, fy = (f * dy) / d;
          a.fx -= fx; a.fy -= fy; b.fx += fx; b.fy += fy;
        }
      }
      for (const l of this.links) {
        const a = this.nodes.get(l[0]), b = this.nodes.get(l[1]);
        if (!a || !b) continue;
        const len = ((l[2] && l[2].len) || 0.25) * m;
        const dx = b.x - a.x, dy = b.y - a.y, d = Math.sqrt(dx * dx + dy * dy) || 1;
        const f = (d - len) * 0.018, fx = (f * dx) / d, fy = (f * dy) / d;
        a.fx += fx; a.fy += fy; b.fx -= fx; b.fy -= fy;
      }
      for (const n of nodes) {
        const g = n.hub ? 0.0055 : 0.0022;
        n.fx += (cx - n.x) * g; n.fy += (cy - n.y) * g;
        if (!reduce) { n.fx += Math.sin(this.t * 0.5 + n.phase) * 0.06; n.fy += Math.cos(this.t * 0.41 + n.phase * 1.7) * 0.06; }
        const mg = n.r + 16;
        if (n.x < mg) n.fx += (mg - n.x) * 0.06; if (n.x > this.w - mg) n.fx -= (n.x - (this.w - mg)) * 0.06;
        if (n.y < mg) n.fy += (mg - n.y) * 0.06; if (n.y > this.h - mg) n.fy -= (n.y - (this.h - mg)) * 0.06;
        const damp = Math.pow(0.86, k);
        n.vx = (n.vx + n.fx * k) * damp; n.vy = (n.vy + n.fy * k) * damp;
        n.x += n.vx * k; n.y += n.vy * k;
      }
    }

    draw() {
      const c = this.ctx, nodes = [...this.nodes.values()];
      c.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
      c.clearRect(0, 0, this.w, this.h);
      const sel = this.pin || this.hover;

      for (const l of this.links) {
        const a = this.nodes.get(l[0]), b = this.nodes.get(l[1]);
        if (!a || !b) continue;
        const o = l[2] || {}, al = Math.min(a.a, b.a), hot = sel && (sel === a.id || sel === b.id);
        c.beginPath(); c.moveTo(a.x, a.y); c.lineTo(b.x, b.y);
        c.lineWidth = hot ? 1.5 : 1;
        c.setLineDash(o.dash ? [3, 5] : []);
        c.strokeStyle = rgba(PAL.cyan, (hot ? 0.6 : 0.22) * al); c.stroke(); c.setLineDash([]);
        const flow = o.flow || (this.mode === 'ring' && b.pulse);
        if (flow && !reduce) {
          const p = (this.t * 0.6 + b.phase) % 1;
          c.beginPath(); c.arc(a.x + (b.x - a.x) * p, a.y + (b.y - a.y) * p, 1.8, 0, TAU);
          c.fillStyle = rgba(PAL.cyan, 0.9 * al); c.fill();
        }
        if (o.label) {
          c.font = '10.5px Bahnschrift, "Segoe UI", sans-serif'; c.textAlign = 'center';
          c.fillStyle = rgba(PAL.dim, 0.95 * al); c.fillText(o.label, (a.x + b.x) / 2, (a.y + b.y) / 2 - 5);
        }
      }

      c.globalCompositeOperation = 'lighter';
      for (const n of nodes) {
        const col = PAL[n.color] || PAL.cyan, r = n.r * (0.4 + 0.6 * n.a) * (n.id === sel ? 1.2 : 1);
        const g = c.createRadialGradient(n.x, n.y, 0, n.x, n.y, r * 3.4);
        g.addColorStop(0, rgba(col, 0.34 * n.a)); g.addColorStop(1, rgba(col, 0));
        c.fillStyle = g; c.beginPath(); c.arc(n.x, n.y, r * 3.4, 0, TAU); c.fill();
      }
      c.globalCompositeOperation = 'source-over';

      for (const n of nodes) {
        const col = PAL[n.color] || PAL.cyan, grow = n.id === sel ? 1.2 : 1, r = n.r * (0.4 + 0.6 * n.a) * grow;
        if (n.pulse) {
          const p = reduce ? 0.5 : (this.t * 0.9 + n.phase) % 1;
          c.beginPath(); c.arc(n.x, n.y, r * (1 + p * 1.9), 0, TAU);
          c.strokeStyle = rgba(col, (1 - p) * 0.55 * n.a); c.lineWidth = 1.2; c.stroke();
        }
        c.beginPath(); c.arc(n.x, n.y, r, 0, TAU);
        if (n.hub) {
          c.fillStyle = 'rgba(4,12,22,0.92)'; c.fill();
          c.strokeStyle = rgba(col, 0.95 * n.a); c.lineWidth = 1.6; c.stroke();
          c.beginPath(); c.arc(n.x, n.y, r * 0.42, 0, TAU); c.fillStyle = rgba(col, 0.95 * n.a); c.fill();
          c.beginPath(); c.arc(n.x, n.y, r + 4, 0, TAU); c.setLineDash([2, 4]);
          c.strokeStyle = rgba(col, 0.35 * n.a); c.lineWidth = 1; c.stroke(); c.setLineDash([]);
        } else {
          c.fillStyle = rgba(col, 0.9 * n.a); c.fill();
          c.strokeStyle = rgba([255, 255, 255], 0.35 * n.a); c.lineWidth = 0.8; c.stroke();
        }
        if (n.id === this.pin) {
          c.beginPath(); c.arc(n.x, n.y, r + 7, 0, TAU); c.strokeStyle = rgba(PAL.cyan, 0.8); c.lineWidth = 1; c.stroke();
        }
        if (n.label && (this.labels === true || n.hub || (this.labels === 'cats' && (n.cat || n.id === this.pin || n.id === this.hover)))) {
          c.font = (n.hub ? '600 11px' : '10.5px') + ' Bahnschrift, "Segoe UI", sans-serif'; c.textAlign = 'center';
          c.fillStyle = rgba([216, 243, 255], (n.hub ? 0.95 : 0.75) * n.a);
          c.fillText(n.label, n.x, n.y + r + (n.hub ? 18 : 14));
        }
      }
    }

    pick(e) {
      const r = this.cv.getBoundingClientRect(), x = e.clientX - r.left, y = e.clientY - r.top;
      let best = null, bd = 1e9;
      for (const n of this.nodes.values()) {
        if (n.dying) continue;
        const d = Math.hypot(n.x - x, n.y - y);
        if (d < n.r * 1.3 + 8 && d < bd) { best = n.id; bd = d; }
      }
      return best;
    }

    // Tooltip bewusst klein: Titel, Status, ein paar Eckdaten (nur Text, kein HTML).
    showTip() {
      const id = this.pin || this.hover, n = id && this.nodes.get(id);
      if (!n || n.a < 0.3) { this.tip.hidden = true; this.tipId = null; return; }
      if (this.tipId !== id) {
        this.tip.textContent = '';
        const head = document.createElement('div'); head.className = 'th';
        const b = document.createElement('b'); b.textContent = n.title || n.label;
        head.appendChild(b);
        if (n.status) { const s = document.createElement('span'); s.textContent = n.status; s.className = 'ts ' + (n.color || ''); head.appendChild(s); }
        this.tip.appendChild(head);
        for (const line of (n.info || []).filter(Boolean)) { const p = document.createElement('div'); p.className = 'tl'; p.textContent = line; this.tip.appendChild(p); }
        this.tipId = id;
      }
      this.tip.hidden = false; this.place(n);
    }
    place(n) {
      if (this.tip.hidden) return;
      const tw = this.tip.offsetWidth, th = this.tip.offsetHeight;
      let x = n.x + n.r + 12; if (x + tw > this.w - 4) x = n.x - n.r - 12 - tw;
      this.tip.style.left = Math.max(4, x) + 'px';
      this.tip.style.top = Math.max(4, Math.min(this.h - th - 4, n.y - th / 2)) + 'px';
    }
  }
  Net.setAccent = (rgb) => { PAL.cyan = rgb; };
  window.Net = Net;
})();
