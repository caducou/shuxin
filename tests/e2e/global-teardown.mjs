import { rmSync, readdirSync, statSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/* 清掉本轮的临时 KV 持久化目录；同时清理 24 小时前异常退出留下的 shuxin-e2e-* 目录。 */
export default async function globalTeardown() {
  const dir = process.env.SHUXIN_E2E_STATE_DIR;
  if (dir && existsSync(dir)) {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
  try {
    const cutoff = Date.now() - 86400000;
    for (const name of readdirSync(tmpdir())) {
      if (!name.startsWith('shuxin-e2e-')) continue;
      const p = join(tmpdir(), name);
      try {
        if (statSync(p).isDirectory() && statSync(p).mtimeMs < cutoff) {
          rmSync(p, { recursive: true, force: true });
        }
      } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
}
