/* 见信如树 — 漫游空间种树（公开信）写信页
   与首页私密写信是两个页面：这里提交即公开，信会种在漫游空间的路上，
   所有人都能读。页面醒目告知 + 勾选确认后才能提交，服务端同样校验
   publicAck；配置了 Turnstile 时先完成人机验证再提交。 */

import { createTelemetry } from './telemetry.js?v=80';
const { reportClientError } = createTelemetry({ toast: () => {} });
const form = document.getElementById('roamWriteForm');
const toInput = document.getElementById('toInput');
const fromInput = document.getElementById('fromInput');
const bodyInput = document.getElementById('bodyInput');
const bodyCounter = document.getElementById('bodyCounter');
const ackInput = document.getElementById('ackInput');
const submitBtn = document.getElementById('submitBtn');
const formError = document.getElementById('formError');
const turnstileSlot = document.getElementById('turnstileSlot');

let turnstileToken = '';
let turnstileRequired = false;
let submitting = false;

function showError(msg) {
  formError.hidden = !msg;
  formError.textContent = msg || '';
}
function refresh(done) {
  if (done) submitting = false;
  const len = [...bodyInput.value].length;
  bodyCounter.textContent = len + ' / 300';
  submitBtn.disabled = submitting || !ackInput.checked || !bodyInput.value.trim() ||
    (turnstileRequired && !turnstileToken);
}
const DRAFT_KEY = 'shuxin-roam-draft';
function saveDraft() {
  try {
    sessionStorage.setItem(DRAFT_KEY, JSON.stringify({
      to: toInput.value, from: fromInput.value, body: bodyInput.value,
      theme: (form.querySelector('input[name="theme"]:checked') || {}).value || 'leaves',
      ack: ackInput.checked,
    }));
  } catch { /* ignore */ }
}
try {
  const d = JSON.parse(sessionStorage.getItem(DRAFT_KEY) || 'null');
  if (d) {
    toInput.value = d.to || ''; fromInput.value = d.from || '';
    bodyInput.value = d.body || ''; ackInput.checked = !!d.ack;
    const radio = form.querySelector(`input[name="theme"][value="${d.theme}"]`);
    if (radio) radio.checked = true;
  }
} catch { /* ignore */ }
form.addEventListener('input', saveDraft);
form.addEventListener('change', saveDraft);
bodyInput.addEventListener('input', refresh);
ackInput.addEventListener('change', refresh);

/* Turnstile：站点配置了才渲染（与首页同一 action，服务端统一校验） */
async function initTurnstile() {
  try {
    const res = await fetch('/api/config', { cache: 'no-store' });
    if (!res.ok) return;
    const data = await res.json().catch(() => null);
    const siteKey = data && data.turnstile && data.turnstile.siteKey;
    if (!siteKey) return;
    turnstileRequired = true;
    turnstileSlot.hidden = false;
    turnstileSlot.textContent = '正在加载人机验证…';
    refresh();
    await new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit&hl=zh-cn';
      s.async = true;
      s.onload = resolve;
      s.onerror = reject;
      document.head.appendChild(s);
      setTimeout(reject, 10000);
    });
    turnstileSlot.textContent = '';
    window.turnstile.render(turnstileSlot, {
      sitekey: siteKey,
      action: 'create_letter',
      language: 'zh-cn',
      theme: window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light',
      callback: token => { turnstileToken = token; showError(''); refresh(); },
      'expired-callback': () => { turnstileToken = ''; refresh(); },
      'error-callback': () => { turnstileToken = ''; showError('人机验证没通过，刷新页面再试一次。'); refresh(); },
    });
  } catch {
    // 验证组件加载失败时不放行提交，避免带着空 token 反复失败
    if (turnstileRequired) showError('人机验证加载失败，检查网络后刷新页面。');
  }
}
initTurnstile();
refresh();

const ERRORS = {
  public_ack_required: '请先勾选确认：这封信会公开给所有人看。',
  bad_request: '信的内容不能为空。',
  too_long: '信太长了，最多 300 字。',
  bad_name: '收件人或署名太长了，最多 14 字。',
  bad_theme: '选的树不对，重新选一个。',
  sensitive_content: '内容被拦下了：里面有外链、联系方式或违规词，不适合公开挂在路边。改一改再种。',
  rate_limited: '种得太快了：你每小时最多种 5 棵，过一会儿再来。',
  global_rate_limited: '今天路上新种的树已经够多了，全站名额用完，明天再来种吧。',
  turnstile_required: '请先完成人机验证。',
  turnstile_failed: '人机验证没通过，再试一次。',
  turnstile_unavailable: '人机验证服务暂时不可用，过一会儿再试。',
  too_large: '内容太大了，删减后再试。',
};

form.addEventListener('submit', async e => {
  e.preventDefault();
  if (submitting) return;
  showError('');
  if (!ackInput.checked) { showError(ERRORS.public_ack_required); return; }
  if (!bodyInput.value.trim()) { showError(ERRORS.bad_request); return; }
  const theme = (form.querySelector('input[name="theme"]:checked') || {}).value || 'leaves';
  submitting = true;
  submitBtn.textContent = '正在种下…';
  refresh();
  try {
    const res = await fetch('/api/roam/letters', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        to: toInput.value.trim(),
        from: fromInput.value.trim(),
        body: bodyInput.value.trim(),
        theme,
        publicAck: true,
        turnstileToken,
      }),
    });
    const data = await res.json().catch(() => null);
    if (!res.ok || !data || !data.ok) {
      let msg = ERRORS[data && data.error] || '没种上，网络或服务出了问题，再试一次。';
      const retryAfter = Number(res.headers.get('retry-after')) || 0;
      if (data && data.error === 'rate_limited' && retryAfter > 0) {
        msg += '约 ' + Math.max(1, Math.ceil(retryAfter / 60)) + ' 分钟后可以再种。';
      }
      reportClientError('roam_submit_failed');
      showError(msg);
      submitBtn.textContent = '公开种下这棵树';
      refresh(true);
      return;
    }
    try { sessionStorage.removeItem(DRAFT_KEY); } catch { /* ignore */ }
    // 保存一次性自助删除凭证（只存本机），种错了可在漫游空间删自己的树；
    // 只保留最近 50 棵，避免长期使用把 localStorage 无限撑大
    if (data.deleteToken && data.letter && data.letter.id) {
      try {
        const own = JSON.parse(localStorage.getItem('shuxin-roam-own') || '{}') || {};
        delete own[data.letter.id];
        own[data.letter.id] = data.deleteToken;
        const keys = Object.keys(own);
        if (keys.length > 50) for (const k of keys.slice(0, keys.length - 50)) delete own[k];
        localStorage.setItem('shuxin-roam-own', JSON.stringify(own));
      } catch { /* 存不下也不挡种树 */ }
    }
    // 种好了：回漫游空间并定位到新种的树
    location.href = data.url || ('/roam?planted=' + encodeURIComponent(data.letter.id));
  } catch {
    reportClientError('roam_submit_failed');
    showError('没种上，网络断了，再试一次。');
    submitBtn.textContent = '公开种下这棵树';
    refresh(true);
  }
});
