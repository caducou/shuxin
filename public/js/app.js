import { CARD, byId, paintCover, paintSwatch, paintPaper, pixelatePhoto } from './art.js?v=88';
import { t } from './i18n.js?v=88';
import { toast, pop, setStagger, replay } from './ui.js?v=88';
import { createTelemetry } from './telemetry.js?v=88';
import { createTurnstileVerifier } from './turnstile.js?v=88';
import { makeQrSvg, makeQrMatrix } from './qr.js?v=88';
import { renderShareCard } from './sharecard.js?v=88';
import { letterBox, boxStatus, manageKeyOf, buildBoxBackup } from './box.js?v=88';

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
const verifyPanel = $('#verifyPanel');
const verifyTitle = $('#verifyTitle');
const turnstileSlot = $('#turnstileSlot');
const verifyOk = $('#verifyOk');
const verifyErr = $('#verifyErr');
const verifyCancelBtn = $('#verifyCancelBtn');
const verifyRetryBtn = $('#verifyRetryBtn');
const verifyFallbackBtn = $('#verifyFallbackBtn');
const verifyHint = $('#verifyHint');
const shareUrl = $('#shareUrl');
const shareNote = $('#shareNote');
const dock = $('#dock');
const under = $('#under');
const hint = $('#hint');
const readOpening = $('#readOpening');
const readDock = $('#readDock');
const doneBtn = $('#doneBtn');
const toCount = $('#toCount');
const fromCount = $('#fromCount');
const letterCount = $('#letterCount');
const linkMeta = $('#linkMeta');
const preLinkMeta = $('#preLinkMeta');
const passEntry = $('#passEntry');
const passBox = $('#passBox');
const passToggle = $('#passToggle');
const expHint = $('#expHint');
const viewsHint = $('#viewsHint');
const linkSummary = $('#linkSummary');
const flipHint = $('#flipHint');
const flipLabel = $('#flipLabel');
const shareClose = $('#shareClose');
const reopenShare = $('#reopenShare');
const manageBox = $('#manageBox');
const qrSave = $('#qrSave');
const breakBtn = $('#breakBtn');

/* ---------- 客户端错误聚合与遥测（实现见 telemetry.js） ---------- */
const { reportClientError } = createTelemetry({ toast });

/* ---------- 树形动画按需加载（tree.js 不阻塞首屏） ----------
   封面阶段只用 art.js 画卡片与背景；首次交互或空闲时再加载 tree.js，
   撕纸/长树会 await ensureFx()，加载失败时记录错误并按原有失败提示处理。 */
const clamp = (v, a = 0, b = 1) => v < a ? a : v > b ? b : v;
const lerp = (a, b, t) => a + (b - a) * t;
let fxReal = null;
let fxLoading = null;
const fxQueue = [];
function ensureFx() {
  if (fxReal) return Promise.resolve(fxReal);
  if (!fxLoading) {
    fxLoading = import('./tree.js?v=88').then(mod => {
      fxReal = new mod.Fx($('#fx'), $('#fx2'));
      const q = fxQueue.splice(0);
      for (const [name, args] of q) {
        try { if (typeof fxReal[name] === 'function') fxReal[name](...args); } catch { /* ignore */ }
      }
      return fxReal;
    }).catch(err => {
      fxLoading = null;
      reportClientError('fx_load_failed');
      throw err;
    });
  }
  return fxLoading;
}
const fx = new Proxy({}, {
  get(_, prop) {
    if (prop === 'scene') return fxReal ? fxReal.scene : null;
    if (fxReal && typeof fxReal[prop] === 'function') return fxReal[prop].bind(fxReal);
    return (...args) => {
      if (fxReal) return fxReal[prop](...args);
      if (prop === 'grow' || prop === 'shred') return ensureFx().then(m => m[prop](...args));
      fxQueue.push([prop, args]);
      return undefined;
    };
  },
});
function scheduleTreeLoad() {
  let kicked = false;
  const kick = () => { if (kicked) return; kicked = true; ensureFx().catch(() => { /* ignore */ }); };
  window.addEventListener('pointerdown', kick, { once: true, passive: true });
  window.addEventListener('keydown', kick, { once: true });
  window.addEventListener('touchstart', kick, { once: true, passive: true });
  window.addEventListener('scroll', kick, { once: true, passive: true });
  // 首屏只加载 art.js；等页面完全 load 并稳定 3 秒后再空闲加载 tree.js。
  // 首次交互、翻面、生成链接/长树都会立即触发 ensureFx()，不等到定时器。
  const later = () => setTimeout(() => {
    const idle = window.requestIdleCallback || (fn => setTimeout(() => fn({ timeRemaining: () => 0 }), 0));
    try { idle(kick, { timeout: 1200 }); } catch { kick(); }
  }, 3000);
  if (document.readyState === 'complete') later(); else window.addEventListener('load', later, { once: true });
}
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
  revoked: false,      // 当前已生成的链接是否已撤回
  sealed: null,        // 加密信件的密文包
  meta: null,
};

/* ---------- 本地草稿（仅当前标签页 sessionStorage） ----------
   普通信的收信人、署名、正文、封面主题、照片和分享选项在编辑时自动写入
   sessionStorage，刷新/误关后还能恢复；生成链接成功、撤回或「再写一封」后清除。
   一旦在分享面板里填了密码（准备加密），立即把本机草稿换成只含封面与选项的版本：
   正文、姓名、照片不落本地，也不会保存密码。 */
const DRAFT_KEY = 'shuxin-draft-v1';
const DRAFT_EXPIRES = new Set(['1d', '7d', '30d']);
const DRAFT_VIEWS = new Set([0, 1, 3, 5]);
let draftTimer = 0;
let draftRestoring = false;

function readDraft() {
  try {
    const raw = sessionStorage.getItem(DRAFT_KEY);
    if (!raw) return null;
    const d = JSON.parse(raw);
    if (!d || typeof d !== 'object' || d.v !== 1) return null;
    return d;
  } catch { return null; }
}
function clearDraft() {
  clearTimeout(draftTimer);
  draftTimer = 0;
  try { sessionStorage.removeItem(DRAFT_KEY); } catch { /* ignore */ }
}
function hasUnsavedWork() {
  if (state.mode !== 'compose' || state.remote || state.busy) return false;
  // 已经生成链接（短链或退回的长链接）就不算未发送内容
  if (!shareLink.hidden) return false;
  if (state.phase === 'read' || state.phase === 'broken') return false;
  if (state.phase === 'tree' || state.phase === 'done') return true;
  // 只有填了实质内容（正文/姓名/照片/分享密码）才算未发送，翻到空白信纸不拦截
  const pass = $('#sharePass') ? $('#sharePass').value.trim() : '';
  return !!(letter.value.trim() || (toName.textContent || '').trim() || (fromName.textContent || '').trim() || pass); // 只换封面照片不算未寄出
}
function hasDraftContent() {
  if (state.mode !== 'compose' || state.remote) return false;
  return !!(letter.value || (toName.textContent || '').trim() || (fromName.textContent || '').trim() || state.photo || $('#sharePass').value.trim());
}
function draftPayload() {
  const pass = $('#sharePass') ? $('#sharePass').value.trim() : '';
  if (pass) {
    // 加密信：正文、姓名、照片都不落本地，最多保留封面主题和分享选项
    return { v: 1, enc: 1, theme: state.theme, expires: state.expires, maxViews: state.maxViews };
  }
  let photo = '';
  if (state.photo && state.photo.canvas) {
    try { photo = state.photo.canvas.toDataURL('image/png'); } catch { photo = ''; }
  }
  return {
    v: 1, enc: 0,
    to: normalizeName(toName.textContent || ''),
    from: normalizeName(fromName.textContent || ''),
    m: letter.value,
    theme: state.theme,
    photo,
    expires: state.expires,
    maxViews: state.maxViews,
  };
}
let draftPhotoDropped = false;
function saveDraft() {
  draftTimer = 0;
  if (draftRestoring) return;
  if (state.mode !== 'compose' || state.remote) return;
  if (!shareLink.hidden) return; // 已生成链接（含退回的长链接）不再写草稿
  if (state.phase === 'read' || state.phase === 'broken') return;
  if (!hasDraftContent()) { clearDraft(); return; }
  const full = draftPayload();
  try {
    sessionStorage.setItem(DRAFT_KEY, JSON.stringify(full));
  } catch {
    // 照片 data URL 常把 sessionStorage 配额撑满：先退回不带照片保存正文，别让整份草稿静默丢失
    try {
      if (full.photo) {
        sessionStorage.setItem(DRAFT_KEY, JSON.stringify({ ...full, photo: '' }));
        if (!draftPhotoDropped) {
          draftPhotoDropped = true;
          toast(t('draft.photo_dropped'), true, 3200);
        }
      }
    } catch { /* ignore */ }
  }
}
function scheduleDraftSave(delay = 180) {
  if (draftRestoring) return;
  if (state.mode !== 'compose' || state.remote) return;
  clearTimeout(draftTimer);
  draftTimer = setTimeout(saveDraft, delay);
}

/* ---------- 通用 UI 工具（toast / 动效重播 / 交错）已移至 ui.js ---------- */

/* ---------- 模态面板：分享面板 / 密码锁 / 人机验证 ----------
   覆盖在页面上的模态层：打开时把背景设为 inert，Tab 只在最上层里循环，
   关闭时把焦点还给打开前的控件，避免读屏和键盘用户跑到被遮住的背景控件上。
   人机验证卡片可以叠在分享面板之上（keepBelow），取消后回到分享面板。 */
const modalPanels = new Set([sharePanel, lockPanel, verifyPanel]);
let modalStack = []; // { panel, returnFocus }
let verifier = null; // 人机验证控制器，在下方创建

function activeModal() {
  return modalStack.length ? modalStack[modalStack.length - 1].panel : null;
}
function syncModalInert() {
  const top = activeModal();
  [...app.children].forEach(el => {
    if (el === toastEl || el.id === 'help' || el.id === 'boxDialog') { try { el.inert = false; } catch { /* ignore */ } return; }
    try {
      if (modalPanels.has(el)) el.inert = !!top && el !== top;
      else el.inert = !!top;
    } catch { /* ignore */ }
  });
}
function modalFocusables(panel) {
  return [...panel.querySelectorAll('button, a[href], input, select, textarea, [tabindex], iframe')]
    .filter(el => !el.disabled && el.tabIndex >= 0 && !el.hidden && el.getClientRects().length > 0 && !el.closest('[hidden]'));
}
function trapTab(panel, e) {
  if (e.key !== 'Tab') return;
  const items = modalFocusables(panel);
  if (!items.length) { e.preventDefault(); return; }
  const first = items[0], last = items[items.length - 1];
  const active = document.activeElement;
  if (e.shiftKey) {
    if (active === first || active === panel || !panel.contains(active)) { e.preventDefault(); last.focus(); }
  } else if (active === last || active === panel || !panel.contains(active)) {
    e.preventDefault(); first.focus();
  }
}
function openModal(panel, focusTarget, delay = 60, opts = {}) {
  if (activeModal() !== panel) {
    // 默认同一时间只留一层；人机验证例外，要叠在分享面板上方（keepBelow）
    if (!opts.keepBelow) {
      while (modalStack.length && activeModal() !== panel) closeModal(activeModal(), false);
    }
    if (!modalStack.some(x => x.panel === panel)) {
      const ae = document.activeElement;
      const inside = ae && panel.contains(ae);
      modalStack.push({
        panel,
        returnFocus: !inside && ae && ae !== document.body && typeof ae.focus === 'function' ? ae : null,
      });
    }
  }
  syncModalInert();
  if (focusTarget) {
    setTimeout(() => {
      const t = typeof focusTarget === 'string' ? $(focusTarget) : focusTarget;
      try { if (t && !t.disabled && !t.hidden && !t.closest('[inert]')) t.focus({ preventScroll: true }); } catch { /* ignore */ }
    }, delay);
  }
}
function closeModal(panel, restore = false) {
  if (!panel) return;
  panel.hidden = true;
  const idx = modalStack.findIndex(x => x.panel === panel);
  if (idx < 0) return;
  const removed = modalStack.splice(idx);
  for (const entry of removed) {
    if (entry.panel !== panel) entry.panel.hidden = true;
    if (entry.panel === verifyPanel && verifier) verifier.teardown();
  }
  syncModalInert();
  const entry = removed[0];
  const back = entry && entry.returnFocus;
  if (restore && back && back.isConnected && typeof back.focus === 'function' &&
    back.getClientRects().length && !back.closest('[inert]')) {
    try { back.focus({ preventScroll: true }); } catch { /* ignore */ }
  }
}
sharePanel.addEventListener('keydown', e => trapTab(sharePanel, e));
lockPanel.addEventListener('keydown', e => trapTab(lockPanel, e));

/* ---------- 人机验证（Cloudflare Turnstile，实现见 turnstile.js） ---------- */
verifier = createTurnstileVerifier({
  els: {
    verifyPanel, verifyTitle, turnstileSlot, verifyOk, verifyErr,
    verifyCancelBtn, verifyRetryBtn, verifyFallbackBtn, verifyHint, makeLinkBtn: $('#makeLinkBtn'),
  },
  openModal, closeModal, trapTab, fetchWithTimeout, reportClientError,
  onVerified: (pass, token) => generateLink(pass, token),
  onFallback: pass => {
    // 验证卡住的退路：无密码直接降级长链接；有密码长链接带不了密码，说明白
    const btn = $('#makeLinkBtn');
    if (btn) { btn.disabled = false; btn.textContent = '生成链接'; }
    if (pass) {
      shareNote.classList.add('bad');
      shareNote.textContent = t('verify.fallback_locked');
      return;
    }
    state.remote = null;
    showLink(makeLink(), null, false, true);
  },
});

/* 姓名/正文和前后端同一口径：NFC 规范化、去掉零宽等不可见格式字符，再去首尾空白、折叠空白 */
const INVISIBLE_FORMAT_RE = /[\p{Cf}\u034F\u180E\uFE00-\uFE0F\u{E0100}-\u{E01EF}]/gu;
const BODY_CTRL_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;
function normalizeBody(v) {
  return String(v == null ? '' : v).normalize('NFC')
    .replace(INVISIBLE_FORMAT_RE, '')
    .replace(BODY_CTRL_RE, '');
}
function normalizeName(v) {
  return normalizeBody(v).replace(/[\t\r\n]+/g, ' ').trim().replace(/\s+/g, ' ');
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
/* 布局视口基准：软键盘只缩小 visualViewport，不应让信纸跟着缩小。
   少数浏览器（或旧版内核）会把 innerHeight 一起缩小，输入聚焦时锁住键盘弹出前的布局尺寸。 */
let layoutVW = window.innerWidth || 390;
let layoutVH = window.innerHeight || 700;
function layoutViewportSize() {
  const iw = window.innerWidth || layoutVW;
  const ih = window.innerHeight || layoutVH;
  const vv = window.visualViewport;
  const visH = vv ? vv.height : ih;
  const ae = document.activeElement;
  const editing = !!ae && (ae.tagName === 'TEXTAREA' || ae.tagName === 'INPUT' || ae.isContentEditable);
  const coarse = typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches;
  // 软键盘弹起：正在输入，且可视高度明显小于布局高度（或 touch 设备的 innerHeight 也一起缩了）
  const kbHint = editing && !!vv && layoutVH - visH > 80 && (coarse || visH !== ih);
  if (!kbHint || Math.abs(iw - layoutVW) > 1) {
    layoutVW = iw;
    layoutVH = ih;
  }
  return { vw: layoutVW, vh: layoutVH };
}

function layout() {
  const vv = window.visualViewport;
  const { vw, vh } = layoutViewportSize();
  const typing = state.phase === 'writing';
  // 横屏时上下空间很窄，把工具栏挪到右侧，卡片可以占满高度
  const landscape = vw > vh && vh < 560;
  const reserve = landscape ? 52 : (typing ? 128 : 300);
  const floor = landscape ? .36 : .52;
  // 纸张尺寸只由布局视口决定：打开键盘时不再收缩
  const s = Math.max(floor, Math.min((vw - 52) / 300, (vh - reserve) / 400, 1));
  baseScaleNow = s;
  // 卡片挂在枝头时 --s 是「基础缩放 × 悬挂系数」：任何重排（含横竖屏/软键盘）
  // 都必须继续按悬挂尺寸算，否则卡片会被放大成整张遮住翻面按钮
  if (cardBox.classList.contains('hanging')) applyHang(false);
  else app.style.setProperty('--s', s.toFixed(3));

  // 键盘弹起时信纸保持原尺寸，只把整张纸轻轻上提，让正文输入区完整露在键盘上方，
  // 同时给顶部字标和“写好了”按钮留足净空，不互相遮挡；收起键盘后回到默认居中位置
  const visH = vv ? vv.height : vh;
  const visTop = vv ? (vv.offsetTop || 0) : 0;
  const kb = !!vv && vh - visH > 80;
  // 给固定/绝对定位的弹层（分享密码框、解锁面板）提供可视区信息：
  // 软键盘弹起时按实际可见高度居中、把底部面板抬到键盘上方，并限制最大高度可滚动
  app.style.setProperty('--vv-h', Math.round(visH) + 'px');
  app.style.setProperty('--vv-top', Math.round(visTop) + 'px');
  app.style.setProperty('--kb-inset', kb ? Math.max(0, Math.round(vh - visH - visTop)) + 'px' : '0px');
  if (kb && state.mode === 'compose' && state.phase === 'writing') {
    const headerGap = 96;         // 顶部字标 + “写好了”按钮所需的最小净空
    const bodyBottom = 316 * s;   // .writing .body-wrap 底边（top 96 + height 220）
    const defaultTop = vh * .43 - 200 * s;
    const wantTop = visTop + visH - 12 - bodyBottom;
    // 浏览器把可视区向下平移时顶部字标已滚出视野，就不必再为字标和按钮预留净空
    const minTop = visTop > 40 ? visTop : visTop + headerGap;
    const top = Math.max(minTop, Math.min(wantTop, defaultTop));
    app.style.setProperty('--card-top', Math.round(top + 200 * s) + 'px');
  } else {
    app.style.removeProperty('--card-top');
  }
  placeFlipHint();
  return s;
}

/* 翻面按钮跟着“挂上枝头的卡片”走：hangCard() 会把 --s 缩到约 0.46 并把卡片移到树冠下，
   固定 top 公式会落到卡片中间被纸面挡住，所以按卡片实际下沿留 16px 再设变量 */
function placeFlipHint() {
  if (!flipHint || flipHint.hidden) return;
  const r = cardBox.getBoundingClientRect();
  const landscape = window.innerWidth > window.innerHeight && window.innerHeight < 560;
  const maxTop = window.innerHeight - (landscape ? 64 : 120);
  const top = Math.max(12, Math.min(maxTop, r.bottom + 16));
  app.style.setProperty('--flip-top', Math.round(top) + 'px');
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
  frontArt.setAttribute('aria-label', state.photo ? '信的封面，附上的照片' : '信的封面');
  paintPaper(paperArt, theme, { photo: state.photo ? state.photo.canvas : null });
  document.querySelectorAll('.swatch[data-theme]').forEach(btn => {
    btn.setAttribute('aria-pressed', String(!state.photo && btn.dataset.theme === state.theme));
  });
  const own = $('#ownBtn');
  own.setAttribute('aria-pressed', String(!!state.photo));
  own.setAttribute('aria-label', state.photo ? '换一张照片（当前已选照片）' : '选一张照片');
  const pt = $('#photoTools');
  if (pt) pt.hidden = !(state.photo && state.mode === 'compose');
  app.dataset.photo = state.photo ? '1' : '0';
}
function clearOwnPhoto() {
  const own = $('#ownBtn');
  own.classList.remove('has-photo');
  const im = own.querySelector('img');
  if (im) im.remove();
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
    } catch { /* ignore */ }
  }
  return loadImageUrl(url);
}

