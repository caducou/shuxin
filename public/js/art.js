/* 见信如树 — 像素图生成
   所有封面 / 信纸都在运行时用代码画出来，没有一张外部图片。 */

export const CARD = {
  w: 300, h: 400,
  padX: 26,
  headerY: 34,
  lineStart: 96,
  lineH: 20,
  lines: 11,
  signBottom: 66,
  artW: 120, artH: 160,
};

export const THEMES = [
  {
    id: 'leaves', name: '绿叶', kind: 'forest', motif: 'leaf',
    palette: ['#eef8cf', '#cfe6a0', '#a8cf74', '#7cae52', '#548a3e', '#35622f', '#1e3f22'],
    accents: ['#eef7cc', '#a8cf7c', '#4f7d3d'],
    paper: {
      bg: '#f7f4dc', ink: '#2f4a2c', mid: '#4d7a3c', lite: '#82ab5c', pale: '#c6dba3',
      bird: { body: '#2f5d57', wing: '#8a5a3b', belly: '#f2e6c2', beak: '#d99a3a' },
    },
    swatchBg: '#cfe0b0',
  },
  {
    id: 'petals', name: '粉樱', kind: 'forest', motif: 'petal',
    palette: ['#fdf3f6', '#f9d9e4', '#f3aec4', '#e87ea0', '#cf5079', '#a23359', '#6f1f3c'],
    accents: ['#fde7ee', '#f4b6ca', '#c2446c'],
    paper: {
      bg: '#fdf1f3', ink: '#7b2b3d', mid: '#c9587a', lite: '#eda4ba', pale: '#fbdee6',
      bird: { body: '#7b3f5a', wing: '#9b5b33', belly: '#f7e7d8', beak: '#d99a3a' },
    },
    swatchBg: '#f3c3d2',
  },
  {
    id: 'ginkgo', name: '银杏', kind: 'forest', motif: 'ginkgo',
    palette: ['#fffbe4', '#f8ecb4', '#eed676', '#e0b43a', '#bd8b1f', '#8d6214', '#5d3f10'],
    accents: ['#fff6cf', '#f0cf63', '#a8761a'],
    paper: {
      bg: '#fbf6df', ink: '#6b5120', mid: '#b8912a', lite: '#dfc163', pale: '#f2e7ba',
      bird: { body: '#5d5540', wing: '#8a5a2b', belly: '#f7ecc9', beak: '#c98a33' },
    },
    swatchBg: '#e8cd72',
  },
  {
    id: 'maple', name: '枫红', kind: 'forest', motif: 'maple',
    palette: ['#ffeadd', '#f9c6a2', '#f09568', '#e0603c', '#b83b26', '#8a2718', '#59160f'],
    accents: ['#ffe0c9', '#f09a6b', '#a83420'],
    paper: {
      bg: '#fdf1e9', ink: '#7a2b1f', mid: '#b4513a', lite: '#dd8f6c', pale: '#f6d5c4',
      bird: { body: '#5c3a33', wing: '#8d4a2a', belly: '#f7e5cf', beak: '#d99a3a' },
    },
    swatchBg: '#e88f6b',
  },
  {
    id: 'snow', name: '雪林', kind: 'snow', motif: 'snow',
    palette: ['#f6fafc', '#e2edf2', '#c8dae3', '#a3bdc9', '#7a97a6', '#54707f', '#33474f'],
    accents: ['#ffffff', '#dbe9ef', '#7d97a4'],
    paper: {
      bg: '#f4f7f9', ink: '#2b3c4a', mid: '#68889a', lite: '#a6c0cd', pale: '#dceaf0',
      bird: { body: '#3b5a6b', wing: '#7a5a44', belly: '#f2f6f8', beak: '#d99a3a' },
    },
    swatchBg: '#c3d6df',
  },
  {
    id: 'wave', name: '海浪', kind: 'wave', motif: 'wave',
    palette: ['#f2fafc', '#d6ecf3', '#aed8e6', '#7db9cf', '#4f93b4', '#326e8e', '#1f4a63'],
    accents: ['#f4fdff', '#9fd0e0', '#2f6d8c'],
    paper: {
      bg: '#eff6f8', ink: '#1f3a4a', mid: '#3f7c99', lite: '#7fb3c7', pale: '#cfe6ee',
      bird: { body: '#2f5f70', wing: '#7c5540', belly: '#f4fbfd', beak: '#d99a3a' },
    },
    swatchBg: '#9cc6d8',
  },
];

export const byId = id => THEMES.find(t => t.id === id) || THEMES[0];

