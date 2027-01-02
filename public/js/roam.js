/* 见信如树 — 信的漫游空间
   Canvas 伪 3D：一条大路、路边挂信的树。叶片/树冠直接复用 tree.js
   的同一套绘制（TREE_PALETTES 五档渐变 + drawLeaf 叶形 + 高光帽），
   预渲染成精灵图，逐帧只做透视投影与缩放，不引第三方 3D 库
   （CSP 只允许同源脚本，且伪 3D 足够闭环、体积小）。

   信件数据：站长寄语常驻，用户公开信走 GET /api/roam/letters
   { letters: [{ id, to, from, body, theme, createdAt }] }，与寄语交错合并；
   接口失败时只显示站长寄语。「种下自己的树」跳独立写信页 /roam/write，
   那里明确告知提交即公开，与首页私密写信分开。 */

import {
  clamp, rng, TREE_PALETTES,
  leafShade, leafDir, leafSize, leafCap, drawLeaf, drawLeafCap,
} from './tree.js?v=89';
import { t } from './i18n.js?v=89';
import { createTelemetry } from './telemetry.js?v=89';
const { reportClientError } = createTelemetry({ toast: () => {} });

const OWN_KEY = 'shuxin-roam-own';
const REPORTED_KEY = 'shuxin-roam-reported';
const OWN_LIMIT = 50;

const THEME_NAMES = {
  leaves: '绿叶', petals: '粉樱', ginkgo: '银杏',
  maple: '枫红', snow: '雪林', wave: '海浪',
};
const THEME_IDS = Object.keys(THEME_NAMES);

const SAMPLE_LETTERS = [
  { theme: 'leaves', to: '路过的你', from: '站长', body: '欢迎来到见信如树。\n这里的每一棵树，都曾经是一封没说出口的话。' },
  { theme: 'petals', to: '路过的你', from: '站长', body: '有些话当面说不出口，写下来就轻了。\n你只管写，剩下的交给树。' },
  { theme: 'ginkgo', to: '路过的你', from: '站长', body: '这条路上的树会越长越多。\n也许下一棵，就是你种下的。' },
  { theme: 'maple', to: '路过的你', from: '站长', body: '写给明年的自己也好，写给很久没联系的人也好。\n信寄出去，树就替你记着。' },
  { theme: 'snow', to: '路过的你', from: '站长', body: '如果你打开了别人寄给你的树，\n说明有人把想说的话，认真种给了你。' },
  { theme: 'wave', to: '路过的你', from: '站长', body: '谢谢你走进这片林子。\n愿你想说的话，都有人听见。' },
  { theme: 'leaves', to: '路过的你', from: '站长', body: '不用写得很长，三两句就够了。\n真心话从来不靠字数。' },
  { theme: 'petals', to: '路过的你', from: '站长', body: '如果你正犹豫要不要发出去，\n先写下来，树会替你保管这份犹豫。' },
  { theme: 'ginkgo', to: '路过的你', from: '站长', body: '时间会带走很多东西，\n但种下的信，会一直站在路边等。' },
  { theme: 'maple', to: '路过的你', from: '站长', body: '道歉的话、感谢的话、想念的话，\n都可以先种在这里，再慢慢送到。' },
  { theme: 'snow', to: '路过的你', from: '站长', body: '冬天再冷，枝头也挂着信。\n愿你走的每条路，都有人惦记。' },
  { theme: 'wave', to: '路过的你', from: '站长', body: '海浪会把话带远，树会把话留住。\n你留下的这一句，值得被留住。' },
];

/* ---------- 数据 ----------
   站长寄语常驻；用户公开信从 GET /api/roam/letters 拉取后与寄语交错合并，
   接口失败/为空时只显示站长寄语。公开信是所有人都能读的，页面左下角注明来源。 */
function mapLetter(l) {
  return {
    id: typeof l.id === 'string' ? l.id : '',
    to: String(l.to || '路过的人').slice(0, 14),
    from: String(l.from || '种树的人').slice(0, 14),
    body: String(l.body).slice(0, 300),
    theme: THEME_IDS.includes(l.theme) ? l.theme : 'leaves',
    createdAt: Number(l.createdAt) || 0,
    views: Math.max(0, Math.floor(Number(l.views) || 0)),
    public: true,
  };
}

/* 按 id 单独取一棵树：/roam?planted=<id> 打开的是分享链接或刚种下的树，
   它可能不在最新 60 封里（或列表缓存还没刷新），用 ?ids= 精确回查兜底。
   返回 { letter, settled }：settled=true 表示服务端明确答复过（找到/确认不存在），
   网络失败时不误报「这棵树已经不在了」。 */
async function fetchLetterById(id) {
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 3500);
    const res = await fetch('/api/roam/letters?ids=' + encodeURIComponent(id), { signal: ctrl.signal });
    clearTimeout(timer);
    if (!res.ok) return { letter: null, settled: false };
    const data = await res.json().catch(() => null);
    if (!data || !Array.isArray(data.letters)) return { letter: null, settled: false };
    const hit = data.letters.find(l => l && l.id === id && typeof l.body === 'string' && l.body.trim());
    return { letter: hit ? mapLetter(hit) : null, settled: true };
  } catch {
    return { letter: null, settled: false };
  }
}

async function loadLetters() {
  let userLetters = [];
  let failed = false;
  let nextCursor = null;
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 3500);
    const res = await fetch('/api/roam/letters', { signal: ctrl.signal });
    clearTimeout(timer);
    if (!res.ok) failed = true;
    if (res.ok) {
      const data = await res.json().catch(() => null);
      const list = data && Array.isArray(data.letters) ? data.letters : [];
      if (data && typeof data.nextCursor === 'string' && data.nextCursor) nextCursor = data.nextCursor;
      userLetters = list.filter(l => l && typeof l.body === 'string' && l.body.trim())
        .map(mapLetter);
    }
  } catch { failed = true; /* 接口不通：只显示站长寄语，并给重试入口 */ }
  const params = new URLSearchParams(location.search);
  const plantedId = params.get('planted') || '';
  const fromShare = params.get('from') === 'share';
  // 分享出去的树可能超出最新 60 封（或刚种下时列表缓存尚未刷新），单独按 id 回查
  let plantedFound = !!plantedId && userLetters.some(l => l.id === plantedId);
  let plantedSettled = false;
  if (plantedId && !plantedFound) {
    const extra = await fetchLetterById(plantedId);
    plantedSettled = extra.settled;
    if (extra.letter) {
      userLetters.unshift(extra.letter);
      plantedFound = true;
    }
  }
  // 刚种下的树排最前面，回来就能找到；站长寄语固定占位（每隔一棵必有一封寄语，
  // 12 封全在前 24 个位置），公开信再多也挤不掉；展示的公开信封顶 36 封
  if (!userLetters.length) {
    return {
      letters: SAMPLE_LETTERS, sample: true, failed,
      plantedId, plantedFound: false, plantedSettled, fromShare,
      browseLetters: [], nextCursor: null,
    };
  }
  // 浏览弹窗用完整的最新 60 封（场景里只摆前 36 棵，但更早的仍可翻看/搜索/读整封）
  const allUserLetters = userLetters.slice();
  userLetters.sort((a, b) => (b.id === plantedId) - (a.id === plantedId));
  userLetters = userLetters.slice(0, 36);
  const merged = [];
  const max = Math.max(userLetters.length, SAMPLE_LETTERS.length);
  for (let i = 0; i < max; i++) {
    if (SAMPLE_LETTERS[i]) merged.push(SAMPLE_LETTERS[i]);
    if (userLetters[i]) merged.push(userLetters[i]);
  }
  if (plantedId) {
    const idx = merged.findIndex(l => l.id === plantedId);
    if (idx > 0) merged.unshift(merged.splice(idx, 1)[0]);
  }
  return {
    letters: merged, sample: false, plantedId, plantedFound, plantedSettled, fromShare, failed,
    browseLetters: allUserLetters, nextCursor,
  };
}