/* ---------- 状态 ---------- */
function setFlipped(v) {
  state.flipped = v;
  // 翻面才打开 transform 过渡；倾斜/拖拽是逐帧写的，不需要过渡
  if (!still()) {
    card.classList.add('flipping');
    clearTimeout(setFlipped._t);
    setFlipped._t = setTimeout(() => card.classList.remove('flipping'), 480);
  }
  card.style.setProperty('--flip', v ? '180deg' : '0deg');
  $('#flipBtn').setAttribute('aria-label', v ? '翻回正面' : '翻过来写信');
  if (flipLabel) flipLabel.textContent = v ? '翻回正面' : '翻面写信';
  const editable = v && state.mode !== 'read';
  toName.setAttribute('contenteditable', editable ? 'true' : 'false');
  fromName.setAttribute('contenteditable', editable ? 'true' : 'false');
  // 阅读态也要能在纸面内滚动超长正文；只在翻到正面并确实溢出时才接收指针事件
  const scrollable = state.mode === 'read' && v && letter.classList.contains('is-scroll');
  letter.style.pointerEvents = editable || scrollable ? 'auto' : 'none';
  letter.tabIndex = editable || scrollable ? 0 : -1;
  if (state.mode === 'read' || state.mode === 'compose') syncCardA11y();
}
function toWriting(focus = true) {
  if (state.phase !== 'edit' || state.busy) return;
  state.phase = 'writing';
  app.dataset.phase = 'writing';
  fx.stopAmbient();
  dock.classList.add('gone');
  under.style.opacity = '0';
  under.style.pointerEvents = 'none';
  under.style.visibility = 'hidden';
  doneBtn.hidden = false;
  syncBreakVisibility();
  resetDrag();
  syncCardA11y();
  setFlipped(true);
  layout();
  if (focus) {
    clearTimeout(toWriting._focusTimer);
    toWriting._focusTimer = setTimeout(() => {
      // 这期间可能已经点了"写好了"回到封面，别再把焦点拉进输入框（手机上会弹键盘）
      if (state.phase !== 'writing') return;
      const target = letter.value.trim() || toName.textContent.trim() ? letter : toName;
      target.focus({ preventScroll: true });
      placeCaretEnd(target);
    }, 520);
  }
}
function toFront() {
  if (state.phase !== 'writing') return;
  clearTimeout(toWriting._focusTimer);
  state.phase = 'edit';
  app.dataset.phase = 'edit';
  if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
  setFlipped(false);
  dock.classList.remove('gone');
  under.style.opacity = '';
  under.style.pointerEvents = '';
  under.style.visibility = '';
  doneBtn.hidden = true;
  syncBreakVisibility();
  syncCardA11y();
  layout();
  fx.ambient(byId(state.theme));
}
$('#doneBtn').addEventListener('click', toFront);
function placeCaretEnd(el) {
  try {
    if (el === letter) {
      const end = el.value.length;
      el.setSelectionRange(end, end);
      return;
    }
    const r = document.createRange();
    r.selectNodeContents(el);
    r.collapse(false);
    const sel = window.getSelection();
    sel.removeAllRanges(); sel.addRange(r);
  } catch { /* ignore */ }
}

/* ---------- 写信 ---------- */
/* 字号从 12px 一路缩到 9px；行高在 CSS 里写成相对值，会跟着一起缩，
   所以缩字号真的能多放字。到上限就阻止继续输入并提示，不再静默截断。 */
const MAX_BODY = 300;
const MAX_NAME = 14;
// 按 Unicode 码点计数：emoji 不再按 UTF-16 双字节被克扣额度，与服务端口径一致
const charCount = v => Array.from(String(v == null ? '' : v)).length;
let overflowWarned = false;
let lastLetterGood = '';
let letterComposing = false;
const lastWarnAt = {};

function warnLimit(key, msg) {
  const now = performance.now();
  if (now - (lastWarnAt[key] || 0) < 500) return;
  lastWarnAt[key] = now;
  toast(msg, true, 2200);
}
function setCounter(el, len, max) {
  if (!el) return;
  el.textContent = len + '/' + max;
  el.classList.toggle('near', len >= Math.ceil(max * .9) && len < max);
  el.classList.toggle('full', len >= max);
}
// contenteditable 的 :empty 会被残留的 <br>/空白文本节点干扰，显式维护 data-empty 决定占位符显隐
function syncNameEmpty(el) {
  if (el) el.dataset.empty = (el.textContent || '').trim() ? 'false' : 'true';
}
function updateCounts() {
  syncNameEmpty(toName);
  syncNameEmpty(fromName);
  setCounter(toCount, charCount(toName.textContent || ''), MAX_NAME);
  setCounter(fromCount, charCount(fromName.textContent || ''), MAX_NAME);
  setCounter(letterCount, charCount(letter.value), MAX_BODY);
  syncBreakVisibility();
}
/* 「撕开」只在已经写下正文、退回封面准备寄出时出现：空封面上不再摆最醒目的主按钮 */
function syncBreakVisibility() {
  if (!breakBtn) return;
  breakBtn.hidden = !(state.phase === 'edit' && !!normalizeBody(letter.value).trim());
}
function fitText(opts) {
  const readMode = !!(opts && opts.read);
  /* iOS 小屏下 CSS 给 #letter 加了 zoom:.75（实际字号 16px、视觉 12px，防聚焦自动放大）。
     内联 fontSize 会盖掉 CSS 的 16px，所以这里按 zoom 反推实际字号：
     视觉 12→9px 对应实际 16→12px，始终 ≥12px 且起始 16px，iOS 不再放大。
     非 iOS / 宽屏 zoom=1，行为与原来完全一致。
     scrollHeight/clientHeight 都在元素自身（未缩放）的布局坐标系里，比较关系不受 zoom 影响；
     容差同样按 zoom 放大，保持视觉上的 4px/1px 不变。 */
  const zoom = parseFloat(getComputedStyle(letter).zoom) || 1;
  const scale = zoom > 0 && zoom < 1 ? 1 / zoom : 1;
  let size = 12;
  letter.style.fontSize = (size * scale) + 'px';
  // 纸面容量口径：正文上限 300 个 Unicode 码点（emoji 也按 1 个算）；若缩到 9px
  // 仍因字体差异略超纸张，继续微调到刚好放下，而不是悄悄把用户写下的字退回去。
  while (size > 9 && letter.scrollHeight > letter.clientHeight) {
    size -= .5;
    letter.style.fontSize = (size * scale) + 'px';
  }
  const over = letter.scrollHeight > letter.clientHeight + 1 * scale;
  /* 纸面视觉容量 ≠ 字数上限：缩到 9px 仍放不下时（emoji 字体度量、窄屏或长中文），
     编辑态和阅读态都改为纸面内部滚动，绝不因此把用户已经写下的正文回滚清空。 */
  letter.classList.toggle('is-scroll', over);
  if (readMode || !over) letter.scrollTop = 0;
  return !over;
}
function syncLetter(showWarn = true) {
  if (charCount(letter.value) > MAX_BODY) {
    letter.value = lastLetterGood;
    fitText();
    updateCounts();
    if (showWarn) warnLimit('letter', '正文最多 ' + MAX_BODY + ' 字，不能再写了');
    return false;
  }
  const fits = fitText();
  // 合法正文一律保留并记作上一合法状态；纸面放不下只影响滚动提示，不回滚输入
  lastLetterGood = letter.value;
  if (!fits) {
    if (showWarn && !overflowWarned) {
      overflowWarned = true;
      toast('内容较长，可以在纸面上下滑动查看', false, 2400);
    }
  } else {
    overflowWarned = false;
  }
  updateCounts();
  return true;
}
function letterText() { return letter.value.replace(/\s+$/, ''); }

letter.addEventListener('beforeinput', e => {
  if (letterComposing || e.isComposing) return;
  const it = e.inputType || '';
  if (!it.startsWith('insert') || it === 'insertFromPaste' || it === 'insertFromDrop') return;
  let add = 0;
  if (typeof e.data === 'string') add = charCount(e.data);
  else if (it === 'insertLineBreak' || it === 'insertParagraph') add = 1;
  else return;
  const start = letter.selectionStart == null ? letter.value.length : letter.selectionStart;
  const end = letter.selectionEnd == null ? start : letter.selectionEnd;
  if (charCount(letter.value) - charCount(letter.value.slice(start, end)) + add > MAX_BODY) {
    e.preventDefault();
    warnLimit('letter', '正文最多 ' + MAX_BODY + ' 字，不能再写了');
  }
});
letter.addEventListener('input', () => {
  if (letterComposing) { updateCounts(); scheduleDraftSave(); return; }
  syncLetter(true);
  scheduleDraftSave();
});
letter.addEventListener('compositionstart', () => { letterComposing = true; });
letter.addEventListener('compositionend', () => { letterComposing = false; syncLetter(true); scheduleDraftSave(); });
letter.addEventListener('paste', e => {
  e.preventDefault();
  const text = ((e.clipboardData || window.clipboardData).getData('text') || '').replace(/\r\n?/g, '\n');
  const start = letter.selectionStart == null ? letter.value.length : letter.selectionStart;
  const end = letter.selectionEnd == null ? start : letter.selectionEnd;
  const baseLen = charCount(letter.value) - charCount(letter.value.slice(start, end));
  const room = Math.max(0, MAX_BODY - baseLen);
  const clipped = Array.from(text).slice(0, room).join('');
  if (clipped.length < text.length) warnLimit('letter', '正文最多 ' + MAX_BODY + ' 字，已截取前 ' + room + ' 字');
  letter.setRangeText(clipped, start, end, 'end');
  syncLetter(true);
  scheduleDraftSave();
});

/* contenteditable 没有 maxlength：用 beforeinput 拦截，输入法组字结束后再兜底校验 */
function insertPlainText(el, text) {
  const sel = window.getSelection && window.getSelection();
  if (sel && sel.rangeCount) {
    const range = sel.getRangeAt(0);
    if (el.contains(range.commonAncestorContainer)) {
      range.deleteContents();
      const node = document.createTextNode(text);
      range.insertNode(node);
      range.setStartAfter(node);
      range.collapse(true);
      sel.removeAllRanges();
      sel.addRange(range);
      return true;
    }
  }
  // 旧浏览器兜底，现代浏览器不会走到这里
  try { return document.execCommand('insertText', false, text); } catch { return false; }
}
[toName, fromName].forEach(el => {
  let lastGood = el.textContent || '';
  let composing = false;
  const label = el === toName ? '收信人' : '署名';
  const key = el === toName ? 'to' : 'from';
  const syncName = showWarn => {
    const raw = el.textContent || '';
    const t = raw.replace(/[\r\n]+/g, ' ');
    if (charCount(t) > MAX_NAME) {
      if (lastGood) el.textContent = lastGood; else el.innerHTML = '';
      if (showWarn) warnLimit(key, label + '最多 ' + MAX_NAME + ' 个字');
      placeCaretEnd(el);
      updateCounts();
      return false;
    }
    if (t !== raw) { el.textContent = t; placeCaretEnd(el); }
    if (!el.textContent) el.innerHTML = '';
    lastGood = el.textContent || '';
    el.style.maxWidth = 'calc(14em + 12px)';
    updateCounts();
    scheduleDraftSave();
    return true;
  };
  el.addEventListener('beforeinput', e => {
    if (composing || e.isComposing) return;
    const it = e.inputType || '';
    if (!it.startsWith('insert') || it === 'insertFromPaste' || it === 'insertFromDrop') return;
    let add = 0;
    if (typeof e.data === 'string') add = charCount(e.data);
    else if (it === 'insertParagraph' || it === 'insertLineBreak') add = 1;
    else return;
    const sel = window.getSelection && window.getSelection();
    const selLen = sel && sel.rangeCount && el.contains(sel.anchorNode) ? charCount(sel.toString()) : 0;
    if (charCount(el.textContent || '') - selLen + add > MAX_NAME) {
      e.preventDefault();
      warnLimit(key, label + '最多 ' + MAX_NAME + ' 个字');
    }
  });
  el.addEventListener('input', () => { if (!composing) syncName(true); });
  el.addEventListener('compositionstart', () => { composing = true; });
  el.addEventListener('compositionend', () => { composing = false; syncName(true); });
  el.addEventListener('keydown', e => {
    if (e.key === 'Enter') { e.preventDefault(); letter.focus(); }
  });
  el.addEventListener('paste', e => {
    e.preventDefault();
    let text = (e.clipboardData || window.clipboardData).getData('text') || '';
    text = text.replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ');
    const sel = window.getSelection && window.getSelection();
    const selLen = sel && sel.rangeCount && el.contains(sel.anchorNode) ? charCount(sel.toString()) : 0;
    const room = Math.max(0, MAX_NAME - (charCount(el.textContent || '') - selLen));
    const clipped = Array.from(text).slice(0, room).join('');
    if (clipped.length < text.length) warnLimit(key, label + '最多 ' + MAX_NAME + ' 个字，已截取');
    insertPlainText(el, clipped);
    syncName(true);
  });
});

/* ---------- 主题 ---------- */
let photoReq = 0;   // 上传/解码照片的序号：切主题、重写、重新选图时让旧任务作废
document.querySelectorAll('.swatch[data-theme]').forEach(btn => {
  btn.addEventListener('click', () => {
    if (state.busy) return;
    photoReq++;
    state.photo = null;
    state.theme = btn.dataset.theme;
    clearOwnPhoto();
    paintAll();
    scheduleDraftSave();
    if (!still()) {
      const el = frontArt;
      el.animate([{ opacity: .35, transform: 'scale(1.02)' }, { opacity: 1, transform: 'scale(1)' }], { duration: 320, easing: 'ease-out' });
      if (state.phase === 'edit') fx.ambient(byId(state.theme));
    }
  });
});

$('#ownBtn').addEventListener('click', () => $('#fileInput').click());
// 前端会重编码成 120×160 PNG，服务端最终只收 PNG / JPEG / WebP；
// 选图时可以放宽到浏览器能解码的任意图片（HEIC 等由浏览器解码后再重编码）
const MAX_UPLOAD_BYTES = 12 * 1024 * 1024;
const MAX_UPLOAD_EDGE = 12000;
const MAX_UPLOAD_PIXELS = 40 * 1024 * 1024;
const EXT_MIME = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp' };

/* 只读文件头判断宽高：在真正解码之前就能挡住超大像素图（解压炸弹），
   避免几十兆像素的图片把手机内存打满；格式本身只允许 PNG / JPEG / WebP。 */
function headerDims(buf, type) {
  const u8 = new Uint8Array(buf);
  const dv = new DataView(buf);
  if (type === 'image/png') {
    if (u8.length < 24 || u8[0] !== 0x89 || u8[1] !== 0x50 || u8[2] !== 0x4e || u8[3] !== 0x47) return null;
    if (u8[12] !== 0x49 || u8[13] !== 0x48 || u8[14] !== 0x44 || u8[15] !== 0x52) return null;
    return { w: dv.getUint32(16), h: dv.getUint32(20) };
  }
  if (type === 'image/webp') {
    if (u8.length < 30 || u8[0] !== 0x52 || u8[1] !== 0x49 || u8[8] !== 0x57 || u8[9] !== 0x45) return null;
    const chunk = String.fromCharCode(u8[12], u8[13], u8[14], u8[15]);
    if (chunk === 'VP8X') return { w: 1 + (u8[24] | (u8[25] << 8) | (u8[26] << 16)), h: 1 + (u8[27] | (u8[28] << 8) | (u8[29] << 16)) };
    if (chunk === 'VP8 ') return { w: dv.getUint16(26, true) & 0x3fff, h: dv.getUint16(28, true) & 0x3fff };
    if (chunk === 'VP8L') {
      const bits = dv.getUint32(21, true);
      return { w: (bits & 0x3fff) + 1, h: ((bits >>> 14) & 0x3fff) + 1 };
    }
    return null;
  }
  if (type === 'image/jpeg') {
    if (u8.length < 4 || u8[0] !== 0xff || u8[1] !== 0xd8) return null;
    let i = 2;
    while (i + 3 < u8.length) {
      if (u8[i] !== 0xff) { i++; continue; }
      let mk = u8[i + 1]; i += 2;
      while (mk === 0xff && i < u8.length) { mk = u8[i]; i++; }
      if (mk === 0xd8 || mk === 0xd9 || mk === 0x01 || (mk >= 0xd0 && mk <= 0xd7)) continue;
      if (i + 1 >= u8.length) return null;
      const len = (u8[i] << 8) | u8[i + 1];
      if (len < 2) return null;
      if ((mk >= 0xc0 && mk <= 0xc3) || (mk >= 0xc5 && mk <= 0xc7) || (mk >= 0xc9 && mk <= 0xcb) || (mk >= 0xcd && mk <= 0xcf)) {
        if (i + 6 >= u8.length) return null;
        return { h: (u8[i + 3] << 8) | u8[i + 4], w: (u8[i + 5] << 8) | u8[i + 6] };
      }
      i += len;
    }
    return null;
  }
  return null;
}
function tooBigDims(w, h) {
  return Math.max(w, h) > MAX_UPLOAD_EDGE || w * h > MAX_UPLOAD_PIXELS;
}

/* 把解码后的原图缩到最长边 1600，既够 120×160 像素化用，也避免超大图占内存 */
function photoSourceFrom(src) {
  const w = src.width || src.naturalWidth || 0;
  const h = src.height || src.naturalHeight || 0;
  const max = 1600;
  const scale = Math.min(1, max / Math.max(w, h));
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(w * scale));
  c.height = Math.max(1, Math.round(h * scale));
  const ctx = c.getContext('2d');
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(src, 0, 0, c.width, c.height);
  return c;
}
function rotateCanvas(src, deg) {
  const d = ((deg % 360) + 360) % 360;
  if (!d) return src;
  const c = document.createElement('canvas');
  const swap = d === 90 || d === 270;
  c.width = swap ? src.height : src.width;
  c.height = swap ? src.width : src.height;
  const ctx = c.getContext('2d');
  ctx.translate(c.width / 2, c.height / 2);
  ctx.rotate(d * Math.PI / 180);
  ctx.drawImage(src, -src.width / 2, -src.height / 2);
  return c;
}
function syncPhotoControls() {
  const p = state.photo;
  const f = $('#photoFocus'), fx = $('#photoFocusX'), z = $('#photoZoom'), zv = $('#photoZoomVal');
  const focus = p && p.focus != null ? p.focus : .5;
  const focusX = p && p.focusX != null ? p.focusX : .5;
  const zoom = p && p.zoom != null ? p.zoom : 1;
  if (f) f.value = String(Math.round(focus * 100));
  if (fx) fx.value = String(Math.round(focusX * 100));
  if (z) z.value = String(Math.round(zoom * 100));
  if (zv) zv.textContent = Math.round(zoom * 100) + '%';
}

function renderPhotoFromSource() {
  const photo = state.photo;
  if (!photo || !photo.source) return;
  const rotated = rotateCanvas(photo.source, photo.rotation || 0);
  photo.canvas = pixelatePhoto(
    rotated,
    photo.focus == null ? .5 : photo.focus,
    photo.focusX == null ? .5 : photo.focusX,
    photo.zoom == null ? 1 : photo.zoom
  );
  const own = $('#ownBtn');
  let thumb = own.querySelector('img');
  if (!thumb) { thumb = document.createElement('img'); thumb.alt = '已选照片'; thumb.decoding = 'async'; own.prepend(thumb); }
  thumb.src = photo.canvas.toDataURL('image/png');
  paintAll();
  scheduleDraftSave();
}