/* ---------- 随机 & 噪声 ---------- */
export function rng(seed) {
  let a = (seed * 2654435761) >>> 0;
  return function () {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const clamp = (v, a = 0, b = 1) => v < a ? a : v > b ? b : v;
const smooth = t => t * t * (3 - 2 * t);
const lerp = (a, b, t) => a + (b - a) * t;
const BAYER = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5].map(v => (v + .5) / 16);

function lattice(rand, n) {
  const a = new Float32Array(n * n);
  for (let i = 0; i < a.length; i++) a[i] = rand();
  return { a, n };
}
function sample(L, x, y) {
  const { a, n } = L;
  const fx = x * n, fy = y * n;
  let x0 = Math.floor(fx), y0 = Math.floor(fy);
  const tx = smooth(fx - x0), ty = smooth(fy - y0);
  const i0 = ((y0 % n) + n) % n, i1 = ((y0 + 1) % n + n) % n;
  const j0 = ((x0 % n) + n) % n, j1 = ((x0 + 1) % n + n) % n;
  return lerp(lerp(a[i0 * n + j0], a[i0 * n + j1], tx), lerp(a[i1 * n + j0], a[i1 * n + j1], tx), ty);
}
function hex2rgb(h) { const n = parseInt(h.slice(1), 16); return [n >> 16 & 255, n >> 8 & 255, n & 255]; }
function mixHex(a, b, t) {
  const A = hex2rgb(a), B = hex2rgb(b);
  return '#' + A.map((v, i) => Math.round(lerp(v, B[i], t)).toString(16).padStart(2, '0')).join('');
}
function rgba(hex, al) { const [r, g, b] = hex2rgb(hex); return `rgba(${r},${g},${b},${al})`; }

/* 封面按主题缓存：六个缩略图 + 主卡 + 字体就绪后的重绘都复用同一张离屏画布，
   不再每次重跑几十万次逐像素 fillRect。 */
const coverCache = new Map();
function hexAbgr(h) {
  const n = parseInt(h.slice(1), 16);
  // Uint32Array 在小端设备上的像素布局是 ABGR
  return (0xff000000 | ((n & 0xff) << 16) | (n & 0xff00) | ((n >> 16) & 0xff)) >>> 0;
}

/* ---------- 封面 ---------- */
export function paintCover(canvas, theme) {
  const W = CARD.artW, H = CARD.artH;
  let cached = coverCache.get(theme.id);
  if (!cached) {
    cached = document.createElement('canvas');
    cached.width = W; cached.height = H;
    const cctx = cached.getContext('2d');
    cctx.imageSmoothingEnabled = false;
    paintCoverRaw(cached, cctx, theme);
    coverCache.set(theme.id, cached);
  }
  canvas.width = W; canvas.height = H;
  const ctx = canvas.getContext('2d');
  ctx.imageSmoothingEnabled = false;
  ctx.clearRect(0, 0, W, H);
  ctx.drawImage(cached, 0, 0);
  return canvas;
}

function paintCoverRaw(canvas, ctx, theme) {
  const W = CARD.artW, H = CARD.artH;
  const R = rng(theme.id.length * 977 + theme.id.charCodeAt(0) * 31 + 7);

  if (theme.kind === 'snow') return paintSnow(ctx, theme, R, W, H);
  if (theme.kind === 'wave') return paintWave(ctx, theme, R, W, H);

  const P = theme.palette;
  const pal32 = P.map(hexAbgr);
  const sky32 = [pal32[0], pal32[1]];
  const Ls = lattice(R, 6), Lg = lattice(R, 21);

  // 1. 天光 + 2. 叶子都直接写进同一块像素缓冲，最后只 putImageData 一次：
  //    比每个像素调用一次 ctx.fillRect 快一个数量级，冷启动绘制不再卡主线程。
  const img = ctx.createImageData(W, H);
  const buf = new Uint32Array(img.data.buffer);
  for (let y = 0; y < H; y++) {
    const t = y / H;
    for (let x = 0; x < W; x++) {
      const glow = clamp(.95 - t * .55 + (sample(Ls, x / W, y / H) - .5) * .3);
      buf[y * W + x] = sky32[glow > BAYER[(y & 3) * 4 + (x & 3)] ? 0 : 1];
    }
  }
  // 团中心：封面叶簇成团，团间留疏密空隙；强垂直渐变顶近白→底深色
  const clumps = [];
  for (let i = 0; i < 34; i++) clumps.push({ x: R() * W, y: R() * H, r: 13 + R() * 15 });
  const passes = [
    { n: 720, r: [6, 11], base: -.7, jit: .8, lift: 0, gap: .5 },
    { n: 720, r: [4, 8], base: -.35, jit: .9, lift: -2, gap: .38 },
    { n: 340, r: [3, 5.5], base: -.1, jit: .8, lift: -3, gap: .22 },
  ];
  for (const pass of passes) {
    for (let k = 0; k < pass.n; k++) {
      const v = Math.pow(R(), .84);
      let y = Math.round(v * (H + 18) - 10);
      let x = Math.round(R() * (W + 18) - 9);
      // 向最近团心吸附，成团而非均匀铺满
      let best = null, bd = 1e9;
      for (const c of clumps) {
        const d = (x - c.x) * (x - c.x) + (y - c.y) * (y - c.y);
        if (d < bd) { bd = d; best = c; }
      }
      if (best && bd < best.r * best.r * 2.8) {
        const pull = .42 * (1 - Math.sqrt(bd) / (best.r * 1.67));
        x = Math.round(x + (best.x - x) * pull);
        y = Math.round(y + (best.y - y) * pull);
      }
      const r = pass.r[0] + R() * (pass.r[1] - pass.r[0]) + (y / H) * 1.6;
      const openness = sample(Lg, (x / W) * .8, (y / H) * .8);
      if (y < H * .34) {
        const near = 1 - y / (H * .34);
        if (R() < pass.gap * Math.pow(near, 1.35)) continue;
      }
      if (openness > .6 && R() < .42) continue;   // 团间空隙更明显
      let shade = Math.round(pass.base + Math.pow(clamp(y / H), .88) * 6.1 + (openness - .5) * 1.1 + (R() - .5) * pass.jit);
      shade = clamp(shade, 0, P.length - 1);
      leafClusterPx(buf, W, H, x, y + pass.lift, r, pal32, shade, R);
    }
  }
  ctx.putImageData(img, 0, 0);

  // 4. 少量被光打亮的叶尖
  for (let k = 0; k < 90; k++) {
    const x = Math.floor(R() * W), y = Math.floor(Math.pow(R(), 1.5) * H * .8);
    ctx.fillStyle = R() < .6 ? P[0] : P[1];
    ctx.fillRect(x, y, 1, 1);
  }
  // 5. 顶部的天光
  const sun = ctx.createRadialGradient(W * .58, H * .02, 4, W * .58, H * .02, H * .72);
  sun.addColorStop(0, 'rgba(255,252,226,.5)');
  sun.addColorStop(.45, 'rgba(250,250,220,.16)');
  sun.addColorStop(1, 'rgba(250,250,220,0)');
  ctx.fillStyle = sun;
  ctx.fillRect(0, 0, W, H * .8);

  // 6. 底部的暗部
  const g = ctx.createLinearGradient(0, H * .62, 0, H);
  g.addColorStop(0, 'rgba(20,34,22,0)');
  g.addColorStop(1, 'rgba(14,26,17,.42)');
  ctx.fillStyle = g;
  ctx.fillRect(0, H * .62, W, H * .38);

  decorateLeaves(ctx, theme, R, W, H);
  return canvas;
}

function leafClusterPx(buf, W, H, cx, cy, r, pal32, shade, R) {
  const n = pal32.length;
  const rx = r * (.85 + R() * .3), ry = r * (.7 + R() * .3);
  const x0 = -Math.ceil(rx), y0 = -Math.ceil(ry);
  // 叶团不再是正椭圆：上半收成叶尖（水滴形）、光从左上打进来，
  // 明暗交界用棋盘抖动过渡，边缘毛边只留尖角方向，少一点噪点感。
  for (let y = y0; y <= ry; y++) {
    const py = cy + y;
    const inRow = py >= 0 && py < H;
    const row = py * W;
    const taper = y < 0 ? 1 + (y / ry) * .38 : 1 - (y / ry) * .12;
    for (let x = x0; x <= rx; x++) {
      const d = (x * x) / (rx * rx * taper * taper) + (y * y) / (ry * ry);
      if (d > 1) continue;
      if (d > .62 && R() < .26) continue;       // 毛边（比旧版收敛）
      if (R() < .05) continue;
      let s = shade;
      const lit = (-y / ry) * .65 + (-x / rx) * .35;   // 左上受光
      if (lit > .34 && d > .14 && R() < .85) s -= 1;
      else if (lit > .1 && ((x + y) & 1) === 0) s -= 1; // 抖动过渡带
      if (y > ry * .34) s += 1;                   // 下沿背光
      if (d > .86 && lit < -.2) s += 1;           // 右下轮廓压暗，团块更立体
      s = Math.max(0, Math.min(n - 1, s));
      const px = cx + x;
      if (inRow && px >= 0 && px < W) buf[row + px] = pal32[s];
    }
  }
}

/* 花瓣 / 银杏 / 枫叶的小图章，让封面有可辨认的叶子形状 */
function decorateLeaves(ctx, theme, R, W, H) {
  const motif = theme.motif;
  const shapes = {
    // a=受光面 b=主体 c=叶柄 d=叶脉（暗一档）；轮廓带尖/缺口，不再是圆团
    petal: { rows: ['.a.a.', 'ababa', 'abbba', '.bdb.', '..c..'], n: 70, size: 1 },
    ginkgo: { rows: ['.aa..aa.', 'abba.bba', 'abbbdbba', '.abbbba.', '..bbbb..', '...cc...'], n: 54, size: 1 },
    maple: { rows: ['...a...', 'a..b..a', '.abbba.', 'aabdbba', '.abbba.', '..bdb..', '...c...'], n: 46, size: 1 },
    leaf: { rows: ['......aa', '....abba', '...abbdb', '..abbdb.', '.abbdba.', 'abbdba..', 'cb......'], n: 22, size: 1 },
  };
  const sh = shapes[motif] || shapes.leaf;
  const cols = { a: theme.accents[0], b: theme.accents[1], c: theme.accents[2], d: theme.paper.ink };
  for (let k = 0; k < sh.n; k++) {
    const cx = Math.floor(R() * W), cy = Math.floor(R() * H);
    const sc = R() < .5 ? 1 : 2;
    const flip = R() < .5;
    const alpha = .35 + R() * .55;
    ctx.globalAlpha = alpha;
    for (let r = 0; r < sh.rows.length; r++) {
      const row = sh.rows[r];
      for (let c = 0; c < row.length; c++) {
        const ch = row[flip ? row.length - 1 - c : c];
        if (ch === '.') continue;
        ctx.globalAlpha = ch === 'd' ? alpha * .5 : alpha;   // 叶脉淡一档，不抢主体
        ctx.fillStyle = cols[ch] || cols.b;
        ctx.fillRect(cx + c * sc, cy + r * sc, sc, sc);
      }
    }
  }
  ctx.globalAlpha = 1;
  // 一些细碎的高光点
  ctx.fillStyle = rgba(theme.accents[0], .5);
  for (let k = 0; k < 40; k++) {
    const x = Math.floor(R() * W), y = Math.floor(R() * H * .7);
    ctx.fillRect(x, y, 1, 1);
  }
}

function paintSnow(ctx, theme, R, W, H) {
  const P = theme.palette;
  const img = ctx.createImageData(W, H);
  const nz = lattice(R, 8);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const v = y / H, u = x / W;
      let val = .995 - v * .3 + (sample(nz, u * .6, v * .6) - .5) * .06;
      const glow = Math.max(0, 1 - Math.hypot((u - .3) * 1.4, (v - .22) * 1.3) / .5);
      val += glow * .03;
      let f = clamp(1 - val) * (P.length - 1);
      let i = Math.floor(f + (BAYER[(y & 3) * 4 + (x & 3)] - .5) * .3);
      const c = P[clamp(i, 0, P.length - 1)];
      const o = (y * W + x) * 4;
      img.data[o] = parseInt(c.slice(1, 3), 16);
      img.data[o + 1] = parseInt(c.slice(3, 5), 16);
      img.data[o + 2] = parseInt(c.slice(5, 7), 16);
      img.data[o + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);

  const pine = (cx, baseY, h, halfW, color, snow) => {
    for (let yy = 0; yy < h; yy++) {
      const t = yy / h;                       // 0 底部 1 顶
      const tier = .55 + .45 * Math.abs(Math.sin(t * 22));
      const w = Math.max(.6, halfW * (1 - t) * tier);
      ctx.fillStyle = color;
      ctx.fillRect(Math.round(cx - w), Math.round(baseY - yy), Math.max(1, Math.round(w * 2)), 1);
      if (snow && yy > 3 && yy % 8 === 0) {
        ctx.fillStyle = 'rgba(250,253,255,.6)';
        ctx.fillRect(Math.round(cx - w), Math.round(baseY - yy), Math.max(1, Math.round(w * .55)), 1);
      }
    }
    ctx.fillStyle = 'rgba(46,66,78,.9)';
    ctx.fillRect(Math.round(cx - 1), Math.round(baseY), 2, 5);
  };

  const layers = [
    { n: 18, y: H * .6, h: [10, 18], w: [3, 5], c: P[3], snow: false },
    { n: 12, y: H * .7, h: [20, 32], w: [6, 9], c: P[4], snow: true },
    { n: 7, y: H * .84, h: [38, 58], w: [11, 17], c: P[5], snow: true },
  ];
  for (const L of layers) {
    for (let k = 0; k < L.n; k++) {
      const cx = -6 + (k + .5 + (R() - .5) * .7) * (W + 12) / L.n;
      const h = L.h[0] + R() * (L.h[1] - L.h[0]);
      const w = L.w[0] + R() * (L.w[1] - L.w[0]);
      pine(cx, L.y + R() * 5, h, w, L.c, L.snow);
    }
  }
  // 雪地
  for (let x = 0; x < W; x++) {
    const top = H * .9 + Math.sin(x * .07) * 3 + Math.sin(x * .021 + 2) * 4;
    ctx.fillStyle = 'rgba(252,254,255,.95)';
    ctx.fillRect(x, top, 1, H - top);
  }
  // 雪
  for (let k = 0; k < 120; k++) {
    ctx.fillStyle = `rgba(255,255,255,${.35 + R() * .55})`;
    const s = R() < .22 ? 2 : 1;
    ctx.fillRect(Math.floor(R() * W), Math.floor(R() * H * .95), s, s);
  }
}

function paintWave(ctx, theme, R, W, H) {
  const P = theme.palette;
  const img = ctx.createImageData(W, H);
  const horizon = Math.floor(H * .45);
  const nz = lattice(R, 7);

  const setPx = (x, y, hex) => {
    const o = (y * W + x) * 4;
    img.data[o] = parseInt(hex.slice(1, 3), 16);
    img.data[o + 1] = parseInt(hex.slice(3, 5), 16);
    img.data[o + 2] = parseInt(hex.slice(5, 7), 16);
    img.data[o + 3] = 255;
  };

  // 天：顶上是浅色，靠近海面变灰蓝，带几缕云
  for (let y = 0; y < horizon; y++) {
    const v = y / horizon;
    for (let x = 0; x < W; x++) {
      const n = sample(nz, x / W * .55, v * .5);
      const cloud = Math.max(0, sample(nz, x / W * .34 + 3.7, y / H * 1.5) - .5) * 2.4;
      let band = v * 1.5 + (n - .5) * .5 - cloud;
      const i = clamp(Math.floor(band + (BAYER[(y & 3) * 4 + (x & 3)] - .5) * .5), 0, 2);
      setPx(x, y, P[i]);
    }
  }

  // 远处海面（浪没遮住的地方）
  for (let y = horizon; y < H; y++) {
    const d = (y - horizon) / (H - horizon);
    const idx = clamp(Math.floor(2 + d * 4.6 + (BAYER[(y & 3) * 4] - .5) * .4), 2, 6);
    for (let x = 0; x < W; x++) setPx(x, y, P[idx]);
  }
  // 海平线的一点亮
  for (let x = 0; x < W; x += 2) setPx(x, horizon + 1, P[1]);

  // 一道斜着涌起的大浪
  const crest = x => {
    const u = x / (W - 1);
    return Math.round(horizon + 34 - 44 * Math.pow(u, .72) + Math.sin(u * 7.2) * 3.2 * u);
  };
  for (let x = 0; x < W; x++) {
    const cy = Math.max(0, crest(x));
    for (let y = cy; y < H; y++) {
      const d = (y - cy) / Math.max(1, H - cy);
      let i = d < .1 ? 4 : d < .42 ? 5 : 6;
      if (BAYER[(y & 3) * 4 + (x & 3)] > .78) i = clamp(i + 1, 3, 6);
      setPx(x, y, P[i]);
    }
    // 浪脊的白边
    const thick = sample(nz, x / W * 3.1, .7) > .56 ? 2 : 1;
    for (let t = 0; t < thick; t++) {
      const yy = cy + t;
      if (yy >= 0 && yy < H) setPx(x, yy, t ? P[1] : P[0]);
    }
  }
  // 浪面上的水流纹
  for (let k = 0; k < 150; k++) {
    const x0 = Math.floor(R() * W);
    const cy = crest(x0);
    const y = Math.round(cy + 2 + Math.pow(R(), 1.6) * 26);
    if (y >= H) continue;
    const len = 2 + Math.floor(R() * 7);
    const c = R() < .3 ? P[3] : P[4];
    for (let t = 0; t < len; t++) if (x0 + t < W) setPx(x0 + t, y, c);
  }
  // 浪花碎沫：只在大浪这一段
  for (let k = 0; k < 130; k++) {
    const x = Math.round((.28 + R() * .72) * W);
    const cy = crest(x);
    const yy = Math.round(cy - 1 - Math.pow(R(), 1.8) * 18);
    if (yy >= 0 && yy < H) setPx(x + (R() < .3 ? 1 : 0), yy, R() < .4 ? P[0] : P[1]);
  }
  // 底部的泡沫横纹
  for (let k = 0; k < 40; k++) {
    const y = Math.round(H * .84 + R() * H * .15);
    const x0 = Math.floor(R() * W);
    const len = 2 + Math.floor(R() * 8);
    for (let t = 0; t < len; t++) if (x0 + t < W) setPx(x0 + t, y, P[2]);
  }
  ctx.putImageData(img, 0, 0);
}

export function paintSwatch(canvas, theme) {
  const tmp = document.createElement('canvas');
  paintCover(tmp, theme);
  canvas.width = CARD.artW;
  canvas.height = CARD.artH;
  const ctx = canvas.getContext('2d');
  ctx.imageSmoothingEnabled = true;
  // 取中间偏下的一块，缩略图更有辨识度
  const zoom = theme.kind === 'forest' ? .72 : .82;
  const sw = CARD.artW * zoom, sh = CARD.artH * zoom;
  const sx = (CARD.artW - sw) / 2;
  const sy = (CARD.artH - sh) * (theme.kind === 'forest' ? .5 : .62);
  ctx.drawImage(tmp, sx, sy, sw, sh, 0, 0, CARD.artW, CARD.artH);
}

/* ---------- 用户照片 ---------- */
export function pixelatePhoto(source, focus = .5, focusX = .5, zoom = 1) {
  const W = CARD.artW, H = CARD.artH;
  const c = document.createElement('canvas');
  c.width = W; c.height = H;
  const ctx = c.getContext('2d');
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  const iw = source.width || source.naturalWidth, ih = source.height || source.naturalHeight;
  const zoomSafe = Math.min(2, Math.max(1, Number(zoom) || 1));
  const scale = Math.max(W / iw, H / ih) * zoomSafe;
  const sw = Math.min(iw, W / scale), sh = Math.min(ih, H / scale);
  const fx = Number.isFinite(Number(focusX)) ? Math.min(1, Math.max(0, Number(focusX))) : .5;
  const sx = clamp((iw - sw) * fx, 0, Math.max(0, iw - sw));
  const sy = clamp((ih - sh) * focus, 0, Math.max(0, ih - sh));
  ctx.drawImage(source, sx, sy, sw, sh, 0, 0, W, H);

  const img = ctx.getImageData(0, 0, W, H);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const o = (y * W + x) * 4;
      const v = .5 + (BAYER[(y & 3) * 4 + (x & 3)] - .5) * .16;
      const vig = 1 - Math.pow(Math.hypot((x / W - .5) * 1.1, (y / H - .5) * .95), 2) * .34;
      for (let k = 0; k < 3; k++) {
        img.data[o + k] = clamp((img.data[o + k] / 255 + (v - .5) * .35) * vig) * 255;
      }
    }
  }
  ctx.putImageData(img, 0, 0);
  return c;
}

