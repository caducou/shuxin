#!/usr/bin/env node
/* 线上持续健康检查（GitHub Actions 定时或本地手动运行）：
   - GET /api/health 超时/非 200/kv=false/counters 降级/版本与仓库不一致
   - GET /api/config 版本一致性
   - 可选：配置 MONITOR_TOKEN（只读健康令牌，优先）或 MONITOR_ADMIN_USERNAME / MONITOR_ADMIN_PASSWORD
     （专用的只读 viewer 账号），检查 /admin/api/health 的 DO 可达性、metadata 预算、索引截断/扩容、
     清理队列积压、错误突增与 Turnstile 配置（不再使用真管理员密码）
   用法：node worker/monitor.mjs [baseUrl]，默认取 MONITOR_URL 或 https://caducous.indevs.in */
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const base = (process.argv[2] || process.env.MONITOR_URL || 'https://caducous.indevs.in').replace(/\/+$/, '');
const html = readFileSync(join(root, 'public/index.html'), 'utf8');
const localVersion = (/(?:style\.css|js\/app\.js)\?v=(\d+)/.exec(html) || [])[1] || '';
const monitorToken = process.env.MONITOR_TOKEN || '';
const adminPassword = process.env.MONITOR_ADMIN_PASSWORD || '';
const adminUsername = process.env.MONITOR_ADMIN_USERNAME || '';
const failures = [];
const notes = [];
const ok = (cond, passMsg, failMsg) => { if (cond) notes.push('ok ' + passMsg); else failures.push(failMsg); };

async function request(path, opts = {}, ms = 10000) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), ms);
  try {
    const res = await fetch(base + path, { ...opts, signal: ac.signal, redirect: 'follow' });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* ignore */ }
    return { res, text, json };
  } finally { clearTimeout(timer); }
}

async function main() {
  try {
    const h = await request('/api/health');
    ok(h.res.status === 200 && h.json && h.json.ok === true && h.json.kv === true,
      'GET /api/health 200 且 KV 可读', `/api/health 异常：HTTP ${h.res.status} ${h.text.slice(0, 200)}`);
    ok(String((h.json && h.json.version) || '') === localVersion,
      '/api/health 版本一致 v' + localVersion,
      `/api/health 版本不一致：线上 ${h.json && h.json.version}，仓库 ${localVersion}`);
    ok(!h.json || typeof h.json.counters === 'boolean',
      '健康接口返回 counters 状态', '/api/health 缺少 counters 字段');
    if (h.json && h.json.counters === false) {
      failures.push('/api/health 上报 counters=false：Durable Object 计数绑定缺失或降级');
    }

    const cfg = await request('/api/config');
    ok(cfg.res.status === 200 && cfg.json && String(cfg.json.version) === localVersion,
      '/api/config 版本一致', `/api/config 异常或版本不一致：${cfg.res.status} ${cfg.text.slice(0, 160)}`);
    if (cfg.json && cfg.json.counters === false) failures.push('/api/config 上报 counters=false');

    const home = await request('/');
    ok(home.res.status === 200 && home.text.includes('见信如树'), '首页可访问', `首页异常：HTTP ${home.res.status}`);
  } catch (err) {
    failures.push('公开健康检查请求失败/超时：' + (err && err.message));
  }

  const checkAdminHealth = body => {
    const issues = Array.isArray(body.issues) ? body.issues : [];
    ok(issues.length === 0 && body.status === 'ok',
      '后台运行健康 status=ok 且无告警',
      `后台运行健康异常：status=${body.status || '未知'}；` +
        issues.map(i => `[${i.level}] ${i.code}: ${i.message}`).join('；'));
    for (const i of issues) notes.push(`issue [${i.level}] ${i.code}: ${i.message}`);
  };

  if (monitorToken) {
    try {
      const ah = await request('/admin/api/health', { headers: { authorization: 'Bearer ' + monitorToken } }, 12000);
      if (ah.res.status !== 200) {
        failures.push(`监控令牌校验失败：HTTP ${ah.res.status} ${ah.text.slice(0, 160)}（请核对 Worker Secret 与 GitHub Secret 的 MONITOR_TOKEN 是否一致）`);
      } else {
        checkAdminHealth(ah.json || {});
      }
    } catch (err) {
      failures.push('后台健康检查请求失败/超时：' + (err && err.message));
    }
  } else if (adminPassword) {
    try {
      const loginBody = adminUsername ? { username: adminUsername, password: adminPassword } : { password: adminPassword };
      const login = await request('/admin/api/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(loginBody),
      }, 12000);
      const setCookies = typeof login.res.headers.getSetCookie === 'function'
        ? login.res.headers.getSetCookie()
        : [login.res.headers.get('set-cookie') || ''];
      const cookie = setCookies.map(x => String(x).split(';')[0]).filter(Boolean).join('; ');
      if (login.res.status !== 200 || !cookie) {
        failures.push(`后台登录失败：HTTP ${login.res.status} ${login.text.slice(0, 160)}`);
      } else {
        const ah = await request('/admin/api/health', { headers: { cookie } }, 12000);
        if (ah.res.status !== 200) {
          failures.push(`后台运行健康请求失败：HTTP ${ah.res.status} ${ah.text.slice(0, 160)}`);
        } else {
          checkAdminHealth(ah.json || {});
        }
      }
    } catch (err) {
      failures.push('后台健康检查请求失败/超时：' + (err && err.message));
    }
  } else {
    notes.push('skip 未配置 MONITOR_TOKEN 或专用的 MONITOR_ADMIN_USERNAME / MONITOR_ADMIN_PASSWORD，跳过后台运行健康检查');
  }

  const summary = `见信如树监控 ${base}（仓库 v${localVersion}）\n` + notes.map(n => '  ' + n).join('\n') +
    (failures.length ? '\n失败：\n' + failures.map(f => '  - ' + f).join('\n') : '\n全部检查通过');
  console.log(summary);
  if (process.env.GITHUB_STEP_SUMMARY) {
    try { writeFileSync(process.env.GITHUB_STEP_SUMMARY, summary + '\n', { flag: 'a' }); } catch { /* ignore */ }
  }
  if (failures.length) {
    console.error('\n监控失败：' + failures.length + ' 项');
    process.exit(1);
  }
}

await main();