/* ---------- 树精灵：与首页树冠同一套叶片绘制 ---------- */
const SPRITE_W = 260, SPRITE_H = 340;
function makeTreeSprite(themeId, seed) {
  const cv = document.createElement('canvas');
  cv.width = SPRITE_W; cv.height = SPRITE_H;
  const ctx = cv.getContext('2d');
  const R = rng(seed * 7919 + themeId.length * 131);
  const palette = TREE_PALETTES[themeId] || TREE_PALETTES.leaves;
  const cx = SPRITE_W / 2, groundY = SPRITE_H - 8;

  // 树干与枝：像素块拼接，和首页的树同一气质
  ctx.fillStyle = '#5a4230';
  const trunkW = 13;
  for (let y = groundY; y > groundY - 128; y -= 6) {
    const w = Math.max(5, trunkW - (groundY - y) / 16);
    ctx.fillRect(Math.round(cx - w / 2 + Math.sin(y / 26) * 2), y - 6, Math.round(w), 6);
  }
  ctx.fillStyle = '#4a3527';
  const branch = (x0, y0, x1, y1) => {
    const steps = 14;
    for (let i = 0; i <= steps; i++) {
      const t = i / steps;
      const x = x0 + (x1 - x0) * t, y = y0 + (y1 - y0) * t - Math.sin(t * Math.PI) * 8;
      const w = Math.max(2, 6 * (1 - t));
      ctx.fillRect(Math.round(x - w / 2), Math.round(y - w / 2), Math.round(w), Math.round(w));
    }
  };
  branch(cx, groundY - 96, cx - 62, groundY - 168);
  branch(cx, groundY - 108, cx + 66, groundY - 182);
  branch(cx, groundY - 122, cx + 8, groundY - 205);

  // 树冠：团块叶簇中心 + 五档垂直渐变（顶近白高光 → 底压深）
  const crownCx = cx, crownCy = groundY - 218, crownRx = 104, crownRy = 98;
  const clusters = [];
  for (let i = 0; i < 38; i++) {
    const a = R() * Math.PI * 2, rr = Math.sqrt(R());
    clusters.push({
      x: crownCx + Math.cos(a) * rr * crownRx * .82,
      y: crownCy + Math.sin(a) * rr * crownRy * .82,
      r: 22 + R() * 30,
    });
  }
  const leaves = [];
  for (const c of clusters) {
    const n = 130;
    for (let i = 0; i < n; i++) {
      const a = R() * Math.PI * 2, rr = Math.sqrt(R());
      const x = c.x + Math.cos(a) * rr * c.r;
      const y = c.y + Math.sin(a) * rr * c.r * .92;
      const dx = (x - crownCx) / crownRx, dy = (y - crownCy) / crownRy;
      const dist = Math.hypot(dx, dy);
      if (dist > 1.04) continue;
      const hgt = clamp((y - (crownCy - crownRy)) / (crownRy * 2));
      const shade = leafShade(hgt, dx, (R() - .5) * .9);
      leaves.push({
        x: Math.round(x), y: Math.round(y), shade, hgt,
        s: leafSize(dist, R(), 2),
        dir: leafDir(dx, dy, (R() - .5) * 1.2),
        cap: leafCap(themeId, shade, hgt, R()),
        depth: y + dist * 30,
      });
    }
  }
  leaves.sort((a, b) => a.depth - b.depth);
  for (const l of leaves) {
    ctx.fillStyle = palette[l.shade];
    drawLeaf(ctx, l.x, l.y, l.s, l.dir, 1.7);
    if (l.cap) {
      ctx.fillStyle = palette[0];
      drawLeafCap(ctx, l.x, l.y, l.s, 1.7);
    }
  }
  return cv;
}

/* ---------- 世界 ---------- */
const ROAD_HALF = 4.6;          // 路面半宽（世界单位）
const TREE_X = 7.4;             // 树离路中心的横向距离
const TREE_GAP = 9;             // 沿路间距
const WORLD_LEN = 260;          // 路的总长
const CAM_H = 2.1;

const canvas = document.getElementById('scene');
const ctx = canvas.getContext('2d');
const dialog = document.getElementById('letterDialog');
const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
const darkMq = window.matchMedia('(prefers-color-scheme: dark)');

let W = 0, H = 0, DPR = 1;
function resize() {
  DPR = Math.min(2, window.devicePixelRatio || 1);
  W = window.innerWidth; H = window.innerHeight;
  canvas.width = Math.round(W * DPR);
  canvas.height = Math.round(H * DPR);
}
window.addEventListener('resize', resize);
resize();

const sprites = new Map();
const spriteQueue = [];
function spriteFor(themeId, variant) {
  const key = themeId + ':' + variant;
  if (!sprites.has(key) && !spriteQueue.some(q => q.key === key)) {
    spriteQueue.push({ key, themeId, variant });
  }
  return sprites.get(key) || null;
}
const spriteSeedBase = Math.floor(Math.random() * 1e9); // 每次打开树形都不同
function buildOneSprite() {
  const q = spriteQueue.shift();
  if (q) sprites.set(q.key, makeTreeSprite(q.themeId, spriteSeedBase + q.variant));
}

let trees = [];
function buildWorld(letters) {
  trees = [];
  const R = rng(Math.floor(Math.random() * 1e9)); // 每次打开位置/主题分布随机
  let i = 0;
  for (let z = 8; z < WORLD_LEN; z += TREE_GAP, i++) {
    for (const side of [-1, 1]) {
      const letter = letters[(i * 2 + (side > 0 ? 1 : 0)) % letters.length];
      trees.push({
        x: side * (TREE_X + R() * 2.6),
        z: z + (side > 0 ? TREE_GAP / 2 : 0) + (R() - .5) * 2,
        theme: letter.theme,
        variant: Math.floor(R() * 2),
        scale: .88 + R() * .34,
        letter,
        phase: R() * Math.PI * 2,
        screen: null,
      });
    }
  }
  // 远景树林（无信，只做氛围）：更远、更密、雾里
  for (let z = 4; z < WORLD_LEN; z += 6) {
    for (const side of [-1, 1]) {
      trees.push({
        x: side * (15 + R() * 13), z: z + R() * 4,
        theme: THEME_IDS[Math.floor(R() * THEME_IDS.length)],
        variant: Math.floor(R() * 2), scale: 1 + R() * .7,
        letter: null, phase: R() * Math.PI * 2, screen: null,
      });
    }
  }
}

/* ---------- 玩家 ---------- */
const player = { x: 0, z: 0, yaw: 0, pitch: 0 };
const keys = new Set();
const padHeld = new Set();
let walkTarget = null;   // {x,z,thenOpen:tree|null}
let bobPhase = 0, moving = 0;

function clampPlayer() {
  player.x = clamp(player.x, -ROAD_HALF - 1.6, ROAD_HALF + 1.6);
  player.z = clamp(player.z, -2, WORLD_LEN - 6);
  player.yaw = clamp(player.yaw, -1.15, 1.15);
  player.pitch = clamp(player.pitch, -.32, .32);
}

function stepPlayer(dt) {
  let fwd = 0, strafe = 0;
  if (keys.has('forward') || padHeld.has('forward')) fwd += 1;
  if (keys.has('back') || padHeld.has('back')) fwd -= 1;
  if (keys.has('left') || padHeld.has('left')) strafe -= 1;
  if (keys.has('right') || padHeld.has('right')) strafe += 1;
  if (keys.has('turnLeft')) player.yaw -= dt * 1.5;
  if (keys.has('turnRight')) player.yaw += dt * 1.5;

  if (fwd || strafe) walkTarget = null;
  const speed = 7.2;
  if (fwd || strafe) {
    const sin = Math.sin(player.yaw), cos = Math.cos(player.yaw);
    player.x += (sin * fwd + cos * strafe) * speed * dt;
    player.z += (cos * fwd - sin * strafe) * speed * dt;
    moving = 1;
  } else if (walkTarget) {
    const dx = walkTarget.x - player.x, dz = walkTarget.z - player.z;
    const dist = Math.hypot(dx, dz);
    if (dist < .35) {
      const open = walkTarget.thenOpen;
      walkTarget = null; moving = 0;
      if (open) openLetter(open);
    } else {
      const wantYaw = Math.atan2(dx, dz);
      let dy = wantYaw - player.yaw;
      while (dy > Math.PI) dy -= Math.PI * 2;
      while (dy < -Math.PI) dy += Math.PI * 2;
      player.yaw += clamp(dy, -dt * 2.6, dt * 2.6);
      const step = Math.min(dist, speed * .92 * dt);
      player.x += dx / dist * step;
      player.z += dz / dist * step;
      moving = 1;
    }
  } else moving = 0;
  if (moving && !reduced) bobPhase += dt * 7;
  clampPlayer();
}

/* ---------- 投影与绘制 ---------- */
/* 焦距按宽高比取：竖屏若用 H*.92，水平半视角只有约 14°，
   稍转头路面就整条出画（用户截图的断路）。竖屏放宽到约 28°，
   横屏保持原值不变。 */
