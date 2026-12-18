import { THEMES, CARD, byId, paintCover, paintSwatch, paintPaper, pixelatePhoto } from './art.js?v=30';
import { Fx } from './tree.js?v=30';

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
const shareOpts = $('#shareOpts');
const shareLink = $('#shareLink');
const lockPanel = $('#lockPanel');
const lockPass = $('#lockPass');
const lockErr = $('#lockErr');
const shareUrl = $('#shareUrl');
const shareNote = $('#shareNote');
const dock = $('#dock');
const under = $('#under');
const hint = $('#hint');
const readDock = $('#readDock');
const doneBtn = $('#doneBtn');
const fx = new Fx($("#fx"), $("#fx2"));
// 旧数据或损坏链接里的未知主题统一回退到 leaves，不让整棵树渲染中断
const themeOf = id => byId(id) || byId('leaves');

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
  expires: '30d',      // 短链有效期
  maxViews: 0,         // 0 = 不限次数，其余为允许打开的次数（1 / 3 / 5）
  remote: null,        // { id, key, manage, locked }
  sealed: null,        // 加密信件的密文包
  meta: null,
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

/* 链接里存的照片通常已经是 120×160 的像素画。
   再走一遍 pixelatePhoto 会把抖动和暗角叠第二次，所以尺寸对就直接贴。 */
function photoFromImage(img) {
  if (img.width === CARD.artW && img.height === CARD.artH) {
    const c = document.createElement('canvas');
    c.width = CARD.artW; c.height = CARD.artH;
    const ctx = c.getContext('2d');
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(img, 0, 0);
    return c;
  }
  return pixelatePhoto(img);
}

/* 手机照片常带 EXIF 方向：优先用 createImageBitmap 按 from-image 摆正，
   老浏览器没有该能力时退回普通 Image（部分浏览器会自行按 EXIF 处理）。 */
function loadImageUrl(url) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('image load failed'));
    img.src = url;
  });
}

async function decodeUploadImage(file, url) {
  if (typeof createImageBitmap === 'function') {
    try {
      return await createImageBitmap(file, { imageOrientation: 'from-image' });
    } catch { }
  }
  return loadImageUrl(url);
}

/* ---------- 状态 ---------- */
function setFlipped(v) {
  state.flipped = v;
  card.style.setProperty('--flip', v ? '180deg' : '0deg');
  $('#flipBtn').setAttribute('aria-label', v ? '翻回正面' : '翻过来写信');
  const editable = v && state.mode !== 'read';
  toName.setAttribute('contenteditable', editable ? 'true' : 'false');
  fromName.setAttribute('contenteditable', editable ? 'true' : 'false');
  letter.style.pointerEvents = editable || letter.classList.contains('is-scroll') ? 'auto' : 'none';
  letter.tabIndex = editable ? 0 : -1;
  if (state.mode === 'read') syncCardA11y();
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
  if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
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
function fitText(opts) {
  // 写信时可以截断兜底；阅读端绝不能改原正文，超长就让它滚
  const trim = !opts || opts.trim !== false;
  letter.style.fontSize = '12px';
  let size = 12;
  while (size > 9 && letter.scrollHeight > letter.clientHeight + 4) {
    size -= .5;
    letter.style.fontSize = size + 'px';
  }
  if (trim) {
    let guard = 0;
    while (letter.scrollHeight > letter.clientHeight + 1 && letter.value.length > 1 && guard++ < 400) {
      letter.value = letter.value.slice(0, -1);
    }
  }
  const over = letter.scrollHeight > letter.clientHeight + 1;
  letter.classList.toggle('is-scroll', !trim && over);
  return !over;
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
    const im = own.querySelector('img');
    if (im) im.remove();
    paintAll();
    if (!still()) {
      const el = frontArt;
      el.animate([{ opacity: .35, transform: 'scale(1.02)' }, { opacity: 1, transform: 'scale(1)' }], { duration: 320, easing: 'ease-out' });
      if (state.phase === 'edit') fx.ambient(byId(state.theme));
    }
  });
});

