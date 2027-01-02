/* 漫游「路边的信」面板：浏览已加载的信、搜索、读整封，含超出场景 36 棵之外的信。 */
import { test, expect } from '@playwright/test';

test('路边的信：可浏览、搜索并读到不在场景里的信', async ({ page, request }) => {
  const total = 65;
  for (let i = 0; i < total; i++) {
    const res = await request.post('/api/roam/letters', {
      data: {
        to: '小满', from: '阿树', theme: 'leaves', publicAck: true,
        body: '路边编号 ' + i + ' 的树，写给路过的人。' +
          (i === total - 1 ? ' 最后一棵藏着暗号：山茶。' : ''),
      },
    });
    expect(res.status()).toBe(200);
  }
  await page.goto('/roam?scene=1');
  await expect(page.locator('#browseBtn')).toBeVisible();
  await page.locator('#browseBtn').click();
  await expect(page.locator('#browseDialog')).toBeVisible();
  // 首屏只带最新 60 封，并提示还有更早的信；点「加载更早的信」按游标翻完剩下 5 封
  const items = page.locator('#browseList .mine-item');
  await expect(page.locator('#browseCount')).toContainText('已加载 60 封 · 还有更早的信');
  await expect(items).toHaveCount(60);
  await page.locator('#browseMore').click();
  await expect(page.locator('#browseCount')).toContainText('已加载 ' + total + ' 封 · 已到路的尽头');
  await expect(items).toHaveCount(total);
  await expect(page.locator('#browseMore')).toBeHidden();

  // 场景只摆最新 36 棵：更早的树没有「去树旁」，但仍能「读整封」
  await expect(items.nth(total - 1).locator('.mine-op', { hasText: '去树旁' })).toHaveCount(0);
  await expect(items.first().locator('.mine-op', { hasText: '去树旁' })).toHaveCount(1);

  // 搜索已加载的信
  await page.locator('#browseSearch').fill('山茶');
  await expect(items).toHaveCount(1);
  await expect(page.locator('#browseEmpty')).toContainText('找到 1 封');
  await expect(items.first()).toContainText('路边编号 64 的树');

  // 读整封：关闭浏览面板，弹出完整信件
  await items.first().locator('.mine-op', { hasText: '读整封' }).click();
  await expect(page.locator('#browseDialog')).toBeHidden();
  await expect(page.locator('#letterDialog')).toBeVisible();
  await expect(page.locator('#letterBody')).toContainText('山茶');
  await page.locator('#letterClose').click();
  await expect(page.locator('#letterDialog')).toBeHidden();

  // 搜不到时的空态，关闭后回到路上
  await page.locator('#browseBtn').click();
  await page.locator('#browseSearch').fill('绝对搜不到的词');
  await expect(items).toHaveCount(0);
  await expect(page.locator('#browseEmpty')).toContainText('没有找到匹配的信');
  await page.locator('#browseClose').click();
  await expect(page.locator('#browseDialog')).toBeHidden();
});
