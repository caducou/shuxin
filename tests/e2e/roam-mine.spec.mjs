/* 漫游空间「我种过的树」：按本机保存的一次性删除凭证回查、自删与清理过期记录。 */
import { test, expect } from '@playwright/test';

test('我种过的树：按本机凭证回查列表，可自删并清理过期记录', async ({ page, request }) => {
  const seed = async body => {
    const res = await request.post('/api/roam/letters', {
      data: { to: '小满', from: '阿树', body, theme: 'leaves', publicAck: true },
    });
    expect(res.status()).toBe(200);
    return res.json();
  };
  const one = await seed('我种下的第一棵树。');
  const two = await seed('第二棵树也要能找到。');

  await page.addInitScript(({ own }) => {
    localStorage.setItem('shuxin-roam-own', JSON.stringify(own));
  }, { own: { [one.letter.id]: one.deleteToken, [two.letter.id]: two.deleteToken } });
  await page.goto('/roam?scene=1');

  await expect(page.locator('#mineBtn')).toBeVisible();
  await expect(page.locator('#mineBtn')).toContainText('我种过的树');
  await page.locator('#mineBtn').click();
  await expect(page.locator('#mineDialog')).toBeVisible();
  await expect(page.locator('#mineList')).toContainText('我种下的第一棵树。');
  await expect(page.locator('#mineList')).toContainText('第二棵树也要能找到。');
  await expect(page.locator('#mineCount')).toContainText('共 2 棵');

  // 自删一棵：列表行消失、本地凭证移除，公开接口也不再返回
  page.once('dialog', d => d.accept());
  await page.locator('.mine-item[data-id="' + one.letter.id + '"] .mine-op.danger').click();
  await expect(page.locator('.mine-item[data-id="' + one.letter.id + '"]')).toHaveCount(0);
  await expect(page.locator('#mineFeedback')).toContainText('已经删掉了');
  const ownAfter = await page.evaluate(() => JSON.parse(localStorage.getItem('shuxin-roam-own') || '{}'));
  expect(ownAfter[one.letter.id]).toBeUndefined();
  expect(ownAfter[two.letter.id]).toBe(two.deleteToken);
  const gone = await (await request.get('/api/roam/letters?ids=' + one.letter.id)).json();
  expect(gone.letters).toHaveLength(0);

  // 再打开面板时，失效的本机凭证会被清掉
  await page.evaluate(() => {
    const own = JSON.parse(localStorage.getItem('shuxin-roam-own') || '{}');
    own['aaaaaaaaaa'] = 'expired-token';
    localStorage.setItem('shuxin-roam-own', JSON.stringify(own));
  });
  await page.locator('#mineClose').click();
  await expect(page.locator('#mineDialog')).toBeHidden();
  await page.locator('#mineBtn').click();
  await expect(page.locator('#mineFeedback')).toContainText('已清理 1 条');
  const cleaned = await page.evaluate(() => JSON.parse(localStorage.getItem('shuxin-roam-own') || '{}'));
  expect(cleaned.aaaaaaaaaa).toBeUndefined();
  expect(cleaned[two.letter.id]).toBe(two.deleteToken);
});