$('#ownBtn').addEventListener('click', () => $('#fileInput').click());
$('#fileInput').addEventListener('change', async e => {
  const fl = e.target.files;
  const f = fl && fl[0];
  e.target.value = '';
  if (!f) return;
  const url = URL.createObjectURL(f);
  let src = null;
  try {
    src = await decodeUploadImage(f, url);
    const canvas = pixelatePhoto(src);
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
  } finally {
    if (src && typeof src.close === 'function') src.close();
    URL.revokeObjectURL(url);
  }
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
// 阅读端卡片可聚焦，Enter / 空格等同点击（鼠标、键盘、读屏都能打开信）
card.addEventListener('keydown', e => {
  if (e.target !== card) return;
  if (e.key !== 'Enter' && e.key !== ' ') return;
  e.preventDefault();
  card.click();
});
function syncCardA11y() {
  if (state.mode !== 'read') return;
  card.setAttribute('tabindex', '0');
  card.setAttribute('role', 'button');
  card.setAttribute('aria-label', !state.opened ? '打开这封信' : (state.flipped ? '翻回封面' : '查看信的内容'));
}
function clearCardA11y() {
  card.removeAttribute('tabindex');
  card.removeAttribute('role');
  card.removeAttribute('aria-label');
}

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
  // 卡片落进碎纸机、碎成像素、堆成小丘、从丘里长成树
  await fx.shred({ rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height }, source: shot, theme: byId(state.theme), seed: Date.now() % 9999 });
  await fx.grow({ theme: byId(state.theme), seed: Date.now() % 9973, photo: state.photo ? state.photo.canvas : null, fromHeap: true });

  // 树长成了：风会吹散一部分叶子（Fx 里自动开始）；分享面板先出来，卡片稍后落回枝头
  state.busy = false;
  state.phase = 'done';
  app.dataset.phase = 'done';
  showShare();

  clearTimeout(commit._hangTimer);
  commit._hangTimer = setTimeout(() => {
    if (state.phase !== 'done' || !fx.scene) return;
    hangCard(.42);
    card.style.transition = '';
    card.style.opacity = '1';
    setFlipped(false);
    cardBox.classList.add('hanging');
    // 落枝的一下：先大一点、落到枝头再回弹
    cardBox.classList.add('dropping');
    setTimeout(() => cardBox.classList.remove('dropping'), 950);
  }, 620);
}

function showShare() {
  sharePanel.hidden = false;
  shareOpts.hidden = false;
  shareLink.hidden = true;
  shareUrl.value = '';
  $('#copyBtn').disabled = false;
  $('#revokeBtn').disabled = false;
  $('#makeLinkBtn').disabled = false;
  $('#makeLinkBtn').textContent = '生成链接';
  shareNote.textContent = '这封信长成一棵树了，选个有效期再生成链接';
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

function payloadData() {
  return {
    v: 1,
    t: state.theme,
    to: toName.textContent.trim(),
    from: fromName.textContent.trim(),
    m: letterText(),
    p: state.photo ? encodePhoto(state.photo.canvas) : '',
  };
}
function makeLink() {
  return location.origin + location.pathname + '#l=' + b64encode(JSON.stringify(payloadData()));
}

/* ---------- 加密：密码只在本机派生密钥，服务器拿到的只有密文 ---------- */
const encoder = new TextEncoder();
function b64u(buf) {
  const u8 = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let bin = '';
  for (let i = 0; i < u8.length; i += 0x8000) {
    bin += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000));
  }
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function unb64u(str) {
  const bin = atob(str.replace(/-/g, '+').replace(/_/g, '/'));
  const u8 = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
  return u8;
}
async function deriveKey(pass, salt) {
  const base = await crypto.subtle.importKey('raw', encoder.encode(pass), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt, iterations: 180000, hash: 'SHA-256' },
    base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']
  );
}
async function encryptPayload(text, pass) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveKey(pass, salt);
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, encoder.encode(text));
  return { v: 1, enc: 1, s: b64u(salt), i: b64u(iv), d: b64u(ct) };
}
async function decryptPayload(sealed, pass) {
  const key = await deriveKey(pass, unb64u(sealed.s));
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64u(sealed.i) }, key, unb64u(sealed.d));
  return new TextDecoder().decode(pt);
}

