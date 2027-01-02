/* 发版前自检：前端资源版本号是否一致、关键文件是否齐全、Wrangler 配置是否完整。
   跑法：npm run check（CI 里也会执行） */
import { readFileSync, existsSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
// 站点静态资源统一在 public/（白名单式发布），worker 与配置仍在仓库根
const pubFile = p => join(root, 'public', p);
const read = p => {
  const pub = pubFile(p);
  return readFileSync(existsSync(pub) ? pub : join(root, p), 'utf8');
};
const publicAsset = p => existsSync(pubFile(p.split('?')[0]));
const ROOT_FILES = new Set(['worker/index.js','worker/admin-page.js','worker/test.mjs','worker/check.mjs','worker/hash-admin-password.mjs','wrangler.toml','package.json','package-lock.json','.github/workflows/ci.yml']);

const fails = [];
const ok = (cond, msg) => { if (!cond) fails.push(msg); };

const html = read('index.html');
const app = [
  read('js/app.js'), read('js/ui.js'), read('js/telemetry.js'),
  read('js/turnstile.js'), read('js/i18n.js'), read('js/qr.js'),
].join('\n');
const sw = read('sw.js');
const worker = read('worker/index.js');
const headers = read('_headers');

const cssVer = (html.match(/style\.css\?v=(\d+)/) || [])[1];
const appVer = (html.match(/js\/app\.js\?v=(\d+)/) || [])[1];
const bootVer = (html.match(/js\/boot\.js\?v=(\d+)/) || [])[1];
const legacyVer = (html.match(/js\/boot-legacy\.js\?v=(\d+)/) || [])[1];
const artVer = (app.match(/art\.js\?v=(\d+)/) || [])[1];
const treeVer = (app.match(/tree\.js\?v=(\d+)/) || [])[1];
const manageVer = (worker.match(/js\/manage\.js\?v=(\d+)/) || [])[1];
const swVer = (sw.match(/const CACHE = 'shuxin-v(\d+)'/) || [])[1];
// 字体与 QR vendor 同样 immutable 长缓存，必须带 ?v= 才能让老用户拿到新文件
const fontPreloadVer = (html.match(/fonts\/fusion-pixel-12-hans\.woff2\?v=(\d+)/) || [])[1];
const fontCssVer = (read('style.css').match(/fonts\/fusion-pixel-12-hans\.woff2\?v=(\d+)/) || [])[1];
const fontSwVer = (sw.match(/fonts\/fusion-pixel-12-hans\.woff2\?v=(\d+)/) || [])[1];
const fontPrivacyVer = (read('privacy.html').match(/fonts\/fusion-pixel-12-hans\.woff2\?v=(\d+)/) || [])[1];
const qrVendorVer = (app.match(/js\/vendor\/qrcode\.js\?v=(\d+)/) || [])[1];

ok(cssVer, 'index.html 缺少 style.css?v=');
ok(appVer, 'index.html 缺少 js/app.js?v=');
ok(bootVer, 'index.html 缺少 js/boot.js?v=');
ok(legacyVer, 'index.html 缺少 js/boot-legacy.js?v=');
ok(artVer, 'js/app.js 缺少 art.js?v=');
ok(treeVer, 'js/app.js 缺少 tree.js?v=');
ok(manageVer, 'worker/index.js 缺少 js/manage.js?v=');
ok(cssVer && appVer && cssVer === appVer && cssVer === artVer && cssVer === treeVer &&
  cssVer === bootVer && cssVer === legacyVer && cssVer === manageVer,
  `前端版本号不一致：style=${cssVer} app=${appVer} boot=${bootVer} legacy=${legacyVer} art=${artVer} tree=${treeVer} manage=${manageVer}`);
ok(swVer, 'sw.js 缺少 CACHE 版本号');
ok(cssVer && fontPreloadVer === cssVer && fontCssVer === cssVer && fontSwVer === cssVer &&
  fontPrivacyVer === cssVer && qrVendorVer === cssVer,
  `字体/QR vendor 版本号不一致：preload=${fontPreloadVer} css=${fontCssVer} sw=${fontSwVer} privacy=${fontPrivacyVer} qrVendor=${qrVendorVer} 期望=${cssVer}`);
console.log(`前端版本 v${appVer}，SW 缓存 shuxin-v${swVer}`);

for (const f of [
  'index.html', 'style.css', 'privacy.html', 'manifest.webmanifest',
  'og.png', 'robots.txt', 'sw.js', '_headers',
  'js/app.js', 'js/art.js', 'js/tree.js', 'js/boot.js', 'js/boot-legacy.js', 'js/manage.js',
  'js/i18n.js', 'js/ui.js', 'js/telemetry.js', 'js/turnstile.js', 'js/qr.js', 'js/box.js', 'js/sharecard.js', 'js/vendor/qrcode.js',
  'sitemap.xml',
  'fonts/fusion-pixel-12-hans.woff2', 'icon-180.png', 'icon-192.png', 'icon-512.png', 'icon-maskable-512.png',
]) {
  ok(publicAsset(f), `缺少公开静态文件：public/${f}`);
}
for (const f of [...ROOT_FILES]) {
  ok(existsSync(join(root, f)), `缺少文件：${f}`);
}
{
  const fontPath = pubFile('fonts/fusion-pixel-12-hans.woff2');
  const fontBytes = existsSync(fontPath) ? statSync(fontPath).size : 0;
  ok(fontBytes > 30000 && fontBytes <= 300 * 1024,
    `字体体积应控制在 300KB 内（当前 ${Math.round(fontBytes / 1024)}KB），只保留界面字与 GB2312 常用字子集`);
}
ok(/^directory\s*=\s*"public"/m.test(read('wrangler.toml')), 'wrangler.toml 的 assets 应指向 public/ 白名单目录');
ok(!html.includes('id="valueProp"') && !html.includes('id="guideLine"') && !html.includes('id="photoNote"') && html.includes('id="photoFocusX"') && html.includes('id="photoZoom"') &&
  html.includes('id="photoClear"') && html.includes('id="linkSummary"') && !html.includes('id="readWait"') &&
  html.includes('id="flipHint"') && html.includes('id="expHint"'),
  'index.html 缺少照片编辑/分享说明/阅读反馈相关结构');

// Service Worker 预缓存要覆盖所有版本化入口脚本和关键离线资源
const precacheBlock = (sw.match(/const PRECACHE = \[([\s\S]*?)\];/) || [])[1] || '';
const precache = [...precacheBlock.matchAll(/'([^']+)'/g)].map(m => m[1]);
ok(precache.length > 0, 'sw.js 缺少 PRECACHE 列表');
// 首屏不用的 og 图不再预缓存；脚本/样式必须带 ?v= 版本号，避免 immutable 旧缓存串版本
ok(!precache.includes('./og.png'), 'sw.js 不应再预缓存非首屏的 ./og.png');
ok(!precache.includes('./og.webp'), 'sw.js 不应再预缓存页面未声明的 og.webp');
for (const p of [
  './index.html', './privacy.html', './js/app.js?v=' + appVer, './js/art.js?v=' + appVer, './js/tree.js?v=' + appVer,
  './js/boot.js?v=' + appVer, './js/boot-legacy.js?v=' + appVer, './style.css?v=' + appVer,
  './js/i18n.js?v=' + appVer, './js/ui.js?v=' + appVer, './js/telemetry.js?v=' + appVer,
  './js/turnstile.js?v=' + appVer, './js/qr.js?v=' + appVer, './js/box.js?v=' + appVer, './js/sharecard.js?v=' + appVer,
  './icon-180.png', './icon-192.png', './icon-512.png', './icon-maskable-512.png',
]) {
  ok(precache.includes(p), `sw.js 预缓存缺少 ${p}`);
}
for (const p of precache) {
  const rel = p.split('?')[0].replace(/^\.\//, '');
  if (rel) ok(rel === '' || publicAsset(rel), `sw.js 预缓存的文件不存在：public/${rel}`);
}
ok(sw.includes('MARKER') && sw.includes('missing') && !/cache:\s*['"]reload['"]/.test(sw) &&
  sw.includes('async function matchFallback(req)') && sw.includes('ignoreSearch: true') &&
  sw.includes('Promise.all('),
  'sw.js 应逐项容错预缓存、不强制 reload，在线严格按带版本号 URL 匹配、离线跨旧版缓存兜底');

// 后端测试要覆盖这几项审计与数据边界场景
const tests = read('worker/test.mjs');
ok(tests.includes('note_too_long'), 'worker/test.mjs 缺少批量备注超长用例');
ok(tests.includes('filters='), 'worker/test.mjs 缺少导出筛选条件审计用例');
ok(tests.includes('filter_hash='), 'worker/test.mjs 缺少导出筛选条件哈希回退用例');
ok(tests.includes('缺 createdAt'), 'worker/test.mjs 缺少旧信索引兜底清理用例');
ok(tests.includes('索引 metadata 带最大打开次数'), 'worker/test.mjs 缺少索引 maxViews 字段用例');
ok(tests.includes('导出冷却'), 'worker/test.mjs 缺少导出冷却用例');
ok(tests.includes('批量冷却'), 'worker/test.mjs 缺少批量操作冷却用例');
ok(tests.includes('批量非清理操作审计失败也返回 audit_failed'), 'worker/test.mjs 缺少批量审计失败用例');
ok(tests.includes('撤销审核清空 reviewedAt'), 'worker/test.mjs 缺少撤销审核用例');
ok(tests.includes('备注默认追加保留旧备注'), 'worker/test.mjs 缺少单条备注追加用例');
ok(tests.includes('加密 + 未审核筛选加密审核队列'), 'worker/test.mjs 缺少加密未审核筛选用例');
ok(tests.includes('并发创建不会突破每小时上限'), 'worker/test.mjs 缺少并发限流用例');
ok(tests.includes('静态资源带 COOP'), 'worker/test.mjs 缺少 COOP 响应头用例');
ok(tests.includes('撤回后短链预览不再泄露署名与摘要'), 'worker/test.mjs 缺少撤回后预览隐私用例');
ok(tests.includes('每分钟 30 次内打开上报正常'), 'worker/test.mjs 缺少打开上报限流用例');
ok(tests.includes('声明请求体过大直接 413'), 'worker/test.mjs 缺少请求体过大用例');
ok(tests.includes('统计已过期数'), 'worker/test.mjs 缺少统计过期数用例');
ok(tests.includes('读取接口带 COOP'), 'worker/test.mjs 缺少读取接口安全头用例');
ok(tests.includes('/s 只允许 GET/HEAD'), 'worker/test.mjs 缺少短链页方法限制用例');
ok(tests.includes('GET /api/letters 应 405'), 'worker/test.mjs 缺少公开接口方法限制用例');
ok(tests.includes('无 Content-Length 的超大请求体应 413'), 'worker/test.mjs 缺少流式请求体上限用例');
ok(tests.includes('次数用完的信不出现在 status=normal'), 'worker/test.mjs 缺少状态筛选一致性用例');
ok(tests.includes('登录限流返回 retryAfter'), 'worker/test.mjs 缺少登录限流 retryAfter 用例');

// 前后端主题清单必须完全一致，后台标签/筛选文案与前端对齐
const art = read('js/art.js');
const adminPageSrc = read('worker/admin-page.js');
const frontThemes = [...art.matchAll(/\bid:\s*'([^']+)',\s*name:\s*'([^']+)'/g)].map(m => ({ id: m[1], name: m[2] }));
ok(frontThemes.length >= 6, 'js/art.js 主题清单解析异常');
const backThemeRaw = (worker.match(/const THEMES = new Set\(\[([^\]]*)\]\)/) || [])[1] || '';
const backThemes = [...backThemeRaw.matchAll(/'([^']+)'/g)].map(m => m[1]);
const frontIds = frontThemes.map(t => t.id).sort().join(',');
ok(frontIds === [...backThemes].sort().join(','), `前后端主题 ID 不一致：前端=${frontIds} 后端=${[...backThemes].sort().join(',')}`);
const adminMapRaw = (adminPageSrc.match(/var THEME = \{([^}]*)\};/) || [])[1] || '';
const adminMap = {};
for (const m of adminMapRaw.matchAll(/([a-z0-9]+)\s*:\s*'([^']+)'/g)) adminMap[m[1]] = m[2];
for (const t of frontThemes) {
  ok(adminMap[t.id] === t.name, `后台主题文案不一致：${t.id} 前端「${t.name}」/ 后台「${adminMap[t.id] || '缺'}」`);
}
const themeSelectRaw = (adminPageSrc.match(/<select id="fTheme">([\s\S]*?)<\/select>/) || [])[1] || '';
const selectThemes = [...themeSelectRaw.matchAll(/<option value="([a-z0-9]+)">([^<]+)<\/option>/g)].map(m => ({ id: m[1], name: m[2] }));
const selectBuiltin = selectThemes.filter(t => t.id !== 'custom');
ok(selectBuiltin.map(t => t.id).sort().join(',') === frontIds &&
  selectThemes.some(t => t.id === 'custom' && t.name === '自定义'),
  '后台主题筛选选项与前端主题集合不一致（应额外包含自定义）');
ok(adminPageSrc.includes('stat-btn') && adminPageSrc.includes('applyQuickFilter'), '后台统计卡片缺少快捷筛选');
ok(adminPageSrc.includes('加密待审核') && adminPageSrc.includes('已过期'), '后台统计卡片缺少审核/过期项');
ok(/setNoteBusy/.test(adminPageSrc), '后台备注按钮缺少防重复提交');
for (const t of selectThemes) {
  if (t.id === 'custom') {
    ok(t.name === '自定义', '后台主题筛选中自定义文案应为「自定义」');
    continue;
  }
  const ft = frontThemes.find(x => x.id === t.id);
  ok(ft && ft.name === t.name, `后台主题筛选文案不一致：${t.id} 前端「${ft && ft.name}」/ 后台「${t.name}」`);
}
const swatches = [...html.matchAll(/data-theme="([^"]+)"\s+aria-label="([^"]+)"/g)].map(m => ({ id: m[1], name: m[2] }));
ok(swatches.map(t => t.id).sort().join(',') === frontIds && swatches.every(t => (frontThemes.find(x => x.id === t.id) || {}).name === t.name),
  '首页主题按钮文案与前端主题清单不一致');

ok(/href="\/privacy"/.test(html), '首页缺少隐私说明入口');
ok(/interactive-widget=resizes-visual/.test(html), '视口 meta 应声明键盘只缩可视区（resizes-visual），避免信纸随键盘缩放');
ok(app.includes('function layoutViewportSize') && app.includes('layoutVH') && app.includes("interactive-widget") === false &&
  app.includes('headerGap = 96') && app.includes('--card-top'), '前端缺少键盘弹出时保持信纸尺寸的布局逻辑');
ok(!/script-src[^;]*unsafe-inline/.test(headers), '_headers 的 script-src 仍含 unsafe-inline');
ok(/Strict-Transport-Security:/i.test(headers), '_headers 缺少 HSTS');
ok(/Cross-Origin-Opener-Policy:\s*same-origin/i.test(headers), '_headers 缺少 COOP');
ok(!/\/og\.webp/.test(headers) && !existsSync(join(root, 'og.webp')), 'og.webp 已下线，不应再保留文件或缓存规则');
ok(/rel="preload"[^>]*fonts\/fusion-pixel-12-hans\.woff2[^>]*as="font"/.test(html), '首页缺少字体预加载');
ok(/property="og:image:type"/.test(html), '首页缺少 og:image:type');
ok(/<meta name="mobile-web-app-capable" content="yes" \/>/.test(html), '首页缺少 mobile-web-app-capable');
const btnTags = html.match(/<button\b[^>]*>/g) || [];
ok(btnTags.length > 0 && btnTags.every(t => /\btype=/.test(t)), '首页按钮都应显式声明 type，避免放进表单后被当成提交按钮');
ok(/<form class="share-opts" id="shareOpts" novalidate>/.test(html) && /id="makeLinkBtn" type="submit"/.test(html), '分享选项应包在表单里并支持提交');
ok(/<form class="lock" id="lockPanel" role="dialog"/.test(html) && /id="unlockBtn" type="submit"/.test(html), '密码锁应包在表单里并支持回车提交');
ok(app.includes("shareOpts.addEventListener('submit'") && app.includes("lockPanel.addEventListener('submit'") && app.includes('function startMakeLink'), '前端缺少表单提交处理');
ok(/@media \(max-width:640px\)\{[\s\S]*?\.pass-field input,\.by-hand\{font-size:16px\}/.test(read('style.css')), '移动端输入框字号应为 16px 以避免 iOS 聚焦缩放');
ok(worker.includes('v: Number(rec.viewCount) || 0') && worker.includes('a: Number(rec.lastAccessAt) || 0'), '索引 metadata 缺少打开次数/最近访问字段');
ok(worker.includes('m.v !== undefined && m.v !== null'), '后台筛选/列表未优先使用索引里的打开次数');
ok(worker.includes('purgeable') && adminPageSrc.includes('过期残片'), '总览缺少过期残片统计');
ok(adminPageSrc.includes('跳过（未找到）') && adminPageSrc.includes('人工审核：不可'), '后台缺少批量跳过汇总或加密复核提示');
ok(/id="lockErr" role="alert"/.test(html), '解锁错误提示缺少 role=alert');
ok(/id="linkMeta" aria-live="polite"/.test(html), '长链接提示缺少 aria-live');
// 前端会重编码成 120×160 PNG：选图放宽到浏览器能解码的任意图片（含 HEIC），仅按解码结果决定能否使用
ok(/id="fileInput" accept="image\/\*"/.test(html), '文件选择应放宽为 image/*，由浏览器解码后再重编码');
ok(!/UPLOAD_TYPES\s*=\s*new Set\(/.test(app), '前端不应再用固定 MIME 白名单拒绝 HEIC 等可解码图片');
ok(app.includes('charCount') && worker.includes('[...cleanBody].length > MAX_BODY') && worker.includes('[...normalizeName(v)].length <= MAX_NAME'),
  '字数应按 Unicode 码点计数，emoji 不被 UTF-16 克扣');
ok(!/id="letter"[^>]*maxlength=/.test(html), '正文 textarea 不应保留按 UTF-16 计数的原生 maxlength');
ok(html.includes('rel="modulepreload"') && html.includes('js/art.js?v=') && !html.includes('js/tree.js?v='),
  '首页应只预加载首屏模块，tree.js 改为按需动态加载');
ok(app.includes("document.fonts.load('12px \"Fusion Pixel\"')") && app.includes('Promise.race') &&
  app.includes('document.fonts.ready') && app.includes('void fontReady') && app.includes("reportClientError('font_failed')"),
  '首屏字体不应阻塞绘制，字体到达后再重绘并记录加载失败');
ok(app.includes('--kb-inset') && app.includes('--vv-h') && app.includes('--vv-top') &&
  /var\(--kb-inset/.test(read('style.css')) && /var\(--vv-h/.test(read('style.css')),
  '分享密码框与解锁面板缺少软键盘避让');
ok(app.includes('fx.setSceneBase(') && app.includes('fx.resize()'), '旋转屏幕后应重排场景里的树');
ok(html.includes('id="manageUrl"') && app.includes('clearShareLinkDom') && app.includes('manageUrl.value = manage'),
  '管理链接复制失败应显示可选中链接，并在再次写信/返回修改时清理隐藏 DOM');
ok(app.includes('draftPhotoDropped') && app.includes('草稿只保存了文字'), '草稿超配额时应降级保存文字并明确提示');
ok(!JSON.parse(read('manifest.webmanifest')).orientation, 'manifest 不应锁死竖屏方向');
ok(read('style.css').includes('@media (pointer:coarse)') && read('style.css').includes('min-height:40px'),
  '触控目标应不小于约 40px');
ok(/id="sharePanel" role="dialog" aria-modal="true"/.test(html), '分享面板缺少对话框语义');
ok(/id="lockPanel" role="dialog" aria-modal="true"/.test(html), '密码锁缺少对话框语义');
ok(app.includes('function openModal') && app.includes('function trapTab') && app.includes('function syncModalInert') && app.includes('.inert = !!top'), '分享面板/密码锁/验证卡片缺少焦点圈定与背景 inert');
ok(app.includes('function headerDims') && app.includes('tooBigDims'), '前端缺少上传前文件头尺寸检查');
ok(app.includes("closest('textarea, input, select, button, a") && app.includes('!lockPanel.hidden'), '阅读端缺少点击正文不翻面/未解锁不打开的保护');
ok(app.includes('fetchWithTimeout') && app.includes('reportOpened'), '前端短链读取/打开上报缺少超时保护');
ok(app.includes('photoReq'), '前端照片上传缺少竞态保护');
ok(/function show\(msg, force\)/.test(read('js/boot.js')), '启动兜底需要支持启动后的强制显示');
ok(/<h1 class="wordmark">/.test(html), '首页主标题应为 h1');
ok(/<noscript>/.test(html), '首页缺少无脚本提示');
ok(worker.includes('readJsonCapped'), 'Worker 缺少流式请求体上限');
ok(worker.includes('mapLimit') && worker.includes('adminExport'), 'Worker 导出缺少并发读取');
ok(adminPageSrc.includes('setDetailActions') && adminPageSrc.includes('detailSeq'), '后台详情缺少请求竞态/操作锁定');
ok(adminPageSrc.includes('role="alert"') && adminPageSrc.includes('retryAfter'), '登录页错误提示缺少 alert 或等待秒数');
ok(worker.includes('function normalizeName') && worker.includes('out.to = normalizeName'), 'Worker 缺少名称空白规范化');
ok(worker.includes('pendingOpens') && worker.includes('pendingOpens.get(id)'), 'Worker 打开计数缺少 isolate 内并发占位');
ok(worker.includes('MAX_SCAN_PAGES') && worker.includes('scannedPages'), 'Worker 后台筛选分页缺少扫描上限与扫描段数返回');
ok(worker.includes('viewsApproximate: !(countersBound && countersReachable)') && worker.includes('const countersBound = countersAvailable(env)') && worker.includes('probeCounters(env)'),
  'Worker 统计缺少原子计数/DO 可达性/回退近似标记');
ok(adminPageSrc.includes('配置 Durable Object 时为<b>原子计数</b>') && adminPageSrc.includes('不作为精确审计依据'), '后台页面缺少原子计数口径或审计提示');
ok(read('privacy.html').includes('不作为精确审计依据') && !/密码|密文|加密信|解密/.test(read('privacy.html')),
  '隐私政策缺少近似计数口径或仍含信件密码/密文说明');
ok(read('privacy.html').includes('不能读取信件详情') && read('privacy.html').includes('GPG（AES-256）') &&
  read('privacy.html').includes('备份副本') && read('privacy.html').includes('90 天') &&
  read('privacy.html').includes('180 天') && !/密码|密文|加密|解密/.test(read('privacy.html')),
  '隐私说明缺少只读角色边界或备份保留期限，或仍含密码类旧文案');
ok(read('privacy.html').includes('漫游页本地状态') && read('privacy.html').includes('shuxin-roam-own') &&
  read('privacy.html').includes('最近 50 棵') && read('privacy.html').includes('shuxin-roam-reported') &&
  read('privacy.html').includes('shuxin-roam-bubble-seen') && read('privacy.html').includes('漫游写信页也会用'),
  '隐私说明缺少漫游写信草稿或漫游页 localStorage 状态说明');
ok(read('roam.html').includes('id="mineBtn"') && read('roam.html').includes('id="mineDialog"') &&
  read('js/roam.js').includes('/api/roam/letters?ids=') && read('js/roam.js').includes('OWN_LIMIT = 50') &&
  read('js/roam-write.js').includes('keys.length > 50') && worker.includes('roamid:'),
  '漫游「我种过的树」入口、ID 回查索引或本地凭证上限缺失');
ok(html.includes('id="readOpening"') && html.includes('正在打开这封信') &&
  app.includes('function armReadOpening') && !html.includes('id="readWait"'),
  '短链弱网一行 aria-live 打开提示缺失或仍残留旧等待动效');
ok(read('js/i18n.js').includes("'roam.title'") && !read('js/i18n.js').includes('The Roaming Letters'),
  'i18n 仍保留未接入的英文词条，或缺少漫游中文词条');
ok(read('worker/admin-page.js').includes('admin_unconfigured') &&
  read('worker/admin-page.js').includes('bad_origin') &&
  read('worker/admin-page.js').includes("rowView.classList.add('mod-only')") &&
  read('worker/admin-page.js').includes("rowRevoke.classList.add('admin-only')"),
  '后台缺少登录 503 细分/来源错误文案或只读角色行操作隐藏');
ok(read('worker/index.js').includes('预览只读环境只统计积压条数') &&
  read('worker/index.js').includes("prefix: 'admin:purgeq:', limit: 100"),
  '预览只读统计缺少待清理队列的只读积压统计');
ok(html.includes('class="help-foot"') && !html.includes('加了密码的信件') && !html.includes('只存密文') &&
  !html.includes('密码不会离开你的浏览器'), '帮助弹窗不应再描述密码或密文');
ok(/property="og:image" content="https:\/\/caducous\.indevs\.in\/og\.png"/.test(html), '首页 og:image 应指向 PNG 兜底图');
ok(/property="og:image:type" content="image\/png"/.test(html), 'og:image:type 应为 image/png');
ok(tests.includes('照片格式 ${mime} 应被拒绝'), 'worker/test.mjs 缺少照片格式拒绝用例');
ok(tests.includes('加密载荷只保存白名单字段'), 'worker/test.mjs 缺少加密字段白名单用例');
ok(tests.includes('存储载荷里的收件人空白折叠'), 'worker/test.mjs 缺少服务端名称规范化用例');
ok(tests.includes('并发交付不突破只看一次'), 'worker/test.mjs 缺少并发打开占位用例');
ok(tests.includes('稀疏筛选能扫过 10 段以上索引找到记录'), 'worker/test.mjs 缺少稀疏筛选扫描用例');
ok(tests.includes('筛选分页未漏掉任何匹配记录'), 'worker/test.mjs 缺少筛选分页不重不漏用例');
ok(tests.includes('后台撤回后列表状态为 revoked'), 'worker/test.mjs 缺少后台撤回流程用例');
ok(tests.includes('统计接口标记 viewsApproximate=true'), 'worker/test.mjs 缺少统计近似标记用例');
ok(/id="verifyPanel" role="dialog" aria-modal="true"/.test(html), '人机验证弹层缺少对话框语义');
ok(html.includes('是你本人在寄信') && html.includes('id="turnstileSlot"') && html.includes('id="verifyCancelBtn"'), '首页缺少人机验证小卡片结构');
ok(app.includes('https://challenges.cloudflare.com/turnstile/v0/api.js') && app.includes("fetchWithTimeout('/api/config'"), '前端缺少 Turnstile 脚本加载或配置预取');
ok(app.includes('function openVerify') && app.includes('turnstileToken') && app.includes('keepBelow: true'), '前端缺少先验证后生成流程');
ok(worker.includes('function turnstileSettings') && worker.includes('async function verifyTurnstile') && worker.includes('TURNSTILE_SITE_KEY'), 'Worker 缺少 Turnstile 校验');
ok(worker.includes("p === '/api/config'") && worker.includes('turnstile_required') && worker.includes('turnstile_unavailable'), 'Worker 缺少配置接口或 Turnstile 错误码');
ok(/Content-Security-Policy:[^\n]*https:\/\/challenges\.cloudflare\.com/.test(headers) && /frame-src https:\/\/challenges\.cloudflare\.com/.test(headers), '_headers 的 CSP 未放行 Turnstile');
ok(worker.includes('frame-src https://challenges.cloudflare.com') && worker.includes("connect-src 'self' https://cloudflareinsights.com https://challenges.cloudflare.com"), 'Worker 兜底 CSP 未放行 Turnstile');
ok(!headers.includes('hitokoto') && !worker.includes('hitokoto'), 'CSP 不应再放行一言接口');
ok(html.includes('id="wordmarkQuote"') && html.includes('class="wordmark-sep"') && html.includes('见信如树'),
  '首页字标右侧缺少竖线与一言容器');
ok(/\.wordmark-sep\{/.test(read('style.css')) && /\.wordmark-quote\{/.test(read('style.css')) && /\.wordmark\.has-quote/.test(read('style.css')),
  '首页字标竖线/一言缺少样式');
ok(!app.includes('hitokoto') && app.includes('function loadWordmarkQuote') && app.includes('has-quote'),
  '前端顶部短句应本地寄语轮播');
ok(app.includes('function fitWordmarkQuote') && app.includes('is-scrolling') && app.includes('--marquee-distance') &&
  read('style.css').includes('@keyframes wordmark-marquee') && read('style.css').includes('.wordmark-quote.is-scrolling'),
  '过长一言缺少自动循环滚动');
ok(app.includes("matchMedia('(prefers-reduced-motion: reduce)')") && read('style.css').includes('.wordmark-quote.is-scrolling .wordmark-quote-track{animation:none!important'), '一言跑马灯未处理减少动态效果');
ok(read('privacy.html').includes('站长寄语') && !read('privacy.html').includes('hitokoto'), '隐私说明应同步寄语口径');
ok(/^TURNSTILE_SITE_KEY\s*=\s*"0x4AAAAA/m.test(read('wrangler.toml')), 'wrangler.toml 缺少 TURNSTILE_SITE_KEY');
ok(!/^\s*TURNSTILE_SECRET\s*=/m.test(read('wrangler.toml')), 'TURNSTILE_SECRET 不应明文写入 wrangler.toml');
ok(tests.includes('缺 Turnstile token 应 403') && tests.includes('action 不匹配应 403') && tests.includes('验证失败的 token 应 403') && tests.includes('siteverify 上游错误应 503'), 'worker/test.mjs 缺少 Turnstile 用例');
ok(tests.includes('失败时调用一次 siteverify') && tests.includes('验证失败没有消耗创建额度'), 'worker/test.mjs 缺少 Turnstile 校验调用或额度用例');
ok(read('privacy.html').includes('Cloudflare Turnstile'), '隐私政策缺少 Turnstile 说明');
const manifest = JSON.parse(read('manifest.webmanifest'));
ok(manifest.name === '见信如树' && manifest.start_url === '/' && manifest.id === '/', 'manifest 基础字段不完整');
ok((manifest.icons || []).some(i => i.purpose === 'maskable'), 'manifest 缺少 maskable 图标');
for (const icon of manifest.icons || []) {
  ok(publicAsset(icon.src.replace(/^\//, '')), `manifest 图标不存在：public${icon.src}`);
}

const wrangler = read('wrangler.toml');
ok(/^main\s*=\s*"worker\/index\.js"/m.test(wrangler), 'wrangler.toml 缺少 main');
ok(/^\[assets\][\s\S]*?binding\s*=\s*"ASSETS"/m.test(wrangler), 'wrangler.toml 缺少 ASSETS 绑定');
ok(/^\[\[kv_namespaces\]\][\s\S]*?binding\s*=\s*"LETTERS"/m.test(wrangler), 'wrangler.toml 缺少 LETTERS 绑定');
ok(!/^\s*ADMIN_PASSWORD_HASH\s*=/m.test(wrangler), 'wrangler.toml 不应明文写入 ADMIN_PASSWORD_HASH');

// 第七轮：Durable Object 原子计数、robots、草稿持久化、PWA 快捷方式与安全收尾
ok(/name = "COUNTERS"[\s\S]*?class_name = "Counters"/.test(wrangler), 'wrangler.toml 缺少 COUNTERS Durable Object 绑定');
ok(/new_sqlite_classes = \["Counters"\]/.test(wrangler), 'wrangler.toml 缺少 Counters SQLite 迁移');
ok(worker.includes('export class Counters') && worker.includes("url.pathname === '/create/reserve'") && worker.includes("url.pathname === '/open'"),
  'Worker 缺少 Counters 原子计数实现');
ok(worker.includes('countersAvailable(env)') && worker.includes('counterCall(') && worker.includes('currentViews('), 'Worker 未接入 Durable Object 计数辅助');
ok(!/if \(expected\.startsWith\('sha256:'\)\)/.test(worker) && !/if \(lower\.startsWith\('pbkdf2-sha256\$'\)\)/.test(worker) && worker.includes("if (!raw.toLowerCase().startsWith('pbkdf2-sha256$'))"),
  'Worker 应已移除旧版无盐 SHA-256 兼容校验');
ok(worker.includes("p === '/robots.txt'") && read('robots.txt').includes('Disallow: /admin') && read('robots.txt').includes('Allow: /s/'),
  '缺少 robots.txt 路由或规则');
ok(worker.includes('async function validatePhoto') && worker.includes('inspectPng') && worker.includes('DecompressionStream') && worker.includes('inspectWebp'),
  '照片校验缺少 PNG CRC/解压或 WebP 结构校验');
ok(worker.includes('viewsApproximate: !(countersBound && countersReachable)') && worker.includes('viewsApproximate: !(countersBound && countersReachable)'),
  '统计接口未按原子计数与 DO 可达性标记 viewsApproximate');
ok(app.includes("DRAFT_KEY = 'shuxin-draft-v1'") && app.includes('sessionStorage.setItem(DRAFT_KEY') && app.includes('sessionStorage.removeItem(DRAFT_KEY)'),
  '前端缺少 sessionStorage 草稿持久化');
ok(app.includes('function draftPayload') && app.includes('if (pass)') && app.includes('enc: 1, theme: state.theme'), '加密草稿应只保留封面主题与选项');
ok(app.includes("window.addEventListener('beforeunload'") && app.includes('function hasUnsavedWork'), '缺少离开页面前提示');
ok(html.includes('id="preLinkMeta"') && app.includes('function estimateFallbackLinkLength'), '缺少长链接提前估算提示');
ok((html.match(/name="username" autocomplete="username"/g) || []).length >= 2, '密码表单缺少隐藏用户名字段');
ok(/id="passToggle"[^>]*aria-expanded="false"[^>]*aria-controls="passBox"/.test(html) && /id="passBox"[^>]*hidden[\s\S]*?id="sharePass"[\s\S]*?id="sharePassHint"/.test(html), '分享密码区应默认收进右下角小字入口，点击后才展开输入与提示');
ok(app.includes('function setPassExpanded') && app.includes("passToggle.addEventListener('click'") && app.includes('function updatePassTrigger'), '缺少分享密码区的展开/收起与状态更新脚本');
ok(/\.pass-toggle\{[\s\S]*?font:9\.5px\/1\.4 var\(--serif\)[\s\S]*?color:rgba\(38,40,44,\.26\)/.test(read('style.css')), '分享密码入口应为极淡的小字样式');
ok(/\.pass-box\{[\s\S]*?width:100%[\s\S]*?background:rgba\(255,255,255,\.58\)/.test(read('style.css')), '分享密码展开区应在分享面板内展开，不能压住生成链接按钮');
ok(manifest.shortcuts && manifest.shortcuts.some(x => x.url === '/?write=1'), 'manifest 缺少写一封快捷方式');
ok(/<meta name="color-scheme" content="light dark" \/>/.test(read('privacy.html')) &&
  read('privacy.html').includes('color-scheme:light dark') && read('privacy.html').includes('@media (prefers-color-scheme: dark)'),
  '隐私页应支持浅色/深色配色');
ok(read('privacy.html').includes('sessionStorage') && read('privacy.html').includes('Durable Object'), '隐私页缺少草稿或原子计数说明');
ok(tests.includes('DO 并发交付严格只有一次成功') && tests.includes('DO 并发创建严格不超过每小时上限') && tests.includes('PNG 校验和被篡改应 400') && tests.includes('robots.txt 规则完整'),
  'worker/test.mjs 缺少第七轮原子计数/照片/robots 用例');


// 第八轮：统计截断提示、DO 发号、CSV 导出元信息、输入规范化、前端竞态保护、会话提醒、异常分类指标、补建进度
ok(worker.includes('bumpErrorMetric') && worker.includes("url.pathname === '/id/reserve'") && worker.includes('function allocateLetterId'),
  'Worker 缺少异常分类指标或 Durable Object 发号');
ok(worker.includes('MAX_NAME_RAW') && worker.includes('function normalizeBody') && worker.includes('INVISIBLE_FORMAT_RE') &&
  worker.includes('normalizeAdminMeta') && worker.includes('normalizeSnippet'), 'Worker 缺少 Unicode NFC/不可见字符规范化');
ok(worker.includes('truncated') && worker.includes('scannedPages: pages') && worker.includes('统计未覆盖全部信件') === false,
  'Worker 总览统计缺少扫描截断标记');
ok(worker.includes("'x-export-count'") && worker.includes("'x-export-truncated'") &&
  worker.includes('# 是否截断：') && worker.includes('# 实际条数：') && worker.includes('filters: filterDesc || null'),
  'Worker 导出缺少截断元信息或响应头');
ok(worker.includes('remainingSec') && worker.includes('decodeSessionPayload'), '会话接口缺少剩余时间');
ok(worker.includes('ADMIN_META_KEYS') && worker.includes('INDEX_META_KEYS') && worker.includes('indexMetaComplete') &&
  worker.includes('adminMetaComplete') && worker.includes('state.repaired'), '补建缺少 metadata 字段完整性校验与修复计数');
ok(worker.includes('function backfillStatusFrom') && worker.includes("stage = 'counting'") && worker.includes("stage = 'paused'"),
  '补建缺少阶段与进度状态');
ok(/function validName[\s\S]*?v\.length > MAX_NAME_RAW/.test(worker), '名字校验缺少原始长度上限');
ok(worker.includes('open.rate_limited') && worker.includes('admin_login.failed') && worker.includes('create.photo_rejected') &&
  worker.includes("fail('rate_limited'") && worker.includes('admin.unauthorized'), '异常分类指标覆盖不全');
const adminSrc = read('worker/admin-page.js');
ok(adminSrc.includes('id="statsWarn"') && adminSrc.includes('统计未覆盖全部信件') &&
  adminSrc.includes('id="errorMetrics"') && adminSrc.includes('今日接口异常计数'), '后台缺少统计截断警告或异常指标展示');
ok(adminSrc.includes('id="sessionWarn"') && adminSrc.includes('pollSession') && adminSrc.includes('30000') &&
  adminSrc.includes('shuxin-admin-pending-v1') && adminSrc.includes('restorePendingNote'),
  '后台缺少会话到期提醒与备注暂存恢复');
ok(adminSrc.includes('function apiOnce') && adminSrc.includes('allowRetry') && adminSrc.includes('e.status >= 500') &&
  adminSrc.includes('600'), '后台 GET 请求缺少短退避自动重试');
ok(adminSrc.includes('id="batchScope"') && adminSrc.includes('批量操作仅作用当前页已勾选的信件') &&
  adminSrc.includes('（当前页）'), '后台批量操作缺少仅当前页范围提示');
ok(adminSrc.includes('x-export-truncated') && adminSrc.includes("AbortController") &&
  adminSrc.includes('URL.revokeObjectURL') && adminSrc.includes('导出超时（20 秒）'),
  '后台导出缺少超时中止、截断提示或 Blob 释放');
ok(adminSrc.includes('照片仅按文件头与结构校验') && adminSrc.includes('不做完整图像解码或重采样'),
  '后台详情缺少照片服务端校验边界说明');
const privacy8 = read('privacy.html');
ok(privacy8.includes('照片校验边界') && privacy8.includes('不做完整图像解码') &&
  privacy8.includes('接口异常计数') && privacy8.includes('保留 14 天') &&
  privacy8.includes('管理链接和密钥只在生成时出现一次') && privacy8.includes('导出时间'),
  '隐私说明缺少照片校验边界/异常计数/导出截断/管理链接丢失说明');
ok(html.includes('id="manageHint"') && html.includes('管理链接和密钥需要单独保存，丢失后无法重新获取，也无法自助撤回'),
  '分享成功页缺少管理链接丢失提示');
ok(app.includes('INVISIBLE_FORMAT_RE') && app.includes('function normalizeBody') &&
  app.includes('letter.value = normalizeBody(data.m)'), '前端缺少与服务端一致的 Unicode 规范化');
ok(app.includes('let createSeq = 0') && app.includes('let revokeSeq = 0') &&
  app.includes('function cancelCreateFlow') && app.includes('if (stale()) return;') &&
  app.includes('seq !== revokeSeq'), '主站缺少创建/撤回请求序号与旧响应丢弃');
ok(app.includes('manageHint.hidden = true') && app.includes('hintEl.hidden = false'),
  '分享成功页缺少管理链接提示显示控制（默认收起、保存失败时展开）');
const css8 = read('style.css');
ok(/"PingFang SC"/.test(css8) && /"Microsoft YaHei"/.test(css8) && /system-ui/.test(css8) &&
  /\.manage-hint\{/.test(css8), '像素字体缺少系统字体兜底或管理提示样式');
ok(tests.includes('DO 并发发号不应撞号') && tests.includes('超过 50 页扫描上限时统计应标记 truncated') &&
  tests.includes('CSV 文件头应写导出时间') && tests.includes('创建失败应记录分类指标') &&
  tests.includes('会话接口应返回 expiresAt 与 remainingSec') && tests.includes('补建应修复 admin:meta 缺失字段') &&
  tests.includes('收件人应去除零宽字符') && tests.includes('主站创建/撤回缺少请求序号与旧响应丢弃'),
  'worker/test.mjs 缺少第八轮用例');

// 第九轮：受控随机树形、自定义照片主题、雪林/海浪/照片内页边框
const artSrc = read('js/art.js');
const treeSrc = read('js/tree.js');
ok(artSrc.includes('function drawSnowBorder') && artSrc.includes('function drawWaveBorder') && artSrc.includes('function drawPhotoBorder'),
  '信纸缺少雪林/海浪/照片边框绘制');
ok(!artSrc.includes("theme.kind === 'snow' || theme.kind === 'wave'"), '雪林与海浪内页不应再跳过装饰');
ok(artSrc.includes('getImageData(0, 0, pw, ph)') && artSrc.includes('sample(x / cols, y / rows)') &&
  app.includes('paintPaper(paperArt, theme, { photo: state.photo ? state.photo.canvas : null })'),
  '自定义照片内页边框未使用照片像素');
ok(treeSrc.includes('const shape = {') && treeSrc.includes('shape.lean') && treeSrc.includes('clamp(ca, .38, Math.PI - .38)') &&
  treeSrc.includes('clamp(cx + Math.cos(ca) * segLen, 12, this.w - 12)') && treeSrc.includes('spread = .32 + R() * .18'),
  '树形缺少受控随机参数或边界限制');
ok(app.includes('function randomSeed') && app.includes('seed: randomSeed()') && !app.includes('4242 + th.id.length * 17'),
  '长树未使用随机种子');
ok(worker.includes('customTheme') && worker.includes('customTheme: hasPhoto') && worker.includes('p: rec.customTheme ? 1 : 0') &&
  worker.includes("f.theme === 'custom'") && worker.includes('letterHasPhoto'),
  '后台缺少自定义照片主题记录/筛选/补建识别');
ok(adminPageSrc.includes('<option value="custom">自定义</option>') && adminMap.custom === '自定义',
  '后台筛选/显示缺少自定义主题');
ok(tests.includes('上传照片的信件后台列表主题应为“自定义”') && tests.includes('树形缺少受控随机参数或边界限制') &&
  tests.includes('雪林/海浪/照片内页边框缺失'), 'worker/test.mjs 缺少第九轮用例');

// 第十一轮：审查跟进（审计翻页/扫描上限标记/最近访问索引/元数据预算/导出取消/移动端分享）
ok(precache.filter(p => p.includes('?v=')).length >= 6 &&
  precache.filter(p => p.includes('?v=')).every(p => p.endsWith('?v=' + appVer)),
  'sw.js 预缓存里的脚本/样式版本号应与 index.html 一致');
ok(!precache.some(p => /\.(js|css)(\?|$)/.test(p) && !p.includes('?v=')),
  'sw.js 预缓存不应包含未带版本号的脚本/样式');
ok(worker.includes('scanCapped') && worker.includes('function fitIndexMeta') && worker.includes('KV_META_LIMIT') &&
  worker.includes('indexMetaMaxBytes') && worker.includes('Number(m.a) > latestAccessed') &&
  !worker.includes("env.LETTERS.put('admin:lastAccess'"),
  'Worker 缺少列表扫描上限标记/元数据体积保护/最近访问改索引字段');
ok(adminSrc.includes('id="auditMore"') && adminSrc.includes('st.cursor') && adminSrc.includes('seen') &&
  adminSrc.includes('scanCapped') && adminSrc.includes('indexMetaMaxBytes') && adminSrc.includes('metaWarn'),
  '后台缺少审计加载更多、列表扫描上限提示或 metadata 体积警告');
ok(adminSrc.includes('id="exportCancel"') && adminSrc.includes('exportCancelled') &&
  adminSrc.includes('分批导出') && adminSrc.includes('exportAc'),
  '后台导出缺少取消按钮或截断分批导出提示');
ok(/share\{[^}]*max-width:calc\(100vw - 20px\)/.test(css8) && css8.includes('repeat(2,minmax(0,1fr))') &&
  css8.includes('@media (max-width:380px)') && css8.includes('.share-link .by-hand{min-width:0;max-width:100%'),
  '移动端分享面板缺少防挤压约束');
ok(tests.includes('列表扫满 25 段未凑满应标 scanCapped') && tests.includes('审计日志游标分页多页加载不重不漏') &&
  tests.includes('总览最近访问时间从索引 metadata 汇总得到') && tests.includes('索引 metadata 实际体积不超过 KV 1024 字节'),
  'worker/test.mjs 缺少第十一轮用例');

// 第十二轮：体验报告（占位叠合/字数遮挡/离开草稿确认/弹窗关闭/一言兜底/深色/主题名称/桌面节奏）
ok(read('style.css').includes('.writing .name[data-empty="true"]::before') &&
  !read('style.css').includes('.writing .name:empty::before{') &&
  html.includes('id="toName" data-empty="true"') && html.includes('id="fromName" data-empty="true"') &&
  app.includes('function syncNameEmpty'), '占位提示未改为 data-empty 显隐控制');
ok(art.includes('bird(ctx, w - 58, h - 62, pp.bird, pp)') && art.includes('for (let i = -8; i <= 22; i++)') &&
  read('style.css').includes('max-width:calc(100% - 100px)'), '小鸟横枝或字数统计宽度限制未收拢');
ok(/<dialog class="help leave" id="leaveDialog"/.test(html) && html.includes('id="leaveKeep"') &&
  html.includes('id="leaveDiscard"') && html.includes('id="leaveStay"'), '首页缺少离开草稿的站内确认对话框');
ok(app.includes('function openLeave') && app.includes('leaveApproved') && app.includes('function visibleInDialog') &&
  app.includes('function trapDialogTab') && app.includes('helpFocusTimer'), '前端缺少离开确认/弹窗焦点关闭保护');
ok(app.includes('const FALLBACK_QUOTES = [') && app.includes('function applyFallbackQuote') &&
  read('privacy.html').includes('不向第三方请求'), '顶部寄语缺少本地口径');
ok(html.includes('<meta name="color-scheme" content="light dark" />') &&
  read('style.css').includes('@media (prefers-color-scheme: dark)') &&
  read('style.css').includes('.face-front,.print{background:#fff}'), '深色模式或主题色声明缺失');
ok((html.match(/aria-label="/g) || []).length >= 7 && !read('style.css').includes('.swatch::after{'),
  '主题色块应无可见小字且保留 aria-label');
ok(read('style.css').includes('.app[data-phase="writing"] .photo-tools{top:auto;bottom:'), '翻面写信时照片工具应移到底部，避免遮挡“写好了”按钮');
ok(read('style.css').includes('.app[data-mode="read"] .card-box{top:47%}') &&
  /\.read-dock\{bottom:max\(72px/.test(read('style.css')), '桌面阅读纵向间距未收紧');

// 第十三轮：运维健康/遥测/分类指标/照片与元数据加固/分享提示/缓存与按需加载
ok(worker.includes('async function adminHealth') && worker.includes('function buildAdminHealth') &&
  worker.includes('probeCounters') && worker.includes('indexMetaMaxId') && worker.includes('clientErrors') &&
  worker.includes("turnstile_partial") && worker.includes("index_meta_over_budget"), 'Worker 缺少运行健康/DO 探针/metadata 预算告警');
ok(worker.includes("p === '/admin/api/health'") && worker.includes('export function fitIndexMeta') &&
  worker.includes('index_meta_overflow') && worker.includes('export function inspectWebp') &&
  worker.includes("if (riffSize + 8 !== u8.length) return null") && worker.includes('firstPart < 1 || firstPart > size - 10'),
  'Worker 缺少健康接口或 metadata/WebP 加固策略');
ok(worker.includes('async function clientTelemetry') && worker.includes("p === '/api/telemetry'") &&
  worker.includes("metric:client:") && worker.includes('CLIENT_METRIC_CODES') && worker.includes("view.invalid_id") &&
  worker.includes("open.invalid_id") && worker.includes("revoke.forbidden"), 'Worker 缺少客户端上报或无效访问分类指标');
const admin13 = read('worker/admin-page.js');
ok(admin13.includes('id="healthCard"') && admin13.includes('id="healthRefresh"') && admin13.includes('function renderHealth') &&
  admin13.includes('当前未启用 Turnstile') && admin13.includes('indexMetaMaxId') && admin13.includes('clientErrors'),
  '后台缺少运行健康视图或 Turnstile 未启用提示');
ok(html.includes('id="shareRisk"') && html.includes('id="updateBar"') && html.includes('id="updateBtn"') &&
  !html.includes('js/tree.js?v=') && app.includes('function ensureFx') &&
  app.includes("import('./tree.js?v=90')") && app.includes('function scheduleTreeLoad'),
  '首页缺少分享前提示/更新条，或 tree.js 未改为按需加载');
ok(app.includes('站长寄语本地轮播') && app.includes('flushTelemetry') &&
  app.includes("fetch('/api/telemetry'") && app.includes('updatefound') && app.includes('unlock_failed') &&
  app.includes('font_failed') && app.includes('long_link_fallback'), '前端缺少遥测/更新检测');
ok(read('public/sw.js').includes('shuxin-v75') && read('public/sw.js').includes('OFFLINE_HTML') &&
  read('public/sw.js').includes("statusText: 'offline'"), 'Service Worker 缺少离线降级');
ok(read('privacy.html').includes('短代码计数') && read('privacy.html').includes('sessionStorage'),
  '隐私说明缺少客户端上报口径');
ok(read('style.css').includes('@media (min-width:640px) and (min-height:900px)') &&
  read('style.css').includes('.app[data-mode="read"] .card-box{top:50%}') &&
  read('style.css').includes('.read-dock{bottom:max(96px'), '高屏桌面阅读纵向节奏未进一步收紧');

// 第十四轮：仓库工程与 CI / 预览只读 / 备份与监控 / 扩容阈值 / 灾备演练
let pkg14 = {};
try { pkg14 = JSON.parse(read('package.json')); } catch { /* ignore */ }
const dd = pkg14.devDependencies || {};
ok(dd['@playwright/test'] && dd['@axe-core/playwright'] && dd.eslint,
  'package.json 缺少 Playwright/axe/ESLint 开发依赖');
const lock14 = read('package-lock.json');
ok(lock14.includes('"node_modules/@playwright/test"') && lock14.includes('"node_modules/eslint"') &&
  lock14.includes('"node_modules/@axe-core/playwright"'), 'package-lock.json 未锁定 Playwright/axe/ESLint');
const ci14 = read('.github/workflows/ci.yml');
ok(!ci14.includes('npm install --no-save @playwright') && ci14.includes('npm run lint') &&
  ci14.includes('npx playwright test') && ci14.includes('contents: read') &&
  ci14.includes('npx playwright install --with-deps chromium'),
  'CI 缺少最小权限/ESLint/Playwright 安装，或仍在临时安装 Playwright');
for (const wf of ['deploy.yml', 'rollback.yml', 'backup.yml', 'monitor.yml']) {
  const src = read('.github/workflows/' + wf);
  ok(src.includes('permissions:') && src.includes('contents: read'), `.github/workflows/${wf} 缺少最小权限`);
}
const pv14 = read('.github/workflows/preview.yml');
const pvCfg14 = read('wrangler.preview.toml');
ok(pv14.includes('pull-requests: write') && pv14.includes('contents: read') && pv14.includes('wrangler.preview.toml') &&
  pvCfg14.includes('PREVIEW_READONLY = "1"') && pvCfg14.includes('994def0cfbba46e198b0ff3421a4dd7d') &&
  !pvCfg14.includes('b5fdd394bfea4afabb7cc1179b10a6fb'),
  'preview.yml / wrangler.preview.toml 缺少最小权限、预览只读变量或独立预览 KV 绑定');
ok(existsSync(join(root, 'eslint.config.mjs')) && existsSync(join(root, 'playwright.config.mjs')) &&
  existsSync(join(root, 'tests/e2e/flows.spec.mjs')) && existsSync(join(root, 'tests/e2e/a11y.spec.mjs')) &&
  existsSync(join(root, 'tests/e2e/pwa.spec.mjs')) && existsSync(join(root, 'tests/e2e/visual.spec.mjs')) &&
  existsSync(join(root, 'tests/e2e/turnstile-mock.mjs')) && existsSync(join(root, 'worker/monitor.mjs')),
  '缺少第十四轮 ESLint/Playwright 配置或 E2E/监控脚本');
ok(worker.includes('function isPreviewHost') && worker.includes('preview_readonly') &&
  worker.includes('x-shuxin-preview') && worker.includes('PREVIEW_READONLY') && worker.includes('PRODUCTION_HOSTS'),
  'Worker 缺少预览环境只读保护');
ok(worker.includes('INDEX_SCALE_WARN') && worker.includes('index_scale_near_limit') && worker.includes('scaleWarnAt'),
  'Worker 缺少 KV 索引扩容阈值');
const tests14 = read('worker/test.mjs');
ok(tests14.includes('preview_readonly') && tests14.includes('index_scale_near_limit') &&
  tests14.includes('testRound14EngineeringAndDr'), 'worker/test.mjs 缺少第十四轮用例');
ok(app.includes("app.dataset.ready = '1'") && app.includes('preview_readonly') &&
  app.includes("location.hostname === '127.0.0.1'"), '前端缺少稳定态标记、预览只读提示或本地 SW 注册');
const css14 = read('style.css');
ok(css14.includes('transition:none!important') && css14.includes('#shareOpts .pass-entry{align-self:flex-end'),
  '减少动效或 360px 溢出修复缺失');
const backup14 = read('worker/backup.mjs');
ok(backup14.includes('function prefixStats') && backup14.includes('prefixStats(items') &&
  backup14.includes('--dry-run'), 'worker/backup.mjs 缺少 dry-run 分类统计或校验');
ok(read('.github/workflows/backup.yml').includes('gpg') &&
  read('.github/workflows/backup.yml').includes('AES256') &&
  read('.github/workflows/monitor.yml').includes('node worker/monitor.mjs'),
  '备份或监控 workflow 不完整');
ok(read('README.md').includes('color-scheme: light dark') &&
  !read('README.md').includes('并声明 `color-scheme: light`'), 'README 深色模式描述过期');

// 第二十六轮：漫游凭证一致性 / DO 原子限流 / 单树分享 / 缓存与安全头 / i18n 白名单
const w26 = read('worker/index.js');
ok(w26.includes('async function roamLetterPage') && w26.includes("'/roam/l/'") &&
  w26.includes('meta http-equiv="refresh"') && w26.includes('shareUrl') &&
  w26.includes('async function roamLettersList') && w26.includes("unresolved.has(id) && complete"), 'Worker 缺少 /roam/l/:id 单树分享页或回查 missing/pending 语义');
ok(w26.includes("if (url.pathname === '/report')") && w26.includes("'roam-global:' + dayKey") &&
  w26.includes("'roam-create:' + ip") && w26.includes("'roam-rep:' + id") &&
  w26.includes('x-frame-options') && w26.includes('permissions-policy') &&
  w26.includes('s-maxage=3600, stale-while-revalidate=86400'), 'Worker 缺少 DO 原子限流/举报端点或安全/缓存头');
const hdr26 = read('public/_headers');
ok(/\/roam\.css\n\s+Cache-Control: public, max-age=31536000, immutable/.test(hdr26) &&
  hdr26.includes('/icon-*.png') && hdr26.includes('/sitemap.xml') &&
  /\/roam\n\s+Cache-Control: public, max-age=300, s-maxage=3600/.test(hdr26) &&
  /\/privacy\n\s+Cache-Control: public, max-age=300, s-maxage=3600/.test(hdr26),
  '_headers 缺少 roam.css/图标/sitemap 或 /roam、/privacy 缓存规则');
const roamjs26 = read('public/js/roam.js');
ok(roamjs26.includes('凭证还留着') && roamjs26.includes('Array.isArray(data.missing)') &&
  roamjs26.includes('Array.isArray(data.pending)') && roamjs26.includes("'/roam/l/'") &&
  read('public/roam.html').includes('id="letterShare"'), '漫游前端缺少凭证保留/单树分享实现');
ok(existsSync(join(root, 'worker/i18n-allowlist.mjs')) &&
  read('worker/i18n-allowlist.mjs').includes('I18N_ALLOWLIST') &&
  read('worker/test.mjs').includes('testRound26RoamConsistencyAndHardening') &&
  read('public/js/i18n.js').includes("'roam.plant'") &&
  !read('public/js/i18n.js').includes("'common.copied'"), 'i18n 白名单或第二十六轮用例缺失');
ok(read('public/privacy.html').includes('不可逆删除凭证哈希') &&
  read('public/privacy.html').includes('回退 KV 近似计数'), '隐私说明缺少漫游字段与 DO 计数说明');
ok(read('README.md').includes('color-scheme: light dark'), 'README 深色模式描述过期');

// 许可证：保留所有权利
ok(existsSync(join(root, 'LICENSE')) && read('LICENSE').includes('保留所有权利') &&
  read('LICENSE').includes('All rights reserved.') && !read('LICENSE').includes('MIT License') &&
  JSON.parse(read('package.json')).license === 'UNLICENSED' &&
  JSON.parse(read('package.json')).private === true &&
  read('README.md').includes('[LICENSE](LICENSE)') && !read('README.md').includes('待站长决定'),
  '许可证文件或 package.json/README 的许可口径不一致');

// 第二十七轮：漫游索引优先 / 历史索引回填 / 文档拆分
const w27 = read('worker/index.js');
ok(w27.includes('async function findRoamLetter') && w27.includes('const ROAM_SCAN_PAGES') &&
  w27.includes("found.pending ? 503 : 404") && w27.includes('clearStaleRoamIndex') &&
  !w27.includes('const letters = await listRoamLetters(env, 500);'),
  'Worker 缺少索引优先查找或 pending 语义');
ok(existsSync(join(root, 'worker/backfill-roam-index.mjs')) &&
  read('worker/backfill-roam-index.mjs').includes('bulk/get') &&
  JSON.parse(read('package.json')).scripts['backfill:roam'] === 'node worker/backfill-roam-index.mjs',
  '历史漫游索引回填脚本缺失或未注册');
ok(read('public/js/roam.js').includes('res.status === 503') &&
  read('public/js/roam.js').includes('本机凭证已保留') &&
  read('public/roam.html').includes('只展示最近 60 封'), '漫游前端缺少 pending 凭证保护或列表口径文案');
ok(existsSync(join(root, 'docs/OPERATIONS.md')) && existsSync(join(root, 'SECURITY.md')) &&
  existsSync(join(root, '.github/workflows/pages.yml')) && existsSync(join(root, '.github/pages/index.html')) &&
  read('README.md').includes('[docs/OPERATIONS.md](docs/OPERATIONS.md)') &&
  read('README.md').includes('暂不接受 Pull Request') && read('README.md').includes('跳转页') &&
  read('.github/workflows/pages.yml').includes('actions/deploy-pages') &&
  read('.github/pages/index.html').includes('https://caducous.indevs.in/') &&
  read('CHANGELOG.md').includes('第二十八轮'), '运维手册/安全文档/GitHub Pages 跳转页/贡献说明或 CHANGELOG 第二十八轮缺失');

// 第二十九轮：cron 并发修复与悬空索引清理 / E2E 独立临时状态目录
const w29 = read('worker/index.js');
ok(w29.includes('async function forEachLimited') &&
  w29.includes("evt: 'roam_index_repair', checked, repaired, cleaned"),
  'cron 缺少并发读取或悬空索引清理');
ok(read('playwright.config.mjs').includes('mkdtempSync') &&
  read('playwright.config.mjs').includes('globalTeardown') &&
  existsSync(join(root, 'tests/e2e/global-teardown.mjs')) &&
  read('CHANGELOG.md').includes('第二十九轮'),
  'E2E 临时状态目录或 CHANGELOG 第二十九轮缺失');

// 第三十轮：DO 闹钟/保留期清理 / 回查索引校验 / 部署版本门禁
const w30 = read('worker/index.js');
ok(w30.includes('recReset !== resetAt') && w30.includes('resetAt: dayResetAt') &&
  w30.includes('retention: ROAM_TTL') && w30.includes('expiresAt: meta.e ? Number(meta.e) + KEEP_AFTER_EXPIRY : 0') &&
  w30.includes('if (pub.id === id)'),
  'DO 闹钟/保留期清理或回查索引校验缺失');
ok(read('.github/workflows/deploy.yml').includes('worker/version-gate.mjs') &&
  read('CHANGELOG.md').includes('第三十轮'),
  '部署工作流缺少版本门禁或 CHANGELOG 第三十轮缺失');

// 第三十一轮：/value 读取路径补齐打开次数过期时间
const w31 = read('worker/index.js');
ok(w31.includes('async function currentViews(env, id, kvViews, expiresAt = 0)') &&
  w31.includes('const reqExp = Number.isFinite(expRaw) && expRaw > 0 ? Math.floor(expRaw) : 0') &&
  read('CHANGELOG.md').includes('第三十一轮'),
  '打开次数读取路径缺少过期时间或 CHANGELOG 第三十一轮缺失');

// 第三十二轮：DO 多记录闹钟按最早到期统一调度 / 部署前置 E2E / CI 仅分支触发
const w32 = read('worker/index.js');
ok(w32.includes('async function scheduleCounterAlarm(storage)') &&
  w32.includes('await scheduleCounterAlarm(storage);') && !w32.includes('reschedule') &&
  read('.github/workflows/deploy.yml').includes('npx playwright test') &&
  read('.github/workflows/ci.yml').includes("branches: ['**']") &&
  read('CHANGELOG.md').includes('第三十二轮'),
  'DO 闹钟调度、部署 E2E 门禁、CI 分支过滤或 CHANGELOG 第三十二轮缺失');

// 第三十三轮：旧树分享链接按 id 回查 / 漫游读取并发化
const w33 = read('worker/index.js');
ok(w33.includes("&from=share") && w33.includes('await mapLimit(keys, 8,') &&
  w33.includes('await mapLimit(ids, 8,') && w33.includes('await mapLimit(cand, 8,') &&
  read('public/js/roam.js').includes('async function fetchLetterById') &&
  read('public/js/roam.js').includes('plantedSettled') &&
  read('public/js/i18n.js').includes("'roam.shared_hint'") &&
  read('public/js/i18n.js').includes("'roam.planted_gone'") &&
  read('CHANGELOG.md').includes('第三十三轮'),
  '旧树分享链接按 id 回查、漫游并发读取或 CHANGELOG 第三十三轮缺失');

// 第三十四轮：漫游列表游标分页与「路边的信」浏览面板
const w34 = read('worker/index.js');
ok(w34.includes('async function listRoamLettersPage') && w34.includes("error: 'bad_cursor'") &&
  w34.includes('nextCursor: page.nextCursor') &&
  read('public/roam.html').includes('id="browseBtn"') &&
  read('public/roam.html').includes('id="browseDialog"') &&
  read('public/js/roam.js').includes('function renderBrowse') &&
  read('public/js/roam.js').includes('/api/roam/letters?limit=20&cursor=') &&
  existsSync(join(root, 'tests/e2e/roam-browse.spec.mjs')) &&
  read('CHANGELOG.md').includes('第三十四轮'),
  '漫游列表游标分页、「路边的信」面板或 CHANGELOG 第三十四轮缺失');

// 第三十五轮：后台漫游公开信游标分页与服务端筛选
const w35 = read('worker/index.js');
ok(w35.includes('async function adminRoamLetters(env, url)') &&
  w35.includes('ADMIN_ROAM_SCAN_MAX') && w35.includes('maxScan: hasFilter ? ADMIN_ROAM_SCAN_MAX : 0') &&
  w35.includes('scanCapped') && !w35.includes('async function listRoamLetters(env') &&
  read('worker/admin-page.js').includes('function roamQueryParams') &&
  read('worker/admin-page.js').includes("/admin/api/roam/letters?'") &&
  read('CHANGELOG.md').includes('第三十五轮'),
  '后台漫游公开信分页筛选或 CHANGELOG 第三十五轮缺失');

// 第三十六轮：本机「我的信件盒」与保存管理入口
ok(existsSync(join(root, 'public/js/box.js')) &&
  read('public/js/box.js').includes('indexedDB') && read('public/js/box.js').includes('export function sanitizeBoxRecord') &&
  read('public/index.html').includes('id="boxDialog"') && read('public/index.html').includes('id="saveStatus"') &&
  read('public/js/app.js').includes("from './box.js?v=") && read('public/js/app.js').includes('saveBoxForLink(r.data') &&
  read('public/style.css').includes('--font-reading:') &&
  read('public/privacy.html').includes('本机信件盒') &&
  existsSync(join(root, 'tests/e2e/letter-box.spec.mjs')) &&
  read('CHANGELOG.md').includes('第三十六轮'),
  '本机信件盒、保存管理入口或 CHANGELOG 第三十六轮缺失');

// 第三十七轮：隐私页披露措辞与视觉基线修复
ok(read('public/privacy.html').includes('本机信件盒') && !/密码|密文|加密|解密|上锁/.test(read('public/privacy.html')) &&
  read('CHANGELOG.md').includes('第三十七轮'),
  '隐私页本机信件盒披露措辞或 CHANGELOG 第三十七轮缺失');

// 第三十八轮：纯净阅读模式与阅读偏好
ok(read('public/index.html').includes('id="readerDialog"') && read('public/index.html').includes('data-reader-font="sans"') &&
  read('public/js/app.js').includes("READER_PREF_KEY = 'shuxin-reader-prefs-v1'") &&
  read('public/js/app.js').includes('function openReader()') &&
  read('public/style.css').includes('--font-reading-sans:') && read('public/style.css').includes('dialog.reader{') &&
  read('public/privacy.html').includes('阅读偏好') && !/密码|密文|加密|解密|上锁/.test(read('public/privacy.html')) &&
  existsSync(join(root, 'tests/e2e/reader.spec.mjs')) && read('CHANGELOG.md').includes('第三十八轮'),
  '纯净阅读模式、阅读偏好披露或 CHANGELOG 第三十八轮缺失');

// 第三十九轮（v90 起设置平铺）：分享面板、角落密码入口与底部抽屉
ok(read('public/index.html').includes('id="opts"') && read('public/index.html').includes('id="passEntry"') &&
  read('public/index.html').includes('id="sysShareBtn"') && !read('public/index.html').includes('optsMoreToggle') &&
  !read('public/index.html').includes('linkMoreToggle') && !read('public/index.html').includes('optsSummary') &&
  !read('public/js/app.js').includes('function setShareMore(') && !read('public/js/app.js').includes('function updateOptsSummary()') &&
  read('public/js/app.js').includes("$('#sysShareBtn').addEventListener('click'") && !read('public/js/i18n.js').includes("'share.share_btn'") &&
  read('public/style.css').includes('@keyframes sheetUp') && read('public/style.css').includes('#shareOpts .pass-entry{align-self:flex-end') &&
  existsSync(join(root, 'tests/e2e/share-layers.spec.mjs')) && read('CHANGELOG.md').includes('第三十九轮'),
  '分享面板平铺设置、密码入口、底部抽屉或 CHANGELOG 第三十九轮缺失');

// 第四十轮：分享卡片
ok(read('public/js/sharecard.js').includes('export function renderShareCard') &&
  read('public/js/qr.js').includes('export async function makeQrMatrix') &&
  read('public/index.html').includes('id="cardBtn"') && read('public/index.html').includes('id="shareCardCanvas"') &&
  read('public/js/app.js').includes("$('#cardBtn').addEventListener('click'") &&
  read('public/style.css').includes('.share-card canvas{') &&
  existsSync(join(root, 'tests/e2e/share-card.spec.mjs')) && read('CHANGELOG.md').includes('第四十轮'),
  '分享卡片或 CHANGELOG 第四十轮缺失');

if (fails.length) {
  console.error('自检失败：');
  for (const f of fails) console.error(' - ' + f);
  process.exit(1);
}
console.log('自检通过');
