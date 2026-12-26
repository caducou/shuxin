/* 见信如树 — 人机验证（Cloudflare Turnstile）流程（从 app.js 拆出）
   生成链接前先弹一张小卡片确认是不是机器人；token 由服务端用 siteverify 校验，
   没通过不会创建信件。站点未配置 Turnstile 时 /api/config 返回 null，流程直接跳过。 */
import { t } from './i18n.js?v=72';

const TURNSTILE_SRC = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit&hl=zh-cn';
// 验证通过后先让用户看到“验证通过”的反馈，短暂停留再生成链接；
// 托管模式下 Turnstile 会无感通过，如果立刻关卡片，看起来就像没验证直接生成了。
const VERIFY_OK_HOLD = 650;

export function createTurnstileVerifier({ els, openModal, closeModal, trapTab, fetchWithTimeout, reportClientError, onVerified, onFallback }) {
  const { verifyPanel, verifyTitle, turnstileSlot, verifyOk, verifyErr, verifyCancelBtn, verifyRetryBtn, verifyFallbackBtn, verifyHint, makeLinkBtn } = els;
  let siteKey = '';
  let configLoaded = false;
  let configFailed = false;
  let configLoading = null;
  let tsLoading = null;
  let tsWidget = null;
  let verifyPass = '';
  let verifySeq = 0;
  let verifyDone = false;
  let verifyCommitTimer = 0;
  let fallbackTimer = 0;
  let countdownTimer = 0;
  const FALLBACK_AFTER = 14000;
  function stopFallbackClock() { clearTimeout(fallbackTimer); clearInterval(countdownTimer); fallbackTimer = 0; countdownTimer = 0; }
  function showFallback() {
    stopFallbackClock();
    if (verifyHint) verifyHint.textContent = t('verify.fallback_hint');
    if (verifyFallbackBtn) verifyFallbackBtn.hidden = false;
  }
  function startFallbackClock() {
    stopFallbackClock();
    if (verifyFallbackBtn) verifyFallbackBtn.hidden = true;
    let left = Math.round(FALLBACK_AFTER / 1000);
    if (verifyHint) verifyHint.textContent = t('verify.waiting', { n: left });
    countdownTimer = setInterval(() => {
      left--;
      if (left > 0 && verifyHint && !verifyPanel.hidden) verifyHint.textContent = t('verify.waiting', { n: left });
    }, 1000);
    fallbackTimer = setTimeout(() => { if (!verifyPanel.hidden && !verifyDone) showFallback(); }, FALLBACK_AFTER);
  }

  function loadConfig() {
    if (configLoaded) return Promise.resolve(siteKey);
    if (configLoading) return configLoading;
    configLoading = fetchWithTimeout('/api/config', { cache: 'no-store' }, 6000)
      .then(async r => {
        if (!r.ok) throw new Error('config_failed');
        const d = await r.json();
        siteKey = d && d.turnstile && typeof d.turnstile.siteKey === 'string' ? d.turnstile.siteKey : '';
        if (d && d.counters === false) reportClientError('counters_degraded');
        configLoaded = true;
        configFailed = false;
        return siteKey;
      })
      .catch(() => {
        // 返回 null 明确区分“配置接口失败”与“站点未启用 Turnstile（返回空字符串）”，
        // 避免前端在失败时带着空 token 反复提交形成死循环
        configFailed = true;
        return null;
      })
      .finally(() => { configLoading = null; });
    return configLoading;
  }

  function loadTurnstile() {
    if (window.turnstile && typeof window.turnstile.render === 'function') return Promise.resolve(window.turnstile);
    if (tsLoading) return tsLoading;
    tsLoading = new Promise((resolve, reject) => {
      let done = false;
      const finish = ok => {
        if (done) return;
        done = true;
        if (ok && window.turnstile) resolve(window.turnstile);
        else { tsLoading = null; reject(new Error('turnstile_load_failed')); }
      };
      const s = document.createElement('script');
      s.src = TURNSTILE_SRC;
      s.async = true;
      s.onload = () => finish(true);
      s.onerror = () => finish(false);
      document.head.appendChild(s);
      setTimeout(() => finish(false), 10000);
    });
    return tsLoading;
  }

  function teardownTurnstile() {
    const w = tsWidget;
    tsWidget = null;
    if (w !== null && window.turnstile) {
      // 延迟移除：避免在 Turnstile 自己的回调栈里拆节点
      setTimeout(() => { try { window.turnstile.remove(w); } catch { /* ignore */ } }, 0);
    }
    setTimeout(() => {
      try { if (tsWidget === null) turnstileSlot.textContent = ''; } catch { /* ignore */ }
    }, 0);
  }

  function setVerifyError(msg) {
    verifyErr.hidden = !msg;
    verifyErr.textContent = msg || '';
    verifyRetryBtn.hidden = !msg;
    if (msg) showFallback();
  }

  function resetVerifyView() {
    clearTimeout(verifyCommitTimer);
    verifyCommitTimer = 0;
    verifyTitle.textContent = t('verify.title');
    verifyOk.hidden = true;
    verifyCancelBtn.hidden = false;
    verifyRetryBtn.hidden = true;
    verifyErr.hidden = true;
    verifyErr.textContent = '';
    if (verifyFallbackBtn) verifyFallbackBtn.hidden = true;
    if (verifyHint) verifyHint.textContent = '';
  }

  function setVerifySuccess() {
    stopFallbackClock();
    if (verifyHint) verifyHint.textContent = '';
    if (verifyFallbackBtn) verifyFallbackBtn.hidden = true;
    verifyErr.hidden = true; verifyErr.textContent = ''; verifyRetryBtn.hidden = true;
    verifyTitle.textContent = t('verify.passed');
    verifyOk.hidden = false;
    verifyRetryBtn.hidden = true;
    verifyCancelBtn.hidden = true;
    // 按钮隐藏后焦点会掉到 body，Esc 就传不到面板上；把焦点落在对话框容器本身
    try { verifyPanel.focus({ preventScroll: true }); } catch { /* ignore */ }
  }

  function cancelVerify() {
    stopFallbackClock();
    if (verifyPanel.hidden) return;
    verifySeq++;
    verifyDone = true;
    clearTimeout(verifyCommitTimer);
    verifyCommitTimer = 0;
    if (makeLinkBtn) { makeLinkBtn.disabled = false; makeLinkBtn.textContent = '生成链接'; }
    closeModal(verifyPanel, true);
  }

  function renderVerifyWidget() {
    const key = siteKey;
    if (!key || verifyPanel.hidden) return;
    const myRender = ++verifySeq;
    verifyDone = false;
    resetVerifyView();
    startFallbackClock();
    turnstileSlot.textContent = t('verify.loading');
    loadTurnstile().then(ts => {
      if (verifyPanel.hidden || myRender !== verifySeq) return;
      turnstileSlot.textContent = '';
      try {
        tsWidget = ts.render(turnstileSlot, {
          sitekey: key,
          action: 'create_letter',
          language: 'zh-cn',
          theme: (window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches) ? 'dark' : 'light',
          appearance: 'always',
          callback: token => {
            if (verifyDone || verifyPanel.hidden || myRender !== verifySeq) return;
            verifyDone = true;
            verifySeq++;
            const pass = verifyPass;
            const myDone = verifySeq;
            setVerifySuccess();
            clearTimeout(verifyCommitTimer);
            verifyCommitTimer = setTimeout(() => {
              verifyCommitTimer = 0;
              // 停留期间用户取消（verifySeq 会再自增）或面板已关，就不再生成
              if (verifyPanel.hidden || myDone !== verifySeq) return;
              closeModal(verifyPanel, false);
              onVerified(pass, token);
            }, VERIFY_OK_HOLD);
          },
          'error-callback': () => {
            if (myRender !== verifySeq) return;
            setVerifyError(t('verify.error'));
          },
          'expired-callback': () => {
            if (myRender !== verifySeq) return;
            setVerifyError(t('verify.expired'));
          },
          'timeout-callback': () => {
            if (myRender !== verifySeq) return;
            setVerifyError(t('verify.timeout'));
          },
        });
      } catch {
        turnstileSlot.textContent = '';
        setVerifyError(t('verify.boot_failed'));
      }
    }).catch(() => {
      if (verifyPanel.hidden || myRender !== verifySeq) return;
      turnstileSlot.textContent = '';
      setVerifyError(t('verify.load_failed'));
    });
  }

  function openVerify(key, pass) {
    if (!verifyPanel.hidden) return;
    siteKey = key;
    verifyPass = pass;
    verifyDone = false;
    resetVerifyView();
    if (makeLinkBtn) makeLinkBtn.disabled = true;
    verifyPanel.hidden = false;
    openModal(verifyPanel, verifyCancelBtn, 40, { keepBelow: true });
    renderVerifyWidget();
  }

  verifyCancelBtn.addEventListener('click', cancelVerify);
  verifyRetryBtn.addEventListener('click', () => {
    // 重试不清空卡片：标题/按钮/提示都留着，只换验证组件
    verifyDone = false;
    verifyErr.hidden = true; verifyErr.textContent = '';
    verifyRetryBtn.hidden = false;
    startFallbackClock();
    if (tsWidget !== null && window.turnstile) {
      try { window.turnstile.reset(tsWidget); return; } catch { /* ignore */ }
    }
    renderVerifyWidget();
  });
  if (verifyFallbackBtn) verifyFallbackBtn.addEventListener('click', () => {
    stopFallbackClock();
    verifySeq++; verifyDone = true;
    closeModal(verifyPanel, false);
    if (onFallback) onFallback(verifyPass);
  });
  verifyPanel.addEventListener('keydown', e => {
    if (e.key === 'Escape') { e.preventDefault(); cancelVerify(); return; }
    trapTab(verifyPanel, e);
  });

  return {
    loadConfig,
    open: openVerify,
    cancel: cancelVerify,
    teardown: teardownTurnstile,
    isOpen: () => !verifyPanel.hidden,
    isConfigLoaded: () => configLoaded,
    isConfigFailed: () => configFailed,
  };
}