async function postJSON(url, body, ms = 8000) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), ms);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: ac.signal,
    });
    let data = null;
    try { data = await res.json(); } catch { }
    return { ok: res.ok, status: res.status, data };
  } finally { clearTimeout(timer); }
}

document.querySelectorAll('#sharePanel .chip[data-exp]').forEach(chip => {
  chip.addEventListener('click', () => {
    document.querySelectorAll('#sharePanel .chip[data-exp]').forEach(c => {
      const on = c === chip;
      c.classList.toggle('is-on', on);
      c.setAttribute('aria-pressed', String(on));
    });
    state.expires = chip.dataset.exp;
  });
});

document.querySelectorAll('#sharePanel .chip[data-views]').forEach(chip => {
  chip.addEventListener('click', () => {
    document.querySelectorAll('#sharePanel .chip[data-views]').forEach(c => {
      const on = c === chip;
      c.classList.toggle('is-on', on);
      c.setAttribute('aria-pressed', String(on));
    });
    state.maxViews = Number(chip.dataset.views) || 0;
  });
});

function showLink(url, manage, locked, fallback) {
  shareOpts.hidden = true;
  shareLink.hidden = false;
  shareUrl.value = url;
  const mbtn = $('#manageBtn');
  mbtn.hidden = !manage;
  if (manage) mbtn.dataset.url = manage;
  $('#revokeBtn').hidden = !(state.remote && state.remote.key);
  $('#revokeBtn').disabled = false;
  $('#copyBtn').disabled = false;
  $('#copyBtn').textContent = '复制链接';
  shareNote.textContent = fallback
    ? (state.maxViews
      ? '网络没接通，先用长链接分享；这次没法限制打开次数'
      : '网络没接通，先用长链接分享（内容都写在链接里）')
    : locked
      ? '链接好了，密码记得另外发给他'
      : state.maxViews === 1
        ? '链接好了；这封信只能被打开一次'
        : state.maxViews
          ? '链接好了；这封信最多能被打开 ' + state.maxViews + ' 次'
          : '链接好了，发给朋友吧';
}

$('#makeLinkBtn').addEventListener('click', async () => {
  if (state.busy) return;
  const btn = $('#makeLinkBtn');
  const pass = $('#sharePass').value.trim();
  btn.disabled = true;
  btn.textContent = pass ? '正在加密…' : '正在生成…';
  try {
    let body;
    const extra = state.maxViews ? { maxViews: state.maxViews } : {};
    if (pass) {
      const sealed = await encryptPayload(JSON.stringify(payloadData()), pass);
      body = { payload: JSON.stringify(sealed), enc: 1, expires: state.expires, theme: state.theme, ...extra };
    } else {
      body = { payload: JSON.stringify(payloadData()), enc: 0, expires: state.expires, theme: state.theme, ...extra };
    }
    const r = await postJSON('/api/letters', body);
    if (!r.ok || !r.data || !r.data.id) {
      const e = new Error((r.data && r.data.error) || 'failed');
      e.status = r.status;
      throw e;
    }
    state.remote = { id: r.data.id, key: r.data.key, manage: r.data.manage, locked: !!pass, maxViews: state.maxViews };
    showLink(r.data.url, r.data.manage, !!pass);
  } catch (err) {
    const status = err && err.status;
    const again = () => {
      btn.disabled = false;
      btn.textContent = '生成链接';
    };
    if (pass) {
      // 加密只能配短链：退成长链接就等于把密码丢了，宁可让用户重试
      toast('加了密码的链接要联网生成，检查网络后再试', true, 3000);
      again();
      return;
    }
    if (status === 429) { toast('今天写得有点多，过一会儿再试', true, 3000); again(); return; }
    if (status === 413) { toast('这封信太大了，换一张小一点的照片试试', true, 3000); again(); return; }
    if (status >= 400 && status < 500) { toast('这封信的参数有点问题，刷新页面再试一次', true, 3000); again(); return; }
    // 只有网络断了、或者服务端出错，才退回把信写进链接的长链接
    state.remote = null;
    showLink(makeLink(), null, false, true);
  }
});

