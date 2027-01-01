/* 见信如树 — 本机「我的信件盒」
   用 IndexedDB 保存最近生成信件的管理入口（信件 ID、主题、收件人/署名、时间、次数、
   管理链接），只存在当前浏览器本机，不同步服务器、不上传。
   管理链接含撤回密钥；正文与照片不写进这里（仍按服务端有效期保存）。
   清理浏览器数据或换设备会丢失这些记录，所以需要用户另行导出备份。

   纯函数（校验/合并/备份解析）单独导出，Node 单测可直接导入验证；
   IndexedDB 只在真正调用 letterBox.* 时才打开，模块顶层不碰 window。 */

const DB_NAME = 'shuxin-box';
const DB_VERSION = 1;
const STORE = 'letters';
const MAX_RECORDS = 500;
const THEME_IDS = new Set(['leaves', 'petals', 'ginkgo', 'maple', 'snow', 'wave', 'custom']);
const ID_RE = /^[a-z0-9]{6,16}$/;
const KEY_RE = /^[A-Za-z0-9_-]{8,256}$/;
const VIEW_OPTS = new Set([0, 1, 3, 5]);

function cleanText(v, max) {
  if (typeof v !== 'string') return '';
  const out = [];
  for (const ch of v) {
    const code = ch.codePointAt(0);
    if (code >= 0x20 && code !== 0x7f) out.push(ch);
  }
  return out.slice(0, max).join('').trim();
}

/* 从简历里取撤回密钥；管理链接格式：<origin>/m/<id>#k=<key> */
export function manageKeyOf(manage) {
  if (typeof manage !== 'string') return '';
  const i = manage.indexOf('#k=');
  if (i < 0) return '';
  const key = manage.slice(i + 3);
  return KEY_RE.test(key) ? key : '';
}

/* 允许的管理站点：当前页面来源与 canonical 声明的站点（本地 wrangler dev 生成的四
   管理链接指向正式域名，所以两者都认） */
function allowedHosts() {
  const list = [];
  try {
    if (typeof location !== 'undefined' && location.origin && location.origin !== 'null') {
      const h = location.hostname || new URL(location.origin).hostname;
      if (h && !list.includes(h)) list.push(h);
    }
  } catch { /* ignore */ }
  try {
    if (typeof document !== 'undefined' && typeof location !== 'undefined' && location.href) {
      const link = document.querySelector('link[rel="canonical"]');
      if (link && link.href) {
        const h = new URL(link.href, location.href).hostname;
        if (h && !list.includes(h)) list.push(h);
      }
    }
  } catch { /* ignore */ }
  return list;
}

/* 校验并规范化管理链接：必须指向本信件的 /m/<id> 且只带 #k=<key> 片段 */
export function normalizeManage(id, manage) {
  if (!ID_RE.test(String(id || ''))) return '';
  if (typeof manage !== 'string') return '';
  const s = manage.trim();
  if (!s || s.length > 320) return '';
  let path = s;
  let base = 'https://box.invalid';
  if (!s.startsWith('/m/')) {
    let u;
    try { u = new URL(s); } catch { return ''; }
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return '';
    if (u.search) return '';
    // 管理链接只认当前站点（或其 canonical 站点）的主机名，防止导入的备份指向别的站点；
    // 本地 wrangler dev 生成的链接是 http://<正式域名>/m/…，所以按主机名比较、不锁协议
    const here = allowedHosts();
    if (here.length && !here.includes(u.hostname)) return '';
    base = u.origin;
    path = u.pathname + u.hash;
  }
  const hashAt = path.indexOf('#');
  if (hashAt < 0) return '';
  const pathname = path.slice(0, hashAt);
  const hash = path.slice(hashAt);
  if (pathname !== '/m/' + id) return '';
  if (hash.slice(0, 3) !== '#k=') return '';
  const key = hash.slice(3);
  if (!KEY_RE.test(key)) return '';
  // 相对链接补上站点 origin（导入旧备份时也接受相对管理路径；Node 单测无 location 时保持相对）
  if (base === 'https://box.invalid') {
    return (typeof location !== 'undefined' && location.origin ? location.origin : '') + pathname + hash;
  }
  return base + pathname + hash;
}