/* 只读文件头识别常见图片格式，解码失败时用来区分“格式不支持”与“文件损坏” */
function sniffImageKind(u8) {
  if (!u8 || u8.length < 4) return '';
  if (u8[0] === 0x89 && u8[1] === 0x50 && u8[2] === 0x4e && u8[3] === 0x47) return 'png';
  if (u8.length >= 3 && u8[0] === 0xff && u8[1] === 0xd8 && u8[2] === 0xff) return 'jpeg';
  if (u8.length >= 12 && u8[0] === 0x52 && u8[1] === 0x49 && u8[2] === 0x46 && u8[3] === 0x46 &&
    u8[8] === 0x57 && u8[9] === 0x45 && u8[10] === 0x42 && u8[11] === 0x50) return 'webp';
  if (u8.length >= 3 && u8[0] === 0x47 && u8[1] === 0x49 && u8[2] === 0x46) return 'gif';
  if (u8.length >= 2 && u8[0] === 0x42 && u8[1] === 0x4d) return 'bmp';
  if (u8.length >= 12 && u8[4] === 0x66 && u8[5] === 0x74 && u8[6] === 0x79 && u8[7] === 0x70) {
    const brand = String.fromCharCode(u8[8], u8[9], u8[10], u8[11]).toLowerCase();
    if (/^(heic|heix|hevc|hevx|mif1|msf1)$/.test(brand)) return 'heic';
    if (brand === 'avif' || brand === 'avis') return 'avif';
  }
  if (u8.length >= 4 && ((u8[0] === 0x49 && u8[1] === 0x49 && u8[2] === 0x2a && u8[3] === 0x00) ||
    (u8[0] === 0x4d && u8[1] === 0x4d && u8[2] === 0x00 && u8[3] === 0x2a))) return 'tiff';
  return '';
}

async function applyPhotoFile(f) {
  if (!f) return;
  const rawType = (f.type || '').toLowerCase();
  // 有些系统会给非标准的 image/jpg，归一成 image/jpeg 再判断
  const type = rawType === 'image/jpg' ? 'image/jpeg' : rawType;
  // 只拦明显不是图片的文件；具体能不能解码交给下面的浏览器解码步骤判断（HEIC/AVIF 等能被解就收）
  const looksImage = type ? /^image\//.test(type) : /\.(jpe?g|png|webp|hei[cf]|avif|gif|bmp|tiff?)$/i.test(f.name || '');
  if (!looksImage) {
    toast(t('photo.not_image'), true, 3000);
    return;
  }
  if (f.size > MAX_UPLOAD_BYTES) {
    toast(t('photo.too_big_file'), true, 3200);
    return;
  }
  // 解码前先从文件头读宽高，超大像素图直接拒绝，不进入解码
  const reqId = ++photoReq;
  const mimeGuess = type || EXT_MIME[(String(f.name || '').toLowerCase().match(/\.([a-z0-9]+)$/) || [])[1]] || '';
  let headBuf;
  try {
    headBuf = await f.slice(0, 1024 * 1024).arrayBuffer();
  } catch {
    if (reqId === photoReq) toast(t('photo.read_failed'), true, 3200);
    return;
  }
  if (reqId !== photoReq) return;
  const head = new Uint8Array(headBuf);
  const sniffed = sniffImageKind(head);
  try {
    const guess = headerDims(headBuf, mimeGuess);
    if (guess && guess.w > 0 && guess.h > 0 && tooBigDims(guess.w, guess.h)) {
      toast(t('photo.too_big_dims', { w: guess.w, h: guess.h }), true, 3400);
      return;
    }
  } catch { /* ignore */ }
  const url = URL.createObjectURL(f);
  let src = null;
  try {
    src = await decodeUploadImage(f, url);
    // 解码期间用户可能已经换了主题、重置或选了另一张图：丢弃这次结果
    if (reqId !== photoReq) return;
    const w = src.width || src.naturalWidth || 0;
    const h = src.height || src.naturalHeight || 0;
    if (!w || !h) {
      toast(t('photo.no_dims'), true, 3000);
      return;
    }
    if (tooBigDims(w, h)) {
      toast(t('photo.too_big_dims', { w, h }), true, 3400);
      return;
    }
    // 让上面的提示先画出来，再做同步像素化，避免大图卡住时没有反馈
    await new Promise(r => requestAnimationFrame(() => r()));
    const source = photoSourceFrom(src);
    const canvas = pixelatePhoto(source, .5);
    state.photo = { canvas, source, rotation: 0, focus: .5, focusX: .5, zoom: 1 };
    syncPhotoControls();
    const own = $('#ownBtn');
    own.classList.add('has-photo');
    let thumb = own.querySelector('img');
    if (!thumb) { thumb = document.createElement('img'); thumb.alt = '已选照片'; thumb.decoding = 'async'; own.prepend(thumb); }
    thumb.src = canvas.toDataURL('image/png');
    paintAll();
    scheduleDraftSave();
    toast(t('photo.done'));
  } catch {
    if (reqId !== photoReq) return;
    // 区分：HEIC 等浏览器常见不支持格式 / 已知格式但解码失败（文件损坏）/ 未知格式
    if (sniffed === 'heic') toast(t('photo.decode_heic'), true, 3800);
    else if (sniffed === 'jpeg' || sniffed === 'png' || sniffed === 'webp' || sniffed === 'gif' || sniffed === 'bmp') {
      toast(t('photo.decode_corrupt'), true, 3400);
    } else {
      toast(t('photo.decode_unsupported'), true, 3600);
    }
  } finally {
    if (src && typeof src.close === 'function') src.close();
    URL.revokeObjectURL(url);
  }
}

$('#fileInput').addEventListener('change', e => {
  const fl = e.target.files;
  const f = fl && fl[0];
  e.target.value = '';
  if (f) applyPhotoFile(f);
});

/* ---------- 照片调整：旋转 / 上下左右位置 / 缩放 / 清除 / 恢复 ---------- */
$('#photoRotateL').addEventListener('click', () => {
  if (!state.photo || !state.photo.source) return;
  state.photo.rotation = ((state.photo.rotation || 0) - 90 + 360) % 360;
  renderPhotoFromSource();
});
$('#photoRotateR').addEventListener('click', () => {
  if (!state.photo || !state.photo.source) return;
  state.photo.rotation = ((state.photo.rotation || 0) + 90) % 360;
  renderPhotoFromSource();
});
function bindPhotoSlider(selector, apply) {
  const el = $(selector);
  if (!el) return;
  let raf = 0;
  el.addEventListener('input', e => {
    if (!state.photo || !state.photo.source) return;
    apply(Number(e.target.value), e.target);
    if (selector === '#photoZoom') {
      const zv = $('#photoZoomVal');
      if (zv) zv.textContent = Math.round((state.photo.zoom || 1) * 100) + '%';
    }
    if (raf) return;
    raf = requestAnimationFrame(() => { raf = 0; renderPhotoFromSource(); });
  });
}
bindPhotoSlider('#photoFocus', v => { state.photo.focus = clamp(v / 100, 0, 1); });
bindPhotoSlider('#photoFocusX', v => { state.photo.focusX = clamp(v / 100, 0, 1); });
bindPhotoSlider('#photoZoom', v => { state.photo.zoom = clamp(v / 100, 1, 2); });
$('#photoReset').addEventListener('click', () => {
  if (!state.photo || !state.photo.source) return;
  state.photo.rotation = 0;
  state.photo.focus = .5;
  state.photo.focusX = .5;
  state.photo.zoom = 1;
  syncPhotoControls();
  renderPhotoFromSource();
  toast(t('photo.reset'));
});
$('#photoClear').addEventListener('click', () => {
  if (!state.photo) return;
  photoReq++;
  state.photo = null;
  clearOwnPhoto();
  syncPhotoControls();
  paintAll();
  scheduleDraftSave();
  toast(t('photo.clear'));
});

/* 拖一张照片到卡片区域直接替换：只接受真实文件，拖不进来时浏览器也不会误打开图片 */
function photoDragAllowed() {
  return state.mode === 'compose' && !state.busy && shareLink.hidden;
}
function dragHasFiles(e) {
  const dt = e.dataTransfer;
  if (!dt) return false;
  if (dt.types && Array.prototype.indexOf.call(dt.types, 'Files') >= 0) return true;
  return !!(dt.files && dt.files.length);
}
const stageEl = $('#stage');
['dragenter', 'dragover'].forEach(ev => stageEl.addEventListener(ev, e => {
  if (!dragHasFiles(e)) return;
  e.preventDefault();
  if (!photoDragAllowed()) return;
  try { e.dataTransfer.dropEffect = 'copy'; } catch { /* ignore */ }
  cardBox.classList.add('drop-ok');
}));
stageEl.addEventListener('dragleave', e => {
  if (!e.relatedTarget || !stageEl.contains(e.relatedTarget)) cardBox.classList.remove('drop-ok');
});
stageEl.addEventListener('drop', e => {
  if (!dragHasFiles(e)) return;
  e.preventDefault();
  cardBox.classList.remove('drop-ok');
  if (!photoDragAllowed()) return;
  const f = e.dataTransfer.files && e.dataTransfer.files[0];
  if (f) applyPhotoFile(f);
});
window.addEventListener('dragover', e => { if (dragHasFiles(e)) e.preventDefault(); });
window.addEventListener('drop', e => { if (dragHasFiles(e)) e.preventDefault(); });

/* ---------- 翻面 ---------- */
$('#flipBtn').addEventListener('click', () => {
  if (state.busy) return;
  if (state.flipped) toFront(); else toWriting();
});
$('#breakBtn').addEventListener('click', () => {
  if (state.busy) return;
  if (state.mode === 'read') return;
  if (!normalizeBody(letterText()).trim()) {
    toWriting();
    toast('先写几句话');
    return;
  }
  commit();
});

/* 直接点卡片：正面→翻开写信；阅读端→打开 / 来回翻 */
card.addEventListener('click', e => {
  // 拖拽松手后浏览器还会补一个 click，别让它误触"翻开写信"
  if (drag.justDragged) { drag.justDragged = false; return; }
  if (state.busy) return;
  const t = e.target;
  // 点在正文、输入框、按钮、链接这些可交互元素上时不翻面：
  // 否则在阅读长信时点一下正文选字或滚动，卡片就会被翻回封面
  if (t && t.isContentEditable) return;
  if (t && t.closest && t.closest('textarea, input, select, button, a, [contenteditable="true"]')) return;
  if (state.mode === 'read') {
    // 上锁的信还没解锁，点封面不应该把信纸翻出来
    if (!lockPanel.hidden) return;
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
  if (state.mode === 'read') {
    // 打开后卡片里就是整封信，必须去掉 role=button，否则读屏会把正文当成按钮标签读不到
    if (state.opened) { clearCardA11y(); return; }
    card.setAttribute('tabindex', '0');
    card.setAttribute('role', 'button');
    card.setAttribute('aria-label', '打开这封信');
    return;
  }
  // 写信前也把卡片做成可聚焦按钮：Tab 能到，Enter / 空格翻开写信
  if (state.mode === 'compose' && state.phase === 'edit' && !state.flipped) {
    card.setAttribute('tabindex', '0');
    card.setAttribute('role', 'button');
    card.setAttribute('aria-label', '翻过来写这封信');
    return;
  }
  clearCardA11y();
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

/* 基础缩放（不挂枝时的 --s）与当前悬挂系数；applyHang 只读这两项，
   重排后不会把已经缩小的悬挂卡片再乘一次系数 */
let baseScaleNow = 1;
let hangFactorNow = 0;

function applyHang(updateShot) {
  const s = Math.max(.36, baseScaleNow * (hangFactorNow || .46));
  app.style.setProperty('--s', s.toFixed(3));
  if (updateShot) cardBox.style.setProperty('--hang-shot', hangShot());
  const h = 400 * s;
  const apex = fx.scene ? fx.scene.baseY - fx.scene.H : window.innerHeight * .34;
  const top = apex + (fx.scene ? fx.scene.H * .32 : window.innerHeight * .18);
  cardBox.style.top = ((top + h / 2) / window.innerHeight * 100).toFixed(2) + '%';
}

/* 把卡片缩小、挂到树冠上沿 */
function hangCard(factor) {
  hangFactorNow = factor;
  applyHang(true);
}

async function commit() {
  resetDrag();
  cancelTilt();
  state.busy = true;
  state.phase = 'tree';
  app.dataset.phase = 'tree';
  dock.classList.add('gone');
  under.style.opacity = '0';
  under.style.pointerEvents = 'none';
  under.style.visibility = 'hidden';
  closeModal(sharePanel, false);
  hint.hidden = true;
  doneBtn.hidden = true;
  if (shareClose) shareClose.hidden = true;
  if (reopenShare) reopenShare.hidden = true;
  fx.stopAmbient();

  const rect = $('#cardBox').getBoundingClientRect();
  const shot = cardSnapshot();

  card.style.transition = 'none';
  card.style.opacity = '0';
  // 卡片落进碎纸机、碎成像素、堆成小丘、从丘里长成树
  try {
    await fx.shred({ rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height }, source: shot, theme: byId(state.theme), seed: randomSeed() });
    await fx.grow({ theme: byId(state.theme), seed: randomSeed(), photo: state.photo ? state.photo.canvas : null, fromHeap: true });
  } catch {
    recoverFromCommit();
    return;
  }

  // 树长成了：风会吹散一部分叶子（Fx 里自动开始）；分享面板先出来，卡片稍后落回枝头
  // 动效结束时按当前状态收尾：提交期间 createSeq 已锁定，不会与返回修改/重写并发
  /* eslint-disable-next-line require-atomic-updates -- 动效结束后按当前状态提交，面板关闭/重写会递增 createSeq */
  state.busy = false;
  /* eslint-disable-next-line require-atomic-updates -- 同上，只有当前提交流程会走到这里 */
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

/* 动效中途出错时回到可继续编辑的状态，别把整页锁在“正在长树”里 */
function recoverFromCommit() {
  cancelCreateFlow();
  state.busy = false;
  state.phase = 'edit';
  app.dataset.phase = 'edit';
  card.style.transition = '';
  card.style.opacity = '1';
  card.classList.remove('gone');
  closeModal(sharePanel, false);
  hint.hidden = true;
  doneBtn.hidden = true;
  dock.classList.remove('gone');
  under.style.opacity = '';
  under.style.pointerEvents = '';
  under.style.visibility = '';
  syncBreakVisibility();
  fx.clear();
  resetDrag();
  setFlipped(false);
  layout();
  fx.ambient(byId(state.theme));
  toast('刚才动效卡了一下，再试一次', true, 2800);
}

function shareSummaryText(fallback) {
  const locked = !!(state.remote && state.remote.locked);
  const n = Number(state.maxViews) || 0;
  const parts = [];
  if (fallback) {
    parts.push(t('share.summary.fallback'));
    parts.push(t('share.summary.fallback_views'));
  } else {
    parts.push(t('share.summary.exp.' + state.expires));
    parts.push(n === 0 ? t('share.summary.views.0')
      : n === 1 ? t('share.summary.views.1') : t('share.summary.views.n', { n }));
  }
  parts.push(locked ? t('share.summary.locked') : t('share.summary.unlocked'));
  return parts.join(' · ');
}
function showShare() {
  createSeq++;
  state.revoked = false;
  sharePanel.classList.remove('revoked');
  sharePanel.hidden = false;
  shareOpts.hidden = false;
  shareLink.hidden = true;
  shareUrl.value = '';
  if (linkSummary) { linkSummary.hidden = true; linkSummary.textContent = ''; }
  if (shareClose) shareClose.hidden = true;
  if (reopenShare) reopenShare.hidden = true;
  if (manageBox) manageBox.hidden = true;
  setManageSaved('');
  collapseShareMore();
  const sysBtn0 = $('#sysShareBtn');
  if (sysBtn0) { sysBtn0.disabled = false; sysBtn0.textContent = '系统分享'; }
  const moreToggle0 = $('#linkMoreToggle');
  if (moreToggle0) moreToggle0.hidden = false;
  $('#copyBtn').disabled = false;
  $('#qrBtn').disabled = false;
  $('#revokeBtn').disabled = false;
  $('#revokeBtn').hidden = true;
  $('#makeLinkBtn').disabled = false;
  $('#makeLinkBtn').textContent = '生成链接';
  shareNote.classList.remove('bad');
  shareNote.textContent = '这封信长成一棵树了，选个有效期再生成链接';
  linkMeta.hidden = true;
  linkMeta.textContent = '';
  linkMeta.classList.remove('warn');
  setPassVisible($('#sharePass'), $('#sharePassEye'), false);
  setPassExpanded(false, false);
  updatePassTrigger();
  hint.hidden = true;
  setStagger('.share-opts > *', shareOpts);
  replay(shareOpts);
  updatePreLinkHint();
  updateOptsSummary();
  openModal(sharePanel, '#makeLinkBtn');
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
    to: normalizeName(toName.textContent),
    from: normalizeName(fromName.textContent),
    m: normalizeBody(letterText()),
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

async function fetchWithTimeout(url, opts = {}, ms = 10000) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), ms);
  try {
    return await fetch(url, { ...opts, signal: ac.signal });
  } catch (err) {
    reportClientError(err && err.name === 'AbortError' ? 'api_timeout' : 'api_network_failed');
    throw err;
  } finally { clearTimeout(timer); }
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
    try { data = await res.json(); } catch { /* ignore */ }
    const retryAfter = Number(res.headers.get('retry-after')) || 0;
    // 4xx 是用户输入/限流等正常业务响应（服务端另有分类计数），只在 5xx 时记为客户端可观测错误
    if (res.status >= 500) reportClientError('api_server_error');
    return { ok: res.ok, status: res.status, data, retryAfter };
  } catch (err) {
    reportClientError(err && err.name === 'AbortError' ? 'api_timeout' : 'api_network_failed');
    throw err;
  } finally { clearTimeout(timer); }
}

function updateOptionHints() {
  if (expHint) expHint.textContent = t('share.hint.exp.' + state.expires);
  if (viewsHint) {
    const n = Number(state.maxViews) || 0;
    viewsHint.textContent = n === 0 ? t('share.hint.views.0')
      : n === 1 ? t('share.hint.views.1') : t('share.hint.views.n', { n });
  }
  updateOptsSummary();
}
function applyShareOptionUI() {
  document.querySelectorAll('#sharePanel .chip[data-exp]').forEach(c => {
    const on = c.dataset.exp === state.expires;
    c.classList.toggle('is-on', on);
    c.setAttribute('aria-pressed', String(on));
  });
  document.querySelectorAll('#sharePanel .chip[data-views]').forEach(c => {
    const on = Number(c.dataset.views) === Number(state.maxViews);
    c.classList.toggle('is-on', on);
    c.setAttribute('aria-pressed', String(on));
  });
  updateOptionHints();
}
document.querySelectorAll('#sharePanel .chip[data-exp]').forEach(chip => {
  chip.addEventListener('click', () => {
    state.expires = chip.dataset.exp;
    applyShareOptionUI();
    scheduleDraftSave();
  });
});

document.querySelectorAll('#sharePanel .chip[data-views]').forEach(chip => {
  chip.addEventListener('click', () => {
    state.maxViews = Number(chip.dataset.views) || 0;
    applyShareOptionUI();
    scheduleDraftSave();
  });
});

