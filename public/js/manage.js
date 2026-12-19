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

  async function postJSON(url, body) {
    var r = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body)
    });
    var d = await r.json().catch(function () { return {}; });
    return { ok: r.ok, status: r.status, data: d };
  }

  async function load() {
    try {
      // 密钥放在 body 里，不放进 URL：query 会进访问日志和 Referer
      var r = await postJSON('/api/letters/' + encodeURIComponent(id) + '/manage', { key: key });
      if (!r.ok) {
        setMsg(r.data.error === 'forbidden' ? '管理密钥不对，打不开。' : '这封信已经找不到了。');
        $('#revoke').disabled = true;
        return;
      }
      var d = r.data;
      $('#c').textContent = fmt(d.createdAt);
      $('#s').textContent = d.revoked ? '已撤回' : '正常';
      $('#e').textContent = fmt(d.expiresAt);
      $('#v').textContent = d.views + (d.maxViews ? ' / ' + d.maxViews : '');
      $('#revoke').disabled = !!d.revoked;
      if (d.revoked) setMsg('这封信已经撤回，链接现在打不开。');
    } catch (e) {
      setMsg('网络没接通，刷新页面再试一次。');
      $('#revoke').disabled = true;
    }
  }

  $('#revoke').onclick = async function () {
    if (!confirm('撤回后，这个链接就打不开了。确定吗？')) return;
    var b = $('#revoke');
    b.disabled = true;
    try {
      var r = await postJSON('/api/letters/' + encodeURIComponent(id) + '/revoke', { key: key });
      if (r.ok) {
        setMsg('已撤回，链接现在打不开了。');
        $('#s').textContent = '已撤回';
      } else {
        setMsg(r.data.error === 'forbidden' ? '管理密钥不对，没法撤回。' : '撤回失败，请稍后再试。');
        b.disabled = false;
      }
    } catch (e) {
      setMsg('网络没接通，请稍后再试。');
      b.disabled = false;
    }
  };

  $('#back').onclick = function () { location.href = '/'; };
  load();
})();