/* 规范化为可入库的记录；无法通过校验返回 null。字段白名单化，不保留未知字段 */
export function sanitizeBoxRecord(raw, nowSec = Math.floor(Date.now() / 1000)) {
  if (!raw || typeof raw !== 'object') return null;
  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  if (!ID_RE.test(id)) return null;
  const manage = normalizeManage(id, raw.manage);
  if (!manage) return null;
  const num = (v, fb, min = 0) => {
    const n = Number(v);
    if (!Number.isFinite(n)) return fb;
    return Math.max(min, Math.floor(n));
  };
  const createdAt = num(raw.createdAt, 0);
  const expiresAt = num(raw.expiresAt, 0);
  const savedAt = num(raw.savedAt, createdAt || nowSec);
  const maxViewsRaw = Number(raw.maxViews);
  const maxViews = VIEW_OPTS.has(maxViewsRaw) ? maxViewsRaw : 0;
  return {
    id,
    theme: THEME_IDS.has(raw.theme) ? raw.theme : 'leaves',
    to: cleanText(raw.to, 14),
    from: cleanText(raw.from, 14),
    createdAt,
    expiresAt,
    maxViews,
    locked: raw.locked === true,
    manage,
    savedAt,
    revokedAt: num(raw.revokedAt, 0),
  };
}

/* 状态由本机记录推导：已撤回 > 已过期 > 可管理。
   打开次数是否用完只有服务端知道，这里按配置提示「限 N 次」，不臆测已用完。 */
export function boxStatus(rec, nowSec = Math.floor(Date.now() / 1000)) {
  if (!rec) return 'active';
  if (rec.revokedAt) return 'revoked';
  if (rec.expiresAt && rec.expiresAt <= nowSec) return 'expired';
  return 'active';
}

/* 备份导出：只含管理所需字段，永远不含正文/照片/密码 */
export function buildBoxBackup(records, nowSec = Math.floor(Date.now() / 1000)) {
  const letters = [];
  for (const raw of Array.isArray(records) ? records : []) {
    const rec = sanitizeBoxRecord(raw, nowSec);
    if (rec) letters.push(rec);
  }
  return JSON.stringify({ app: 'shuxin-box', v: 1, exportedAt: nowSec, letters }, null, 2);
}

/* 备份导入解析：严格校验格式与每条记录；返回 { ok, letters, skipped, error } */
export function parseBoxImport(text) {
  let obj;
  try { obj = JSON.parse(String(text || '')); } catch { return { ok: false, error: 'bad_json', letters: [], skipped: 0 }; }
  if (!obj || typeof obj !== 'object' || obj.app !== 'shuxin-box' || obj.v !== 1 || !Array.isArray(obj.letters)) {
    return { ok: false, error: 'bad_format', letters: [], skipped: 0 };
  }
  if (obj.letters.length > 1000) return { ok: false, error: 'too_many', letters: [], skipped: obj.letters.length };
  const letters = [];
  let skipped = 0;
  for (const raw of obj.letters) {
    const rec = sanitizeBoxRecord(raw);
    if (rec) letters.push(rec); else skipped++;
  }
  return { ok: true, error: '', letters, skipped };
}

/* 合并导入记录与现有记录：按 id 合并，保留较新的保存时间与已撤回标记 */
export function mergeBoxRecords(existing, incoming) {
  const map = new Map();
  for (const raw of Array.isArray(existing) ? existing : []) {
    const rec = sanitizeBoxRecord(raw);
    if (rec) map.set(rec.id, rec);
  }
  let added = 0;
  let updated = 0;
  for (const raw of Array.isArray(incoming) ? incoming : []) {
    const rec = sanitizeBoxRecord(raw);
    if (!rec) continue;
    const cur = map.get(rec.id);
    if (!cur) { map.set(rec.id, rec); added++; continue; }
    const newer = rec.savedAt >= cur.savedAt ? rec : cur;
    const merged = { ...newer, revokedAt: Math.max(cur.revokedAt || 0, rec.revokedAt || 0) };
    map.set(rec.id, merged);
    updated++;
  }
  const records = [...map.values()].sort((a, b) => b.savedAt - a.savedAt || (a.id < b.id ? 1 : -1));
  return { records, added, updated };
}

/* ---------- IndexedDB 封装 ---------- */
let dbPromise = null;

