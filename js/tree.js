/* 见信如树 — 撕碎 / 生长 的像素动画层 */

const clamp = (v, a = 0, b = 1) => v < a ? a : v > b ? b : v;
const lerp = (a, b, t) => a + (b - a) * t;
const easeInOut = t => t < .5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2;
const easeOut = t => 1 - Math.pow(1 - t, 3);

function rng(seed) {
  let a = (seed * 2654435761) >>> 0;
  return function () {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const TREE_PALETTES = {
  leaves: ['#e8f3bd', '#b7d98a', '#7fb75e', '#4f8b41', '#2f5f33'],
  petals: ['#fde3ec', '#f6b6cb', '#e87fa4', '#c04d76', '#8b2c50'],
  ginkgo: ['#fff6cf', '#f2da8b', '#d9b445', '#b08121', '#7c5915'],
  maple: ['#ffdcc4', '#f6a97c', '#e26b45', '#b23c25', '#7d2416'],
  snow: ['#e6f1f5', '#c2dae2', '#93b4c2', '#648799', '#3f5f6f'],
  wave: ['#ddf1f5', '#a9d3e0', '#74aec4', '#478297', '#2b5b6d'],
};

export class Fx {
  constructor(canvas, frontCanvas) {
    this.cv = canvas;
    this.ctx = canvas.getContext('2d');
    this.fcv = frontCanvas || null;
    this.fctx = frontCanvas ? frontCanvas.getContext('2d') : null;
    this.dpr = Math.min(2, window.devicePixelRatio || 1);
    this.mode = 'idle';
    this.t0 = 0;
    this.parts = [];
    this.scene = null;
    this.raf = 0;
    this.time = 0;
    this.last = 0;
    this.leaves = [];
    this.onDone = null;

    this.mq = window.matchMedia('(prefers-reduced-motion: reduce)');
    this.reduce = this.mq.matches;
    this.mq.addEventListener?.('change', () => {
      this.reduce = this.mq.matches;
      if (this.reduce) { this.stop(); this.paintOnce(); }
      else this.start();
    });

    this.resize();
    this.loop = this.loop.bind(this);
    if (!this.reduce) this.start();
  }

  start() {
    if (this.raf) return;
    this.last = 0;
    this.raf = requestAnimationFrame(this.loop);
  }

  stop() {
    if (this.raf) cancelAnimationFrame(this.raf);
    this.raf = 0;
  }

  /* 静态重绘一帧：减少动效时用这个代替持续渲染 */
  paintOnce() {
    if (!this.ctx) return;
    this.ctx.clearRect(0, 0, this.w, this.h);
    this.fctx?.clearRect(0, 0, this.w, this.h);
    const now = performance.now();
    if (this.mode === 'tree') this.drawTree(now, this.ctx);
    else if (this.mode === 'shred') this.drawShred(now, this.ctx);
  }

  resize() {
    const w = window.innerWidth, h = window.innerHeight;
    this.w = w; this.h = h;
    this.cv.width = Math.round(w * this.dpr);
    this.cv.height = Math.round(h * this.dpr);
    this.cv.style.width = w + 'px';
    this.cv.style.height = h + 'px';
    this.ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    this.ctx.imageSmoothingEnabled = false;
    if (this.fcv) {
      this.fcv.width = Math.round(w * this.dpr);
      this.fcv.height = Math.round(h * this.dpr);
      this.fcv.style.width = w + 'px';
      this.fcv.style.height = h + 'px';
      this.fctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
      this.fctx.imageSmoothingEnabled = false;
    }
    if (this.scene && this.mode === 'tree') {
      this.scene.dirty = true;
      if (this.reduce) this.paintOnce();
    }
  }

  clear() {
    this.mode = 'idle';
    this.parts = [];
    this.scene = null;
    this.onDone = null;
    this.ctx.clearRect(0, 0, this.w, this.h);
    this.fctx?.clearRect(0, 0, this.w, this.h);
  }

  /* 把卡片撕成纸条，收成一堆 */
  shred({ rect, source, theme, seed = 1 }) {
    // 开了"减少动态效果"就不播撕纸，直接跳到土里的纸堆
    if (this.reduce) return Promise.resolve();
    const R = rng(seed + 11);
    const n = 13;
    const stripH = source.height / n;
    const parts = [];
    const pileX = rect.x + rect.width / 2;
    const pileY = Math.min(this.h - 92, rect.y + rect.height + 140);
    for (let i = 0; i < n; i++) {
      parts.push({
        i, sy: i * stripH, sh: stripH,
        x0: rect.x + (R() - .5) * 10, y0: rect.y + i * stripH * rect.scale,
        w: rect.width, h: stripH * rect.scale,
        delay: i * 16 + R() * 40,
        rot: (R() - .5) * 1.6,
        drift: (R() - .5) * 90,
        tx: pileX + (R() - .5) * 46,
        ty: pileY + (R() - .5) * 12,
      });
    }
    this.mode = 'shred';
    this.t0 = performance.now();
    this.parts = parts;
    this.shredInfo = { source, theme, pileX, pileY };
    return new Promise(res => { this.onShredDone = res; });
  }

  /* 从纸堆里长出一棵树 */
  grow({ theme, seed = 1, baseX, baseY }) {
    const R = rng(seed * 7 + 3);
    const bx = baseX ?? this.w / 2;
    const by = baseY ?? Math.min(this.h - 60, this.h * .9);
    const H = Math.min(this.h * .82, this.w * 1.25, 640);
    const segs = [];
    const leaves = [];
    const pal = TREE_PALETTES[theme.id] || TREE_PALETTES.leaves;

    const leafAt = (x, y, t0, depth, spread = 18, size = 0) => {
      const cx = bx, cy = by - H * .6;
      const dx = (x - cx) / (H * .56), dy = (y - cy) / (H * .46);
      if (dx * dx + dy * dy > 1) return;
      const s = size || (R() < .35 ? 1 : 2);
      const hgt = clamp((y - (by - H * .92)) / (H * .92));
      const shade = clamp(Math.round(hgt * 3.4 + R() * 1.1 - .5), 0, 4);
      leaves.push({
        x: x + (R() - .5) * spread, y: y + (R() - .5) * spread * .8,
        t: t0, s, c: pal[shade], ph: R() * 6.28, amp: .4 + R() * 1.1,
        front: R() < .18,
      });
    };

    const branch = (x, y, ang, len, wid, depth, t0, t1) => {
      // 每一段自身再弯两次，枝条才有弧线
      const parts = depth >= 3 ? 3 : 2;
      let cx = x, cy = y, ca = ang, t = t0;
      for (let k = 0; k < parts; k++) {
        ca += (R() - .5) * .22 + (k === 0 ? 0 : (R() - .5) * .12);
        const segLen = len / parts;
        const nx = cx + Math.cos(ca) * segLen;
        const ny = cy - Math.sin(ca) * segLen;
        segs.push({ x1: cx, y1: cy, x2: nx, y2: ny, w: wid * (1 - k * .1), t0: t, t1: t + (t1 - t0) / parts });
        cx = nx; cy = ny; t += (t1 - t0) / parts;
        if (depth <= 3) leafAt(cx, cy, t, depth, 16);
      }
      if (depth <= 0) {
        for (let b = 0; b < 6; b++) {
          const bx2 = cx + (R() - .5) * 10, by2 = cy + (R() - .5) * 8;
          const rad = 9 + R() * 7, n = 22 + Math.floor(R() * 12);
          for (let k = 0; k < n; k++) {
            const a = R() * 6.283, rr = Math.sqrt(R()) * rad;
            leafAt(bx2 + Math.cos(a) * rr, by2 + Math.sin(a) * rr * .85, t1 + R() * .1, 1, 5);
          }
        }
        return;
      }
      const kids = depth >= 3 ? 2 : (R() < .8 ? 2 : 1);
      for (let k = 0; k < kids; k++) {
        const spread = .34 + R() * .3;
        const dir = kids === 1 ? (R() < .5 ? -1 : 1) : (k === 0 ? -1 : 1);
        const na = ca + dir * spread;
        const nl = len * (.6 + R() * .14);
        const nt = lerp(t0, t1, .42 + k * .1);
        branch(cx, cy, na, nl, Math.max(1.3, wid * .58), depth - 1, nt, Math.min(1, nt + (t1 - nt) * 1.3));
      }
    };

    branch(bx, by, Math.PI / 2 + (R() - .5) * .08, H * .27, 13, 4, 0, .34);
    branch(bx + (R() - .5) * 4, by - H * .14, Math.PI / 2 + .72, H * .18, 6, 3, .14, .4);
    branch(bx + (R() - .5) * 4, by - H * .2, Math.PI / 2 - .74, H * .17, 6, 3, .2, .46);
    // 两根低位侧枝，别让树干下半截空着
    branch(bx, by - H * .13, Math.PI / 2 + .98, H * .11, 4.5, 2, .26, .58);
    branch(bx, by - H * .06, Math.PI / 2 - 1.02, H * .12, 4.5, 2, .3, .62);

    // 顺着枝条补叶子：只在枝条附近撒，树冠才不会出现悬空的叶团
    const anchors = [];
    for (const s of segs) {
      const d = Math.hypot(s.x2 - s.x1, s.y2 - s.y1);
      const n = Math.max(1, Math.round(d / 7));
      for (let i = 0; i <= n; i++) {
        anchors.push([s.x1 + (s.x2 - s.x1) * i / n, s.y1 + (s.y2 - s.y1) * i / n]);
      }
    }
    for (let k = 0; k < 2600; k++) {
      const a = anchors[Math.floor(R() * anchors.length)];
      const ang = R() * 6.283, rr = Math.pow(R(), 1.35) * 30;
      leafAt(a[0] + Math.cos(ang) * rr, a[1] + Math.sin(ang) * rr * .85, .3 + R() * .62, 2, 5, R() < .62 ? 2 : 3);
    }

    this.mode = 'tree';
    // 减少动效时把时间拨到"已经长完"，静态画一帧就结束
    this.t0 = this.reduce ? performance.now() - 4000 : performance.now();
    this.scene = { theme, seed, baseX: bx, baseY: by, segs, leaves, pal, grownAt: 0, H };
    this.leaves = [];
    return new Promise(res => {
      this.onGrowDone = res;
      if (this.reduce) this.paintOnce();
    });
  }

  setSceneBase(baseX, baseY) {
    if (!this.scene) return;
    const dx = baseX - this.scene.baseX, dy = baseY - this.scene.baseY;
    this.scene.baseX = baseX; this.scene.baseY = baseY;
    this.scene.segs.forEach(s => { s.x1 += dx; s.x2 += dx; s.y1 += dy; s.y2 += dy; });
    this.scene.leaves.forEach(l => { l.x += dx; l.y += dy; });
    if (this.reduce) this.paintOnce();
  }

  loop(now) {
    this.raf = requestAnimationFrame(this.loop);
    const dt = Math.min(.05, (now - this.last) / 1000 || .016);
    this.last = now;
    this.time += dt;
    const ctx = this.ctx;
    ctx.clearRect(0, 0, this.w, this.h);
    if (this.fctx) this.fctx.clearRect(0, 0, this.w, this.h);

    if (this.mode === 'shred') this.drawShred(now, ctx);
    else if (this.mode === 'tree') this.drawTree(now, ctx);

    // 零星的落纸屑
    if (this.parts.some(p => p.settled) && this.mode === 'tree') {
      // 落下的小纸片
    }
  }

  drawShred(now, ctx) {
    const { source, pileX, pileY, theme } = this.shredInfo;
    const t = (now - this.t0) / 1000;
    let alive = 0;
    for (const p of this.parts) {
      const local = (now - this.t0 - p.delay) / 780;
      if (local < 0) { alive++; continue; }
      const e = clamp(local);
      if (e >= 1) { p.settled = true; continue; }
      alive++;
      const k = easeInOut(e);
      const x = lerp(p.x0, p.tx, k) + Math.sin(e * Math.PI) * p.drift * .5;
      const y = lerp(p.y0, p.ty, k) + Math.sin(e * Math.PI) * (p.i % 2 ? -26 : 14) * (1 - e);
      const rot = p.rot * e;
      const sc = lerp(1, .34, easeOut(e));
      ctx.save();
      ctx.translate(x + p.w / 2, y + p.h / 2);
      ctx.rotate(rot);
      ctx.globalAlpha = e > .86 ? 1 - (e - .86) / .14 * .9 : 1;
      ctx.drawImage(source, 0, p.sy, source.width, p.sh, -p.w * sc / 2, -p.h * sc / 2, p.w * sc, p.h * sc);
      ctx.restore();
    }
    // 纸堆
    const pileAge = t - .55;
    if (pileAge > 0) {
      const grow = Math.min(1, pileAge * 4);
      ctx.fillStyle = 'rgba(58,48,38,.18)';
      ctx.beginPath();
      ctx.ellipse(pileX, pileY + 6, 40 * grow, 8 * grow, 0, 0, 7);
      ctx.fill();
      for (let i = 0; i < 9; i++) {
        const a = (i / 9) * 6.28;
        ctx.save();
        ctx.translate(pileX + Math.cos(a) * (8 + i * 2), pileY - Math.abs(Math.sin(a)) * 4);
        ctx.rotate(a);
        ctx.globalAlpha = .9;
        ctx.fillStyle = i % 3 === 0 ? theme.paper.lite : i % 3 === 1 ? '#f4efdc' : theme.paper.pale;
        ctx.fillRect(-9, -2, 18, 4);
        ctx.restore();
      }
      // 种子的微光
      const g = ctx.createRadialGradient(pileX, pileY, 0, pileX, pileY, 46);
      g.addColorStop(0, 'rgba(255,250,220,.55)');
      g.addColorStop(1, 'rgba(255,250,220,0)');
      ctx.fillStyle = g;
      ctx.fillRect(pileX - 50, pileY - 50, 100, 100);
    }
    if (alive === 0 && t > 1.15 && this.onShredDone) {
      const done = this.onShredDone;
      this.onShredDone = null;
      this.mode = 'idle';
      done();
    }
  }

  drawTree(now, ctx) {
    const sc = this.scene;
    if (!sc) return;
    const t = (now - this.t0) / 1000;
    const p = clamp(t / 2.5);
    if (!sc.grownAt && p >= 1) {
      sc.grownAt = now;
      if (this.onGrowDone) { const d = this.onGrowDone; this.onGrowDone = null; d(); }
    }
    const pulse = sc.grownAt ? 1 : 0;

    // 土
    ctx.fillStyle = 'rgba(60,48,38,.16)';
    ctx.beginPath();
    ctx.ellipse(sc.baseX, sc.baseY + 4, 30, 6, 0, 0, 7);
    ctx.fill();

    // 树干 / 枝
    for (const s of sc.segs) {
      if (p <= s.t0) continue;
      const span = s.t1 - s.t0;
      if (span <= 1e-6) continue;
      const local = clamp((p - s.t0) / span);
      const x2 = lerp(s.x1, s.x2, easeOut(local));
      const y2 = lerp(s.y1, s.y2, easeOut(local));
      const w = Math.max(2, Math.round(s.w));
      ctx.fillStyle = w > 5 ? '#4a3a2c' : w > 3 ? '#5a4635' : '#6a5640';
      this.pixelLine(ctx, s.x1, s.y1, x2, y2, w);
    }

    // 叶（一部分画在卡片前面，让信像被叶子包住）
    const T = this.reduce ? 0 : this.time;
    const sway = Math.sin(T * .9) * .9;
    for (const l of sc.leaves) {
      if (p <= l.t) continue;
      const c2 = l.front && this.fctx ? this.fctx : ctx;
      const pop = clamp((p - l.t) / .08);
      const s = Math.round(l.s * (0.5 + pop * .5));
      const x = Math.round(l.x + Math.sin(T * 1.1 + l.ph) * l.amp * sway);
      const y = Math.round(l.y + Math.cos(T * .8 + l.ph) * l.amp * .6);
      c2.fillStyle = l.c;
      c2.fillRect(x, y, s * 2, s * 2);
      if (s > 1) { c2.fillStyle = sc.pal[4]; c2.fillRect(x, y + s * 2 - 2, s * 2, 2); }
    }

    // 树上偶尔飘下的叶子
    if (pulse && !this.reduce && Math.random() < .02) {
      this.leaves.push({ x: sc.baseX + (Math.random() - .5) * 200, y: sc.baseY - 140 - Math.random() * 120, vy: .2 + Math.random() * .3, ph: Math.random() * 6.28, c: sc.pal[2] });
    }
    for (let i = this.leaves.length - 1; i >= 0; i--) {
      const l = this.leaves[i];
      l.vy += .012;
      l.y += l.vy;
      l.x += Math.sin(T * 1.4 + l.ph) * .7;
      ctx.fillStyle = l.c;
      ctx.fillRect(l.x, l.y, 3, 3);
      if (l.y > this.h + 10) this.leaves.splice(i, 1);
    }
  }

  pixelLine(ctx, x1, y1, x2, y2, w) {
    const dx = x2 - x1, dy = y2 - y1;
    if (![dx, dy, x1, y1].every(Number.isFinite)) return;
    const steps = Math.max(1, Math.min(400, Math.round(Math.hypot(dx, dy) / 2)));
    const s = Math.max(2, Math.round(w / 2) * 2);
    for (let i = 0; i <= steps; i++) {
      const x = Math.round((x1 + dx * i / steps) / 2) * 2;
      const y = Math.round((y1 + dy * i / steps) / 2) * 2;
      ctx.fillRect(x - s / 2, y - s / 2, s, s);
    }
  }
}