/* ---------- 信纸 ---------- */
export function paintPaper(canvas, theme, opts = {}) {
  const { w, h } = CARD;
  canvas.width = w; canvas.height = h;
  const ctx = canvas.getContext('2d');
  ctx.clearRect(0, 0, w, h);
  const pp = theme.paper;
  const plain = !!opts.plain;
  // 自定义照片：边缘装饰用照片本身的像素颜色来拼，而不是固定的季节花纹
  const photo = opts.photo && opts.photo.width && opts.photo.height ? opts.photo : null;

  // 纸底
  ctx.fillStyle = pp.bg;
  ctx.fillRect(0, 0, w, h);
  // 极淡的纸纹
  const R = rng(theme.id.length * 131 + 17);
  ctx.fillStyle = rgba(pp.ink, .045);
  for (let i = 0; i < 900; i++) {
    ctx.fillRect(Math.floor(R() * w / 2) * 2, Math.floor(R() * h / 2) * 2, 2, 2);
  }
  // 内框的微光
  const g = ctx.createLinearGradient(0, 0, 0, h);
  g.addColorStop(0, 'rgba(255,255,255,.5)');
  g.addColorStop(.5, 'rgba(255,255,255,0)');
  g.addColorStop(1, 'rgba(120,110,80,.05)');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, w, h);

  if (!plain) {
    if (photo) drawPhotoBorder(ctx, theme, R, photo);
    else drawBorder(ctx, theme, R);
  }

  // 标题
  ctx.save();
  ctx.fillStyle = pp.ink;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.font = '12px "Fusion Pixel", serif';
  if ('letterSpacing' in ctx) ctx.letterSpacing = '4px';
  ctx.fillText('NOTE', w / 2 + 2, CARD.headerY + 8);
  ctx.restore();
  // 标题下的叶子装饰
  ctx.fillStyle = rgba(pp.mid, .75);
  const tw = 54;
  ctx.fillRect(w / 2 - tw / 2, CARD.headerY + 20, tw, 1);
  const orn = (x, y) => {
    if (theme.motif === 'petal') flower(ctx, x, y, pp.mid, pp.ink, R);
    else if (theme.motif === 'ginkgo') ginkgo(ctx, x, y, pp.mid, pp.ink, R);
    else if (theme.motif === 'maple') maple(ctx, x, y, pp.mid, pp.ink, R);
    else if (theme.motif === 'snow') snowflake(ctx, x, y, pp.mid, pp.ink, R, false);
    else if (theme.motif === 'wave') shell(ctx, x, y, pp.mid, pp.ink, R);
    else leaf(ctx, x, y, 2, pp.mid, pp.ink, R);
  };
  orn((w / 2 - tw / 2 - 30) / 2, (CARD.headerY + 2) / 2);
  orn((w / 2 + tw / 2 + 18) / 2, (CARD.headerY + 2) / 2);

  // 横线（与正文行距对齐）
  ctx.fillStyle = rgba(pp.ink, .24);
  for (let i = 0; i < CARD.lines; i++) {
    const y = CARD.lineStart + i * CARD.lineH + 16;
    for (let x = CARD.padX + 3; x < w - CARD.padX - 3; x += 8) {
      ctx.fillRect(x, y, 1, 1);
    }
  }

  if (!plain) bird(ctx, w - 58, h - 62, pp.bird, pp);
  else {
    // plain 纸只有四个角的细记号
    ctx.fillStyle = rgba(pp.ink, .3);
    const m = 16, l = 10;
    [[m, m, 1, 1], [w - m - l, m, 1, 1], [m, h - m - 2, 1, 1], [w - m - l, h - m - 2, 1, 1]].forEach(([x, y]) => {
      ctx.fillRect(x, y, l, 1); ctx.fillRect(x, y, 1, 8);
    });
  }
  return canvas;
}

