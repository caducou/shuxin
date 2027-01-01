/* 监管后台的页面模板。
   只有 Worker 在管理员会话校验通过后才会返回这份页面；
   页面本身不内嵌任何信件数据，所有内容都由前端用 textContent 渲染，避免 XSS。
   内联脚本里刻意不使用模板字符串，外层用模板字符串拼装时不会互相干扰。 */

const SHARED_CSS = `
  *{box-sizing:border-box}
  html,body{margin:0}
  body{background:#eceef1;color:#23262b;font:13px/1.65 ui-sans-serif,system-ui,-apple-system,"PingFang SC","Microsoft YaHei",sans-serif}
  button,input,select,textarea{font:inherit;color:inherit}
  button{cursor:pointer}
  a{color:#2b5f8a}
  .mono{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}
`;

export function loginPage(nonce) {
  return `<!doctype html><html lang="zh-CN"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow">
<title>监管后台登录 · 见信如树</title>
<style>${SHARED_CSS}
  .wrap{min-height:100vh;display:grid;place-items:center;padding:24px}
  .card{width:min(92vw,360px);padding:28px 24px;border-radius:18px;background:#fff;box-shadow:0 18px 50px rgba(24,26,30,.12)}
  h1{margin:0 0 6px;font-size:15px;font-weight:600;letter-spacing:.12em}
  p.sub{margin:0 0 18px;color:rgba(35,38,43,.6);font-size:12px}
  label{display:block;font-size:12px;color:rgba(35,38,43,.7);margin-bottom:6px}
  input{width:100%;height:42px;padding:0 12px;border:1px solid rgba(35,38,43,.2);border-radius:10px;background:#fafbfc}
  input:focus{outline:2px solid rgba(43,95,138,.45);outline-offset:1px;border-color:transparent}
  button{width:100%;height:42px;margin-top:14px;border:0;border-radius:10px;background:#23262b;color:#fff;font-weight:500}
  button[disabled]{opacity:.45;cursor:default}
  .err{margin:12px 0 0;min-height:1.2em;font-size:12px;color:#b4362c}
</style></head><body>
<div class="wrap"><form class="card" id="f">
  <h1>监管后台</h1>
  <p class="sub">仅管理员可访问，登录状态一小时后失效。</p>
  <label for="user">用户名（单管理员可留空）</label>
  <input id="user" type="text" name="username" autocomplete="username" placeholder="多管理员时填写，如 admin" maxlength="32">
  <label for="pw" style="margin-top:12px">管理员密码</label>
  <input id="pw" type="password" autocomplete="current-password" required autofocus>
  <button id="go" type="submit">登录</button>
  <p class="err" id="err" role="alert"></p>
</form></div>
<script nonce="${nonce}">
(function(){
  'use strict';
  var f = document.getElementById('f');
  var user = document.getElementById('user');
  var pw = document.getElementById('pw');
  var err = document.getElementById('err');
  var go = document.getElementById('go');
  var busy = false;
  f.addEventListener('submit', function(ev){
    ev.preventDefault();
    if (busy) return;
    busy = true; go.disabled = true; err.textContent = '';
    fetch('/admin/api/login', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: user ? user.value : '', password: pw.value })
    }).then(function(r){
      return r.json().catch(function(){ return {}; }).then(function(d){
        if (r.ok && d.ok) { location.reload(); return; }
        if (r.status === 429) {
          var wait = d && d.retryAfter ? Number(d.retryAfter) : 0;
          err.textContent = wait > 0
            ? '尝试次数有点多，请 ' + wait + ' 秒后再试。'
            : '尝试次数有点多，请过一会儿再试。';
        }
        else if (r.status === 503) {
          err.textContent = d.error === 'admin_unconfigured'
            ? '后台尚未配置登录密钥（ADMIN_SESSION_SECRET）。'
            : (d.error === 'internal' ? '服务暂时不可用，请稍后再试。' : '后台暂时不可用，请稍后再试。');
        }
        else if (r.status === 403) err.textContent = '请从后台登录页提交。';
        else err.textContent = '密码不对。';
        busy = false; go.disabled = false; pw.select();
      });
    }).catch(function(){
      err.textContent = '网络不通，请稍后再试。';
      busy = false; go.disabled = false;
    });
  });
})();
</script></body></html>`;
}

