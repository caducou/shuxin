/* 本机「我的信件盒」：生成链接自动入盒、刷新后保留、导出/导入备份、
   弹窗内撤回与清理失效记录（数据只存浏览器 IndexedDB）。 */
import { test, expect } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { bootHome, composeAndShare, makePlainLink, openShareMore, letterIdFromUrl } from './helpers.mjs';

test('本机信件盒：自动入盒、刷新保留、导出导入、撤回与清理', async ({ page, context }) => {
  page.on('dialog', d => d.accept());
  await composeAndShare(page, { body: '放进本机信件盒的一封信。', to: '小满', from: '阿树' });
  const responsePromise = page.waitForResponse(r => /\/api\/letters$/.test(new URL(r.url()).pathname) && r.request().method() === 'POST');
  await page.locator('#makeLinkBtn').click();
  const res = await responsePromise;
  expect(res.status()).toBe(200);
  const data = await res.json();
  await expect(page.locator('#shareLink')).toBeVisible();
  const id = letterIdFromUrl(data.url);
  expect(id).toBeTruthy();

  // 生成后自动加入本机信件盒，第一层先给出保存状态；管理入口在「更多设置」里
  await expect(page.locator('#saveStatus')).toContainText('已加入本机信件盒');
  await expect(page.locator('#manageBox')).toBeHidden();
  await openShareMore(page, 'link');
  await expect(page.locator('#saveStatus')).toBeVisible();
  await expect(page.locator('#manageBox')).toBeVisible();

  // 导出管理入口文本（分享面板内）
  const [manageDl] = await Promise.all([
    page.waitForEvent('download'),
    page.locator('#manageExportBtn').click(),
  ]);
  expect(manageDl.suggestedFilename()).toBe('shuxin-manage-' + id + '.txt');
  const managePath = await manageDl.path();
  const manageText = readFileSync(managePath, 'utf8');
  expect(manageText).toContain('/m/' + id + '#k=');
  expect(manageText).toContain('管理入口');

  // 从分享面板打开信件盒：能看到刚生成的信
  await page.locator('#manageOpenBox').click();
  await expect(page.locator('#boxDialog')).toBeVisible();
  await expect(page.locator('#boxDialog')).toContainText('清理浏览器数据');
  const item = page.locator('#boxList .box-item');
  await expect(item).toHaveCount(1);
  await expect(item).toContainText('小满');
  await expect(item).toContainText('阿树');
  await expect(item.locator('.box-badge')).toHaveText('可管理');
  await page.locator('#boxClose').click();
  await expect(page.locator('#boxDialog')).toBeHidden();

  // 刷新首页后记录仍在（IndexedDB 持久化）
  await bootHome(page);
  await page.locator('#boxBtn').click();
  await expect(page.locator('#boxDialog')).toBeVisible();
  await expect(page.locator('#boxList .box-item')).toHaveCount(1);

  // 导出备份并用它恢复：备份含管理入口、不含正文
  const [boxDl] = await Promise.all([
    page.waitForEvent('download'),
    page.locator('#boxExport').click(),
  ]);
  expect(boxDl.suggestedFilename()).toMatch(/^shuxin-box-\d{8}\.json$/);
  const backupPath = await boxDl.path();
  const backupText = readFileSync(backupPath, 'utf8');
  const backup = JSON.parse(backupText);
  expect(backup.app).toBe('shuxin-box');
  expect(backup.letters.length).toBe(1);
  expect(backup.letters[0].id).toBe(id);
  expect(backup.letters[0].manage).toContain('#k=');
  expect(backupText).not.toContain('放进本机信件盒的一封信');

  // 清空后从备份导入
  await page.locator('#boxClear').click();
  await expect(page.locator('#boxList .box-item')).toHaveCount(0);
  await expect(page.locator('#boxMsg')).toContainText('已清空');
  await page.locator('#boxFile').setInputFiles(backupPath);
  await expect(page.locator('#boxMsg')).toContainText('已导入');
  await expect(page.locator('#boxList .box-item')).toHaveCount(1);
  await expect(page.locator('#boxList .box-item .box-badge')).toHaveText('可管理');

  // 在信件盒里一键撤回
  await page.locator('#boxList .box-item .pill.danger').click();
  await expect(page.locator('#boxList .box-item .box-badge')).toHaveText('已撤回');
  await expect(page.locator('#boxMsg')).toContainText('已撤回');
  const reader = await context.newPage();
  await reader.goto('/s/' + id);
  await expect(reader.locator('#broken')).toBeVisible({ timeout: 15000 });
  await expect(reader.locator('#broken')).toContainText('这封信被撤回了');
  await reader.close();

  // 清理已撤回/已过期记录
  await page.locator('#boxPrune').click();
  await expect(page.locator('#boxList .box-item')).toHaveCount(0);
  await expect(page.locator('#boxMsg')).toContainText('已清理');
  await page.locator('#boxClose').click();
});

test('保存管理入口步骤：无密码图标可见、窄屏不溢出', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 720 });
  const { id } = await makePlainLink(page, { body: '窄屏看看管理入口。' });
  expect(id).toBeTruthy();
  await openShareMore(page, 'link');
  await expect(page.locator('#manageBox')).toBeVisible();
  await expect(page.locator('#manageExportBtn')).toBeVisible();
  await expect(page.locator('#manageOpenBox')).toBeVisible();
  const box = await page.locator('#manageBox').boundingBox();
  expect(box).toBeTruthy();
  expect(box.x).toBeGreaterThanOrEqual(-1);
  expect(box.x + box.width).toBeLessThanOrEqual(361);
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
  expect(overflow).toBe(false);
});
