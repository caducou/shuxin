import { defineConfig, devices } from '@playwright/test';

const externalBase = process.env.E2E_BASE_URL;

export default defineConfig({
  testDir: './tests/e2e',
  timeout: 60000,
  expect: { timeout: 12000 },
  fullyParallel: false,
  workers: 1,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [['github'], ['list']] : 'line',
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
      command: 'npx wrangler dev --port 8787 --ip 127.0.0.1',
      url: 'http://127.0.0.1:8787/api/health',
      reuseExistingServer: !process.env.CI,
      timeout: 90000,
    },
    {
      // 第二个本地 Worker 打开 Turnstile，siteverify 指向 8788 的本地模拟服务
      command: 'npx wrangler dev --port 8789 --ip 127.0.0.1 --persist-to .wrangler/e2e-turnstile --var TURNSTILE_SITE_KEY:test-site-key --var TURNSTILE_SECRET:test-secret --var TURNSTILE_VERIFY_URL:http://127.0.0.1:8788/siteverify',
      url: 'http://127.0.0.1:8789/api/health',
      reuseExistingServer: !process.env.CI,
      timeout: 90000,
    },
  ],
});
