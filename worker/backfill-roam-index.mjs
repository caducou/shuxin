#!/usr/bin/env node
/* 历史漫游公开信 roamid 索引回填脚本。
   v73 之前的公开信可能只有 roam:<反转时间戳>:<id> 主记录、没有 roamid:<id> 索引；
   线上按 id 的删除/举报/分享页已支持回退扫描并惰性补建，本脚本用于一次性全量补齐，
   补齐后这些操作都走 O(1) 索引，不受扫描窗口限制。

   用法：
     CLOUDFLARE_API_TOKEN=... CLOUDFLARE_ACCOUNT_ID=... KV_NAMESPACE_ID=... \
       node worker/backfill-roam-index.mjs [--dry-run] [--limit N]
   （也可用 CLOUDFLARE_API_KEY + CLOUDFLARE_EMAIL 代替 CLOUDFLARE_API_TOKEN）

   只写 roamid:<id> = <主记录 key>，TTL 与主记录剩余寿命对齐（60 秒～180 天）；
   可重复执行（幂等），--dry-run 只统计不写入。 */
const ROAM_TTL = 180 * 86400;
const API = 'https://api.cloudflare.com/client/v4';
const token = process.env.CLOUDFLARE_API_TOKEN || '';
const accountId = process.env.CLOUDFLARE_ACCOUNT_ID || '';
const namespaceId = process.env.KV_NAMESPACE_ID || '';
const dryRun = process.argv.includes('--dry-run');
const limitIdx = process.argv.indexOf('--limit');
const limit = limitIdx >= 0 ? Math.max(1, Number(process.argv[limitIdx + 1]) || 0) : 0;

const apiKey = process.env.CLOUDFLARE_API_KEY || '';
const email = process.env.CLOUDFLARE_EMAIL || '';
if (!(token || (apiKey && email)) || !accountId || !namespaceId) {
  console.error('缺少环境变量：需要 CLOUDFLARE_API_TOKEN（或 CLOUDFLARE_API_KEY + CLOUDFLARE_EMAIL）、CLOUDFLARE_ACCOUNT_ID、KV_NAMESPACE_ID');
  process.exit(2);
}

const base = `${API}/accounts/${encodeURIComponent(accountId)}/storage/kv/namespaces/${encodeURIComponent(namespaceId)}`;
// 优先用作用域 Token（Authorization: Bearer）；也兼容 Global API Key + 账号邮箱
const headers = token
  ? { authorization: `Bearer ${token}` }
  : { 'x-auth-email': email, 'x-auth-key': apiKey };

async function api(path, init = {}) {
  for (let attempt = 0; attempt < 4; attempt++) {
    const res = await fetch(base + path, { ...init, headers: { ...headers, ...(init.headers || {}) } });
    if (res.status === 429 && attempt < 3) {
      const wait = Math.min(30, Math.max(1, Number(res.headers.get('retry-after')) || 2));
      await new Promise(r => setTimeout(r, wait * 1000));
      continue;
    }
    const data = await res.json().catch(() => null);
    if (!res.ok || !data || data.success === false) {
      const msg = data && data.errors && data.errors.length
        ? data.errors.map(e => e.message || e.code).join('; ')
        : ('HTTP ' + res.status);
      throw new Error('Cloudflare API ' + path.split('?')[0] + '：' + msg);
    }
    return data;
  }
  throw new Error('Cloudflare API 多次 429，放弃');
}

async function listRoamKeys() {
  const out = [];
  let cursor = '';
  for (;;) {
    const q = new URLSearchParams({ prefix: 'roam:', limit: '1000' });
    if (cursor) q.set('cursor', cursor);
    const data = await api('/keys?' + q.toString());
    for (const k of (data.result || [])) {
      if (k && typeof k.name === 'string' && k.name.startsWith('roam:')) out.push(k.name);
    }
    cursor = (data.result_info && data.result_info.cursor) || '';
    if (!cursor || (data.result_info && data.result_info.count === 0)) break;
    if (limit && out.length >= limit) break;
    if (out.length > 200000) throw new Error('roam: 键超过 20 万，请检查 prefix 是否正确');
  }
  return limit ? out.slice(0, limit) : out;
}

function idOf(keyName) {
  const parts = keyName.split(':');
  return parts.length === 3 ? parts[2] : '';
}

async function bulkGet(keys) {
  const data = await api('/bulk/get', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ keys }),
  });
  const res = data.result;
  // REST API 返回 { result: { values: { key: value } } }；兼容直接返回映射的情况
  if (res && res.values && typeof res.values === 'object') return res.values;
  return (res && typeof res === 'object') ? res : {};
}

async function putIndex(keyName, ttl) {
  const url = '/values/' + encodeURIComponent('roamid:' + idOf(keyName)) + '?expiration_ttl=' + String(ttl);
  await api(url, { method: 'PUT', headers: { 'content-type': 'text/plain' }, body: keyName });
}

const all = await listRoamKeys();
console.log(`扫描到 roam: 主记录 ${all.length} 条${dryRun ? '（--dry-run，不写入）' : ''}`);
const nowSec = Math.floor(Date.now() / 1000);
const stats = { indexed: 0, skipped: 0, failed: 0, shortTtl: 0 };
for (let i = 0; i < all.length; i += 50) {
  const batch = all.slice(i, i + 50).filter(k => { const id = idOf(k); return id.length >= 6 && /^[a-z0-9]+$/.test(id); });
  if (!batch.length) continue;
  let values;
  try { values = await bulkGet(batch); }
  catch (e) { console.error('读取批次失败：' + e.message); stats.failed += batch.length; continue; }
  for (const keyName of batch) {
    const raw = values[keyName];
    if (!raw) { stats.skipped++; continue; } // 刚好过期或已被删
    let created = 0;
    try { created = Number(JSON.parse(raw).createdAt) || 0; } catch { created = 0; }
    const ttl = Math.max(60, Math.min(ROAM_TTL, ROAM_TTL - Math.max(0, nowSec - created)));
    if (ttl === 60) stats.shortTtl++;
    if (!dryRun) {
      try { await putIndex(keyName, ttl); }
      catch (e) {
        console.error('写入索引失败 ' + keyName + '：' + e.message);
        stats.failed++;
        continue;
      }
    }
    stats.indexed++;
  }
  if (i % 200 === 0) console.log(`进度 ${Math.min(i + 50, all.length)}/${all.length}`);
}
console.log(`完成：补建/确认 ${stats.indexed} 条，跳过 ${stats.skipped} 条（已过期），失败 ${stats.failed} 条，剩余寿命不足 60 秒 ${stats.shortTtl} 条`);
if (stats.failed) process.exitCode = 1;
