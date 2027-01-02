/* 视觉回归基线：移动端（Pixel 5）与桌面端（1280×900）各跑一遍，
   覆盖浅色首页、分享面板与深色隐私页；样式改动能直接发现文字遮挡/按钮错位。 */
import { test, expect } from '@playwright/test';
import { fileURLToPath } from 'node:url';
import { bootHome, composeAndShare } from './helpers.mjs';

const shareStylePath = fileURLToPath(new URL('./visual-share.css', import.meta.url));

const shotOpts = { animations: 'disabled', caret: 'hide', maxDiffPixelRatio: 0.02 };

test.beforeEach(async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
});

test('视觉基线：首页封面', async ({ page }) => {
  await bootHome(page);
  await page.evaluate(() => document.fonts.ready);
  await expect(page.locator('#card')).toHaveScreenshot('home-card.png', shotOpts);
});

test('视觉基线：分享面板', async ({ page }) => {
  await bootHome(page);
  await composeAndShare(page);
  // 面板背后是 fx.grow 每次用随机种子画出的树；半透明控件会透出不同树形导致像素差，
  // 截图时只保留面板与页面底色，基线专注面板自身的排布与文案；
  // v87 起手机端分享面板是贴底抽屉，#sharePanel 包含提示胶囊与两层内容，一并纳入基线
  await expect(page.locator('#sharePanel')).toHaveScreenshot('share-opts.png', {
    ...shotOpts,
    stylePath: shareStylePath,
  });
});

test('视觉基线：深色隐私页', async ({ page }) => {
  await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' });
  await page.goto('/privacy');
  await expect(page.locator('body')).toContainText('隐私说明');
  await page.evaluate(() => document.fonts.ready);
  await expect(page.locator('.wrap')).toHaveScreenshot('privacy-dark.png', shotOpts);
});