/* 长链接降级提前估算：普通信短链失败时会退回 #l= 长链接，
   在生成前就按 payload 算出大概长度并提示，而不是生成后才告诉用户。 */
const LONG_LINK_WARN = 500;
function estimateFallbackLinkLength() {
  if ($('#sharePass').value.trim()) return 0; // 加密信只走短链，不退回长链接
  try { return makeLink().length; } catch { return 0; }
}
const PAYLOAD_NEAR_LIMIT = 380000;
function estimatePayloadBytes() {
  if ($('#sharePass').value.trim()) return 0; // 加密后的密文长度在本地无法直接估算
  try { return new TextEncoder().encode(JSON.stringify(payloadData())).length; } catch { return 0; }
}
function updatePreLinkHint() {
  if (!preLinkMeta) return;
  const bytes = estimatePayloadBytes();
  const len = estimateFallbackLinkLength();
  if (bytes > PAYLOAD_NEAR_LIMIT) {
    preLinkMeta.hidden = false;
    preLinkMeta.classList.add('warn');
    preLinkMeta.textContent = t('share.length.near', { kb: Math.round(bytes / 1024) });
  } else if (len > LONG_LINK_WARN) {
    preLinkMeta.hidden = false;
    preLinkMeta.classList.add('warn');
    preLinkMeta.textContent = '若短链生成失败，会退回约 ' + len.toLocaleString() + ' 个字符的长链接，容易被聊天软件截断，也会留在聊天记录、浏览器历史和剪贴板里；可换一张更小的照片或精简正文。';
  } else {
    preLinkMeta.hidden = true;
    preLinkMeta.textContent = '';
    preLinkMeta.classList.remove('warn');
  }
}
function updatePassTrigger() {
  if (!passToggle) return;
  const has = !!($('#sharePass') && $('#sharePass').value.trim());
  passToggle.textContent = has ? '已加密码' : '加个密码';
  passToggle.setAttribute('aria-label', has ? '已设密码，点击修改或清除' : '加个密码（可不填），点击展开');
  updateOptsSummary();
}
/* 密码区默认收起成右下角小字，点击才展开；不自动引导加密码 */
function setPassExpanded(open, moveFocus = true) {
  if (!passEntry || !passBox || !passToggle) return;
  passBox.hidden = !open;
  passEntry.classList.toggle('open', open);
  passToggle.setAttribute('aria-expanded', String(open));
  if (open) {
    if (moveFocus) setTimeout(() => {
      if (!passBox.hidden) { try { $('#sharePass').focus({ preventScroll: true }); } catch { /* ignore */ } }
    }, 30);
  } else {
    const ae = document.activeElement;
    if (moveFocus && (passEntry.contains(ae) || passBox.contains(ae))) {
      try { passToggle.focus({ preventScroll: true }); } catch { /* ignore */ }
    }
  }
}
$('#sharePass').addEventListener('input', () => {
  // 填了密码就意味着要加密：立刻用不含正文/姓名/照片的草稿覆盖本机旧草稿
  clearTimeout(draftTimer);
  saveDraft();
  updatePreLinkHint();
  updatePassTrigger();
});

let createSeq = 0;
let revokeSeq = 0;
function cancelCreateFlow() {
  createSeq++;
  const mb = $('#makeLinkBtn');
  if (mb) { mb.disabled = false; mb.textContent = '生成链接'; }
}
/* 生成前设置摘要：不展开「更多设置」也能看到当前有效期、次数与密码状态 */
function updateOptsSummary() {
  const el = $('#optsSummary');
  if (!el) return;
  const n = Number(state.maxViews) || 0;
  const views = n === 0 ? t('share.summary.views.0')
    : n === 1 ? t('share.summary.views.1') : t('share.summary.views.n', { n });
  const pass = ($('#sharePass') && $('#sharePass').value.trim()) ? '已加密码' : '不加密码';
  el.textContent = t('share.summary.exp.' + state.expires) + ' · ' + views + ' · ' + pass;
}
/* 「更多设置」折叠层：默认收起，展开状态用 aria-expanded 同步 */
function setShareMore(kind, open) {
  const isLink = kind === 'link';
  const panel = $(isLink ? '#linkMore' : '#optsMore');
  const toggle = $(isLink ? '#linkMoreToggle' : '#optsMoreToggle');
  if (!panel || !toggle) return;
  panel.hidden = !open;
  toggle.setAttribute('aria-expanded', String(open));
}
function collapseShareMore() {
  setShareMore('opts', false);
  setShareMore('link', false);
}
function bindShareMore(kind) {
  const isLink = kind === 'link';
  const panel = $(isLink ? '#linkMore' : '#optsMore');
  const toggle = $(isLink ? '#linkMoreToggle' : '#optsMoreToggle');
  if (!panel || !toggle) return;
  toggle.addEventListener('click', () => setShareMore(kind, panel.hidden));
}
bindShareMore('opts');
bindShareMore('link');

function setManageSaved(text, bad = false) {
  const st = $('#saveStatus');
  if (!st) return;
  st.textContent = text || '';
  st.hidden = !text;
  st.classList.toggle('bad', !!bad);
}
/* 生成成功后把管理入口收进本机信件盒（失败不影响分享流程，只提示用户手动保存） */
function saveBoxForLink(data, locked) {
  const nowSec = Math.floor(Date.now() / 1000);
  const rec = {
    id: data.id,
    theme: state.photo ? 'custom' : state.theme,
    to: locked ? '' : normalizeName(toName.textContent),
    from: locked ? '' : normalizeName(fromName.textContent),
    createdAt: nowSec,
    expiresAt: Number(data.expiresAt) || 0,
    maxViews: Number(data.maxViews) || Number(state.maxViews) || 0,
    locked,
    manage: data.manage,
    savedAt: nowSec,
    revokedAt: 0,
  };
  setManageSaved('正在加入本机信件盒…');
  return letterBox.put(rec).then(() => {
    if (state.remote && state.remote.id === data.id) {
      setManageSaved('已加入本机信件盒，可随时复制、撤回或导出');
    }
  }).catch(() => {
    if (state.remote && state.remote.id === data.id) {
      setManageSaved('这个浏览器没能保存到本机信件盒，请现在复制或导出管理入口', true);
      setShareMore('link', true);
    }
  });
}
function showLink(url, manage, locked, fallback) {
  clearDraft();
  state.revoked = false;
  sharePanel.classList.remove('revoked');
  shareOpts.hidden = true;
  shareLink.hidden = false;
  if (shareClose) shareClose.hidden = false;
  if (reopenShare) reopenShare.hidden = true;
  setStagger(':scope > *', shareLink);
  replay(shareLink);
  shareUrl.value = url;
  if (linkSummary) {
    linkSummary.hidden = false;
    linkSummary.textContent = shareSummaryText(!!fallback);
  }
  const qrBtn = $('#qrBtn');
  const qrBox = $('#shareQr');
  if (qrBtn) qrBtn.setAttribute('aria-expanded', 'false');
  if (qrBox) qrBox.hidden = true;
  const cardBtn = $('#cardBtn');
  const cardBoxEl = $('#shareCard');
  if (cardBtn) {
    cardBtn.setAttribute('aria-expanded', 'false');
    cardBtn.disabled = false;
    cardBtn.hidden = !manage; // 长链接写在地址里，没有可扫码的固定短链，不做分享卡片
  }
  if (cardBoxEl) cardBoxEl.hidden = true;
  const mbtn = $('#manageBtn');
  mbtn.hidden = !manage;
  mbtn.disabled = false; // 上一封撤回时禁用过，新链接要恢复可用
  if (manageBox) manageBox.hidden = !manage;
  const manageHint = $('#manageHint');
  if (manageHint) manageHint.hidden = !manage;
  const manageExport = $('#manageExportBtn');
  if (manageExport) { manageExport.hidden = !manage; manageExport.disabled = !manage; }
  const manageOpenBox = $('#manageOpenBox');
  if (manageOpenBox) manageOpenBox.hidden = !manage;
  setManageSaved(manage ? '正在加入本机信件盒…' : '');
  setShareMore('link', false);
  const sysBtn = $('#sysShareBtn');
  const canSysShare = typeof navigator.share === 'function';
  if (sysBtn) {
    sysBtn.hidden = !canSysShare;
    sysBtn.disabled = false;
    sysBtn.textContent = '系统分享';
  }
  const moreToggle = $('#linkMoreToggle');
  if (moreToggle) moreToggle.hidden = !(manage || (state.remote && state.remote.key));
  if (manage) mbtn.dataset.url = manage; else delete mbtn.dataset.url;
  const manageUrl = $('#manageUrl');
  if (manageUrl) { manageUrl.value = manage || ''; manageUrl.hidden = true; }
  $('#revokeBtn').hidden = !(state.remote && state.remote.key);
  $('#revokeBtn').disabled = false;
  $('#revokeBtn').textContent = '撤回';
  if (qrBtn) qrBtn.disabled = false;
  $('#copyBtn').disabled = false;
  $('#copyBtn').textContent = '复制链接';
  shareNote.classList.remove('bad');
  shareNote.textContent = fallback
    ? (state.maxViews ? t('share.note.fallback_once') : t('share.note.fallback'))
    : locked
      ? t('share.note.locked')
      : state.maxViews === 1
        ? t('share.note.once')
        : state.maxViews
          ? t('share.note.max', { n: state.maxViews })
          : t('share.note.ready');
  const longLink = url.length > 500;
  linkMeta.hidden = !(fallback || longLink);
  linkMeta.classList.toggle('warn', !!fallback);
  linkMeta.textContent = fallback
    ? t('share.linkmeta.fallback', { n: url.length.toLocaleString() })
    : longLink
      ? t('share.linkmeta.long', { n: url.length.toLocaleString() })
      : '';
  if (fallback) {
    reportClientError('long_link_fallback');
    toast(t('share.toast.fallback'), true, 3200);
  }
  setTimeout(() => { try { $('#copyBtn').focus({ preventScroll: true }); } catch { /* ignore */ } }, 40);
}

async function generateLink(pass, token) {
  const seq = ++createSeq;
  const btn = $('#makeLinkBtn');
  btn.disabled = true;
  btn.textContent = pass ? t('gen.busy_encrypt') : t('gen.busy_create');
  shareNote.classList.remove('bad');
  const stale = () => seq !== createSeq || state.mode !== 'compose' || state.phase === 'read' || shareOpts.hidden || state.busy;
  try {
    let body;
    const extra = state.maxViews ? { maxViews: state.maxViews } : {};
    if (token) extra.turnstileToken = token;
    if (pass) {
      if (!window.crypto || !crypto.subtle) {
        const e = new Error('no_crypto'); e.code = 'no_crypto'; throw e;
      }
      const sealed = await encryptPayload(JSON.stringify(payloadData()), pass);
      if (stale()) return;
      body = { payload: JSON.stringify(sealed), enc: 1, expires: state.expires, theme: state.theme, ...extra };
    } else {
      body = { payload: JSON.stringify(payloadData()), enc: 0, expires: state.expires, theme: state.theme, ...extra };
    }
    const r = await postJSON('/api/letters', body);
    // 请求返回时用户可能已经返回修改/重写/关闭面板：旧响应直接丢弃，不覆盖当前面板
    if (stale()) return;
    if (!r.ok || !r.data || !r.data.id) {
      const code = (r.data && r.data.error) || 'failed';
      const e = new Error(code);
      e.code = code;
      e.status = r.status;
      e.retryAfter = r.retryAfter || 0;
      e.reason = r.data && typeof r.data.reason === 'string' ? r.data.reason : '';
      throw e;
    }
    state.remote = { id: r.data.id, key: r.data.key, manage: r.data.manage, locked: !!pass, maxViews: state.maxViews };
    showLink(r.data.url, r.data.manage, !!pass);
    saveBoxForLink(r.data, !!pass);
  } catch (err) {
    if (seq !== createSeq || state.mode !== 'compose' || state.phase === 'read' || shareOpts.hidden) return;
    const status = err && err.status;
    const code = err && err.code;
    // 失败时把提示留在面板上（不是一闪而过的 toast），并保留草稿和「重试生成」按钮
    const failInline = (msg, label = t('gen.retry')) => {
      shareNote.classList.add('bad');
      shareNote.textContent = msg;
      btn.disabled = false;
      btn.textContent = label;
    };
    if (code === 'turnstile_required' || code === 'turnstile_failed') {
      if (!verifier.isConfigLoaded()) {
        // 配置没取到时反复提交只会死循环：明确提示，并把按钮变成“重试获取配置”
        failInline(t('gen.fail.turnstile_config'), t('gen.retry_config'));
        return;
      }
      failInline(t('gen.fail.turnstile'), t('gen.reverify'));
      return;
    }
    if (code === 'turnstile_unavailable') {
      failInline(t('gen.fail.turnstile_unavailable'));
      return;
    }
    if (pass) {
      // 加密只能配短链：退成长链接就等于把密码丢了。
      // 草稿仍留在当前页面，按失败原因给出明确说明，点「重试生成」即可，不需要重写。
      let msg;
      if (code === 'no_crypto') {
        msg = t('gen.fail.no_crypto');
      } else if (status === 429 || code === 'rate_limited') {
        const wait = Number(err && err.retryAfter) || 0;
        msg = wait ? t('gen.fail.enc_rate_wait', { wait }) : t('gen.fail.enc_rate');
      } else if (code === 'bad_payload' && err.reason === 'photo') {
        msg = t('gen.fail.enc_photo_rejected');
      } else if (status === 413 || code === 'too_large') {
        msg = err.reason === 'payload' && !state.photo
          ? t('gen.fail.too_large_body') : t('gen.fail.enc_too_large');
      } else if (status >= 400 && status < 500) {
        msg = code ? t('gen.fail.enc_bad_request_code', { reason: ERR_TEXT[code] || code }) : t('gen.fail.enc_bad_request');
      } else if (status >= 500) {
        msg = t('gen.fail.enc_server');
      } else {
        msg = t('gen.fail.enc_network');
      }
      failInline(msg);
      return;
    }
    if (status === 429 || code === 'rate_limited') {
      const wait = Number(err && err.retryAfter) || 0;
      failInline(wait ? t('gen.fail.rate_wait', { wait }) : t('gen.fail.rate'));
      return;
    }
    if (code === 'bad_payload' && err.reason === 'photo') {
      failInline(t('gen.fail.photo_rejected'));
      return;
    }
    if (status === 413 || code === 'too_large') {
      const msg = state.photo || err.reason === 'photo'
        ? t('gen.fail.too_large_photo') : t('gen.fail.too_large_body');
      failInline(msg);
      return;
    }
    if (status >= 400 && status < 500) {
      failInline(code ? t('gen.fail.bad_request_code', { reason: ERR_TEXT[code] || code }) : t('gen.fail.bad_request'));
      return;
    }
    // 只有网络断了、或者服务端出错，才退回把信写进链接的长链接
    state.remote = null;
    showLink(makeLink(), null, false, true);
  }
}

let startPending = false;
async function startMakeLink() {
  if (state.busy || startPending || !verifyPanel.hidden) return;
  const btn = $('#makeLinkBtn');
  if (btn.disabled) return;
  const startSeq = ++createSeq;
  startPending = true;
  let key = '';
  try { key = await verifier.loadConfig(); } finally {
    // eslint-disable-next-line require-atomic-updates -- 等配置期间请求串行标记保持，结束后复位
    startPending = false;
  }
  // 等配置期间用户可能已返回修改/重写：序号或面板状态变了就不再继续
  if (startSeq !== createSeq || state.busy || !verifyPanel.hidden || state.mode !== 'compose' || shareOpts.hidden) return;
  if (key === null) {
    // 配置接口失败：停留在这一步，不带着空 token 去撞服务端形成死循环
    shareNote.classList.add('bad');
    shareNote.textContent = t('gen.fail.turnstile_config');
    btn.disabled = false;
    btn.textContent = t('gen.retry_config');
    return;
  }
  shareNote.classList.remove('bad');
  updatePreLinkHint();
  if (passBox && !passBox.hidden) setPassExpanded(false, false);
  const pass = $('#sharePass').value.trim();
  // 一旦确定要加密，先把本机草稿降级为只含封面与选项（防止密码管理器自动填入没触发 input）
  if (pass) saveDraft();
  if (key) {
    verifier.open(key, pass);
    return;
  }
  // 站点没配 Turnstile（或配置没取到）：直接创建；若服务端启用了验证会返回 403 并提示重新验证
  await generateLink(pass, '');
}
// 分享选项包在 <form> 里：点「生成链接」或输入框里按回车都走 submit，支持键盘与密码管理器语义
shareOpts.addEventListener('submit', e => { e.preventDefault(); startMakeLink(); });

function shareTextFor() {
  if (state.remote && state.remote.locked) return t('share.share_text_locked');
  if (state.photo) return t('share.share_text_photo');
  return t('share.share_text_plain');
}
$('#sysShareBtn').addEventListener('click', async () => {
  const url = shareUrl.value;
  if (!url || typeof navigator.share !== 'function') return;
  const btn = $('#sysShareBtn');
  try {
    await navigator.share({ title: t('app.title'), text: shareTextFor(), url });
    toast(t('share.shared'));
    shareNote.textContent = t('share.shared_note');
    btn.textContent = t('share.shared_again');
    pop(btn);
  } catch (err) {
    if (err && err.name === 'AbortError') {
      shareNote.textContent = t('share.share_cancel');
      return;
    }
    toast('系统分享不可用，请改用「复制链接」', true);
  }
});

$('#copyBtn').addEventListener('click', async () => {
  const url = shareUrl.value;
  if (!url) return;

  let ok = false;
  try { await navigator.clipboard.writeText(url); ok = true; }
  catch {
    try { shareUrl.focus(); shareUrl.select(); ok = document.execCommand('copy'); }
    catch { ok = false; }
  }
  if (ok) {
    toast(t('share.copied_toast'));
    $('#copyBtn').textContent = t('share.copied');
    pop($('#copyBtn'));
    shareNote.textContent = url.length > 500 ? t('share.copied_long') : t('share.copied_note');
  } else {
    toast(t('share.copy_failed'), true);
    shareUrl.focus(); shareUrl.select();
  }
});

$('#qrBtn').addEventListener('click', async () => {
  const box = $('#shareQr');
  const btn = $('#qrBtn');
  if (!box || !btn) return;
  const open = box.hidden;
  if (!open) {
    box.hidden = true;
    btn.setAttribute('aria-expanded', 'false');
    return;
  }
  const url = shareUrl.value;
  if (!url) return;
  try {
    const svg = await makeQrSvg(url);
    const host = $('#shareQrBox');
    while (host.firstChild) host.removeChild(host.firstChild);
    host.appendChild(svg);
    // 二维码与分享卡片互斥展开，避免把抽屉撑得太长
    const cardBoxEl = $('#shareCard');
    if (cardBoxEl) cardBoxEl.hidden = true;
    const cardBtnEl = $('#cardBtn');
    if (cardBtnEl) cardBtnEl.setAttribute('aria-expanded', 'false');
    box.hidden = false;
    btn.setAttribute('aria-expanded', 'true');
  } catch {
    toast('二维码生成失败，请换用复制链接', true);
  }
});

function canShareImageFile(file) {
  try {
    return typeof navigator.share === 'function' && typeof navigator.canShare === 'function' &&
      !!file && navigator.canShare({ files: [file] });
  } catch { return false; }
}