function focal() {
  return Math.min(H * .92, Math.max(W * .95, H * .42));
}
function project(x, z) {
  const dx = x - player.x, dz = z - player.z;
  const sin = Math.sin(player.yaw), cos = Math.cos(player.yaw);
  const rx = dx * cos - dz * sin;
  const rz = dx * sin + dz * cos;
  if (rz < .6) return null;
  const f = focal();
  const scale = f / rz;
  const horizon = H * (.44 + player.pitch);
  return {
    sx: W / 2 + rx * scale,
    groundY: horizon + CAM_H * scale,
    scale, rz,
  };
}

function drawSky(dark) {
  const horizon = H * (.44 + player.pitch);
  const sky = ctx.createLinearGradient(0, 0, 0, horizon + 2);
  if (dark) { sky.addColorStop(0, '#10161f'); sky.addColorStop(1, '#24352c'); }
  else { sky.addColorStop(0, '#cfe0ea'); sky.addColorStop(.7, '#e8efdd'); sky.addColorStop(1, '#f2eed9'); }
  ctx.fillStyle = sky;
  ctx.fillRect(0, 0, W, horizon + 2);
  // 太阳/月亮：像素方块
  const sunX = W * .78 - player.yaw * W * .5, sunY = H * .14 + player.pitch * H;
  ctx.fillStyle = dark ? '#e8e4d2' : '#f7e9b8';
  const s = Math.max(14, H * .035);
  ctx.fillRect(sunX - s / 2, sunY - s / 2, s, s);
  ctx.fillStyle = dark ? 'rgba(232,228,210,.18)' : 'rgba(247,233,184,.35)';
  ctx.fillRect(sunX - s, sunY - s, s * 2, s * 2);
  // 远山
  ctx.fillStyle = dark ? '#1b2a22' : '#b9cdb2';
  ctx.beginPath();
  ctx.moveTo(0, horizon + 2);
  for (let x = 0; x <= W; x += 8) {
    const wx = x / W + player.yaw * .6;
    const y = horizon - (Math.sin(wx * 9.1) * .5 + Math.sin(wx * 23.7) * .28 + .78) * H * .075;
    ctx.lineTo(x, y);
  }
  ctx.lineTo(W, horizon + 2);
  ctx.closePath(); ctx.fill();
  return horizon;
}

/* 路面多边形先在相机空间按近裁剪面裁剪再投影。
   旧做法四角任一在相机后（rz<.6）就整段丢弃：转头/横移后
   脚下几段全被丢，路面只剩远处一小块三角、像断了一样。 */
const NEAR_RZ = .35;
function camSpace(x, z) {
  const dx = x - player.x, dz = z - player.z;
  const sin = Math.sin(player.yaw), cos = Math.cos(player.yaw);
  return { rx: dx * cos - dz * sin, rz: dx * sin + dz * cos };
}
function clipNear(poly) {
  const out = [];
  for (let i = 0; i < poly.length; i++) {
    const cur = poly[i], prev = poly[(i + poly.length - 1) % poly.length];
    const curIn = cur.rz >= NEAR_RZ, prevIn = prev.rz >= NEAR_RZ;
    if (curIn !== prevIn) {
      const t = (NEAR_RZ - prev.rz) / (cur.rz - prev.rz);
      out.push({ rx: prev.rx + (cur.rx - prev.rx) * t, rz: NEAR_RZ });
    }
    if (curIn) out.push(cur);
  }
  return out;
}
function fillGroundQuad(x1, x2, zFar, zNear, color) {
  const poly = clipNear([
    camSpace(x1, zFar), camSpace(x2, zFar),
    camSpace(x2, zNear), camSpace(x1, zNear),
  ]);
  if (poly.length < 3) return;
  const f = focal();
  const horizonY = H * (.44 + player.pitch);
  ctx.fillStyle = color;
  ctx.beginPath();
  poly.forEach((p, i) => {
    const scale = f / p.rz;
    const sx = W / 2 + p.rx * scale;
    const sy = horizonY + CAM_H * scale;
    if (i === 0) ctx.moveTo(sx, sy); else ctx.lineTo(sx, sy);
  });
  ctx.closePath(); ctx.fill();
}

function drawGround(dark, horizon) {
  const grass = ctx.createLinearGradient(0, horizon, 0, H);
  if (dark) { grass.addColorStop(0, '#22352a'); grass.addColorStop(1, '#16241b'); }
  else { grass.addColorStop(0, '#b7d3a4'); grass.addColorStop(1, '#7fae6d'); }
  ctx.fillStyle = grass;
  ctx.fillRect(0, horizon, W, H - horizon);

  // 路面：逐段四边形（近裁剪后投影），带像素石板纹理与中线；
  // 起点退到身后，保证转头/横移时脚下路面不断
  const seg = 3;
  const zStart = Math.floor((player.z - 15) / seg) * seg;
  for (let z = zStart + seg * 48; z > zStart; z -= seg) {
    const band = Math.floor(z / seg) % 2 === 0;
    fillGroundQuad(-ROAD_HALF, ROAD_HALF, z, z - seg,
      dark ? (band ? '#4a4238' : '#443c33') : (band ? '#e6dcc4' : '#ded2b4'));
    // 路缘（世界单位宽，随透视缩放）
    const edge = dark ? 'rgba(20,26,20,.5)' : 'rgba(90,110,70,.45)';
    fillGroundQuad(-ROAD_HALF - .22, -ROAD_HALF, z, z - seg, edge);
    fillGroundQuad(ROAD_HALF, ROAD_HALF + .22, z, z - seg, edge);
    // 中线石板缝
    if (band) {
      fillGroundQuad(-.07, .07, z, z - seg,
        dark ? 'rgba(0,0,0,.25)' : 'rgba(120,105,70,.35)');
    }
  }
}

function drawEnvelope(x, y, size, t, phase) {
  const sway = reduced ? 0 : Math.sin(t * 1.6 + phase) * size * .08;
  const w = size, h = size * .68;
  const ex = x + sway - w / 2, ey = y - h / 2;
  // 吊绳
  ctx.strokeStyle = 'rgba(60,48,36,.75)';
  ctx.lineWidth = Math.max(1, size * .035);
  ctx.beginPath(); ctx.moveTo(x, y - size * 1.15); ctx.lineTo(x + sway, ey); ctx.stroke();
  // 信封
  ctx.fillStyle = '#fdfaf0';
  ctx.fillRect(ex, ey, w, h);
  ctx.strokeStyle = 'rgba(90,70,45,.55)';
  ctx.lineWidth = Math.max(1, size * .03);
  ctx.strokeRect(ex, ey, w, h);
  ctx.beginPath();
  ctx.moveTo(ex, ey); ctx.lineTo(ex + w / 2, ey + h * .58); ctx.lineTo(ex + w, ey);
  ctx.stroke();
  // 红印
  ctx.fillStyle = '#b23c25';
  const r = Math.max(1.5, size * .09);
  ctx.fillRect(ex + w / 2 - r / 2, ey + h * .5, r, r);
}

const falling = [];
function drawFalling(dt, dark) {
  if (reduced) return;
  if (falling.length < 26 && Math.random() < .3) {
    falling.push({
      x: Math.random() * W, y: -10, vy: 18 + Math.random() * 26,
      vx: -8 + Math.random() * 16, rot: Math.random() * 6.28,
      theme: THEME_IDS[Math.floor(Math.random() * THEME_IDS.length)],
      shade: 1 + Math.floor(Math.random() * 3),
    });
  }
  for (let i = falling.length - 1; i >= 0; i--) {
    const p = falling[i];
    p.y += p.vy * dt; p.x += p.vx * dt + Math.sin(p.y / 30) * .6; p.rot += dt * 2;
    if (p.y > H + 12) { falling.splice(i, 1); continue; }
    ctx.save();
    ctx.translate(p.x, p.y); ctx.rotate(p.rot);
    ctx.globalAlpha = dark ? .5 : .8;
    ctx.fillStyle = TREE_PALETTES[p.theme][p.shade];
    drawLeaf(ctx, -3, -3, 2, 0, 1.3);
    ctx.restore();
  }
  ctx.globalAlpha = 1;
}