/* 边框入口：四个季节主题沿用叶子/花瓣/银杏/枫叶边框；雪林与海浪使用专属装饰；
   用户上传照片时用照片像素颜色拼出边缘装饰。 */
function drawBorder(ctx, theme, R) {
  if (theme.motif === 'snow') return drawSnowBorder(ctx, theme, R);
  if (theme.motif === 'wave') return drawWaveBorder(ctx, theme, R);
  return drawStandardBorder(ctx, theme, R);
}

/* 边框：沿四边随机长叶子，角落更密 */
function drawStandardBorder(ctx, theme, R) {
  const pp = theme.paper;
  const { w, h } = CARD;
  const cell = 2, cols = w / cell, rows = h / cell;
  const band = 10;
  const shade = [pp.pale, pp.lite, pp.mid, pp.mid, pp.ink];
  const motif = theme.motif;

  // 边上的枝条
  ctx.fillStyle = rgba(pp.ink, .55);
  const vine = (x0, y0, x1, y1, amp) => {
    const n = 60;
    for (let i = 0; i <= n; i++) {
      const t = i / n;
      const x = lerp(x0, x1, t) + Math.sin(t * 9.1) * amp;
      const y = lerp(y0, y1, t) + Math.cos(t * 7.3) * amp;
      ctx.fillRect(Math.round(x / cell) * cell, Math.round(y / cell) * cell, cell, cell);
    }
  };
  vine(6, 7, w - 6, 5, 3);
  vine(5, 9, 7, h - 8, 3);
  vine(w - 7, 8, w - 5, h - 10, 3);
  vine(7, h - 7, w - 7, h - 5, 3);

  // 贴边的叶墙，让边框连成一片
  for (let y = 0; y < rows; y++) {
    for (let x = 0; x < cols; x++) {
      const d = Math.min(x, y, cols - 1 - x, rows - 1 - y);
      if (d > 5) continue;
      const p = d === 0 ? .9 : d === 1 ? .78 : d === 2 ? .6 : d === 3 ? .42 : d === 4 ? .24 : .1;
      if (R() > p) continue;
      const c = d < 2 ? shade[4] : d < 3 ? shade[3] : shade[2];
      ctx.fillStyle = c;
      ctx.fillRect(x * cell, y * cell, cell, cell);
    }
  }

  // 叶子
  const leafCount = 210;
  for (let k = 0; k < leafCount; k++) {
    const edge = Math.floor(R() * 4);
    const depth = Math.pow(R(), 1.7) * band;      // 越靠边越密
    let cx, cy;
    if (edge === 0) { cx = R() * cols; cy = depth; }
    else if (edge === 1) { cx = cols - depth; cy = R() * rows; }
    else if (edge === 2) { cx = R() * cols; cy = rows - depth; }
    else { cx = depth; cy = R() * rows; }
    const big = R() < .55;
    const c = shade[1 + Math.min(shade.length - 2, Math.floor(R() * (shade.length - 1)))];
    if (motif === 'petal' && R() < .45) flower(ctx, cx, cy, c, pp.ink, R);
    else if (motif === 'ginkgo' && R() < .5) ginkgo(ctx, cx, cy, c, pp.ink, R);
    else if (motif === 'maple' && R() < .5) maple(ctx, cx, cy, c, pp.ink, R);
    else leaf(ctx, cx, cy, big ? 2 : 1, c, pp.ink, R);
  }
  // 四角花簇
  [[2.5, 3], [cols - 7, 2.5], [2, rows - 8], [cols - 8, rows - 8]].forEach(([cx, cy]) => {
    for (let i = 0; i < 11; i++) {
      const x = cx + (R() - .5) * 12, y = cy + (R() - .5) * 12;
      if (motif === 'petal') flower(ctx, x, y, shade[1 + (i % 3)], pp.ink, R);
      else if (motif === 'ginkgo') ginkgo(ctx, x, y, shade[1 + (i % 3)], pp.ink, R);
      else if (motif === 'maple') maple(ctx, x, y, shade[1 + (i % 3)], pp.ink, R);
      else leaf(ctx, x, y, 1 + (i % 2), shade[1 + (i % 3)], pp.ink, R);
    }
  });
}