async function drawShareCard() {
  const canvas = $('#shareCardCanvas');
  const url = shareUrl.value;
  if (!canvas || !url || !state.remote) return null;
  const matrix = await makeQrMatrix(url);
  // 等像素字体就绪再画，避免第一张卡片落到系统字体上
  try {
    if (document.fonts && document.fonts.load) await document.fonts.load('60px "Fusion Pixel"');
  } catch { /* 字体加载失败时用回退字体，不影响出图 */ }
  renderShareCard(canvas, {
    themeId: state.theme,
    photoCanvas: state.photo ? state.photo.canvas : null,
    to: normalizeName(toName.textContent || ''),
    from: normalizeName(fromName.textContent || ''),
    locked: !!(state.remote && state.remote.locked),
    url,
    matrix,
    date: new Date(),
  });
  canvas.setAttribute('aria-label', state.remote.locked
    ? '分享卡片预览：带密码的信，含封面与链接二维码'
    : '分享卡片预览：含封面、称呼与链接二维码');
  return canvas;
}

let cardSeq = 0;
$('#cardBtn').addEventListener('click', async () => {
  const box = $('#shareCard');
  const btn = $('#cardBtn');
  if (!box || !btn) return;
  if (!box.hidden) {
    box.hidden = true;
    btn.setAttribute('aria-expanded', 'false');
    return;
  }
  if (!shareUrl.value || !state.remote) return;
  const seq = ++cardSeq;
  btn.disabled = true;
  try {
    const canvas = await drawShareCard();
    if (!canvas || seq !== cardSeq || shareLink.hidden) return;
    // 与二维码互斥
    const qrBox = $('#shareQr');
    if (qrBox) qrBox.hidden = true;
    const qrBtn = $('#qrBtn');
    if (qrBtn) qrBtn.setAttribute('aria-expanded', 'false');
    box.hidden = false;
    btn.setAttribute('aria-expanded', 'true');
    try { box.scrollIntoView({ block: 'nearest' }); } catch { /* ignore */ }
    // 只有浏览器支持分享文件时才显示「分享图片」
    const shareBtn = $('#cardShare');
    if (shareBtn) {
      let file = null;
      try { file = new File([new Blob([], { type: 'image/png' })], 'shuxin-card.png', { type: 'image/png' }); } catch { file = null; }
      shareBtn.hidden = !canShareImageFile(file);
    }
  } catch {
    if (seq === cardSeq) toast('分享卡片生成失败，请改用复制链接或二维码', true);
  } finally {
    if (seq === cardSeq) btn.disabled = false;
  }
});

function cardFileName() {
  return 'shuxin-card-' + ((state.remote && state.remote.id) || 'letter') + '.png';
}

function canvasToPngBlob(canvas) {
  return new Promise(resolve => {
    try { canvas.toBlob(blob => resolve(blob || null), 'image/png'); }
    catch { resolve(null); }
  });
}

$('#cardSave').addEventListener('click', async () => {
  const canvas = $('#shareCardCanvas');
  if (!canvas) return;
  const blob = await canvasToPngBlob(canvas);
  if (!blob) { toast('图片保存失败，请长按卡片预览另存为图片', true); return; }
  try {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = cardFileName();
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => { try { URL.revokeObjectURL(url); } catch { /* ignore */ } }, 2000);
    toast('分享卡片已保存');
  } catch {
    toast('图片保存失败，请长按卡片预览另存为图片', true);
  }
});

$('#cardShare').addEventListener('click', async () => {
  const canvas = $('#shareCardCanvas');
  if (!canvas || typeof navigator.share !== 'function') return;
  const btn = $('#cardShare');
  try {
    const blob = await canvasToPngBlob(canvas);
    if (!blob) throw new Error('no_blob');
    const file = new File([blob], cardFileName(), { type: 'image/png' });
    if (typeof navigator.canShare === 'function' && !navigator.canShare({ files: [file] })) {
      toast('这个浏览器不能直接分享图片，请用「保存图片」', true);
      return;
    }
    await navigator.share({ files: [file], title: t('app.title'), text: shareTextFor() });
    toast(t('share.card_shared'));
    pop(btn);
  } catch (err) {
    if (err && err.name === 'AbortError') return;
    toast('图片分享不可用，请用「保存图片」', true);
  }
});

function legacyCopy(text) {
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0';
    document.body.appendChild(ta);
    ta.select();
    ta.setSelectionRange(0, text.length);
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  } catch { return false; }
}

$('#revokeBtn').addEventListener('click', async () => {
  const r = state.remote;
  if (!r || !r.key) return;
  if (!confirm('撤回后这个链接就打不开了，确定吗？')) return;
  const btn = $('#revokeBtn');
  btn.disabled = true;
  const seq = ++revokeSeq;
  try {
    const res = await postJSON('/api/letters/' + r.id + '/revoke', { key: r.key });
    // 期间若已重写/返回或切换了另一封信，迟到的撤回响应不再改当前面板
    if (seq !== revokeSeq || state.remote !== r || shareLink.hidden) return;
    if (res.ok) {
      clearDraft();
      state.revoked = true;
      letterBox.update(r.id, { revokedAt: Math.floor(Date.now() / 1000) }).catch(() => { /* 记录不存在或不可用时忽略 */ });
      shareUrl.value = '';
      if (linkSummary) { linkSummary.hidden = false; linkSummary.textContent = t('share.summary.revoked'); }
      shareNote.textContent = t('share.revoked_note');
      $('#copyBtn').disabled = true;
      const qrBtn = $('#qrBtn');
      if (qrBtn) { qrBtn.disabled = true; qrBtn.setAttribute('aria-expanded', 'false'); }
      const qrBox = $('#shareQr');
      if (qrBox) qrBox.hidden = true;
      const sysBtn = $('#sysShareBtn');
      if (sysBtn) sysBtn.disabled = true;
      const cardBtnEl = $('#cardBtn');
      if (cardBtnEl) { cardBtnEl.disabled = true; cardBtnEl.setAttribute('aria-expanded', 'false'); }
      const cardBoxEl = $('#shareCard');
      if (cardBoxEl) cardBoxEl.hidden = true;
      // 管理链接与复制/二维码一致进入终态：禁用按钮、清掉密钥链接、隐藏整个管理区
      const mbtn = $('#manageBtn');
      if (mbtn) { mbtn.disabled = true; delete mbtn.dataset.url; }
      const manageUrl = $('#manageUrl');
      if (manageUrl) { manageUrl.value = ''; manageUrl.hidden = true; }
      const manageHint = $('#manageHint');
      if (manageHint) manageHint.hidden = true;
      if (manageBox) manageBox.hidden = true;
      const rbtn = $('#revokeBtn');
      rbtn.disabled = true;
      rbtn.textContent = '已撤回';
      linkMeta.hidden = true;
      linkMeta.textContent = '';
      toast('已撤回');
    } else {
      btn.disabled = false;
      toast('撤回没成功，稍后再试', true);
    }
  } catch {
    if (seq !== revokeSeq || state.remote !== r) return;
    btn.disabled = false;
    toast('网络没接通，稍后再试', true);
  }
});

$('#manageBtn').addEventListener('click', async () => {
  const url = $('#manageBtn').dataset.url;
  if (!url) return;
  let ok = false;
  try { await navigator.clipboard.writeText(url); ok = true; }
  catch { ok = legacyCopy(url); }
  if (ok) toast('管理链接已复制，存好可以用它撤回');
  else {
    // 复制失败不能是死路：把管理链接直接显示出来，供长按/手动全选复制
    const box = $('#manageUrl');
    if (box) {
      box.value = url;
      box.hidden = false;
      try { box.focus({ preventScroll: false }); box.select(); } catch { /* ignore */ }
    }
    toast('复制失败，请在下面长按选中管理链接手动复制', true, 3200);
  }
});

/* 离开当前这封信时把管理密钥、长链接等从隐藏 DOM 里清掉，避免残留到下一封/被同页脚本读到 */
function clearShareLinkDom() {
  shareUrl.value = '';
  if (linkSummary) { linkSummary.hidden = true; linkSummary.textContent = ''; }
  const mbtn = $('#manageBtn');
  if (mbtn) { mbtn.hidden = true; delete mbtn.dataset.url; }
  const manageUrl = $('#manageUrl');
  if (manageUrl) { manageUrl.value = ''; manageUrl.hidden = true; }
  const manageHint = $('#manageHint');
  if (manageHint) manageHint.hidden = true;
  const manageExport = $('#manageExportBtn');
  if (manageExport) { manageExport.hidden = true; delete manageExport.dataset.url; }
  const manageOpenBox = $('#manageOpenBox');
  if (manageOpenBox) manageOpenBox.hidden = true;
  setManageSaved('');
  if (manageBox) manageBox.hidden = true;
  setShareMore('link', false);
  const sysBtn = $('#sysShareBtn');
  if (sysBtn) { sysBtn.hidden = true; sysBtn.disabled = false; sysBtn.textContent = '系统分享'; }
  // 卡片里画着这封信的二维码与称呼：离开发布面板时收起并擦掉，避免残留在隐藏 DOM 里
  cardSeq++;
  const cardBoxEl = $('#shareCard');
  if (cardBoxEl) cardBoxEl.hidden = true;
  const cardBtnEl = $('#cardBtn');
  if (cardBtnEl) { cardBtnEl.setAttribute('aria-expanded', 'false'); cardBtnEl.disabled = false; cardBtnEl.hidden = true; }
  const cardCanvas = $('#shareCardCanvas');
  if (cardCanvas) { try { cardCanvas.getContext('2d').clearRect(0, 0, cardCanvas.width, cardCanvas.height); } catch { /* ignore */ } }
}

$('#shareUrl').addEventListener('focus', () => { try { $('#shareUrl').select(); } catch { /* ignore */ } });

/* 从分享面板回到编辑：保留照片、主题、姓名和正文，不重新播撕纸/长树动画 */
function backToEdit() {
  if (state.busy) return;
  cancelCreateFlow();
  revokeSeq++;
  if (state.remote && !shareLink.hidden && !state.revoked) {
    if (!confirm('返回修改后，已经生成的链接仍然能打开旧内容，不会跟着更新。确定返回吗？')) return;
  }
  state.busy = true;
  clearTimeout(commit._hangTimer);
  state.remote = null;
  state.sealed = null;
  state.opened = false;
  closeModal(sharePanel, false);
  shareOpts.hidden = false;
  shareLink.hidden = true;
  collapseShareMore();
  setPassExpanded(false, false);
  updatePassTrigger();
  clearShareLinkDom();
  linkMeta.hidden = true;
  linkMeta.textContent = '';
  linkMeta.classList.remove('warn');
  if (linkSummary) { linkSummary.hidden = true; linkSummary.textContent = ''; }
  readDock.hidden = true;
  if (flipHint) flipHint.hidden = true;
  hideReadOpening();
  if (shareClose) shareClose.hidden = true;
  if (reopenShare) reopenShare.hidden = true;
  state.revoked = false;
  cardBox.classList.remove('drop-ok');
  fx.clear();
  resetDrag();
  cardBox.classList.remove('hanging', 'dropping', 'lifting');
  hangFactorNow = 0;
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
  state.payload = null;
  state.meta = null;
  photoReq++;
  clearCardA11y();
  setFlipped(false);
  dock.classList.remove('gone');
  under.style.opacity = '';
  under.style.pointerEvents = '';
  under.style.visibility = '';
  doneBtn.hidden = true;
  syncBreakVisibility();
  letter.classList.remove('is-scroll');
  letter.readOnly = false;
  updateCounts();
  layout();
  scheduleDraftSave();
  toWriting(true);
}
$('#editBtn').addEventListener('click', backToEdit);
$('#editBtn2').addEventListener('click', backToEdit);

