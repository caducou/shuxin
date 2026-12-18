/* 管理页脚本：从 /m/:id#k=... 读取密钥，用 POST body 调接口，不把密钥放进 query */
(function () {
  'use strict';
  var id = location.pathname.split('/').filter(Boolean).pop();
  var key = decodeURIComponent(location.hash.replace(/^#k=/, ''));
  var $ = function (s) { return document.querySelector(s); };
  var fmt = function (t) { return t ? new Date(t * 1000).toLocaleString('zh-CN') : '永久'; };

  function setMsg(text) {
    $('#msg').textContent = text || '';
  }

  async function load() {
    // 密钥放在 body 里，不放进 URL：query 会进访问日志和 Referer
    const r = await fetch('/api/letters/' + id + '/manage', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ key })
    });
    const d = await r.json().catch(function () { return {}; });
    if (!r.ok) {
      setMsg(d.error === 'forbidden' ? '管理密钥不对，打不开。' : '这封信已经找不到了。');
      $('#revoke').disabled = true;
      return;
    }
    $('#c').textContent = fmt(d.createdAt);
    $('#s').textContent = d.revoked ? '已撤回' : '正常';
    $('#e').textContent = fmt(d.expiresAt);
    $('#v').textContent = d.views + (d.maxViews ? ' / ' + d.maxViews : '');
    $('#revoke').disabled = !!d.revoked;
  }

  $('#revoke').onclick = async function () {
    if (!confirm('撤回后，这个链接就打不开了。确定吗？')) return;
    const r = await fetch('/api/letters/' + id + '/revoke', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ key })
    });
    setMsg(r.ok ? '已撤回，链接现在打不开了。' : '撤回失败，请稍后再试。');
    if (r.ok) { $('#s').textContent = '已撤回'; $('#revoke').disabled = true; }
  };

  $('#back').onclick = function () { location.href = '/'; };
  load();
})();