/* ---------- 雪林 / 海浪 / 自定义照片的信纸边框 ---------- */
const SNOWFLAKE = [
  '...b...',
  'a..b..a',
  '.a.b.a.',
  '..bbb..',
  '.a.b.a.',
  'a..b..a',
  '...b...',
];
const SNOWFLAKE_SMALL = [
  '..b..',
  'a.b.a',
  '.bbb.',
  'a.b.a',
  '..b..',
];
const SHELL = [
  '..b..',
  '.bab.',
  'baaab',
  'baaab',
  '.bbb.',
];
const FOAM = [
  '.aaa.',
  'a...a',
  'a...a',
  '.aaa.',
];
const DROP = [
  '.b.',
  'bab',
  '.b.',
];

function snowflake(ctx, x, y, c, ink, R, big) {
  stamp(ctx, big ? SNOWFLAKE : SNOWFLAKE_SMALL, x, y, c, ink, R, 1);
  if (big) pxCell(ctx, x + 3, y + 3, '#ffffff', 2);
}
function shell(ctx, x, y, c, ink, R) {
  stamp(ctx, SHELL, x, y, c, ink, R, 1);
  pxCell(ctx, x + 2, y + 1, rgba(ink, .35), 2);
}
function foamRing(ctx, x, y, c, ink, R) {
  stamp(ctx, FOAM, x, y, c, ink, R, 1);
}
function drop(ctx, x, y, c, ink, R) {
  stamp(ctx, DROP, x, y, c, ink, R, 1);
}

