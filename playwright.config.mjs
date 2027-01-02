import { defineConfig, devices } from '@playwright/test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const externalBase = process.env.E2E_BASE_URL;
// 每次本地/CI 运行使用独立的临时持久化目录，避免上一次运行留下的限流/数据影响本轮；
// 结束后由 global-teardown 删除，异常退出留下的目录在下一次运行时按 24 小时清理。
const stateRoot = externalBase
  ? ''
  : (process.env.SHUXIN_E2E_STATE_DIR || mkdtempSync(join(tmpdir(), 'shuxin-e2e-')));
if (stateRoot) process.env.SHUXIN_E2E_STATE_DIR = stateRoot;

function persistFlag(sub) {
  return stateRoot ? ` --persist-to "${join(stateRoot, sub)}"` : '';
}

export default defineConfig({
  testDir: './tests/e2e',
  timeout: 60000,
  expect: { timeout: 12000 },
  fullyParallel: false,
  workers: 1,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [['github'], ['list']] : 'line',
  globalTeardown: externalBase ? undefined : './tests/e2e/global-teardown.mjs',
  use: {
    baseURL: externalBase || 'http://127.0.0.1:8787',
    trace: 'retain-on-failure',
    reducedMotion: 'reduce',
  },
  projects: [
    { name: 'mobile-chromium', use: { ...devices['Pixel 5'] } },
    {
      name: 'desktop-chromium',
      testMatch: /visual\.spec\.mjs/,
      use: { ...devices['Desktop Chrome'], viewport: { width: 1280, height: 900 } },
    },
  ],
  webServer: externalBase ? undefined : [
    {
      command: 'node tests/e2e/turnstile-mock.mjs',
      url: 'http://127.0.0.1:8788/health',
      reuseExistingServer: !process.env.CI,
      timeout: 15000,
    },
    {
      // 本地测试放开建信与漫游发帖限流（生产默认每 IP 每小时 15 封 / 5 棵、漫游全站每日 100 棵），
      // 整轮 E2E 会在同一 IP 连续创建几十封信，限流只影响本地测试实例
      command: `npx wrangler dev --port 8787 --ip 127.0.0.1${persistFlag('main')} --var RATE_LIMIT:200 --var ROAM_RATE_LIMIT:200 --var ROAM_GLOBAL_DAILY_LIMIT:1000`,
      url: 'http://127.0.0.1:8787/api/health',
      reuseExistingServer: !process.env.CI,
      timeout: 90000,
    },
    {
      // 第二个本地 Worker 打开 Turnstile，siteverify 指向 8788 的本地模拟服务
      command: `npx wrangler dev --port 8789 --ip 127.0.0.1${persistFlag('turnstile')} --var TURNSTILE_SITE_KEY:test-site-key --var TURNSTILE_SECRET:test-secret --var TURNSTILE_VERIFY_URL:http://127.0.0.1:8788/siteverify`,
      url: 'http://127.0.0.1:8789/api/health',
      reuseExistingServer: !process.env.CI,
      timeout: 90000,
    },
  ],
});
