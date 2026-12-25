#!/usr/bin/env node
/* 发布后冒烟：线上健康检查 + 首页/隐私页/脚本/SW 版本一致性。
   用法：node worker/smoke.mjs [baseUrl]，默认取 SMOKE_URL 或 https://caducous.indevs.in */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const base = (process.argv[2] || process.env.SMOKE_URL || 'https://caducous.indevs.in').replace(/\/+$/, '');
const html = readFileSync(join(root, 'public/index.html'), 'utf8');
const sw = readFileSync(join(root, 'public/sw.js'), 'utf8');
const expectVer = (/(?:style\.css|app\.js)\?v=(\d+)/.exec(html) || [])[1];
const expectCache = (/const CACHE = '(shuxin-v\d+)'/.exec(sw) || [])[1];

const fails = [];
const ok = (cond, msg) => { if (!cond) fails.push(msg); else console.log('  ok  ' + msg); };
async function get(path, ms = 10000) {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), ms);
  try {
    const res = await fetch(base + path, { signal: ac.signal, redirect: 'follow', headers: { 'cache-control': 'no-cache' } });
    const buf = await res.arrayBuffer();
    return { status: res.status, headers: res.headers, text: new TextDecoder().decode(buf) };
  } finally { clearTimeout(t); }
}

async function getRetry(path, check) {
  let last;
  for (let i = 0; i < 6; i++) { last = await get(path); if (check(last)) return last; await new Promise(r => setTimeout(r, 5000)); }
  return last;
}
try {
  const h = await getRetry('/api/health', r => { try { return String(JSON.parse(r.text).version) === String(expectVer); } catch { return false; } });
  let hj = {};
  try { hj = JSON.parse(h.text); } catch { /* ignore */ }
  ok(h.status === 200 && hj.ok === true && hj.kv === true, '健康检查 /api/health 返回 200 且 KV 可读');
  ok(String(hj.version) === String(expectVer), `健康检查版本与前端一致（站点 ${hj.version}，本地 ${expectVer}）`);
  const home = await get('/');
  ok(home.status === 200 && home.text.includes('见信如树'), '首页可访问且标题正确');
  const priv = await get('/privacy');
  ok(priv.status === 200 && priv.text.includes('隐私说明'), '隐私页可访问');
  const swr = await getRetry('/sw.js', r => r.text.includes(expectCache));
  ok(swr.status === 200 && swr.text.includes(expectCache), `Service Worker 缓存版本为 ${expectCache}`);
  const app = await get('/js/app.js?v=' + expectVer);
  ok(app.status === 200 && app.text.length > 1000, '前端入口脚本可访问');
} catch (e) {
  fails.push('请求失败：' + (e && e.message));
}
if (fails.length) {
  console.error('\n冒烟失败：');
  for (const f of fails) console.error(' - ' + f);
  process.exit(1);
}
console.log('\n冒烟通过：' + base);
