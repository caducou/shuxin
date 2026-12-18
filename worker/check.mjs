/* 发版前自检：前端资源版本号是否一致、关键文件是否齐全、Wrangler 配置是否完整。
   跑法：npm run check（CI 里也会执行） */
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = p => readFileSync(join(root, p), 'utf8');
const fails = [];
const ok = (cond, msg) => { if (!cond) fails.push(msg); };

const html = read('index.html');
const app = read('js/app.js');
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
console.log(`前端版本 v${appVer}，SW 缓存 shuxin-v${swVer}`);

for (const f of [
  'index.html', 'style.css', 'privacy.html', 'manifest.webmanifest',
  'og.png', 'sw.js', '_headers',
  'js/app.js', 'js/art.js', 'js/tree.js', 'js/boot.js', 'js/boot-legacy.js', 'js/manage.js',
  'fonts/fusion-pixel-12-hans.woff2', 'icon-180.png', 'icon-192.png', 'icon-512.png', 'icon-maskable-512.png',
  'worker/index.js', 'worker/admin-page.js', 'worker/test.mjs', 'worker/check.mjs', 'worker/hash-admin-password.mjs',
  'wrangler.toml', 'package.json', 'package-lock.json', '.github/workflows/ci.yml',
]) {
  ok(existsSync(join(root, f)), `缺少文件：${f}`);
}

// Service Worker 预缓存要覆盖所有版本化入口脚本和关键离线资源
const precacheBlock = (sw.match(/const PRECACHE = \[([\s\S]*?)\];/) || [])[1] || '';
const precache = [...precacheBlock.matchAll(/'([^']+)'/g)].map(m => m[1]);
ok(precache.length > 0, 'sw.js 缺少 PRECACHE 列表');
for (const p of [
  './index.html', './privacy.html', './js/app.js', './js/art.js', './js/tree.js',
  './js/boot.js', './js/boot-legacy.js', './icon-180.png', './icon-192.png',
  './icon-512.png', './icon-maskable-512.png',
]) {
  ok(precache.includes(p), `sw.js 预缓存缺少 ${p}`);
}
for (const p of precache) {
  const rel = p.replace(/^\.\//, '');
  if (rel) ok(existsSync(join(root, rel)), `sw.js 预缓存的文件不存在：${p}`);
}

// 后端测试要覆盖这几项审计与数据边界场景
const tests = read('worker/test.mjs');
ok(tests.includes('note_too_long'), 'worker/test.mjs 缺少批量备注超长用例');
ok(tests.includes('filters='), 'worker/test.mjs 缺少导出筛选条件审计用例');
ok(tests.includes('filter_hash='), 'worker/test.mjs 缺少导出筛选条件哈希回退用例');
ok(tests.includes('缺 createdAt'), 'worker/test.mjs 缺少旧信索引兜底清理用例');

ok(/href="\/privacy"/.test(html), '首页缺少隐私说明入口');
ok(!/script-src[^;]*unsafe-inline/.test(headers), '_headers 的 script-src 仍含 unsafe-inline');
ok(/Strict-Transport-Security:/i.test(headers), '_headers 缺少 HSTS');
const manifest = JSON.parse(read('manifest.webmanifest'));
ok(manifest.name === '见信如树' && manifest.start_url === '/' && manifest.id === '/', 'manifest 基础字段不完整');
ok((manifest.icons || []).some(i => i.purpose === 'maskable'), 'manifest 缺少 maskable 图标');
for (const icon of manifest.icons || []) {
  ok(existsSync(join(root, icon.src.replace(/^\//, ''))), `manifest 图标不存在：${icon.src}`);
}

const wrangler = read('wrangler.toml');
ok(/^main\s*=\s*"worker\/index\.js"/m.test(wrangler), 'wrangler.toml 缺少 main');
ok(/^\[assets\][\s\S]*?binding\s*=\s*"ASSETS"/m.test(wrangler), 'wrangler.toml 缺少 ASSETS 绑定');
ok(/^\[\[kv_namespaces\]\][\s\S]*?binding\s*=\s*"LETTERS"/m.test(wrangler), 'wrangler.toml 缺少 LETTERS 绑定');
ok(!/^\s*ADMIN_PASSWORD_HASH\s*=/m.test(wrangler), 'wrangler.toml 不应明文写入 ADMIN_PASSWORD_HASH');

if (fails.length) {
  console.error('自检失败：');
  for (const f of fails) console.error(' - ' + f);
  process.exit(1);
}
console.log('自检通过');