$('#copyBtn').addEventListener('click', async () => {
  const url = shareUrl.value;
  if (!url) return;

  if (navigator.share && matchMedia('(pointer:coarse)').matches) {
    try {
      await navigator.share({ title: '见信如树', text: '给你写了一封信，长在树上。', url });
      toast('已经分享出去了');
      $('#copyBtn').textContent = '再分享一次';
      pop($('#copyBtn'));
      shareNote.textContent = '已经分享出去了。对方打开时，树会重新长一遍。';
      return;
    } catch (err) {
      if (err && err.name === 'AbortError') {
        shareNote.textContent = '取消了分享。链接就在上面，也可以自己复制。';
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
    toast('没复制成功，手动全选上面的链接吧', true);
    shareUrl.focus(); shareUrl.select();
  }
});

$('#revokeBtn').addEventListener('click', async () => {
  const r = state.remote;
  if (!r || !r.key) return;
  if (!confirm('撤回后这个链接就打不开了，确定吗？')) return;
  $('#revokeBtn').disabled = true;
  const res = await postJSON('/api/letters/' + r.id + '/revoke', { key: r.key });
  if (res.ok) {
    shareNote.textContent = '已撤回，这个链接现在打不开了';
    $('#copyBtn').disabled = true;
    toast('已撤回');
  } else {
    $('#revokeBtn').disabled = false;
    toast('撤回没成功，稍后再试', true);
  }
});

$('#manageBtn').addEventListener('click', async () => {
  const url = $('#manageBtn').dataset.url;
  if (!url) return;
  try { await navigator.clipboard.writeText(url); toast('管理链接已复制，存好可以用它撤回'); }
  catch { toast('复制失败，长按选中管理链接吧', true); }
});

/* 从分享面板回到编辑：保留照片、主题、姓名和正文，不重新播撕纸/长树动画 */
function backToEdit() {
  if (state.busy) return;
  if (state.remote && !shareLink.hidden) {
    if (!confirm('返回修改后，已经生成的链接仍然能打开旧内容，不会跟着更新。确定返回吗？')) return;
  }
  state.busy = true;
  clearTimeout(commit._hangTimer);
  state.remote = null;
  state.sealed = null;
  state.opened = false;
  sharePanel.hidden = true;
  shareOpts.hidden = false;
  shareLink.hidden = true;
  shareUrl.value = '';
  readDock.hidden = true;
  fx.clear();
  cardBox.classList.remove('hanging', 'dropping', 'lifting');
  cardBox.style.top = '';
  cardBox.style.removeProperty('--hang-shot');
  card.style.transition = '';
  card.style.opacity = '1';
  card.classList.remove('gone');
  app.dataset.mode = 'compose';
  app.dataset.phase = 'edit';
  state.mode = 'compose';
  state.phase = 'edit';
  state.busy = false;
  state.flipped = false;
  clearCardA11y();
  setFlipped(false);
  dock.classList.remove('gone');
  under.style.opacity = '';
  under.style.pointerEvents = '';
  doneBtn.hidden = true;
  layout();
  toWriting(true);
}
$('#editBtn').addEventListener('click', backToEdit);
$('#editBtn2').addEventListener('click', backToEdit);

function resetCompose() {
  if (state.busy) return;
  clearTimeout(commit._hangTimer);
  fx.clear();
  letter.value = '';
  toName.textContent = ''; fromName.textContent = '';
  state.photo = null;
  state.theme = 'leaves';
  state.remote = null;
  state.sealed = null;
  paintAll();
  sharePanel.hidden = true;
  sharePanel.classList.remove('revoked');
  shareOpts.hidden = false;
  shareLink.hidden = true;
  $('#sharePass').value = '';
  document.querySelectorAll('#sharePanel .chip[data-exp]').forEach(c => {
    const on = c.dataset.exp === '30d';
    c.classList.toggle('is-on', on);
    c.setAttribute('aria-pressed', String(on));
  });
  document.querySelectorAll('#sharePanel .chip[data-views]').forEach(c => {
    const on = c.dataset.views === '0';
    c.classList.toggle('is-on', on);
    c.setAttribute('aria-pressed', String(on));
  });
  state.expires = '30d';
  state.maxViews = 0;
  cardBox.classList.remove('hanging');
  cardBox.style.top = '';
  app.dataset.phase = 'edit';
  state.phase = 'edit';
  state.busy = false;
  clearCardA11y();
  setFlipped(false);
  dock.classList.remove('gone');
  under.style.opacity = '';
  under.style.pointerEvents = '';
  layout();
  window.scrollTo(0, 0);
  fx.ambient(byId(state.theme));
}
$('#againBtn').addEventListener('click', resetCompose);
$('#againBtn2').addEventListener('click', resetCompose);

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

/* 各种"打不开"都收在这里，别让人对着空白页发呆 */
const GONE = {
  missing: ['这封信没能打开', '链接可能不完整，或者这封信已经不在了。'],
  revoked: ['这封信被撤回了', '写信的人把链接收回去了，现在打不开了。'],
  expired: ['这封信过期了', '它只保留到写信人设定的时间。'],
  limit: ['这封信已经看过了', '写信人设置的打开次数已经用完。'],
  offline: ['网络没接通', '检查一下网络，再刷新一次试试。'],
  old: ['浏览器有点旧', '这封信在你的浏览器里解密，请换新版 Chrome 或 Safari 打开。'],
};

function showGone(kind) {
  const [title, note] = GONE[kind] || GONE.missing;
  state.mode = 'broken';
  app.dataset.mode = 'broken';
  app.dataset.phase = 'broken';
  clearCardA11y();
  cardBox.style.display = 'none';
  dock.hidden = true;
  under.hidden = true;
  sharePanel.hidden = true;
  lockPanel.hidden = true;
  $('#aboutBtn').hidden = true;
  document.querySelector('.wordmark').hidden = true;
  const box = $('#broken');
  box.querySelector('.broken-title').textContent = title;
  box.querySelector('.broken-note').textContent = note;
  box.hidden = false;
}

function showBroken() {
  showGone('missing');
  $('#broken').querySelector('.broken-note').textContent =
    '链接可能被聊天软件截断，或者复制的时候少了一截。可以让对方重发一次，也可以自己写一封。';
}

/* ---------- 短链阅读：/s/xxxx ---------- */
function shortId() {
  const m = location.pathname.match(/\/s\/([a-z0-9]{6,16})\/?$/);
  return m ? m[1] : null;
}

async function gunzipText(buf) {
  if (typeof DecompressionStream !== 'function') throw new Error('no DecompressionStream');
  const stream = new Blob([buf]).stream().pipeThrough(new DecompressionStream('gzip'));
  return new Response(stream).text();
}

async function bootShort(id) {
  state.mode = 'read';
  app.dataset.mode = 'read';
  app.dataset.phase = 'read';
  clearCardA11y();
  dock.hidden = true;
  under.hidden = true;
  sharePanel.hidden = true;

  let res;
  try { res = await fetch('/api/letters/' + id, { cache: 'no-store' }); }
  catch { return showGone('offline'); }

  if (!res.ok) {
    let err = {};
    try { err = await res.json(); } catch { }
    return showGone(err.error || 'missing');
  }

  let meta = {};
  try { meta = JSON.parse(decodeURIComponent(res.headers.get('x-letter-meta') || '%7B%7D')); } catch { }
  state.meta = meta;
  state.theme = themeOf(meta && meta.t).id;
  $('#aboutBtn').hidden = true;

  if (meta.x) {
    // 上锁的信：封面留着，像一只还没拆开的信封，锁面板压在它上面
    try {
      state.sealed = JSON.parse(await gunzipText(await res.arrayBuffer()));
    } catch { return showGone('old'); }
    paintAll();
    showLock();
    return;
  }

  card.classList.add('gone');
  card.style.opacity = '0';

  try {
    const data = JSON.parse(await gunzipText(await res.arrayBuffer()));
    await bootReader(data);
  } catch {
    showGone('old');
  }
}

function showLock() {
  lockPanel.hidden = false;
  lockErr.hidden = true;
  lockPass.value = '';
  setTimeout(() => { try { lockPass.focus({ preventScroll: true }); } catch { } }, 220);
}

let unlocking = false;
async function unlock() {
  if (unlocking || !state.sealed) return;
  const pass = lockPass.value.trim();
  if (!pass) { lockPass.focus(); return; }
  if (!window.crypto || !crypto.subtle) { showGone('old'); return; }

  unlocking = true;
  const btn = $('#unlockBtn');
  btn.disabled = true;
  btn.textContent = '正在打开…';
  try {
    const data = JSON.parse(await decryptPayload(state.sealed, pass));
    lockPanel.hidden = true;
    await bootReader(data);
  } catch {
    lockErr.hidden = false;
    lockPanel.classList.remove('shake');
    void lockPanel.offsetWidth;
    lockPanel.classList.add('shake');
    lockPass.select();
  } finally {
    unlocking = false;
    btn.disabled = false;
    btn.textContent = '打开';
  }
}
$('#unlockBtn').addEventListener('click', unlock);
lockPass.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); unlock(); } });