let hoverTree = null;
function draw(t, dt) {
  const dark = darkMq.matches;
  ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
  const horizon = drawSky(dark);
  drawGround(dark, horizon);

  const bob = reduced ? 0 : Math.sin(bobPhase) * 3.2 * moving;
  const visible = [];
  for (const tree of trees) {
    const p = project(tree.x, tree.z);
    tree.screen = null;
    if (!p || p.rz > 130) continue;
    const hPx = 5.6 * tree.scale * p.scale;
    const wPx = hPx * (SPRITE_W / SPRITE_H);
    if (p.sx + wPx < -40 || p.sx - wPx > W + 40) continue;
    tree.screen = {
      x: p.sx - wPx / 2, y: p.groundY + bob - hPx, w: wPx, h: hPx,
      cx: p.sx, groundY: p.groundY + bob, rz: p.rz,
    };
    visible.push(tree);
  }
  visible.sort((a, b) => b.screen.rz - a.screen.rz);
  for (const tree of visible) {
    const s = tree.screen;
    // 影子
    ctx.fillStyle = dark ? 'rgba(0,0,0,.35)' : 'rgba(40,60,35,.28)';
    ctx.beginPath();
    ctx.ellipse(s.cx, s.groundY, s.w * .34, Math.max(2, s.h * .035), 0, 0, Math.PI * 2);
    ctx.fill();
    // 雾：越远越淡
    const fog = clamp((s.rz - 45) / 85);
    ctx.globalAlpha = 1 - fog * .55;
    ctx.imageSmoothingEnabled = s.h < 320;
    const sprite = spriteFor(tree.theme, tree.variant);
    if (sprite) ctx.drawImage(sprite, s.x, s.y, s.w, s.h);
    ctx.globalAlpha = 1;
    if (tree.letter && s.rz < 70) {
      const envSize = clamp(s.h * .085, 7, 46);
      const envX = s.cx + s.w * .2, envY = s.y + s.h * .34;
      if (hoverTree === tree) {
        ctx.fillStyle = dark ? 'rgba(255,240,190,.28)' : 'rgba(255,246,200,.55)';
        ctx.beginPath();
        ctx.arc(envX, envY, envSize * 1.05, 0, Math.PI * 2);
        ctx.fill();
      }
      drawEnvelope(envX, envY, envSize, t, tree.phase);
      tree.screen.env = { x: envX, y: envY, r: Math.max(16, envSize) };
    }
  }
  drawFalling(dt, dark);
  // 远处雾罩
  const fogGrad = ctx.createLinearGradient(0, horizon - H * .06, 0, horizon + H * .16);
  fogGrad.addColorStop(0, dark ? 'rgba(16,22,18,0)' : 'rgba(238,242,226,0)');
  fogGrad.addColorStop(.45, dark ? 'rgba(16,22,18,.42)' : 'rgba(238,242,226,.5)');
  fogGrad.addColorStop(1, dark ? 'rgba(16,22,18,0)' : 'rgba(238,242,226,0)');
  ctx.fillStyle = fogGrad;
  ctx.fillRect(0, horizon - H * .06, W, H * .22);
}

/* ---------- 读信 ---------- */
let letterSeq = [];      // 当前可读信件序列（供读屏列表）
let letterIndex = -1;
let currentLetter = null; // 当前弹窗里的那封信（可能来自浏览列表，不在场景里）

function ownTokens() {
  try {
    const raw = JSON.parse(localStorage.getItem(OWN_KEY) || '{}');
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
    const out = {};
    for (const [id, tok] of Object.entries(raw)) {
      if (/^[a-z0-9]{6,16}$/.test(id) && typeof tok === 'string' && tok) out[id] = tok;
    }
    const keys = Object.keys(out);
    if (keys.length > OWN_LIMIT) {
      for (const k of keys.slice(0, keys.length - OWN_LIMIT)) delete out[k];
    }
    return out;
  } catch { return {}; }
}
function saveOwn(tokens) {
  const keys = Object.keys(tokens);
  if (keys.length > OWN_LIMIT) {
    for (const k of keys.slice(0, keys.length - OWN_LIMIT)) delete tokens[k];
  }
  try {
    if (Object.keys(tokens).length) localStorage.setItem(OWN_KEY, JSON.stringify(tokens));
    else localStorage.removeItem(OWN_KEY);
  } catch { /* ignore */ }
}
function dropOwnToken(id) {
  const tokens = ownTokens();
  if (!Object.prototype.hasOwnProperty.call(tokens, id)) return;
  delete tokens[id];
  saveOwn(tokens);
  syncMineBtn();
}
function reportedIds() {
  try { return JSON.parse(localStorage.getItem(REPORTED_KEY) || '[]') || []; }
  catch { return []; }
}

function showLetter(l) {
  if (!l) return;
  currentLetter = l;
  document.getElementById('letterTheme').textContent =
    '挂在' + (THEME_NAMES[l.theme] || '绿叶') + '树上的信' + (l.public ? ' · 路人公开信' : ' · 站长的话');
  document.getElementById('letterTo').textContent = '亲爱的' + l.to + '，';
  document.getElementById('letterBody').textContent = l.body;
  document.getElementById('letterFrom').textContent = '—— ' + l.from;
  const reportBtn = document.getElementById('letterReport');
  const deleteBtn = document.getElementById('letterDelete');
  const shareBtn = document.getElementById('letterShare');
  const feedback = document.getElementById('letterFeedback');
  feedback.textContent = '';
  if (shareBtn) shareBtn.hidden = !(l.public && l.id);
  reportBtn.hidden = !(l.public && l.id);
  const already = l.id && reportedIds().includes(l.id);
  reportBtn.disabled = !!already;
  reportBtn.textContent = already ? '已举报，站长会看' : '举报这封信';
  deleteBtn.hidden = !(l.public && l.id && ownTokens()[l.id]);
  if (!dialog.open) dialog.showModal();
  noteRoamView(l);
}
function showLetterAt(index) {
  if (!letterSeq.length) return;
  letterIndex = (index % letterSeq.length + letterSeq.length) % letterSeq.length;
  showLetter(letterSeq[letterIndex]);
}
function openLetter(tree) {
  const l = tree.letter;
  if (!l) return;
  const idx = letterSeq.indexOf(l);
  if (idx >= 0) showLetterAt(idx);
  else showLetter(l);
  document.getElementById('letterClose').focus();
}
document.getElementById('letterClose').addEventListener('click', () => dialog.close());
const letterShareBtn = document.getElementById('letterShare');
if (letterShareBtn) letterShareBtn.addEventListener('click', async e => {
  const l = currentLetter;
  if (!l || !l.id) return;
  const btn = e.currentTarget;
  const feedback = document.getElementById('letterFeedback');
  const url = location.origin + '/roam/l/' + encodeURIComponent(l.id);
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) await navigator.clipboard.writeText(url);
    else throw new Error('clipboard unavailable');
    feedback.textContent = '链接已复制，发给朋友就能看到这棵树。';
  } catch {
    try {
      window.prompt('复制这棵树的链接：', url);
      feedback.textContent = '链接已放在上面的输入框里，可以手动复制。';
    } catch {
      feedback.textContent = '没复制成功，可以手动把地址栏里的链接发给朋友。';
    }
  }
  btn.blur();
});
document.getElementById('letterReport').addEventListener('click', async e => {
  const l = currentLetter;
  if (!l || !l.id) return;
  const btn = e.currentTarget;
  const feedback = document.getElementById('letterFeedback');
  btn.disabled = true;
  try {
    const res = await fetch('/api/roam/letters/' + encodeURIComponent(l.id) + '/report', { method: 'POST' });
    if (res.status === 429) { feedback.textContent = '举报得太快了，过一会儿再试。'; btn.disabled = false; return; }
    if (!res.ok) throw new Error('report failed');
    const ids = reportedIds();
    if (!ids.includes(l.id)) ids.push(l.id);
    try { localStorage.setItem(REPORTED_KEY, JSON.stringify(ids.slice(-100))); } catch { /* ignore */ }
    btn.textContent = '已举报，站长会看';
    feedback.textContent = '谢谢提醒，站长会在后台看到这封信的举报。';
  } catch {
    btn.disabled = false;
    feedback.textContent = '没举报成功，网络出了问题，再试一次。';
  }
});
document.getElementById('letterDelete').addEventListener('click', async e => {
  const l = currentLetter;
  if (!l || !l.id) return;
  if (!window.confirm('确定删掉你种的这棵树吗？删掉后这封公开信立即从路上消失，无法恢复。')) return;
  const btn = e.currentTarget;
  const feedback = document.getElementById('letterFeedback');
  btn.disabled = true;
  try {
    const res = await fetch('/api/roam/letters/' + encodeURIComponent(l.id) + '/delete', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ deleteToken: ownTokens()[l.id] }),
    });
    if (!res.ok) throw new Error('delete failed');
    const wasInSeq = letterSeq.includes(l);
    dropOwnToken(l.id);
    letterSeq = letterSeq.filter(x => x !== l);
    browseLetters = browseLetters.filter(x => x.id !== l.id);
    dropFeedLetter(l.id);
    if (browseDialog && browseDialog.open) renderBrowse();
    for (const t of trees) if (t.letter === l) t.letter = null;
    buildLetterList();
    feedback.textContent = '已经删掉了，这棵树从路上消失了。';
    btn.hidden = true;
    if (wasInSeq && letterSeq.length) showLetterAt(letterIndex);
    else dialog.close();
  } catch {
    btn.disabled = false;
    feedback.textContent = '没删掉，网络出了问题，再试一次。';
  }
});
function buildLetterList() {
  const ul = document.getElementById('letterList');
  if (!ul) return;
  ul.textContent = '';
  letterSeq.forEach((l, i) => {
    const li = document.createElement('li');
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.textContent = '第 ' + (i + 1) + ' 封：写给' + l.to + '，' + l.from +
      (l.public ? '（路人公开信）' : '（站长的话）');
    btn.addEventListener('click', () => showLetterAt(i));
    li.appendChild(btn);
    ul.appendChild(li);
  });
}
dialog.addEventListener('click', e => {
  const r = dialog.getBoundingClientRect();
  if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) dialog.close();
});

