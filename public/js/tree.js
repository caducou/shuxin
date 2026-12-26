/* 见信如树 — 撕碎 / 生长 的像素动画层 */

export const clamp = (v, a = 0, b = 1) => v < a ? a : v > b ? b : v;
export const lerp = (a, b, t) => a + (b - a) * t;
export const easeInOut = t => t < .5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2;
export const easeOut = t => 1 - Math.pow(1 - t, 3);

/* 颜色解析/插值：碎片从封面颜色过渡到树冠颜色时用，带缓存避免每帧解析字符串 */
const _rgbCache = new Map();
function rgbOf(c) {
  let v = _rgbCache.get(c);
  if (v) return v;
  if (c && c[0] === '#') {
    let h = c.slice(1);
    if (h.length === 3) h = h[0] + h[0] + h[1] + h[1] + h[2] + h[2];
    const n = parseInt(h, 16);
    v = [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  } else {
    const m = c && c.match(/\d+/g);
    v = m && m.length >= 3 ? [+m[0], +m[1], +m[2]] : [200, 200, 200];
  }
  _rgbCache.set(c, v);
  return v;
}
/* 碎片飞升时的过渡色：k 量化到 20 档再缓存 rgb 字符串，避免每帧拼字符串 */
const _mixCache = new Map();
function mixRgbString(c0, c1, m) {
  const q = Math.round(clamp(m) * 20);
  const key = c0[0] + ',' + c0[1] + ',' + c0[2] + '|' + c1[0] + ',' + c1[1] + ',' + c1[2] + '|' + q;
  let s = _mixCache.get(key);
  if (s) return s;
  const k = q / 20;
  s = 'rgb(' + Math.round(c0[0] + (c1[0] - c0[0]) * k) + ',' +
    Math.round(c0[1] + (c1[1] - c0[1]) * k) + ',' +
    Math.round(c0[2] + (c1[2] - c0[2]) * k) + ')';
  if (_mixCache.size > 3000) _mixCache.clear();
  _mixCache.set(key, s);
  return s;
}
function roundRectPath(ctx, x, y, w, h, r) {
  r = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

export function rng(seed) {
  let a = (seed * 2654435761) >>> 0;
  return function () {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/* 五档强垂直渐变：顶档近白高光、中档鲜亮、底档压深，各主题同一明暗逻辑 */
export const TREE_PALETTES = {
  leaves: ['#e9f4c4', '#aed97e', '#7fbc55', '#47823c', '#21482a'],
  petals: ['#fff2f6', '#f9c3d5', '#ec87a9', '#bd4a74', '#77203f'],
  ginkgo: ['#fffbe0', '#f6e19a', '#e2ba45', '#ad7d1d', '#66460f'],
  maple: ['#ffeee0', '#f9bc8f', '#e87347', '#b23c25', '#661b0f'],
  snow: ['#ffffff', '#d9eaf1', '#9dbfce', '#5f8296', '#2f4b5a'],
  wave: ['#f2fcfe', '#bde2ec', '#7ab5c9', '#42809c', '#1f4d63'],
};

/* 树冠与碎叶堆共用同一套叶子参数：下一幕树上什么样，碎叶堆就什么样。
   hgt 0=顶 1=底，dx -1..1 左到右，noise 为 -0.45..0.45 的明暗抖动。 */
export function leafShade(hgt, dx, noise) {
  return clamp(Math.round(Math.pow(clamp(hgt), .85) * 4.7 + dx * .55 + noise - .25), 0, 4);
}
export function leafDir(dx, dy, noise) {
  const ang = Math.atan2(dy, dx) + noise;
  return ((Math.round(ang / (Math.PI / 2)) % 4) + 4) % 4;
}
export function leafSize(rr, rand, size = 0) {
  let s = size || (rand < .35 ? 1 : 2);
  if (rr > .82 && rand < .65) s = 1;
  else if (rr < .45 && rand < .22) s = Math.min(3, s + 1);
  return s;
}
export function leafCap(themeId, shade, hgt, rand) {
  return shade <= 1 && hgt < .38 && rand < (themeId === 'snow' ? .42 : .3);
}
/* 叶形模板（两块拼斜叶/垂叶/上尖叶，小叶 2x2 缺一角）：树冠与碎叶堆同一绘制，
   scale 只放大碎叶堆的碎片尺寸，模板比例不变。 */
export function drawLeaf(ctx, x, y, s, dir, scale = 1) {
  if (s <= 1) {
    const u = Math.max(1, Math.round(scale));
    ctx.fillRect(x, y, 2 * u, u);
    ctx.fillRect(dir % 2 ? x : x + u, y + u, u, u);
    return;
  }
  const w2 = Math.round(s * 2.7 * scale), h2 = Math.max(2, w2 - Math.round(2 * scale));
  const a = Math.round(2 * scale), b = Math.round(3 * scale);
  if (dir === 0) {          // 向右斜叶 /
    ctx.fillRect(x, y + a, w2 - a, h2 - a);
    ctx.fillRect(x + w2 - b, y, b, b);
  } else if (dir === 2) {   // 向左斜叶 \
    ctx.fillRect(x + a, y + a, w2 - a, h2 - a);
    ctx.fillRect(x, y, b, b);
  } else if (dir === 1) {   // 向下垂叶
    ctx.fillRect(x + Math.round(scale), y, w2 - a, a);
    ctx.fillRect(x, y + a, w2, h2 - a);
  } else {                  // 向上叶尖
    ctx.fillRect(x + Math.round(scale), y, a, a);
    ctx.fillRect(x, y + a, w2, h2 - a);
  }
}
export function drawLeafCap(ctx, x, y, s, scale = 1) {
  ctx.fillRect(x, y, Math.max(2, Math.round((s * 2 - 2) * scale)), Math.max(1, Math.round(scale)));
}

/* ---------- 用户自己的照片：压成一张小调色板 + 色格 ----------
   树上长的叶子不再用主题色，而是直接从这张图的像素里取色：
   树冠于是成了照片的像素拼贴，远看仍认得出画的是什么。 */
const PHOTO_GW = 26, PHOTO_GH = 30;

/* 中位切分：把上千种颜色收成 20 个代表色，色差不大的像素会被并到一起 */
function medianCut(points, max) {
  // 传进来的点集可能还要用（网格要按原顺序取色），先拷一份再切
  let boxes = [{ list: points.slice() }];
  while (boxes.length < max) {
    let pick = -1, best = 0;
    for (let i = 0; i < boxes.length; i++) {
      const list = boxes[i].list;
      if (list.length < 2) continue;
      let span = [0, 0, 0], lo = [255, 255, 255], hi = [0, 0, 0];
      for (const p of list) {
        for (let k = 0; k < 3; k++) {
          if (p[k] < lo[k]) lo[k] = p[k];
          if (p[k] > hi[k]) hi[k] = p[k];
        }
      }
      for (let k = 0; k < 3; k++) span[k] = hi[k] - lo[k];
      const sc = Math.max(span[0], span[1], span[2]) * Math.sqrt(list.length);
      if (sc > best) { best = sc; pick = i; }
    }
    if (pick < 0) break;
    const list = boxes[pick].list;
    const lo = [255, 255, 255], hi = [0, 0, 0];
    for (const p of list) {
      for (let k = 0; k < 3; k++) {
        if (p[k] < lo[k]) lo[k] = p[k];
        if (p[k] > hi[k]) hi[k] = p[k];
      }
    }
    let ch = 0, span = -1;
    for (let k = 0; k < 3; k++) {
      if (hi[k] - lo[k] > span) { span = hi[k] - lo[k]; ch = k; }
    }
    list.sort((p, q) => p[ch] - q[ch]);
    const mid = list.length >> 1;
    boxes.splice(pick, 1, { list: list.slice(0, mid) }, { list: list.slice(mid) });
  }
  return boxes.map(b => {
    let r = 0, g = 0, bl = 0;
    for (const p of b.list) { r += p[0]; g += p[1]; bl += p[2]; }
    const n = b.list.length || 1;
    return [Math.round(r / n), Math.round(g / n), Math.round(bl / n)];
  });
}

function buildPhotoField(canvas) {
  const w = canvas.width, h = canvas.height;
  if (!w || !h) return null;
  let data;
  try {
    // 先垫一层白再读：带透明通道的图（贴纸、png）不会在树冠里变成一团黑
    const flat = document.createElement('canvas');
    flat.width = w; flat.height = h;
    const fc = flat.getContext('2d');
    fc.fillStyle = '#fff';
    fc.fillRect(0, 0, w, h);
    fc.drawImage(canvas, 0, 0);
    data = fc.getImageData(0, 0, w, h).data;
  } catch { return null; }

  const gw = PHOTO_GW, gh = PHOTO_GH;
  const avg = [];
  for (let gy = 0; gy < gh; gy++) {
    const y0 = Math.floor(gy * h / gh);
    const y1 = Math.max(y0 + 1, Math.floor((gy + 1) * h / gh));
    for (let gx = 0; gx < gw; gx++) {
      const x0 = Math.floor(gx * w / gw);
      const x1 = Math.max(x0 + 1, Math.floor((gx + 1) * w / gw));
      let r = 0, g = 0, b = 0, n = 0;
      for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
          const o = (y * w + x) * 4;
          r += data[o]; g += data[o + 1]; b += data[o + 2]; n++;
        }
      }
      avg.push([r / n, g / n, b / n]);
    }
  }

  const rgb = medianCut(avg, 20);
  const colors = rgb.map(c => 'rgb(' + c[0] + ',' + c[1] + ',' + c[2] + ')');
  const grid = new Uint8Array(gw * gh);
  for (let i = 0; i < avg.length; i++) {
    let best = 0, bd = Infinity;
    for (let k = 0; k < rgb.length; k++) {
      const d = (avg[i][0] - rgb[k][0]) ** 2 + (avg[i][1] - rgb[k][1]) ** 2 + (avg[i][2] - rgb[k][2]) ** 2;
      if (d < bd) { bd = d; best = k; }
    }
    grid[i] = best;
  }

  // 叶子的下落阴影：照片的色相已经很杂，阴影就用一层很淡的中性暗色，
  // 别再掺进照片里的颜色，否则整棵树会发灰
  const shadow = 'rgba(26,22,20,.26)';

  return { grid, gw, gh, colors, shadow };
}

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
    this.frame = 0;
    this.leaves = [];
    this.flies = [];
    this.motes = [];
    this.motesTheme = null;
    this.onDone = null;
    this.machine = null;
    this.heapInfo = null;
    this.shards = [];
    this.cardAnim = null;
    this.onShredDone = null;
    this.onGrowDone = null;
    this._slast = 0;
    this._lastDraw = 0;
    this.idlePaused = false;
    this.lastInteract = 0;
    this.frameCost = 0;
    this.lowPower = false;
    /* 全局风：base 是轻摆基线，gust() 让 current 快速升到峰值、保持、再慢慢落回基线 */
    this.wind = { base: .18, current: .18, peak: 1, mode: 'calm', t: 0, from: .18, phase: 0 };
    this.visible = !document.hidden;

    this.mq = window.matchMedia('(prefers-reduced-motion: reduce)');
    this.reduce = this.mq.matches;
    if (this.mq.addEventListener) this.mq.addEventListener('change', () => {
      this.reduce = this.mq.matches;
      if (this.reduce) { this.stop(); this.paintOnce(); }
      else this.wake();
    });

    // 切到后台就彻底停掉渲染，回来再接上：别在看不见的标签页里烧 CPU
    document.addEventListener('visibilitychange', () => {
      this.visible = !document.hidden;
      if (!this.visible) this.stop();
      else this.wake();
    });

    // 阅读页长时间挂着别一直满帧画：用户轻触/按键时唤醒 6 秒的风吹叶动
    if (typeof document.addEventListener === 'function') {
      document.addEventListener('pointerdown', () => this.poke(), { passive: true });
      document.addEventListener('keydown', () => this.poke());
    }
    this.resize();
    this.loop = this.loop.bind(this);
  }

  /* 交互时唤醒已经静置暂停的树；只对长成的树生效 */
  poke() {
    if (this.mode !== 'tree' || !this.scene || !this.scene.grownAt) return;
    this.lastInteract = performance.now();
    this.idlePaused = false;
    this.wake();
  }

  /* 跳过生长动画：把时间拨到长完，下一帧由循环收尾并 resolve grow() */
  skipGrow() {
    const sc = this.scene;
    if (this.mode !== 'tree' || !sc || sc.grownAt) return;
    this.t0 = performance.now() - ((sc.growDur || 2.5) * 1000 + 120);
    this.lastInteract = performance.now();
    this.idlePaused = false;
    this.wake();
  }

  /* 只有真的有事要画时才转起来 */
  hasWork() {
    return !this.reduce && (
      this.mode === 'tree' ||
      this.mode === 'shred' ||
      (this.mode === 'ambient' && this.motes.length > 0)
    );
  }

  wake() {
    if (!this.visible || !this.hasWork()) { this.stop(); return; }
    this.idlePaused = false;
    this.start();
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
    if (this.fctx) this.fctx.clearRect(0, 0, this.w, this.h);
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
      this.scene.trunk = null;
      this.scene.dirty = true;
      /* 改画布尺寸会清空画面；静置停帧（idlePaused）或减少动效时没有下一帧，
         必须立刻补绘一帧，否则旋转/缩放后树会消失到下一次交互。 */
      this.paintOnce();
    }
    for (const m of this.motes) {
      if (m.x > this.w) m.x = Math.random() * this.w;
      if (m.y > this.h) m.y = Math.random() * this.h;
    }
  }

  clear() {
    this.mode = 'idle';
    this.parts = [];
    this.scene = null;
    this.flies = [];
    this.leaves = [];
    this.motes = [];
    this.motesTheme = null;
    this._field = null;
    this.machine = null;
    this.heapInfo = null;
    this.shards = [];
    this.cardAnim = null;
    this.onShredDone = null;
    this.onGrowDone = null;
    this.onDone = null;
    this._slast = 0;
    this._lastDraw = 0;
    this.wind = { base: .18, current: .18, peak: 1, mode: 'calm', t: 0, from: .18, phase: 0 };
    this.ctx.clearRect(0, 0, this.w, this.h);
    if (this.fctx) this.fctx.clearRect(0, 0, this.w, this.h);
    this.stop();
  }

  /* ---------- 封面上的背景飘叶：很轻，只是让静止的画面有点风 ---------- */
  ambient(theme) {
    this.motesTheme = theme || this.motesTheme;
    if (this.reduce) return;
    if (this.mode === 'tree' || this.mode === 'shred') return;
    if (!this.motes.length) {
      const R = rng(97);
      const n = this.w < 520 ? 8 : 12;
      for (let i = 0; i < n; i++) this.motes.push(this.mote(R, true));
    } else {
      // 换主题时只换颜色，不重新撒一遍
      const pal = (this.motesTheme && this.motesTheme.palette) || [];
      for (const m of this.motes) {
        m.c = pal[1 + Math.floor(Math.random() * 3)] || m.c;
      }
    }
    this.mode = 'ambient';
    this.wake();
  }

  mote(R, anywhere) {
    const pal = (this.motesTheme && this.motesTheme.palette) || ['#eef8cf', '#cfe6a0', '#a8cf74', '#7cae52'];
    return {
      x: R() * this.w,
      y: anywhere ? R() * this.h : -8,
      v: 5 + R() * 11,
      ph: R() * 6.28,
      amp: 5 + R() * 14,
      size: R() < .4 ? 2 : 3,
      a: .18 + R() * .26,
      c: pal[1 + Math.floor(R() * 3)] || pal[1],
      // 少数叶子缓缓自转，看起来像在翻面
      spin: R() < .3 ? (R() < .5 ? -1 : 1) : 0,
    };
  }

  stopAmbient() {
    this.motes = [];
    if (this.mode === 'ambient') {
      this.mode = 'idle';
      this.ctx.clearRect(0, 0, this.w, this.h);
    }
    this.wake();
  }

  drawAmbient(now, ctx, dt) {
    const T = this.time;
    for (let i = 0; i < this.motes.length; i++) {
      const m = this.motes[i];
      m.y += m.v * dt;
      if (m.y > this.h + 10) {
        this.motes[i] = this.mote(rng((now | 0) + i * 31), false);
        this.motes[i].c = m.c;
        continue;
      }
      const x = m.x + Math.sin(T * .5 + m.ph) * m.amp * (this.reduce ? 1 : this.windStrength());
      const w = m.spin ? (Math.sin(T * 1.6 + m.ph) > 0 ? m.size : 1) : m.size;
      ctx.globalAlpha = m.a;
      ctx.fillStyle = m.c;
      ctx.fillRect(Math.round(x), Math.round(m.y), w, Math.max(2, m.size));
    }
    ctx.globalAlpha = 1;
  }

  /* ---------- 写完信后的仪式：卡片落进碎纸机 → 碎成像素 → 落成小土丘 ----------
     卡片先悬到机器上方，慢慢被槽口吞进去；被吞掉的每一行按像素切成小方块，
     从机器底下掉出来，受重力落到地面上，堆成一座中间高两边低的小丘。
     这些碎片会保留下来，下一步从丘里飞起来长成树冠。 */
  shred({ rect, source, theme, seed = 1 }) {
    if (this.reduce) return Promise.resolve();
    const R = rng(seed + 11);
    const w = this.w, h = this.h;
    const cx = w / 2;
    const groundY = Math.round(Math.min(h * .68, h - 92));
    // 卡片占屏约 56%，高不超过屏高 36%，太小的话给个下限
    let cardW = Math.min(w * .56, h * .34, 280);
    cardW = Math.max(146, cardW);
    const cardH = cardW * 4 / 3;

    const mw = Math.round(Math.min(w * .80, cardW * 1.30));
    const mh = Math.round(mw * .205);
    const cy = Math.round(Math.min(h * .52, groundY - cardH * .44 - 22));
    const slitW = Math.round(cardW * .98);
    const slitH = Math.max(7, Math.round(mh * .17));
    const slitY = cy - Math.round(mh * .20);
    const hoverY = slitY - cardH / 2;
    const machine = { cx, cy, w: mw, h: mh, mh, slitW, slitH, slitY, cardW, cardH, hoverY, groundY };
    this.machine = machine;

    // 卡片动画起点：用户点击时卡片在屏幕上的位置
    this.cardAnim = {
      source,
      start: {
        x: rect.x + rect.width / 2,
        y: rect.y + rect.height / 2,
        w: rect.width,
        h: rect.height,
      },
      x: rect.x + rect.width / 2,
      y: rect.y + rect.height / 2,
      w: rect.width,
      h: rect.height,
    };

    // 把封面切成 16×21 的像素格，每格取一个颜色
    const cols = 16, rows = 21;
    const cellW = cardW / cols, cellH = cardH / rows;
    let pixels = null;
    try {
      const flat = document.createElement('canvas');
      flat.width = 300; flat.height = 400;
      const fx = flat.getContext('2d');
      fx.imageSmoothingEnabled = false;
      fx.drawImage(source, 0, 0, 300, 400);
      pixels = fx.getImageData(0, 0, 300, 400).data;
    } catch { /* ignore */ }

    const approach = .46, hover = .22, insertDur = 1.78;
    const emitT0 = approach + hover;
    const insertDist = cardH + mh * .7;
    const shards = [];
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        let color = '#d8d8d3';
        if (pixels) {
          const px = Math.min(299, Math.max(0, Math.round((c + .5) * 300 / cols)));
          const py = Math.min(399, Math.max(0, Math.round((r + .5) * 400 / rows)));
          const o = (py * 300 + px) * 4;
          color = 'rgb(' + pixels[o] + ',' + pixels[o + 1] + ',' + pixels[o + 2] + ')';
        }
        const sz = cellW * (.54 + R() * .18);
        // 行被机器吞到槽口线时吐出；中间的列略快一点，像被卷进滚轮
        const rowDist = Math.max(0, cardH - (r + .5) * cellH);
        const centerBias = (1 - Math.abs(c - (cols - 1) / 2) / cols) * .04;
        const emitAt = emitT0 + insertDur * (rowDist / insertDist) + R() * .05 + centerBias;
        const relX = ((c + .5) / cols - .5) * slitW * .96;
        // 生命周期：queued（等槽口）→ falling（下落）→ heap（落定在丘里）
        //          → flying / ground / vanish → canopy / gone（进入长树阶段）
        shards.push({
          r, c, color, sz, seed: R(),
          life: 'queued',
          sx: cx + relX + (R() - .5) * cellW * .22,
          emitAt,
          x: 0, y: 0, vx: 0, vy: 0,
          fly: null, ground: null, vanish: null,
        });
      }
    }
    this.shards = shards;

    // 用高度场表示小丘：每个横格记录堆顶的 y，越堆越高；
    // cap 是一条中间高两边低的拱形曲线，堆到线就滑向相邻的空位，
    // 最后堆成一座圆润的小土丘，而不是一堵方墙
    const binW = Math.max(5, cellW * .86);
    const bins = Math.ceil(cardW * 1.24 / binW) + 1;
    const maxH = cardH * .27;
    const halfW = cardW * .58;
    const cap = new Float32Array(bins);
    for (let i = 0; i < bins; i++) {
      const u = ((i + .5) * binW - (bins * binW) / 2) / halfW;
      const j = .86 + R() * .24;
      cap[i] = Math.abs(u) >= 1 ? groundY : Math.round(groundY - maxH * Math.pow(1 - u * u, .62) * j);
    }
    // 边缘碎叶：沿丘脚散落的装饰小叶（不参与物理），种子固定不闪烁；
    // 颜色按主题色板由亮到深，越靠外越碎越淡，像参考图堆边散开的细叶
    // 叶簇团中心：与树冠同法（椭圆内均匀分布），碎叶按最近团心共享明暗成团
    const clumps = [];
    for (let i = 0; i < 38; i++) {
      let ux = 0, uy = 0;
      do { ux = R() * 2 - 1; uy = R() * 2 - 1; } while (ux * ux + uy * uy > .82);
      clumps.push({
        x: cx + ux * halfW,
        y: groundY - maxH / 2 + uy * maxH / 2,
        r: halfW * (.09 + R() * .09),
        noise: (R() - .5) * .9,
      });
    }
    const flecks = [];
    const pal = TREE_PALETTES[theme && theme.id] || TREE_PALETTES.leaves;
    for (let i = 0; i < 90; i++) {
      const side = R() < .5 ? -1 : 1;
      const d = Math.pow(R(), 1.6);
      const fx = cx + side * halfW * (.72 + d * .85);
      const fy = groundY - R() * maxH * .30 * (1 - d) - 1;
      const hgt = clamp((fy - (groundY - maxH)) / Math.max(1, maxH));
      const shade = leafShade(hgt, (fx - cx) / halfW, (R() - .5) * .9);
      flecks.push({
        x: fx, y: fy,
        s: leafSize(1 + d * .5, R(), 1),
        dir: leafDir((fx - cx) / halfW, (fy - (groundY - maxH / 2)) / Math.max(1, maxH / 2), (R() - .5) * .7),
        c: pal[shade],
        cap: leafCap(theme && theme.id, shade, hgt, R()),
      });
    }
    this.heapInfo = {
      cx, groundY, cardW, cardH, cy, mh, slitY,
      binW, bins, cap, maxH, halfW,
      x0: cx - (bins * binW) / 2,
      heap: new Float32Array(bins).fill(groundY),
      resting: 0,
      theme,
      clumps,
      flecks,
    };

    this.mode = 'shred';
    this.t0 = performance.now();
    this._slast = 0;
    this.settledAt = 0;
    this.wake();
    return new Promise(res => { this.onShredDone = res; });
  }

  drawMachine(ctx, m, alpha, buzz, now, offY = 0) {
    if (!m || alpha <= .002) return;
    const { cx, cy, w, h, slitW, slitH, slitY } = m;
    const x0 = cx - w / 2;
    // 机器开动时轻轻发抖
    const jx = buzz > .01 ? Math.sin(now * .115) * .8 * buzz : 0;
    const jy = buzz > .01 ? Math.cos(now * .16) * .45 * buzz : 0;
    ctx.save();
    ctx.globalAlpha = alpha;
    ctx.translate(jx, offY + jy);

    // 落在地上的柔影
    const sy = cy + h * .58;
    const shadow = ctx.createRadialGradient(cx, sy, w * .08, cx, sy, w * .62);
    shadow.addColorStop(0, 'rgba(28,30,34,.36)');
    shadow.addColorStop(.55, 'rgba(28,30,34,.14)');
    shadow.addColorStop(1, 'rgba(28,30,34,0)');
    ctx.save();
    ctx.translate(cx, sy);
    ctx.scale(1, .26);
    ctx.translate(-cx, -sy);
    ctx.fillStyle = shadow;
    ctx.fillRect(cx - w * .62, sy - w * .62, w * 1.24, w * 1.24);
    ctx.restore();

    // 机身：圆角盒，上面亮一点、下面暗一点
    const top = cy - h * .5;
    const r = Math.max(6, h * .26);
    const body = ctx.createLinearGradient(0, top, 0, top + h);
    body.addColorStop(0, '#55565c');
    body.addColorStop(.16, '#43444a');
    body.addColorStop(.34, '#333438');
    body.addColorStop(.62, '#28292d');
    body.addColorStop(1, '#18191c');
    roundRectPath(ctx, x0, top, w, h, r);
    ctx.fillStyle = body;
    ctx.fill();

    // 顶面的柔和高光 + 顶沿亮边
    ctx.save();
    roundRectPath(ctx, x0, top, w, h, r);
    ctx.clip();
    const sheen = ctx.createLinearGradient(0, top, 0, top + h * .52);
    sheen.addColorStop(0, 'rgba(255,255,255,.20)');
    sheen.addColorStop(.45, 'rgba(255,255,255,.05)');
    sheen.addColorStop(1, 'rgba(255,255,255,0)');
    ctx.fillStyle = sheen;
    ctx.fillRect(x0, top, w, h * .54);
    // 前面板的分界压线
    ctx.fillStyle = 'rgba(0,0,0,.24)';
    ctx.fillRect(x0, top + h * .64, w, 1);
    ctx.fillStyle = 'rgba(255,255,255,.06)';
    ctx.fillRect(x0, top + h * .64 + 1, w, 1);
    ctx.restore();

    roundRectPath(ctx, x0 + .5, top + .5, w - 1, h - 1, r - .5);
    ctx.strokeStyle = 'rgba(255,255,255,.12)';
    ctx.lineWidth = 1;
    ctx.stroke();

    // 槽口：外圈金属边 + 一条漆黑的缝
    const slotX = cx - slitW / 2;
    const slotY = slitY - slitH / 2;
    roundRectPath(ctx, slotX - 2, slotY - 2, slitW + 4, slitH + 4, slitH / 2 + 2);
    ctx.fillStyle = 'rgba(0,0,0,.55)';
    ctx.fill();
    const edge = ctx.createLinearGradient(0, slotY - 2, 0, slotY + slitH + 2);
    edge.addColorStop(0, 'rgba(255,255,255,.22)');
    edge.addColorStop(.5, 'rgba(255,255,255,.02)');
    edge.addColorStop(1, 'rgba(0,0,0,.05)');
    roundRectPath(ctx, slotX - 1, slotY - 1, slitW + 2, slitH + 2, slitH / 2 + 1);
    ctx.strokeStyle = edge;
    ctx.lineWidth = 1;
    ctx.stroke();

    const slitGrad = ctx.createLinearGradient(0, slotY, 0, slotY + slitH);
    slitGrad.addColorStop(0, '#050608');
    slitGrad.addColorStop(.55, '#0b0c0f');
    slitGrad.addColorStop(1, '#26272c');
    roundRectPath(ctx, slotX, slotY, slitW, slitH, slitH / 2);
    ctx.fillStyle = slitGrad;
    ctx.fill();
    ctx.fillStyle = 'rgba(255,255,255,.10)';
    ctx.fillRect(slotX + slitH, slotY + 1.5, slitW - slitH * 2, 1);

    // 右下角的小黄灯
    const lx = x0 + w * .865;
    const ly = top + h * .72;
    const lr = Math.max(2.4, h * .07);
    const glowK = Math.min(1, .55 + buzz * .45 + .1 * Math.sin(now * .006));
    const halo = ctx.createRadialGradient(lx, ly, 0, lx, ly, lr * 5);
    halo.addColorStop(0, 'rgba(255,205,84,' + (.5 * glowK).toFixed(3) + ')');
    halo.addColorStop(1, 'rgba(255,205,84,0)');
    ctx.fillStyle = halo;
    ctx.fillRect(lx - lr * 5, ly - lr * 5, lr * 10, lr * 10);
    ctx.fillStyle = '#191204';
    ctx.beginPath(); ctx.arc(lx, ly, lr + 1.4, 0, 7); ctx.fill();
    ctx.fillStyle = 'rgb(250,' + Math.round(185 + 32 * glowK) + ',' + Math.round(54 + 46 * glowK) + ')';
    ctx.beginPath(); ctx.arc(lx, ly, lr, 0, 7); ctx.fill();
    ctx.fillStyle = 'rgba(255,255,255,.6)';
    ctx.beginPath(); ctx.arc(lx - lr * .3, ly - lr * .34, lr * .3, 0, 7); ctx.fill();

    ctx.restore();
  }

  /* 碎叶落定样式：与下一幕树冠完全同一套——团块共享明暗、强垂直渐变
     （顶近白高光→底深色）、左上光修正、叶朝向沿堆心向外、大小层次、
     上层高光帽。落定时算一次存 s.leaf，绘制走 drawLeaf 同一模板。 */
  heapLeafStyle(s) {
    const h = this.heapInfo;
    if (!h) return null;
    const pal = TREE_PALETTES[h.theme && h.theme.id] || TREE_PALETTES.leaves;
    const cy = h.groundY - h.maxH / 2;
    const dx = (s.x - h.cx) / h.halfW, dy = (s.y - cy) / Math.max(1, h.maxH / 2);
    const rr = Math.sqrt(dx * dx + dy * dy);
    const hgt = clamp((s.y - (h.groundY - h.maxH)) / Math.max(1, h.maxH));
    // 最近团心的噪声：同团碎叶同档明暗，堆面成团（树冠靠吸附成团，堆里靠共享明暗）
    let noise = (s.seed - .5) * .9, bd = 1e18;
    for (const c of h.clumps || []) {
      const d = (s.x - c.x) * (s.x - c.x) + (s.y - c.y) * (s.y - c.y);
      if (d < bd) { bd = d; noise = c.noise * .7 + (s.seed - .5) * .27; }
    }
    const shade = leafShade(hgt, dx, noise);
    return {
      s: leafSize(rr, s.seed),
      dir: leafDir(dx, dy, (s.seed - .5) * .7),
      cap: leafCap(h.theme && h.theme.id, shade, hgt, (s.seed * 7.13) % 1),
      c: pal[shade],
      pal0: pal[0],
      // 碎片本身比树冠叶大：同一模板等比放大，堆面不露洞
      scale: Math.max(1.9, s.sz / 3.4),
    };
  }

  /* 丘脚边缘碎叶（装饰层）：小叶块 + 偶发高光点 */
  drawFlecks(ctx, reveal = 1) {
    const h = this.heapInfo;
    if (!h || !h.flecks || reveal <= .01) return;
    const pal = TREE_PALETTES[h.theme && h.theme.id] || TREE_PALETTES.leaves;
    // 碎片落定后才渐显：按比例逐片出现并淡入，写信/碎纸开始前不显示
    const shown = Math.ceil(h.flecks.length * clamp(reveal));
    ctx.save();
    ctx.globalAlpha = clamp(reveal * 1.6);
    for (let i = 0; i < shown; i++) {
      const f = h.flecks[i];
      ctx.fillStyle = f.c;
      drawLeaf(ctx, Math.round(f.x), Math.round(f.y), f.s, f.dir, 2.4);
    }
    ctx.fillStyle = pal[0];
    for (let i = 0; i < shown; i++) {
      const f = h.flecks[i];
      if (f.cap) drawLeafCap(ctx, Math.round(f.x), Math.round(f.y), f.s, 2.4);
    }
    ctx.restore();
  }

  /* 碎叶堆叶子三遍绘制，与树冠一致：主体 → 底部阴影条 → pal[0] 高光帽。
     pick 决定画哪些碎片（碎纸阶段 heap / 长树阶段 heap+ground+vanish）。 */
  drawHeapLeaves(ctx, pick, posOf) {
    const list = [];
    for (const s of this.shards || []) {
      if (!pick(s) || !s.leaf) continue;
      const p = posOf ? posOf(s) : s;
      if (!p || p.alpha <= .01) continue;
      list.push({ s, x: Math.round(p.x), y: Math.round(p.y), alpha: p.alpha == null ? 1 : p.alpha });
    }
    for (const it of list) {
      ctx.globalAlpha = it.alpha;
      ctx.fillStyle = it.s.leaf.c;
      drawLeaf(ctx, it.x, it.y, it.s.leaf.s, it.s.leaf.dir, it.s.leaf.scale);
    }
    ctx.fillStyle = 'rgba(20,26,20,.28)';
    for (const it of list) {
      if (it.s.leaf.s <= 1) continue;
      ctx.globalAlpha = it.alpha;
      const sc = it.s.leaf.scale;
      ctx.fillRect(it.x + Math.round(sc), it.y + Math.round((it.s.leaf.s * 2 - 3) * sc),
        Math.max(1, Math.round((it.s.leaf.s * 2 - 2) * sc)), Math.max(1, Math.round(sc)));
    }
    for (const it of list) {
      if (!it.s.leaf.cap) continue;
      ctx.globalAlpha = it.alpha;
      ctx.fillStyle = it.s.leaf.pal0;
      drawLeafCap(ctx, it.x, it.y, it.s.leaf.s, it.s.leaf.scale);
    }
    ctx.globalAlpha = 1;
  }

  drawShred(now, ctx) {
    const h = this.heapInfo, m = this.machine, card = this.cardAnim;
    if (!h || !m || !card) return;
    const w = this.w;
    const t = (now - this.t0) / 1000;
    const dt = this._slast ? Math.min(.05, (now - this._slast) / 1000) : 0;
    this._slast = now;
    const approach = .46, hover = .22, insertDur = 1.78;
    const emitT0 = approach + hover;

    // 卡片先滑到槽口上方，悬一下，再被慢慢吞进机器
    let cardVisible = true;
    if (t < approach) {
      const k = easeInOut(clamp(t / approach));
      card.x = lerp(card.start.x, m.cx, k);
      card.y = lerp(card.start.y, m.hoverY, k);
      card.w = lerp(card.start.w, m.cardW, k);
      card.h = lerp(card.start.h, m.cardH, k);
    } else if (t < emitT0) {
      const k = (t - approach) / hover;
      card.x = m.cx;
      card.w = m.cardW; card.h = m.cardH;
      card.y = m.hoverY - Math.sin(k * Math.PI) * 3 + k * 5;
    } else {
      const k = (t - emitT0) / insertDur;
      card.x = m.cx;
      card.w = m.cardW; card.h = m.cardH;
      card.y = m.hoverY + (m.cardH + m.mh * .7) * Math.min(1.12, k);
      if (k > 1.06) cardVisible = false;
    }

    const machineIn = easeOut(clamp(t / .4));
    const feed = clamp((t - emitT0) / insertDur);
    const buzz = t > emitT0 - .04 && t < emitT0 + insertDur + .06
      ? Math.min(1, .45 + Math.sin(feed * Math.PI) * .75)
      : 0;

    // 卡片只露出槽口线以上的部分
    if (cardVisible) {
      ctx.save();
      ctx.beginPath();
      ctx.rect(0, 0, w, Math.max(0, m.slitY + 1));
      ctx.clip();
      ctx.save();
      ctx.shadowColor = 'rgba(22,24,28,.28)';
      ctx.shadowBlur = card.w * .12;
      ctx.shadowOffsetY = card.w * .055;
      ctx.fillStyle = '#fafaf7';
      ctx.fillRect(card.x - card.w / 2, card.y - card.h / 2, card.w, card.h);
      ctx.restore();
      ctx.imageSmoothingEnabled = false;
      ctx.drawImage(card.source, card.x - card.w / 2, card.y - card.h / 2, card.w, card.h);
      ctx.strokeStyle = 'rgba(28,30,32,.12)';
      ctx.lineWidth = 1;
      ctx.strokeRect(card.x - card.w / 2 + .5, card.y - card.h / 2 + .5, card.w - 1, card.h - 1);
      ctx.restore();
    }

    // 碎片发射 + 下落物理
    const heap = h.heap, binW = h.binW, hx0 = h.x0;
    let resting = 0;
    let falling = 0;
    for (let i = 0; i < this.shards.length; i++) {
      const s = this.shards[i];
      if (s.life === 'queued') {
        if (t < s.emitAt) continue;
        s.life = 'falling';
        s.x = s.sx;
        s.y = m.cy + m.mh * .42;
        const rel = (s.x - m.cx) / (m.cardW * .48);
        s.vx = rel * (26 + s.seed * 36) + (s.seed - .5) * 46;
        s.vy = 18 + s.seed * 55;
      }
      if (s.life === 'falling') {
        falling++;
        const vt = 360 + s.seed * 190;
        s.vy = Math.min(vt, s.vy + 1500 * dt);
        // 落点往中心收一点，才能堆成圆丘而不是摊平
        s.vx += (h.cx - s.x) * 1.55 * dt;
        s.vx *= Math.max(0, 1 - 1.15 * dt);
        s.x += s.vx * dt;
        s.y += s.vy * dt;
        const lim = h.cardW * .5;
        if (s.x < h.cx - lim) { s.x = h.cx - lim; s.vx = Math.abs(s.vx) * .25; }
        if (s.x > h.cx + lim) { s.x = h.cx + lim; s.vx = -Math.abs(s.vx) * .25; }
        let bi = Math.floor((s.x - hx0) / binW);
        let top;
        if (bi < 0 || bi >= h.bins) { top = h.groundY; bi = -1; } else top = heap[bi];
        if (s.y + s.sz * .5 >= top && s.vy > 0) {
          // 先看脚下这一格还放不放得下，放不下就沿坡滚到相邻较低的一格
          const step = s.sz * .52;
          let target = -1;
          if (bi >= 0 && heap[bi] - step >= h.cap[bi]) target = bi;
          if (target < 0 && bi >= 0) {
            for (let d = 1; d <= 9; d++) {
              const l = bi - d, r = bi + d;
              const lok = l >= 0 && heap[l] - step >= h.cap[l];
              const rok = r < h.bins && heap[r] - step >= h.cap[r];
              if (lok && rok) target = heap[l] > heap[r] ? l : r;
              else if (lok) target = l;
              else if (rok) target = r;
              if (target >= 0) break;
            }
          }
          s.life = 'heap';
          if (target >= 0) {
            // 落点打散一点，别让每一列叠成一根整齐的柱子
            s.x = hx0 + (target + .5) * binW + (s.seed - .5) * binW * .92;
            s.y = heap[target] - s.sz * .5 + (s.seed - .5) * 2.4;
            heap[target] = Math.max(h.cap[target], heap[target] - step);
          } else {
            // 堆长满了，散落在土丘脚边
            s.y = h.groundY - s.sz * .5;
            const side = s.x >= h.cx ? 1 : -1;
            s.x = h.cx + side * (h.halfW + (0.1 + s.seed * .55) * h.cardW * .22);
          }
          s.leaf = this.heapLeafStyle(s);
          s.heapColor = s.leaf ? s.leaf.c : s.color;
        }
      }
      if (s.life === 'heap') resting++;
    }
    h.resting = resting;

    // 丘脚边缘碎叶垫底：随已落定碎片比例渐显（堆未形成不提前露）
    const settledRatio = this.shards.length ? resting / this.shards.length : 0;
    this.drawFlecks(ctx, easeOut(clamp((settledRatio - .04) / .6)));
    // 落定的碎片：与树冠同一叶形模板/阴影条/高光帽（drawLeaf 共用）
    this.drawHeapLeaves(ctx, s => s.life === 'heap');
    for (let i = 0; i < this.shards.length; i++) {
      const s = this.shards[i];
      if (s.life !== 'falling') continue;
      const sz = s.sz;
      // 用宽度变化模拟碎片翻滚
      const wv = sz * (.58 + .42 * Math.abs(Math.cos(s.y * .02 + s.seed * 6.28)));
      ctx.fillStyle = s.color;
      ctx.fillRect(Math.round(s.x - wv / 2), Math.round(s.y - sz / 2), Math.max(1, Math.ceil(wv)), Math.ceil(sz));
    }

    // 机器压在卡片与碎片之上
    this.drawMachine(ctx, m, machineIn, buzz, now);

    // 所有碎片都吐完、落稳了，再停半拍交给长树
    if (t > emitT0 + insertDur + .12 && resting === this.shards.length && falling === 0) {
      if (!this.settledAt) this.settledAt = now;
      if (now - this.settledAt > 360 && this.onShredDone) {
        const done = this.onShredDone;
        this.onShredDone = null;
        done();
      }
    }
  }

  /* 从纸堆里长出一棵树。传了 photo（用户自己那张像素画）时，
     叶子就从照片里取色，树冠长成照片的像素拼贴。 */
  grow({ theme, seed = 1, baseX, baseY, photo, fromHeap = false }) {
    const R = rng(seed * 7 + 3);
    // 从碎纸机堆出来的土丘里长：位置直接用土丘的几何
    const heap = fromHeap && this.heapInfo && this.shards.length ? this.heapInfo : null;
    const bx = heap ? heap.cx : (baseX == null ? this.w / 2 : baseX);
    const by = heap ? heap.groundY + 2 : (baseY == null ? Math.min(this.h - 60, this.h * .9) : baseY);
    const GROW_DUR = 2.5;
    const H = heap
      ? Math.min(this.h * .56, this.w * .92, 600)
      : Math.min(this.h * .82, this.w * 1.25, 640);
    const segs = [];
    const leaves = [];
    const pal = TREE_PALETTES[theme.id] || TREE_PALETTES.leaves;

    let field = null;
    if (photo) {
      if (this._field && this._field.canvas === photo) field = this._field.field;
      else {
        field = buildPhotoField(photo);
        this._field = { canvas: photo, field };
      }
    }

    // 叶簇团中心：叶子被吸附向最近的团心，树冠成团、有疏密，不再均匀撒点
    const clumps = [];
    for (let i = 0; i < 38; i++) {
      // 椭圆内均匀分布（拒绝采样），树冠顶部也有团，不只围着枝条
      let ux = 0, uy = 0;
      do { ux = R() * 2 - 1; uy = R() * 2 - 1; } while (ux * ux + uy * uy > .82);
      clumps.push({
        x: bx + ux * H * .5,
        y: by - H * .6 + uy * H * .4,
        r: H * (.09 + R() * .09),
      });
    }
    const leafAt = (x, y, t0, depth, spread = 18, size = 0, allowOut = false) => {
      const cx = bx, cy = by - H * .6;
      // 向最近团心吸附（只吸一部分，保留枝条走向），团间自然留空隙
      let best = null, bd = 1e9;
      for (const c of clumps) {
        const d = (x - c.x) * (x - c.x) + (y - c.y) * (y - c.y);
        if (d < bd) { bd = d; best = c; }
      }
      if (best && bd < best.r * best.r * 2.6) {
        const pull = .24 * (1 - Math.sqrt(bd) / (best.r * 1.62));
        x += (best.x - x) * pull; y += (best.y - y) * pull;
      }
      const dx = (x - cx) / (H * .56), dy = (y - cy) / (H * .46);
      if (dx * dx + dy * dy > 1 && !allowOut) return;
      const rr = Math.sqrt(dx * dx + dy * dy);
      // 团间空隙噪声：波长约百像素的疏密洞，透出枝条与背景
      const hole = Math.sin(x * .045 + 1.7) * Math.sin(y * .058 - .6)
        + .5 * Math.sin(x * .11 - y * .07);
      if (!allowOut && hole > .98 && R() < .45) return;
      // 大小层次/强垂直渐变/叶朝向/高光帽：与碎叶堆共用同一套参数
      const s = leafSize(rr, R(), size);
      const hgt = clamp((y - (by - H * .92)) / (H * .92));
      const shade = leafShade(hgt, dx, (R() - .5) * .9);
      const front = R() < .18;
      const dir = leafDir(dx, dy, (R() - .5) * .7);
      // 照片模式不套主题色，也就没有高光帽
      const cap = !field && leafCap(theme.id, shade, hgt, R());
      // 前层叶子比后层晚一点冒出，弹一下带轻微过冲；频率/相位各自独立，摆动才有视差
      leaves.push({
        x: x + (R() - .5) * spread, y: y + (R() - .5) * spread * .8,
        t: front ? Math.min(.97, t0 + .05) : t0, s,
        dur: .15 + R() * .08,
        // 照片模式的颜色等树冠范围定下来再按位置取（见撒完叶子之后那段）
        c: pal[shade],
        ph: R() * 6.28, amp: .4 + R() * 1.1, freq: .85 + R() * .5,
        front, dir, cap,
      });
    };

    // 树形在受控范围内随机：主干高矮、微倾、两侧枝长短/张角、低位侧枝都有小幅变化，
    // 但每一步都夹在安全区间内，避免出现歪向一边、断枝或越出画面的树。
    const shape = {
      lean: (R() - .5) * .1,                         // 主干左右微倾 ±0.05 rad
      trunkLen: .26 + R() * .04,                     // 主干高度 0.26–0.30 H
      highY: .125 + R() * .035,                      // 高位侧枝的高度
      highAngL: .66 + R() * .14,                     // 左侧枝张角 0.66–0.80
      highAngR: .66 + R() * .14,
      highLenL: .16 + R() * .035,                    // 左侧枝长度
      highLenR: .16 + R() * .035,
      lowY: .055 + R() * .035,
      lowAngL: .94 + R() * .12,
      lowAngR: .94 + R() * .12,
      lowLenL: .095 + R() * .03,
      lowLenR: .095 + R() * .03,
    };

    const branch = (x, y, ang, len, wid, depth, t0, t1) => {
      // 每一段自身再弯两次，枝条才有弧线；弯曲幅度有限，枝条不会突然拐弯
      const parts = depth >= 3 ? 3 : 2;
      let cx = x, cy = y, ca = ang, t = t0;
      for (let k = 0; k < parts; k++) {
        ca += (R() - .5) * .16 + (k === 0 ? 0 : (R() - .5) * .1);
        // 枝条朝向保持在向上张开的大区间里，不会垂到地面或横向戳出画面
        ca = clamp(ca, .38, Math.PI - .38);
        const segLen = len / parts;
        const nx = clamp(cx + Math.cos(ca) * segLen, 12, this.w - 12);
        const ny = Math.max(14, cy - Math.sin(ca) * segLen);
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
        // 分叉角度和长度在较窄的区间内变化：有随机感，但树冠不会一边倒或过稀
        const spread = .32 + R() * .18;
        const dir = kids === 1 ? (R() < .5 ? -1 : 1) : (k === 0 ? -1 : 1);
        const na = clamp(ca + dir * spread, .42, Math.PI - .42);
        const nl = len * (.59 + R() * .12);
        const nt = lerp(t0, t1, .42 + k * .1);
        branch(cx, cy, na, nl, Math.max(1.3, wid * .58), depth - 1, nt, Math.min(1, nt + (t1 - nt) * 1.3));
      }
    };

    branch(bx, by, Math.PI / 2 + shape.lean, H * shape.trunkLen, 13, 4, 0, .34);
    branch(bx + (R() - .5) * 4, by - H * shape.highY, Math.PI / 2 + shape.highAngL, H * shape.highLenL, 6, 3, .14, .4);
    branch(bx + (R() - .5) * 4, by - H * (shape.highY + .05), Math.PI / 2 - shape.highAngR, H * shape.highLenR, 6, 3, .2, .46);
    // 两根低位侧枝，别让树干下半截空着
    branch(bx, by - H * (shape.highY - .01), Math.PI / 2 + shape.lowAngL, H * shape.lowLenL, 4.5, 2, .26, .58);
    branch(bx, by - H * (shape.lowY), Math.PI / 2 - shape.lowAngR, H * shape.lowLenR, 4.5, 2, .3, .62);

    // 顺着枝条补叶子：只在枝条附近撒，树冠才不会出现悬空的叶团
    const anchors = [];
    for (const s of segs) {
      const d = Math.hypot(s.x2 - s.x1, s.y2 - s.y1);
      const n = Math.max(1, Math.round(d / 7));
      for (let i = 0; i <= n; i++) {
        anchors.push([s.x1 + (s.x2 - s.x1) * i / n, s.y1 + (s.y2 - s.y1) * i / n]);
      }
    }
    for (let k = 0; k < 2200; k++) {
      const a = anchors[Math.floor(R() * anchors.length)];
      const ang = R() * 6.283, rr = Math.pow(R(), 1.35) * 32;
      leafAt(a[0] + Math.cos(ang) * rr, a[1] + Math.sin(ang) * rr * .85, .3 + R() * .62, 2, 5, R() < .62 ? 2 : 3);
    }
    // 团心再补一层密叶，团块更蓬松饱满
    for (const c of clumps) {
      const n = 52 + Math.floor(R() * 36);
      for (let k = 0; k < n; k++) {
        const ang = R() * 6.283, rr = Math.sqrt(R()) * c.r;
        leafAt(c.x + Math.cos(ang) * rr, c.y + Math.sin(ang) * rr * .85, .35 + R() * .6, 2, 4, R() < .45 ? 2 : 3);
      }
    }
    // 边缘碎叶：椭圆外一圈散落小叶，轮廓不结硬边
    for (let k = 0; k < 220; k++) {
      const ang = R() * 6.283, rr = 1 + Math.pow(R(), 1.6) * .13;
      leafAt(bx + Math.cos(ang) * rr * H * .56, by - H * .6 + Math.sin(ang) * rr * H * .46,
        .45 + R() * .5, 1, 3, 1, true);
    }
    // 树下草叶：贴地一簇碎叶，颜色按离树干远近由深到亮（照片模式跳过）
    if (!field) {
      for (let k = 0; k < 160; k++) {
        const gx = bx + (R() - .5) * H * 1.05;
        const gy = by + 2 - Math.pow(R(), 1.8) * 9;
        const shade = clamp(Math.round(1 + Math.abs(gx - bx) / (H * .5) * 1.6 + (R() - .5) * 1.4), 0, 4);
        leaves.push({
          x: gx, y: gy, t: .8 + R() * .18, s: 1, dur: .15 + R() * .08,
          c: pal[shade], ph: R() * 6.28, amp: .3 + R() * .6, freq: .85 + R() * .5,
          front: false, dir: Math.floor(R() * 4), cap: false,
        });
      }
    }

    // 叶子撒完了，树冠的真实范围也就定了：把照片按这个范围铺上去，
    // 每一片叶子的颜色都是它所在位置对应的那个像素
    if (field && leaves.length) {
      // 用 4%~96% 分位而不是极值：几片飘出去的孤叶不该把整张照片拉变形
      const xs = leaves.map(l => l.x).sort((a, b) => a - b);
      const ys = leaves.map(l => l.y).sort((a, b) => a - b);
      const q = (arr, p) => arr[Math.min(arr.length - 1, Math.max(0, Math.round((arr.length - 1) * p)))];
      let miX = q(xs, .04), maX = q(xs, .96);
      let miY = q(ys, .04), maY = q(ys, .96);
      // 叶子是 2~6px 的方块，边界放宽一点，别把照片最外一圈像素切掉
      miX -= 4; miY -= 4; maX += 6; maY += 6;
      const w = Math.max(1, maX - miX), h = Math.max(1, maY - miY);
      // cover 裁切：树冠比照片扁，宁可裁掉上下，也别把人的脸横向拉宽
      const ar = w / h, pr = photo.width / photo.height;
      let sx = 0, sy = 0, sw = 1, sh = 1;
      if (ar > pr) sh = pr / ar; else sw = ar / pr;
      sx = (1 - sw) / 2;
      sy = (1 - sh) * .42;
      for (const l of leaves) {
        let u = (l.x - miX) / w, v = (l.y - miY) / h;
        u = u < 0 ? 0 : u > .999 ? .999 : u;
        v = v < 0 ? 0 : v > .999 ? .999 : v;
        const gx = ((sx + u * sw) * field.gw) | 0;
        const gy = ((sy + v * sh) * field.gh) | 0;
        l.c = field.colors[field.grid[gy * field.gw + gx]];
      }
    }

    // 从土丘长树：把堆里的碎片一片片“吸”上树冠，成为叶子
    if (heap) {
      const pool = this.shards.filter(s => s.life === 'heap');
      for (let i = pool.length - 1; i > 0; i--) {
        const j = (R() * (i + 1)) | 0;
        const tmp = pool[i]; pool[i] = pool[j]; pool[j] = tmp;
      }
      const order = leaves.map((_, idx) => idx);
      for (let i = order.length - 1; i > 0; i--) {
        const j = (R() * (i + 1)) | 0;
        const tmp = order[i]; order[i] = order[j]; order[j] = tmp;
      }
      const flyN = Math.min(Math.floor(pool.length * .84), order.length);
      for (let i = 0; i < flyN; i++) {
        const l = leaves[order[i]], s = pool[i];
        const hFrac = clamp((by - l.y) / H);
        const delay = .10 + hFrac * .36 + R() * .32;
        const dur = .58 + R() * .30;
        l.t = Math.min(.96, (delay + dur) / GROW_DUR);
        l.fly = true;
        // 叶子是飞上来的，等碎片到了再接管；出生时间取“到达之后”偏晚一点，避免重合
        s.life = 'flying';
        s.fly = {
          tx: l.x, ty: l.y,
          delay, dur,
          cx: s.x + (l.x - s.x) * .36 + (R() - .5) * 110,
          cy: Math.min(s.y, l.y) - 40 - R() * 90,
          c0: rgbOf(s.heapColor || s.color),
          c1: rgbOf(l.c),
          s1: l.s * 2,
          ph: R() * 6.28,
        };
      }
      for (let i = flyN; i < pool.length; i++) {
        const s = pool[i];
        const rgb = rgbOf(s.color);
        const dark = rgb[0] * .299 + rgb[1] * .587 + rgb[2] * .114;
        // 留一部分深色碎片落在树根周围当落叶残渣；白纸边之类的直接散掉
        if (dark < 190 && R() < .5) {
          s.life = 'ground';
          s.ground = {
            tx: bx + (R() - .5) * heap.cardW * 1.02,
            ty: by - s.sz * .45 + (R() - .5) * 9,
            delay: R() * .35,
            dur: .45 + R() * .3,
            cp: 6 + R() * 14,
          };
        } else {
          s.life = 'vanish';
          s.vanish = { delay: R() * .5, dur: .45 + R() * .3 };
        }
      }
    }

    this.mode = 'tree';
    // 减少动效时把时间拨到"已经长完"，静态画一帧就结束
    this.t0 = this.reduce ? performance.now() - 4000 : performance.now();
    this.scene = {
      theme, seed, baseX: bx, baseY: by, segs, leaves, pal, grownAt: 0, H, trunk: null,
      shadow: field ? field.shadow : pal[4],
      leafColors: field ? field.colors : pal,
      buckets: this.bucketize(leaves),
      shards: heap ? this.shards : null,
      heap: heap || null,
      machine: heap ? this.machine : null,
      fromHeap: !!heap,
      growDur: GROW_DUR,
      blownAt: 0,
      blowFlyers: [],
      gustK: heap ? 1 : .8,
      gustDone: false,
    };
    this.leaves = [];
    // 树冠里慢慢游动的几点萤火
    this.flies = [];
    const fr = rng(seed * 13 + 7);
    for (let i = 0; i < 7; i++) {
      this.flies.push({
        x: bx + (fr() - .5) * H * .82,
        y: by - H * (.22 + fr() * .55),
        r: 10 + fr() * 26,
        sp: .16 + fr() * .22,
        ph: fr() * 6.28,
        front: i % 3 === 0,
        c: i % 4 === 0 ? '#fff9d6' : pal[0],
      });
    }
    this.wake();
    return new Promise(res => {
      this.onGrowDone = res;
      if (this.reduce) this.paintOnce();
    });
  }

  /* 一阵风吹过：约百分之八的叶子离开枝头，向斜上方翻飞散开 */
  startBreeze(sc) {
    sc.blownAt = performance.now();
    // 风包络：0.38s 涨到峰值 → 0.62s 保持 → 1.5s 回落，之后回到轻摆
    this.gust(sc.gustK || 1);
    const R = rng(sc.seed * 31 + 7);
    const dir = R() < .5 ? -1 : 1;
    const k = sc.gustK || 1;
    sc.blowFlyers = [];
    for (const l of sc.leaves) {
      if (l.blown) continue;
      if (R() < .085) {
        l.blown = true;
        sc.blowFlyers.push({
          x0: l.x, y0: l.y, c: l.c, s: l.s,
          vx: (dir * (46 + R() * 92) + (R() - .5) * 30) * k,
          vy: -(48 + R() * 100) * k,
          ay: -(8 + R() * 16),
          ph: R() * 6.28,
          amp: 6 + R() * 10,
          spin: 2.4 + R() * 4,
          life: 1.0 + R() * .72,
        });
      }
    }
  }

  /* 起风：当前强度从轻摆基线升上来，保持一下，再慢慢落回 */
  gust(strength = 1) {
    const w = this.wind;
    this.lastInteract = performance.now();
    this.idlePaused = false;
    if (this.mode === 'tree' && this.scene && this.scene.grownAt) this.wake();
    w.peak = Math.max(w.current, Math.min(1, strength));
    w.mode = 'rise';
    w.t = 0;
  }

  /* 回弹/衰减都走指数平滑：per-sec 是速率常数，与帧率无关 */
  updateWind(dt) {
    const w = this.wind;
    const RISE = .38, HOLD = .62, FALL = 1.5;
    if (w.mode === 'rise') {
      w.t += dt;
      if (w.t < RISE) {
        const k = w.t / RISE;
        w.current = lerp(w.from, w.peak, 1 - Math.pow(1 - k, 3));
      } else if (w.t < RISE + HOLD) {
        w.current = w.peak;
        w.from = w.peak;
      } else {
        w.mode = 'fall'; w.t = 0; w.from = w.current;
      }
    } else if (w.mode === 'fall') {
      w.t += dt;
      const k = clamp(w.t / FALL);
      w.current = lerp(w.from, w.base, easeOut(k));
      if (k >= 1) { w.current = w.base; w.mode = 'calm'; }
    } else {
      w.current += (w.base - w.current) * (1 - Math.exp(-dt * 2));
    }
    w.phase += dt * (.9 + w.current * .5);
  }

  /* 当前风力换算成摆动倍率：轻摆约 0.86，阵风峰值约 2.0 */
  windStrength() {
    return .62 + this.wind.current * 1.38;
  }

  setSceneBase(baseX, baseY) {
    if (!this.scene) return;
    const dx = baseX - this.scene.baseX, dy = baseY - this.scene.baseY;
    this.scene.baseX = baseX; this.scene.baseY = baseY;
    this.scene.segs.forEach(s => { s.x1 += dx; s.x2 += dx; s.y1 += dy; s.y2 += dy; });
    this.scene.leaves.forEach(l => { l.x += dx; l.y += dy; });
    this.scene.trunk = null;
    if (this.reduce) this.paintOnce();
  }

  loop(now) {
    if (!this.hasWork()) { this.raf = 0; return; }
    this.raf = requestAnimationFrame(this.loop);
    const dt = Math.min(.05, (now - this.last) / 1000 || .016);
    this.last = now;
    this.time += dt;
    this.frame++;
    this.updateWind(dt);

    // 树长完 / 只有背景飘叶时，画面变化很慢，30fps 完全够用，省一半绘制；
    // 按时间而不是按帧数节流，120Hz / 30Hz 屏幕上节奏才一致。
    // 起风、吹叶的那两秒保持 60fps，不然飞叶会一顿一顿的
    const sc = this.scene;
    const blowing = (sc && sc.blownAt && now - sc.blownAt < 2800) || this.wind.mode !== 'calm';
    const grownIdle = this.mode === 'tree' && sc && sc.grownAt && !blowing;
    const slow = this.mode === 'ambient' || grownIdle;
    if (slow) {
      // 树长完后降帧并自适应：单帧绘制成本高时进一步降到约 9fps，避免每帧上万次 fillRect 烧电
      const interval = this.mode === 'ambient'
        ? (this.lowPower ? 120 : 70)
        : (this.lowPower ? 110 : 50);
      if (now - this._lastDraw < interval) return;
    }
    this._lastDraw = now;

    const ctx = this.ctx;
    ctx.clearRect(0, 0, this.w, this.h);
    if (this.fctx) this.fctx.clearRect(0, 0, this.w, this.h);

    const drawStart = performance.now();
    if (this.mode === 'ambient') this.drawAmbient(now, ctx, dt);
    else if (this.mode === 'shred') this.drawShred(now, ctx);
    else if (this.mode === 'tree') this.drawTree(now, ctx);

    // 自适应降级：按真实绘制耗时平滑判断，慢设备自动降帧；交互很少时 6 秒后彻底停帧
    const cost = performance.now() - drawStart;
    this.frameCost = this.frameCost ? this.frameCost * .82 + cost * .18 : cost;
    if (this.frameCost > 9) this.lowPower = true;
    else if (this.frameCost < 4) this.lowPower = false;
    if (grownIdle && now - Math.max(sc.grownAt || 0, this.lastInteract || 0) > 6000) {
      this.idlePaused = true;
      if (this.raf) cancelAnimationFrame(this.raf);
      this.raf = 0;
    }
  }

  drawTree(now, ctx) {
    const sc = this.scene;
    if (!sc) return;
    const t = (now - this.t0) / 1000;
    const p = clamp(t / (sc.growDur || 2.5));
    if (!sc.grownAt && p >= 1) {
      sc.grownAt = now;
      if (this.onGrowDone) { const d = this.onGrowDone; this.onGrowDone = null; d(); }
      // 长成之后来一阵风：堆里长出的树吹走一部分叶子，别的树也随风起伏一下
      if (!this.reduce && !sc.gustDone) {
        sc.gustDone = true;
        if (sc.fromHeap) this.startBreeze(sc);
        else this.gust(sc.gustK || .8);
      }
    }
    const pulse = sc.grownAt ? 1 : 0;

    // 土
    ctx.fillStyle = 'rgba(60,48,38,.16)';
    ctx.beginPath();
    ctx.ellipse(sc.baseX, sc.baseY + 4, sc.fromHeap ? 44 : 30, sc.fromHeap ? 8 : 6, 0, 0, 7);
    ctx.fill();

    // 树干 / 枝：生长时一笔笔描，长完就贴一张烘焙好的位图，省掉几千次 fillRect
    if (p >= 1) {
      this.buildTrunk();
      const tb = sc.trunkBox;
      if (sc.trunk && tb) ctx.drawImage(sc.trunk, tb.x, tb.y, tb.w, tb.h);
    } else {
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
    }

    // 土丘里的碎片：没轮到的还坐在堆里，轮到的一边翻飞一边变成树冠上的叶子
    if (sc.shards) this.drawHeapShards(now, ctx, t);

    // 叶（一部分画在卡片前面，让信像被叶子包住）
    const T = this.reduce ? 0 : this.time;
    // 风走“基线轻摆 / 阵风包络”：windStrength() 在轻摆时约 0.86，阵风峰值约 2.0
    const wind = this.wind;
    const strength = this.reduce ? 0 : this.windStrength();
    const sway = this.reduce ? 0 : Math.sin(wind.phase) * .9 * strength + Math.sin(wind.phase * 2.3 + 1.1) * .14 * wind.current;
    const bob = this.reduce ? 0 : .42 + wind.current * .8;

    // 生长时沿枝条尖端冒出的微光
    if (p < 1 && !this.reduce) {
      for (let i = 0; i < 22; i++) {
        const s = sc.segs[(Math.random() * sc.segs.length) | 0];
        const span = s.t1 - s.t0;
        if (span <= 1e-6) continue;
        const local = (p - s.t0) / span;
        if (local <= .1 || local > 1) continue;
        const e = easeOut(clamp(local));
        ctx.globalAlpha = .3 + Math.random() * .5;
        ctx.fillStyle = Math.random() < .5 ? sc.pal[0] : '#fffdf0';
        const sz = Math.random() < .6 ? 2 : 3;
        ctx.fillRect(Math.round(lerp(s.x1, s.x2, e)), Math.round(lerp(s.y1, s.y2, e)), sz, sz);
      }
      ctx.globalAlpha = 1;
    }

    // 同一批叶子只切一次颜色；坐标顺手记下来，阴影那一遍直接复用
    for (const b of sc.buckets) {
      const c2 = b.front && this.fctx ? this.fctx : ctx;
      c2.fillStyle = b.c;
      const ampK = b.front ? 1.7 : 1;
      for (const l of b.list) {
        const age = p - l.t;
        if (age <= 0 || l.blown) { l._s = 0; continue; }
        let pop;
        if (l.fly) pop = 1;
        else {
          const k = clamp(age / (l.dur || .08));
          pop = easeOut(k);
          // 前层稍微弹一下，后层安静地长出来
          if (l.front && k < 1) pop *= 1 + Math.sin(k * Math.PI) * .35;
        }
        const s = Math.round(l.s * (.5 + pop * .5));
        // 前面的叶子摆幅更大、频率各异，前后层就有了视差
        const amp = l.amp * ampK;
        const fr = l.freq || 1;
        const x = Math.round(l.x + Math.sin(T * 1.1 * fr + l.ph) * amp * sway);
        const y = Math.round(l.y + Math.cos(T * .8 * fr + l.ph) * amp * .6 * bob);
        l._x = x; l._y = y; l._s = s;
        drawLeaf(c2, x, y, s, l.dir);
      }
    }
    for (const b of sc.buckets) {
      if (b.s <= 1) continue;
      const c2 = b.front && this.fctx ? this.fctx : ctx;
      c2.fillStyle = sc.shadow;
      for (const l of b.list) {
        if (l._s > 1) c2.fillRect(l._x + 1, l._y + l._s * 2 - 3, l._s * 2 - 2, 1);
      }
    }
    // 雪光帽：上层叶顶一条最浅色，雪林有积雪反光感（单色一遍）
    {
      let any = false;
      for (const b of sc.buckets) for (const l of b.list) if (l.cap && l._s) { any = true; break; }
      if (any) {
        for (const frontPass of [false, true]) {
          const c2 = frontPass && this.fctx ? this.fctx : ctx;
          c2.fillStyle = sc.pal[0];
          for (const b of sc.buckets) {
            if (!!b.front !== frontPass) continue;
            for (const l of b.list) {
              if (l.cap && l._s) drawLeafCap(c2, l._x, l._y, l._s);
            }
          }
        }
      }
    }

    // 树冠里的萤火：慢慢游、慢慢亮
    if (pulse) {
      for (const f of this.flies) {
        const c2 = f.front && this.fctx ? this.fctx : ctx;
        const x = Math.round(f.x + Math.sin(T * f.sp + f.ph) * f.r);
        const y = Math.round(f.y + Math.cos(T * f.sp * .8 + f.ph * 1.3) * f.r * .6);
        const a = .2 + .6 * (.5 + .5 * Math.sin(T * 1.5 + f.ph * 2));
        c2.fillStyle = f.c;
        c2.globalAlpha = a * .22;
        c2.fillRect(x - 1, y - 1, 4, 4);
        c2.globalAlpha = a;
        c2.fillRect(x, y, 2, 2);
      }
      ctx.globalAlpha = 1;
      if (this.fctx) this.fctx.globalAlpha = 1;
    }

    // 被风吹走的叶子：向斜上方飘散、翻面、慢慢淡出
    if (sc.blownAt) {
      const bt = (now - sc.blownAt) / 1000;
      let alive = 0;
      for (const f of sc.blowFlyers) {
        if (bt > f.life) continue;
        alive++;
        const k = bt / f.life;
        const x = f.x0 + f.vx * bt + Math.sin(bt * 3.2 + f.ph) * f.amp * Math.min(1, bt * 2);
        const y = f.y0 + f.vy * bt + f.ay * bt * bt * .5;
        const w2 = Math.abs(Math.cos(bt * f.spin + f.ph)) > .32 ? f.s * 2 : Math.max(1, f.s * .8);
        ctx.globalAlpha = 1 - Math.pow(k, 1.7);
        ctx.fillStyle = f.c;
        ctx.fillRect(Math.round(x), Math.round(y), Math.max(1, Math.round(w2)), f.s * 2);
      }
      ctx.globalAlpha = 1;
      if (!alive) sc.blownAt = 0;
    }

    // 树上偶尔飘下的叶子
    if (pulse && !this.reduce && Math.random() < .045) {
      this.leaves.push({
        x: sc.baseX + (Math.random() - .5) * 210,
        y: sc.baseY - 130 - Math.random() * 130,
        vy: .18 + Math.random() * .3,
        ph: Math.random() * 6.28,
        c: sc.leafColors[1 + (Math.random() * (sc.leafColors.length - 1) | 0)],
      });
    }
    for (let i = this.leaves.length - 1; i >= 0; i--) {
      const l = this.leaves[i];
      l.vy += .012;
      l.y += l.vy;
      const wk = this.reduce ? 1 : this.windStrength();
      l.x += Math.sin(T * 1.4 + l.ph) * .8 * wk;
      ctx.fillStyle = l.c;
      // 翻面时看起来是一窄一宽
      ctx.fillRect(l.x, l.y, Math.sin(T * 2.2 + l.ph) > 0 ? 3 : 2, 3);
      if (l.y > this.h + 10) this.leaves.splice(i, 1);
    }

    // 碎纸机在树开始长的时候向上淡出
    if (sc.machine) {
      const mk = clamp(t / .42);
      const alpha = 1 - mk;
      if (alpha > .003) {
        this.drawMachine(ctx, sc.machine, alpha, 0, now, -easeOut(mk) * 30);
      }
    }
  }

  /* 土丘碎片按生命周期推进：
     heap（还在堆里等）→ flying（飞向树冠，到点变 canopy 交给叶子）
                          → ground（落到树根旁）/ vanish（淡出成 gone） */
  drawHeapShards(now, ctx, t) {
    const shards = this.shards;
    if (!shards) return;
    this.drawFlecks(ctx);
    const pos = new Map();
    for (let i = 0; i < shards.length; i++) {
      const s = shards[i];
      if (s.life === 'canopy' || s.life === 'gone' || s.life === 'queued' || s.life === 'falling') continue;
      let x = s.x, y = s.y, sz = s.sz, alpha = 1;
      let col = s.heapColor || s.color;

      if (s.life === 'flying') {
        const f = s.fly;
        const age = t - f.delay;
        if (age <= 0) {
          // 还在堆里等着被吸走
        } else if (age >= f.dur) {
          s.life = 'canopy';
          continue;
        } else {
          const k = easeInOut(clamp(age / f.dur));
          const u = 1 - k;
          x = u * u * s.x + 2 * u * k * f.cx + k * k * f.tx;
          y = u * u * s.y + 2 * u * k * f.cy + k * k * f.ty;
          sz = lerp(s.sz, f.s1, k);
          if (k > .55) col = mixRgbString(f.c0, f.c1, (k - .55) / .45);
          const wv = sz * (.42 + .58 * Math.abs(Math.cos(age * 10.5 + f.ph)));
          ctx.fillStyle = col;
          ctx.fillRect(Math.round(x - wv / 2), Math.round(y - sz / 2), Math.max(1, Math.ceil(wv)), Math.max(1, Math.round(sz)));
          continue;
        }
      } else if (s.life === 'ground') {
        const g = s.ground;
        const k = easeInOut(clamp((t - g.delay) / g.dur));
        if (k > 0) {
          x = lerp(s.x, g.tx, k);
          y = lerp(s.y, g.ty, k) - Math.sin(k * Math.PI) * g.cp;
          sz = s.sz * lerp(1, .92, k);
        }
      } else if (s.life === 'vanish') {
        const v = s.vanish;
        const age = t - v.delay;
        if (age >= 0) {
          if (age >= v.dur) { s.life = 'gone'; continue; }
          const k = easeOut(clamp(age / v.dur));
          y -= k * 48;
          sz *= (1 - k * .82);
          alpha = 1 - k;
        }
      }
      if (alpha <= .01 || sz <= .4) continue;
      // 位置居中对齐叶模板左上角；vanish 缩小靠 alpha+位移表达，叶形不变
      pos.set(s, { x: x - sz / 2, y: y - sz / 2, alpha });
    }
    // 堆里/落根/淡出的碎叶与树冠同一叶形绘制
    this.drawHeapLeaves(ctx, s => pos.has(s), s => pos.get(s));
  }

  /* 叶子按"颜色 + 大小 + 前后层"分桶：每帧只切十几次画笔，而不是几千次 */
  bucketize(leaves) {
    const map = new Map();
    for (const l of leaves) {
      const k = l.c + '|' + l.s + '|' + (l.front ? 1 : 0);
      let arr = map.get(k);
      if (!arr) map.set(k, arr = { c: l.c, s: l.s, front: !!l.front, list: [] });
      arr.list.push(l);
    }
    return [...map.values()];
  }

  /* 树干不会动，长完就烘到一张位图上，之后每帧只 drawImage 一次 */
  buildTrunk() {
    const sc = this.scene;
    if (!sc || sc.trunk) return;
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const s of sc.segs) {
      const w = Math.max(2, Math.round(s.w)) + 4;
      minX = Math.min(minX, s.x1 - w, s.x2 - w);
      minY = Math.min(minY, s.y1 - w, s.y2 - w);
      maxX = Math.max(maxX, s.x1 + w, s.x2 + w);
      maxY = Math.max(maxY, s.y1 + w, s.y2 + w);
    }
    if (!Number.isFinite(minX)) return;
    minX = Math.max(0, Math.floor(minX)); minY = Math.max(0, Math.floor(minY));
    maxX = Math.min(this.w, Math.ceil(maxX)); maxY = Math.min(this.h, Math.ceil(maxY));
    const bw = Math.max(1, maxX - minX), bh = Math.max(1, maxY - minY);

    const off = document.createElement('canvas');
    off.width = Math.round(bw * this.dpr);
    off.height = Math.round(bh * this.dpr);
    const x = off.getContext('2d');
    x.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    x.imageSmoothingEnabled = false;
    x.translate(-minX, -minY);
    for (const s of sc.segs) {
      const w = Math.max(2, Math.round(s.w));
      x.fillStyle = w > 5 ? '#4a3a2c' : w > 3 ? '#5a4635' : '#6a5640';
      this.pixelLine(x, s.x1, s.y1, s.x2, s.y2, w);
    }
    sc.trunk = off;
    sc.trunkBox = { x: minX, y: minY, w: bw, h: bh };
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