function resetCompose() {
  if (state.busy) return;
  cancelCreateFlow();
  revokeSeq++;
  clearDraft();
  clearTimeout(commit._hangTimer);
  clearTimeout(toWriting._focusTimer);
  photoReq++;
  state.mode = 'compose';
  app.dataset.mode = 'compose';
  state.payload = null;
  state.meta = null;
  fx.clear();
  letter.value = '';
  letter.readOnly = false;
  toName.textContent = ''; fromName.textContent = '';
  state.photo = null;
  clearOwnPhoto();
  state.theme = 'leaves';
  state.remote = null;
  state.revoked = false;
  state.sealed = null;
  paintAll();
  closeModal(sharePanel, false);
  sharePanel.classList.remove('revoked');
  shareOpts.hidden = false;
  shareLink.hidden = true;
  if (shareClose) shareClose.hidden = true;
  if (reopenShare) reopenShare.hidden = true;
  if (manageBox) manageBox.hidden = true;
  clearShareLinkDom();
  linkMeta.hidden = true;
  linkMeta.textContent = '';
  linkMeta.classList.remove('warn');
  draftPhotoDropped = false;
  $('#sharePass').value = '';
  setPassVisible($('#sharePass'), $('#sharePassEye'), false);
  setPassExpanded(false, false);
  updatePassTrigger();
  lastLetterGood = '';
  overflowWarned = false;
  fitText();
  updateCounts();
  state.expires = '30d';
  state.maxViews = 0;
  applyShareOptionUI();
  if (preLinkMeta) { preLinkMeta.hidden = true; preLinkMeta.textContent = ''; preLinkMeta.classList.remove('warn'); }
  resetDrag();
  cancelTilt();
  cardBox.classList.remove('hanging', 'dropping', 'lifting');
  hangFactorNow = 0;
  cardBox.style.top = '';
  cardBox.style.removeProperty('--hang-shot');
  card.style.transition = '';
  card.style.opacity = '1';
  card.classList.remove('gone');
  app.dataset.phase = 'edit';
  state.phase = 'edit';
  state.busy = false;
  state.opened = false;
  readDock.hidden = true;
  hint.hidden = true;
  if (flipHint) flipHint.hidden = true;
  hideReadOpening();
  cardBox.classList.remove('drop-ok');
  if (linkSummary) { linkSummary.hidden = true; linkSummary.textContent = ''; }
  syncPhotoControls();
  clearCardA11y();
  setFlipped(false);
  dock.classList.remove('gone');
  under.style.opacity = '';
  under.style.pointerEvents = '';
  under.style.visibility = '';
  syncBreakVisibility();
  layout();
  window.scrollTo(0, 0);
  fx.ambient(byId(state.theme));
  setTimeout(() => { try { $('#flipBtn').focus({ preventScroll: true }); } catch { /* ignore */ } }, 30);
}
function confirmAgain() {
  if (state.busy) return false;
  const hasWork = !!(letter.value.trim() || normalizeName(toName.textContent || '') || normalizeName(fromName.textContent || '') ||
    state.photo || state.remote || readDraft());
  if (hasWork && !confirm(t('again.confirm'))) return false;
  return true;
}
$('#againBtn').addEventListener('click', () => { if (confirmAgain()) resetCompose(); });
$('#againBtn2').addEventListener('click', () => { if (confirmAgain()) resetCompose(); });
if (shareClose) shareClose.addEventListener('click', () => {
  if (state.phase !== 'done') return;
  closeModal(sharePanel, false);
  if (reopenShare) reopenShare.hidden = false;
  toast('已收起面板；点「分享链接」可以随时回来', false, 2600);
});
if (reopenShare) reopenShare.addEventListener('click', () => {
  if (state.phase !== 'done') return;
  sharePanel.hidden = false;
  reopenShare.hidden = true;
  openModal(sharePanel, '#copyBtn');
});
if (qrSave) qrSave.addEventListener('click', () => {
  const svg = $('#shareQrBox svg');
  if (!svg) return;
  try {
    const src = new window.XMLSerializer().serializeToString(svg);
    const url = URL.createObjectURL(new Blob([src], { type: 'image/svg+xml' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = 'shuxin-qr-' + ((state.remote && state.remote.id) || 'letter') + '.svg';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => { try { URL.revokeObjectURL(url); } catch { /* ignore */ } }, 1500);
    toast('二维码已保存');
  } catch {
    toast('保存二维码失败，请长按或截图保存', true);
  }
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

/* 各种"打不开"都收在这里，别让人对着空白页发呆 */
const GONE = {
  missing: ['这封信没能打开', '链接可能不完整，或者这封信已经不在了。'],
  revoked: ['这封信被撤回了', '写信的人把链接收回去了，现在打不开了。'],
  expired: ['这封信过期了', '它只保留到写信人设定的时间。'],
  limit: ['这封信已经看过了', '写信人设置的打开次数已经用完。'],
  offline: ['网络没接通', '检查一下网络，再刷新一次试试。'],
  old: ['浏览器有点旧', '这封信在你的浏览器里解密，请换新版 Chrome 或 Safari 打开。'],
  internal: ['服务暂时不可用', '稍后再刷新一次试试。'],
  bad_payload: ['这封信没能打开', '链接里的内容不完整或已损坏，可以让对方重发一次。'],
};
// 前后端错误码统一在这里对齐：别名归到同一页，写操作统一用 ERR_TEXT
const GONE_ALIAS = { not_found: 'missing', bad_request: 'missing', unauthorized: 'missing' };
const ERR_TEXT = {
  rate_limited: '今天写得有点多，过一会儿再试',
  too_large: '这封信太大了，换一张小一点的照片试试',
  bad_payload: '信件内容不完整，返回修改检查一下再生成',
  bad_theme: '封面主题有问题，重新选一个封面试试',
  bad_expires: '有效期选项有问题，重新选一下',
  bad_max_views: '打开次数选项有问题，重新选一下',
  bad_request: '这封信的参数有点问题，刷新页面再试一次',
  internal: '服务暂时不可用，稍后再试',
  preview_readonly: '这是预览环境，只读展示，不能生成、撤回或清理信件',
};

function showGone(kind) {
  kind = GONE_ALIAS[kind] || kind;
  const [title, note] = GONE[kind] || GONE.missing;
  state.mode = 'broken';
  app.dataset.mode = 'broken';
  app.dataset.phase = 'broken';
  clearCardA11y();
  cardBox.style.display = 'none';
  dock.hidden = true;
  under.hidden = true;
  readDock.hidden = true;
  hint.hidden = true;
  if (flipHint) flipHint.hidden = true;
  hideReadOpening();
  if (shareClose) shareClose.hidden = true;
  if (reopenShare) reopenShare.hidden = true;
  cardBox.classList.remove('drop-ok');
  closeModal(sharePanel, false);
  closeModal(lockPanel, false);
  $('#aboutBtn').hidden = true;
  document.querySelector('.wordmark').hidden = true;
  const box = $('#broken');
  box.querySelector('.broken-title').textContent = title;
  box.querySelector('.broken-note').textContent = note;
  box.hidden = false;
  setTimeout(() => {
    const act = box.querySelector('a.pill, button');
    if (act) { try { act.focus({ preventScroll: true }); } catch { /* ignore */ } }
  }, 40);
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

let readOpeningTimer = 0;
function hideReadOpening() {
  if (readOpeningTimer) { clearTimeout(readOpeningTimer); readOpeningTimer = 0; }
  if (readOpening) readOpening.hidden = true;
}
/* 弱网时给一行 aria-live 状态；延迟 600ms 再显示，快网不会闪一下 */
function armReadOpening() {
  hideReadOpening();
  if (!readOpening) return;
  readOpeningTimer = setTimeout(() => {
    readOpeningTimer = 0;
    if (state.mode === 'read') readOpening.hidden = false;
  }, 600);
}

async function bootShort(id) {
  state.mode = 'read';
  app.dataset.mode = 'read';
  app.dataset.phase = 'read';
  clearCardA11y();
  dock.hidden = true;
  under.hidden = true;
  hint.hidden = true;
  if (flipHint) flipHint.hidden = true;
  closeModal(sharePanel, false);
  armReadOpening();

  let res;
  // 网络一直不回应时别让页面空转：12 秒后按离线提示，用户刷新即可重试
  try { res = await fetchWithTimeout('/api/letters/' + id, { cache: 'no-store' }, 12000); }
  catch { hideReadOpening(); return showGone('offline'); }
  hideReadOpening();

  if (!res.ok) {
    let err = {};
    try { err = await res.json(); } catch { /* ignore */ }
    return showGone(err.error || 'missing');
  }

  let meta = {};
  try { meta = JSON.parse(decodeURIComponent(res.headers.get('x-letter-meta') || '%7B%7D')); } catch { /* ignore */ }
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
  setPassVisible(lockPass, $('#lockPassEye'), false);
  setStagger(':scope > *', lockPanel);
  replay(lockPanel);
  openModal(lockPanel, lockPass, 220);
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
    let data;
    try {
      data = JSON.parse(await decryptPayload(state.sealed, pass));
    } catch {
      // 只有解密/解析密文失败才提示密码不对
      reportClientError('unlock_failed');
      lockErr.hidden = false;
      lockPanel.classList.remove('shake');
      void lockPanel.offsetWidth;
      lockPanel.classList.add('shake');
      lockPass.select();
      return;
    }
    // 解密成功后关掉锁面板；后面渲染/树动画出错不能再误报“密码不对”，而是给出可操作的错误页
    closeModal(lockPanel, false);
    try {
      await bootReader(data);
    } catch {
      reportClientError('unlock_render_failed');
      showGone('internal');
    }
  } finally {
    // eslint-disable-next-line require-atomic-updates -- unlocking 是解锁过程的单飞标记，finally 复位
    unlocking = false;
    btn.disabled = false;
    btn.textContent = '打开';
  }
}
// 密码锁是 <form>：点「打开」或输了密码按回车都会触发 submit，避免重复绑定导致解锁跑两次
lockPanel.addEventListener('submit', e => { e.preventDefault(); unlock(); });

async function bootReader(data) {
  if (!data || typeof data !== 'object' || typeof data.m !== 'string' || !data.m.trim()) {
    return showGone('bad_payload');
  }
  state.mode = 'read';
  app.dataset.mode = 'read';
  app.dataset.phase = 'read';
  state.theme = themeOf(typeof data.t === 'string' ? data.t : '').id;
  state.payload = data;
  $('#aboutBtn').hidden = true;
  dock.hidden = true;
  under.hidden = true;
  closeModal(sharePanel, false);
  card.classList.add('gone');
  card.style.opacity = '0';

  if (typeof data.p === 'string' && data.p && data.p.length <= 400000 && /^data:image\//.test(data.p)) {
    const img = new Image();
    img.alt = '信里附上的照片';
    img.decoding = 'async';
    img.src = data.p;
    await new Promise(r => { img.onload = r; img.onerror = r; });
    if (img.width) {
      const c = photoFromImage(img);
      state.photo = { canvas: c, source: c, rotation: 0, focus: .5 };
    }
  }
  paintAll();

  // 收信人 / 署名留空时不要露出"名字""你的名字"这种占位符；旧/坏数据里可能是非字符串
  const to = typeof data.to === 'string' ? normalizeName(data.to) : '';
  const from = typeof data.from === 'string' ? normalizeName(data.from) : '';
  toName.textContent = to || '朋友';
  fromName.textContent = from;
  const replyBtn = $('#replyBtn');
  if (replyBtn) {
    replyBtn.hidden = !from;
    replyBtn.href = from
      ? './?write=1&to=' + encodeURIComponent(from) + '&theme=' + encodeURIComponent(state.theme)
      : './';
  }
  const sign = document.querySelector('.writing .sign');
  if (sign) sign.hidden = !from;
  letter.value = normalizeBody(data.m);
  // 阅读端只读：避免点纸面滚动时弹出键盘或误改内容；只读不影响滚动和选中复制
  letter.readOnly = true;
  fitText({ read: true });
  updateCounts();
  setFlipped(false);
  toName.setAttribute('contenteditable', 'false');
  fromName.setAttribute('contenteditable', 'false');

  await growReader();
}

async function growReader() {
  card.classList.add('gone');
  card.style.opacity = '0';
  readDock.hidden = true;
  hint.hidden = true;
  if (flipHint) flipHint.hidden = true;
  state.opened = false;
  syncCardA11y();
  fx.stopAmbient();
  const th = byId(state.theme);
  // 横屏时卡片被摆在偏左的位置，树也要跟着挪，否则树在中间、卡片在左边
  const landscape = window.innerWidth > window.innerHeight && window.innerHeight < 560;
  const bx = landscape ? window.innerWidth * .32 : window.innerWidth / 2;
  // 每次打开/再长一次都用新的种子，树形在受控范围内随机变化
  await fx.grow({ theme: th, seed: randomSeed(), baseX: bx, baseY: window.innerHeight * .93, photo: state.photo ? state.photo.canvas : null });
  resetDrag();
  cancelTilt();
  card.classList.remove('gone');
  cardBox.classList.add('hanging');
  hangCard(.46);
  card.style.opacity = '1';
  setFlipped(false);
  cardBox.classList.add('dropping');
  setTimeout(() => cardBox.classList.remove('dropping'), 950);
  if (flipHint) flipHint.hidden = false;
  placeFlipHint();
  hint.textContent = t('read.flip_hint');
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
  try {
    const res = await fetchWithTimeout('/api/letters/' + id + '/opened', { method: 'POST', cache: 'no-store' }, 8000);
    // 5xx 说明这次可能没记上，允许之后"再长一次"时补报；429/410 不再重试
    // eslint-disable-next-line require-atomic-updates -- 5xx 允许之后“再长一次”时补报打开次数
    if (res.status >= 500) openedReported = false;
  } catch {
    // eslint-disable-next-line require-atomic-updates -- 网络失败同样允许补报
    openedReported = false;
  }
}

function openLetter() {
  if (state.opened) return;
  // 上锁的信还没解锁、或者没有可用内容时，不要把空白信纸翻出来
  if (!lockPanel.hidden || !state.payload) return;
  state.opened = true;
  syncCardA11y();
  hint.hidden = true;
  if (flipHint) flipHint.hidden = true;
  // 阅读端不裁字，超长的信要让人知道还能往下滑
  if (letter.classList.contains('is-scroll')) {
    setTimeout(() => toast('这封信有点长：可在纸面滑动，也可以点下方「阅读模式」看大字', false, 3600), 1200);
  }
  fx.clear();
  resetDrag();
  cardBox.classList.remove('hanging');
  cardBox.style.top = '';
  layout();
  // 从枝头摘下来：先轻轻抬起、摆正，再翻到正面
  if (!still()) {
    cardBox.classList.add('lifting');
    setTimeout(() => cardBox.classList.remove('lifting'), 900);
  }
  const focusScrollable = () => {
    if (letter.classList.contains('is-scroll')) {
      try { letter.focus({ preventScroll: true }); } catch { /* ignore */ }
    }
  };
  if (still()) { setFlipped(true); readDock.hidden = false; setTimeout(focusScrollable, 60); return; }
  setTimeout(() => setFlipped(true), 260);
  setTimeout(focusScrollable, 360);
  setTimeout(() => { readDock.hidden = false; }, 900);
}

if (flipHint) flipHint.addEventListener('click', () => openLetter());

$('#regrowBtn').addEventListener('click', () => {
  if (state.busy) return;
  readDock.hidden = true;
  state.opened = false;
  card.classList.add('gone');
  card.style.opacity = '0';
  layout();
  // 与解锁后渲染失败一致：长树失败走错误页，不卡在等待文案/空白卡片
  setTimeout(() => {
    growReader().catch(() => {
      reportClientError('regrow_failed');
      showGone('internal');
    });
  }, 120);
});

/* ---------- 其它 ---------- */
const helpDialog = $('#help');
let helpReturnFocus = null;
let helpFocusTimer = 0;
function visibleInDialog(el) {
  // 关闭中的 dialog 没有 layout 对象：先查 isConnected/样式可见，再取 client rects
  return !!(el && el.isConnected && el.getClientRects().length > 0);
}
function focusIfVisible(el, fallback) {
  const target = visibleInDialog(el) ? el : (visibleInDialog(fallback) ? fallback : null);
  if (!target) return;
  try { target.focus({ preventScroll: true }); } catch { /* ignore */ }
}
/* 弹窗内 Tab 循环；只在弹窗打开、元素有布局时把焦点圈在弹窗里 */
function trapDialogTab(dialog, e) {
  if (e.key !== 'Tab' || !dialog.open) return;
  const items = [...dialog.querySelectorAll('a[href], button:not([disabled]), input:not([disabled]), [tabindex]:not([tabindex="-1"])')]
    .filter(el => visibleInDialog(el));
  if (!items.length) { e.preventDefault(); return; }
  const first = items[0], last = items[items.length - 1];
  const active = document.activeElement;
  if (active === dialog || (e.shiftKey && active === first)) {
    e.preventDefault(); (e.shiftKey ? last : first).focus();
  } else if (!e.shiftKey && active === last) {
    e.preventDefault(); first.focus();
  } else if (!dialog.contains(active)) {
    e.preventDefault(); first.focus();
  }
}
function openHelp() {
  helpReturnFocus = document.activeElement && typeof document.activeElement.focus === 'function'
    ? document.activeElement : $('#aboutBtn');
  helpDialog.showModal();
  clearTimeout(helpFocusTimer);
  helpFocusTimer = setTimeout(() => {
    helpFocusTimer = 0;
    if (!helpDialog.open) return;
    focusIfVisible($('#helpClose'));
  }, 0);
}
function closeHelp() {
  clearTimeout(helpFocusTimer);
  helpFocusTimer = 0;
  // 先把焦点从弹窗里拿走再 close，避免浏览器对即将 display:none 的节点做焦点/布局查询时报错
  const active = document.activeElement;
  if (active && helpDialog.contains(active) && typeof active.blur === 'function') {
    try { active.blur(); } catch { /* ignore */ }
  }
  if (helpDialog.open) helpDialog.close();
}
function closeOnBackdrop(dialog, close) {
  dialog.addEventListener('click', e => {
    if (e.target !== dialog) return;
    // 点在弹窗内边距（padding）上 target 也是 dialog，只有点在外面的遮罩上才关闭
    const r = dialog.getBoundingClientRect();
    if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) close();
  });
}
$('#aboutBtn').addEventListener('click', openHelp);
$('#helpClose').addEventListener('click', closeHelp);
closeOnBackdrop(helpDialog, closeHelp);
helpDialog.addEventListener('close', () => {
  clearTimeout(helpFocusTimer);
  helpFocusTimer = 0;
  const back = helpReturnFocus;
  helpReturnFocus = null;
  if (!back || !back.isConnected) return;
  // 等一帧再还焦点：此时弹窗已彻底关闭，返回按钮也有布局
  const raf = window.requestAnimationFrame || (fn => setTimeout(fn, 16));
  raf(() => focusIfVisible(back, $('#aboutBtn')));
});
helpDialog.addEventListener('keydown', e => trapDialogTab(helpDialog, e));

/* ---------- 离开未寄出的信：站内自定义确认 ----------
   站内链接（隐私说明、写一封等）先弹自己的对话框，明确区分「保留草稿离开 / 放弃草稿 / 继续写」；
   刷新、关标签等浏览器级离开仍由 beforeunload 兜底，且只在有实质内容时才触发。 */
const leaveDialog = $('#leaveDialog');
let leavePendingHref = '';
let leaveApproved = false;
let leaveReturnFocus = null;
let leaveFocusTimer = 0;
function leaveMessage() {
  const note = $('#leaveNote');
  if (!note) return;
  const pass = $('#sharePass') && $('#sharePass').value.trim();
  note.textContent = pass
    ? '草稿会留在这个标签页里（含密码时不保存正文和姓名）；离开后回来还能接着写，也可以现在放弃草稿。'
    : '这封信会自动留在当前标签页的草稿里，离开后回来还能接着写；也可以现在放弃草稿。';
}
function openLeave(href) {
  leavePendingHref = href;
  if (helpDialog.open) closeHelp();
  leaveReturnFocus = document.activeElement && typeof document.activeElement.focus === 'function'
    ? document.activeElement : $('#writeBtn');
  leaveMessage();
  if (!leaveDialog.open) leaveDialog.showModal();
  clearTimeout(leaveFocusTimer);
  leaveFocusTimer = setTimeout(() => {
    leaveFocusTimer = 0;
    if (!leaveDialog.open) return;
    focusIfVisible($('#leaveKeep'), $('#leaveStay'));
  }, 0);
}
function closeLeave() {
  clearTimeout(leaveFocusTimer);
  leaveFocusTimer = 0;
  const active = document.activeElement;
  if (active && leaveDialog.contains(active) && typeof active.blur === 'function') {
    try { active.blur(); } catch { /* ignore */ }
  }
  if (leaveDialog.open) leaveDialog.close();
}
function goPendingHref() {
  const href = leavePendingHref || './';
  leavePendingHref = '';
  // 已明确选择离开：同页跳转不要再触发浏览器的原生确认
  leaveApproved = true;
  location.href = href;
}
$('#leaveKeep').addEventListener('click', () => {
  saveDraft();
  goPendingHref();
});
$('#leaveDiscard').addEventListener('click', () => {
  clearDraft();
  goPendingHref();
});
$('#leaveStay').addEventListener('click', closeLeave);
closeOnBackdrop(leaveDialog, closeLeave);
leaveDialog.addEventListener('keydown', e => trapDialogTab(leaveDialog, e));
leaveDialog.addEventListener('close', () => {
  clearTimeout(leaveFocusTimer);
  leaveFocusTimer = 0;
  const back = leaveReturnFocus;
  leaveReturnFocus = null;
  leavePendingHref = '';
  if (!back || !back.isConnected) return;
  const raf = window.requestAnimationFrame || (fn => setTimeout(fn, 16));
  raf(() => focusIfVisible(back));
});
/* 拦截站内链接：有未发送内容时先走站内确认，而不是直接跳走或弹浏览器原生框 */
document.addEventListener('click', e => {
  if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
  const a = e.target && e.target.closest ? e.target.closest('a[href]') : null;
  if (!a || a.target === '_blank' || a.hasAttribute('download')) return;
  const raw = a.getAttribute('href') || '';
  if (!raw || raw.startsWith('#') || /^(mailto:|tel:|javascript:)/i.test(raw)) return;
  let url;
  try { url = new URL(raw, location.href); } catch { return; }
  if (url.origin !== location.origin) return;
  if (url.pathname === location.pathname && url.search === location.search && url.hash === location.hash) return;
  if (!hasUnsavedWork()) return;
  e.preventDefault();
  saveDraft();
  openLeave(url.href);
});

/* 密码显示/隐藏 */
function setPassVisible(input, btn, visible) {
  if (!input || !btn) return;
  input.type = visible ? 'text' : 'password';
  btn.textContent = visible ? '隐藏' : '显示';
  btn.setAttribute('aria-label', visible ? '隐藏密码' : '显示密码');
  btn.setAttribute('aria-pressed', String(visible));
}
function bindPassToggle(input, btn) {
  if (!input || !btn) return;
  btn.addEventListener('click', e => {
    e.preventDefault();
    setPassVisible(input, btn, input.type === 'password');
  });
}
bindPassToggle($('#sharePass'), $('#sharePassEye'));
bindPassToggle($('#lockPass'), $('#lockPassEye'));
// 右下角极淡的「加个密码」：点击展开完整密码区，点外面或 Esc 收起
if (passToggle && passBox) {
  passToggle.addEventListener('click', () => setPassExpanded(passBox.hidden, true));
  const passClose = $('#passClose');
  if (passClose) passClose.addEventListener('click', () => setPassExpanded(false, true));
  passEntry.addEventListener('keydown', e => {
    if (e.key === 'Escape' && !passBox.hidden) {
      e.preventDefault();
      e.stopPropagation();
      setPassExpanded(false, true);
    }
  });
  passBox.addEventListener('keydown', e => {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      setPassExpanded(false, true);
    }
  });
  // 点外面收起密码区：用 click 而不是 pointerdown，避免底部抽屉里布局先收起、
  // 按钮在 mousedown/mouseup 之间移位导致这次点击落空（例如展开密码后直接点「生成链接」）
  document.addEventListener('click', e => {
    if (!passBox.hidden && !passEntry.contains(e.target) && !passBox.contains(e.target)) setPassExpanded(false, false);
  }, true);
  updatePassTrigger();
}
// 重新输入时先把"密码不对"收起来，别让旧错误一直挂着
lockPass.addEventListener('input', () => { lockErr.hidden = true; });

/* 指针倾斜 + 整卡拖拽：两个运动模型共用一条 UI RAF
   - 倾斜：目标值 pointermove 时更新，当前值每帧用 1-exp(-k·dt) 收敛；离开后目标回 0 自然衰减
   - 拖拽：指针捕获；位移/旋转有边界；松手后用弹簧（位置 + 角度）带初速回弹 */
const tilt = { tx: 0, ty: 0, gx: 0, gy: 0, tTx: 0, tTy: 0, tGx: 0, tGy: 0 };
const drag = {
  down: false, active: false, rebound: false, moved: false, justDragged: false,
  id: 0, type: 'mouse', sx: 0, sy: 0, px: 0, py: 0, pt: 0,
  x: 0, y: 0, vx: 0, vy: 0, rot: 0, vrot: 0, trot: 0,
  maxX: 72, maxUp: 48, maxDown: 32,
};
let uiRaf = 0, uiLast = 0;

function canDrag() {
  return state.mode === 'compose' && state.phase === 'edit' && !state.busy && !still() &&
    !document.hidden && !cardBox.classList.contains('hanging');
}
function clearDragVars() {
  cardBox.style.removeProperty('--dx');
  cardBox.style.removeProperty('--dy');
  cardBox.style.removeProperty('--dr');
}
function resetDrag() {
  drag.down = false; drag.active = false; drag.rebound = false; drag.moved = false;
  drag.x = drag.y = drag.vx = drag.vy = drag.rot = drag.vrot = drag.trot = 0;
  cardBox.classList.remove('dragging');
  clearDragVars();
}
function cancelTilt() {
  tilt.tTx = 0; tilt.tTy = 0; tilt.tGx = 0; tilt.tGy = 0;
  uiKick();
}
function uiKick() {
  if (uiRaf || document.hidden || still()) return;
  uiLast = 0;
  uiRaf = requestAnimationFrame(uiTick);
}
function uiStop() {
  if (uiRaf) cancelAnimationFrame(uiRaf);
  uiRaf = 0;
}
function uiTick(now) {
  uiRaf = 0;
  if (document.hidden) return;
  const dt = uiLast ? Math.min(.05, (now - uiLast) / 1000) : .016;
  uiLast = now;
  let more = false;

  // 倾斜：当前值向目标值平滑收敛，背景柔光用同一组值，不再各走各的过渡
  const kt = 1 - Math.exp(-dt * 14);
  tilt.tx += (tilt.tTx - tilt.tx) * kt;
  tilt.ty += (tilt.tTy - tilt.ty) * kt;
  tilt.gx += (tilt.tGx - tilt.gx) * kt;
  tilt.gy += (tilt.tGy - tilt.gy) * kt;
  if (Math.abs(tilt.tTx - tilt.tx) > .01 || Math.abs(tilt.tTy - tilt.ty) > .01) more = true;
  else { tilt.tx = tilt.tTx; tilt.ty = tilt.tTy; }
  if (Math.abs(tilt.tGx - tilt.gx) > .002 || Math.abs(tilt.tGy - tilt.gy) > .002) more = true;
  else { tilt.gx = tilt.tGx; tilt.gy = tilt.tGy; }
  if (!still()) {
    card.style.setProperty('--tx', tilt.tx.toFixed(2) + 'deg');
    card.style.setProperty('--ty', tilt.ty.toFixed(2) + 'deg');
    const root = document.documentElement.style;
    root.setProperty('--px', tilt.gx.toFixed(3));
    root.setProperty('--py', tilt.gy.toFixed(3));
  }

  // 拖拽 / 回弹
  if (drag.active) {
    more = true;
    // 角度稍微滞后地跟手，像纸片被捏住时带的一点惯性
    const kr = 1 - Math.exp(-dt * 18);
    const prevRot = drag.rot;
    drag.rot += (drag.trot - drag.rot) * kr;
    drag.vrot = (drag.rot - prevRot) / dt;
  } else if (drag.rebound) {
    more = true;
    const K = 170, C = 18;      // 位置：略欠阻尼，回中带一点过冲
    const KR = 120, CR = 16;    // 角度
    drag.vx += (-K * drag.x - C * drag.vx) * dt;
    drag.vy += (-K * drag.y - C * drag.vy) * dt;
    drag.x += drag.vx * dt;
    drag.y += drag.vy * dt;
    drag.vrot += (-KR * drag.rot - CR * drag.vrot) * dt;
    drag.rot += drag.vrot * dt;
    const settled = Math.abs(drag.x) < .08 && Math.abs(drag.y) < .08 && Math.abs(drag.rot) < .02 &&
      Math.abs(drag.vx) < .6 && Math.abs(drag.vy) < .6 && Math.abs(drag.vrot) < .3;
    if (settled) {
      drag.rebound = false;
      drag.x = drag.y = drag.rot = drag.vx = drag.vy = drag.vrot = 0;
      cardBox.classList.remove('dragging');
      clearDragVars();
      more = false;
    }
  }
  if (drag.active || drag.rebound) {
    cardBox.style.setProperty('--dx', drag.x.toFixed(2) + 'px');
    cardBox.style.setProperty('--dy', drag.y.toFixed(2) + 'px');
    cardBox.style.setProperty('--dr', drag.rot.toFixed(3) + 'deg');
  }
  if (more) uiRaf = requestAnimationFrame(uiTick);
}

card.addEventListener('pointerdown', e => {
  if (!canDrag()) return;
  if (e.pointerType === 'mouse' && e.button !== 0) return;
  if (e.target && e.target.closest && e.target.closest('textarea,[contenteditable="true"]')) return;
  const s = parseFloat(getComputedStyle(app).getPropertyValue('--s')) || 1;
  drag.down = true; drag.active = false; drag.rebound = false; drag.moved = false;
  drag.id = e.pointerId;
  drag.type = e.pointerType || 'mouse';
  drag.sx = drag.px = e.clientX;
  drag.sy = drag.py = e.clientY;
  drag.pt = performance.now();
  drag.vx = drag.vy = 0;
  drag.x = drag.y = drag.rot = drag.vrot = drag.trot = 0;
  // 边界：卡片不离开舞台，又不至于被拖到屏幕外
  drag.maxX = Math.min(300 * s * .18, 72);
  drag.maxUp = Math.min(400 * s * .10, 48);
  drag.maxDown = Math.min(400 * s * .06, 32);
  drag.justDragged = false;
});
window.addEventListener('pointermove', e => {
  if (drag.down && e.pointerId === drag.id) {
    const dx = e.clientX - drag.sx, dy = e.clientY - drag.sy;
    if (!drag.active && Math.hypot(dx, dy) > 6) {
      drag.active = true;
      drag.moved = true;
      cardBox.classList.add('dragging');
      try { card.setPointerCapture(e.pointerId); } catch { /* ignore */ }
      cancelTilt();
    }
    if (drag.active) {
      if (e.cancelable) e.preventDefault();
      const nx = clamp(dx, -drag.maxX, drag.maxX);
      const ny = clamp(dy, -drag.maxUp, drag.maxDown);
      const now = performance.now();
      const dtm = Math.max(1, now - drag.pt) / 1000;
      drag.vx = lerp(drag.vx, (nx - drag.x) / dtm, .35);
      drag.vy = lerp(drag.vy, (ny - drag.y) / dtm, .35);
      drag.x = nx; drag.y = ny;
      drag.trot = clamp(nx / 220, -1, 1) * 3.2;
      drag.pt = now;
      uiKick();
      return;
    }
  }
  // 倾斜：只有鼠标才跟随；触屏不触发
  if (e.pointerType !== 'mouse' || drag.active || still()) return;
  const nx = (e.clientX / window.innerWidth - .5) * 2;
  const ny = (e.clientY / window.innerHeight - .5) * 2;
  tilt.tTx = -ny * 2.4;
  tilt.tTy = nx * 3;
  tilt.tGx = nx;
  tilt.tGy = ny;
  uiKick();
});
function endDrag(e) {
  if (!drag.down || e.pointerId !== drag.id) return;
  drag.down = false;
  if (!drag.active) return;
  drag.active = false;
  drag.rebound = true;
  drag.justDragged = true;
  setTimeout(() => { drag.justDragged = false; }, 80);
  try { card.releasePointerCapture(e.pointerId); } catch { /* ignore */ }
  if (e.type === 'pointercancel') { drag.vx = 0; drag.vy = 0; drag.vrot = 0; }
  drag.vx = clamp(drag.vx, -1400, 1400);
  drag.vy = clamp(drag.vy, -1400, 1400);
  uiKick();
}
window.addEventListener('pointerup', endDrag);
window.addEventListener('pointercancel', endDrag);

function releaseTilt() {
  tilt.tTx = 0; tilt.tTy = 0; tilt.tGx = 0; tilt.tGy = 0;
  uiKick();
}
window.addEventListener('pointerleave', releaseTilt);
window.addEventListener('blur', releaseTilt);
document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    // 切到后台：停掉 UI RAF，进行中的拖拽直接放弃，回来不留下半截位移
    if (drag.down || drag.active || drag.rebound) resetDrag();
    uiStop();
  }
});