function openBoxDb() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const idb = globalThis.indexedDB;
    if (!idb) { reject(new Error('no_idb')); return; }
    let req;
    try { req = idb.open(DB_NAME, DB_VERSION); } catch (err) { reject(err); return; }
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) {
        const st = db.createObjectStore(STORE, { keyPath: 'id' });
        st.createIndex('savedAt', 'savedAt');
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('idb_open'));
    req.onblocked = () => reject(new Error('idb_blocked'));
  }).catch(err => { dbPromise = null; throw err; });
  return dbPromise;
}

function idbRequest(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('idb_req'));
  });
}

function txDone(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error('idb_tx'));
    tx.onabort = () => reject(tx.error || new Error('idb_abort'));
  });
}

async function withStore(mode, fn) {
  const db = await openBoxDb();
  const tx = db.transaction(STORE, mode);
  const done = txDone(tx);
  let result;
  try { result = await fn(tx.objectStore(STORE)); }
  catch (err) { try { tx.abort(); } catch { /* ignore */ } throw err; }
  await done;
  return result;
}

/* 在同一个读写事务里批量删除/写入，避免跨 await 导致事务提前提交 */
async function writeBatch(ops) {
  await withStore('readwrite', store => {
    const reqs = [];
    for (const op of ops) {
      if (op.type === 'put') reqs.push(idbRequest(store.put(op.record)));
      else if (op.type === 'delete') reqs.push(idbRequest(store.delete(op.id)));
      else if (op.type === 'clear') reqs.push(idbRequest(store.clear()));
    }
    return Promise.all(reqs);
  });
}

function normalizeList(rows) {
  const out = [];
  for (const row of Array.isArray(rows) ? rows : []) {
    const rec = sanitizeBoxRecord(row);
    if (rec) out.push(rec);
  }
  out.sort((a, b) => b.savedAt - a.savedAt || (a.id < b.id ? 1 : -1));
  return out;
}

export const letterBox = {
  async available() {
    try { await openBoxDb(); return true; } catch { return false; }
  },
  async list() {
    const rows = await withStore('readonly', store => idbRequest(store.getAll()));
    return normalizeList(rows);
  },
  async put(record) {
    const rec = sanitizeBoxRecord(record);
    if (!rec) throw new Error('bad_record');
    const list = await letterBox.list();
    const ops = [{ type: 'put', record: rec }];
    // 控制总条数：超出上限时丢弃最旧的记录（已撤回/已过期优先被挤掉）
    if (!list.some(r => r.id === rec.id) && list.length >= MAX_RECORDS) {
      const active = r => boxStatus(r) === 'active';
      const drop = list.slice().sort((a, b) => (active(a) ? 1 : 0) - (active(b) ? 1 : 0) || a.savedAt - b.savedAt);
      for (const d of drop.slice(0, list.length - MAX_RECORDS + 1)) ops.push({ type: 'delete', id: d.id });
    }
    await writeBatch(ops);
    return rec;
  },
  async update(id, patch) {
    const cur = (await letterBox.list()).find(r => r.id === id);
    if (!cur) return null;
    const next = sanitizeBoxRecord({ ...cur, ...patch, id: cur.id, manage: cur.manage });
    if (!next) return null;
    await writeBatch([{ type: 'put', record: next }]);
    return next;
  },
  async remove(id) {
    await writeBatch([{ type: 'delete', id }]);
  },
  async clear() {
    await writeBatch([{ type: 'clear' }]);
  },
  /* 清理已撤回与已过期的记录，返回删除条数 */
  async prune(nowSec = Math.floor(Date.now() / 1000)) {
    const list = await letterBox.list();
    const gone = list.filter(r => boxStatus(r, nowSec) !== 'active');
    if (gone.length) await writeBatch(gone.map(r => ({ type: 'delete', id: r.id })));
    return gone.length;
  },
  /* 合并导入备份文本，返回 { added, updated, skipped } 或抛出带 code 的错误 */
  async importText(text) {
    const parsed = parseBoxImport(text);
    if (!parsed.ok) {
      const err = new Error(parsed.error);
      err.code = parsed.error;
      throw err;
    }
    const current = await letterBox.list();
    const { records, added, updated } = mergeBoxRecords(current, parsed.letters);
    if (records.length) await writeBatch(records.map(record => ({ type: 'put', record })));
    return { added, updated, skipped: parsed.skipped };
  },
};