/* ---------- 我种过的树：按本机保存的一次性删除凭证回查 ---------- */
const mineBtn = document.getElementById('mineBtn');
const mineDialog = document.getElementById('mineDialog');
const mineList = document.getElementById('mineList');
const mineFeedback = document.getElementById('mineFeedback');
const mineCount = document.getElementById('mineCount');
function syncMineBtn() {
  if (mineBtn) mineBtn.hidden = !Object.keys(ownTokens()).length;
}
function mineDate(sec) {
  const d = new Date((Number(sec) || 0) * 1000);
  if (!Number.isFinite(d.getTime()) || !sec) return '';
  const p = n => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
}
async function deleteMineLetter(id, item, btn) {
  if (!window.confirm('确定删掉你种的这棵树吗？删掉后这封公开信立即从路上消失，无法恢复。')) return;
  const token = ownTokens()[id];
  if (!token) { dropOwnToken(id); item.remove(); return; }
  btn.disabled = true;
  try {
    const res = await fetch('/api/roam/letters/' + encodeURIComponent(id) + '/delete', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ deleteToken: token }),
    });
    if (res.status === 404) {
      // 只有服务端确认主记录不存在才清本机凭证
      dropOwnToken(id);
      item.remove();
      mineFeedback.textContent = '这棵树已经不在了，已清掉本机记录。';
      return;
    }
    if (res.status === 503) {
      // 索引延迟或扫描窗口没扫完：保留凭证，允许稍后重试
      btn.disabled = false;
      mineFeedback.textContent = '这棵树暂时没查到（索引或服务还在同步），本机凭证已保留，稍后再试。';
      return;
    }
    if (!res.ok) throw new Error('delete failed');
    dropOwnToken(id);
    dropFeedLetter(id);
    for (const t of trees) if (t.letter && t.letter.id === id) t.letter = null;
    if (letterSeq.some(l => l.id === id)) {
      letterSeq = letterSeq.filter(l => l.id !== id);
      buildLetterList();
    }
    item.remove();
    mineCount.textContent = '共 ' + mineList.children.length + ' 棵 · 只保存在这台设备上';
    mineFeedback.textContent = '已经删掉了，这棵树从路上消失了。';
  } catch {
    btn.disabled = false;
    mineFeedback.textContent = '没删掉，网络出了问题，再试一次。';
  }
}
function renderMine(letters) {
  mineList.textContent = '';
  mineCount.textContent = '共 ' + letters.length + ' 棵 · 只保存在这台设备上';
  for (const l of letters) {
    const item = document.createElement('article');
    item.className = 'mine-item';
    item.dataset.id = l.id;
    const meta = document.createElement('p');
    meta.className = 'mine-meta';
    const date = mineDate(l.createdAt);
    meta.textContent = '写给 ' + (l.to || '路过的人') + ' · ' + (l.from || '种树的人') + (date ? ' · ' + date : '');
    const body = document.createElement('p');
    body.className = 'mine-body';
    body.textContent = l.body;
    const ops = document.createElement('div');
    ops.className = 'mine-ops';
    const tree = trees.find(t => t.letter && t.letter.id === l.id);
    if (tree) {
      const go = document.createElement('button');
      go.type = 'button';
      go.className = 'mine-op';
      go.textContent = '去树旁';
      go.addEventListener('click', () => { if (mineDialog.open) mineDialog.close(); goToTree(tree); });
      ops.appendChild(go);
    }
    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'mine-op danger';
    del.textContent = '删掉这棵树';
    del.addEventListener('click', () => { void deleteMineLetter(l.id, item, del); });
    ops.appendChild(del);
    item.append(meta, body, ops);
    mineList.appendChild(item);
  }
}
async function openMine() {
  if (dialog.open) dialog.close();
  mineFeedback.textContent = '';
  mineList.textContent = '';
  mineCount.textContent = '';
  const ids = Object.keys(ownTokens()).slice(-OWN_LIMIT).reverse();
  if (!mineDialog.open) mineDialog.showModal();
  if (!ids.length) {
    mineFeedback.textContent = '这台设备上还没有你种过的树。';
    return;
  }
  mineFeedback.textContent = '正在找你的树…';
  let letters;
  let missing;
  let pending;
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 8000);
    let res;
    try {
      res = await fetch('/api/roam/letters?ids=' + encodeURIComponent(ids.join(',')), {
        cache: 'no-store', signal: ctrl.signal,
      });
    } finally { clearTimeout(timer); }
    if (!res.ok) throw new Error('mine failed');
    const data = await res.json().catch(() => null);
    if (!data || !Array.isArray(data.letters)) throw new Error('mine bad');
    letters = data.letters;
    // 只有服务端明确确认已删除/过期的 ID 才清掉本地凭证；旧接口没返回 missing 时一律保留
    missing = Array.isArray(data.missing) ? data.missing : null;
    pending = Array.isArray(data.pending) ? data.pending : [];
  } catch {
    // 网络错误/超时/服务异常：保留本机凭证，允许稍后重试
    mineFeedback.textContent = '没取到你的树，网络或服务出了点问题，稍后再试。凭证还留着。';
    return;
  }
  let pruned = 0;
  if (missing) {
    const gone = new Set(missing.filter(id => typeof id === 'string'));
    const alive = ownTokens();
    for (const id of gone) {
      if (Object.prototype.hasOwnProperty.call(alive, id)) { delete alive[id]; pruned++; }
    }
    if (pruned) saveOwn(alive);
  }
  syncMineBtn();
  renderMine(letters);
  const leftOut = pending.filter(id => typeof id === 'string').length;
  if (leftOut > 0) {
    mineFeedback.textContent = '还有 ' + leftOut + ' 棵树这次没查完（索引或记录还在同步），本机凭证已保留，稍后再试。';
  } else if (!letters.length) {
    mineFeedback.textContent = missing ? '你种过的树都已经过期或被删除了。' : '暂时没查到你的树，稍后再试。';
  } else if (pruned) {
    mineFeedback.textContent = '已清理 ' + pruned + ' 条过期或被删掉的本地记录。';
  } else {
    mineFeedback.textContent = '';
  }
}
if (mineBtn) mineBtn.addEventListener('click', () => { void openMine(); });
const mineClose = document.getElementById('mineClose');
if (mineClose) mineClose.addEventListener('click', () => mineDialog.close());
if (mineDialog) mineDialog.addEventListener('click', e => {
  const r = mineDialog.getBoundingClientRect();
  if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) mineDialog.close();
});

/* ---------- 路边的信：浏览 / 搜索 / 加载更早 ---------- */
let browseLetters = [];
let browseCursor = null;
const browseBtn = document.getElementById('browseBtn');
const browseDialog = document.getElementById('browseDialog');
const browseSearch = document.getElementById('browseSearch');
const browseList = document.getElementById('browseList');
const browseEmpty = document.getElementById('browseEmpty');
const browseMore = document.getElementById('browseMore');
const browseFeedback = document.getElementById('browseFeedback');
const browseCount = document.getElementById('browseCount');
const browseClose = document.getElementById('browseClose');

