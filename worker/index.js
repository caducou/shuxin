/* 见信如树 — Cloudflare Worker
   信件存在 KV（gzip 压缩后的 JSON），短链 /s/:id 打开；
   可选密码走浏览器端 AES-GCM，服务端只保存密文；
   有效期、撤回、访问次数都在这里判断。
   管理员后台挂在 /admin，凭证来自 Worker Secret，不进入仓库与公开页面。 */

import { loginPage, adminPage } from './admin-page.js';

const ID_ALPHABET = '23456789abcdefghijkmnpqrstuvwxyz';
// 只允许 1 / 7 / 30 天；“永久”已下线，旧信里 e 为空的记录仍按无过期时间兼容读取
const EXPIRES = { '1d': 86400, '7d': 604800, '30d': 2592000 };
const THEMES = new Set(['leaves', 'petals', 'ginkgo', 'maple', 'snow', 'wave']);
const MAX_PAYLOAD = 400000;      // UTF-8 字节数，约 400KB
const MAX_VIEWS = 99;            // "最多打开 N 次"的上限
const MAX_NAME = 14;             // 收件人 / 署名上限，与前端一致
const MAX_BODY = 300;            // 正文上限，与前端一致
const MAX_PHOTO_BYTES = 160 * 1024; // 单张照片解码后的上限
const PHOTO_W = 120;             // 前端像素画固定尺寸
const PHOTO_H = 160;
const RATE_LIMIT = 15;           // 同一 IP 每小时最多创建 15 封
const OPEN_LIMIT = 30;           // 同一 IP 每分钟最多上报 30 次打开
const OPEN_WINDOW = 60;          // 打开上报限流窗口（秒）
const KEEP_AFTER_EXPIRY = 30 * 86400;
const BACKFILL_BUDGET_MS = 15000; // 旧信补索引单次运行时间预算，超过就停，等下次请求接着跑
const MAX_BATCH = 100;           // 单次批量操作上限
const EXPORT_MAX = 1000;         // 一次最多导出多少封
const ADMIN_EXPORT_COOLDOWN = 30; // 同一后台会话两次导出最短间隔（秒）
const ADMIN_BATCH_COOLDOWN = 5;   // 同一后台会话两次批量操作最短间隔（秒）
const HSTS = 'max-age=31536000; includeSubDomains';

// 启动脚本已移到 js/boot.js，公开页不再需要 script-src 'unsafe-inline'
const PUBLIC_CSP =
  "default-src 'self'; script-src 'self' https://static.cloudflareinsights.com https://challenges.cloudflare.com; " +
  "style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self'; " +
  "connect-src 'self' https://cloudflareinsights.com https://challenges.cloudflare.com; " +
  "frame-src https://challenges.cloudflare.com; manifest-src 'self'; " +
  "worker-src 'self'; media-src 'self' blob:; base-uri 'self'; form-action 'self'; frame-ancestors 'self'";

/* 管理员后台 */
const RISK_LEVELS = new Set(['none', 'low', 'medium', 'high']);
const ADMIN_COOKIE = 'shuxin_admin';
const ADMIN_SESSION_TTL = 3600;          // 后台会话 1 小时
const ADMIN_FAIL_LIMIT = 5;              // 同一 IP 连续输错 5 次
const ADMIN_FAIL_WINDOW = 900;           // 锁 15 分钟
const ADMIN_AUDIT_TTL = 180 * 86400;     // 审计日志保留 180 天
const MAX_NOTE = 1000;
const MAX_UA = 256;
const AUDIT_DETAIL_MAX = 160;
// 普通信件与加密信封各自只保存白名单字段，未知字段不会跟着写进 KV
const PLAIN_FIELDS = ['v', 't', 'to', 'from', 'm', 'p'];
const ENC_FIELDS = ['v', 'enc', 's', 'i', 'd'];
// 同一 isolate 内的并发创建先占位，缩小 KV 先读后写造成的并发窗口；
// 跨 isolate 仍受 KV 最终一致影响，后续可换 Durable Object 做原子计数。
const pendingCreates = new Map();
// 同一 isolate 内的并发打开上报也先占位：避免多个请求同时读到旧次数后一起放行，
// 把“只看一次”的信多算几次。跨 isolate 仍然是近似值。
const pendingOpens = new Map();
const MAX_SCAN_PAGES = 25; // 后台筛选每页最多扫描的索引段数

const json = (obj, status = 200, extra = {}) => new Response(JSON.stringify(obj), {
  status,
  headers: {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'strict-transport-security': HSTS,
    'cross-origin-opener-policy': 'same-origin',
    ...extra,
  },
});

const ADMIN_HEADERS = {
  'cache-control': 'no-store',
  'x-robots-tag': 'noindex, nofollow',
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'strict-transport-security': HSTS,
  'cross-origin-opener-policy': 'same-origin',
};

const methodNotAllowed = () => new Response('Method Not Allowed', {
  status: 405,
  headers: {
    'content-type': 'text/plain; charset=utf-8',
    allow: 'GET, HEAD',
    'referrer-policy': 'no-referrer',
    'x-content-type-options': 'nosniff',
    'x-frame-options': 'SAMEORIGIN',
    'strict-transport-security': HSTS,
    'cross-origin-opener-policy': 'same-origin',
  },
});

const adminJson = (obj, status = 200, extra = {}) => new Response(JSON.stringify(obj), {
  status,
  headers: {
    'content-type': 'application/json; charset=utf-8',
    ...ADMIN_HEADERS,
    ...extra,
  },
});

/* ---------- 人机验证（Cloudflare Turnstile）----------
   站点同时在 Worker 变量/Secret 里配置 TURNSTILE_SITE_KEY 与 TURNSTILE_SECRET 时启用：
   前端在生成链接前渲染 Turnstile 小卡片，创建接口用 siteverify 校验 token。
   两者任一缺失就视为未启用（本地开发、测试与降级场景直接跳过）。 */
const TURNSTILE_VERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';
const TURNSTILE_ACTION = 'create_letter';

function turnstileSettings(env) {
  const siteKey = typeof env.TURNSTILE_SITE_KEY === 'string' ? env.TURNSTILE_SITE_KEY.trim() : '';
  const secret = typeof env.TURNSTILE_SECRET === 'string' ? env.TURNSTILE_SECRET.trim() : '';
  if (!siteKey || !secret) return null;
  return { siteKey, secret };
}

async function verifyTurnstile(env, token, ip) {
  const conf = turnstileSettings(env);
  if (!conf) return { ok: true, skipped: true };
  if (typeof token !== 'string' || !token.trim()) return { ok: false, error: 'turnstile_required' };
  token = token.trim();
  if (token.length > 4096) return { ok: false, error: 'turnstile_failed' };
  const form = new FormData();
  form.set('secret', conf.secret);
  form.set('response', token);
  if (ip && ip !== 'local') form.set('remoteip', ip);
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 6000);
  try {
    const url = typeof env.TURNSTILE_VERIFY_URL === 'string' && env.TURNSTILE_VERIFY_URL
      ? env.TURNSTILE_VERIFY_URL
      : TURNSTILE_VERIFY_URL;
    const res = await fetch(url, { method: 'POST', body: form, signal: ac.signal });
    if (!res.ok) return { ok: false, error: 'turnstile_unavailable' };
    let data = null;
    try { data = await res.json(); } catch { return { ok: false, error: 'turnstile_failed' }; }
    if (!data || data.success !== true) return { ok: false, error: 'turnstile_failed' };
    // 只接受专门用于“创建信件”的 token，防止别处拿到的 token 混用
    if (data.action && data.action !== TURNSTILE_ACTION) return { ok: false, error: 'turnstile_failed' };
    return { ok: true };
  } catch {
    return { ok: false, error: 'turnstile_unavailable' };
  } finally {
    clearTimeout(timer);
  }
}

function randomId(n = 8) {
  const a = crypto.getRandomValues(new Uint8Array(n));
  let s = '';
  for (const b of a) s += ID_ALPHABET[b % ID_ALPHABET.length];
  return s;
}

function randomHex(bytes = 24) {
  const a = crypto.getRandomValues(new Uint8Array(bytes));
  return [...a].map(b => b.toString(16).padStart(2, '0')).join('');
}

async function sha256hex(str) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(str));
  return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
}

async function hashShort(str) {
  return (await sha256hex(String(str == null ? '' : str))).slice(0, 32);
}