/* 雪林：冷色边缘、霜枝、雪花与雪屑，角落堆得更厚 */
function drawSnowBorder(ctx, theme, R) {
  const pp = theme.paper;
  const { w, h } = CARD;
  const cell = 2, cols = w / cell, rows = h / cell;
  const band = 10;
  const shade = [pp.pale, pp.lite, pp.mid, pp.mid, pp.ink];

  // 霜枝：比叶子边框的枝条更直、更淡
  ctx.fillStyle = rgba(pp.mid, .42);
  const twig = (x0, y0, x1, y1, amp) => {
    const n = 58;
    for (let i = 0; i <= n; i++) {
      const t = i / n;
      const x = lerp(x0, x1, t) + Math.sin(t * 7.1) * amp;
      const y = lerp(y0, y1, t) + Math.cos(t * 6.3) * amp;
      ctx.fillRect(Math.round(x / cell) * cell, Math.round(y / cell) * cell, cell, cell);
    }
  };
  twig(6, 6, w - 6, 6, 2);
  twig(6, 8, 6, h - 8, 2);
  twig(w - 6, 8, w - 6, h - 8, 2);
  twig(8, h - 6, w - 8, h - 6, 2);

  // 贴边的一圈薄雪与冰晶像素
  for (let y = 0; y < rows; y++) {
    for (let x = 0; x < cols; x++) {
      const d = Math.min(x, y, cols - 1 - x, rows - 1 - y);
      if (d > 5) continue;
      const p = d === 0 ? .88 : d === 1 ? .72 : d === 2 ? .55 : d === 3 ? .38 : d === 4 ? .2 : .09;
      if (R() > p) continue;
      ctx.fillStyle = d < 2 ? shade[3] : d < 3 ? shade[2] : d < 5 ? shade[1] : shade[0];
      ctx.fillRect(x * cell, y * cell, cell, cell);
    }
  }

  // 雪花、雪屑与小冰棱
  for (let k = 0; k < 185; k++) {
    const edge = Math.floor(R() * 4);
    const depth = Math.pow(R(), 1.7) * band;
    let cx, cy;
    if (edge === 0) { cx = R() * cols; cy = depth; }
    else if (edge === 1) { cx = cols - depth; cy = R() * rows; }
    else if (edge === 2) { cx = R() * cols; cy = rows - depth; }
    else { cx = depth; cy = R() * rows; }
    const pick = R();
    const c = shade[1 + Math.floor(R() * 3)];
    if (pick < .42) snowflake(ctx, cx, cy, c, pp.ink, R, R() < .38);
    else if (pick < .68) {
      // 两颗并在一起的雪粒
      ctx.fillStyle = R() < .5 ? '#ffffff' : shade[0];
      const n = 1 + Math.floor(R() * 3);
      for (let i = 0; i < n; i++) {
        ctx.fillRect(Math.round((cx + (R() - .5) * 3) * cell), Math.round((cy + (R() - .5) * 2) * cell), cell, cell);
      }
    } else if (pick < .86) {
      // 短冰棱
      ctx.fillStyle = R() < .5 ? '#ffffff' : shade[1];
      const len = 2 + Math.floor(R() * 2);
      for (let i = 0; i < len; i++) {
        ctx.fillRect(Math.round(cx * cell + i * cell), Math.round(cy * cell + (i % 2) * cell), cell, cell);
      }
    } else {
      drop(ctx, cx, cy, c, pp.ink, R);
    }
  }

  // 四角的雪簇：雪花更密一点，角落更饱满
  [[2, 2.5], [cols - 8, 2], [2, rows - 8], [cols - 8, rows - 8]].forEach(([cx, cy]) => {
    for (let i = 0; i < 9; i++) {
      const x = cx + 1 + (R() - .5) * 9, y = cy + 1 + (R() - .5) * 9;
      const c = shade[1 + (i % 3)];
      if (i % 3 === 0) snowflake(ctx, x, y, c, pp.ink, R, true);
      else if (i % 3 === 1) snowflake(ctx, x, y, c, pp.ink, R, false);
      else {
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(Math.round(x * cell), Math.round(y * cell), cell, cell);
        ctx.fillRect(Math.round(x * cell) + cell, Math.round(y * cell), cell, cell);
      }
    }
  });
}

