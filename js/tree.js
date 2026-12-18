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
    this.dust = [];
    this.onDone = null;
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

    this.resize();
    this.loop = this.loop.bind(this);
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
      if (this.reduce) this.paintOnce();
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
    this.dust = [];
    this.leaves = [];
    this.motes = [];
    this.motesTheme = null;
    this._field = null;
    this.onDone = null;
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
      const x = m.x + Math.sin(T * .5 + m.ph) * m.amp;
      const w = m.spin ? (Math.sin(T * 1.6 + m.ph) > 0 ? m.size : 1) : m.size;
      ctx.globalAlpha = m.a;
      ctx.fillStyle = m.c;
      ctx.fillRect(Math.round(x), Math.round(m.y), w, Math.max(2, m.size));
    }
    ctx.globalAlpha = 1;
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
    // 纸屑落定时扬起的一层细尘，很淡，但让"埋下去"这件事有重量
    this.dust = [];
    for (let i = 0; i < 16; i++) {
      this.dust.push({
        x: pileX + (R() - .5) * 70,
        y: pileY + (R() - .5) * 12,
        vx: (R() - .5) * 26,
        vy: -(14 + R() * 26),
        t0: this.t0 + 700 + R() * 500,
        s: R() < .5 ? 1 : 2,
        c: i % 4 === 0 ? theme.paper.pale : theme.paper.lite,
      });
    }
    this.wake();
    return new Promise(res => { this.onShredDone = res; });
  }

  /* 从纸堆里长出一棵树。传了 photo（用户自己那张像素画）时，
     叶子就从照片里取色，树冠长成照片的像素拼贴。 */
  grow({ theme, seed = 1, baseX, baseY, photo }) {
    const R = rng(seed * 7 + 3);
    const bx = baseX == null ? this.w / 2 : baseX;
    const by = baseY == null ? Math.min(this.h - 60, this.h * .9) : baseY;
    const H = Math.min(this.h * .82, this.w * 1.25, 640);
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

    const leafAt = (x, y, t0, depth, spread = 18, size = 0) => {
      const cx = bx, cy = by - H * .6;
      const dx = (x - cx) / (H * .56), dy = (y - cy) / (H * .46);
      if (dx * dx + dy * dy > 1) return;
      const s = size || (R() < .35 ? 1 : 2);
      const hgt = clamp((y - (by - H * .92)) / (H * .92));
      const shade = clamp(Math.round(hgt * 3.4 + R() * 1.1 - .5), 0, 4);
      leaves.push({
        x: x + (R() - .5) * spread, y: y + (R() - .5) * spread * .8,
        t: t0, s,
        // 照片模式的颜色等树冠范围定下来再按位置取（见撒完叶子之后那段）
        c: pal[shade],
        ph: R() * 6.28, amp: .4 + R() * 1.1,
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

    this.mode = 'tree';
    // 减少动效时把时间拨到"已经长完"，静态画一帧就结束
    this.t0 = this.reduce ? performance.now() - 4000 : performance.now();
    this.scene = {
      theme, seed, baseX: bx, baseY: by, segs, leaves, pal, grownAt: 0, H, trunk: null,
      shadow: field ? field.shadow : pal[4],
      leafColors: field ? field.colors : pal,
      buckets: this.bucketize(leaves),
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

    // 树长完 / 只有背景飘叶时，画面变化很慢，30fps 完全够用，省一半绘制
    const slow = this.mode === 'ambient' || (this.mode === 'tree' && this.scene && this.scene.grownAt);
    if (slow && (this.frame & 1)) return;

    const ctx = this.ctx;
    ctx.clearRect(0, 0, this.w, this.h);
    if (this.fctx) this.fctx.clearRect(0, 0, this.w, this.h);

    if (this.mode === 'ambient') this.drawAmbient(now, ctx, dt);
    else if (this.mode === 'shred') this.drawShred(now, ctx);
    else if (this.mode === 'tree') this.drawTree(now, ctx);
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
      // 种子的微光：一呼一吸
      const pulse = .5 + Math.sin(t * 2.4) * .12;
      const rad = 40 + Math.sin(t * 1.6) * 8;
      const g = ctx.createRadialGradient(pileX, pileY, 0, pileX, pileY, rad);
      g.addColorStop(0, `rgba(255,250,220,${pulse})`);
      g.addColorStop(1, 'rgba(255,250,220,0)');
      ctx.fillStyle = g;
      ctx.fillRect(pileX - 50, pileY - 50, 100, 100);
    }
    this.drawDust(now, ctx);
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

    this.drawDust(now, ctx);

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

    // 叶（一部分画在卡片前面，让信像被叶子包住）
    const T = this.reduce ? 0 : this.time;
    // 风不是匀速的：给摆动加一层很慢的强弱变化，整棵树就有了呼吸
    const gust = .72 + .28 * Math.sin(T * .37) + .18 * Math.sin(T * .13 + 1.1);
    const sway = Math.sin(T * .9) * .9 * gust;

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
        if (p <= l.t) { l._s = 0; continue; }
        const pop = clamp((p - l.t) / .08);
        const s = Math.round(l.s * (0.5 + pop * .5));
        // 前面的叶子摆幅更大，前后层就有了视差
        const amp = l.amp * ampK;
        const x = Math.round(l.x + Math.sin(T * 1.1 + l.ph) * amp * sway);
        const y = Math.round(l.y + Math.cos(T * .8 + l.ph) * amp * .6 * gust);
        l._x = x; l._y = y; l._s = s;
        c2.fillRect(x, y, s * 2, s * 2);
      }
    }
    for (const b of sc.buckets) {
      if (b.s <= 1) continue;
      const c2 = b.front && this.fctx ? this.fctx : ctx;
      c2.fillStyle = sc.shadow;
      for (const l of b.list) {
        if (l._s > 1) c2.fillRect(l._x, l._y + l._s * 2 - 2, l._s * 2, 2);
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
      l.x += Math.sin(T * 1.4 + l.ph) * .8;
      ctx.fillStyle = l.c;
      // 翻面时看起来是一窄一宽
      ctx.fillRect(l.x, l.y, Math.sin(T * 2.2 + l.ph) > 0 ? 3 : 2, 3);
      if (l.y > this.h + 10) this.leaves.splice(i, 1);
    }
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

  /* 纸屑落定后扬起的细尘：按出生时间直接算位置，不需要逐帧累积 */
  drawDust(now, ctx) {
    if (!this.dust.length) return;
    let left = 0;
    for (const d of this.dust) {
      const age = (now - d.t0) / 1000;
      if (age < 0) { left++; continue; }
      if (age > 1.3) continue;
      left++;
      const k = age / 1.3;
      ctx.globalAlpha = (1 - k) * .55;
      ctx.fillStyle = d.c;
      ctx.fillRect(
        Math.round(d.x + d.vx * age + Math.sin(age * 2.2 + d.x) * 4),
        Math.round(d.y + d.vy * age + 16 * age * age),
        d.s, d.s
      );
    }
    ctx.globalAlpha = 1;
    if (!left) this.dust = [];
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
