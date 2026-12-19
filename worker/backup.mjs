#!/usr/bin/env node
/* KV 真备份 / 恢复（Cloudflare REST API，二进制安全）
   需要环境变量：CLOUDFLARE_API_TOKEN、CLOUDFLARE_ACCOUNT_ID、KV_NAMESPACE_ID
   备份：node worker/backup.mjs backup backup-YYYYMMDD.json [--prefix letter:] [--prefix meta:]
   恢复：node worker/backup.mjs restore backup-YYYYMMDD.json [--dry-run]
   说明：KV 值是二进制（letter: 为 gzip），逐键以 arrayBuffer 读取后 base64 保存；
   恢复走 bulk/put 并带 base64 标记与 metadata/expiration。审计日志默认也在备份里，可用 --no-audit 排除。 */
import { writeFileSync, readFileSync } from 'node:fs';

const API = 'https://api.cloudflare.com/client/v4';
const token = process.env.CLOUDFLARE_API_TOKEN;
const account = process.env.CLOUDFLARE_ACCOUNT_ID;
const ns = process.env.KV_NAMESPACE_ID;
if (!token || !account || !ns) {
  console.error('缺少环境变量：CLOUDFLARE_API_TOKEN / CLOUDFLARE_ACCOUNT_ID / KV_NAMESPACE_ID');
  process.exit(2);
}
const headers = { authorization: 'Bearer ' + token, 'content-type': 'application/json' };
const base = `${API}/accounts/${account}/storage/kv/namespaces/${ns}`;

async function listKeys(prefix) {
  const out = [];
  let cursor = '';
  for (let guard = 0; guard < 1000; guard++) {
    const url = `${base}/keys?limit=1000${prefix ? '&prefix=' + encodeURIComponent(prefix) : ''}${cursor ? '&cursor=' + encodeURIComponent(cursor) : ''}`;
    const res = await fetch(url, { headers });
    const j = await res.json().catch(() => ({}));
    if (!res.ok || !j.success) throw new Error('列出 KV key 失败：' + JSON.stringify(j.errors || j));
    out.push(...(j.result || []));
    const next = j.result_info && j.result_info.cursor;
    if (!next || next === cursor) break;
    cursor = next;
  }
  return out;
}

async function backup(file, prefixes, noAudit) {
  const seen = new Map();
  for (const prefix of prefixes.length ? prefixes : ['']) {
    for (const k of await listKeys(prefix)) {
      if (noAudit && k.name.startsWith('audit:')) continue;
      seen.set(k.name, k);
    }
  }
  const keys = [...seen.values()];
  console.log(`发现 ${keys.length} 个 key，开始读取…`);
  const items = new Array(keys.length);
  let done = 0;
  async function worker() {
    while (done < keys.length) {
      const i = done++;
      const k = keys[i];
      const res = await fetch(`${base}/values/${encodeURIComponent(k.name)}`, { headers });
      if (!res.ok) throw new Error('读取 ' + k.name + ' 失败：' + res.status);
      const buf = Buffer.from(await res.arrayBuffer());
      items[i] = {
        key: k.name,
        value: buf.toString('base64'),
        base64: true,
        metadata: k.metadata == null ? undefined : k.metadata,
        expiration: k.expiration || undefined,
        expiration_ttl: k.expiration_ttl || undefined,
      };
      if (done % 200 === 0) console.log(`  已读取 ${done}/${keys.length}`);
    }
  }
  await Promise.all(Array.from({ length: Math.min(6, keys.length) }, worker));
  const doc = { version: 1, exportedAt: new Date().toISOString(), namespace: ns, count: items.length, items };
  writeFileSync(file, JSON.stringify(doc));
  console.log(`备份完成：${file}（${items.length} 个 key）`);
}

function prefixStats(items) {
  const groups = [
    ['letter:', '信件正文'], ['meta:', '摘要'], ['admin:meta:', '后台记录'], ['admin:idx:', '列表索引'],
    ['views:', '打开次数镜像'], ['audit:', '审计日志'], ['metric:', '指标计数'], ['rl:', '限流镜像'],
  ];
  const out = { other: 0 };
  for (const it of items) {
    const g = groups.find(([p]) => String(it.key || '').startsWith(p));
    if (g) out[g[0]] = (out[g[0]] || 0) + 1; else out.other++;
  }
  return out;
}

async function restore(file, dryRun) {
  const doc = JSON.parse(readFileSync(file, 'utf8'));
  const items = Array.isArray(doc.items) ? doc.items : [];
  const bad = items.find(it => !it || typeof it.key !== 'string' || !it.key || typeof it.value !== 'string');
  if (bad) throw new Error('备份文件含无效条目（缺少 key/value），已中止');
  console.log(`准备恢复 ${items.length} 个 key 到命名空间 ${doc.namespace || ns}${dryRun ? '（dry-run）' : ''}`);
  if (dryRun) {
    const stats = prefixStats(items);
    console.log('dry-run 核对：' + JSON.stringify(stats));
    console.log('恢复前请确认：目标 namespace 隔离、备份不含旧版本残留 key、先演练读取短链与后台索引。');
    return;
  }
  for (let i = 0; i < items.length; i += 100) {
    const chunk = items.slice(i, i + 100).map(it => ({
      key: it.key,
      value: it.value,
      base64: true,
      ...(it.metadata !== undefined ? { metadata: it.metadata } : {}),
      ...(it.expiration ? { expiration: it.expiration } : {}),
      ...(it.expiration_ttl ? { expiration_ttl: it.expiration_ttl } : {}),
    }));
    const res = await fetch(`${base}/bulk/put`, { method: 'POST', headers, body: JSON.stringify(chunk) });
    const j = await res.json().catch(() => ({}));
    if (!res.ok || !j.success) throw new Error('恢复写入失败：' + JSON.stringify(j.errors || j));
    console.log(`  已恢复 ${Math.min(items.length, i + 100)}/${items.length}`);
  }
  console.log('恢复完成。提醒：Durable Object 里的发号记录与限流计数不在 KV 备份内，见 README 恢复手册。');
}

const [cmd, file, ...rest] = process.argv.slice(2);
if (cmd === 'backup') {
  if (!file) { console.error('用法：node worker/backup.mjs backup <file.json> [--prefix letter:] [--no-audit]'); process.exit(2); }
  const prefixes = [];
  for (let i = 0; i < rest.length; i++) if (rest[i] === '--prefix' && rest[i + 1]) prefixes.push(rest[++i]);
  await backup(file, prefixes, rest.includes('--no-audit'));
} else if (cmd === 'restore') {
  if (!file) { console.error('用法：node worker/backup.mjs restore <file.json> [--dry-run]'); process.exit(2); }
  await restore(file, rest.includes('--dry-run'));
} else {
  console.error('用法：node worker/backup.mjs <backup|restore> <file.json> [选项]');
  process.exit(2);
}