/* 海浪：双层波纹边线、浪花泡沫、贝壳与水珠 */
function drawWaveBorder(ctx, theme, R) {
  const pp = theme.paper;
  const { w, h } = CARD;
  const cell = 2, cols = w / cell, rows = h / cell;
  const band = 10;
  const shade = [pp.pale, pp.lite, pp.mid, pp.mid, pp.ink];

  // 贴边的波纹线
  const waveLine = (x0, y0, x1, y1, phase, amp, color) => {
    ctx.fillStyle = color;
    const n = 120;
    for (let i = 0; i <= n; i++) {
      const t = i / n;
      let x = lerp(x0, x1, t), y = lerp(y0, y1, t);
      if (y0 === y1) y += Math.sin(t * 26 + phase) * amp;
      else x += Math.sin(t * 26 + phase) * amp;
      ctx.fillRect(Math.round(x / cell) * cell, Math.round(y / cell) * cell, cell, cell);
    }
  };
  waveLine(4, 6, w - 4, 6, 0, 2.2, rgba(pp.mid, .5));
  waveLine(4, 8, w - 4, 8, 1.7, 2.2, rgba(pp.lite, .55));
  waveLine(5, 10, 5, h - 10, .7, 2.2, rgba(pp.mid, .5));
  waveLine(7, 10, 7, h - 10, 2.2, 2.2, rgba(pp.lite, .55));
  waveLine(w - 5, 10, w - 5, h - 10, 2.4, 2.2, rgba(pp.mid, .5));
  waveLine(w - 7, 10, w - 7, h - 10, .9, 2.2, rgba(pp.lite, .55));
  waveLine(4, h - 6, w - 4, h - 6, 1.1, 2.2, rgba(pp.mid, .5));
  waveLine(4, h - 8, w - 4, h - 8, 2.8, 2.2, rgba(pp.lite, .55));

  // 边缘浪花带：外深内浅
  for (let y = 0; y < rows; y++) {
    for (let x = 0; x < cols; x++) {
      const d = Math.min(x, y, cols - 1 - x, rows - 1 - y);
      if (d > 5) continue;
      const p = d === 0 ? .86 : d === 1 ? .68 : d === 2 ? .5 : d === 3 ? .34 : d === 4 ? .18 : .08;
      if (R() > p) continue;
      ctx.fillStyle = R() < .1 ? '#ffffff' : (d < 2 ? shade[3] : d < 3 ? shade[2] : d < 5 ? shade[1] : shade[0]);
      ctx.fillRect(x * cell, y * cell, cell, cell);
    }
  }

  // 贝壳、泡沫环、水珠和小浪
  for (let k = 0; k < 175; k++) {
    const edge = Math.floor(R() * 4);
    const depth = Math.pow(R(), 1.7) * band;
    let cx, cy;
    if (edge === 0) { cx = R() * cols; cy = depth; }
    else if (edge === 1) { cx = cols - depth; cy = R() * rows; }
    else if (edge === 2) { cx = R() * cols; cy = rows - depth; }
    else { cx = depth; cy = R() * rows; }
    const pick = R();
    const c = shade[1 + Math.floor(R() * 3)];
    if (pick < .28) shell(ctx, cx, cy, c, pp.ink, R);
    else if (pick < .55) foamRing(ctx, cx, cy, R() < .5 ? '#ffffff' : shade[0], pp.ink, R);
    else if (pick < .78) drop(ctx, cx, cy, c, pp.ink, R);
    else {
      // 小浪：三四个浅色像素搭出弧线
      ctx.fillStyle = R() < .5 ? '#ffffff' : shade[2];
      const n = 3 + Math.floor(R() * 3);
      for (let i = 0; i < n; i++) {
        const dx = R() < .5 ? i : -i;
        ctx.fillRect(Math.round((cx + dx) * cell), Math.round((cy + Math.abs(i - 1) * .35) * cell), cell, cell);
      }
    }
  }

  // 四角贝壳与泡沫簇
  [[2, 2.5], [cols - 7, 2], [2, rows - 8], [cols - 7, rows - 7]].forEach(([cx, cy]) => {
    for (let i = 0; i < 9; i++) {
      const x = cx + 1 + (R() - .5) * 9, y = cy + 1 + (R() - .5) * 9;
      const c = shade[1 + (i % 3)];
      if (i % 3 === 0) shell(ctx, x, y, c, pp.ink, R);
      else if (i % 3 === 1) foamRing(ctx, x, y, R() < .5 ? '#ffffff' : shade[1], pp.ink, R);
      else drop(ctx, x, y, c, pp.ink, R);
    }
  });
}

