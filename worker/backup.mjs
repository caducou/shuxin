#!/usr/bin/env node
/* KV 真备份 / 恢复（Cloudflare REST API，二进制安全）
   需要环境变量：CLOUDFLARE_API_TOKEN、CLOUDFLARE_ACCOUNT_ID、KV_NAMESPACE_ID
   备份：node worker/backup.mjs backup backup-YYYYMMDD.json [--prefix letter:] [--prefix meta:]
   恢复：node worker/backup.mjs restore backup-YYYYMMDD.json [--dry-run]
   归档（可选异地加密副本，需 BACKUP_ARCHIVE_KV_NAMESPACE_ID）：
     node worker/backup.mjs archive backup-YYYYMMDD.json.gpg <归档 key> [ttl秒]
     node worker/backup.mjs archive-get <归档 key> <输出文件.gpg>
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

/* 异地加密副本：把已用 gpg 加密的备份文件原样写进隔离的归档 KV namespace，
   避免只有 GitHub Actions artifact（最长 90 天）一份副本；KV 单值上限 25MB，写入前检查体积。 */
async function archive(file, key, ttl) {
  const archiveNs = process.env.BACKUP_ARCHIVE_KV_NAMESPACE_ID;
  if (!archiveNs) throw new Error('缺少 BACKUP_ARCHIVE_KV_NAMESPACE_ID（隔离的备份归档 KV namespace）');
  if (!key || !/^[a-z0-9._-]{6,120}$/i.test(key)) throw new Error('归档 key 不合法');
  const data = readFileSync(file);
  if (data.length > 20 * 1024 * 1024) throw new Error('备份文件超过 20MB，请分片后另行保存，不能写入单条 KV 归档');
  const qs = ttl ? `?expiration_ttl=${Math.max(60, Math.floor(Number(ttl) || 0))}` : '';
  const url = `${API}/accounts/${account}/storage/kv/namespaces/${archiveNs}/values/${encodeURIComponent(key)}${qs}`;
  const res = await fetch(url, {
    method: 'PUT',
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/octet-stream' },
    body: data,
  });
  if (!res.ok) {
    const j = await res.json().catch(() => ({}));
    throw new Error('归档写入失败：' + JSON.stringify(j.errors || res.status));
  }
  console.log(`已归档加密备份 ${key}（${data.length} 字节，TTL ${ttl || '默认'} 秒）`);
}

async function archiveGet(key, out) {
  const archiveNs = process.env.BACKUP_ARCHIVE_KV_NAMESPACE_ID;
  if (!archiveNs) throw new Error('缺少 BACKUP_ARCHIVE_KV_NAMESPACE_ID');
  if (!key || !out) throw new Error('用法：node worker/backup.mjs archive-get <归档 key> <输出文件.gpg>');
  const url = `${API}/accounts/${account}/storage/kv/namespaces/${archiveNs}/values/${encodeURIComponent(key)}`;
  const res = await fetch(url, { headers: { authorization: 'Bearer ' + token } });
  if (!res.ok) throw new Error('归档读取失败：' + res.status);
  const buf = Buffer.from(await res.arrayBuffer());
  writeFileSync(out, buf);
  console.log(`已取回归档 ${key} → ${out}（${buf.length} 字节）`);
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
} else if (cmd === 'archive') {
  if (!file) { console.error('用法：node worker/backup.mjs archive <file.gpg> <key> [ttl秒]'); process.exit(2); }
  await archive(file, rest[0], rest[1]);
} else if (cmd === 'archive-get') {
  await archiveGet(file, rest[0]);
} else {
  console.error('用法：node worker/backup.mjs <backup|restore|archive|archive-get> ...');
  process.exit(2);
}