async function bootReader(data) {
  state.mode = 'read';
  app.dataset.mode = 'read';
  app.dataset.phase = 'read';
  state.theme = themeOf(data && data.t).id;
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
    if (img.width) state.photo = { canvas: photoFromImage(img) };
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
  fitText({ trim: false });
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
  syncCardA11y();
  fx.stopAmbient();
  const th = byId(state.theme);
  // 横屏时卡片被摆在偏左的位置，树也要跟着挪，否则树在中间、卡片在左边
  const landscape = window.innerWidth > window.innerHeight && window.innerHeight < 560;
  const bx = landscape ? window.innerWidth * .32 : window.innerWidth / 2;
  await fx.grow({ theme: th, seed: 4242 + th.id.length * 17, baseX: bx, baseY: window.innerHeight * .93, photo: state.photo ? state.photo.canvas : null });
  card.classList.remove('gone');
  cardBox.classList.add('hanging');
  hangCard(.46);
  card.style.opacity = '1';
  setFlipped(false);
  cardBox.classList.add('dropping');
  setTimeout(() => cardBox.classList.remove('dropping'), 950);
  hint.textContent = '点一下那张卡片，打开这封信';
  hint.hidden = false;
  reportOpened();
}

/* 短链才算一次打开：长链接没有服务端记录。
   "再长一次"不会再算，刷新页面才会。 */
