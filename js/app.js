import { THEMES, CARD, byId, paintCover, paintSwatch, paintPaper, pixelatePhoto } from './art.js?v=17';
import { Fx } from './tree.js?v=17';

const $ = s => document.querySelector(s);
const app = $('#app');
const cardBox = $('#cardBox');
const card = $('#card');
const frontArt = $('#frontArt');
const paperArt = $('#paperArt');
const letter = $('#letter');
const toName = $('#toName');
const fromName = $('#fromName');
const toastEl = $('#toast');
const sharePanel = $('#sharePanel');
const shareUrl = $('#shareUrl');
const shareNote = $('#shareNote');
const dock = $('#dock');
const under = $('#under');
const hint = $('#hint');
const readDock = $('#readDock');
const doneBtn = $('#doneBtn');
const fx = new Fx($("#fx"), $("#fx2"));

/* 系统开了"减少动态效果"：CSS 那边已经停掉动画，画布这边也要配合 */
const REDUCE = window.matchMedia('(prefers-reduced-motion: reduce)');
const still = () => REDUCE.matches;


const state = {
  mode: 'compose',
  phase: 'edit',
  theme: 'leaves',
  photo: null,          // {canvas, thumb}
  flipped: false,
  busy: false,
  opened: false,
  payload: null,
};