export function adminPage(nonce) {
  return `<!doctype html><html lang="zh-CN"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow">
<title>监管后台 · 见信如树</title>
<style>${SHARED_CSS}
  body{padding:0 0 64px}
  .top{position:sticky;top:0;z-index:5;display:flex;align-items:center;justify-content:space-between;gap:12px;
       padding:12px 20px;background:rgba(255,255,255,.92);backdrop-filter:blur(8px);border-bottom:1px solid rgba(35,38,43,.08)}
  .brand{display:flex;align-items:baseline;gap:10px;font-weight:600;letter-spacing:.08em}
  .brand small{font-weight:400;color:rgba(35,38,43,.5);letter-spacing:0}
  .who{font-size:12px;color:rgba(35,38,43,.65);margin-left:auto;margin-right:10px;white-space:nowrap}
  body[data-role="viewer"] .mod-only,body[data-role="viewer"] .admin-only,
  body[data-role="moderator"] .admin-only{display:none!important}
  .admins-list{display:flex;flex-direction:column;gap:6px;margin-bottom:12px}
  .admins-item{display:flex;align-items:center;gap:10px;padding:8px 10px;border:1px solid rgba(35,38,43,.08);border-radius:8px;background:#fafbfc;font-size:12px;flex-wrap:wrap}
  .admins-item b{font-weight:600}
  .admins-item .role{font-size:11px;padding:1px 7px;border-radius:999px;background:#eef1f4;color:#4b5560}
  .admins-form{display:flex;flex-wrap:wrap;gap:8px;align-items:center}
  .admins-form input,.admins-form select{height:34px;padding:0 8px;border:1px solid rgba(35,38,43,.16);border-radius:8px;background:#fafbfc;min-width:0}
  .top button{height:34px;padding:0 14px;border-radius:8px;border:1px solid rgba(35,38,43,.18);background:#fff}
  main{max-width:1280px;margin:0 auto;padding:18px 16px 0}
  .stats{display:grid;grid-template-columns:repeat(auto-fit,minmax(130px,1fr));gap:10px;margin-bottom:16px}
  .stat{padding:12px 14px;border-radius:12px;background:#fff;border:1px solid rgba(35,38,43,.07)}
  .stat b{display:block;font-size:20px;font-weight:600;line-height:1.3}
  .stat span{font-size:11px;color:rgba(35,38,43,.55)}
  .stat-btn{text-align:left;font:inherit;color:inherit;cursor:pointer;transition:border-color .15s,box-shadow .15s}
  .stat-btn:hover{border-color:rgba(35,38,43,.28);box-shadow:0 3px 10px rgba(24,26,30,.06)}
  .stat-btn:focus-visible{outline:2px solid rgba(43,95,138,.45);outline-offset:1px}
  .panel{padding:14px;border-radius:12px;background:#fff;border:1px solid rgba(35,38,43,.07);margin-bottom:14px}
  .panel h2{margin:0 0 10px;font-size:13px;font-weight:600;letter-spacing:.06em}
  .panel-head{display:flex;align-items:center;justify-content:space-between;gap:10px;margin-bottom:10px}
  .panel-head h2{margin:0}
  .idx-note{margin:0 0 10px;padding:8px 10px;border-radius:8px;background:#fdf6e6;color:#7a5a14;font-size:12px}
  .stats-note{margin:-6px 0 16px;font-size:11px;line-height:1.65;color:rgba(35,38,43,.6)}
  .stats-warn{margin:-6px 0 16px;padding:8px 10px;border-radius:8px;background:#fdf1e0;color:#7a4d0c;font-size:12px;line-height:1.6}
  .session-warn{display:flex;align-items:center;justify-content:space-between;gap:10px;margin:0 0 12px;padding:10px 12px;border-radius:10px;background:#fff4e5;border:1px solid rgba(180,120,20,.25);color:#7a4d0c;font-size:12px;line-height:1.6}
  .health{margin:0 0 14px;padding:12px 14px;border-radius:12px;background:#fff;border:1px solid rgba(35,38,43,.07)}
  .health-head{display:flex;align-items:center;justify-content:space-between;gap:10px;margin-bottom:6px}
  .health-head h2{margin:0;font-size:13px;font-weight:600;letter-spacing:.06em;display:flex;align-items:center;gap:8px}
  .health-pill{display:inline-block;padding:2px 8px;border-radius:999px;font-size:11px;font-weight:400;letter-spacing:0;background:#eef1f4;color:#4b5560}
  .health-pill[data-status="ok"]{background:#e7f5ec;color:#1e6b3a}
  .health-pill[data-status="degraded"]{background:#fdf1e0;color:#7a4d0c}
  .health-pill[data-status="down"]{background:#fde8e4;color:#9b2f24}
  .health-issues{margin:4px 0 6px;padding:0 0 0 16px;font-size:12px;line-height:1.7;color:rgba(35,38,43,.72)}
  .health-issues li[data-level="error"]{color:#9b2f24}
  .health-issues li[data-level="warn"]{color:#7a4d0c}
  .health-issues li[data-level="info"]{color:rgba(35,38,43,.62)}
  .health-issues:empty::before{content:"没有发现需要处理的问题";color:rgba(35,38,43,.55)}
  .health-meta{margin:0;font-size:11px;line-height:1.65;color:rgba(35,38,43,.55)}
  .batch-scope{font-size:11px;color:rgba(35,38,43,.5);white-space:nowrap}
  .filters{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:8px 10px}
  .filters label{display:flex;flex-direction:column;gap:4px;font-size:11px;color:rgba(35,38,43,.58)}
  .filters input,.filters select,.panel textarea,.panel select{height:34px;padding:0 8px;border:1px solid rgba(35,38,43,.16);border-radius:8px;background:#fafbfc;min-width:0}
  .filters .wide{grid-column:span 2}
  .row-actions{display:flex;gap:8px;align-items:center;margin-top:10px;flex-wrap:wrap}
  .btn{height:34px;padding:0 14px;border-radius:8px;border:0;background:#23262b;color:#fff}
  .btn.ghost{background:#fff;color:#23262b;box-shadow:inset 0 0 0 1px rgba(35,38,43,.18)}
  .btn.danger{background:#b4362c}
  .btn.sm{height:26px;padding:0 8px;font-size:11px;border-radius:6px}
  .btn[disabled]{opacity:.45;cursor:default}
  .msg{min-height:1.2em;font-size:12px;color:rgba(35,38,43,.65);margin:8px 0 0}
  .msg.err{color:#b4362c}
  .table-wrap{overflow-x:auto;border-radius:10px;border:1px solid rgba(35,38,43,.07);background:#fff}
  table{width:100%;border-collapse:collapse;font-size:12px;min-width:1080px}
  th,td{padding:8px 10px;text-align:left;border-bottom:1px solid rgba(35,38,43,.06);vertical-align:top}
  th{position:sticky;top:0;background:#f6f7f8;font-weight:600;color:rgba(35,38,43,.66);white-space:nowrap}
  tbody tr:hover{background:#fafbfc}
  td.clip{max-width:180px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  td.ops{white-space:nowrap}
  td.ops button{margin:0 3px 3px 0}
  .badge{display:inline-block;padding:1px 7px;border-radius:99px;font-size:11px;background:#eef0f2;color:#4a4f57;white-space:nowrap}
  .badge.ok{background:#e6f2e9;color:#1f6b38}
  .badge.revoked{background:#f8e7e5;color:#a4362c}
  .badge.expired{background:#f1efe6;color:#7a6a2c}
  .badge.limit{background:#ece8f6;color:#5a4691}
  .badge.low{background:#eef4e4;color:#5c6f2a}
  .badge.medium{background:#fdf1dd;color:#8c5a12}
  .badge.high{background:#f8e2df;color:#a42c21}
  .badge.roam{background:#e3f0e8;color:#1f6b38}
  .badge.report{background:#fbe3da;color:#a03a24}
  .kind-tabs{display:inline-flex;gap:4px;margin-left:12px;vertical-align:middle}
  .kind-tabs .btn[aria-pressed="true"]{background:#2f4636;color:#fff;border-color:#2f4636}
  .pager{display:flex;gap:10px;align-items:center;justify-content:flex-end;margin-top:10px;font-size:12px;color:rgba(35,38,43,.6)}
  .batch-bar{display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin:0 0 10px}
  .batch-bar select,.batch-bar input[type=text]{height:30px;padding:0 8px;border:1px solid rgba(35,38,43,.16);border-radius:8px;background:#fafbfc;font-size:12px;min-width:0}
  .sel-ids{font-size:11px;color:rgba(35,38,43,.55);max-width:420px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}
  .detail{margin-top:14px}
  .detail-head{display:flex;justify-content:space-between;align-items:center;gap:10px;margin-bottom:10px}
  .detail-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:8px 18px;margin-bottom:12px}
  .kv{display:flex;flex-direction:column;gap:2px;font-size:12px;min-width:0}
  .kv span{color:rgba(35,38,43,.52);font-size:11px}
  .kv b{font-weight:500;word-break:break-all}
  .letter-body{white-space:pre-wrap;word-break:break-word;max-height:380px;overflow:auto;padding:14px;
               border-radius:10px;background:#fafbfc;border:1px solid rgba(35,38,43,.08);font-size:13px;line-height:1.8}
  .locked-box{padding:14px;border-radius:10px;background:#f6f4ee;border:1px dashed rgba(35,38,43,.2);color:#6a6046}
  .photo{max-width:200px;max-height:260px;border-radius:8px;border:1px solid rgba(35,38,43,.1);image-rendering:pixelated;display:block;margin-top:8px}
  .detail-actions{display:grid;grid-template-columns:1fr 1fr;gap:12px;margin-top:14px}
  .detail-actions .box{padding:12px;border-radius:10px;background:#fafbfc;border:1px solid rgba(35,38,43,.07);display:flex;flex-direction:column;gap:8px}
  .detail-actions textarea{height:74px;padding:8px;resize:vertical}
  .audit-list{display:flex;flex-direction:column;gap:0}
  .audit-more{display:flex;gap:10px;align-items:center;flex-wrap:wrap;margin-top:10px}
  .audit-more[hidden]{display:none}
  .audit-item{display:grid;grid-template-columns:150px 170px 90px 78px 1fr;gap:8px;padding:7px 2px;border-bottom:1px solid rgba(35,38,43,.06);font-size:12px;align-items:baseline}
  .audit-item .act{font-weight:500}
  .muted{color:rgba(35,38,43,.5)}
  @media (max-width:720px){
    .filters .wide{grid-column:span 1}
    .detail-actions{grid-template-columns:1fr}
    .audit-item{grid-template-columns:1fr 1fr;gap:2px 10px}
    .audit-item .detail-text{grid-column:span 2}
  }
</style></head><body>
<header class="top">
  <div class="brand">见信如树 · 监管后台<small>仅管理员</small></div>
  <span class="who" id="whoami" aria-live="polite"></span>
  <button id="logout" type="button">退出登录</button>
</header>
<main>
  <div class="session-warn" id="sessionWarn" role="status" hidden>
    <span id="sessionWarnText">登录即将到期，请先保存正在填写的内容。</span>
    <button class="btn ghost sm" id="reloginBtn" type="button">现在重新登录</button>
  </div>
  <section class="stats" id="stats" aria-label="总览"></section>
  <p class="stats-note">信件数量按列表索引统计；打开次数由阅读端显示后上报，配置 Durable Object 时为<b>原子计数</b>（回退 KV 环境仍为近似值）。后台列表读取计数镜像，极端情况下可能短暂滞后，仅用于“只看一次”等次数限制，不作为精确审计依据。统计每次最多扫描 50 页（约 5 万条），超出会提示“未覆盖全部信件”。</p>
  <p class="stats-warn" id="statsWarn" role="status" hidden></p>
  <p class="stats-note" id="errorMetrics" aria-live="polite">今日接口异常计数（近似）：加载中…</p>

  <section class="health" id="healthCard" aria-labelledby="healthTitle">
    <div class="health-head">
      <h2 id="healthTitle">运行健康 <span class="health-pill" id="healthPill" data-status="loading">加载中</span></h2>
      <button class="btn ghost sm" id="healthRefresh" type="button">刷新健康状态</button>
    </div>
    <ul class="health-issues" id="healthIssues" aria-live="polite"></ul>
    <p class="health-meta" id="healthMeta">等待总览数据…</p>
  </section>

  <section class="panel" aria-label="筛选">
    <h2>筛选与搜索</h2>
    <form id="filterForm" class="filters">
      <label>关键词（ID / 收件人 / 署名 / 摘要）
        <input id="q" type="search" placeholder="输入关键词">
      </label>
      <label>收件人
        <input id="fTo" type="text">
      </label>
      <label>署名
        <input id="fFrom" type="text">
      </label>
      <label>主题
        <select id="fTheme">
          <option value="">全部</option>
          <option value="leaves">绿叶</option>
          <option value="petals">粉樱</option>
          <option value="ginkgo">银杏</option>
          <option value="maple">枫红</option>
          <option value="snow">雪林</option>
          <option value="wave">海浪</option>
          <option value="custom">自定义</option>
        </select>
      </label>
      <label>是否加密
        <select id="fEnc">
          <option value="">全部</option>
          <option value="0">未加密</option>
          <option value="1">已加密</option>
        </select>
      </label>
      <label>状态
        <select id="fStatus">
          <option value="">全部</option>
          <option value="normal">正常</option>
          <option value="expired">已过期</option>
          <option value="revoked">已撤回</option>
          <option value="limit">超限</option>
        </select>
      </label>
      <label>风险等级
        <select id="fRisk">
          <option value="">全部</option>
          <option value="none">无</option>
          <option value="low">低</option>
          <option value="medium">中</option>
          <option value="high">高</option>
        </select>
      </label>
      <label>审核状态
        <select id="fReviewed">
          <option value="">全部</option>
          <option value="0">未审核</option>
          <option value="1">已审核</option>
        </select>
      </label>
      <label>创建时间从
        <input id="fSince" type="date">
      </label>
      <label>创建时间到
        <input id="fUntil" type="date">
      </label>
      <label>审核时间从
        <input id="fReviewedSince" type="date">
      </label>
      <label>审核时间到
        <input id="fReviewedUntil" type="date">
      </label>
    </form>
    <div class="row-actions">
      <button class="btn" id="searchBtn" type="button">查询</button>
      <button class="btn ghost" id="resetBtn" type="button">清空条件</button>
      <button class="btn ghost" id="encUnreviewedBtn" type="button">只看加密未审核</button>
      <span class="msg" id="listMsg" role="status"></span>
    </div>
  </section>

  <section class="panel" aria-label="信件列表">
    <div class="panel-head">
      <h2>信件列表<span class="kind-tabs" role="group" aria-label="信件类型">
        <button class="btn ghost sm" id="kindPrivate" type="button" aria-pressed="true">私密信</button>
        <button class="btn ghost sm mod-only" id="kindRoam" type="button" aria-pressed="false">漫游公开信</button>
      </span></h2>
      <button class="btn ghost sm admin-only" id="backfillBtn" type="button">补建旧信索引</button>
    </div>
    <p class="idx-note" id="roamNotice" hidden>漫游公开信是用户在漫游空间种下的公开信，每个进入漫游空间的人都能读；删除后立即从路上消失。列表按最新在前分页（每页 20 封，可点“下一页”翻更早的信）；下方筛选中的关键词/收件人/署名/主题会由服务端按最新顺序扫描匹配，每次最多扫描 200 封，未扫完可继续点“下一页”。</p>
    <p class="idx-note" id="idxNotice" hidden>旧信索引正在后台生成，列表可能暂时不完整；完成后会自动刷新。</p>
    <div class="batch-bar admin-only" id="batchBar">
      <span class="muted" id="selInfo">已选 0 封（当前页）</span>
      <span class="batch-scope" id="batchScope">批量操作仅作用当前页已勾选的信件</span>
      <span class="sel-ids" id="selIds" hidden></span>
      <button class="btn ghost sm" id="selClear" type="button" hidden>清空选择</button>
      <select id="batchAction" aria-label="批量操作">
        <option value="flag:high">标记为高风险</option>
        <option value="flag:medium">标记为中风险</option>
        <option value="flag:low">标记为低风险</option>
        <option value="flag:none">清除风险标记</option>
        <option value="note">追加后台备注</option>
        <option value="review">标记已审核</option>
        <option value="review:off">取消已审核</option>
        <option value="revoke">批量撤回</option>
        <option value="purge">物理清理（不可恢复）</option>
      </select>
      <input id="batchNote" type="text" maxlength="1000" placeholder="批量追加的备注内容" hidden>
      <button class="btn sm" id="batchApply" type="button">执行</button>
      <button class="btn ghost sm" id="exportJson" type="button">导出 JSON</button>
      <button class="btn ghost sm" id="exportCsv" type="button">导出 CSV</button>
      <button class="btn ghost sm" id="exportCancel" type="button" hidden>取消导出</button>
      <span class="msg" id="batchMsg" role="status" style="margin:0"></span>
    </div>
    <div class="table-wrap">
      <table>
        <thead><tr>
          <th><input type="checkbox" id="checkAll" aria-label="选择本页"></th>
          <th>ID</th><th>创建时间</th><th>过期时间</th><th>加密</th><th>主题</th>
          <th>收件人</th><th>署名</th><th>摘要</th><th>查看次数</th><th>状态</th>
          <th>风险</th><th>审核</th><th>后台备注</th><th>操作</th>
        </tr></thead>
        <tbody id="rows"></tbody>
      </table>
    </div>
    <div class="pager">
      <span id="pageInfo"></span>
      <button class="btn ghost sm" id="prevBtn" type="button" disabled>上一页</button>
      <button class="btn ghost sm" id="nextBtn" type="button" disabled>下一页</button>
    </div>
  </section>

  <section class="panel detail" id="detail" hidden aria-label="信件详情">
    <div class="detail-head">
      <h2 style="margin:0">信件详情</h2>
      <button class="btn ghost sm" id="closeDetail" type="button">收起</button>
    </div>
    <div id="detailBody"></div>
    <p class="msg" id="detailMsg" role="status"></p>
    <div class="detail-actions">
      <div class="box mod-only">
        <label class="muted" for="riskSel">风险等级</label>
        <select id="riskSel">
          <option value="none">无</option>
          <option value="low">低</option>
          <option value="medium">中</option>
          <option value="high">高</option>
        </select>
        <div class="row-actions" style="margin-top:0">
          <button class="btn sm" id="flagBtn" type="button">标记风险</button>
          <button class="btn ghost sm" id="reviewBtn" type="button">标记已审核</button>
        </div>
      </div>
      <div class="box mod-only">
        <label class="muted" for="noteInput">后台备注（普通用户不可见；默认追加，保留原备注）</label>
        <textarea id="noteInput" maxlength="1000" placeholder="输入要追加或覆盖的备注内容（最多 1000 字）"></textarea>
        <div class="row-actions" style="margin-top:0">
          <button class="btn sm" id="noteBtn" type="button">追加备注</button>
          <button class="btn ghost sm" id="noteOverwriteBtn" type="button">覆盖原备注</button>
          <button class="btn danger sm admin-only" id="revokeBtn" type="button">管理员撤回</button>
          <button class="btn danger sm admin-only" id="purgeBtn" type="button">物理清理</button>
        </div>
      </div>
    </div>
  </section>

  <section class="panel admin-only" id="adminsPanel" aria-label="管理员账号">
    <h2>管理员账号</h2>
    <div class="admins-list" id="adminsList"><span class="muted">加载中…</span></div>
    <form class="admins-form" id="adminForm">
      <input id="adminUser" type="text" name="newusername" autocomplete="off" placeholder="用户名（小写字母数字 _ . -）" maxlength="32" required>
      <input id="adminPass" type="password" autocomplete="new-password" placeholder="密码（至少 8 位，留空表示不改）" maxlength="128">
      <select id="adminRole" aria-label="角色">
        <option value="viewer">只读（viewer）</option>
        <option value="moderator">审核（moderator）</option>
        <option value="admin">管理员（admin）</option>
      </select>
      <button class="btn sm" id="adminSave" type="submit">保存账号</button>
      <span class="msg" id="adminMsg" role="status" style="margin:0"></span>
    </form>
  </section>

  <section class="panel" aria-label="审计日志">
    <h2>审计日志</h2>
    <div class="row-actions" style="margin:0 0 10px">
      <input id="auditFilter" aria-label="按信件 ID 过滤审计日志" placeholder="按信件 ID 过滤，留空看全部" style="height:32px;padding:0 8px;border:1px solid rgba(35,38,43,.16);border-radius:8px;background:#fafbfc;min-width:220px">
      <select id="auditAction" aria-label="按操作类型过滤" style="height:32px;padding:0 8px;border:1px solid rgba(35,38,43,.16);border-radius:8px;background:#fafbfc">
        <option value="">全部操作</option>
        <option value="admin_login_success">管理员登录成功</option>
        <option value="admin_login_failed">管理员登录失败</option>
        <option value="admin_logout">管理员退出</option>
        <option value="letter_viewed">查看信件</option>
        <option value="letter_reviewed">标记已审核</option>
        <option value="letter_flagged">标记风险</option>
        <option value="risk_changed">调整风险</option>
        <option value="note_added">添加备注</option>
        <option value="letter_revoked_by_admin">管理员撤回</option>
        <option value="letter_purged">物理清理</option>
        <option value="roam_delete">删除漫游公开信</option>
        <option value="batch_completed">批量操作汇总</option>
        <option value="data_exported">导出数据</option>
      </select>
      <button class="btn ghost sm" id="auditBtn" type="button">查询日志</button>
      <span class="msg" id="auditMsg" role="status" style="margin:0"></span>
    </div>
    <div class="audit-list" id="auditList"></div>
    <div class="audit-more" id="auditMoreWrap" hidden>
      <button class="btn ghost sm" id="auditMore" type="button">加载更早的审计日志</button>
      <span class="msg" id="auditCount" role="status" style="margin:0"></span>
    </div>
  </section>
</main>
<script nonce="${nonce}">
(function(){
  'use strict';
  var $ = function(s, r){ return (r || document).querySelector(s); };
  function el(tag, cls, text){
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined && text !== null) n.textContent = String(text);
    return n;
  }
  function fmt(sec){
    if (!sec) return '永久';
    return new Date(sec * 1000).toLocaleString('zh-CN', { hour12: false });
  }
  function clip(s, n){
    s = String(s == null ? '' : s);
    return s.length > n ? s.slice(0, n) + '…' : s;
  }
  var THEME = { leaves:'绿叶', petals:'粉樱', ginkgo:'银杏', maple:'枫红', snow:'雪林', wave:'海浪', custom:'自定义' };
  var STATUS = { normal:'正常', revoked:'已撤回', expired:'已过期', limit:'超限' };
  var RISK = { none:'无', low:'低', medium:'中', high:'高' };
  var ACTION = {
    admin_login_success:'管理员登录成功',
    admin_login_failed:'管理员登录失败',
    admin_logout:'管理员退出',
    letter_viewed:'查看信件',
    letter_reviewed:'标记已审核',
    letter_flagged:'标记风险',
    letter_revoked_by_admin:'管理员撤回',
    note_added:'添加备注',
    risk_changed:'调整风险',
    letter_purged:'物理清理',
    roam_delete:'删除漫游公开信',
    batch_completed:'批量操作汇总',
    data_exported:'导出数据'
  };
  var state = { stack: [null], nextCursor: null, detail: null, detailId: null, detailSeq: 0, listSeq: 0, auditSeq: 0, statsSeq: 0, indexing: false, idxTimer: 0, selected: new Set(), pageItems: [], role: null, adminsLoaded: false, kind: 'private', audit: { letterId: '', action: '', cursor: null, count: 0, seen: {}, loading: false } };

  function apiOnce(path, opts){
    var o = {};
    opts = opts || {};
    Object.keys(opts).forEach(function(k){ o[k] = opts[k]; });
    o.credentials = 'same-origin';
    if (o.body !== undefined && typeof o.body !== 'string') {
      o.headers = { 'content-type': 'application/json' };
      o.body = JSON.stringify(o.body);
    }
    var ac = typeof AbortController === 'function' ? new AbortController() : null;
    var timer = 0;
    if (ac) {
      o.signal = ac.signal;
      timer = setTimeout(function(){ ac.abort(); }, 20000);
    }
    function done(){ clearTimeout(timer); }
    return fetch(path, o).then(function(r){
      return r.json().catch(function(){ return {}; }).then(function(d){
        if (r.status === 401) { savePendingNote(); location.reload(); throw new Error('登录已失效'); }
        if (!r.ok) {
          var code = d && d.error ? d.error : '请求失败';
          var e = new Error(code);
          e.code = code;
          e.status = r.status;
          e.retryAfter = d && d.retryAfter;
          throw e;
        }
        return d;
      });
    }, function(err){
      if (err && err.name === 'AbortError') {
        var te = new Error('请求超时，请稍后重试');
        te.code = 'timeout';
        throw te;
      }
      var ne = new Error('网络没接通，请检查连接后重试');
      ne.code = 'network';
      throw ne;
    }).then(function(d){ done(); return d; }, function(e){ done(); throw e; });
  }
  /* GET 列表/统计/审计/详情在网络失败、超时或 5xx 时自动短退避重试一次；
     写操作与导出不自动重试，避免重复提交或重复写审计。 */
  function api(path, opts, noRetry){
    opts = opts || {};
    var method = String(opts.method || 'GET').toUpperCase();
    var allowRetry = method === 'GET' && !noRetry && String(path).indexOf('/admin/api/export') !== 0;
    function attempt(n){
      return apiOnce(path, opts).catch(function(e){
        if (!allowRetry || n >= 1) throw e;
        var retriable = e && (e.code === 'timeout' || e.code === 'network' || (e.status >= 500 && e.status < 600));
        if (!retriable) throw e;
        return new Promise(function(resolve){
          setTimeout(function(){ resolve(attempt(n + 1)); }, 600);
        });
      });
    }
    return attempt(0);
  }
  function errLabel(e){
    if (!e) return '请求失败';
    if (e.code === 'rate_limited') return '操作太频繁，请 ' + (e.retryAfter ? e.retryAfter + ' 秒后' : '稍后') + '再试';
    var map = { audit_failed: '审计写入失败，请重试', note_too_long: '备注合并后超过 1000 字', not_found: '未找到', bad_ids: '选择中包含无效信件', forbidden: '没有权限', bad_note: '备注内容无效或为空', bad_mode: '备注保存方式无效', bad_risk: '风险等级无效', bad_action: '批量动作无效', method_not_allowed: '请求方法不对，刷新页面再试', bad_origin: '请求来源校验失败，请刷新后台页面后重试', bad_cursor: '分页游标已失效，请重新查询', internal: '内部错误', timeout: '请求超时，请稍后重试', network: '网络没接通，请检查连接后重试', partial: '主体已清理，部分残留已进入待清理队列，稍后自动重试' };
    return map[e.code] || e.message || '请求失败';
  }
  function clearSelection(){
    state.selected.clear();
    updateSelInfo();
  }
  function selectedIdText(ids){
    return ids.length <= 20 ? ids.join(', ') : ids.slice(0, 20).join(', ') + ' 等共 ' + ids.length + ' 封';
  }
  function say(id, text, isErr){
    var n = $(id.charAt(0) === '#' ? id : '#' + id);
    if (!n) return;
    n.textContent = text || '';
    n.className = 'msg' + (isErr ? ' err' : '');
  }

  function setIndexing(flag, info){
    var was = state.indexing;
    state.indexing = !!flag;
    var notice = $('#idxNotice');
    if (notice) {
      notice.hidden = !flag;
      if (flag) {
        var b = info || {};
        var total = b.total != null && isFinite(Number(b.total)) ? Number(b.total) : null;
        var scanned = isFinite(Number(b.scanned)) ? Number(b.scanned) : 0;
        if (b.stage === 'counting' || total == null) {
          notice.textContent = '旧信索引正在后台补建：正在统计旧信总数…列表可能暂时不完整；完成后会自动刷新。';
        } else if (b.stage === 'paused') {
          notice.textContent = '旧信索引正在后台补建：已处理 ' + scanned + ' / ' + total + ' 封（等待下一次后台刷新继续）；完成后会自动刷新。';
        } else {
          notice.textContent = '旧信索引正在后台补建：已处理 ' + scanned + ' / ' + total + ' 封；完成后会自动刷新。';
        }
      }
    }
    clearTimeout(state.idxTimer);
    if (flag) {
      state.idxTimer = setTimeout(function(){
        if (!state.indexing) return;
        loadList(state.stack[state.stack.length - 1]);
        loadStats();
      }, 2500);
    } else if (was) {
      say('listMsg', '旧信索引已补建完成');
      if (!state.indexing) {
        loadList(state.stack[state.stack.length - 1]);
        loadStats();
      }
    }
  }

  /* ---------- 筛选快捷操作 ---------- */
  var FILTER_IDS = ['#q', '#fTo', '#fFrom', '#fTheme', '#fEnc', '#fStatus', '#fRisk', '#fReviewed', '#fSince', '#fUntil', '#fReviewedSince', '#fReviewedUntil'];
  function clearFilters(){
    FILTER_IDS.forEach(function(s){ $(s).value = ''; });
  }
  function applyQuickFilter(f){
    clearFilters();
    var sel = { encrypted: '#fEnc', status: '#fStatus', risk: '#fRisk', reviewed: '#fReviewed' };
    Object.keys(f || {}).forEach(function(k){
      if (sel[k] && $(sel[k])) $(sel[k]).value = f[k];
    });
    runSearch();
  }

  /* ---------- 运行健康 ---------- */
  function renderHealth(h){
    var pill = $('#healthPill'), list = $('#healthIssues'), meta = $('#healthMeta');
    if (!h || !pill || !list || !meta) return;
    var st = h.status === 'ok' ? 'ok' : h.status === 'down' ? 'down' : 'degraded';
    pill.dataset.status = st;
    pill.textContent = st === 'ok' ? '正常' : st === 'down' ? '不可用' : '需关注';
    list.textContent = '';
    (h.issues || []).forEach(function(it){
      var li = document.createElement('li');
      li.dataset.level = it.level || 'info';
      var prefix = it.level === 'error' ? '异常：' : it.level === 'warn' ? '提醒：' : '说明：';
      li.textContent = prefix + (it.message || it.code || '');
      list.appendChild(li);
    });
    var ts = h.turnstile || {};
    var tsText = ts.enabled ? 'Turnstile 已启用' : (ts.partial ? 'Turnstile 配置不完整（当前未启用）' : '当前未启用 Turnstile');
    var c = h.counters || {};
    var cText = c.bound ? (c.reachable ? 'DO 计数器正常' : 'DO 计数器不可达，已回退近似计数') : '未绑定 DO 计数器（近似计数）';
    var idx = h.index || {};
    var idxText = idx.available === false
      ? '索引快照未生成（打开一次总览后生成）'
      : '索引 metadata 最大 ' + (Number(idx.metaMaxBytes) || 0) + '/' + (Number(idx.metaBudget) || 1024) + ' 字节' +
        (idx.metaMaxId ? '（记录 ' + idx.metaMaxId + '）' : '') + (idx.truncated ? ' · 扫描已截断' : '') +
        (idx.letterCount ? ' · 已扫描约 ' + idx.letterCount + ' 封' : '');
    meta.textContent = [
      tsText, cText, idxText,
      '清理队列 ' + ((h.purge && h.purge.pending) || 0) + ' 项',
      '版本 v' + (h.version || '')
    ].join(' · ');
  }
  function loadHealth(){
    return api('/admin/api/health').then(function(h){
      renderHealth(h);
      return h;
    }).catch(function(e){ say('listMsg', '健康状态加载失败：' + errLabel(e), true); });
  }

  /* ---------- 总览 ---------- */
  function loadStats(){
    var seq = ++state.statsSeq;
    return api('/admin/api/stats').then(function(d){
      if (seq !== state.statsSeq) return;
      setIndexing(d.indexing, d.backfill);
      var sw = $('#statsWarn');
      if (sw) {
        var metaMax = Number(d.indexMetaMaxBytes) || 0;
        var metaBudget = Number(d.indexMetaBudget) || 1024;
        var metaWarn = metaMax > Math.floor(metaBudget * 0.8);
        var warns = [];
        if (d.truncated) {
          warns.push('统计未覆盖全部信件：本次只扫描了前 ' + (d.scannedPages || 50) + ' 页索引（上限约 5 万条），总数、未加密/已加密、风险与审核等数字可能偏少；规模更大时需改用独立计数器或迁移 D1。');
        }
        if (metaWarn) {
          warns.push('索引 metadata 最大已到 ' + metaMax + '/' + metaBudget + ' 字节' + (d.indexMetaMaxId ? '（记录 ' + d.indexMetaMaxId + '）' : '') + '，接近 KV 单条 metadata 上限；超限时会先截断摘要、再清空姓名，必要时拒绝写入。');
        }
        sw.hidden = warns.length === 0;
        sw.textContent = warns.join(' ');
      }
      var em = $('#errorMetrics');
      if (em) {
        var errs = d.errors || {};
        var keys = Object.keys(errs).sort();
        var metricText = keys.length
          ? '今日接口异常计数（近似，' + (d.errorsDate || '') + '）：' + keys.map(function(k){ return k + ' ×' + errs[k]; }).join('，')
          : '今日接口异常计数（近似' + (d.errorsDate ? '，' + d.errorsDate : '') + '）：暂无记录';
        metricText += ' · 索引 metadata 最大 ' + (Number(d.indexMetaMaxBytes) || 0) + '/' + (Number(d.indexMetaBudget) || 1024) + ' 字节';
        metricText += d.viewsApproximate ? ' · 未绑定原子计数器，打开次数为近似值' : ' · 打开次数由 Durable Object 原子计数';
        if (d.pendingPurges) metricText += ' · 待重试清理 ' + d.pendingPurges + ' 项';
        var ce = d.clientErrors || {};
        var ckeys = Object.keys(ce).sort();
        if (ckeys.length) metricText += ' · 客户端上报（近似）：' + ckeys.map(function(k){ return k + ' ×' + ce[k]; }).join('，');
        em.textContent = metricText;
      }
      renderHealth(d.health);
      var box = $('#stats');
      box.textContent = '';
      var cards = [
        ['信件总数', d.total, {}],
        ['未加密', d.plain, { encrypted: '0' }],
        ['已加密', d.encrypted, { encrypted: '1' }],
        ['已撤回', d.revoked, { status: 'revoked' }],
        ['已过期', d.expired || 0, { status: 'expired' }],
        ['过期残片', d.purgeable || 0, null],
        ['高风险', d.highRisk, { risk: 'high' }],
        ['已审核', d.reviewed, { reviewed: '1' }],
        ['未审核', d.unreviewed, { reviewed: '0' }],
        ['加密待审核', d.encryptedUnreviewed, { encrypted: '1', reviewed: '0' }],
        ['最近创建', d.latestCreated ? fmt(d.latestCreated) : '—', null],
        ['最近访问', d.latestAccessed ? fmt(d.latestAccessed) : '—', null]
      ];
      cards.forEach(function(c){
        var f = c[2];
        var n = f ? document.createElement('button') : el('div', 'stat');
        if (f) {
          n.type = 'button';
          n.className = 'stat stat-btn';
          n.title = '点击按「' + c[0] + '」筛选列表';
          n.setAttribute('aria-label', '按「' + c[0] + '」筛选信件列表');
          n.addEventListener('click', function(){ applyQuickFilter(f); });
        }
        n.appendChild(el('b', '', c[1]));
        n.appendChild(el('span', '', c[0]));
        box.appendChild(n);
      });
    }).catch(function(e){ if (seq === state.statsSeq) say('listMsg', '总览加载失败：' + errLabel(e), true); });
  }

  /* ---------- 列表 ---------- */
  function queryParams(){
    var p = new URLSearchParams();
    var map = [
      ['q', '#q'], ['to', '#fTo'], ['from', '#fFrom'], ['theme', '#fTheme'],
      ['encrypted', '#fEnc'], ['status', '#fStatus'], ['risk', '#fRisk'],
      ['reviewed', '#fReviewed']
    ];
    map.forEach(function(m){
      var v = $(m[1]).value.trim();
      if (v) p.set(m[0], v);
    });
    var since = $('#fSince').value;
    if (since) {
      var t = Math.floor(new Date(since + 'T00:00:00').getTime() / 1000);
      if (isFinite(t)) p.set('since', String(t));
    }
    var until = $('#fUntil').value;
    if (until) {
      var u = Math.floor(new Date(until + 'T23:59:59').getTime() / 1000);
      if (isFinite(u)) p.set('until', String(u));
    }
    var rsince = $('#fReviewedSince').value;
    if (rsince) {
      var rs = Math.floor(new Date(rsince + 'T00:00:00').getTime() / 1000);
      if (isFinite(rs)) p.set('reviewedSince', String(rs));
    }
    var runtil = $('#fReviewedUntil').value;
    if (runtil) {
      var ru = Math.floor(new Date(runtil + 'T23:59:59').getTime() / 1000);
      if (isFinite(ru)) p.set('reviewedUntil', String(ru));
    }
    return p;
  }

  function setKind(kind){
    state.kind = kind;
    state.stack = [null];
    state.nextCursor = null;
    clearSelection();
    $('#kindPrivate').setAttribute('aria-pressed', kind === 'private' ? 'true' : 'false');
    $('#kindRoam').setAttribute('aria-pressed', kind === 'roam' ? 'true' : 'false');
    $('#roamNotice').hidden = kind !== 'roam';
    $('#batchBar').style.display = kind === 'roam' ? 'none' : '';
    $('#backfillBtn').style.display = kind === 'roam' ? 'none' : '';
    $('#prevBtn').disabled = true;
    $('#nextBtn').disabled = true;
    loadList(null);
  }

  function roamQueryParams(cursor){
    var p = new URLSearchParams();
    p.set('limit', '20');
    if (cursor) p.set('cursor', cursor);
    var q = $('#q').value.trim();
    var to = $('#fTo').value.trim();
    var from = $('#fFrom').value.trim();
    var theme = $('#fTheme').value;
    if (q) p.set('q', q);
    if (to) p.set('to', to);
    if (from) p.set('from', from);
    if (theme) p.set('theme', theme);
    return p;
  }

  function loadRoamList(){
    var seq = ++state.listSeq;
    var cursor = state.stack[state.stack.length - 1];
    var filtered = !!($('#q').value.trim() || $('#fTo').value.trim() || $('#fFrom').value.trim() || $('#fTheme').value);
    return api('/admin/api/roam/letters?' + roamQueryParams(cursor).toString()).then(function(d){
      if (seq !== state.listSeq) return;
      state.nextCursor = d.nextCursor || null;
      var items = d.letters || [];
      // 分页后只在当前页内按举报数优先展示，跨页不做重排，保证翻页不重不漏
      items.sort(function(a, b){ return (b.reports || 0) - (a.reports || 0); });
      renderRoamRows(items);
      $('#prevBtn').disabled = state.stack.length <= 1;
      $('#nextBtn').disabled = !state.nextCursor;
      var info = '第 ' + state.stack.length + ' 页 · 本页 ' + items.length + ' 条（本页内举报多的在前）';
      if (filtered) {
        info += ' · 筛选本次已扫描 ' + (d.scanned || 0) + ' 封' +
          (d.scanCapped ? '（达本次扫描上限，可点“下一页”继续找）' : '');
      }
      $('#pageInfo').textContent = info;
      say('listMsg', '');
    }).catch(function(e){
      if (seq === state.listSeq) {
        say('listMsg', '漫游公开信加载失败：' + errLabel(e) + (cursor ? '（分页游标可能已失效，请重新查询）' : ''), true);
      }
    });
  }

  function renderRoamRows(items){
    var body = $('#rows');
    body.textContent = '';
    state.pageItems = [];
    updateSelInfo();
    if (!items.length) {
      var tr0 = el('tr');
      var td0 = el('td', 'muted', '没有符合条件的漫游公开信');
      td0.colSpan = 15;
      tr0.appendChild(td0);
      body.appendChild(tr0);
      return;
    }
    items.forEach(function(it){
      var tr = el('tr');
      tr.appendChild(el('td', 'muted', '—'));
      var idTd = el('td', 'mono');
      idTd.appendChild(el('span', '', it.id));
      idTd.appendChild(document.createTextNode(' '));
      idTd.appendChild(badge('漫游公开', 'roam'));
      if (it.reports > 0) {
        idTd.appendChild(document.createTextNode(' '));
        idTd.appendChild(badge('举报 ' + it.reports, 'report'));
      }
      tr.appendChild(idTd);
      tr.appendChild(el('td', '', fmt(it.createdAt)));
      tr.appendChild(el('td', '', '公开中'));
      tr.appendChild(el('td', '', '否'));
      tr.appendChild(el('td', '', THEME[it.theme] || it.theme || '—'));
      tr.appendChild(el('td', 'clip', it.to || ''));
      tr.appendChild(el('td', 'clip', it.from || ''));
      var snip = el('td', 'clip', it.body || '');
      if (it.body) snip.title = it.body;
      tr.appendChild(snip);
      tr.appendChild(el('td', '', '—'));
      var st = el('td');
      st.appendChild(badge('公开', 'roam'));
      tr.appendChild(st);
      tr.appendChild(el('td', 'muted', '—'));
      tr.appendChild(el('td', 'muted', '—'));
      tr.appendChild(el('td', 'muted', '—'));
      var ops = el('td', 'ops');
      var del = btn('删除', function(){ deleteRoam(it, del); }, '删除漫游公开信 ' + it.id);
      del.classList.add('mod-only');
      ops.appendChild(del);
      ops.appendChild(btn('审计', function(){
        $('#auditFilter').value = it.id;
        $('#auditAction').value = '';
        loadAudit(it.id, '');
        $('#auditList').scrollIntoView({ behavior: 'smooth', block: 'center' });
      }, '查看审计日志 ' + it.id));
      tr.appendChild(ops);
      body.appendChild(tr);
    });
  }

  function deleteRoam(it, btnEl){
    if (!confirm('确定删除这封漫游公开信吗？删除后立即从漫游空间的路上消失，无法恢复。')) return;
    btnEl.disabled = true;
    api('/admin/api/roam/letters/' + encodeURIComponent(it.id), { method: 'DELETE' }).then(function(){
      say('listMsg', '已删除漫游公开信 ' + it.id);
      // 删完当前页最后一条时退回上一页，避免停在空页
      if (state.pageItems.length <= 1 && state.stack.length > 1) state.stack.pop();
      loadRoamList();
      loadAudit(it.id, $('#auditAction').value);
    }).catch(function(e){
      btnEl.disabled = false;
      say('listMsg', '删除失败：' + errLabel(e), true);
    });
  }

  function loadList(cursor){
    if (state.kind === 'roam') return loadRoamList();
    var p = queryParams();
    p.set('limit', '20');
    if (cursor) p.set('cursor', cursor);
    var seq = ++state.listSeq;
    return api('/admin/api/letters?' + p.toString()).then(function(d){
      if (seq !== state.listSeq) return;
      setIndexing(d.indexing, d.backfill);
      state.nextCursor = d.nextCursor || null;
      var items = d.items || [];
      // 只保留当前页上的勾选，避免自动刷新或翻页后隐藏的旧 ID 被带入批量操作
      var pageSet = {};
      items.forEach(function(it){ pageSet[it.id] = 1; });
      Array.from(state.selected).forEach(function(id){ if (!pageSet[id]) state.selected.delete(id); });
      renderRows(items);
      $('#prevBtn').disabled = state.stack.length <= 1;
      $('#nextBtn').disabled = !state.nextCursor;
      var capped = !!d.scanCapped;
      $('#pageInfo').textContent = '第 ' + state.stack.length + ' 页 · 本页 ' + (d.items || []).length + ' 条' +
        (capped
          ? ' · 筛选已扫描 ' + (d.scannedPages || 25) + ' 段索引达到上限，本页未凑满，可点“下一页”继续扫描'
          : (d.scannedPages > 1 ? ' · 筛选扫描 ' + d.scannedPages + ' 段索引' : ''));
      say('listMsg', '');
    }).catch(function(e){
      if (seq === state.listSeq) {
        say('listMsg', '列表加载失败：' + errLabel(e) + (cursor ? '（分页游标可能已失效，请重新筛选或回到上一页）' : ''), true);
      }
    });
  }

  function badge(text, cls){ return el('span', 'badge' + (cls ? ' ' + cls : ''), text); }

  function updateSelInfo(){
    var ids = Array.from(state.selected);
    var n = ids.length;
    $('#selInfo').textContent = '已选 ' + n + ' 封（当前页）';
    var idsEl = $('#selIds');
    idsEl.hidden = n === 0;
    idsEl.textContent = n ? selectedIdText(ids) : '';
    idsEl.title = ids.join(', ');
    $('#selClear').hidden = n === 0;
    var all = state.pageItems.length > 0 && state.pageItems.every(function(it){ return state.selected.has(it.id); });
    var checkAll = $('#checkAll');
    checkAll.checked = all;
    checkAll.indeterminate = !all && state.pageItems.some(function(it){ return state.selected.has(it.id); });
  }

  function renderRows(items){
    var body = $('#rows');
    body.textContent = '';
    state.pageItems = items.slice();
    if (!items.length) {
      var tr = el('tr');
      var td = el('td', 'muted', '没有符合条件的信件');
      td.colSpan = 15;
      tr.appendChild(td);
      body.appendChild(tr);
      updateSelInfo();
      return;
    }
    items.forEach(function(it){
      var tr = el('tr');
      var ckTd = el('td');
      var cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.className = 'row-check';
      cb.dataset.id = it.id;
      cb.checked = state.selected.has(it.id);
      cb.setAttribute('aria-label', '选择 ' + it.id);
      cb.addEventListener('change', function(){
        if (cb.checked) state.selected.add(it.id); else state.selected.delete(it.id);
        updateSelInfo();
      });
      ckTd.appendChild(cb);
      tr.appendChild(ckTd);
      var idTd = el('td', 'mono');
      idTd.appendChild(el('span', '', it.id));
      tr.appendChild(idTd);
      tr.appendChild(el('td', '', fmt(it.createdAt)));
      tr.appendChild(el('td', '', it.expiresAt ? fmt(it.expiresAt) : '永久'));
      tr.appendChild(el('td', '', it.encrypted ? '是' : '否'));
      tr.appendChild(el('td', '', THEME[it.theme] || it.theme || '—'));
      tr.appendChild(el('td', 'clip', it.to || (it.encrypted ? '—' : '')));
      tr.appendChild(el('td', 'clip', it.from || (it.encrypted ? '—' : '')));
      var snip = el('td', 'clip', it.snippet || (it.encrypted ? '已加密' : ''));
      if (it.snippet) snip.title = it.snippet;
      tr.appendChild(snip);
      tr.appendChild(el('td', '', String(it.viewCount || 0) + (it.maxViews ? ' / ' + it.maxViews : '')));
      var st = el('td');
      st.appendChild(badge(STATUS[it.status] || it.status, it.status));
      tr.appendChild(st);
      var rk = el('td');
      rk.appendChild(badge(RISK[it.risk] || it.risk || '无', it.risk && it.risk !== 'none' ? it.risk : ''));
      tr.appendChild(rk);
      var rvw = el('td');
      rvw.appendChild(it.reviewedAt ? badge('已审核', 'ok') : badge('未审核', 'expired'));
      tr.appendChild(rvw);
      var note = el('td', 'clip', it.adminNote || '');
      if (it.adminNote) note.title = it.adminNote;
      tr.appendChild(note);
      var ops = el('td', 'ops');
      var rowView = btn('查看', function(){ openDetail(it.id); }, '查看信件 ' + it.id);
      rowView.classList.add('mod-only');
      ops.appendChild(rowView);
      var rowFlag = btn('标记', function(){ openDetail(it.id).then(function(){ $('#riskSel').focus(); }); }, '标记风险 ' + it.id);
      rowFlag.classList.add('mod-only');
      ops.appendChild(rowFlag);
      var rowNote = btn('备注', function(){ openDetail(it.id).then(function(){ $('#noteInput').focus(); }); }, '编辑备注 ' + it.id);
      rowNote.classList.add('mod-only');
      ops.appendChild(rowNote);
      var rowRevoke = btn('撤回', function(){ revoke(it.id, it.revoked, rowRevoke); }, '撤回信件 ' + it.id);
      rowRevoke.classList.add('admin-only');
      if (it.revoked) rowRevoke.disabled = true;
      ops.appendChild(rowRevoke);
      ops.appendChild(btn('审计', function(){
        $('#auditFilter').value = it.id;
        $('#auditAction').value = '';
        loadAudit(it.id, '');
        $('#auditList').scrollIntoView({ behavior: 'smooth', block: 'center' });
      }, '查看审计日志 ' + it.id));
      tr.appendChild(ops);
      body.appendChild(tr);
    });
    updateSelInfo();
  }

  function btn(text, fn, label){
    var b = el('button', 'btn ghost sm', text);
    b.type = 'button';
    if (label) b.setAttribute('aria-label', label);
    b.addEventListener('click', fn);
    return b;
  }

  /* ---------- 详情 ---------- */
  function kv(label, value, mono){
    var n = el('div', 'kv');
    n.appendChild(el('span', '', label));
    var b = el('b', mono ? 'mono' : '', value == null || value === '' ? '—' : value);
    n.appendChild(b);
    return n;
  }

  function setDetailActions(disabled){
    ['#flagBtn', '#reviewBtn', '#noteBtn', '#noteOverwriteBtn', '#revokeBtn', '#purgeBtn'].forEach(function(s){
      var n = $(s);
      if (n) n.disabled = !!disabled;
    });
  }

  function openDetail(id){
    state.detailId = id;
    state.detail = null;
    var seq = ++state.detailSeq;
    $('#detail').hidden = false;
    $('#detailBody').textContent = '加载中…';
    say('detailMsg', '');
    // 加载期间先把操作按钮锁住，避免对上一封信的详情误操作
    setDetailActions(true);
    $('#noteOverwriteBtn').disabled = true;
    return api('/admin/api/letters/' + encodeURIComponent(id)).then(function(d){
      if (seq !== state.detailSeq) return;
      state.detail = d;
      setDetailActions(false);
      renderDetail(d);
      loadAudit(id, $('#auditAction').value);
    }).catch(function(e){
      if (seq !== state.detailSeq) return;
      state.detailId = null;
      state.detail = null;
      setDetailActions(true);
      $('#detailBody').textContent = '加载失败：' + errLabel(e);
    });
  }

  function renderDetail(d){
    var box = $('#detailBody');
    box.textContent = '';
    var grid = el('div', 'detail-grid');
    grid.appendChild(kv('短链 ID', d.id, true));
    grid.appendChild(kv('创建时间', fmt(d.createdAt)));
    grid.appendChild(kv('过期时间', d.expiresAt ? fmt(d.expiresAt) : '永久'));
    grid.appendChild(kv('状态', STATUS[d.status] || d.status));
    grid.appendChild(kv('是否加密', d.encrypted ? '已加密' : '未加密'));
    grid.appendChild(kv('主题', THEME[d.theme] || d.theme));
    grid.appendChild(kv('收件人', d.encrypted ? '（已加密，服务端不可见）' : (d.to || '—')));
    grid.appendChild(kv('署名', d.encrypted ? '（已加密，服务端不可见）' : (d.from || '—')));
    grid.appendChild(kv('查看次数', String(d.viewCount || 0) + (d.maxViews ? ' / ' + d.maxViews : ' / 不限')));
    grid.appendChild(kv('风险等级', RISK[d.risk] || d.risk || '无'));
    grid.appendChild(kv('后台备注', d.adminNote || '—'));
    grid.appendChild(kv('风险标记时间', d.flaggedAt ? fmt(d.flaggedAt) : '—'));
    grid.appendChild(kv('审核状态', d.reviewedAt ? '已审核' : '未审核'));
    grid.appendChild(kv('审核时间', d.reviewedAt ? fmt(d.reviewedAt) : '—'));
    grid.appendChild(kv('IP 哈希（截断）', d.ipHash ? d.ipHash.slice(0, 12) : '—', true));
    grid.appendChild(kv('UA 哈希（截断）', d.userAgentHash ? d.userAgentHash.slice(0, 12) : '—', true));
    grid.appendChild(kv('更新时间', d.updatedAt ? fmt(d.updatedAt) : '—'));
    grid.appendChild(kv('最近打开', d.lastAccessAt ? fmt(d.lastAccessAt) : '—'));
    box.appendChild(grid);

    if (d.encrypted) {
      var lock = el('div', 'locked-box');
      lock.appendChild(el('b', '', '信件已加密，服务端无法查看正文'));
      lock.appendChild(el('div', '', '后台只展示元数据与密文存在状态，不提供解密入口，也不设后门。如需内容审核，只能依据举报/申诉或要求写信人配合，无法读取密文。'));
      lock.appendChild(el('div', 'muted', '人工审核：不可（端到端加密，服务端无解密入口）'));
      lock.appendChild(el('div', 'muted', '密文存在：' + (d.hasCiphertext ? '是' : '否')));
      box.appendChild(lock);
    } else {
      var bodyTitle = el('div', 'muted', '信件正文');
      bodyTitle.style.margin = '4px 0 6px';
      box.appendChild(bodyTitle);
      box.appendChild(el('div', 'letter-body', d.body || '（正文为空）'));
      if (d.hasPhoto && d.photoUrl) {
        var pTitle = el('div', 'muted', '随信照片');
        pTitle.style.margin = '12px 0 0';
        box.appendChild(pTitle);
        var img = el('img', 'photo');
        img.alt = '随信照片';
        img.loading = 'lazy';
        img.src = d.photoUrl;
        img.addEventListener('error', function(){
          img.replaceWith(el('div', 'muted', '照片加载失败'));
        });
        box.appendChild(img);
      } else {
        box.appendChild(el('div', 'muted', '随信照片：无'));
      }
      box.appendChild(el('div', 'muted', '照片仅按文件头与结构校验（PNG 解压核验 IDAT、JPEG/WebP 分段检查），服务端不做完整图像解码或重采样，展示效果取决于浏览器解码。'));
    }
    $('#riskSel').value = d.risk || 'none';
    $('#noteInput').value = '';
    $('#noteOverwriteBtn').disabled = !(d.adminNote || '');
    $('#reviewBtn').textContent = d.reviewedAt ? '撤销审核' : '标记已审核';
    $('#revokeBtn').disabled = !!d.revoked;
    $('#revokeBtn').textContent = d.revoked ? '已撤回' : '管理员撤回';
    if (!$('#detail').hidden) $('#detail').scrollIntoView({ block: 'nearest' });
  }

  function refreshAfterChange(targetId){
    var id = targetId || state.detailId;
    // 只有当详情面板正显示这封信时才重新拉详情；行内撤回别的信时只刷新列表和统计
    var p = (id && id === state.detailId && !$('#detail').hidden) ? openDetail(id) : Promise.resolve();
    return p.then(function(){
      // 两个刷新都等完再返回，调用方的提示才不会被列表刷新里的"清空消息"盖掉
      return Promise.all([
        loadList(state.stack[state.stack.length - 1]),
        loadStats()
      ]);
    });
  }

  function revoke(id, already, btn){
    if (already) {
      if (state.detailId === id) say('detailMsg', '这封信已经是撤回状态。');
      else say('listMsg', '这封信已经是撤回状态。');
      return;
    }
    if (!confirm('确定以管理员身份撤回这封信吗？普通短链将立即无法打开。')) return;
    var b = btn || $('#revokeBtn');
    if (b && b.disabled) return;
    if (b) b.disabled = true;
    api('/admin/api/letters/' + encodeURIComponent(id) + '/revoke', { method: 'POST', body: {} })
      .then(function(){ return refreshAfterChange(id); })
      .then(function(){
        if (state.detailId === id) say('detailMsg', '已撤回。');
        else say('listMsg', '已撤回 ' + id + '。');
      })
      .catch(function(e){
        var msg = '撤回失败：' + errLabel(e);
        if (state.detailId === id) say('detailMsg', msg, true); else say('listMsg', msg, true);
        if (b) b.disabled = false;
      });
  }

  function setNoteBusy(on){
    $('#noteBtn').disabled = !!on;
    $('#noteOverwriteBtn').disabled = !!on || !(state.detail && state.detail.adminNote);
  }

  $('#flagBtn').addEventListener('click', function(){
    var id = state.detailId;
    if (!id || !state.detail) return;
    var b = $('#flagBtn');
    if (b.disabled) return;
    b.disabled = true;
    api('/admin/api/letters/' + encodeURIComponent(id) + '/flag', {
      method: 'POST', body: { risk: $('#riskSel').value }
    }).then(function(){ return refreshAfterChange(); })
      .then(function(){ say('detailMsg', '风险等级已更新。'); })
      .catch(function(e){ say('detailMsg', '操作失败：' + errLabel(e), true); })
      .then(function(){ b.disabled = false; });
  });

  $('#reviewBtn').addEventListener('click', function(){
    var id = state.detailId;
    if (!id || !state.detail) return;
    var b = $('#reviewBtn');
    if (b.disabled) return;
    var next = !(state.detail && state.detail.reviewedAt);
    b.disabled = true;
    api('/admin/api/letters/' + encodeURIComponent(id) + '/review', {
      method: 'POST', body: { reviewed: next }
    }).then(function(){ return refreshAfterChange(); })
      .then(function(){ say('detailMsg', next ? '已标记为已审核。' : '已撤销审核状态。'); })
      .catch(function(e){ say('detailMsg', '操作失败：' + errLabel(e), true); })
      .then(function(){ b.disabled = false; });
  });

  $('#noteBtn').addEventListener('click', function(){
    var id = state.detailId;
    if (!id || !state.detail) return;
    if ($('#noteBtn').disabled) return;
    var newNote = $('#noteInput').value.trim();
    if (!newNote) { say('detailMsg', '请填写要追加的备注内容。', true); return; }
    setNoteBusy(true);
    api('/admin/api/letters/' + encodeURIComponent(id) + '/note', {
      method: 'POST', body: { note: newNote, mode: 'append' }
    }).then(function(){ return refreshAfterChange(); })
      .then(function(){ clearPendingNote(); say('detailMsg', '备注已追加，原备注已保留。'); })
      .catch(function(e){ say('detailMsg', '保存失败：' + errLabel(e), true); })
      .then(function(){ setNoteBusy(false); });
  });
  $('#noteOverwriteBtn').addEventListener('click', function(){
    var id = state.detailId;
    if (!id || !state.detail) return;
    if ($('#noteOverwriteBtn').disabled) return;
    var oldNote = (state.detail && state.detail.adminNote) || '';
    var newNote = $('#noteInput').value.trim();
    if (!oldNote && !newNote) { say('detailMsg', '没有可覆盖的备注。'); return; }
    if (oldNote && !confirm('确定用新内容覆盖原有的后台备注吗？' + (newNote ? '' : '（新内容为空，将清空备注）') + '\\n\\n原备注：\\n' + oldNote + (newNote ? '\\n\\n新备注：\\n' + newNote : ''))) return;
    setNoteBusy(true);
    api('/admin/api/letters/' + encodeURIComponent(id) + '/note', {
      method: 'POST', body: { note: newNote, mode: 'replace' }
    }).then(function(){ return refreshAfterChange(); })
      .then(function(){ clearPendingNote(); say('detailMsg', newNote ? '备注已覆盖。' : '备注已清空。'); })
      .catch(function(e){ say('detailMsg', '保存失败：' + errLabel(e), true); })
      .then(function(){ setNoteBusy(false); });
  });

  $('#revokeBtn').addEventListener('click', function(){
    if (state.detail) revoke(state.detailId, state.detail.revoked, $('#revokeBtn'));
  });

  $('#closeDetail').addEventListener('click', function(){
    $('#detail').hidden = true;
    state.detail = null;
    state.detailId = null;
    state.detailSeq++;
  });

  /* ---------- 审计 ---------- */
  function renderAuditItem(box, a){
    var n = el('div', 'audit-item');
    n.appendChild(el('span', '', fmt(a.time)));
    n.appendChild(el('span', '', (ACTION[a.action] || a.action) + ' (' + a.action + ')'));
    n.appendChild(el('span', 'mono', a.letterId || '—'));
    n.appendChild(el('span', 'muted', a.result));
    n.appendChild(el('span', 'detail-text', a.detail || ''));
    box.appendChild(n);
  }
  function updateAuditMore(){
    var st = state.audit;
    var wrap = $('#auditMoreWrap');
    var btn = $('#auditMore');
    if (!wrap || !btn) return;
    wrap.hidden = st.count === 0 && !st.cursor;
    btn.hidden = !st.cursor;
    btn.disabled = !!st.loading;
    btn.textContent = st.loading ? '加载中…' : '加载更早的审计日志';
    var cnt = $('#auditCount');
    if (cnt) cnt.textContent = st.count ? ('已显示 ' + st.count + ' 条') : '';
  }
  function loadAudit(letterId, action, more){
    var st = state.audit;
    if (more === true) {
      if (st.loading || !st.cursor) return Promise.resolve();
      letterId = st.letterId;
      action = st.action;
    } else {
      st.letterId = letterId || '';
      st.action = action || '';
      st.cursor = null;
      st.count = 0;
      st.seen = {};
    }
    var prevCursor = st.cursor;
    st.loading = true;
    var seq = ++state.auditSeq;
    var p = new URLSearchParams();
    p.set('limit', '50');
    if (letterId) p.set('letterId', letterId);
    if (action) p.set('action', action);
    if (more === true && st.cursor) p.set('cursor', st.cursor);
    var box = $('#auditList');
    if (more !== true) box.textContent = '';
    updateAuditMore();
    say('auditMsg', more === true ? '正在加载更早的日志…' : '正在加载审计日志…');
    return api('/admin/api/audit?' + p.toString()).then(function(d){
      if (seq !== state.auditSeq) return;
      st.loading = false;
      var items = d.items || [];
      var added = 0;
      items.forEach(function(a){
        var key = a.id || ((a.time || '') + ':' + (a.action || '') + ':' + (a.letterId || ''));
        if (st.seen[key]) return;
        st.seen[key] = 1;
        renderAuditItem(box, a);
        added++;
      });
      st.count += added;
      var next = d.nextCursor || null;
      // 游标原地打转时停止，避免无限请求
      st.cursor = next && next === prevCursor && more === true ? null : next;
      if (!st.count) {
        box.textContent = '';
        box.appendChild(el('p', 'msg', '暂无审计记录'));
      }
      updateAuditMore();
      if (st.count && st.cursor && added === 0 && more === true) {
        // 本页全是已显示的记录（并发新增导致偏移）：保留游标，让用户再点一次继续，不递归请求
        say('auditMsg', '本页记录均已显示，可继续点击“加载更早的审计日志”');
        return;
      }
      say('auditMsg', '');
    }).catch(function(e){
      if (seq !== state.auditSeq) return;
      st.loading = false;
      if (more === true) {
        st.cursor = null;
        say('auditMsg', '加载更多失败（分页游标可能已过期），请重新点“查询日志”', true);
      } else {
        say('auditMsg', '审计日志加载失败：' + errLabel(e), true);
      }
      updateAuditMore();
    });
  }

  $('#auditBtn').addEventListener('click', function(){ loadAudit($('#auditFilter').value.trim(), $('#auditAction').value); });
  $('#auditFilter').addEventListener('keydown', function(e){
    if (e.key === 'Enter') { e.preventDefault(); loadAudit($('#auditFilter').value.trim(), $('#auditAction').value); }
  });
  $('#auditAction').addEventListener('change', function(){ loadAudit($('#auditFilter').value.trim(), $('#auditAction').value); });
  $('#auditMore').addEventListener('click', function(){ loadAudit('', '', true); });

  /* ---------- 批量操作与导出 ---------- */
  $('#checkAll').addEventListener('change', function(){
    var on = this.checked;
    state.pageItems.forEach(function(it){
      if (on) state.selected.add(it.id); else state.selected.delete(it.id);
    });
    renderRows(state.pageItems);
  });
  $('#selClear').addEventListener('click', function(){
    clearSelection();
    renderRows(state.pageItems);
  });

  $('#batchAction').addEventListener('change', function(){
    $('#batchNote').hidden = $('#batchAction').value !== 'note';
  });

  $('#batchApply').addEventListener('click', function(){
    var ids = Array.from(state.selected);
    if (!ids.length) { say('batchMsg', '先勾选要操作的信件。', true); return; }
    var sel = $('#batchAction');
    var val = sel.value;
    var parts = val.split(':');
    var action = parts[0];
    var label = sel.options[sel.selectedIndex].textContent;
    var body = { action: action, ids: ids };
    if (action === 'flag') body.risk = parts[1];
    if (action === 'review') body.reviewed = parts[1] !== 'off';
    if (action === 'note') {
      var note = $('#batchNote').value.trim();
      if (!note) { say('batchMsg', '请填写要追加的备注。', true); return; }
      body.note = note;
    }
    // 撤回与物理清理只允许操作当前页可见的勾选，防止旧页残留 ID 被误删
    if (action === 'revoke' || action === 'purge') {
      var pageIds = {};
      state.pageItems.forEach(function(it){ pageIds[it.id] = 1; });
      if (ids.some(function(id){ return !pageIds[id]; })) {
        say('batchMsg', '批量' + (action === 'purge' ? '物理清理' : '撤回') + '只允许操作当前页已勾选的信件，请重新勾选。', true);
        return;
      }
    }
    var idText = selectedIdText(ids);
    if (action === 'purge') {
      if (!confirm('将对选中的 ' + ids.length + ' 封信做物理清理：正文、照片、密文、打开次数和后台记录都会被永久删除，无法恢复。\\n\\n涉及 ID：' + idText + '\\n\\n确定继续吗？')) return;
    } else if (action === 'revoke') {
      if (!confirm('确定批量撤回选中的 ' + ids.length + ' 封信吗？普通短链将立即无法打开。\\n\\n涉及 ID：' + idText)) return;
    } else if (!confirm('确定对选中的 ' + ids.length + ' 封信执行「' + label + '」吗？\\n\\n涉及 ID：' + idText)) {
      return;
    }
    $('#batchApply').disabled = true;
    say('batchMsg', '执行中…');
    api('/admin/api/batch', { method: 'POST', body: body }).then(function(d){
      clearSelection();
      $('#detail').hidden = true;
      state.detail = null;
      state.detailId = null;
      var tail = '';
      var skipped = 0;
      if (d.failCount) {
        var reasons = {};
        (d.results || []).forEach(function(r){
          if (!r.ok) reasons[r.error || 'failed'] = (reasons[r.error || 'failed'] || 0) + 1;
        });
        // “未找到”属于跳过（信可能已被清理），与真正的失败分开展示
        skipped = reasons.not_found || 0;
        delete reasons.not_found;
        var labels = { note_too_long: '备注合并后超过 1000 字', audit_failed: '审计写入失败', internal: '内部错误' };
        var parts = Object.keys(reasons).map(function(k){ return (labels[k] || k) + ' ×' + reasons[k]; });
        if (parts.length) tail = '（' + parts.join('，') + '）';
      }
      var failed = Math.max(0, d.failCount - skipped);
      var summary = label + '：成功 ' + d.okCount + ' 封';
      if (skipped) summary += '，跳过（未找到）' + skipped + ' 封';
      summary += '，失败 ' + failed + ' 封' + tail;
      say('batchMsg', summary, failed > 0);
      return loadList(state.stack[state.stack.length - 1]).then(function(){
        loadStats();
        loadAudit('', $('#auditAction').value);
      });
    }).catch(function(e){
      say('batchMsg', '批量操作失败：' + errLabel(e), true);
    }).then(function(){ $('#batchApply').disabled = false; });
  });

  var exporting = false;
  var exportAc = null;
  var exportCancelled = false;
  function setExporting(on){
    exporting = !!on;
    ['#exportJson', '#exportCsv'].forEach(function(sel){
      var b = $(sel);
      if (b) b.disabled = !!on;
    });
    var cb = $('#exportCancel');
    if (cb) cb.hidden = !on;
  }
  async function exportData(format){
    if (exporting) return;
    var p = queryParams();
    p.set('format', format);
    setExporting(true);
    exportCancelled = false;
    say('batchMsg', '正在导出…（最长等待 20 秒，可点“取消导出”）');
    var ac = typeof AbortController === 'function' ? new AbortController() : null;
    exportAc = ac;
    var timer = ac ? setTimeout(function(){ ac.abort(); }, 20000) : 0;
    var blobUrl = '';
    try {
      var opts = { credentials: 'same-origin' };
      if (ac) opts.signal = ac.signal;
      var r = await fetch('/admin/api/export?' + p.toString(), opts);
      if (r.status === 401) { savePendingNote(); location.reload(); throw new Error('登录已失效'); }
      if (!r.ok) {
        var d = {};
        try { d = await r.json(); } catch (e) { d = {}; }
        if (d && d.error === 'rate_limited') {
          var re = new Error('导出太频繁，请 ' + (d.retryAfter || 30) + ' 秒后再试');
          re.code = 'rate_limited';
          throw re;
        }
        var err = new Error(d.error || '导出失败');
        err.code = d && d.error;
        throw err;
      }
      var name = 'shuxin-letters.' + format;
      var mm = /filename="([^"]+)"/.exec(r.headers.get('content-disposition') || '');
      if (mm) name = mm[1];
      var count = r.headers.get('x-export-count');
      var truncated = r.headers.get('x-export-truncated') === '1';
      var blob = await r.blob();
      blobUrl = URL.createObjectURL(blob);
      var a = document.createElement('a');
      a.href = blobUrl;
      a.download = name;
      document.body.appendChild(a);
      a.click();
      a.remove();
      say('batchMsg', '已按当前筛选条件导出 ' + (count ? count + ' 条' : format.toUpperCase()) +
        (truncated ? '（已达上限 ' + (count || '1000') + ' 条，仅导出前 ' + (count || '1000') + ' 条，文件头已注明截断；请缩小筛选范围或用日期筛选分批导出）' : ''));
    } catch (e) {
      if (exportCancelled) {
        say('batchMsg', '已取消导出');
      } else {
        var msg = (e && e.code === 'rate_limited') ? e.message
          : (e && e.name === 'AbortError') ? '导出超时（20 秒），请检查网络后重试'
          : (e && e.code === 'timeout') ? '导出超时（20 秒），请检查网络后重试'
          : errLabel(e);
        say('batchMsg', '导出失败：' + msg, true);
      }
    } finally {
      if (timer) clearTimeout(timer);
      exportAc = null;
      if (blobUrl) setTimeout(function(){ URL.revokeObjectURL(blobUrl); }, 2000);
      setExporting(false);
    }
  }
  $('#exportJson').addEventListener('click', function(){ exportData('json'); });
  $('#exportCsv').addEventListener('click', function(){ exportData('csv'); });
  $('#exportCancel').addEventListener('click', function(){
    if (!exporting || !exportAc) return;
    exportCancelled = true;
    try { exportAc.abort(); } catch { /* ignore */ }
    say('batchMsg', '正在取消导出…');
  });

  $('#purgeBtn').addEventListener('click', function(){
    var id = state.detailId;
    if (!id || !state.detail) return;
    var b = $('#purgeBtn');
    if (b.disabled) return;
    if (!confirm('物理清理会永久删除这封信的正文/密文、照片、打开次数和后台记录，无法恢复。确定继续吗？')) return;
    b.disabled = true;
    api('/admin/api/letters/' + encodeURIComponent(id) + '/purge', { method: 'POST', body: {} })
      .then(function(){
        $('#detail').hidden = true;
        state.detail = null;
        state.detailId = null;
        state.detailSeq++;
        return loadList(state.stack[state.stack.length - 1]);
      })
      .then(function(){ loadStats(); return loadAudit('', $('#auditAction').value); })
      .then(function(){ say('listMsg', '已完成物理清理。'); })
      .catch(function(e){
        say('detailMsg', '清理失败：' + errLabel(e), true);
        b.disabled = false;
      });
  });

  /* ---------- 筛选与分页 ---------- */
  function runSearch(){
    state.stack = [null];
    clearSelection();
    loadList(null);
    loadStats();
  }
  $('#kindPrivate').addEventListener('click', function(){ if (state.kind !== 'private') setKind('private'); });
  $('#kindRoam').addEventListener('click', function(){ if (state.kind !== 'roam') setKind('roam'); });
  $('#searchBtn').addEventListener('click', runSearch);
  $('#filterForm').addEventListener('submit', function(ev){ ev.preventDefault(); runSearch(); });
  $('#resetBtn').addEventListener('click', function(){
    clearFilters();
    runSearch();
  });
  $('#encUnreviewedBtn').addEventListener('click', function(){
    // 先清掉其它条件，确保看到的是全部加密待审核信件，而不是叠加上一次的筛选
    applyQuickFilter({ encrypted: '1', reviewed: '0' });
  });
  $('#prevBtn').addEventListener('click', function(){
    if (state.stack.length <= 1) return;
    clearSelection();
    state.stack.pop();
    loadList(state.stack[state.stack.length - 1]);
  });
  $('#nextBtn').addEventListener('click', function(){
    if (!state.nextCursor) return;
    clearSelection();
    state.stack.push(state.nextCursor);
    loadList(state.nextCursor);
  });

  $('#backfillBtn').addEventListener('click', function(){
    var b = $('#backfillBtn');
    b.disabled = true;
    say('listMsg', '正在启动索引补建…');
    api('/admin/api/backfill', { method: 'POST', body: {} }).then(function(){
      setIndexing(true);
      say('listMsg', '索引补建已启动，完成后会自动刷新');
      setTimeout(function(){ b.disabled = false; }, 1200);
    }).catch(function(e){
      b.disabled = false;
      say('listMsg', '启动失败：' + e.message, true);
    });
  });

  $('#logout').addEventListener('click', function(){
    clearPendingNote();
    api('/admin/api/logout', { method: 'POST', body: {} })
      .then(function(){ location.reload(); })
      .catch(function(){ location.reload(); });
  });

  /* ---------- 会话到期提醒与重新登录前备注保护 ---------- */
  var lastSessionRemaining = null;
  function clearPendingNote(){
    try { sessionStorage.removeItem('shuxin-admin-pending-v1'); } catch { /* ignore */ }
  }
  function savePendingNote(){
    try {
      var input = $('#noteInput');
      var val = input && input.value ? String(input.value) : '';
      if (!val.trim() || !state.detailId || !state.detail) return;
      sessionStorage.setItem('shuxin-admin-pending-v1', JSON.stringify({
        detailId: state.detailId, note: val.slice(0, 1000), savedAt: Date.now()
      }));
    } catch { /* ignore */ }
  }
  function updateSessionWarn(remainingSec){
    var rem = Number(remainingSec);
    if (!isFinite(rem)) { lastSessionRemaining = null; $('#sessionWarn').hidden = true; return; }
    lastSessionRemaining = rem;
    var box = $('#sessionWarn');
    if (rem > 0 && rem <= 300) {
      box.hidden = false;
      var mins = Math.max(1, Math.ceil(rem / 60));
      var input = $('#noteInput');
      var dirty = input && input.value.trim() && !$('#detail').hidden;
      $('#sessionWarnText').textContent = '登录将在约 ' + mins + ' 分钟后到期。' +
        (dirty ? '备注输入框里有未保存内容，请先点保存，或点“现在重新登录”保存备注后再继续。' : '请先保存正在填写的内容；到期后需要重新登录。');
    } else {
      box.hidden = true;
    }
  }
  function applySession(d){
    if (!d || !d.role) return;
    if (state.role !== d.role) {
      state.role = d.role;
      document.body.setAttribute('data-role', d.role);
    }
    var who = $('#whoami');
    if (who) who.textContent = (d.user || 'admin') + ' · ' + (d.roleName || d.role);
    if (d.role === 'admin' && !state.adminsLoaded) {
      state.adminsLoaded = true;
      loadAdmins();
    }
  }
  function roleLabel(r){
    return r === 'admin' ? '管理员' : (r === 'moderator' ? '审核' : '只读');
  }
  function loadAdmins(){
    var box = $('#adminsList');
    if (!box) return;
    api('/admin/api/admins').then(function(d){
      while (box.firstChild) box.removeChild(box.firstChild);
      var items = (d && d.items) || [];
      if (!items.length) {
        var empty = el('div', 'muted', '尚未创建多管理员账号；当前使用环境变量单管理员（用户名 admin）。');
        box.appendChild(empty);
      }
      items.forEach(function(it){
        var row = el('div', 'admins-item');
        row.appendChild(el('b', '', it.user));
        row.appendChild(el('span', 'role', roleLabel(it.role)));
        row.appendChild(el('span', 'muted', '创建 ' + fmt(it.createdAt)));
        var del = el('button', 'btn ghost sm', '删除');
        del.type = 'button';
        del.addEventListener('click', function(){
          if (!confirm('确定删除管理员 ' + it.user + '？其现有会话将立即失效。')) return;
          api('/admin/api/admins/' + encodeURIComponent(it.user), { method: 'DELETE' }).then(function(){
            say('adminMsg', '已删除 ' + it.user);
            loadAdmins();
          }).catch(function(e){ say('adminMsg', '删除失败：' + e.message, true); });
        });
        row.appendChild(del);
        box.appendChild(row);
      });
      if (d && d.envAdmin) {
        var envRow = el('div', 'admins-item');
        envRow.appendChild(el('b', '', 'admin（环境变量）'));
        envRow.appendChild(el('span', 'role', '管理员'));
        envRow.appendChild(el('span', 'muted', '由 ADMIN_PASSWORD_HASH 提供，不可在此删除'));
        box.appendChild(envRow);
      }
    }).catch(function(e){ box.textContent = '加载失败：' + e.message; });
  }
  var adminForm = $('#adminForm');
  if (adminForm) adminForm.addEventListener('submit', function(ev){
    ev.preventDefault();
    var u = $('#adminUser').value.trim();
    var pw = $('#adminPass').value;
    var role = $('#adminRole').value;
    if (!u) { say('adminMsg', '请填写用户名', true); return; }
    var btn = $('#adminSave');
    btn.disabled = true;
    api('/admin/api/admins', { method: 'POST', body: { username: u, password: pw, role: role } }).then(function(){
      say('adminMsg', '已保存 ' + u + '（' + roleLabel(role) + '）');
      $('#adminUser').value = ''; $('#adminPass').value = '';
      btn.disabled = false;
      loadAdmins();
    }).catch(function(e){
      btn.disabled = false;
      say('adminMsg', '保存失败：' + e.message, true);
    });
  });
  function pollSession(){
    api('/admin/api/session').then(function(d){
      if (!d) return;
      applySession(d);
      var rem = d.remainingSec != null ? Number(d.remainingSec) : (d.expiresAt ? Number(d.expiresAt) - Math.floor(Date.now() / 1000) : NaN);
      updateSessionWarn(rem);
    }).catch(function(){ /* ignore */ });
  }
  $('#reloginBtn').addEventListener('click', function(){
    savePendingNote();
    api('/admin/api/logout', { method: 'POST', body: {} }).then(function(){ location.reload(); }).catch(function(){ location.reload(); });
  });
  $('#noteInput').addEventListener('input', function(){
    if (lastSessionRemaining != null) updateSessionWarn(lastSessionRemaining);
  });
  function restorePendingNote(){
    var raw = null;
    try { raw = sessionStorage.getItem('shuxin-admin-pending-v1'); } catch (e) { return; }
    if (!raw) return;
    var p = null;
    try { p = JSON.parse(raw); } catch (e) { p = null; }
    if (!p || typeof p.detailId !== 'string' || !/^[a-z0-9]{6,16}$/.test(p.detailId)) {
      try { sessionStorage.removeItem('shuxin-admin-pending-v1'); } catch { /* ignore */ }
      return;
    }
    setTimeout(function(){
      openDetail(p.detailId).then(function(){
        if (state.detailId === p.detailId && !$('#noteInput').value.trim()) {
          $('#noteInput').value = typeof p.note === 'string' ? p.note.slice(0, 1000) : '';
          say('detailMsg', '已恢复重新登录前未保存的备注，请确认后再保存。');
        }
        clearPendingNote();
      }).catch(function(){ /* ignore */ });
    }, 350);
  }

  $('#healthRefresh').addEventListener('click', function(){ loadHealth(); });
  loadStats();
  loadList(null);
  loadAudit('', '');
  pollSession();
  setInterval(pollSession, 30000);
  restorePendingNote();
})();
</script></body></html>`;
}