let openedReported = false;
async function reportOpened() {
  if (openedReported) return;
  const id = shortId();
  if (!id) return;
  openedReported = true;
  try { await fetch('/api/letters/' + id + '/opened', { method: 'POST', cache: 'no-store' }); }
  catch { }
}

function openLetter() {
  if (state.opened) return;
  state.opened = true;
  syncCardA11y();
  hint.hidden = true;
  // 阅读端不裁字，超长的信要让人知道还能往下滑
  if (letter.classList.contains('is-scroll')) {
    setTimeout(() => toast('这封信有点长，可以在纸面上下滑动', false, 3200), 1200);
  }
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
if (window.visualViewport) window.visualViewport.addEventListener('resize', () => { layout(); });

/* 启动 */
function markBooted() {
  document.documentElement.dataset.booted = '1';
  const box = document.getElementById('bootFail');
  if (box) box.hidden = true;
  try { sessionStorage.removeItem('shuxin-boot-retry'); } catch { }
}

(async function boot() {
  // 二次打开走本地缓存，字体（几百 KB）不用再下一次
  if ('serviceWorker' in navigator && location.protocol === 'https:') {
    navigator.serviceWorker.register('./sw.js', { updateViaCache: 'none' }).then(r => r.update()).catch(() => { });
  }
  try { await document.fonts.load('12px "Fusion Pixel"'); } catch { }
  paintThumbs();
  paintAll();
  layout();
  markBooted();

  const sid = shortId();
  if (sid) { await bootShort(sid); return; }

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
