/* 首页启动兜底：模块脚本长时间没起来时给出提示，并自动重试一次。
   单独成文件是为了让公开页 CSP 去掉 script-src 的 'unsafe-inline'。 */
(function () {
  'use strict';
  var box = document.getElementById('bootFail');
  var note = document.getElementById('bootNote');
  function show(msg, force) {
    // 正常情况下启动成功后不再打扰；force 用于启动后真正出错时兜底（这时需要盖住空页面）
    if (!force && document.documentElement.dataset.booted === '1') return;
    if (msg) note.textContent = msg;
    box.hidden = false;
  }
  window.__showBootFail = show;
  document.getElementById('bootRetry').addEventListener('click', function () { location.reload(); });
  window.addEventListener('error', function (e) {
    if (e.target && e.target.tagName === 'SCRIPT') show('脚本没下来，可能是网络抖了一下。');
  }, true);
  var RETRY = 'shuxin-boot-retry';
  setTimeout(function () {
    if (document.documentElement.dataset.booted === '1') return;
    var n = 0;
    try { n = Number(sessionStorage.getItem(RETRY)) || 0; } catch { /* ignore */ }
    // 只自动重试一次：如果是代理或缓存坏了，换个请求往往就好了；再失败就把话说清楚
    if (n < 1) {
      try { sessionStorage.setItem(RETRY, '1'); } catch { /* ignore */ }
      show('第一次没下来，正在重新加载…');
      setTimeout(function () { location.reload(); }, 900);
    } else {
      show('试了两次都没下来。检查一下网络，或者换用系统浏览器打开。');
    }
  }, 6000);
  /* 首次访问：小芽（漫游空间入口）一次性气泡，点过/看过就不再出现 */
  try {
    var bubble = document.getElementById('roamBubble');
    var roamLink = document.querySelector('.corner-roam');
    if (bubble && roamLink && !localStorage.getItem('shuxin-roam-bubble-seen')) {
      setTimeout(function () { bubble.hidden = false; }, 1200);
      var dismiss = function () {
        bubble.hidden = true;
        try { localStorage.setItem('shuxin-roam-bubble-seen', '1'); } catch { /* ignore */ }
      };
      roamLink.addEventListener('click', dismiss);
      ['letter', 'toName', 'fromName'].forEach(function (id) {
        var el = document.getElementById(id);
        if (el) el.addEventListener('input', dismiss);
      });
      bubble.addEventListener('click', dismiss);
      setTimeout(dismiss, 9000);
    }
  } catch { /* ignore */ }
})();
