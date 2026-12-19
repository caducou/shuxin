#!/usr/bin/env node
/* 发版版本门禁：改了前端静态资源却没提升版本号时阻止合并/发布。
   用法：node worker/version-gate.mjs --base <git ref 或 commit>
   - 受影响文件：public/index.html、public/style.css、public/privacy.html、public/manifest.webmanifest、
     public/js/*、public/sw.js
   - 要求：public/index.html 里的 ?v=N 严格大于基准提交；public/sw.js 的 CACHE 版本也严格大于基准提交
   基准缺失（首次提交 / 浅克隆取不到）时跳过并提示，不让门禁误杀。 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const bi = args.indexOf('--base');
const base = bi >= 0 ? args[bi + 1] : (process.env.BASE_REF || process.env.GITHUB_BASE_REF || 'HEAD~1');

function git(argv, opts = {}) {
  return execFileSync('git', argv, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], ...opts });
}
function appVerOf(text) {
  const m = /style\.css\?v=(\d+)/.exec(text || '');
  return m ? Number(m[1]) : 0;
}
function swVerOf(text) {
  const m = /const CACHE = 'shuxin-v(\d+)'/.exec(text || '');
  return m ? Number(m[1]) : 0;
}

let baseRef = base || 'HEAD~1';
try {
  if (!baseRef || /^0+$/.test(baseRef)) throw new Error('no base');
  git(['cat-file', '-e', baseRef + '^{commit}']);
} catch {
  console.log('版本门禁：找不到基准提交 ' + baseRef + '，跳过（浅克隆或首次提交）。');
  process.exit(0);
}

const curHtml = readFileSync(join(root, 'public/index.html'), 'utf8');
const curSw = readFileSync(join(root, 'public/sw.js'), 'utf8');
let changed = [];
try {
  changed = git(['diff', '--name-only', baseRef + '...HEAD']).split(/\r?\n/).filter(Boolean);
} catch {
  try { changed = git(['diff', '--name-only', baseRef, 'HEAD']).split(/\r?\n/).filter(Boolean); }
  catch { changed = []; }
}
const watched = f => /^public\/(index\.html|style\.css|privacy\.html|manifest\.webmanifest|sw\.js|js\/)/.test(f) ||
  /^public\/fonts\//.test(f);
const touched = changed.filter(watched);
if (!touched.length) {
  console.log('版本门禁：本次未改动前端静态资源，无需提升版本。');
  process.exit(0);
}

let baseHtml = '', baseSw = '';
try { baseHtml = git(['show', baseRef + ':public/index.html']); } catch { /* ignore */ }
try { baseSw = git(['show', baseRef + ':public/sw.js']); } catch { /* ignore */ }
const curApp = appVerOf(curHtml), baseApp = appVerOf(baseHtml);
const curSwV = swVerOf(curSw), baseSwV = swVerOf(baseSw);
const problems = [];
if (!(curApp > baseApp)) problems.push(`前端版本号未提升：基准 ?v=${baseApp}，当前 ?v=${curApp}（请同步提升 index.html / app.js 内 import / worker 管理页脚本版本）`);
if (!(curSwV > baseSwV)) problems.push(`SW 缓存版本未提升：基准 shuxin-v${baseSwV}，当前 shuxin-v${curSwV}`);
if (problems.length) {
  console.error('版本门禁未通过：');
  for (const p of problems) console.error(' - ' + p);
  console.error('改动文件：' + touched.slice(0, 12).join(', ') + (touched.length > 12 ? ' 等' : ''));
  process.exit(1);
}
console.log(`版本门禁通过：前端 v${baseApp} → v${curApp}，SW shuxin-v${baseSwV} → shuxin-v${curSwV}`);