/* resize 与 visualViewport.resize 合并到同一帧，避免软键盘/横屏切换重复重排和重设画布 */
let resizeRaf = 0;
let pendingWinResize = false;
function scheduleResize(fromWindow) {
  if (fromWindow) {
    pendingWinResize = true;
    if (drag.down || drag.active || drag.rebound) resetDrag();
  }
  if (resizeRaf) return;
  resizeRaf = requestAnimationFrame(() => {
    resizeRaf = 0;
    layout();
    if (pendingWinResize) {
      pendingWinResize = false;
      fx.resize();
      // 旋转屏幕/窗口尺寸变化后把已经长成的树一起挪到新的基准点，避免树与卡片错位
      if (state.mode === 'read' && fx.scene && typeof fx.setSceneBase === 'function') {
        const landscape = window.innerWidth > window.innerHeight && window.innerHeight < 560;
        fx.setSceneBase(landscape ? window.innerWidth * .32 : window.innerWidth / 2, window.innerHeight * .93);
      }
      placeFlipHint();
    }
  });
}
window.addEventListener('resize', () => scheduleResize(true));
if (window.visualViewport) window.visualViewport.addEventListener('resize', () => scheduleResize(false));

/* 恢复本标签页里的草稿：加密草稿只恢复封面主题与分享选项，不恢复正文/姓名/照片 */
async function restoreDraft() {
  const d = readDraft();
  if (!d) return null;
  state.theme = themeOf(typeof d.theme === 'string' ? d.theme : '').id;
  state.expires = DRAFT_EXPIRES.has(d.expires) ? d.expires : '30d';
  state.maxViews = DRAFT_VIEWS.has(Number(d.maxViews)) ? Number(d.maxViews) : 0;
  applyShareOptionUI();
  if (d.enc) {
    paintAll();
    return 'enc';
  }
  draftRestoring = true;
  try {
    toName.textContent = typeof d.to === 'string' ? Array.from(normalizeName(d.to)).slice(0, MAX_NAME).join('') : '';
    fromName.textContent = typeof d.from === 'string' ? Array.from(normalizeName(d.from)).slice(0, MAX_NAME).join('') : '';
    letter.value = typeof d.m === 'string' ? Array.from(normalizeBody(d.m)).slice(0, MAX_BODY).join('') : '';
    if (typeof d.photo === 'string' && /^data:image\/(png|jpeg|webp);base64,/.test(d.photo) && d.photo.length <= 600000) {
      try {
        const img = await loadImageUrl(d.photo);
        if (img && img.width && img.height) {
          const c = photoFromImage(img);
          state.photo = { canvas: c, source: c, rotation: 0, focus: .5 };
          const own = $('#ownBtn');
          own.classList.add('has-photo');
          let thumb = own.querySelector('img');
          if (!thumb) { thumb = document.createElement('img'); thumb.alt = '已选照片'; thumb.decoding = 'async'; own.prepend(thumb); }
          thumb.src = c.toDataURL('image/png');
        }
      } catch { state.photo = null; }
    }
  } finally { draftRestoring = false; }
  paintAll();
  fitText();
  updateCounts();
  lastLetterGood = letter.value;
  overflowWarned = false;
  return 'plain';
}

/* 未发送内容离开页面前给一次浏览器原生确认；刷新后仍能从草稿恢复 */
window.addEventListener('beforeunload', e => {
  if (leaveApproved || !hasUnsavedWork()) return;
  e.preventDefault();
  e.returnValue = '';
  return '';
});
// 页面隐藏/卸载前把还在防抖窗口里的输入落盘
window.addEventListener('pagehide', () => {
  if (state.mode === 'compose' && !state.remote) saveDraft();
});
document.addEventListener('visibilitychange', () => {
  if (document.hidden && draftTimer && state.mode === 'compose' && !state.remote) saveDraft();
});

/* 树形随机种子：每次撕开/再长都不同，配合 tree.js 里的受控树形参数，既随机又保持端正 */
function randomSeed() {
  try {
    const buf = new Uint32Array(1);
    crypto.getRandomValues(buf);
    return (buf[0] % 1000000) + 1;
  } catch { return ((Math.random() * 1000000) | 0) + 1; }
}

/* 顶部字标右侧站长寄语（本地轮播，无第三方请求）：纯装饰，不阻塞启动。
   短句放得下就静态显示；超出可用宽度时复制一份首尾相接，匀速向左循环滚动。 */
let wordmarkQuoteText = '';
let wordmarkQuoteRaf = 0;

function fitWordmarkQuote() {
  const box = document.getElementById('wordmarkQuote');
  if (!box) return;
  box.classList.remove('is-scrolling');
  box.style.removeProperty('--marquee-distance');
  box.style.removeProperty('--marquee-dur');
  box.style.removeProperty('--marquee-gap');
  if (!wordmarkQuoteText) { box.textContent = ''; return; }
  // 先按纯文本测量：放得下就沿用普通省略号，不滚动
  box.textContent = wordmarkQuoteText;
  const avail = box.clientWidth;
  const full = box.scrollWidth;
  if (!avail || full <= avail + 0.5) return;
  // 减少动态效果模式下保持静态省略号，不做循环滚动
  if (typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  box.textContent = '';
  const track = document.createElement('span');
  track.className = 'wordmark-quote-track';
  for (let i = 0; i < 2; i++) {
    const item = document.createElement('span');
    item.className = 'wordmark-quote-text';
    item.textContent = wordmarkQuoteText;
    track.appendChild(item);
  }
  box.appendChild(track);
  const itemW = track.firstElementChild.getBoundingClientRect().width || full;
  const gap = Math.round(Math.max(32, Math.min(72, avail * 0.16)));
  const distance = itemW + gap;
  box.style.setProperty('--marquee-gap', gap + 'px');
  box.style.setProperty('--marquee-distance', distance.toFixed(1) + 'px');
  // 约 26px/s 的匀速，太短的距离也给足 6 秒，避免文字一闪而过
  box.style.setProperty('--marquee-dur', Math.max(6, distance / 26).toFixed(2) + 's');
  box.classList.add('is-scrolling');
}

function scheduleFitWordmarkQuote() {
  if (wordmarkQuoteRaf) return;
  const raf = window.requestAnimationFrame || (fn => setTimeout(fn, 16));
  wordmarkQuoteRaf = raf(() => { wordmarkQuoteRaf = 0; fitWordmarkQuote(); });
}
window.addEventListener('resize', scheduleFitWordmarkQuote);

/* 站长寄语 */
const FALLBACK_QUOTES = [
  '有些话当面说不出口，写下来就轻了。',
  '你只管写，剩下的交给树。',
  '信寄出去，树就替你记着。',
  '不用写得很长，三两句就够了。',
  '愿你想说的话，都有人听见。',
  '时间会带走很多东西，种下的信会一直等。',
  '谢谢你走进这片林子。',
  '每一棵树，都曾是一封没说出口的话。',
];
function localQuote() {
  // 按日期取一句：同一天刷新保持稳定，第二天换一句
  const d = new Date();
  const idx = Math.abs(d.getFullYear() * 372 + (d.getMonth() + 1) * 31 + d.getDate()) % FALLBACK_QUOTES.length;
  return FALLBACK_QUOTES[idx] || FALLBACK_QUOTES[0];
}
function applyWordmarkQuote(raw) {
  const box = document.getElementById('wordmarkQuote');
  if (!box) return false;
  const text = normalizeBody(raw == null ? '' : raw).replace(/\s+/g, ' ').trim();
  if (!text) return false;
  wordmarkQuoteText = text;
  const title = box.parentElement;
  if (title) title.classList.add('has-quote');
  fitWordmarkQuote();
  // 像素字体加载完宽度可能变化，再量一次；窗口尺寸变化由上面的 resize 处理
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(scheduleFitWordmarkQuote).catch(() => { /* ignore */ });
  return true;
}
function applyFallbackQuote() {
  return applyWordmarkQuote(localQuote());
}
/* 站长寄语本地轮播：按日期取一句，不向第三方请求 */
function loadWordmarkQuote() { applyFallbackQuote(); }

/* ---------- 我的信件盒：本机列表 / 撤回 / 导出导入（存储实现见 box.js） ---------- */
const boxDialog = $('#boxDialog');
const boxList = $('#boxList');
const boxMsg = $('#boxMsg');
const boxFile = $('#boxFile');
let boxReturnFocus = null;
let boxFocusTimer = 0;
let boxRecords = [];

function fmtBoxDate(sec) {
  if (!sec) return '';
  const d = new Date(sec * 1000);
  if (Number.isNaN(d.getTime())) return '';
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}
function sayBox(text, bad = false) {
  if (!boxMsg) return;
  boxMsg.textContent = text || '';
  boxMsg.classList.toggle('bad', !!bad);
}
function boxThemeName(rec) {
  if (rec.theme === 'custom') return '照片封面';
  const th = byId(rec.theme);
  return th ? th.name : '绿叶';
}
async function copyText(text) {
  try { await navigator.clipboard.writeText(text); return true; }
  catch { return legacyCopy(text); }
}
function downloadTextFile(name, text) {
  try {
    const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => { try { URL.revokeObjectURL(url); } catch { /* ignore */ } }, 1500);
    return true;
  } catch { return false; }
}

function renderBoxList() {
  if (!boxList) return;
  boxList.textContent = '';
  const nowSec = Math.floor(Date.now() / 1000);
  if (!boxRecords.length) {
    const p = document.createElement('p');
    p.className = 'box-empty';
    p.textContent = '还没有记录。生成分享链接后会自动把管理入口收进来，方便以后复制管理链接或一键撤回。';
    boxList.appendChild(p);
    return;
  }
  for (const rec of boxRecords) {
    const st = boxStatus(rec, nowSec);
    const item = document.createElement('article');
    item.className = 'box-item';
    item.dataset.id = rec.id;

    const title = document.createElement('p');
    title.className = 'box-item-title';
    const who = rec.locked ? '加密信件' : ('写给 ' + (rec.to || '朋友') + (rec.from ? ' · ' + rec.from : ''));
    title.appendChild(document.createTextNode(boxThemeName(rec) + ' · ' + who + ' '));
    const badge = document.createElement('span');
    badge.className = 'box-badge' + (st === 'revoked' ? ' is-revoked' : st === 'expired' ? ' is-expired' : '');
    badge.textContent = st === 'revoked' ? '已撤回' : st === 'expired' ? '已过期' : '可管理';
    title.appendChild(badge);
    item.appendChild(title);

    const meta = document.createElement('p');
    meta.className = 'box-item-meta';
    const parts = [];
    if (rec.createdAt) parts.push('创建 ' + fmtBoxDate(rec.createdAt));
    parts.push(rec.expiresAt ? '有效至 ' + fmtBoxDate(rec.expiresAt) : '长期有效');
    parts.push(rec.maxViews ? '限打开 ' + rec.maxViews + ' 次' : '不限打开次数');
    if (rec.locked) parts.push('密码保护');
    meta.textContent = parts.join(' · ');
    item.appendChild(meta);

    const idLine = document.createElement('p');
    idLine.className = 'box-item-meta';
    idLine.textContent = '编号 ' + rec.id;
    item.appendChild(idLine);

    const ops = document.createElement('div');
    ops.className = 'box-item-ops';
    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'pill';
    copyBtn.textContent = '复制管理链接';
    copyBtn.addEventListener('click', async () => {
      if (st !== 'active') {
        toast(st === 'revoked' ? '这封信已经撤回，管理链接已失效' : '这封信已过期，管理链接已失效', true);
        return;
      }
      const ok = await copyText(rec.manage);
      toast(ok ? '管理链接已复制，存好可以用它撤回' : '复制失败，请在分享面板里导出管理入口文本', !ok);
    });
    ops.appendChild(copyBtn);

    const revokeBtn = document.createElement('button');
    revokeBtn.type = 'button';
    revokeBtn.className = 'pill danger';
    revokeBtn.textContent = st === 'revoked' ? '已撤回' : '撤回';
    revokeBtn.disabled = st !== 'active';
    revokeBtn.addEventListener('click', () => revokeBoxRecord(rec, revokeBtn));
    ops.appendChild(revokeBtn);

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'pill ghost';
    delBtn.textContent = '删除记录';
    delBtn.addEventListener('click', () => {
      if (!confirm('只删除这台设备上的记录，不影响已经生成的信件；确定删除吗？')) return;
      letterBox.remove(rec.id).then(() => {
        sayBox('已从本机信件盒删除记录（不影响信件本身）');
        refreshBox();
      }).catch(() => sayBox('删除失败，请稍后再试', true));
    });
    ops.appendChild(delBtn);

    item.appendChild(ops);
    boxList.appendChild(item);
  }
}

async function refreshBox() {
  try {
    boxRecords = await letterBox.list();
    renderBoxList();
  } catch {
    boxRecords = [];
    renderBoxList();
    sayBox('当前浏览器无法读取本机信件盒（可能禁用了本地存储），请用复制或导出管理入口', true);
  }
}

