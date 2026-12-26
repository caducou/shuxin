/* 见信如树 — 客户端错误聚合与离线上报（从 app.js 拆出）
   只上报短代码计数，不含正文/链接/任何个人信息；最多每 8 秒或页面隐藏时批量上报一次。
   服务端按 IP 限流写入 metric:client:<日期>:<代码>，在后台“运行健康”和总览里展示。
   用途是区分前端资源/字体/接口/计数模块/离线/SW 更新等问题，不作为用户追踪。 */
import { t } from './i18n.js?v=71';

export function createTelemetry({ toast }) {
  const TEL_KEY = 'shuxin-tel-v1';
  const TEL_FLUSH_MS = 8000;
  let telTimer = 0;
  let telInflight = false;

  function readTelemetry() {
    try {
      const raw = sessionStorage.getItem(TEL_KEY);
      if (!raw) return {};
      const d = JSON.parse(raw);
      return d && typeof d === 'object' && !Array.isArray(d) ? d : {};
    } catch { return {}; }
  }

  function flushTelemetry(useBeacon) {
    if (telInflight) return;
    const counts = readTelemetry();
    const codes = Object.keys(counts)
      .filter(c => /^[a-z][a-z0-9_]{1,31}$/.test(c) && Number(counts[c]) > 0)
      .slice(0, 12);
    if (!codes.length) return;
    const events = codes.map(c => ({ code: c, n: Math.min(10, Math.max(1, Math.floor(Number(counts[c]) || 1))) }));
    // 先扣掉本次上报的数量；请求失败不重试，避免弱网下反复请求，后续同类错误会再累计
    const rest = { ...counts };
    for (const e of events) rest[e.code] = Math.max(0, (Number(rest[e.code]) || 0) - e.n);
    for (const c of Object.keys(rest)) if (!(rest[c] > 0)) delete rest[c];
    try { sessionStorage.setItem(TEL_KEY, JSON.stringify(rest)); } catch { /* ignore */ }
    const body = JSON.stringify({ events });
    if (useBeacon && typeof navigator.sendBeacon === 'function') {
      try {
        if (navigator.sendBeacon('/api/telemetry', new Blob([body], { type: 'application/json' }))) return;
      } catch { /* ignore */ }
    }
    telInflight = true;
    fetch('/api/telemetry', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body,
      keepalive: true,
      cache: 'no-store',
    }).catch(() => { /* ignore */ }).finally(() => { telInflight = false; });
  }

  function reportClientError(code) {
    if (typeof code !== 'string' || !/^[a-z][a-z0-9_]{1,31}$/.test(code)) return;
    const counts = readTelemetry();
    counts[code] = Math.min(9999, (Number(counts[code]) || 0) + 1);
    try { sessionStorage.setItem(TEL_KEY, JSON.stringify(counts)); } catch { /* ignore */ }
    if (!telTimer) telTimer = setTimeout(() => { telTimer = 0; flushTelemetry(false); }, TEL_FLUSH_MS);
  }

  window.addEventListener('error', e => {
    const el = e && e.target;
    if (el && el !== window) {
      const tag = (el.tagName || '').toLowerCase();
      if (tag === 'script') reportClientError('resource_script_failed');
      else if (tag === 'link') reportClientError('resource_style_failed');
      else if (tag === 'img') reportClientError('resource_image_failed');
      else reportClientError('resource_failed');
      return;
    }
    reportClientError('js_error');
  }, true);
  window.addEventListener('unhandledrejection', () => reportClientError('js_unhandled_rejection'));
  window.addEventListener('offline', () => {
    reportClientError('offline');
    toast(t('net.offline'), true, 3200);
  });
  window.addEventListener('online', () => { toast(t('net.online'), false, 1800); });
  document.addEventListener('visibilitychange', () => { if (document.hidden) flushTelemetry(true); });
  window.addEventListener('pagehide', () => flushTelemetry(true));

  return { readTelemetry, flushTelemetry, reportClientError };
}