/* ---------- 工具 ---------- */
function toast(msg, bad = false, ms = 2400) {
  clearTimeout(toast._t);
  clearTimeout(toast._out);
  toastEl.textContent = msg;
  toastEl.classList.toggle('bad', bad);
  toastEl.classList.remove('out');
  toastEl.hidden = false;
  toast._t = setTimeout(() => {
    toastEl.classList.add('out');
    toast._out = setTimeout(() => {
      toastEl.hidden = true;
      toastEl.classList.remove('out');
    }, 220);
  }, ms);
}
function pop(el) {
  el.classList.remove('did');
  void el.offsetWidth;
  el.classList.add('did');
  setTimeout(() => el.classList.remove('did'), 520);
}
function b64encode(str) {
  const bytes = new TextEncoder().encode(str);
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function b64decode(s) {
  const pad = s.replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(pad + '='.repeat((4 - pad.length % 4) % 4));
  const bytes = Uint8Array.from(bin, c => c.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

/* ---------- 布局 ---------- */
function layout() {
  const vv = window.visualViewport;
  const vh = vv ? vv.height : window.innerHeight;
  const vw = vv ? vv.width : window.innerWidth;
  const typing = state.phase === 'writing';
  // 横屏时上下空间很窄，把工具栏挪到右侧，卡片可以占满高度
  const landscape = vw > vh && vh < 560;
  const reserve = landscape ? 52 : (typing ? 128 : 300);
  const floor = landscape ? .36 : .52;
  const s = Math.max(floor, Math.min((vw - 52) / 300, (vh - reserve) / 400, 1));
  app.style.setProperty('--s', s.toFixed(3));

  // 软键盘弹起来会吃掉下半屏：把卡片抬到还看得见的那一半里
  const kb = vv && vv.height < window.innerHeight - 80;
  if (kb) {
    const center = ((vv.offsetTop || 0) + vv.height / 2) / window.innerHeight * 100;
    app.style.setProperty('--card-top', Math.max(24, center).toFixed(2) + '%');
  } else {
    app.style.removeProperty('--card-top');
  }
  return s;
}

/* ---------- 绘画 ---------- */
function paintAll() {
  const theme = byId(state.theme);
  if (state.photo) {
    frontArt.width = CARD.artW; frontArt.height = CARD.artH;
    const ctx = frontArt.getContext('2d');
    ctx.imageSmoothingEnabled = false;
    ctx.clearRect(0, 0, CARD.artW, CARD.artH);
    ctx.drawImage(state.photo.canvas, 0, 0);
  } else {
    paintCover(frontArt, theme);
  }
  paintPaper(paperArt, theme);
  document.querySelectorAll('.swatch[data-theme]').forEach(btn => {
    btn.setAttribute('aria-pressed', String(!state.photo && btn.dataset.theme === state.theme));
  });
  $('#ownBtn').setAttribute('aria-pressed', String(!!state.photo));
}
function paintThumbs() {
  document.querySelectorAll('.swatch[data-theme]').forEach(btn => {
    paintSwatch(btn.querySelector('canvas'), byId(btn.dataset.theme));
  });
}

/* ---------- 状态 ---------- */
function setFlipped(v) {
  state.flipped = v;
  card.style.setProperty('--flip', v ? '180deg' : '0deg');
  $('#flipBtn').setAttribute('aria-label', v ? '翻回正面' : '翻过来写信');
  const editable = v && state.mode !== 'read';
  toName.setAttribute('contenteditable', editable ? 'true' : 'false');
  fromName.setAttribute('contenteditable', editable ? 'true' : 'false');
  letter.style.pointerEvents = editable ? 'auto' : 'none';
  letter.tabIndex = editable ? 0 : -1;
}
function toWriting(focus = true) {
  if (state.phase !== 'edit' || state.busy) return;
  state.phase = 'writing';
  app.dataset.phase = 'writing';
  fx.stopAmbient();
  dock.classList.add('gone');
  under.style.opacity = '0';
  under.style.pointerEvents = 'none';
  doneBtn.hidden = false;
  setFlipped(true);
  layout();
  if (focus) {
    setTimeout(() => {
      const target = letter.value.trim() || toName.textContent.trim() ? letter : toName;
      target.focus({ preventScroll: true });
      placeCaretEnd(target);
    }, 520);
  }
}
function toFront() {
  if (state.phase !== 'writing') return;
  state.phase = 'edit';
  app.dataset.phase = 'edit';
  document.activeElement?.blur?.();
  setFlipped(false);
  dock.classList.remove('gone');
  under.style.opacity = '';
  under.style.pointerEvents = '';
  doneBtn.hidden = true;
  layout();
  fx.ambient(byId(state.theme));
}
$('#doneBtn').addEventListener('click', toFront);
function placeCaretEnd(el) {
  try {
    const r = document.createRange();
    r.selectNodeContents(el);
    r.collapse(false);
    const sel = window.getSelection();
    sel.removeAllRanges(); sel.addRange(r);
  } catch { }
}

/* ---------- 写信 ---------- */
/* 字号从 12px 一路缩到 9px；行高在 CSS 里写成相对值，会跟着一起缩，
   所以缩字号真的能多放字。极端情况（比如整篇回车）再兜底截断，避免看起来被裁掉。 */
let fullWarned = false;
function fitText() {
  letter.style.fontSize = '12px';
  let size = 12;
  while (size > 9 && letter.scrollHeight > letter.clientHeight + 4) {
    size -= .5;
    letter.style.fontSize = size + 'px';
  }
  let guard = 0;
  while (letter.scrollHeight > letter.clientHeight + 1 && letter.value.length > 1 && guard++ < 400) {
    letter.value = letter.value.slice(0, -1);
  }
  return letter.scrollHeight <= letter.clientHeight + 1;
}
function letterText() { return letter.value.replace(/\s+$/, ''); }

letter.addEventListener('input', () => {
  if (letter.value.length > 300) letter.value = letter.value.slice(0, 300);
  const ok = fitText();
  if (!ok && !fullWarned) { fullWarned = true; toast('这张纸写满了', false, 2200); }
  if (ok) fullWarned = false;
});
letter.addEventListener('paste', e => {
  e.preventDefault();
  const text = (e.clipboardData || window.clipboardData).getData('text');
  document.execCommand('insertText', false, text);
});
[toName, fromName].forEach(el => {
  el.addEventListener('input', () => {
    const t = el.textContent.replace(/\n/g, ' ').slice(0, 14);
    if (t !== el.textContent) el.textContent = t;
    if (!el.textContent) el.innerHTML = '';
    el.style.maxWidth = '6.4em';
  });
  el.addEventListener('keydown', e => {
    if (e.key === 'Enter') { e.preventDefault(); (el === toName ? letter : letter).focus(); }
  });
  el.addEventListener('paste', e => {
    e.preventDefault();
    const text = (e.clipboardData || window.clipboardData).getData('text').replace(/\s+/g, ' ');
    document.execCommand('insertText', false, text);
  });
});

/* ---------- 主题 ---------- */
document.querySelectorAll('.swatch[data-theme]').forEach(btn => {
  btn.addEventListener('click', () => {
    if (state.busy) return;
    state.photo = null;
    state.theme = btn.dataset.theme;
    const own = $('#ownBtn');
    own.classList.remove('has-photo');
    own.querySelector('img')?.remove();
    paintAll();
    if (!still()) {
      const el = frontArt;
      el.animate([{ opacity: .35, transform: 'scale(1.02)' }, { opacity: 1, transform: 'scale(1)' }], { duration: 320, easing: 'ease-out' });
      if (state.phase === 'edit') fx.ambient(byId(state.theme));
    }
  });
});

$('#ownBtn').addEventListener('click', () => $('#fileInput').click());
$('#fileInput').addEventListener('change', e => {
  const f = e.target.files?.[0];
  e.target.value = '';
  if (!f) return;
  const url = URL.createObjectURL(f);
  const img = new Image();
  img.onload = () => {
    try {
      const canvas = pixelatePhoto(img);
      state.photo = { canvas };
      const own = $('#ownBtn');
      own.classList.add('has-photo');
      let thumb = own.querySelector('img');
      if (!thumb) { thumb = document.createElement('img'); own.prepend(thumb); }
      thumb.src = canvas.toDataURL('image/png');
      paintAll();
      toast('照片已经变成像素画了');
    } catch (err) {
      console.error(err);
      toast('这张照片打不开，换一张试试', true);
    } finally { URL.revokeObjectURL(url); }
  };
  img.onerror = () => { URL.revokeObjectURL(url); toast('这张照片打不开，换一张试试', true); };
  img.src = url;
});

/* ---------- 翻面 ---------- */
$('#flipBtn').addEventListener('click', () => {
  if (state.busy) return;
  if (state.flipped) toFront(); else toWriting();
});
$('#breakBtn').addEventListener('click', () => {
  if (state.busy) return;
  if (state.mode === 'read') return;
  if (!letterText()) {
    toWriting();
    toast('先写几句话');
    return;
  }
  commit();
});

/* 直接点卡片：正面→翻开写信；阅读端→打开 / 来回翻 */
card.addEventListener('click', e => {
  if (state.busy || e.target.isContentEditable) return;
  if (state.mode === 'read') {
    if (!state.opened) { openLetter(); return; }
    setFlipped(!state.flipped);
    return;
  }
  if (state.phase === 'edit') toWriting();
});

/* ---------- 撕碎 → 长树 ---------- */
function cardSnapshot() {
  const c = document.createElement('canvas');
  c.width = 300; c.height = 400;
  const ctx = c.getContext('2d');
  ctx.imageSmoothingEnabled = false;
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, 300, 400);
  ctx.drawImage(frontArt, 11, 11, 278, 378);
  return c;
}

/* 挂在树上时卡片改用一张"照片"贴图：白卡纸 + 略宽的留白 + 细内框，
   这样它看起来是挂在枝头的一张实体卡，而不是树冠上的一个洞。 */
function hangShot() {
  const W = CARD.artW, H = CARD.artH, m = 13;
  const c = document.createElement('canvas');
  c.width = W; c.height = H;
  const ctx = c.getContext('2d');
  ctx.imageSmoothingEnabled = false;
  ctx.fillStyle = '#fdfcf8';
  ctx.fillRect(0, 0, W, H);
  const aw = W - m * 2, ah = H - m * 2;
  ctx.drawImage(frontArt, m, m, aw, ah);
  // 画面边缘压一道细影，照片就"嵌"在卡纸里，不再像一扇窗
  ctx.strokeStyle = 'rgba(30,28,24,.16)';
  ctx.lineWidth = 1;
  ctx.strokeRect(m - .5, m - .5, aw + 1, ah + 1);
  ctx.strokeStyle = 'rgba(255,255,255,.55)';
  ctx.strokeRect(m - 1.5, m - 1.5, aw + 3, ah + 3);
  return 'url(' + c.toDataURL('image/png') + ')';
}

/* 把卡片缩小、挂到树冠上沿 */
function hangCard(factor) {
  const cur = parseFloat(getComputedStyle(app).getPropertyValue('--s')) || 1;
  const s = Math.max(.36, cur * factor);
  app.style.setProperty('--s', s.toFixed(3));
  cardBox.style.setProperty('--hang-shot', hangShot());
  const h = 400 * s;
  const apex = fx.scene ? fx.scene.baseY - fx.scene.H : window.innerHeight * .34;
  const top = apex + (fx.scene ? fx.scene.H * .32 : window.innerHeight * .18);
  cardBox.style.top = ((top + h / 2) / window.innerHeight * 100).toFixed(2) + '%';
}

async function commit() {
  state.busy = true;
  state.phase = 'tree';
  app.dataset.phase = 'tree';
  dock.classList.add('gone');
  under.style.opacity = '0';
  under.style.pointerEvents = 'none';
  sharePanel.hidden = true;
  hint.hidden = true;
  fx.stopAmbient();

  const rect = $('#cardBox').getBoundingClientRect();
  const scale = rect.width / 300;
  const shot = cardSnapshot();

  card.style.transition = 'none';
  card.style.opacity = '0';
  await fx.shred({ rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height, scale }, source: shot, theme: byId(state.theme), seed: Date.now() % 9999 });
  await fx.grow({ theme: byId(state.theme), seed: Date.now() % 9973, baseX: rect.x + rect.width / 2, baseY: window.innerHeight * .92 });

  // 让卡片小一点，挂回枝头
  hangCard(.42);
  card.style.transition = '';
  card.style.opacity = '1';
  setFlipped(false);
  cardBox.classList.add('hanging');
  // 落枝的一下：先大一点、落到枝头再回弹
  cardBox.classList.add('dropping');
  setTimeout(() => cardBox.classList.remove('dropping'), 950);

  state.busy = false;
  state.phase = 'done';
  app.dataset.phase = 'done';
  showShare();
}

function showShare() {
  sharePanel.hidden = false;
  shareUrl.hidden = true;
  shareNote.textContent = '这封信长成一棵树了，把链接发给朋友吧';
  $('#copyBtn').textContent = '分享';
  hint.hidden = true;
}

/* 照片写进链接前重新编码：像素画用 PNG 通常更小，
   但抖动噪点多的图 JPEG 会短很多，两种都试一下取短的。 */
function encodePhoto(canvas) {
  try {
    const png = canvas.toDataURL('image/png');
    const jpg = canvas.toDataURL('image/jpeg', .86);
    return jpg.length < png.length ? jpg : png;
  } catch { return canvas.toDataURL('image/png'); }
}

function makeLink() {
  const payload = {
    v: 1,
    t: state.theme,
    to: toName.textContent.trim(),
    from: fromName.textContent.trim(),
    m: letterText(),
    p: state.photo ? encodePhoto(state.photo.canvas) : '',
  };
  return location.origin + location.pathname + '#l=' + b64encode(JSON.stringify(payload));
}

$('#copyBtn').addEventListener('click', async () => {
  const url = makeLink();
  shareUrl.value = url;
  shareUrl.hidden = false;

  if (navigator.share && matchMedia('(pointer:coarse)').matches) {
    try {
      await navigator.share({ title: '见信如树', text: '给你写了一封信，长在树上。', url });
      toast('已经分享出去了');
      $('#copyBtn').textContent = '再分享一次';
      pop($('#copyBtn'));
      shareNote.textContent = '已经分享出去了。对方打开时，树会重新长一遍。';
      return;
    } catch (err) {
      // 用户在系统面板里点了取消：不偷偷复制，也不弹"已复制"
      if (err && err.name === 'AbortError') {
        shareNote.textContent = '取消了分享。链接就在下面，也可以自己复制。';
        return;
      }
    }
  }

  let ok = false;
  try { await navigator.clipboard.writeText(url); ok = true; }
  catch {
    try { shareUrl.focus(); shareUrl.select(); ok = document.execCommand('copy'); }
    catch { ok = false; }
  }
  if (ok) {
    toast('链接已复制，发给朋友吧');
    $('#copyBtn').textContent = '已复制';
    pop($('#copyBtn'));
    shareNote.textContent = '链接已复制。对方打开时，树会重新长一遍。';
  } else {
    toast('没复制成功，手动全选下面的链接吧', true);
    shareUrl.focus(); shareUrl.select();
  }
});

$('#againBtn').addEventListener('click', () => {
  if (state.busy) return;
  fx.clear();
  letter.value = '';
  toName.textContent = ''; fromName.textContent = '';
  state.photo = null;
  state.theme = 'leaves';
  paintAll();
  sharePanel.hidden = true;
  cardBox.classList.remove('hanging');
  cardBox.style.top = '';
  app.dataset.phase = 'edit';
  state.phase = 'edit';
  state.busy = false;
  setFlipped(false);
  dock.classList.remove('gone');
  under.style.opacity = '';
  under.style.pointerEvents = '';
  layout();
  window.scrollTo(0, 0);
  fx.ambient(byId(state.theme));
});

/* ---------- 阅读端 ---------- */
function readPayload() {
  const m = location.hash.match(/#l=(.+)$/);
  if (!m) return { kind: 'none' };
  try {
    const data = JSON.parse(b64decode(decodeURIComponent(m[1])));
    if (!data || typeof data.m !== 'string' || !data.m.trim()) return { kind: 'bad' };
    return { kind: 'ok', data };
  } catch { return { kind: 'bad' }; }
}

/* 链接被聊天软件截断、或者复制时少了一截：别让人对着空白页发呆 */
function showBroken() {
  state.mode = 'broken';
  app.dataset.mode = 'broken';
  app.dataset.phase = 'broken';
  cardBox.style.display = 'none';
  dock.hidden = true;
  under.hidden = true;
  $('#aboutBtn').hidden = true;
  document.querySelector('.wordmark').hidden = true;
  $('#broken').hidden = false;
}

async function bootReader(data) {
  state.mode = 'read';
  app.dataset.mode = 'read';
  app.dataset.phase = 'read';
  state.theme = byId(data.t).id;
  state.payload = data;
  $('#aboutBtn').hidden = true;
  dock.hidden = true;
  under.hidden = true;
  sharePanel.hidden = true;
  card.classList.add('gone');
  card.style.opacity = '0';

  if (data.p) {
    const img = new Image();
    img.src = data.p;
    await new Promise(r => { img.onload = r; img.onerror = r; });
    if (img.width) state.photo = { canvas: pixelatePhoto(img) };
  }
  paintAll();

  // 收信人 / 署名留空时不要露出"名字""你的名字"这种占位符
  const to = (data.to || '').trim();
  const from = (data.from || '').trim();
  toName.textContent = to || '朋友';
  fromName.textContent = from;
  const sign = document.querySelector('.writing .sign');
  if (sign) sign.hidden = !from;
  letter.value = data.m;
  fitText();
  setFlipped(false);
  letter.style.pointerEvents = 'none';
  toName.setAttribute('contenteditable', 'false');
  fromName.setAttribute('contenteditable', 'false');

  await growReader();
}

async function growReader() {
  card.classList.add('gone');
  card.style.opacity = '0';
  readDock.hidden = true;
  hint.hidden = true;
  state.opened = false;
  fx.stopAmbient();
  const th = byId(state.theme);
  // 横屏时卡片被摆在偏左的位置，树也要跟着挪，否则树在中间、卡片在左边
  const landscape = window.innerWidth > window.innerHeight && window.innerHeight < 560;
  const bx = landscape ? window.innerWidth * .32 : window.innerWidth / 2;
  await fx.grow({ theme: th, seed: 4242 + th.id.length * 17, baseX: bx, baseY: window.innerHeight * .93 });
  card.classList.remove('gone');
  cardBox.classList.add('hanging');
  hangCard(.46);
  card.style.opacity = '1';
  setFlipped(false);
  cardBox.classList.add('dropping');
  setTimeout(() => cardBox.classList.remove('dropping'), 950);
  hint.textContent = '点一下那张卡片，打开这封信';
  hint.hidden = false;
}

function openLetter() {
  if (state.opened) return;
  state.opened = true;
  hint.hidden = true;
  fx.clear();
  cardBox.classList.remove('hanging');
  cardBox.style.top = '';
  layout();
  // 从枝头摘下来：先轻轻抬起、摆正，再翻到正面
  if (!still()) {
    cardBox.classList.add('lifting');
    setTimeout(() => cardBox.classList.remove('lifting'), 900);
  }
  if (still()) { setFlipped(true); readDock.hidden = false; return; }
  setTimeout(() => setFlipped(true), 260);
  setTimeout(() => { readDock.hidden = false; }, 900);
}

$('#regrowBtn').addEventListener('click', () => {
  if (state.busy) return;
  readDock.hidden = true;
  openLetter._skip = true;
  state.opened = false;
  card.classList.add('gone');
  card.style.opacity = '0';
  layout();
  setTimeout(growReader, 120);
});

/* ---------- 其它 ---------- */
$('#aboutBtn').addEventListener('click', () => $('#help').showModal());
$('#helpClose').addEventListener('click', () => $('#help').close());
$('#help').addEventListener('click', e => { if (e.target.id === 'help') $('#help').close(); });

/* 指针倾斜 */
let tiltRAF = 0;
window.addEventListener('pointermove', e => {
  if (e.pointerType !== 'mouse' || still()) return;
  const nx = (e.clientX / window.innerWidth - .5) * 2;
  const ny = (e.clientY / window.innerHeight - .5) * 2;
  cancelAnimationFrame(tiltRAF);
  tiltRAF = requestAnimationFrame(() => {
    card.style.setProperty('--tx', (-ny * 2.4).toFixed(2) + 'deg');
    card.style.setProperty('--ty', (nx * 3).toFixed(2) + 'deg');
    // 背景的柔光跟着手走一点点，纸片和光之间就有了距离
    const root = document.documentElement.style;
    root.setProperty('--px', nx.toFixed(3));
    root.setProperty('--py', ny.toFixed(3));
  });
});
window.addEventListener('pointerleave', () => {
  card.style.setProperty('--tx', '0deg');
  card.style.setProperty('--ty', '0deg');
  document.documentElement.style.setProperty('--px', '0');
  document.documentElement.style.setProperty('--py', '0');
});

window.addEventListener('resize', () => {
  layout(); fx.resize();
  if (cardBox.classList.contains('hanging')) hangCard(state.mode === 'read' ? .46 : .42);
});
window.visualViewport?.addEventListener('resize', () => { layout(); });

/* 启动 */
(async function boot() {
  // 二次打开走本地缓存，字体（几百 KB）不用再下一次
  if ('serviceWorker' in navigator && location.protocol === 'https:') {
    navigator.serviceWorker.register('./sw.js').catch(() => { });
  }
  try { await document.fonts.load('12px "Fusion Pixel"'); } catch { }
  paintThumbs();
  paintAll();
  layout();

  const res = readPayload();
  if (res.kind === 'ok') { await bootReader(res.data); return; }
  if (res.kind === 'bad') { showBroken(); return; }

  letter.value = '';
  fitText();
  setFlipped(false);
  app.dataset.phase = 'edit';
  // 封面静下来的时候，背景里有几片叶子在慢慢往下飘
  fx.ambient(byId(state.theme));
})();