async function revokeBoxRecord(rec, btn) {
  const key = manageKeyOf(rec.manage);
  if (!key) { sayBox('这条记录缺少撤回密钥，无法撤回；可以直接删除记录', true); return; }
  if (!confirm('撤回后这个链接就打不开了，确定吗？')) return;
  btn.disabled = true;
  try {
    const res = await postJSON('/api/letters/' + rec.id + '/revoke', { key });
    if (res.ok) {
      await letterBox.update(rec.id, { revokedAt: Math.floor(Date.now() / 1000) }).catch(() => {});
      sayBox('已撤回 ' + rec.id);
      toast('已撤回');
      await refreshBox();
    } else if (res.status === 404 || res.status === 410) {
      await letterBox.update(rec.id, { revokedAt: Math.floor(Date.now() / 1000) }).catch(() => {});
      sayBox('这封信已经失效，记录已标记为已撤回');
      await refreshBox();
    } else {
      btn.disabled = false;
      sayBox('撤回没成功，稍后再试', true);
      toast('撤回没成功，稍后再试', true);
    }
  } catch {
    btn.disabled = false;
    sayBox('网络没接通，稍后再试', true);
    toast('网络没接通，稍后再试', true);
  }
}

function openBoxDialog(trigger) {
  if (!boxDialog) return;
  if (helpDialog.open) closeHelp();
  boxReturnFocus = trigger || document.activeElement || $('#boxBtn');
  sayBox(boxRecords.length ? '' : '正在读取本机记录…');
  renderBoxList();
  if (!boxDialog.open) boxDialog.showModal();
  refreshBox().then(() => {
    if (boxDialog.open && !boxMsg.textContent) sayBox('');
  });
  clearTimeout(boxFocusTimer);
  boxFocusTimer = setTimeout(() => {
    boxFocusTimer = 0;
    if (!boxDialog.open) return;
    focusIfVisible($('#boxClose'), boxDialog);
  }, 0);
}
function closeBoxDialog() {
  clearTimeout(boxFocusTimer);
  boxFocusTimer = 0;
  if (!boxDialog) return;
  const active = document.activeElement;
  if (active && boxDialog.contains(active) && typeof active.blur === 'function') {
    try { active.blur(); } catch { /* ignore */ }
  }
  if (boxDialog.open) boxDialog.close();
}
if (boxDialog) {
  const boxBtn = $('#boxBtn');
  if (boxBtn) boxBtn.addEventListener('click', () => openBoxDialog(boxBtn));
  const boxClose = $('#boxClose');
  if (boxClose) boxClose.addEventListener('click', closeBoxDialog);
  closeOnBackdrop(boxDialog, closeBoxDialog);
  boxDialog.addEventListener('keydown', e => trapDialogTab(boxDialog, e));
  boxDialog.addEventListener('close', () => {
    clearTimeout(boxFocusTimer);
    boxFocusTimer = 0;
    const back = boxReturnFocus;
    boxReturnFocus = null;
    if (!back || !back.isConnected) return;
    const raf = window.requestAnimationFrame || (fn => setTimeout(fn, 16));
    raf(() => focusIfVisible(back, $('#boxBtn')));
  });

  const boxExport = $('#boxExport');
  if (boxExport) boxExport.addEventListener('click', async () => {
    if (!boxRecords.length) { sayBox('还没有可以导出的记录'); return; }
    const now = new Date();
    const stamp = now.getFullYear() + String(now.getMonth() + 1).padStart(2, '0') + String(now.getDate()).padStart(2, '0');
    const ok = downloadTextFile('shuxin-box-' + stamp + '.json', buildBoxBackup(boxRecords));
    sayBox(ok ? '已导出 ' + boxRecords.length + ' 条记录；备份里含管理链接（撤回密钥），请妥善保存' : '导出失败，请换一个浏览器再试', !ok);
  });
  const boxImport = $('#boxImport');
  if (boxImport && boxFile) {
    boxImport.addEventListener('click', () => { boxFile.value = ''; boxFile.click(); });
    boxFile.addEventListener('change', async () => {
      const f = boxFile.files && boxFile.files[0];
      if (!f) return;
      if (f.size > 2 * 1024 * 1024) { sayBox('备份文件太大，无法导入', true); return; }
      try {
        const text = await f.text();
        const res = await letterBox.importText(text);
        sayBox('已导入：新增 ' + res.added + ' 条，更新 ' + res.updated + ' 条' + (res.skipped ? '，跳过无效 ' + res.skipped + ' 条' : ''));
        await refreshBox();
      } catch (err) {
        const code = err && err.code;
        const msg = code === 'bad_json' ? '备份文件不是有效的 JSON'
          : code === 'bad_format' ? '这不是信件盒备份文件（需要 shuxin-box v1）'
            : code === 'too_many' ? '备份文件里的记录太多（超过 1000 条）'
              : '导入失败，请确认文件是本工具导出的备份';
        sayBox(msg, true);
      }
    });
  }
  const boxPrune = $('#boxPrune');
  if (boxPrune) boxPrune.addEventListener('click', async () => {
    try {
      const n = await letterBox.prune();
      await refreshBox();
      sayBox(n ? '已清理 ' + n + ' 条已撤回或已过期的记录（不影响信件本身）' : '没有可清理的失效记录');
    } catch { sayBox('清理失败，请稍后再试', true); }
  });
  const boxClear = $('#boxClear');
  if (boxClear) boxClear.addEventListener('click', async () => {
    if (!boxRecords.length) { sayBox('本机信件盒已经是空的'); return; }
    if (!confirm('确定清空本机信件盒吗？只删除这台设备上的记录，已经生成的链接仍然有效。')) return;
    try {
      await letterBox.clear();
      await refreshBox();
      sayBox('本机信件盒已清空');
    } catch { sayBox('清空失败，请稍后再试', true); }
  });
}

/* 分享面板里的「导出管理入口文本」与「打开我的信件盒」 */
const manageExportBtn = $('#manageExportBtn');
if (manageExportBtn) manageExportBtn.addEventListener('click', () => {
  const r = state.remote;
  if (!r || !r.manage) return;
  const text = [
    '见信如树 · 信件管理入口',
    '信件编号：' + r.id,
    '管理链接（含撤回密钥，请妥善保存）：' + r.manage,
    '说明：拿到这条链接的人可以查看这封信并撤回，丢失后无法找回；信件正文按有效期保存在服务端。',
    '',
  ].join('\n');
  const ok = downloadTextFile('shuxin-manage-' + r.id + '.txt', text);
  if (ok) toast('管理入口文本已导出，请妥善保存');
  else { toast('导出失败，请复制管理链接并手动保存', true, 3200); setManageSaved('导出失败，请改用手动复制管理链接', true); }
});
const manageOpenBoxBtn = $('#manageOpenBox');
if (manageOpenBoxBtn) manageOpenBoxBtn.addEventListener('click', () => openBoxDialog(manageOpenBoxBtn));

/* ---------- 纯净阅读模式：字样/行距/纸色可调，偏好只存本机 localStorage ---------- */
const readerDialog = $('#readerDialog');
const READER_PREF_KEY = 'shuxin-reader-prefs-v1';
const READER_SIZES = [17, 20, 23];
const READER_LHS = [1.65, 1.95, 2.3];
const READER_THEMES = ['paper', 'eye', 'dark'];
const READER_FONTS = ['serif', 'sans'];
const readerPrefs = { size: 20, lh: 1.95, theme: 'paper', font: 'serif' };

function loadReaderPrefs() {
  try {
    const raw = localStorage.getItem(READER_PREF_KEY);
    if (!raw) return;
    const d = JSON.parse(raw);
    if (d && READER_SIZES.includes(Number(d.size))) readerPrefs.size = Number(d.size);
    if (d && READER_LHS.includes(Number(d.lh))) readerPrefs.lh = Number(d.lh);
    if (d && READER_THEMES.includes(d.theme)) readerPrefs.theme = d.theme;
    if (d && READER_FONTS.includes(d.font)) readerPrefs.font = d.font;
  } catch { /* 本地存储不可用时用默认偏好 */ }
}
function saveReaderPrefs() {
  try { localStorage.setItem(READER_PREF_KEY, JSON.stringify(readerPrefs)); } catch { /* ignore */ }
}
function applyReaderPrefs() {
  if (!readerDialog) return;
  readerDialog.dataset.readerTheme = readerPrefs.theme;
  const art = $('#readerArticle');
  if (art) {
    art.style.setProperty('--reader-size', readerPrefs.size + 'px');
    art.style.setProperty('--reader-lh', String(readerPrefs.lh));
    art.style.setProperty('--reader-font', readerPrefs.font === 'sans' ? 'var(--font-reading-sans)' : 'var(--font-reading)');
  }
  readerDialog.querySelectorAll('[data-reader-size]').forEach(b => {
    b.setAttribute('aria-pressed', String(Number(b.dataset.readerSize) === readerPrefs.size));
  });
  readerDialog.querySelectorAll('[data-reader-lh]').forEach(b => {
    b.setAttribute('aria-pressed', String(Number(b.dataset.readerLh) === readerPrefs.lh));
  });
  readerDialog.querySelectorAll('button[data-reader-theme]').forEach(b => {
    b.setAttribute('aria-pressed', String(b.dataset.readerTheme === readerPrefs.theme));
  });
  readerDialog.querySelectorAll('[data-reader-font]').forEach(b => {
    b.setAttribute('aria-pressed', String(b.dataset.readerFont === readerPrefs.font));
  });
}
function openReader() {
  if (!readerDialog || state.mode !== 'read' || !state.payload) return;
  const to = typeof state.payload.to === 'string' ? normalizeName(state.payload.to) : '';
  const from = typeof state.payload.from === 'string' ? normalizeName(state.payload.from) : '';
  const body = normalizeBody(state.payload.m);
  if (!body.trim()) return;
  $('#readerMeta').textContent = '写给 ' + (to || '朋友');
  $('#readerBody').textContent = body;
  const sign = $('#readerSign');
  sign.textContent = from ? '—— ' + from : '';
  sign.hidden = !from;
  const reply = $('#readerReply');
  reply.hidden = !from;
  reply.href = from
    ? './?write=1&to=' + encodeURIComponent(from) + '&theme=' + encodeURIComponent(state.theme)
    : './';
  loadReaderPrefs();
  applyReaderPrefs();
  if (!readerDialog.open) readerDialog.showModal();
}
if (readerDialog) {
  loadReaderPrefs();
  applyReaderPrefs();
  const readerBtn = $('#readerBtn');
  if (readerBtn) readerBtn.addEventListener('click', openReader);
  const closeReader = () => { if (readerDialog.open) readerDialog.close(); };
  readerDialog.addEventListener('close', () => {
    const rb = $('#readerBtn');
    if (rb && !readDock.hidden && rb.isConnected) {
      const raf = window.requestAnimationFrame || (fn => setTimeout(fn, 16));
      raf(() => { try { rb.focus({ preventScroll: true }); } catch { /* ignore */ } });
    }
  });
  const rc = $('#readerClose');
  if (rc) rc.addEventListener('click', closeReader);
  const rc2 = $('#readerClose2');
  if (rc2) rc2.addEventListener('click', closeReader);
  const regrowInReader = $('#readerRegrow');
  if (regrowInReader) regrowInReader.addEventListener('click', () => {
    closeReader();
    const rb = $('#regrowBtn');
    if (rb) rb.click();
  });
  readerDialog.querySelectorAll('[data-reader-size]').forEach(b => b.addEventListener('click', () => {
    readerPrefs.size = Number(b.dataset.readerSize); saveReaderPrefs(); applyReaderPrefs();
  }));
  readerDialog.querySelectorAll('[data-reader-lh]').forEach(b => b.addEventListener('click', () => {
    readerPrefs.lh = Number(b.dataset.readerLh); saveReaderPrefs(); applyReaderPrefs();
  }));
  readerDialog.querySelectorAll('button[data-reader-theme]').forEach(b => b.addEventListener('click', () => {
    readerPrefs.theme = b.dataset.readerTheme; saveReaderPrefs(); applyReaderPrefs();
  }));
  readerDialog.querySelectorAll('[data-reader-font]').forEach(b => b.addEventListener('click', () => {
    readerPrefs.font = b.dataset.readerFont; saveReaderPrefs(); applyReaderPrefs();
  }));
  // 点遮罩关闭：点在弹窗内边距/本身不误关（全屏弹窗基本点不到遮罩，保留键盘 Esc 原生关闭）
}

/* 启动 */
function markBooted() {
  document.documentElement.dataset.booted = '1';
  const box = document.getElementById('bootFail');
  if (box) box.hidden = true;
  try { sessionStorage.removeItem('shuxin-boot-retry'); } catch { /* ignore */ }
}

const updateBar = document.getElementById('updateBar');
const updateBtn = document.getElementById('updateBtn');
const updateDismiss = document.getElementById('updateDismiss');
if (updateBtn) updateBtn.addEventListener('click', () => location.reload());
if (updateDismiss) updateDismiss.addEventListener('click', () => { if (updateBar) updateBar.hidden = true; });

verifier.loadConfig();
loadWordmarkQuote();
/* 已打开标签里粘贴 #l= 长链接回车：hash 变了就重读（只处理长链接，短链路径不变） */
window.addEventListener('hashchange', () => {
  if (/#l=/.test(location.hash)) location.reload();
});

(async function boot() {
  // 二次打开走本地缓存，字体（几百 KB）不用再下一次；检测到新版本时显示刷新条。
  // localhost / 127.0.0.1 也是安全上下文，本地开发与浏览器测试同样启用 SW。
  const swSecure = location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1';
  if ('serviceWorker' in navigator && swSecure) {
    navigator.serviceWorker.register('./sw.js', { updateViaCache: 'none' }).then(reg => {
      try { reg.update().catch(() => { /* ignore */ }); } catch { /* ignore */ }
      const reveal = () => { const bar = document.getElementById('updateBar'); if (bar) bar.hidden = false; };
      if (reg.waiting && navigator.serviceWorker.controller) { reportClientError('sw_updated'); reveal(); }
      reg.addEventListener('updatefound', () => {
        const nw = reg.installing;
        if (!nw) return;
        nw.addEventListener('statechange', () => {
          if (nw.state === 'installed' && navigator.serviceWorker.controller) {
            reportClientError('sw_updated');
            reveal();
          }
        });
      });
    }).catch(() => reportClientError('sw_register_failed'));
  }
  // 字体不阻塞首屏：先用系统兜底字体画出来，字体到了再重绘一次；
  // 最多等 1 秒，慢网也不会卡在封面出现之前
  let fontDone = false;
  const fontReady = (async () => {
    try {
      if (!document.fonts || !document.fonts.load) { reportClientError('font_failed'); return; }
      let rejected = false;
      await Promise.race([
        document.fonts.load('12px "Fusion Pixel"').catch(() => { rejected = true; }),
        new Promise(r => setTimeout(r, 1000)),
      ]);
      fontDone = true;
      const fontOk = !!(document.fonts.check && document.fonts.check('12px "Fusion Pixel"'));
      if (fontOk) {
        paintThumbs();
        if (state.mode === 'compose') paintAll();
        scheduleFitWordmarkQuote();
      } else {
        // 加载明确失败才记为 font_failed；只是超过 1 秒仍在下载时，等字体就绪后再重绘
        if (rejected) reportClientError('font_failed');
        if (document.fonts.ready) {
          document.fonts.ready.then(() => {
            if (document.fonts.check && document.fonts.check('12px "Fusion Pixel"')) {
              paintThumbs();
              if (state.mode === 'compose') paintAll();
              scheduleFitWordmarkQuote();
            }
          }).catch(() => { /* ignore */ });
        }
      }
    } catch { reportClientError('font_failed'); }
  })();
  paintThumbs();
  paintAll();
  // 树形模块不阻塞首屏：首次交互或空闲时再加载
  scheduleTreeLoad();
  // 分组交错：封面一组、底部按钮一组、阅读按钮一组
  setStagger('.fronts .swatch');
  setStagger('.under .pill');
  setStagger('.read-dock > *');
  app.classList.add('intro');
  setTimeout(() => app.classList.remove('intro'), 1000);
  layout();
  syncCardA11y();
  markBooted();
  if (navigator.onLine === false) {
    reportClientError('offline_start');
    setTimeout(() => toast('当前处于离线状态；页面还能看，生成链接和打开信件需要联网', false, 3200), 700);
  }
  void fontReady;
  void fontDone;

  try {
    const sid = shortId();
    if (sid) { await bootShort(sid); return; }

    const res = readPayload();
    if (res.kind === 'ok') { await bootReader(res.data); return; }
    if (res.kind === 'bad') { showBroken(); return; }

    // PWA 快捷方式「写一封」：/?write=1 直接翻到写信面；/?write=1&to=xxx&theme=yyy 为“回一封”预填收件人与主题
    const params = new URLSearchParams(location.search);
    const wantWrite = params.get('write') === '1';
    const replyToRaw = normalizeName(params.get('to') || '');
    const replyTo = Array.from(replyToRaw).slice(0, MAX_NAME).join('');
    const replyThemeRaw = params.get('theme') || '';
    const replyTheme = replyThemeRaw ? themeOf(replyThemeRaw).id : '';
    const restored = await restoreDraft();
    let replyDraftConflict = '';
    if (replyTo) {
      if (restored === 'plain') {
        const cur = normalizeName(toName.textContent || '');
        if (!cur) {
          toName.textContent = replyTo;
          syncNameEmpty(toName);
          updateCounts();
          scheduleDraftSave();
        } else if (cur !== replyTo) {
          replyDraftConflict = cur;
        }
      } else if (!normalizeName(toName.textContent || '')) {
        toName.textContent = replyTo;
        syncNameEmpty(toName);
        updateCounts();
        scheduleDraftSave();
      }
    }
    // 回一封延续原信的主题；本地已有普通草稿时以草稿里的封面为准
    if (replyTheme && replyThemeRaw && restored !== 'plain' && state.theme !== replyTheme) {
      state.theme = replyTheme;
      paintAll();
    }
    const replyNotice = replyTo
      ? t('reply.note') + (replyDraftConflict ? ' ' + t('reply.draft_kept', { name: replyDraftConflict, to: replyTo }) : '')
      : '';
    letter.readOnly = false;
    if (!restored) {
      letter.value = '';
      lastLetterGood = '';
      fitText();
      updateCounts();
    }
    setFlipped(false);
    // eslint-disable-next-line require-atomic-updates -- 启动流程末尾统一进入编辑态，草稿恢复只影响内容
    app.dataset.phase = 'edit';
    syncBreakVisibility();
    if (restored === 'enc') {
      toast('已恢复封面和选项；加密信的正文不保存在本机，需要重新写', false, 3600);
    } else if (restored === 'plain' && !replyTo) {
      toast('已恢复上次未写完的草稿', false, 2400);
    }
    if (wantWrite || replyTo) {
      try { history.replaceState(null, '', location.pathname); } catch { /* ignore */ }
      setTimeout(() => {
        if (state.mode === 'compose' && state.phase === 'edit' && !state.busy) toWriting(true);
      }, 140);
      if (replyNotice) {
        setTimeout(() => { if (state.mode === 'compose') toast(replyNotice, false, 5200); }, 520);
      }
    } else if (restored === 'plain' && replyNotice) {
      setTimeout(() => { if (state.mode === 'compose') toast(replyNotice, false, 5200); }, 520);
    }
    // 封面静下来的时候，背景里有几片叶子在慢慢往下飘
    fx.ambient(byId(state.theme));
    // 草稿恢复与初始布局完成后再标记 ready，浏览器测试与外部脚本可据此等待稳定状态
    // eslint-disable-next-line require-atomic-updates -- 启动尾部单次赋值，前面的 await 只影响草稿恢复
    app.dataset.ready = '1';
  } catch {
    // 任何意料之外的解析/渲染错误都不留白屏：已经显示过信件内容就退回“打不开”，否则显示启动兜底
    if (state.mode === 'read') showGone('bad_payload');
    else if (window.__showBootFail) window.__showBootFail('页面出了点问题，刷新再试一次。', true);
    else toast('页面出了点问题，刷新再试一次', true, 3200);
  }
})();