function rgbToHex(r, g, b) {
  return '#' + [r, g, b].map(v => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0')).join('');
}

/* 自定义照片：沿四边把照片像素按位置铺成一小圈拼贴，再用同色像素叶片/小花做点缀，
   让内页边缘装饰和用户自己上传的照片是同一套颜色。 */
function drawPhotoBorder(ctx, theme, R, photo) {
  const pp = theme.paper;
  const { w, h } = CARD;
  const cell = 2, cols = w / cell, rows = h / cell;
  const band = 10;

  let data;
  try {
    const pw = photo.width, ph = photo.height;
    const pd = photo.getContext('2d').getImageData(0, 0, pw, ph).data;
    data = { w: pw, h: ph, d: pd };
  } catch {
    return drawStandardBorder(ctx, theme, R);
  }
  const sample = (u, v) => {
    const x = Math.max(0, Math.min(data.w - 1, Math.round(u * (data.w - 1))));
    const y = Math.max(0, Math.min(data.h - 1, Math.round(v * (data.h - 1))));
    const o = (y * data.w + x) * 4;
    return rgbToHex(data.d[o], data.d[o + 1], data.d[o + 2]);
  };

  // 枝条用纸的墨色轻轻勾一层，避免照片颜色太花时边缘散掉
  ctx.fillStyle = rgba(pp.ink, .28);
  const vine = (x0, y0, x1, y1, amp) => {
    const n = 60;
    for (let i = 0; i <= n; i++) {
      const t = i / n;
      const x = lerp(x0, x1, t) + Math.sin(t * 9.1) * amp;
      const y = lerp(y0, y1, t) + Math.cos(t * 7.3) * amp;
      ctx.fillRect(Math.round(x / cell) * cell, Math.round(y / cell) * cell, cell, cell);
    }
  };
  vine(6, 6, w - 6, 6, 2.5);
  vine(6, 8, 6, h - 8, 2.5);
  vine(w - 6, 8, w - 6, h - 8, 2.5);
  vine(8, h - 6, w - 8, h - 6, 2.5);

  // 贴边像素带：直接取照片对应位置的像素，铺成 2×2 的拼贴边
  for (let y = 0; y < rows; y++) {
    for (let x = 0; x < cols; x++) {
      const d = Math.min(x, y, cols - 1 - x, rows - 1 - y);
      if (d > 5) continue;
      const p = d === 0 ? .88 : d === 1 ? .68 : d === 2 ? .46 : d === 3 ? .3 : d === 4 ? .16 : .07;
      if (R() > p) continue;
      const c = sample(x / cols, y / rows);
      ctx.fillStyle = c;
      ctx.fillRect(x * cell, y * cell, cell, cell);
    }
  }

  // 用照片像素颜色做叶片、小花与小块拼贴
  for (let k = 0; k < 180; k++) {
    const edge = Math.floor(R() * 4);
    const depth = Math.pow(R(), 1.7) * band;
    let cx, cy;
    if (edge === 0) { cx = R() * cols; cy = depth; }
    else if (edge === 1) { cx = cols - depth; cy = R() * rows; }
    else if (edge === 2) { cx = R() * cols; cy = rows - depth; }
    else { cx = depth; cy = R() * rows; }
    const c = sample(cx / cols, cy / rows);
    const pick = R();
    if (pick < .18) {
      // 一小块照片像素拼贴（保留照片原本的相邻像素）
      const gx = Math.round(cx), gy = Math.round(cy);
      const rw = 2 + Math.floor(R() * 3), rh = 2 + Math.floor(R() * 2);
      for (let yy = 0; yy < rh; yy++) {
        for (let xx = 0; xx < rw; xx++) {
          if (R() < .2) continue;
          const x = gx + xx, y = gy + yy;
          if (x < 0 || y < 0 || x >= cols || y >= rows) continue;
          ctx.fillStyle = sample(x / cols, y / rows);
          ctx.fillRect(x * cell, y * cell, cell, cell);
        }
      }
    } else if (pick < .52) leaf(ctx, cx, cy, R() < .5 ? 2 : 1, c, pp.ink, R);
    else if (pick < .68) flower(ctx, cx, cy, c, pp.ink, R);
    else {
      // 单颗或两颗照片像素
      ctx.fillStyle = c;
      ctx.fillRect(Math.round(cx * cell), Math.round(cy * cell), cell, cell);
      if (R() < .55) ctx.fillRect(Math.round(cx * cell) + cell, Math.round(cy * cell), cell, cell);
    }
  }

  // 四角照片色花簇
  [[2, 2.5], [cols - 7, 2], [2, rows - 8], [cols - 7, rows - 7]].forEach(([cx, cy]) => {
    for (let i = 0; i < 9; i++) {
      const x = cx + 1 + (R() - .5) * 9, y = cy + 1 + (R() - .5) * 9;
      const c = sample(clamp(x / cols), clamp(y / rows));
      if (i % 3 === 0) leaf(ctx, x, y, 2, c, pp.ink, R);
      else if (i % 3 === 1) flower(ctx, x, y, c, pp.ink, R);
      else {
        ctx.fillStyle = c;
        ctx.fillRect(Math.round(x * cell), Math.round(y * cell), cell, cell);
      }
    }
  });
}

function pxCell(ctx, x, y, c, s = 2) {
  ctx.fillStyle = c;
  ctx.fillRect(Math.round(x) * s, Math.round(y) * s, s, s);
}

/* d=叶脉：沿主脉暗一档，叶子从色块变成有方向的叶形 */
const LEAF_SMALL = ['....aa', '..abba', '.abbdb', 'abbdb.', 'bdba..', 'cb....'];
const LEAF_BIG = ['.....aa.', '...aabba', '..abbdbb', '.abbdba.', 'abbdba..', 'bdba....', 'cb......'];
const GINKGO = ['.aa..aa.', 'abba.bba', 'abbbdbba', '.abbbba.', '..bbbb..', '...cc...'];
const MAPLE = ['...a...', 'a..b..a', '.abbba.', 'aabdbba', '.abbba.', '..bdb..', '...c...'];
const FLOWER = ['.a.a.', 'ababa', 'abbba', '.bdb.', '..c..'];

function stamp(ctx, rows, x, y, c, ink, R, scale) {
  const flip = R && R() < .5;
  for (let r = 0; r < rows.length; r++) {
    for (let q = 0; q < rows[r].length; q++) {
      const ch = rows[r][flip ? rows[r].length - 1 - q : q];
      if (ch === '.') continue;
      const col = ch === 'c' ? (ink ? rgba(ink, .8) : c)
        : ch === 'd' ? (ink ? rgba(ink, .45) : shadeOf(c, -.1))
        : ch === 'b' ? c : shadeOf(c, .25);
      pxCell(ctx, x + q * scale, y + r * scale, col, 2);
    }
  }
}
function shadeOf(hex, t) {
  return mixHex(hex, '#ffffff', t);
}
function leaf(ctx, x, y, size, c, ink, R) {
  stamp(ctx, size > 1 ? LEAF_BIG : LEAF_SMALL, x, y, c, ink, R, size > 1 ? 1 : 1);
}
function flower(ctx, x, y, c, ink, R) {
  stamp(ctx, FLOWER, x, y, c, ink, R, 1);
  pxCell(ctx, x + 2, y + 2, shadeOf(c, .6), 2);
}
function ginkgo(ctx, x, y, c, ink, R) { stamp(ctx, GINKGO, x, y, c, ink, R, 1); }
function maple(ctx, x, y, c, ink, R) { stamp(ctx, MAPLE, x, y, c, ink, R, 1); }
function bird(ctx, x, y, pal, pp) {
  const C = 2; // 每格 2px
  // 脚下的横枝
  if (pp) {
    const ty = y + 16 * C;
    ctx.fillStyle = rgba(pp.ink, .7);
    // 横枝左侧只伸到 x-8 格，给左下角的字数统计行留出空隙，避免插画压住数字
    for (let i = -8; i <= 22; i++) {
      const yy = ty + (i < -6 ? 1 : 0);
      ctx.fillRect(x + i * C, yy, C, C);
    }
    ctx.fillStyle = pp.mid;
    [[-7, -2], [-5, -4], [18, -4], [21, -2]].forEach(([i, dy]) => {
      ctx.fillRect(x + i * C, ty + dy * C, 3, 3);
    });
  }
  const cell = (cx, cy, c) => { ctx.fillStyle = c; ctx.fillRect(x + cx * C, y + cy * C, C, C); };
  const blob = (cx, cy, rx, ry, c) => {
    ctx.fillStyle = c;
    for (let j = -Math.ceil(ry); j <= ry; j++) {
      for (let i = -Math.ceil(rx); i <= rx; i++) {
        if ((i * i) / (rx * rx) + (j * j) / (ry * ry) <= 1.02) {
          ctx.fillRect(x + (cx + i) * C, y + (cy + j) * C, C, C);
        }
      }
    }
  };
  const outline = 'rgba(40,36,30,.82)';
  // 尾
  ctx.fillStyle = outline;
  ctx.fillRect(x + 0 * C, y + 6 * C, 3 * C, 3 * C);
  // 身体描边
  blob(9, 7.5, 7.2, 5.2, outline);
  blob(9, 7.5, 6.4, 4.6, pal.body);
  // 头
  blob(13.2, 4.6, 4, 3.6, outline);
  blob(13.2, 4.6, 3.3, 3.0, pal.body);
  // 肚子
  blob(9.4, 9.2, 4.4, 2.6, pal.belly);
  // 翅膀
  blob(7.6, 7.4, 3.6, 2.3, pal.wing);
  cell(7, 8, 'rgba(40,36,30,.35)');
  // 喙
  ctx.fillStyle = pal.beak;
  ctx.fillRect(x + 16 * C, y + 4 * C, 2 * C, 2 * C);
  ctx.fillRect(x + 17 * C, y + 5 * C, C, C);
  // 眼
  cell(14, 3, '#f7f3e6');
  cell(14, 4, '#241f1a');
  cell(13, 4, '#241f1a');
  // 腿
  ctx.fillStyle = pal.beak;
  ctx.fillRect(x + 8 * C, y + 12 * C, C, 3 * C);
  ctx.fillRect(x + 11 * C, y + 12 * C, C, 3 * C);
  ctx.fillRect(x + 8 * C, y + 15 * C, 4 * C, C);
  ctx.fillRect(x + 11 * C, y + 15 * C, 3 * C, C);
}