function renderBrowse() {
  const q = (browseSearch.value || '').trim();
  const needle = q.toLowerCase();
  const list = needle
    ? browseLetters.filter(l => (l.to + '\n' + l.from + '\n' + l.body).toLowerCase().includes(needle))
    : browseLetters;
  const total = browseLetters.length;
  browseCount.textContent = '已加载 ' + total + ' 封' +
    (browseCursor ? ' · 还有更早的信' : (total ? ' · 已到路的尽头' : ''));
  if (needle) browseEmpty.textContent = list.length ? '找到 ' + list.length + ' 封' : '没有找到匹配的信，换个词试试。';
  else browseEmpty.textContent = total ? '' : '路上还没有公开信，你可以种下第一棵。';
  browseMore.hidden = !browseCursor;
  browseList.textContent = '';
  for (const l of list) {
    const item = document.createElement('article');
    item.className = 'mine-item';
    item.dataset.id = l.id;
    const meta = document.createElement('p');
    meta.className = 'mine-meta';
    const date = mineDate(l.createdAt);
    meta.textContent = '写给 ' + (l.to || '路过的人') + ' · ' + (l.from || '种树的人') + (date ? ' · ' + date : '');
    const body = document.createElement('p');
    body.className = 'mine-body';
    const flat = Array.from(l.body.replace(/\s+/g, ' ').trim());
    body.textContent = flat.slice(0, 64).join('') + (flat.length > 64 ? '…' : '');
    const ops = document.createElement('div');
    ops.className = 'mine-ops';
    const read = document.createElement('button');
    read.type = 'button';
    read.className = 'mine-op';
    read.textContent = '读整封';
    read.addEventListener('click', () => {
      if (browseDialog.open) browseDialog.close();
      showLetter(l);
      document.getElementById('letterClose').focus();
    });
    ops.appendChild(read);
    const tree = trees.find(t => t.letter && t.letter.id === l.id);
    if (tree) {
      const go = document.createElement('button');
      go.type = 'button';
      go.className = 'mine-op';
      go.textContent = '去树旁';
      go.addEventListener('click', () => {
        if (browseDialog.open) browseDialog.close();
        goToTree(tree);
      });
      ops.appendChild(go);
    }
    item.append(meta, body, ops);
    browseList.appendChild(item);
  }
}
function openBrowse() {
  if (dialog.open) dialog.close();
  if (mineDialog && mineDialog.open) mineDialog.close();
  browseSearch.value = '';
  browseFeedback.textContent = '';
  renderBrowse();
  if (!browseDialog.open) browseDialog.showModal();
  const fine = typeof matchMedia === 'function' && matchMedia('(pointer: fine)').matches;
  if (fine) browseSearch.focus();
  else document.getElementById('browseClose').focus();
}
if (browseBtn) browseBtn.addEventListener('click', openBrowse);
if (browseClose) browseClose.addEventListener('click', () => browseDialog.close());
if (browseDialog) browseDialog.addEventListener('click', e => {
  const r = browseDialog.getBoundingClientRect();
  if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) browseDialog.close();
});
if (browseSearch) browseSearch.addEventListener('input', renderBrowse);
if (browseMore) browseMore.addEventListener('click', async () => {
  if (!browseCursor || browseMore.disabled) return;
  browseMore.disabled = true;
  browseFeedback.textContent = '正在翻更早的信…';
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 8000);
    let res;
    try {
      res = await fetch('/api/roam/letters?limit=20&cursor=' + encodeURIComponent(browseCursor), {
        cache: 'no-store', signal: ctrl.signal,
      });
    } finally { clearTimeout(timer); }
    if (!res.ok) throw new Error('browse failed');
    const data = await res.json().catch(() => null);
    if (!data || !Array.isArray(data.letters)) throw new Error('browse bad');
    const have = new Set(browseLetters.map(l => l.id));
    for (const raw of data.letters) {
      if (!raw || typeof raw.body !== 'string' || !raw.body.trim()) continue;
      const l = mapLetter(raw);
      if (!l.id || have.has(l.id)) continue;
      have.add(l.id);
      browseLetters.push(l);
    }
    // eslint-disable-next-line require-atomic-updates -- 翻页请求单飞，按钮在请求期间禁用，游标只由本次响应推进
    browseCursor = typeof data.nextCursor === 'string' && data.nextCursor ? data.nextCursor : null;
    browseFeedback.textContent = '';
  } catch {
    browseFeedback.textContent = '没翻出来，网络或服务出了点问题，稍后再试。';
  } finally {
    // eslint-disable-next-line require-atomic-updates -- 与上面的单飞标记配对，请求结束后恢复按钮
    browseMore.disabled = false;
    renderBrowse();
  }
});

/* ---------- 信息流（手机端默认）：卡片 / 无限滚动 / 主题与热度筛选 ----------
   场景模式之外给一份可滚动、可筛选的读信列表：首屏由 /api/roam/letters 提供，带 withViews=1
   时附带打开次数；「热门」只在最近一段窗口里按打开次数排序；「只看我种的」用本机凭证回查。 */
const VIEWED_KEY = 'shuxin-roam-viewed';
const feedView = document.getElementById('feedView');
const viewToggle = document.getElementById('viewToggle');
const feedList = document.getElementById('feedList');
const feedMeta = document.getElementById('feedMeta');
const feedEmpty = document.getElementById('feedEmpty');
const feedMore = document.getElementById('feedMore');
const feedRetry = document.getElementById('feedRetry');
const feedSentinel = document.getElementById('feedSentinel');
const feedOwn = document.getElementById('feedOwn');
const feedSortBtns = Array.from(document.querySelectorAll('[data-feed-sort]'));
const feedThemeBtns = Array.from(document.querySelectorAll('[data-feed-theme]'));

const feedState = {
  sort: 'new',
  theme: '',
  own: false,
  letters: [],
  cursor: null,
  loading: false,
  loaded: false,
  error: false,
  failedAppend: false,
  seq: 0,
};

function feedUrl(cursor) {
  if (feedState.own) {
    const ids = Object.keys(ownTokens()).slice(-OWN_LIMIT).join(',');
    return '/api/roam/letters?withViews=1&ids=' + encodeURIComponent(ids);
  }
  let u = '/api/roam/letters?withViews=1';
  if (feedState.theme) u += '&theme=' + encodeURIComponent(feedState.theme);
  if (feedState.sort === 'hot') return u + '&sort=hot';
  if (cursor) u += '&limit=20&cursor=' + encodeURIComponent(cursor);
  return u;
}

function feedViewsText(views) {
  return views > 0 ? '读过 ' + views + ' 次' : '';
}

function feedCardEl(l) {
  const card = document.createElement('button');
  card.type = 'button';
  card.className = 'feed-card';
  card.dataset.id = l.id;
  card.dataset.theme = l.theme;

  const top = document.createElement('span');
  top.className = 'feed-card-top';
  const tag = document.createElement('span');
  tag.className = 'feed-tag';
  tag.dataset.theme = l.theme;
  tag.textContent = THEME_NAMES[l.theme] || '绿叶';
  top.appendChild(tag);
  if (ownTokens()[l.id]) {
    const mine = document.createElement('span');
    mine.className = 'feed-mine';
    mine.textContent = '我种的';
    top.appendChild(mine);
  }
  const time = document.createElement('span');
  time.className = 'feed-time';
  time.textContent = mineDate(l.createdAt);
  top.appendChild(time);

  const to = document.createElement('span');
  to.className = 'feed-card-to';
  to.textContent = '写给 ' + (l.to || '路过的人');

  const body = document.createElement('span');
  body.className = 'feed-card-body';
  body.textContent = l.body;

  const foot = document.createElement('span');
  foot.className = 'feed-card-foot';
  const from = document.createElement('span');
  from.className = 'feed-card-from';
  from.textContent = '—— ' + (l.from || '种树的人');
  const views = document.createElement('span');
  views.className = 'feed-views';
  views.dataset.viewFor = l.id;
  views.textContent = feedViewsText(l.views);
  foot.append(from, views);

  card.append(top, to, body, foot);
  card.addEventListener('click', () => showLetter(l));
  return card;
}

