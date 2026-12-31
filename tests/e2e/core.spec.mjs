/* 核心运行时流程（Playwright）：
   首页启动、主题/写信/字数（emoji 按码点计）、创建→短链→阅读、限次交付消费、隐私页。
   需要本地 wrangler dev（playwright.config.mjs 会自动拉起）。 */
import { test, expect } from '@playwright/test';
import { readFileSync } from 'node:fs';

const payload = JSON.stringify({
  v: 1, t: 'leaves', to: '小满', from: '阿树', m: '海边的夕阳落在你肩上。', p: '',
});

test('首页可启动、切换主题并写信，emoji 按码点计数', async ({ page }) => {
  await page.goto('/');
  await expect(page.locator('html')).toHaveAttribute('data-booted', '1');
  await expect(page.locator('#app')).toHaveAttribute('data-ready', '1');
  await expect(page.locator('.wordmark-name')).toHaveText('见信如树');
  // 切主题后 aria-pressed 跟随
  await page.locator('.swatch[data-theme="snow"]').click();
  await expect(page.locator('.swatch[data-theme="snow"]')).toHaveAttribute('aria-pressed', 'true');
  // 翻到写信面
  await page.locator('#flipBtn').click();
  await expect(page.locator('#letter')).toBeEditable();
  await page.locator('#letter').fill('😀'.repeat(300));
  await expect(page.locator('#letterCount')).toHaveText('300/300');
  await expect(page.locator('#letter')).toHaveValue('😀'.repeat(300));
  // 超出 300 码点的输入应被拦截
  await page.locator('#letter').press('End');
  await page.keyboard.type('啊');
  await expect(page.locator('#letterCount')).toHaveText('300/300');
});

test('360px 窄屏下 300 个 emoji 与 300 个中文都保留，不因纸面放不下被回滚', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 740 });
  await page.goto('/');
  await expect(page.locator('#app')).toHaveAttribute('data-ready', '1');
  await page.locator('#flipBtn').click();
  await expect(page.locator('#letter')).toBeEditable();

  const emoji = '😀'.repeat(300);
  await page.locator('#letter').fill(emoji);
  await expect(page.locator('#letterCount')).toHaveText('300/300');
  await expect(page.locator('#letter')).toHaveValue(emoji);
  // 若字体度量导致纸面确实放不下，应启用纸面内滚动而不是清空内容
  const over = await page.locator('#letter').evaluate(el => el.scrollHeight > el.clientHeight + 1);
  if (over) await expect(page.locator('#letter')).toHaveClass(/is-scroll/);

  const zh = '树'.repeat(300);
  await page.locator('#letter').fill(zh);
  await expect(page.locator('#letterCount')).toHaveText('300/300');
  await expect(page.locator('#letter')).toHaveValue(zh);
});

test('短链创建后可阅读，限次信在交付时原子消费', async ({ request, page }) => {
  const made = await request.post('/api/letters', {
    data: { payload, enc: 0, expires: '30d', theme: 'leaves', maxViews: 1 },
  });
  expect(made.status()).toBe(200);
  const data = await made.json();
  expect(data.id).toBeTruthy();

  // 第一次交付成功
  const first = await request.get('/api/letters/' + data.id);
  expect(first.status()).toBe(200);
  const head = JSON.parse(decodeURIComponent(first.headers()['x-letter-meta']));
  expect(head.v).toBe(1);
  // 第二次直接 API 读取应 410（无法靠反复 GET 绕过）
  const second = await request.get('/api/letters/' + data.id);
  expect(second.status()).toBe(410);

  // 打开页面时已用完，应显示中性提示而不是正文
  await page.goto('/s/' + data.id);
  await expect(page.locator('#broken')).toBeVisible();
});

test('新信打开页面会展示树与信纸，隐私页不含密码宣传', async ({ request, page }) => {
  const made = await request.post('/api/letters', {
    data: { payload, enc: 0, expires: '30d', theme: 'leaves' },
  });
  const data = await made.json();
  await page.goto('/s/' + data.id);
  await expect(page.locator('#letter')).toHaveValue('海边的夕阳落在你肩上。', { timeout: 15000 });
  await page.goto('/privacy');
  const body = await page.locator('body').innerText();
  expect(body).toContain('隐私说明');
  expect(body).not.toMatch(/密码|密文|上锁/);
});

test('首页分享前风险提示与更新条就位，tree.js 不阻塞首屏', async ({ page }) => {
  await page.goto('/');
  await expect(page.locator('html')).toHaveAttribute('data-booted', '1');
  await expect(page.locator('#shareRisk')).toContainText('链接就是钥匙');
  await expect(page.locator('#updateBar')).toBeHidden();
  await expect(page.locator('link[rel="modulepreload"][href*="tree.js"]')).toHaveCount(0);
});

test('健康检查返回当前前端版本', async ({ request }) => {
  const res = await request.get('/api/health');
  expect(res.status()).toBe(200);
  const j = await res.json();
  expect(j.ok).toBe(true);
  expect(j.kv).toBe(true);
  const html = readFileSync(new URL('../../public/index.html', import.meta.url), 'utf8');
  expect(String(j.version)).toBe(/(?:style\.css|app\.js)\?v=(\d+)/.exec(html)[1]);
});
