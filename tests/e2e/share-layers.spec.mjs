/* 分享面板两层结构：第一层只放高频动作（复制链接 / 系统分享 / 二维码），
   有效期、次数、密码、撤回与管理入口收进「更多设置」；手机端是贴底满宽的底部抽屉。 */
import { test, expect } from '@playwright/test';
import { composeAndShare, makePlainLink, openShareMore } from './helpers.mjs';

test('分享面板分层：摘要随选项更新、更多设置默认折叠、生成后管理入口收在第二层', async ({ page }) => {
  await composeAndShare(page, { body: '两层分享面板看个清楚。', to: '小满', from: '阿树' });
  await expect(page.locator('#optsMore')).toBeHidden();
  await expect(page.locator('#expTitle')).toBeHidden();
  await expect(page.locator('#optsMoreToggle')).toHaveAttribute('aria-expanded', 'false');
  await expect(page.locator('#optsSummary')).toHaveText('30 天后失效 · 不限打开次数 · 不加密码');

  // 展开 / 收起「更多设置」
  await openShareMore(page);
  await expect(page.locator('#expTitle')).toBeVisible();
  await page.locator('#optsMoreToggle').click();
  await expect(page.locator('#optsMore')).toBeHidden();
  await expect(page.locator('#optsMoreToggle')).toHaveAttribute('aria-expanded', 'false');
  await openShareMore(page);

  // 选项与摘要联动
  await page.locator('.chip[data-exp="1d"]').click();
  await page.locator('.chip[data-views="1"]').click();
  await expect(page.locator('#optsSummary')).toHaveText('1 天后失效 · 最多打开 1 次 · 不加密码');
  await page.locator('#passToggle').click();
  await expect(page.locator('#passBox')).toBeVisible();
  await page.locator('#sharePass').fill('layer-pass-8');
  await expect(page.locator('#optsSummary')).toHaveText('1 天后失效 · 最多打开 1 次 · 已加密码');
  await expect(page.locator('#passToggle')).toHaveText('已加密码');

  // 密码区展开时直接点「生成链接」：点击不能被“点外面收起密码区”的布局变化吃掉
  const respP = page.waitForResponse(r => /\/api\/letters$/.test(new URL(r.url()).pathname) && r.request().method() === 'POST');
  await page.locator('#makeLinkBtn').click();
  expect((await respP).status()).toBe(200);
  await expect(page.locator('#shareLink')).toBeVisible();
  await expect(page.locator('#shareOpts')).toBeHidden();
  await expect(page.locator('#linkSummary')).toContainText('已加密码，需输入密码打开');
  await expect(page.locator('#copyBtn')).toHaveText('复制链接');
  await expect(page.locator('#qrBtn')).toBeVisible();
  await expect(page.locator('#saveStatus')).toContainText('已加入本机信件盒');

  // 第二层默认收起：管理入口与撤回不在第一层
  await expect(page.locator('#linkMore')).toBeHidden();
  await expect(page.locator('#manageBox')).toBeHidden();
  await expect(page.locator('#revokeBtn')).toBeHidden();
  await openShareMore(page, 'link');
  await expect(page.locator('#manageBox')).toBeVisible();
  await expect(page.locator('#revokeBtn')).toBeVisible();
  await expect(page.locator('#linkMoreToggle')).toHaveAttribute('aria-expanded', 'true');
  await page.locator('#linkMoreToggle').click();
  await expect(page.locator('#linkMore')).toBeHidden();
});

test('系统分享：支持 navigator.share 时显示按钮并调用系统分享，复制链接仍可复制', async ({ page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.addInitScript(() => {
    window.__shared = [];
    Object.defineProperty(navigator, 'share', {
      configurable: true,
      value: async data => { window.__shared.push(data); },
    });
  });
  const { id } = await makePlainLink(page, { body: '系统分享和复制都试试。' });
  const sysBtn = page.locator('#sysShareBtn');
  await expect(sysBtn).toBeVisible();
  await expect(sysBtn).toHaveText('系统分享');
  await sysBtn.click();
  await expect.poll(() => page.evaluate(() => window.__shared.length)).toBe(1);
  const shared = await page.evaluate(() => window.__shared[0]);
  expect(shared.url).toContain('/s/' + id);
  expect(shared.title).toContain('见信如树');
  expect(shared.text).toBeTruthy();
  await expect(page.locator('#shareNote')).toContainText('已经分享出去了');
  await expect(sysBtn).toHaveText('再分享一次');

  await page.locator('#copyBtn').click();
  await expect(page.locator('#shareNote')).toContainText('链接已复制');
  const clip = await page.evaluate(() => navigator.clipboard.readText());
  expect(clip).toContain('/s/' + id);
});

test('手机底部抽屉：贴底满宽、360px 无横向溢出、关键按钮触控不小于 44px', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await composeAndShare(page, { body: '抽屉贴底看看。' });
  const sheet = page.locator('#sharePanel');
  const box1 = await sheet.boundingBox();
  expect(box1).toBeTruthy();
  expect(Math.abs(box1.x)).toBeLessThanOrEqual(1);
  expect(Math.abs(box1.width - 390)).toBeLessThanOrEqual(1);
  expect(Math.abs(box1.y + box1.height - 844)).toBeLessThanOrEqual(2);
  const radius = await sheet.evaluate(el => getComputedStyle(el).borderTopLeftRadius);
  expect(radius).toBe('22px');
  const noOverflow = async () => {
    const m = await page.evaluate(() => ({
      doc: document.documentElement.scrollWidth - window.innerWidth,
      sheet: document.querySelector('#sharePanel').scrollWidth - document.querySelector('#sharePanel').clientWidth,
    }));
    expect(m.doc).toBeLessThanOrEqual(1);
    expect(m.sheet).toBeLessThanOrEqual(1);
  };
  await noOverflow();
  for (const sel of ['#optsMoreToggle', '#makeLinkBtn', '#againBtn', '#editBtn']) {
    const b = await page.locator(sel).boundingBox();
    expect(b, sel).toBeTruthy();
    expect(b.height, sel + ' 高度').toBeGreaterThanOrEqual(44);
  }
  await openShareMore(page);
  for (const sel of ['.chip[data-exp="30d"]', '#passToggle']) {
    const b = await page.locator(sel).boundingBox();
    expect(b.height, sel + ' 高度').toBeGreaterThanOrEqual(44);
  }
  await noOverflow();

  // 生成后在 360px 窄屏下展开第二层也不溢出
  await page.setViewportSize({ width: 360, height: 640 });
  await page.locator('#makeLinkBtn').click();
  await expect(page.locator('#shareLink')).toBeVisible();
  await openShareMore(page, 'link');
  await noOverflow();
  const box2 = await sheet.boundingBox();
  expect(Math.abs(box2.width - 360)).toBeLessThanOrEqual(1);
  expect(Math.abs(box2.y + box2.height - 640)).toBeLessThanOrEqual(2);
  for (const sel of ['#linkMoreToggle', '#copyBtn', '#qrBtn', '#revokeBtn', '#manageBtn', '#manageExportBtn', '#manageOpenBox']) {
    const b = await page.locator(sel).boundingBox();
    expect(b, sel).toBeTruthy();
    expect(b.height, sel + ' 高度').toBeGreaterThanOrEqual(40);
  }
});