function renderFeed() {
  if (!feedView || !feedList) return;
  feedList.textContent = '';
  if (feedView.hidden) return; // 场景模式下不渲染，切回信息流时再画
  const n = feedState.letters.length;
  for (const l of feedState.letters) feedList.appendChild(feedCardEl(l));

  let meta = '';
  if (feedState.loaded && !feedState.error && n) {
    if (feedState.own) meta = '共 ' + n + ' 封你种过的信';
    else {
      meta = '已加载 ' + n + ' 封' + (feedState.cursor
        ? ' · 还有更早的信'
        : (feedState.sort === 'hot' ? ' · 热门只看最近的信' : ' · 已到路的尽头'));
    }
  }
  feedMeta.textContent = meta;

  let empty = '';
  if (feedState.error) {
    if (!n) empty = '没加载出来，网络或服务出了点问题。';
  } else if (!feedState.loaded && feedState.loading) {
    empty = '正在把信挂出来…';
  } else if (feedState.loaded && !n) {
    if (feedState.own) {
      empty = Object.keys(ownTokens()).length
        ? '这个条件下还没有你种的信。'
        : '你还没种过树，去种下第一棵吧。';
    } else {
      empty = feedState.theme
        ? '这个主题下还没有公开信，换一个看看。'
        : '路上还没有公开信，你可以种下第一棵。';
    }
  }
  feedEmpty.textContent = empty;
  feedEmpty.hidden = !empty;

  const showRetry = feedState.error;
  feedRetry.hidden = !showRetry;
  feedRetry.textContent = feedState.failedAppend && n ? '更早的信没加载出来，点这里重试' : '没加载出来，点这里重试';
  feedMore.hidden = showRetry || !feedState.loaded || feedState.own || !feedState.cursor;
  feedMore.disabled = feedState.loading;
  feedMore.textContent = feedState.loading ? '正在加载…' : '再往前翻';
}

function syncFeedViews(id, views) {
  if (!feedList || !views) return;
  for (const el of feedList.querySelectorAll('[data-view-for]')) {
    if (el.dataset.viewFor === id) el.textContent = feedViewsText(views);
  }
}

function dropFeedLetter(id) {
  if (!id || !feedState.letters.length) return;
  const before = feedState.letters.length;
  feedState.letters = feedState.letters.filter(l => l.id !== id);
  if (feedState.letters.length !== before) renderFeed();
}

/* 打开一封公开信时上报一次（同一标签页同封信只报一次，服务端再按 IP 每小时去重） */
function noteRoamView(l) {
  if (!l || !l.public || !l.id) return;
  try {
    const seen = JSON.parse(sessionStorage.getItem(VIEWED_KEY) || '[]');
    if (Array.isArray(seen) && seen.includes(l.id)) return;
    const next = Array.isArray(seen) ? seen.concat(l.id).slice(-50) : [l.id];
    sessionStorage.setItem(VIEWED_KEY, JSON.stringify(next));
  } catch { /* 存不了就照常上报，服务端还有按 IP 的去重 */ }
  fetch('/api/roam/letters/' + encodeURIComponent(l.id) + '/view', { method: 'POST' })
    .then(res => (res.ok ? res.json() : null))
    .then(data => {
      const v = data && Number(data.views);
      if (!Number.isFinite(v) || v <= 0) return;
      l.views = Math.max(Number(l.views) || 0, v);
      syncFeedViews(l.id, l.views);
    })
    .catch(() => { /* 计数失败不影响读信 */ });
}

async function loadFeed(append = false) {
  if (!feedView || feedState.loading) return;
  if (append && !feedState.cursor) return;
  if (feedState.own && !Object.keys(ownTokens()).length) {
    feedState.seq += 1;
    feedState.letters = [];
    feedState.cursor = null;
    feedState.loaded = true;
    feedState.error = false;
    renderFeed();
    return;
  }
  const seq = append ? feedState.seq : ++feedState.seq;
  if (!append) {
    feedState.letters = [];
    feedState.cursor = null;
    feedState.loaded = false;
  }
  feedState.loading = true;
  feedState.error = false;
  feedState.failedAppend = append;
  renderFeed();
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 8000);
    let res;
    try {
      res = await fetch(feedUrl(append ? feedState.cursor : null), { cache: 'no-store', signal: ctrl.signal });
    } finally { clearTimeout(timer); }
    if (!res.ok) throw new Error('feed failed');
    const data = await res.json().catch(() => null);
    if (!data || !Array.isArray(data.letters)) throw new Error('feed bad');
    if (seq !== feedState.seq) return;
    const have = new Set(feedState.letters.map(l => l.id));
    let items = data.letters
      .filter(l => l && typeof l.body === 'string' && l.body.trim())
      .map(mapLetter)
      .filter(l => l.id && !have.has(l.id));
    if (feedState.own) {
      if (feedState.theme) items = items.filter(l => l.theme === feedState.theme);
      if (feedState.sort === 'hot') {
        items = items.slice().sort((a, b) => (b.views - a.views) || (b.createdAt - a.createdAt));
      }
    }
    for (const l of items) {
      have.add(l.id);
      feedState.letters.push(l);
    }
    feedState.cursor = (feedState.own || feedState.sort === 'hot')
      ? null
      : (typeof data.nextCursor === 'string' && data.nextCursor ? data.nextCursor : null);
    feedState.loaded = true;
  } catch {
    if (seq === feedState.seq) feedState.error = true;
  } finally {
    if (seq === feedState.seq) {
      feedState.loading = false;
      renderFeed();
    }
  }
}

function reloadFeed() {
  feedState.seq += 1;
  feedState.loading = false;
  feedState.loaded = false;
  feedState.error = false;
  feedState.letters = [];
  feedState.cursor = null;
  renderFeed();
  void loadFeed(false);
}

for (const btn of feedSortBtns) {
  btn.addEventListener('click', () => {
    const sort = btn.dataset.feedSort === 'hot' ? 'hot' : 'new';
    if (feedState.sort === sort) return;
    feedState.sort = sort;
    for (const b of feedSortBtns) {
      const on = b === btn;
      b.classList.toggle('is-on', on);
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
    }
    reloadFeed();
  });
}
for (const btn of feedThemeBtns) {
  btn.addEventListener('click', () => {
    const theme = THEME_IDS.includes(btn.dataset.feedTheme) ? btn.dataset.feedTheme : '';
    if (feedState.theme === theme) return;
    feedState.theme = theme;
    for (const b of feedThemeBtns) {
      const on = b === btn;
      b.classList.toggle('is-on', on);
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
    }
    reloadFeed();
  });
}
if (feedOwn) feedOwn.addEventListener('click', () => {
  feedState.own = !feedState.own;
  feedOwn.classList.toggle('is-on', feedState.own);
  feedOwn.setAttribute('aria-pressed', feedState.own ? 'true' : 'false');
  reloadFeed();
});
if (feedMore) feedMore.addEventListener('click', () => { void loadFeed(true); });
if (feedRetry) feedRetry.addEventListener('click', () => {
  if (feedState.failedAppend && feedState.letters.length) void loadFeed(true);
  else reloadFeed();
});
if (feedView && feedSentinel && 'IntersectionObserver' in window) {
  // 滚到底部前 400px 自动翻下一页；加载失败时不自动重试，交给按钮
  new IntersectionObserver(entries => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      if (currentView !== 'feed' || feedState.loading || feedState.error || !feedState.cursor) continue;
      void loadFeed(true);
    }
  }, { root: feedView, rootMargin: '400px 0px' }).observe(feedSentinel);
}

/* 视图切换：手机默认信息流，桌面默认场景；?scene=1 / ?view=feed 可强制指定 */
let currentView = 'scene';
function initialView() {
  const params = new URLSearchParams(location.search);
  if (params.get('scene') === '1') return 'scene';
  if (params.get('view') === 'feed') return 'feed';
  if (params.get('planted')) return 'scene'; // 分享来的树直接在路边找到它
  return window.matchMedia('(max-width: 899px)').matches ? 'feed' : 'scene';
}
function setView(view, { updateUrl = false } = {}) {
  const next = view === 'feed' ? 'feed' : 'scene';
  currentView = next;
  const isFeed = next === 'feed';
  document.body.dataset.view = next;
  if (feedView) feedView.hidden = !isFeed;
  if (viewToggle) viewToggle.textContent = isFeed ? '场景模式' : '信息流';
  if (isFeed) {
    if (rafId) { cancelAnimationFrame(rafId); rafId = 0; }
    if (!feedState.loaded && !feedState.loading) void loadFeed(false);
    else renderFeed();
  } else {
    resize();
    last = performance.now();
    lastActivity = performance.now();
    if (!rafId && !document.hidden) rafId = requestAnimationFrame(frame);
  }
  if (updateUrl) {
    try {
      const u = new URL(location.href);
      if (isFeed) { u.searchParams.delete('scene'); u.searchParams.set('view', 'feed'); }
      else { u.searchParams.delete('view'); u.searchParams.set('scene', '1'); }
      history.replaceState(null, '', u.pathname + u.search + u.hash);
    } catch { /* 地址栏不能改也不影响切换 */ }
  }
}
if (viewToggle) {
  viewToggle.addEventListener('click', () => {
    setView(currentView === 'feed' ? 'scene' : 'feed', { updateUrl: true });
  });
}