function bufToB64u(bytes) {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function b64uToBytes(str) {
  const pad = str.length % 4 ? '='.repeat(4 - (str.length % 4)) : '';
  const bin = atob(str.replace(/-/g, '+').replace(/_/g, '/') + pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/* 长度固定时逐字符异或，避免比较耗时泄露前缀 */
function timingSafeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/* 管理密钥只以 SHA-256 存储，比较时走固定时间比较，避免提前返回泄露前缀 */
async function ownerMatches(key, stored) {
  if (typeof key !== 'string' || typeof stored !== 'string') return false;
  return timingSafeEqual(await sha256hex(key), stored.toLowerCase());
}

async function gzip(str) {
  const stream = new Blob([new TextEncoder().encode(str)]).stream().pipeThrough(new CompressionStream('gzip'));
  return new Response(stream).arrayBuffer();
}

async function gunzipText(buf) {
  const stream = new Response(buf).body.pipeThrough(new DecompressionStream('gzip'));
  return await new Response(stream).text();
}

async function readJson(req) {
  try { return await req.json(); } catch { return null; }
}

/* 按字节上限读取请求体：即使没有 Content-Length（chunked 上传），
   也不会把超大 JSON 整个读进内存再判断。超限时返回 { tooLarge: true }。 */
async function readJsonCapped(req, maxBytes) {
  if (!req.body) return { body: await readJson(req) };
  try {
    const reader = req.body.getReader();
    const chunks = [];
    let total = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        try { await reader.cancel(); } catch { }
        return { tooLarge: true };
      }
      chunks.push(value);
    }
    const buf = new Uint8Array(total);
    let off = 0;
    for (const c of chunks) { buf.set(c, off); off += c.byteLength; }
    return { body: JSON.parse(new TextDecoder().decode(buf)) };
  } catch {
    return { body: null };
  }
}

function b64ToBytes(str) {
  const pad = str.length % 4 ? '='.repeat(4 - (str.length % 4)) : '';
  const bin = atob(str + pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/* 只读图片头判断宽高：不依赖完整解码，避免把大图塞进 Worker 内存 */
function imageSize(u8, kind) {
  if (kind === 'png') {
    if (u8.length < 24) return null;
    if (u8[0] !== 0x89 || u8[1] !== 0x50 || u8[2] !== 0x4e || u8[3] !== 0x47 ||
        u8[4] !== 0x0d || u8[5] !== 0x0a || u8[6] !== 0x1a || u8[7] !== 0x0a) return null;
    if (u8[12] !== 0x49 || u8[13] !== 0x48 || u8[14] !== 0x44 || u8[15] !== 0x52) return null;
    const w = ((u8[16] << 24) | (u8[17] << 16) | (u8[18] << 8) | u8[19]) >>> 0;
    const h = ((u8[20] << 24) | (u8[21] << 16) | (u8[22] << 8) | u8[23]) >>> 0;
    return { w, h };
  }
  if (kind === 'jpeg') {
    if (u8[0] !== 0xff || u8[1] !== 0xd8) return null;
    let i = 2;
    while (i + 3 < u8.length) {
      if (u8[i] !== 0xff) { i++; continue; }
      let marker = u8[i + 1];
      i += 2;
      while (marker === 0xff && i < u8.length) { marker = u8[i]; i++; }
      if (marker === 0xd8 || marker === 0xd9 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
      if (i + 1 >= u8.length) return null;
      const len = (u8[i] << 8) | u8[i + 1];
      if (len < 2) return null;
      if ((marker >= 0xc0 && marker <= 0xc3) || (marker >= 0xc5 && marker <= 0xc7) ||
          (marker >= 0xc9 && marker <= 0xcb) || (marker >= 0xcd && marker <= 0xcf)) {
        if (i + 6 >= u8.length) return null;
        const h = (u8[i + 3] << 8) | u8[i + 4];
        const w = (u8[i + 5] << 8) | u8[i + 6];
        return { w, h };
      }
      i += len;
    }
    return null;
  }
  if (kind === 'webp') {
    if (u8.length < 24) return null;
    if (u8[0] !== 0x52 || u8[1] !== 0x49 || u8[2] !== 0x46 || u8[3] !== 0x46 ||
        u8[8] !== 0x57 || u8[9] !== 0x45 || u8[10] !== 0x42 || u8[11] !== 0x50) return null;
    const chunk = String.fromCharCode(u8[12], u8[13], u8[14], u8[15]);
    if (chunk === 'VP8X' && u8.length >= 30) {
      const w = 1 + (u8[24] | (u8[25] << 8) | (u8[26] << 16));
      const h = 1 + (u8[27] | (u8[28] << 8) | (u8[29] << 16));
      return { w, h };
    }
    if (chunk === 'VP8 ') {
      if (u8.length < 30 || u8[23] !== 0x9d || u8[24] !== 0x01 || u8[25] !== 0x2a) return null;
      const w = (u8[26] | (u8[27] << 8)) & 0x3fff;
      const h = (u8[28] | (u8[29] << 8)) & 0x3fff;
      return { w, h };
    }
    if (chunk === 'VP8L') {
      if (u8.length < 25 || u8[20] !== 0x2f) return null;
      const bits = (u8[21] | (u8[22] << 8) | (u8[23] << 16) | (u8[24] << 24)) >>> 0;
      const w = (bits & 0x3fff) + 1;
      const h = ((bits >>> 14) & 0x3fff) + 1;
      return { w, h };
    }
    return null;
  }
  return null;
}

function validatePhoto(p) {
  if (typeof p !== 'string') return false;
  const m = /^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/]+={0,2})$/.exec(p);
  if (!m) return false;
  const b64 = m[2];
  if (b64.length % 4 === 1) return false;
  if (Math.floor(b64.length * 3 / 4) > MAX_PHOTO_BYTES) return false;
  let bytes;
  try { bytes = b64ToBytes(b64); } catch { return false; }
  if (!bytes.length || bytes.length > MAX_PHOTO_BYTES) return false;
  const size = imageSize(bytes, m[1]);
  return !!(size && size.w === PHOTO_W && size.h === PHOTO_H);
}

/* 写入前先确认这是一封能打开的信：
   普通信件要有非空正文，加密信件要有完整的密文信封，
   主题、字段长度、照片格式与尺寸也一并校验，别存进去一条打不开的记录。
   长度上限与前端一致：收件人/署名 14 字，正文 300 字，照片 120×160 像素画。 */
function validatePayload(payload, enc) {
  let data;
  try { data = JSON.parse(payload); } catch { return 'bad_payload'; }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return 'bad_payload';

  if (enc) {
    if (data.enc !== 1) return 'bad_payload';
    if (data.v !== undefined && data.v !== 1) return 'bad_payload';
    if (typeof data.s !== 'string' || typeof data.i !== 'string' || typeof data.d !== 'string') return 'bad_payload';
    if (!data.s || !data.i || !data.d) return 'bad_payload';
    if (data.s.length > 128 || data.i.length > 128 || data.d.length > MAX_PAYLOAD) return 'bad_payload';
    if (!/^[A-Za-z0-9_-]+$/.test(data.s) || !/^[A-Za-z0-9_-]+$/.test(data.i) || !/^[A-Za-z0-9_-]+$/.test(data.d)) {
      return 'bad_payload';
    }
    // 再解码校验一遍：盐 16 字节、IV 12 字节、密文至少含 16 字节 GCM tag 且不超过 payload 上限
    let sBytes, iBytes, dBytes;
    try {
      sBytes = b64uToBytes(data.s);
      iBytes = b64uToBytes(data.i);
      dBytes = b64uToBytes(data.d);
    } catch {
      return 'bad_payload';
    }
    if (sBytes.length !== 16 || iBytes.length !== 12) return 'bad_payload';
    if (dBytes.length < 16 || dBytes.length > MAX_PAYLOAD) return 'bad_payload';
    return null;
  }

  if (typeof data.m !== 'string' || !data.m.trim()) return 'bad_payload';
  if (data.m.length > MAX_BODY) return 'bad_payload';
  if (data.t !== undefined && (typeof data.t !== 'string' || !THEMES.has(data.t))) return 'bad_payload';
  if (data.to !== undefined && !validName(data.to)) return 'bad_payload';
  if (data.from !== undefined && !validName(data.from)) return 'bad_payload';
  if (data.p && !validatePhoto(data.p)) return 'bad_payload';
  return null;
}

/* 通过校验后再按白名单重新序列化，把多余字段挡在 KV 之外 */
function canonicalPayload(payload, enc) {
  const d = JSON.parse(payload);
  const out = {};
  for (const k of (enc ? ENC_FIELDS : PLAIN_FIELDS)) {
    if (d[k] !== undefined) out[k] = d[k];
  }
  // 收件人 / 署名在服务端也统一 trim 并折叠连续空白，绕过前端直写也保持同一口径
  if (!enc) {
    if (typeof out.to === 'string') out.to = normalizeName(out.to);
    if (typeof out.from === 'string') out.from = normalizeName(out.from);
  }
  return JSON.stringify(out);
}

/* 收件人 / 署名只允许普通文本：不接收换行、制表符等控制字符 */
function validName(v) {
  return typeof v === 'string' && v.length <= MAX_NAME && !/[\u0000-\u001f\u007f]/.test(v);
}

function normalizeName(v) {
  return String(v).trim().replace(/\s+/g, ' ');
}

const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/* /s 页要的只是标题和摘要，所以单独存一份很小的 meta:<id>：
   list() 是最终一致、还可能慢半拍，读单个 key 稳得多，也不用把正文拉下来。 */
async function metaOf(env, id) {
  const brief = await env.LETTERS.get('meta:' + id);
  if (brief) {
    try { return JSON.parse(brief); } catch { }
  }
  // 早期创建的信没有 meta:<id>，退回 KV 元数据（会顺带读正文，只发生在旧链接上）
  const got = await env.LETTERS.getWithMetadata('letter:' + id, 'arrayBuffer');
  return got.metadata || null;
}

/* ---------- 后台元数据与索引 ----------
   admin:meta:<id>   完整后台记录（风险、备注、哈希等）
   admin:idx:<倒序时间>:<id>   列表索引；key 字典序升序 = 创建时间倒序，
                      KV 原生 cursor 直接可用，不用一次拉全量 */
function indexKey(createdAt, id) {
  const inv = String(9999999999 - (Number(createdAt) || 0)).padStart(10, '0');
  return 'admin:idx:' + inv + ':' + id;
}

function indexMeta(rec) {
  return {
    i: rec.id,
    c: rec.createdAt || 0,
    e: rec.expiresAt == null ? null : rec.expiresAt,
    m: rec.maxViews == null ? null : rec.maxViews,
    x: rec.locked ? 1 : 0,
    t: rec.theme || 'leaves',
    to: rec.locked ? '' : (rec.to || ''),
    f: rec.locked ? '' : (rec.from || ''),
    r: rec.revoked ? 1 : 0,
    risk: rec.risk || 'none',
    rv: rec.reviewedAt || 0,
    // 打开次数与最近访问时间也放进索引 metadata：后台按“次数用完”筛选、列表和导出
    // 先用这里的同步值，旧索引没有 v 号时才回退读 views 键，减少逐封 KV 读取。
    v: Number(rec.viewCount) || 0,
    a: Number(rec.lastAccessAt) || 0,
    s: rec.locked ? '' : (rec.snippet || ''),
  };
}

function defaultAdminMeta(id, letterMeta, brief) {
  const lm = letterMeta || {};
  const locked = !!lm.x;
  return {
    id,
    createdAt: lm.c || 0,
    expiresAt: lm.e == null ? null : lm.e,
    revoked: !!lm.r,
    locked,
    theme: lm.t || (brief && brief.t) || 'leaves',
    to: locked ? '' : (lm.to || (brief && brief.to) || ''),
    from: locked ? '' : (lm.f || (brief && brief.f) || ''),
    snippet: locked ? '' : (lm.s || (brief && brief.s) || ''),
    viewCount: 0,
    maxViews: lm.m == null ? null : lm.m,
    risk: 'none',
    adminNote: '',
    flaggedAt: null,
    updatedAt: null,
    lastAccessAt: null,
    ipHash: null,
    userAgentHash: null,
    createdAtIso: lm.c ? new Date(lm.c * 1000).toISOString() : null,
    reviewedAt: null,
  };
}

async function saveAdminMeta(env, id, rec, keepOpts) {
  const meta = indexMeta(rec);
  const keep = keepOpts || {};
  await Promise.all([
    env.LETTERS.put('admin:meta:' + id, JSON.stringify(rec), keep),
    env.LETTERS.put(indexKey(rec.createdAt, id), '', { metadata: meta, ...keep }),
  ]);
}

/* 读后台记录；旧信没有 admin:meta 时用 letter metadata + meta:<id> 兜底，不报错 */
async function getAdminMeta(env, id, letterMeta) {
  const raw = await env.LETTERS.get('admin:meta:' + id);
  if (raw) {
    try {
      const rec = JSON.parse(raw);
      if (rec && typeof rec === 'object') return normalizeAdminMeta(rec, id);
    } catch { }
  }
  let lm = letterMeta;
  if (lm === undefined) {
    const got = await env.LETTERS.getWithMetadata('letter:' + id, 'arrayBuffer');
    if (!got.value) return null;
    lm = got.metadata || {};
  }
  if (!lm) return null;
  let brief = null;
  const briefRaw = await env.LETTERS.get('meta:' + id);
  if (briefRaw) { try { brief = JSON.parse(briefRaw); } catch { } }
  return defaultAdminMeta(id, lm, brief);
}

function normalizeAdminMeta(rec, id) {
  const out = {
    id: rec.id || id,
    createdAt: Number(rec.createdAt) || 0,
    expiresAt: rec.expiresAt == null ? null : Number(rec.expiresAt),
    revoked: !!rec.revoked,
    locked: !!rec.locked,
    theme: typeof rec.theme === 'string' && rec.theme ? rec.theme : 'leaves',
    to: rec.locked ? '' : (typeof rec.to === 'string' ? rec.to : ''),
    from: rec.locked ? '' : (typeof rec.from === 'string' ? rec.from : ''),
    snippet: rec.locked ? '' : (typeof rec.snippet === 'string' ? rec.snippet : ''),
    viewCount: Number(rec.viewCount) || 0,
    maxViews: rec.maxViews == null ? null : Number(rec.maxViews),
    risk: RISK_LEVELS.has(rec.risk) ? rec.risk : 'none',
    adminNote: typeof rec.adminNote === 'string' ? rec.adminNote : '',
    flaggedAt: rec.flaggedAt == null ? null : Number(rec.flaggedAt),
    updatedAt: rec.updatedAt == null ? null : Number(rec.updatedAt),
    lastAccessAt: rec.lastAccessAt == null ? null : Number(rec.lastAccessAt),
    ipHash: typeof rec.ipHash === 'string' ? rec.ipHash : null,
    userAgentHash: typeof rec.userAgentHash === 'string' ? rec.userAgentHash : null,
    createdAtIso: rec.createdAtIso || (rec.createdAt ? new Date(Number(rec.createdAt) * 1000).toISOString() : null),
    reviewedAt: rec.reviewedAt == null ? null : Number(rec.reviewedAt),
  };
  return out;
}

function keepFor(rec) {
  if (rec.revoked) return { expiration: Math.floor(Date.now() / 1000) + KEEP_AFTER_EXPIRY };
  return rec.expiresAt ? { expiration: rec.expiresAt + KEEP_AFTER_EXPIRY } : {};
}

/* 旧信补建后台索引：不在后台请求里同步跑，交给 ctx.waitUntil 分片跑，
   单次超过时间预算就保存 cursor 等下一次请求接着补，旧信再多也不会把请求拖超时。
   admin:booted 兼容旧标记；admin:backfill 记录进度供前端显示“索引正在生成”。 */
const BACKFILL_META_KEY = 'admin:backfill';
const BACKFILL_LOCK_KEY = 'admin:backfill:lock';

async function backfillStatus(env) {
  const booted = await env.LETTERS.get('admin:booted');
  let st = null;
  try {
    const raw = await env.LETTERS.get(BACKFILL_META_KEY);
    if (raw) st = JSON.parse(raw);
  } catch { }
  return {
    indexing: !booted,
    done: !!booted,
    scanned: (st && Number(st.scanned)) || 0,
    updatedAt: (st && st.updatedAt) || null,
  };
}

async function runBackfill(env) {
  if (await env.LETTERS.get('admin:booted')) return 0;
  try {
    if (await env.LETTERS.get(BACKFILL_LOCK_KEY)) return 0;
    await env.LETTERS.put(BACKFILL_LOCK_KEY, String(Date.now()), { expirationTtl: 60 });
  } catch { return 0; }

  const startedMs = Date.now();
  const now = Math.floor(startedMs / 1000);
  let state = {};
  try {
    const raw = await env.LETTERS.get(BACKFILL_META_KEY);
    if (raw) state = JSON.parse(raw) || {};
  } catch { state = {}; }
  let cursor = state.cursor || undefined;
  let scanned = Number(state.scanned) || 0;
  let finished = false;

  try {
    while (true) {
      const res = await env.LETTERS.list({ prefix: 'letter:', limit: 100, cursor });
      const keys = (res && res.keys) || [];
      for (const k of keys) {
        const id = k.name.slice('letter:'.length);
        if (!/^[a-z0-9]{6,16}$/.test(id)) continue;
        if (await env.LETTERS.get('admin:meta:' + id)) continue;
        const rec = await getAdminMeta(env, id, k.metadata || null);
        if (!rec) continue;
        rec.viewCount = Number(await env.LETTERS.get('views:' + id)) || 0;
        await saveAdminMeta(env, id, rec, keepFor(rec));
        scanned++;
      }
      const nextCursor = res && res.cursor;
      if (!res || res.list_complete || !nextCursor) { finished = true; cursor = null; break; }
      cursor = nextCursor;
      if (Date.now() - startedMs > BACKFILL_BUDGET_MS) break;
    }
    const stamp = Math.floor(Date.now() / 1000);
    const saved = {
      cursor: cursor || null,
      scanned,
      done: finished,
      startedAt: state.startedAt || now,
      updatedAt: stamp,
    };
    if (finished) {
      await Promise.all([
        env.LETTERS.put('admin:booted', '1'),
        env.LETTERS.put(BACKFILL_META_KEY, JSON.stringify(saved), { expirationTtl: 7 * 86400 }),
      ]);
    } else {
      await env.LETTERS.put(BACKFILL_META_KEY, JSON.stringify(saved), { expirationTtl: 7 * 86400 });
    }
  } finally {
    try { await env.LETTERS.delete(BACKFILL_LOCK_KEY); } catch { }
  }
  return scanned;
}

async function ensureAdminBoot(env, ctx) {
  const done = await env.LETTERS.get('admin:booted');
  if (done) return false;
  if (ctx && typeof ctx.waitUntil === 'function') {
    ctx.waitUntil(runBackfill(env).catch(() => 0));
  }
  return true;
}

async function startAdminBackfill(env, ctx) {
  const now = Math.floor(Date.now() / 1000);
  await env.LETTERS.delete('admin:booted');
  await env.LETTERS.put(BACKFILL_META_KEY, JSON.stringify({
    cursor: null, scanned: 0, done: false, startedAt: now, updatedAt: now,
  }), { expirationTtl: 7 * 86400 });
  if (ctx && typeof ctx.waitUntil === 'function') {
    ctx.waitUntil(runBackfill(env).catch(() => 0));
  }
  return true;
}

/* 旧信在普通撤回 / 管理员撤回时同步状态，列表才不会过期 */
async function syncAdminRevoked(env, id, letterMeta, keepExp) {
  const rec = await getAdminMeta(env, id, letterMeta);
  if (!rec) return;
  const next = { ...rec, revoked: true, updatedAt: Math.floor(Date.now() / 1000) };
  await saveAdminMeta(env, id, next, { expiration: keepExp });
}

/* ---------- 创建 ---------- */
async function createLetter(req, env, ctx) {
  // 声明的请求体已经超过上限时不必解析 JSON，直接按过大处理
  const bodyLimit = MAX_PAYLOAD + 16384;
  const declared = Number(req.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > bodyLimit) return json({ error: 'too_large' }, 413);
  const capped = await readJsonCapped(req, bodyLimit);
  if (capped.tooLarge) return json({ error: 'too_large' }, 413);
  const body = capped.body;
  if (!body || typeof body.payload !== 'string' || !body.payload) return json({ error: 'bad_request' }, 400);

  // 先按字符数挡一次（UTF-8 的字节数只会更多），再按真实字节数算
  if (body.payload.length > MAX_PAYLOAD) return json({ error: 'too_large' }, 413);
  if (new TextEncoder().encode(body.payload).length > MAX_PAYLOAD) return json({ error: 'too_large' }, 413);

  const enc = body.enc ? 1 : 0;
  const bad = validatePayload(body.payload, enc);
  if (bad) return json({ error: bad }, 400);
  const cleanPayload = canonicalPayload(body.payload, enc);

  // 有效期只认白名单：不认识的值（包括已下线的 never）直接拒绝
  const expKey = body.expires === undefined ? '30d' : body.expires;
  if (typeof expKey !== 'string' || !Object.prototype.hasOwnProperty.call(EXPIRES, expKey)) {
    return json({ error: 'bad_expires' }, 400);
  }

  const theme = body.theme === undefined ? 'leaves' : body.theme;
  if (typeof theme !== 'string' || !THEMES.has(theme)) return json({ error: 'bad_theme' }, 400);

  let maxViews = null;
  if (body.maxViews !== undefined && body.maxViews !== null && body.maxViews !== 0) {
    const n = Number(body.maxViews);
    if (!Number.isInteger(n) || n < 1 || n > MAX_VIEWS) return json({ error: 'bad_max_views' }, 400);
    maxViews = n;
  }

  // 轻量限流：同一 IP 每小时最多创建若干封，挡一下脚本刷
  const ip = req.headers.get('cf-connecting-ip') || 'local';
  const bucket = 'rl:' + ip + ':' + new Date().toISOString().slice(0, 13);
  const limit = Number(env.RATE_LIMIT) || RATE_LIMIT;
  // 只读预检：明显超限的请求直接 429，省一次人机验证往返
  const usedBefore = Number(await env.LETTERS.get(bucket)) || 0;
  if (usedBefore + (pendingCreates.get(ip) || 0) >= limit) {
    const retry = Math.max(1, 3600 - (Math.floor(Date.now() / 1000) % 3600));
    return json({ error: 'rate_limited' }, 429, { 'retry-after': String(retry) });
  }
  // 人机验证：配置了 Turnstile 时必须先通过 siteverify，失败不占用创建额度。
  // 注意验证放在限流“读-占位”之前：中间不能再插 await，否则同 isolate 的并发会一起读到旧值。
  if (turnstileSettings(env)) {
    const tsToken = typeof body.turnstileToken === 'string' && body.turnstileToken
      ? body.turnstileToken
      : (req.headers.get('cf-turnstile-response') || '');
    const turnstile = await verifyTurnstile(env, tsToken, ip);
    if (!turnstile.ok) {
      if (turnstile.error === 'turnstile_unavailable') {
        return json({ error: 'turnstile_unavailable' }, 503, { 'retry-after': '5' });
      }
      return json({ error: turnstile.error }, 403);
    }
  }
  // 重新读一次额度后同步占位：从这里到 pendingCreates.set 之间不能有 await
  const used = Number(await env.LETTERS.get(bucket)) || 0;
  const pending = pendingCreates.get(ip) || 0;
  if (used + pending >= limit) {
    const retry = Math.max(1, 3600 - (Math.floor(Date.now() / 1000) % 3600));
    return json({ error: 'rate_limited' }, 429, { 'retry-after': String(retry) });
  }
  pendingCreates.set(ip, pending + 1);
  try {
    await env.LETTERS.put(bucket, String(used + pending + 1), { expirationTtl: 3600 * 2 });

  const now = Math.floor(Date.now() / 1000);
  const expiresAt = now + EXPIRES[expKey];
  const ownerKey = body.owner && /^[a-f0-9]{16,64}$/i.test(body.owner) ? body.owner : randomHex(24);

  const meta = {
    c: now,
    e: expiresAt,
    m: maxViews,
    x: enc,
    t: theme,
    o: await sha256hex(ownerKey),
  };

  // 没加密时顺手留一点摘要，给社交预览和 /m 页用；加密时不碰正文
  let to = '', from = '', snippet = '';
  if (!enc) {
    try {
      const d = JSON.parse(cleanPayload);
      to = String(d.to || '').slice(0, 16);
      from = String(d.from || '').slice(0, 16);
      snippet = String(d.m || '').replace(/\s+/g, ' ').slice(0, 48);
      meta.to = to;
      meta.f = from;
      meta.s = snippet;
    } catch { }
  }

  // 8 位随机 ID 碰撞概率极低，写入前还是探一下，撞了就重试
  let id = '';
  for (let i = 0; i < 5; i++) {
    const cand = randomId(8);
    if (!(await env.LETTERS.get('letter:' + cand))) { id = cand; break; }
  }
  if (!id) return json({ error: 'internal' }, 500);
  const value = await gzip(cleanPayload);
  const keep = expiresAt ? { expiration: expiresAt + KEEP_AFTER_EXPIRY } : {};
  const brief = { c: now, e: expiresAt, x: enc, t: theme, to: meta.to, f: meta.f, s: meta.s, m: maxViews };

  // 后台元数据：IP / UA 只存哈希，加密信不存任何正文相关字段
  const ua = (req.headers.get('user-agent') || '').slice(0, MAX_UA);
  const adminRec = {
    id,
    createdAt: now,
    expiresAt,
    revoked: false,
    locked: !!enc,
    theme,
    to: enc ? '' : to,
    from: enc ? '' : from,
    snippet: enc ? '' : snippet,
    viewCount: 0,
    maxViews,
    risk: 'none',
    adminNote: '',
    flaggedAt: null,
    updatedAt: now,
    lastAccessAt: null,
    ipHash: await hashShort('ip:' + ip),
    userAgentHash: await hashShort('ua:' + ua),
    createdAtIso: new Date(now * 1000).toISOString(),
    reviewedAt: null,
  };

  await Promise.all([
    env.LETTERS.put('letter:' + id, value, { metadata: meta, ...keep }),
    env.LETTERS.put('meta:' + id, JSON.stringify(brief), keep),
    saveAdminMeta(env, id, adminRec, keep),
  ]);

  const origin = new URL(req.url).origin;
  return json({
    id,
    url: origin + '/s/' + id,
    manage: origin + '/m/' + id + '#k=' + ownerKey,
    key: ownerKey,
    expiresAt,
    maxViews,
  });
  } finally {
    const left = (pendingCreates.get(ip) || 1) - 1;
    if (left > 0) pendingCreates.set(ip, left); else pendingCreates.delete(ip);
  }
}

/* ---------- 读取 ----------
   GET 只负责把信交出去，不计数：聊天软件的预览抓取、刷新、
   加密信输错密码，都不应该消耗"只看一次"的机会。 */
async function readLetter(id, req, env, ctx) {
  const got = await env.LETTERS.getWithMetadata('letter:' + id, 'arrayBuffer');
  const meta = got.metadata;
  if (!got.value || !meta) return json({ error: 'missing' }, 404);
  if (meta.r) return json({ error: 'revoked' }, 410);

  const now = Math.floor(Date.now() / 1000);
  if (meta.e && now > meta.e) return json({ error: 'expired' }, 410);

  const views = Number(await env.LETTERS.get('views:' + id)) || 0;
  if (meta.m && views >= meta.m) return json({ error: 'limit' }, 410);

  const head = { x: meta.x, t: meta.t, c: meta.c, e: meta.e, v: views, m: meta.m };
  return new Response(got.value, {
    headers: {
      'content-type': 'application/octet-stream',
      'cache-control': 'no-store',
      'x-letter-meta': encodeURIComponent(JSON.stringify(head)),
      'referrer-policy': 'no-referrer',
      'x-content-type-options': 'nosniff',
      'x-frame-options': 'SAMEORIGIN',
      'permissions-policy': 'camera=(), microphone=(), geolocation=()',
      'strict-transport-security': HSTS,
      'cross-origin-opener-policy': 'same-origin',
    },
  });
}

/* ---------- 记一次打开 ----------
   由前端在信真正展示出来之后调用，所以密码错的尝试不会计数。
   同一 IP 每分钟最多上报 30 次，防止脚本刷打开次数烧掉“只看一次”。
   KV 的读改写不是原子的：同一秒并发打开可能多记一次或少记一次，
   次数只当"大约"用；要严格计数得换 Durable Object。 */
async function openLetter(id, req, env) {
  const ip = req.headers.get('cf-connecting-ip') || 'local';
  const sec = Math.floor(Date.now() / 1000);
  const bucket = 'rl:open:' + ip + ':' + Math.floor(sec / OPEN_WINDOW);
  const hits = Number(await env.LETTERS.get(bucket)) || 0;
  if (hits >= OPEN_LIMIT) {
    return json({ error: 'rate_limited' }, 429, { 'retry-after': String(OPEN_WINDOW - (sec % OPEN_WINDOW)) });
  }
  await env.LETTERS.put(bucket, String(hits + 1), { expirationTtl: OPEN_WINDOW * 2 });

  const got = await env.LETTERS.getWithMetadata('letter:' + id, 'arrayBuffer');
  const meta = got.metadata;
  if (!got.value || !meta) return json({ error: 'missing' }, 404);
  if (meta.r) return json({ error: 'revoked' }, 410);

  const now = Math.floor(Date.now() / 1000);
  if (meta.e && now > meta.e) return json({ error: 'expired' }, 410);

  const storedViews = Number(await env.LETTERS.get('views:' + id)) || 0;
  // 必须在 await 之后再读 isolate 内的占位：并发请求同时读到旧值时，先到的那次已经占位
  const pending = pendingOpens.get(id) || 0;
  const views = storedViews + pending;
  if (meta.m && views >= meta.m) return json({ error: 'limit' }, 410);

  const next = views + 1;
  const vOpts = meta.e ? { expiration: meta.e + KEEP_AFTER_EXPIRY } : {};
  pendingOpens.set(id, pending + 1);
  try {
    await env.LETTERS.put('views:' + id, String(next), vOpts);
    // 同步后台记录与最近访问时间；不阻断主流程，失败就忽略
    try {
      await Promise.all([
        env.LETTERS.put('admin:lastAccess', String(now)),
        env.LETTERS.put('admin:lastAccessId', id),
      ]);
      const rec = await getAdminMeta(env, id, meta);
      if (rec) {
        rec.viewCount = next;
        rec.lastAccessAt = now;
        await saveAdminMeta(env, id, rec, keepFor(rec));
      }
    } catch { }
    return json({ views: next, maxViews: meta.m });
  } finally {
    const left = (pendingOpens.get(id) || 1) - 1;
    if (left > 0) pendingOpens.set(id, left); else pendingOpens.delete(id);
  }
}

/* ---------- 撤回 ---------- */
async function revokeLetter(id, req, env) {
  const body = await readJson(req);
  const key = body && String(body.key || '');
  const got = await env.LETTERS.getWithMetadata('letter:' + id, 'arrayBuffer');
  if (!got.value || !got.metadata) return json({ error: 'missing' }, 404);
  if (!(await ownerMatches(key, got.metadata.o))) return json({ error: 'forbidden' }, 403);

  const opts = { metadata: { ...got.metadata, r: 1 } };
  // 永久的信撤回后也要有个清理期限，不然会一直留在 KV 里
  const keepExp = (got.metadata.e || Math.floor(Date.now() / 1000)) + KEEP_AFTER_EXPIRY;
  opts.expiration = keepExp;
  await env.LETTERS.put('letter:' + id, got.value, opts);
  // 撤回后不再保留聊天预览摘要，避免短链预览继续露出收件人/署名/正文
  try { await env.LETTERS.delete('meta:' + id); } catch { }
  try { await syncAdminRevoked(env, id, got.metadata, keepExp); } catch { }
  return json({ ok: true });
}

/* ---------- 管理 ---------- */
async function manageLetter(id, req, env) {
  const body = await readJson(req);
  const key = body && typeof body.key === 'string' ? body.key : '';
  const got = await env.LETTERS.getWithMetadata('letter:' + id, 'arrayBuffer');
  if (!got.value || !got.metadata) return json({ error: 'missing' }, 404);
  if (!(await ownerMatches(key, got.metadata.o))) return json({ error: 'forbidden' }, 403);

  const views = Number(await env.LETTERS.get('views:' + id)) || 0;
  return json({
    id,
    createdAt: got.metadata.c,
    expiresAt: got.metadata.e,
    views,
    maxViews: got.metadata.m,
    revoked: !!got.metadata.r,
    locked: !!got.metadata.x,
  });
}

/* ---------- 管理员认证 ---------- */

/* 管理员密码支持两种格式：
   - pbkdf2-sha256$<迭代次数>$<salt b64url>$<hash b64url>（推荐，带独立 salt）
   - 旧版无盐 sha256 十六进制（保留兼容，建议用 worker/hash-admin-password.mjs 生成新格式） */
async function verifyAdminPassword(env, password) {
  const stored = env.ADMIN_PASSWORD_HASH;
  if (!stored || typeof stored !== 'string') return { configured: false, ok: false };
  const raw = stored.trim();
  const lower = raw.toLowerCase();

  if (lower.startsWith('pbkdf2-sha256$')) {
    const parts = raw.split('$');
    if (parts.length !== 4) return { configured: false, ok: false };
    const iterations = Number(parts[1]);
    if (!Number.isInteger(iterations) || iterations < 10000 || iterations > 2000000) {
      return { configured: false, ok: false };
    }
    let salt;
    try { salt = b64uToBytes(parts[2]); } catch { return { configured: false, ok: false }; }
    if (!salt.length || salt.length > 64) return { configured: false, ok: false };
    let calc;
    try {
      const key = await crypto.subtle.importKey(
        'raw', new TextEncoder().encode(String(password || '')), 'PBKDF2', false, ['deriveBits']
      );
      const bits = await crypto.subtle.deriveBits(
        { name: 'PBKDF2', salt, iterations, hash: 'SHA-256' }, key, 256
      );
      calc = bufToB64u(new Uint8Array(bits));
    } catch {
      return { configured: false, ok: false };
    }
    return { configured: true, ok: timingSafeEqual(calc, parts[3]) };
  }

  let expected = lower;
  if (expected.startsWith('sha256:')) expected = expected.slice(7);
  if (!/^[a-f0-9]{64}$/.test(expected)) return { configured: false, ok: false };
  const calc = await sha256hex(String(password || ''));
  return { configured: true, ok: timingSafeEqual(calc, expected) };
}

async function sessionKey(env) {
  const secret = (env.ADMIN_SESSION_SECRET && String(env.ADMIN_SESSION_SECRET)) ||
    (env.ADMIN_PASSWORD_HASH && String(env.ADMIN_PASSWORD_HASH)) || 'unconfigured';
  return crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode('shuxin-admin-session:' + secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
}

async function signSession(env, expTs) {
  const payload = bufToB64u(new TextEncoder().encode(JSON.stringify({ e: expTs, n: randomHex(8) })));
  const mac = await crypto.subtle.sign('HMAC', await sessionKey(env), new TextEncoder().encode(payload));
  return payload + '.' + bufToB64u(new Uint8Array(mac));
}

function decodeSessionPayload(token) {
  if (!token || typeof token !== 'string') return null;
  const dot = token.indexOf('.');
  if (dot < 1) return null;
  try {
    return JSON.parse(new TextDecoder().decode(b64uToBytes(token.slice(0, dot))));
  } catch {
    return null;
  }
}

async function verifySession(env, token) {
  if (!token || typeof token !== 'string') return false;
  const dot = token.indexOf('.');
  if (dot < 1) return false;
  const payload = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', await sessionKey(env), new TextEncoder().encode(payload)));
  if (!timingSafeEqual(sig, bufToB64u(mac))) return false;
  const obj = decodeSessionPayload(token);
  if (!obj || typeof obj.e !== 'number' || !(obj.e > Math.floor(Date.now() / 1000))) return false;
  if (typeof obj.n !== 'string' || !/^[a-f0-9]{8,32}$/.test(obj.n)) return false;
  // 退出登录时把 nonce 写入注销名单，旧 token 在自然过期前也会被拒绝
  if (await env.LETTERS.get('admin:revoked:' + obj.n)) return false;
  return true;
}

async function revokeSession(env, token) {
  const obj = decodeSessionPayload(token);
  if (!obj || typeof obj.n !== 'string' || !/^[a-f0-9]{8,32}$/.test(obj.n)) return;
  const now = Math.floor(Date.now() / 1000);
  const ttl = Math.max(1, Math.min(ADMIN_SESSION_TTL, (Number(obj.e) || now + ADMIN_SESSION_TTL) - now));
  await env.LETTERS.put('admin:revoked:' + obj.n, '1', { expirationTtl: ttl });
}

function getCookie(req, name) {
  const raw = req.headers.get('cookie') || '';
  for (const part of raw.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    if (part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return '';
}

async function isAdmin(req, env) {
  return verifySession(env, getCookie(req, ADMIN_COOKIE));
}

/* 会话 nonce 用于按会话做操作冷却（导出 / 批量）；无 nonce 时退化为 anon */
function sessionNonce(req) {
  const obj = decodeSessionPayload(getCookie(req, ADMIN_COOKIE));
  return obj && typeof obj.n === 'string' && /^[a-f0-9]{8,32}$/.test(obj.n) ? obj.n : 'anon';
}

function adminCooldownSec(env, key, fallback) {
  const raw = env && env[key];
  if (raw === undefined || raw === null || raw === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

/* 返回 0 表示放行（并记下本次时间），否则返回还需等待的秒数 */
async function adminCooldown(env, kind, nonce, sec) {
  if (!(sec > 0)) return 0;
  const key = 'admin:cd:' + kind + ':' + nonce;
  const prev = Number(await env.LETTERS.get(key)) || 0;
  const now = Date.now();
  const wait = Math.ceil((prev + sec * 1000 - now) / 1000);
  if (prev && wait > 0) return wait;
  await env.LETTERS.put(key, String(now), { expirationTtl: Math.max(1, Math.ceil(sec)) });
  return 0;
}

function adminCookie(value, maxAge, req) {
  const secure = new URL(req.url).protocol === 'https:' ? '; Secure' : '';
  return ADMIN_COOKIE + '=' + value + '; Path=/admin; HttpOnly; SameSite=Strict; Max-Age=' + maxAge + secure;
}

/* ---------- 审计日志 ----------
   写入失败自动重试一次，并返回是否成功：
   普通操作可以"先操作、后记日志"，导出与物理清理这类合规敏感操作由调用方检查返回值。 */
async function audit(env, entry) {
  const now = Date.now();
  const id = randomHex(6);
  const detail = String(entry.detail || '').slice(0, AUDIT_DETAIL_MAX);
  const rec = {
    id,
    letterId: entry.letterId || '',
    action: entry.action,
    result: entry.result || 'ok',
    admin: 'admin',
    time: Math.floor(now / 1000),
    timeIso: new Date(now).toISOString(),
    detail,
  };
  const key = 'audit:' + String(9999999999999 - now).padStart(13, '0') + ':' + id;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await env.LETTERS.put(key, JSON.stringify(rec), {
        // 列表要用的摘要字段直接放进 KV metadata，列表页不用逐条 GET 正文
        metadata: { i: rec.id, l: rec.letterId, a: rec.action, t: rec.time, r: rec.result, d: detail },
        expirationTtl: ADMIN_AUDIT_TTL,
      });
      return true;
    } catch { }
  }
  return false;
}

async function adminLogin(req, env) {
  const body = await readJson(req);
  const password = body && typeof body.password === 'string' ? body.password : '';
  const ip = req.headers.get('cf-connecting-ip') || 'local';
  const ipHash = await hashShort('ip:' + ip);
  const failKey = 'admin:fail:' + ipHash;
  const now = Math.floor(Date.now() / 1000);

  let rec = null;
  try {
    const raw = await env.LETTERS.get(failKey);
    if (raw) rec = JSON.parse(raw);
  } catch { }

  if (rec && Number(rec.n) >= ADMIN_FAIL_LIMIT && now < Number(rec.until || 0)) {
    await audit(env, { action: 'admin_login_failed', result: 'rate_limited', detail: ipHash.slice(0, 8) });
    const wait = Math.max(1, Number(rec.until) - now);
    return adminJson(
      { error: 'rate_limited', retryAfter: wait },
      429,
      { 'retry-after': String(wait) }
    );
  }
  if (now >= Number(rec && rec.until || 0)) rec = null;

  const v = await verifyAdminPassword(env, password);
  if (!v.configured) return adminJson({ error: 'admin_disabled' }, 503);

  if (!v.ok) {
    const n = (rec ? Number(rec.n) || 0 : 0) + 1;
    const until = now + ADMIN_FAIL_WINDOW;
    await env.LETTERS.put(failKey, JSON.stringify({ n, until }), { expirationTtl: ADMIN_FAIL_WINDOW });
    await audit(env, { action: 'admin_login_failed', result: 'denied', detail: ipHash.slice(0, 8) });
    return adminJson({ error: 'bad_credentials' }, 401);
  }

  if (rec) { try { await env.LETTERS.delete(failKey); } catch { } }
  const exp = now + ADMIN_SESSION_TTL;
  const token = await signSession(env, exp);
  await audit(env, { action: 'admin_login_success', result: 'ok' });
  return adminJson({ ok: true, expiresAt: exp }, 200, {
    'set-cookie': adminCookie(token, ADMIN_SESSION_TTL, req),
  });
}

/* ---------- 后台页面 ---------- */
function adminHtml(html, status, nonce) {
  return new Response(html, {
    status,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      ...ADMIN_HEADERS,
      'content-security-policy':
        "default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-" + nonce + "'; " +
        "connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
    },
  });
}

async function deliverAdminPage(req, env) {
  const nonce = bufToB64u(crypto.getRandomValues(new Uint8Array(16)));
  if (!(await isAdmin(req, env))) return adminHtml(loginPage(nonce), 401, nonce);
  return adminHtml(adminPage(nonce), 200, nonce);
}

/* ---------- 后台 API 的数据整形 ---------- */
function letterStatus(rec, views, letterMeta) {
  const now = Math.floor(Date.now() / 1000);
  if ((letterMeta && letterMeta.r) || rec.revoked) return 'revoked';
  if (rec.expiresAt && now > rec.expiresAt) return 'expired';
  if (rec.maxViews && views >= rec.maxViews) return 'limit';
  return 'normal';
}

function publicRow(rec, views) {
  return {
    id: rec.id,
    createdAt: rec.createdAt,
    createdAtIso: rec.createdAtIso,
    expiresAt: rec.expiresAt,
    encrypted: !!rec.locked,
    theme: rec.theme,
    to: rec.locked ? '' : rec.to,
    from: rec.locked ? '' : rec.from,
    snippet: rec.locked ? '' : rec.snippet,
    viewCount: views,
    maxViews: rec.maxViews,
    revoked: !!rec.revoked,
    status: letterStatus(rec, views),
    risk: rec.risk || 'none',
    adminNote: rec.adminNote || '',
    flaggedAt: rec.flaggedAt || null,
    reviewedAt: rec.reviewedAt || null,
    updatedAt: rec.updatedAt || null,
    lastAccessAt: rec.lastAccessAt || null,
  };
}

/* 列表、导出共用同一套筛选参数，保证“导出当前筛选结果”与页面所见一致 */
function parseAdminFilter(sp) {
  const enc = sp.get('encrypted') != null ? sp.get('encrypted') : (sp.get('enc') || '');
  const revRaw = String(sp.get('reviewed') || '').trim().toLowerCase();
  const reviewed = ['1', 'yes', 'true', 'reviewed'].includes(revRaw)
    ? '1'
    : (['0', 'no', 'false', 'unreviewed'].includes(revRaw) ? '0' : '');
  return {
    q: (sp.get('q') || '').trim().toLowerCase().slice(0, 64),
    to: (sp.get('to') || '').trim().toLowerCase().slice(0, 32),
    from: (sp.get('from') || '').trim().toLowerCase().slice(0, 32),
    theme: (sp.get('theme') || '').trim().slice(0, 24),
    enc: String(enc || '').slice(0, 4),
    status: (sp.get('status') || '').trim().slice(0, 24),
    risk: (sp.get('risk') || '').trim().slice(0, 24),
    reviewed,
    reviewedSince: Number(sp.get('reviewedSince')) || 0,
    reviewedUntil: Number(sp.get('reviewedUntil')) || 0,
    since: Number(sp.get('since')) || 0,
    until: Number(sp.get('until')) || 0,
  };
}

/* 把生效的筛选条件压成一行，写进导出审计；导出与列表共用 parseAdminFilter */
function describeAdminFilter(f) {
  const parts = [];
  if (f.q) parts.push('q=' + f.q);
  if (f.to) parts.push('to=' + f.to);
  if (f.from) parts.push('from=' + f.from);
  if (f.theme) parts.push('theme=' + f.theme);
  if (f.enc !== '') parts.push('enc=' + f.enc);
  if (f.status) parts.push('status=' + f.status);
  if (f.risk) parts.push('risk=' + f.risk);
  if (f.reviewed !== '') parts.push('reviewed=' + f.reviewed);
  if (f.reviewedSince) parts.push('reviewedSince=' + f.reviewedSince);
  if (f.reviewedUntil) parts.push('reviewedUntil=' + f.reviewedUntil);
  if (f.since) parts.push('since=' + f.since);
  if (f.until) parts.push('until=' + f.until);
  return parts.join('&');
}

/* 旧索引 metadata 可能没有 rv，筛选已审核时间时再读一次后台记录兜底 */
async function reviewedAtOf(env, id, m) {
  if (m.rv !== undefined && m.rv !== null) return Number(m.rv) || 0;
  const raw = await env.LETTERS.get('admin:meta:' + id);
  if (!raw) return 0;
  try { return Number(JSON.parse(raw).reviewedAt) || 0; } catch { return 0; }
}

async function adminEntryMatches(env, id, m, f, now) {
  if (f.theme && m.t !== f.theme) return false;
  if (f.enc !== '' && String(m.x || 0) !== f.enc) return false;
  if (f.risk && (m.risk || 'none') !== f.risk) return false;
  if (f.to && !String(m.to || '').toLowerCase().includes(f.to)) return false;
  if (f.from && !String(m.f || '').toLowerCase().includes(f.from)) return false;
  if (f.q) {
    const hay = [id, m.to, m.f, m.s].join(' ').toLowerCase();
    if (!hay.includes(f.q)) return false;
  }
  if (f.reviewed !== '' || f.reviewedSince || f.reviewedUntil) {
    const rv = await reviewedAtOf(env, id, m);
    if (f.reviewed === '1' && !rv) return false;
    if (f.reviewed === '0' && rv) return false;
    if (f.reviewedSince && !(rv >= f.reviewedSince)) return false;
    if (f.reviewedUntil && !(rv <= f.reviewedUntil)) return false;
  }
  if (f.since && !(Number(m.c) >= f.since)) return false;
  if (f.until && !(Number(m.c) <= f.until)) return false;
  if (f.status) {
    // 与列表/导出里的 letterStatus 保持同一优先级：撤回 > 过期 > 次数用完 > 正常
    let st;
    if (m.r) st = 'revoked';
    else if (m.e && now > m.e) st = 'expired';
    else if (m.m) {
      // 优先用索引 metadata 里的近似打开次数（打开上报会同步写回）；旧索引缺 v 才回退读键
      const v = m.v !== undefined && m.v !== null
        ? Number(m.v) || 0
        : (Number(await env.LETTERS.get('views:' + id)) || 0);
      st = v >= m.m ? 'limit' : 'normal';
    } else st = 'normal';
    if (st !== f.status) return false;
  }
  return true;
}

async function adminListLetters(env, url, ctx) {
  const indexing = await ensureAdminBoot(env, ctx);
  const sp = url.searchParams;
  const limitRaw = Number(sp.get('limit'));
  const limit = Math.min(100, Math.max(1, Number.isFinite(limitRaw) && limitRaw > 0 ? Math.floor(limitRaw) : 20));
  const f = parseAdminFilter(sp);
  const now = Math.floor(Date.now() / 1000);

  let cursorIn = sp.get('cursor') || undefined;
  let nextCursor = null;
  const collected = [];
  let pages = 0;

  // 每次只取还差的条数，cursor 才能精确停在已消费的位置，不丢不重。
  // 筛选在内存里做，条件稀疏时一页可能要多扫几段索引；最多扫 MAX_SCAN_PAGES 段，
  // 没凑满也把 nextCursor 带回去，下一次请求接着扫，不会跳过未检查的记录。
  while (collected.length < limit && pages < MAX_SCAN_PAGES) {
    const pageSize = Math.max(1, limit - collected.length);
    const res = await env.LETTERS.list({ prefix: 'admin:idx:', limit: pageSize, cursor: cursorIn });
    pages++;
    const keys = (res && res.keys) || [];
    for (const k of keys) {
      if (collected.length >= limit) break;
      const m = k.metadata || {};
      const id = m.i || k.name.split(':').pop();
      if (!id) continue;
      if (!(await adminEntryMatches(env, id, m, f, now))) continue;
      collected.push({ id, m });
    }
    // 索引已经到底（或 KV 没给游标）就明确结束，避免客户端拿旧游标原地打转
    if (!res || res.list_complete || !res.cursor) { nextCursor = null; break; }
    nextCursor = res.cursor;
    if (collected.length >= limit) break;
    cursorIn = res.cursor;
  }

  const items = await Promise.all(collected.map(async ({ id, m }) => {
    let rec = null;
    const raw = await env.LETTERS.get('admin:meta:' + id);
    if (raw) { try { rec = normalizeAdminMeta(JSON.parse(raw), id); } catch { } }
    if (!rec) {
      rec = defaultAdminMeta(id, {
        c: m.c, e: m.e, x: m.x, t: m.t, r: m.r, to: m.to, f: m.f, s: m.s, m: m.m,
      }, null);
    }
    if (m.r) rec.revoked = true;
    // 列表展示用索引里的同步值即可（详情仍读 views 键）；旧索引缺 v 时回退读键
    const views = m.v !== undefined && m.v !== null
      ? Number(m.v) || 0
      : (Number(await env.LETTERS.get('views:' + id)) || 0);
    return publicRow(rec, views);
  }));

  return adminJson({ items, nextCursor, indexing, scannedPages: pages });
}

/* ---------- 导出（JSON / CSV） ----------
   只导出元数据与后台字段，不导出正文、照片和密文；筛选条件与列表一致。
   单次最多 1000 条，超出会标 truncated。 */
function toIso(sec) {
  return sec ? new Date(Number(sec) * 1000).toISOString() : null;
}

/* 限制并发的小工具：导出时逐条 await KV 太慢，并发太高又容易打满限制 */
async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let i = 0;
  const workers = Array.from({ length: Math.min(Math.max(1, limit), items.length) }, async () => {
    while (i < items.length) {
      const idx = i++;
      out[idx] = await fn(items[idx], idx);
    }
  });
  await Promise.all(workers);
  return out;
}

function csvCell(v) {
  let s = v == null ? '' : String(v);
  // 防止 Excel 把用户内容当公式执行
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
  return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

/* 导出审计带上生效的筛选条件；条件太长放不进 detail 时写哈希并另存一条条件记录 */
async function auditExport(env, format, count, truncated, filterDesc) {
  const base = 'format=' + format + ' count=' + count + (truncated ? ' truncated=1' : '');
  let detail;
  if (!filterDesc) {
    detail = base + ' filters=none';
  } else {
    const full = base + ' filters=' + filterDesc;
    if (full.length <= AUDIT_DETAIL_MAX) {
      detail = full;
    } else {
      const hash = (await sha256hex(filterDesc)).slice(0, 16);
      try {
        await env.LETTERS.put('exportfilter:' + hash, filterDesc, { expirationTtl: ADMIN_AUDIT_TTL });
      } catch {
        return false;
      }
      detail = base + ' filter_hash=' + hash + ' filters_len=' + filterDesc.length;
    }
  }
  return audit(env, { action: 'data_exported', result: 'ok', detail });
}

async function adminExport(env, url, nonce) {
  const sp = url.searchParams;
  const format = (sp.get('format') || 'json').toLowerCase();
  if (format !== 'json' && format !== 'csv') {
    await audit(env, {
      action: 'data_exported',
      result: 'rejected',
      detail: ('bad_format=' + format.slice(0, 24)).slice(0, AUDIT_DETAIL_MAX),
    });
    return adminJson({ error: 'bad_format' }, 400);
  }
  const f = parseAdminFilter(sp);
  const filterDesc = describeAdminFilter(f);
  const now = Math.floor(Date.now() / 1000);

  // 同一会话导出冷却：避免会话泄露后短时间反复拉取元数据
  const wait = await adminCooldown(
    env, 'export', nonce || 'anon',
    adminCooldownSec(env, 'ADMIN_EXPORT_COOLDOWN', ADMIN_EXPORT_COOLDOWN)
  );
  if (wait > 0) {
    await audit(env, {
      action: 'data_exported',
      result: 'rate_limited',
      detail: ('format=' + format + ' retry_after=' + wait + ' filters=' + (filterDesc || 'none')).slice(0, AUDIT_DETAIL_MAX),
    });
    return adminJson({ error: 'rate_limited', retryAfter: wait }, 429, { 'retry-after': String(wait) });
  }

  let cursorIn;
  let pages = 0;
  let truncated = false;
  const entries = [];
  while (entries.length < EXPORT_MAX && pages < 50) {
    const res = await env.LETTERS.list({ prefix: 'admin:idx:', limit: 1000, cursor: cursorIn });
    pages++;
    const keys = (res && res.keys) || [];
    for (const k of keys) {
      if (entries.length >= EXPORT_MAX) { truncated = true; break; }
      const m = k.metadata || {};
      const id = m.i || k.name.split(':').pop();
      if (!id) continue;
      if (!(await adminEntryMatches(env, id, m, f, now))) continue;
      entries.push({ id, m });
    }
    if (entries.length >= EXPORT_MAX) { if (!res.list_complete) truncated = true; break; }
    if (!res || res.list_complete || !res.cursor) break;
    cursorIn = res.cursor;
  }

  const rows = await mapLimit(entries, 10, async ({ id, m }) => {
    let rec = null;
    const raw = await env.LETTERS.get('admin:meta:' + id);
    if (raw) { try { rec = normalizeAdminMeta(JSON.parse(raw), id); } catch { } }
    if (!rec) rec = defaultAdminMeta(id, m, null);
    if (m.r) rec.revoked = true;
    const views = m.v !== undefined && m.v !== null
      ? Number(m.v) || 0
      : (Number(await env.LETTERS.get('views:' + id)) || 0);
    const r = publicRow(rec, views);
    return {
      id: r.id,
      createdAt: toIso(r.createdAt),
      expiresAt: toIso(r.expiresAt),
      status: r.status,
      encrypted: r.encrypted,
      theme: r.theme,
      to: r.to,
      from: r.from,
      snippet: r.snippet,
      viewCount: r.viewCount,
      maxViews: r.maxViews,
      risk: r.risk,
      adminNote: r.adminNote,
      flaggedAt: toIso(r.flaggedAt),
      reviewedAt: toIso(r.reviewedAt),
      lastAccessAt: toIso(r.lastAccessAt),
      updatedAt: toIso(r.updatedAt),
      revoked: r.revoked,
    };
  });

  const exportAudited = await auditExport(env, format, rows.length, truncated, filterDesc);
  if (!exportAudited) return adminJson({ error: 'audit_failed' }, 500);

  const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  if (format === 'json') {
    const body = JSON.stringify({ exportedAt: new Date().toISOString(), count: rows.length, truncated, items: rows }, null, 2);
    return new Response(body, {
      status: 200,
      headers: {
        ...ADMIN_HEADERS,
        'content-type': 'application/json; charset=utf-8',
        'content-disposition': 'attachment; filename="shuxin-letters-' + stamp + '.json"',
      },
    });
  }
  const cols = ['id', 'createdAt', 'expiresAt', 'status', 'encrypted', 'theme', 'to', 'from', 'snippet',
    'viewCount', 'maxViews', 'risk', 'adminNote', 'flaggedAt', 'reviewedAt', 'lastAccessAt', 'updatedAt', 'revoked'];
  const lines = [cols.join(',')];
  for (const row of rows) lines.push(cols.map(c => csvCell(row[c])).join(','));
  return new Response('\ufeff' + lines.join('\r\n') + '\r\n', {
    status: 200,
    headers: {
      ...ADMIN_HEADERS,
      'content-type': 'text/csv; charset=utf-8',
      'content-disposition': 'attachment; filename="shuxin-letters-' + stamp + '.csv"',
    },
  });
}

async function adminGetLetter(id, env) {
  const got = await env.LETTERS.getWithMetadata('letter:' + id, 'arrayBuffer');
  if (!got.value || !got.metadata) return adminJson({ error: 'not_found' }, 404);
  const rec = (await getAdminMeta(env, id, got.metadata)) || defaultAdminMeta(id, got.metadata, null);
  if (got.metadata.r) rec.revoked = true;
  const views = Number(await env.LETTERS.get('views:' + id)) || 0;
  const row = publicRow(rec, views);

  await audit(env, { letterId: id, action: 'letter_viewed', result: 'ok' });

  const detail = {
    ...row,
    ipHash: rec.ipHash || null,
    userAgentHash: rec.userAgentHash || null,
  };

  if (rec.locked || got.metadata.x) {
    // 加密信：服务端只有密文，没有密码也没有密钥，不做任何解密尝试
    return adminJson({
      ...detail,
      encrypted: true,
      to: '',
      from: '',
      snippet: '',
      body: null,
      hasCiphertext: true,
      hasPhoto: false,
      photoUrl: null,
      message: '信件已加密，服务端无法查看正文',
    });
  }

  let body = '';
  let payload = null;
  try {
    const text = await gunzipText(got.value);
    payload = JSON.parse(text);
    if (payload && typeof payload.m === 'string') body = payload.m;
  } catch { payload = null; }

  const hasPhoto = !!(payload && typeof payload.p === 'string' && payload.p);
  return adminJson({
    ...detail,
    encrypted: false,
    body,
    to: payload && typeof payload.to === 'string' ? payload.to : row.to,
    from: payload && typeof payload.from === 'string' ? payload.from : row.from,
    hasPhoto,
    // 照片不放进详情 JSON，避免大 base64 把详情接口和页面拖重；前端按需请求独立接口
    photoUrl: hasPhoto ? '/admin/api/letters/' + id + '/photo' : null,
  });
}

/* 后台按需取照片：独立接口返回二进制，不暴露给未登录用户，也不对加密信提供解密 */
async function adminLetterPhoto(id, env) {
  const got = await env.LETTERS.getWithMetadata('letter:' + id, 'arrayBuffer');
  if (!got.value || !got.metadata) return adminJson({ error: 'not_found' }, 404);
  if (got.metadata.x) return adminJson({ error: 'encrypted' }, 404);
  let payload = null;
  try { payload = JSON.parse(await gunzipText(got.value)); } catch { }
  const p = payload && typeof payload.p === 'string' ? payload.p : '';
  const m = /^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/]+={0,2})$/.exec(p);
  if (!m) return adminJson({ error: 'no_photo' }, 404);
  let bytes;
  try { bytes = b64ToBytes(m[2]); } catch { return adminJson({ error: 'no_photo' }, 404); }
  const ext = m[1] === 'jpeg' ? 'jpg' : m[1];
  return new Response(bytes, {
    status: 200,
    headers: {
      ...ADMIN_HEADERS,
      'content-type': 'image/' + m[1],
      'content-disposition': 'inline; filename="photo.' + ext + '"',
    },
  });
}

async function adminFlagLetter(id, req, env) {
  const body = await readJson(req);
  const risk = body && body.risk;
  if (typeof risk !== 'string' || !RISK_LEVELS.has(risk)) return adminJson({ error: 'bad_risk' }, 400);
  const got = await env.LETTERS.getWithMetadata('letter:' + id, 'arrayBuffer');
  if (!got.value || !got.metadata) return adminJson({ error: 'not_found' }, 404);
  const rec = await getAdminMeta(env, id, got.metadata);
  if (!rec) return adminJson({ error: 'not_found' }, 404);
  const prev = rec.risk || 'none';
  const now = Math.floor(Date.now() / 1000);
  const next = {
    ...rec,
    id,
    revoked: rec.revoked || !!got.metadata.r,
    risk,
    flaggedAt: risk === 'none' ? null : (rec.flaggedAt || now),
    updatedAt: now,
  };
  await saveAdminMeta(env, id, next, keepFor(next));
  await audit(env, {
    letterId: id,
    action: risk === 'none' ? 'risk_changed' : 'letter_flagged',
    result: 'ok',
    detail: prev + ' -> ' + risk,
  });
  return adminJson({ ok: true, id, risk, flaggedAt: next.flaggedAt });
}

async function adminNoteLetter(id, req, env) {
  const body = await readJson(req);
  const note = body && body.note;
  if (typeof note !== 'string' || note.length > MAX_NOTE) return adminJson({ error: 'bad_note' }, 400);
  const rawMode = body && body.mode;
  if (rawMode !== undefined && rawMode !== 'append' && rawMode !== 'replace') {
    return adminJson({ error: 'bad_mode' }, 400);
  }
  const mode = rawMode === 'replace' ? 'replace' : 'append';
  const got = await env.LETTERS.getWithMetadata('letter:' + id, 'arrayBuffer');
  if (!got.value || !got.metadata) return adminJson({ error: 'not_found' }, 404);
  const rec = await getAdminMeta(env, id, got.metadata);
  if (!rec) return adminJson({ error: 'not_found' }, 404);
  const text = note.trim();
  if (mode === 'append' && !text) return adminJson({ error: 'bad_note' }, 400);
  const prev = rec.adminNote || '';
  const merged = mode === 'replace' ? text : (prev ? prev + '\n' + text : text);
  // 与批量备注保持一致：合并后超长整条拒绝，不悄悄裁掉原备注
  if (merged.length > MAX_NOTE) return adminJson({ error: 'note_too_long' }, 400);
  const now = Math.floor(Date.now() / 1000);
  const next = {
    ...rec,
    id,
    revoked: rec.revoked || !!got.metadata.r,
    adminNote: merged,
    updatedAt: now,
  };
  await saveAdminMeta(env, id, next, keepFor(next));
  await audit(env, {
    letterId: id,
    action: 'note_added',
    result: 'ok',
    detail: (mode === 'replace' ? 'replace ' : '') + text.slice(0, 120),
  });
  return adminJson({ ok: true, id, adminNote: merged, mode });
}

async function adminReviewLetter(id, req, env) {
  const body = await readJson(req);
  const reviewed = !body || body.reviewed !== false;
  const got = await env.LETTERS.getWithMetadata('letter:' + id, 'arrayBuffer');
  if (!got.value || !got.metadata) return adminJson({ error: 'not_found' }, 404);
  const rec = await getAdminMeta(env, id, got.metadata);
  if (!rec) return adminJson({ error: 'not_found' }, 404);
  const now = Math.floor(Date.now() / 1000);
  const next = {
    ...rec,
    id,
    revoked: rec.revoked || !!got.metadata.r,
    reviewedAt: reviewed ? now : null,
    updatedAt: now,
  };
  await saveAdminMeta(env, id, next, keepFor(next));
  await audit(env, { letterId: id, action: 'letter_reviewed', result: 'ok', detail: reviewed ? 'reviewed' : 'unreviewed' });
  return adminJson({ ok: true, id, reviewedAt: next.reviewedAt });
}

async function adminRevokeLetter(id, env) {
  const got = await env.LETTERS.getWithMetadata('letter:' + id, 'arrayBuffer');
  if (!got.value || !got.metadata) {
    await audit(env, { letterId: id, action: 'letter_revoked_by_admin', result: 'not_found' });
    return adminJson({ error: 'not_found' }, 404);
  }
  const now = Math.floor(Date.now() / 1000);
  const keepExp = (got.metadata.e || now) + KEEP_AFTER_EXPIRY;
  if (!got.metadata.r) {
    await env.LETTERS.put('letter:' + id, got.value, {
      metadata: { ...got.metadata, r: 1 },
      expiration: keepExp,
    });
  }
  try { await env.LETTERS.delete('meta:' + id); } catch { }
  const rec = await getAdminMeta(env, id, got.metadata);
  if (rec) {
    const next = { ...rec, id, revoked: true, updatedAt: now };
    await saveAdminMeta(env, id, next, { expiration: keepExp });
  }
  await audit(env, {
    letterId: id,
    action: 'letter_revoked_by_admin',
    result: 'ok',
    detail: got.metadata.x ? 'encrypted' : 'plain',
  });
  return adminJson({ ok: true, id });
}

/* 物理清理：连同后台记录、打开次数、列表索引一起删掉，只留审计日志。
   审计写失败时不执行删除，返回 audit_failed，避免"删了却没留下记录"。 */
async function deleteIndexKeysById(env, id) {
  let cursorIn;
  for (let pages = 0; pages < 50; pages++) {
    const res = await env.LETTERS.list({ prefix: 'admin:idx:', cursor: cursorIn });
    const keys = (res && res.keys) || [];
    for (const k of keys) {
      if (k.name.endsWith(':' + id)) await env.LETTERS.delete(k.name).catch(() => { });
    }
    if (!res || res.list_complete || !res.cursor) break;
    cursorIn = res.cursor;
  }
}

async function purgeLetterRecord(env, id, detail) {
  const got = await env.LETTERS.getWithMetadata('letter:' + id, 'arrayBuffer');
  const recRaw = await env.LETTERS.get('admin:meta:' + id);
  if (!got.value && !recRaw) return 'not_found';
  let recMeta = null;
  if (recRaw) { try { recMeta = JSON.parse(recRaw); } catch { } }
  let createdAt = got.metadata && got.metadata.c;
  if (!createdAt && recMeta) createdAt = Number(recMeta.createdAt) || 0;

  const logged = await audit(env, { letterId: id, action: 'letter_purged', result: 'ok', detail });
  if (!logged) return 'audit_failed';

  const keys = ['letter:' + id, 'meta:' + id, 'views:' + id, 'admin:meta:' + id];
  if (createdAt) keys.push(indexKey(createdAt, id));
  await Promise.all(keys.map(k => env.LETTERS.delete(k).catch(() => { })));
  // 旧信两处都缺 createdAt 时算不出索引 key，按前缀扫描并匹配末尾 ID 兜底
  if (!createdAt) await deleteIndexKeysById(env, id).catch(() => { });

  // 被清理的恰好是最近打开的信：把全局最近访问标记一起清掉，统计页不残留旧时间
  try {
    const last = Number(await env.LETTERS.get('admin:lastAccess')) || 0;
    const lastId = await env.LETTERS.get('admin:lastAccessId') || '';
    const recLast = recMeta && Number(recMeta.lastAccessAt) || 0;
    if ((lastId && lastId === id) || (last && recLast && last === recLast)) {
      await env.LETTERS.delete('admin:lastAccess');
      await env.LETTERS.delete('admin:lastAccessId');
    }
  } catch { }
  return 'ok';
}

async function adminPurgeLetter(id, env) {
  const result = await purgeLetterRecord(env, id, 'single');
  if (result === 'not_found') return adminJson({ error: 'not_found' }, 404);
  if (result === 'audit_failed') return adminJson({ error: 'audit_failed' }, 500);
  return adminJson({ ok: true, id });
}

/* 批量操作：逐条执行、逐条写审计，最后再补一条 batch_completed 汇总。
   单次最多 100 封，任何一条失败都不影响其他条，结果逐项返回。 */
const BATCH_ACTIONS = new Set(['flag', 'note', 'review', 'revoke', 'purge']);

async function adminBatch(req, env, nonce) {
  const body = await readJson(req);
  const reject = async (error, detail) => {
    await audit(env, {
      action: 'batch_completed',
      result: 'rejected',
      detail: ('rejected=' + error + ' ' + String(detail || '')).slice(0, AUDIT_DETAIL_MAX),
    });
    return adminJson({ error }, 400);
  };
  if (!body || typeof body !== 'object') return reject('bad_request', 'body');
  const action = body.action;
  const rawAction = typeof action === 'string' ? action.slice(0, 24) : '';
  if (typeof action !== 'string' || !BATCH_ACTIONS.has(action)) return reject('bad_action', 'action=' + rawAction);
  if (!Array.isArray(body.ids)) return reject('bad_ids', 'action=' + action);
  const ids = [...new Set(body.ids.map(x => (typeof x === 'string' ? x.trim() : '')))].filter(Boolean);
  if (!ids.length || ids.length > MAX_BATCH) return reject('bad_ids', 'action=' + action + ' count=' + ids.length);
  if (ids.some(id => !/^[a-z0-9]{6,16}$/.test(id))) return reject('bad_ids', 'action=' + action + ' invalid_id');

  let risk = null;
  let note = '';
  let reviewed = true;
  if (action === 'flag') {
    risk = body.risk;
    if (typeof risk !== 'string' || !RISK_LEVELS.has(risk)) return reject('bad_risk', 'action=flag');
  } else if (action === 'note') {
    if (typeof body.note !== 'string' || !body.note.trim() || body.note.length > MAX_NOTE) {
      return reject('bad_note', 'action=note');
    }
    note = body.note.trim();
  } else if (action === 'review') {
    reviewed = body.reviewed !== false;
  }

  // 同一会话批量操作短冷却，避免重复提交或误触造成的连点
  const wait = await adminCooldown(
    env, 'batch', nonce || 'anon',
    adminCooldownSec(env, 'ADMIN_BATCH_COOLDOWN', ADMIN_BATCH_COOLDOWN)
  );
  if (wait > 0) {
    await audit(env, {
      action: 'batch_completed',
      result: 'rate_limited',
      detail: ('action=' + action + ' ids=' + ids.length + ' retry_after=' + wait).slice(0, AUDIT_DETAIL_MAX),
    });
    return adminJson({ error: 'rate_limited', retryAfter: wait }, 429, { 'retry-after': String(wait) });
  }

  const batchId = randomHex(4);
  const now = Math.floor(Date.now() / 1000);
  const results = [];

  for (let index = 0; index < ids.length; index++) {
    const id = ids[index];
    const tag = 'batch=' + batchId + ' ' + (index + 1) + '/' + ids.length;
    try {
      if (action === 'purge') {
        const done = await purgeLetterRecord(env, id, tag);
        results.push(done === 'ok' ? { id, ok: true } : { id, ok: false, error: done });
        continue;
      }
      const got = await env.LETTERS.getWithMetadata('letter:' + id, 'arrayBuffer');
      if (!got.value || !got.metadata) {
        if (action === 'revoke') {
          await audit(env, { letterId: id, action: 'letter_revoked_by_admin', result: 'not_found', detail: tag });
        }
        results.push({ id, ok: false, error: 'not_found' });
        continue;
      }
      const rec = await getAdminMeta(env, id, got.metadata);
      if (!rec) {
        results.push({ id, ok: false, error: 'not_found' });
        continue;
      }
      if (action === 'flag') {
        const prev = rec.risk || 'none';
        const next = {
          ...rec, id,
          revoked: rec.revoked || !!got.metadata.r,
          risk,
          flaggedAt: risk === 'none' ? null : (rec.flaggedAt || now),
          updatedAt: now,
        };
        await saveAdminMeta(env, id, next, keepFor(next));
        const logged = await audit(env, {
          letterId: id,
          action: risk === 'none' ? 'risk_changed' : 'letter_flagged',
          result: 'ok',
          detail: tag + ' ' + prev + '->' + risk,
        });
        if (!logged) { results.push({ id, ok: false, error: 'audit_failed' }); continue; }
      } else if (action === 'note') {
        const prev = rec.adminNote || '';
        const merged = prev ? prev + '\n' + note : note;
        // 合并后超长时整条拒绝，宁可这次不加，也不悄悄裁掉旧备注
        if (merged.length > MAX_NOTE) {
          await audit(env, { letterId: id, action: 'note_added', result: 'note_too_long', detail: tag + ' rejected' });
          results.push({ id, ok: false, error: 'note_too_long' });
          continue;
        }
        const next = {
          ...rec, id,
          revoked: rec.revoked || !!got.metadata.r,
          adminNote: merged,
          updatedAt: now,
        };
        await saveAdminMeta(env, id, next, keepFor(next));
        const logged = await audit(env, { letterId: id, action: 'note_added', result: 'ok', detail: tag + ' ' + note.slice(0, 96) });
        if (!logged) { results.push({ id, ok: false, error: 'audit_failed' }); continue; }
      } else if (action === 'review') {
        const next = {
          ...rec, id,
          revoked: rec.revoked || !!got.metadata.r,
          reviewedAt: reviewed ? now : null,
          updatedAt: now,
        };
        await saveAdminMeta(env, id, next, keepFor(next));
        const logged = await audit(env, {
          letterId: id,
          action: 'letter_reviewed',
          result: 'ok',
          detail: tag + ' ' + (reviewed ? 'reviewed' : 'unreviewed'),
        });
        if (!logged) { results.push({ id, ok: false, error: 'audit_failed' }); continue; }
      } else {
        const keepExp = (got.metadata.e || now) + KEEP_AFTER_EXPIRY;
        if (!got.metadata.r) {
          await env.LETTERS.put('letter:' + id, got.value, {
            metadata: { ...got.metadata, r: 1 },
            expiration: keepExp,
          });
        }
        try { await env.LETTERS.delete('meta:' + id); } catch { }
        const next = { ...rec, id, revoked: true, updatedAt: now };
        await saveAdminMeta(env, id, next, { expiration: keepExp });
        const logged = await audit(env, {
          letterId: id,
          action: 'letter_revoked_by_admin',
          result: 'ok',
          detail: tag + ' ' + (got.metadata.x ? 'encrypted' : 'plain'),
        });
        if (!logged) { results.push({ id, ok: false, error: 'audit_failed' }); continue; }
      }
      results.push({ id, ok: true });
    } catch {
      results.push({ id, ok: false, error: 'internal' });
    }
  }

  const okCount = results.filter(r => r.ok).length;
  const failCount = results.length - okCount;
  await audit(env, {
    action: 'batch_completed',
    result: failCount ? 'partial' : 'ok',
    detail: action + ' ok=' + okCount + ' fail=' + failCount + ' total=' + results.length + ' batch=' + batchId,
  });
  return adminJson({ ok: true, action, batchId, okCount, failCount, results });
}

async function adminAuditList(env, url) {
  const sp = url.searchParams;
  const limitRaw = Number(sp.get('limit'));
  const limit = Math.min(100, Math.max(1, Number.isFinite(limitRaw) && limitRaw > 0 ? Math.floor(limitRaw) : 50));
  const letterId = (sp.get('letterId') || '').trim().slice(0, 32);
  const action = (sp.get('action') || '').trim().slice(0, 40);
  let cursorIn = sp.get('cursor') || undefined;
  let nextCursor = null;
  const rows = [];
  let pages = 0;

  while (rows.length < limit && pages < 10) {
    const pageSize = Math.max(1, limit - rows.length);
    const res = await env.LETTERS.list({ prefix: 'audit:', limit: pageSize, cursor: cursorIn });
    pages++;
    const keys = (res && res.keys) || [];
    if (!keys.length) break;
    for (const k of keys) {
      if (rows.length >= limit) break;
      const m = k.metadata || {};
      if (letterId && m.l !== letterId) continue;
      if (action && m.a !== action) continue;
      // 新格式 metadata 已带全部展示字段，不用再读一遍 value
      if (m.i && m.a && m.t) {
        rows.push({
          id: m.i,
          letterId: m.l || '',
          action: m.a,
          result: m.r || 'ok',
          admin: 'admin',
          time: m.t,
          timeIso: new Date(Number(m.t) * 1000).toISOString(),
          detail: m.d || '',
        });
        continue;
      }
      const raw = await env.LETTERS.get(k.name);
      if (!raw) continue;
      try { rows.push(JSON.parse(raw)); } catch { }
    }
    if (res.list_complete) { nextCursor = null; break; }
    nextCursor = res.cursor || null;
    if (rows.length >= limit) break;
    cursorIn = res.cursor;
    if (!cursorIn) break;
  }
  return adminJson({ items: rows, nextCursor });
}

async function adminStats(env, ctx) {
  const indexing = await ensureAdminBoot(env, ctx);
  let cursorIn;
  let pages = 0;
  let total = 0, plain = 0, encrypted = 0, revoked = 0, expired = 0, highRisk = 0, latestCreated = 0;
  let reviewed = 0, unreviewed = 0, encryptedUnreviewed = 0, purgeable = 0;
  const nowSec = Math.floor(Date.now() / 1000);
  while (pages < 50) {
    const res = await env.LETTERS.list({ prefix: 'admin:idx:', limit: 1000, cursor: cursorIn });
    pages++;
    const keys = (res && res.keys) || [];
    for (const k of keys) {
      const m = k.metadata || {};
      total++;
      if (m.x) encrypted++; else plain++;
      if (m.r) revoked++;
      else if (m.e && nowSec > Number(m.e)) expired++;
      // 过期已超过 30 天保留窗口却仍留在索引里的“过期残片”，正常会被 KV TTL 清掉
      if (m.e && Number(m.e) + KEEP_AFTER_EXPIRY < nowSec) purgeable++;
      if (m.risk === 'high') highRisk++;
      if (Number(m.rv) > 0) reviewed++;
      else {
        unreviewed++;
        if (m.x) encryptedUnreviewed++;
      }
      if (Number(m.c) > latestCreated) latestCreated = Number(m.c);
    }
    if (!res || res.list_complete) break;
    cursorIn = res.cursor;
    if (!cursorIn) break;
  }
  const last = Number(await env.LETTERS.get('admin:lastAccess')) || null;
  return adminJson({
    total,
    plain,
    encrypted,
    revoked,
    expired,
    highRisk,
    reviewed,
    unreviewed,
    encryptedUnreviewed,
    latestCreated: latestCreated || null,
    latestAccessed: last,
    purgeable,
    viewsApproximate: true,
    indexing,
  });
}

async function handleAdminApi(req, env, url, ctx) {
  const p = url.pathname;
  let m;

  if (p === '/admin/api/login' && req.method === 'POST') return adminLogin(req, env);

  const authed = await isAdmin(req, env);
  if (!authed) return adminJson({ error: 'unauthorized' }, 401);

  if (p === '/admin/api/session' && req.method === 'GET') {
    return adminJson({ ok: true, sessionTtl: ADMIN_SESSION_TTL });
  }
  if (p === '/admin/api/logout' && req.method === 'POST') {
    try { await revokeSession(env, getCookie(req, ADMIN_COOKIE)); } catch { }
    await audit(env, { action: 'admin_logout', result: 'ok' });
    return adminJson({ ok: true }, 200, { 'set-cookie': adminCookie('', 0, req) });
  }
  if (p === '/admin/api/stats' && req.method === 'GET') return adminStats(env, ctx);
  if (p === '/admin/api/letters' && req.method === 'GET') return adminListLetters(env, url, ctx);
  if (p === '/admin/api/audit' && req.method === 'GET') return adminAuditList(env, url);
  if (p === '/admin/api/export' && req.method === 'GET') return adminExport(env, url, sessionNonce(req));
  if (p === '/admin/api/batch' && req.method === 'POST') return adminBatch(req, env, sessionNonce(req));
  if (p === '/admin/api/backfill' && req.method === 'GET') {
    return adminJson(await backfillStatus(env));
  }
  if (p === '/admin/api/backfill' && req.method === 'POST') {
    await startAdminBackfill(env, ctx);
    return adminJson({ ok: true, started: true, indexing: true });
  }

  m = p.match(/^\/admin\/api\/letters\/([a-z0-9]{6,16})\/photo\/?$/);
  if (m) {
    if (req.method !== 'GET') return adminJson({ error: 'method_not_allowed' }, 405);
    return adminLetterPhoto(m[1], env);
  }
  m = p.match(/^\/admin\/api\/letters\/([a-z0-9]{6,16})\/?$/);
  if (m) {
    if (req.method !== 'GET') return adminJson({ error: 'method_not_allowed' }, 405);
    return adminGetLetter(m[1], env);
  }
  m = p.match(/^\/admin\/api\/letters\/([a-z0-9]{6,16})\/flag\/?$/);
  if (m) {
    if (req.method !== 'POST') return adminJson({ error: 'method_not_allowed' }, 405);
    return adminFlagLetter(m[1], req, env);
  }
  m = p.match(/^\/admin\/api\/letters\/([a-z0-9]{6,16})\/note\/?$/);
  if (m) {
    if (req.method !== 'POST') return adminJson({ error: 'method_not_allowed' }, 405);
    return adminNoteLetter(m[1], req, env);
  }
  m = p.match(/^\/admin\/api\/letters\/([a-z0-9]{6,16})\/review\/?$/);
  if (m) {
    if (req.method !== 'POST') return adminJson({ error: 'method_not_allowed' }, 405);
    return adminReviewLetter(m[1], req, env);
  }
  m = p.match(/^\/admin\/api\/letters\/([a-z0-9]{6,16})\/revoke\/?$/);
  if (m) {
    if (req.method !== 'POST') return adminJson({ error: 'method_not_allowed' }, 405);
    return adminRevokeLetter(m[1], env);
  }
  m = p.match(/^\/admin\/api\/letters\/([a-z0-9]{6,16})\/purge\/?$/);
  if (m) {
    if (req.method !== 'POST') return adminJson({ error: 'method_not_allowed' }, 405);
    return adminPurgeLetter(m[1], env);
  }

  return adminJson({ error: 'not_found' }, 404);
}

/* ---------- /s/:id 页面 ---------- */
async function letterPage(id, url, env, req) {
  // 不要带上条件请求头，否则可能拿到 304 空正文
  const res = await env.ASSETS.fetch(new URL('/index.html', url));
  let html = await res.text();

  const meta = await metaOf(env, id);
  let title = '见信如树';
  let desc = '写一封信，把它撕开、种下，长成一棵树，再把链接寄出去。';

  // 已撤回、已过期或次数用完的信不再生成带署名/摘要的聊天预览
  const now = Math.floor(Date.now() / 1000);
  let dead = false;
  if (meta) {
    if (meta.r || (meta.e && now > meta.e)) dead = true;
    else if (meta.m) {
      const v = Number(await env.LETTERS.get('views:' + id)) || 0;
      if (v >= meta.m) dead = true;
    }
  }
  if (dead) {
    title = '这封信现在打不开了 · 见信如树';
    desc = '链接可能已经过期、被撤回，或者打开次数已经用完。';
  } else if (meta) {
    if (meta.x) {
      title = '一封上了锁的信';
      desc = '有人给你留了一封信，输入密码才能打开。';
    } else {
      const who = meta.f ? meta.f + '写给你的信' : (meta.to ? '写给' + meta.to + '的信' : '有人写给你一封信');
      title = who + ' · 见信如树';
      desc = meta.s ? meta.s : '打开看看，这封信长成了一棵树。';
    }
  }

  const ogUrl = url.origin + '/s/' + id;
  // 短链在 /s/ 下，页面里的相对路径（style.css、js/app.js、sw.js）要先钉回根目录
  html = html.replace('<head>', '<head>\n<base href="/" />');
  html = html
    .replace(/<title>[\s\S]*?<\/title>/, '<title>' + esc(title) + '</title>')
    .replace(/(<meta name="description" content=")[^"]*(")/, '$1' + esc(desc) + '$2')
    .replace(/(<meta property="og:title" content=")[^"]*(")/, '$1' + esc(title) + '$2')
    .replace(/(<meta property="og:description" content=")[^"]*(")/, '$1' + esc(desc) + '$2')
    .replace(/(<meta property="og:url" content=")[^"]*(")/, '$1' + esc(ogUrl) + '$2')
    .replace(/(<meta name="twitter:title" content=")[^"]*(")/, '$1' + esc(title) + '$2')
    .replace(/(<meta name="twitter:description" content=")[^"]*(")/, '$1' + esc(desc) + '$2')
    .replace(/(<link rel="canonical" href=")[^"]*(")/, '$1' + esc(ogUrl) + '$2');

  return new Response(html, {
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'referrer-policy': 'no-referrer',
      'x-content-type-options': 'nosniff',
      'x-frame-options': 'SAMEORIGIN',
      'permissions-policy': 'camera=(), microphone=(), geolocation=()',
      'x-robots-tag': 'noindex, nofollow',
      'strict-transport-security': HSTS,
      'cross-origin-opener-policy': 'same-origin',
      'content-security-policy': PUBLIC_CSP,
    },
  });
}

/* ---------- /m/:id 管理页 ---------- */
function managePage(id) {
  const html = `<!doctype html><html lang="zh-CN"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="light">
<meta name="robots" content="noindex">
<title>管理这封信 · 见信如树</title>
<style>
  :root{--ink:#26282c;--soft:rgba(38,40,44,.62)}
  body{margin:0;min-height:100vh;display:grid;place-items:center;background:#e6e7e9;color:var(--ink);
       font:13px/1.7 "Fusion Pixel","Songti SC",serif}
  .box{width:min(88vw,360px);padding:28px 24px;border-radius:20px;background:rgba(255,255,255,.82);
       box-shadow:0 20px 50px rgba(24,26,30,.12)}
  h1{margin:0 0 14px;font-size:15px;font-weight:400;letter-spacing:.16em}
  dl{display:grid;grid-template-columns:auto 1fr;gap:6px 14px;margin:0 0 18px}
  dt{color:var(--soft)}
  dd{margin:0}
  button{width:100%;height:42px;border:0;border-radius:21px;font:inherit;color:#fff;
         background:rgba(38,40,44,.86);cursor:pointer}
  button[disabled]{opacity:.4;cursor:default}
  .ghost{background:rgba(255,255,255,.7);color:var(--ink);box-shadow:inset 0 0 0 1px rgba(38,40,44,.16);margin-top:10px}
  .msg{margin-top:12px;font-size:12px;color:var(--soft);min-height:1em}
</style></head><body>
<div class="box">
  <h1>管理这封信</h1>
  <dl>
    <dt>创建</dt><dd id="c">—</dd>
    <dt>状态</dt><dd id="s">—</dd>
    <dt>过期</dt><dd id="e">—</dd>
    <dt>打开次数</dt><dd id="v">—</dd>
    <dt>次数说明</dt><dd>近似值，用于"只看一次"</dd>
  </dl>
  <button id="revoke" disabled>撤回这封信</button>
  <button class="ghost" id="back">回到首页</button>
  <p class="msg" id="msg" role="status"></p>
</div>
<script src="/js/manage.js?v=38"></script>
</body></html>`;
  return new Response(html, {
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'x-robots-tag': 'noindex',
      'referrer-policy': 'no-referrer',
      'x-content-type-options': 'nosniff',
      'x-frame-options': 'SAMEORIGIN',
      'permissions-policy': 'camera=(), microphone=(), geolocation=()',
      'strict-transport-security': HSTS,
      'cross-origin-opener-policy': 'same-origin',
      'content-security-policy': PUBLIC_CSP,
    },
  });
}

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    const p = url.pathname;

    /* ----- 管理员后台 ----- */
    if (p === '/admin' || p === '/admin/') {
      if (req.method !== 'GET' && req.method !== 'HEAD') return adminJson({ error: 'method_not_allowed' }, 405);
      try {
        return await deliverAdminPage(req, env);
      } catch {
        return new Response('服务暂时不可用', { status: 500, headers: { ...ADMIN_HEADERS, 'content-type': 'text/plain; charset=utf-8' } });
      }
    }
    if (p === '/admin/api' || p.startsWith('/admin/api/')) {
      try {
        return await handleAdminApi(req, env, url, ctx);
      } catch {
        // 不泄露栈信息、KV key 结构或内部细节
        return adminJson({ error: 'internal' }, 500);
      }
    }
    if (p.startsWith('/admin/')) {
      return new Response('Not Found', { status: 404, headers: { ...ADMIN_HEADERS, 'content-type': 'text/plain; charset=utf-8' } });
    }

    if (p === '/privacy' || p === '/privacy/') {
      if (req.method !== 'GET' && req.method !== 'HEAD') return methodNotAllowed();
      const res = await env.ASSETS.fetch(new URL('/privacy.html', url));
      const h = new Headers(res.headers);
      h.set('content-type', 'text/html; charset=utf-8');
      h.set('cache-control', 'public, max-age=300');
      h.set('content-security-policy', PUBLIC_CSP);
      h.set('referrer-policy', 'no-referrer');
      h.set('x-content-type-options', 'nosniff');
      h.set('x-frame-options', 'SAMEORIGIN');
      h.set('permissions-policy', 'camera=(), microphone=(), geolocation=()');
      h.set('strict-transport-security', HSTS);
      h.set('cross-origin-opener-policy', 'same-origin');
      return new Response(res.body, { status: res.status, headers: h });
    }

    /* ----- 公开接口 ----- */
    const allowOnly = allow => json({ error: 'method_not_allowed' }, 405, { allow });
    if (p === '/api/config') {
      if (req.method !== 'GET' && req.method !== 'HEAD') return allowOnly('GET, HEAD');
      const conf = turnstileSettings(env);
      return json({ turnstile: conf ? { siteKey: conf.siteKey } : null });
    }
    if (p === '/api/letters') {
      if (req.method === 'POST') return createLetter(req, env, ctx);
      return allowOnly('POST');
    }

    let m = p.match(/^\/api\/letters\/([a-z0-9]{6,16})\/?$/);
    if (m) {
      if (req.method !== 'GET') return allowOnly('GET');
      return readLetter(m[1], req, env, ctx);
    }

    m = p.match(/^\/api\/letters\/([a-z0-9]{6,16})\/opened\/?$/);
    if (m) {
      if (req.method !== 'POST') return allowOnly('POST');
      return openLetter(m[1], req, env);
    }

    m = p.match(/^\/api\/letters\/([a-z0-9]{6,16})\/revoke\/?$/);
    if (m) {
      if (req.method !== 'POST') return allowOnly('POST');
      return revokeLetter(m[1], req, env);
    }

    m = p.match(/^\/api\/letters\/([a-z0-9]{6,16})\/manage\/?$/);
    if (m) {
      if (req.method !== 'POST') return allowOnly('POST');
      return manageLetter(m[1], req, env);
    }

    m = p.match(/^\/s\/([a-z0-9]{6,16})\/?$/);
    if (m) {
      if (req.method !== 'GET' && req.method !== 'HEAD') return methodNotAllowed();
      return letterPage(m[1], url, env, req);
    }

    m = p.match(/^\/m\/([a-z0-9]{6,16})\/?$/);
    if (m) {
      if (req.method !== 'GET' && req.method !== 'HEAD') return methodNotAllowed();
      return managePage(m[1]);
    }

    if (p.startsWith('/api/')) return json({ error: 'not_found' }, 404);

    // 静态资源也套一层安全头；cache-control 等原有头保持不动
    const res = await env.ASSETS.fetch(req);
    const h = new Headers(res.headers);
    h.set('referrer-policy', 'no-referrer');
    h.set('x-content-type-options', 'nosniff');
    h.set('x-frame-options', 'SAMEORIGIN');
    h.set('permissions-policy', 'camera=(), microphone=(), geolocation=()');
    h.set('strict-transport-security', HSTS);
    h.set('cross-origin-opener-policy', 'same-origin');
    h.set('content-security-policy', PUBLIC_CSP);
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers: h });
  },
};