function pickTree(px, py) {
  let best = null, bestScore = Infinity;
  for (const tree of trees) {
    if (!tree.letter || !tree.screen) continue;
    const s = tree.screen;
    const inEnv = s.env && Math.hypot(px - s.env.x, py - s.env.y) <= s.env.r + 8;
    const pad = Math.max(14, s.w * .12);
    const inTree = px >= s.x - pad && px <= s.x + s.w + pad &&
      py >= s.y - pad && py <= s.groundY + pad;
    if (!inEnv && !inTree) continue;
    const score = s.rz - (inEnv ? 30 : 0);
    if (score < bestScore) { bestScore = score; best = tree; }
  }
  return best;
}

function goToTree(tree) {
  const dist = Math.hypot(tree.x - player.x, tree.z - player.z);
  if (dist < 7.5) { openLetter(tree); return; }
  // 走到树前路边停下再打开
  walkTarget = {
    x: clamp(tree.x > 0 ? tree.x - 3.4 : tree.x + 3.4, -ROAD_HALF - 1, ROAD_HALF + 1),
    z: tree.z - 2.2,
    thenOpen: tree,
  };
}

/* ---------- 输入 ---------- */
const KEYMAP = {
  KeyW: 'forward', ArrowUp: 'forward',
  KeyS: 'back', ArrowDown: 'back',
  KeyA: 'left', ArrowLeft: 'left',
  KeyD: 'right', ArrowRight: 'right',
  KeyQ: 'turnLeft', KeyE: 'turnRight',
};
window.addEventListener('keydown', e => {
  if (dialog.open || document.querySelector('dialog[open]')) return;
  if (e.code === 'Enter' && document.activeElement === canvas) {
    let nearest = null, nd = Infinity;
    for (const tree of trees) {
      if (!tree.letter) continue;
      const d = Math.hypot(tree.x - player.x, tree.z - player.z);
      if (d < nd) { nd = d; nearest = tree; }
    }
    if (nearest) goToTree(nearest);
    return;
  }
  const act = KEYMAP[e.code];
  if (act) { keys.add(act); e.preventDefault(); }
});
window.addEventListener('keyup', e => {
  const act = KEYMAP[e.code];
  if (act) keys.delete(act);
});
window.addEventListener('blur', () => { keys.clear(); padHeld.clear(); });

for (const btn of document.querySelectorAll('.pad button')) {
  const act = btn.dataset.move;
  const on = e => { e.preventDefault(); padHeld.add(act); };
  const off = () => padHeld.delete(act);
  btn.addEventListener('pointerdown', on);
  btn.addEventListener('pointerup', off);
  btn.addEventListener('pointercancel', off);
  btn.addEventListener('pointerleave', off);
  btn.addEventListener('contextmenu', e => e.preventDefault());
}

let drag = null;
canvas.addEventListener('pointerdown', e => {
  canvas.setPointerCapture(e.pointerId);
  drag = { x: e.clientX, y: e.clientY, moved: 0, t: performance.now() };
});
canvas.addEventListener('pointermove', e => {
  if (drag) {
    const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
    drag.moved += Math.abs(dx) + Math.abs(dy);
    if (drag.moved > 6) {
      player.yaw -= dx * .0038;
      player.pitch = clamp(player.pitch + dy * .0016, -.32, .32);
      walkTarget = null;
    }
    drag.x = e.clientX; drag.y = e.clientY;
  } else if (e.pointerType === 'mouse') {
    hoverTree = pickTree(e.clientX, e.clientY);
    canvas.style.cursor = hoverTree ? 'pointer' : 'grab';
  }
});
canvas.addEventListener('pointerup', e => {
  if (!drag) return;
  const wasTap = drag.moved <= 6 && performance.now() - drag.t < 450;
  drag = null;
  if (!wasTap || dialog.open || (mineDialog && mineDialog.open)) return;
  const tree = pickTree(e.clientX, e.clientY);
  if (tree) { goToTree(tree); return; }
  // 点路面：朝那个方向走一段
  const horizon = H * (.44 + player.pitch);
  if (e.clientY > horizon + 10) {
    const turn = (e.clientX - W / 2) / W;
    player.yaw = clamp(player.yaw + turn * .9, -1.15, 1.15);
    const dist = clamp((e.clientY - horizon) / H * 26, 3, 16);
    walkTarget = {
      x: clamp(player.x + Math.sin(player.yaw) * dist, -ROAD_HALF - 1, ROAD_HALF + 1),
      z: clamp(player.z + Math.cos(player.yaw) * dist, -2, WORLD_LEN - 6),
      thenOpen: null,
    };
  }
});
canvas.addEventListener('pointercancel', () => { drag = null; });

/* ---------- 主循环 ----------
   切后台暂停 rAF（visibilitychange），静止 3 秒后降到约 12fps，
   不空转耗电；一有输入/走动立刻恢复满帧。 */
let last = performance.now();
let lastDraw = 0;
let lastActivity = performance.now();
let rafId = 0;
function markActivity() { lastActivity = performance.now(); }
for (const evt of ['keydown', 'pointerdown', 'pointermove', 'touchstart']) {
  window.addEventListener(evt, markActivity, { passive: true });
}
function frame(now) {
  if (currentView !== 'scene') { rafId = 0; return; } // 信息流模式暂停场景渲染省电
  rafId = requestAnimationFrame(frame);
  const idle = !moving && !walkTarget && !keys.size && !padHeld.size && !drag &&
    now - lastActivity > 3000;
  if (idle && now - lastDraw < 80) return;   // 静止降帧
  const dt = Math.min(.05, (now - last) / 1000);
  last = now;
  lastDraw = now;
  buildOneSprite();
  if (!dialog.open && !(mineDialog && mineDialog.open)) stepPlayer(dt);
  draw(now / 1000, dt);
}
document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    cancelAnimationFrame(rafId);
    rafId = 0;
  } else {
    // 切后台时手机浏览器会回收离屏 canvas 的像素，精灵图回来变空白、
    // 只剩影子信封。回前台清掉缓存重建，并按当前尺寸重绘。
    sprites.clear();
    spriteQueue.length = 0;
    resize();
    last = performance.now();
    markActivity();
    if (!rafId && currentView === 'scene') rafId = requestAnimationFrame(frame);
  }
});

async function boot() {
  syncMineBtn();
  setView(initialView());
  buildWorld(SAMPLE_LETTERS);
  letterSeq = SAMPLE_LETTERS;
  buildLetterList();
  const loadingNote = document.getElementById('dataNote');
  loadingNote.textContent = t('roam.loading');
  loadingNote.hidden = false;
  const bootData = await loadLetters();
  const { letters, plantedId, plantedFound, plantedSettled, fromShare, failed } = bootData;
  browseLetters = Array.isArray(bootData.browseLetters) ? bootData.browseLetters : [];
  browseCursor = typeof bootData.nextCursor === 'string' && bootData.nextCursor ? bootData.nextCursor : null;
  if (browseDialog && browseDialog.open) renderBrowse();
  if (failed) reportClientError('roam_load_failed');
  buildWorld(letters);
  letterSeq = letters;
  buildLetterList();
  const note = document.getElementById('dataNote');
  note.textContent = failed ? t('roam.note.failed') : '';
  note.hidden = !failed;
  document.getElementById('retryLetters').hidden = !failed;
  if (plantedId) {
    const mine = trees.find(t => t.letter && t.letter.id === plantedId);
    if (mine) {
      document.getElementById('hint').textContent = fromShare ? t('roam.shared_hint') : t('roam.planted_hint');
      player.z = Math.max(0, mine.z - 9);
      setTimeout(() => goToTree(mine), 350);
    } else if (plantedSettled && !plantedFound) {
      // 服务端确认这棵树已过期/被删：明确告知，不让人对着空路找
      document.getElementById('hint').textContent = t('roam.planted_gone');
    }
  }
}
document.getElementById('retryLetters').addEventListener('click', async e => {
  e.currentTarget.hidden = true;
  await boot();
});
// 供本地自测/截图定位最近的树（只读句柄，不含信件以外的信息）
window.__roam = { player, trees: () => trees, goToTree, openLetter };
boot();
if (currentView === 'scene' && !rafId) rafId = requestAnimationFrame(frame);
