/* 分享面板结构（v90 起）：有效期/次数直接平铺，不再折叠「更多设置」；
   密码入口收成右下角极淡小字；生成后的管理入口与撤回直接显示；手机端是贴底满宽的底部抽屉。 */
import { test, expect } from '@playwright/test';
import { composeAndShare, makePlainLink } from './helpers.mjs';

test('分享面板：设置直接平铺、密码入口低调、生成后管理入口与撤回直接可见', async ({ page }) => {
  await composeAndShare(page, { body: '平铺的设置看个清楚。', to: '小满', from: '阿树' });

  // 不再有「更多设置」折叠、摘要条：打开面板就能看到有效期与次数
  await expect(page.locator('#opts')).toBeVisible();
  await expect(page.locator('#expTitle')).toBeVisible();
  await expect(page.locator('#viewsTitle')).toBeVisible();
  await expect(page.locator('#expTitle')).toHaveText('链接有效期');
  await expect(page.locator('#viewsTitle')).toHaveText('对方能打开几次');
  for (const sel of ['#optsMoreToggle', '#linkMoreToggle', '#optsMore', '#linkMore', '#optsSummary', '.more-toggle']) {
    await expect(page.locator(sel)).toHaveCount(0);
  }

  // 密码入口：默认收起，只是一行低对比度小字，且标签里不再提「密码」
  const passToggle = page.locator('#passToggle');
  await expect(passToggle).toBeVisible();
  await expect(page.locator('#passBox')).toBeHidden();
  await expect(page.locator('#shareRisk')).not.toContainText('密码');
  const passStyle = await passToggle.evaluate(el => {
    const cs = getComputedStyle(el);
    const m = /rgba?\([^)]*?([\d.]+)\)$/.exec(cs.color.trim());
    return { size: parseFloat(cs.fontSize), alpha: m ? Number(m[1]) : 1 };
  });
  expect(passStyle.size).toBeLessThanOrEqual(10);
  expect(passStyle.alpha).toBeLessThanOrEqual(0.35);

  // 选项与读屏提示联动
  await page.locator('.chip[data-exp="1d"]').click();
  await page.locator('.chip[data-views="1"]').click();
  await expect(page.locator('#expHint')).toHaveText('链接保留 1 天，到期自动失效');
  await expect(page.locator('#viewsHint')).toHaveText('对方最多只能打开一次');

  // 展开密码区后直接点「生成链接」：点击不会被“点外面收起密码区”的布局变化吃掉
  await passToggle.click();
  await expect(page.locator('#passBox')).toBeVisible();
  await page.locator('#sharePass').fill('layer-pass-8');
  await expect(passToggle).toHaveText('已加密码');
  const respP = page.waitForResponse(r => /\/api\/letters$/.test(new URL(r.url()).pathname) && r.request().method() === 'POST');
  await page.locator('#makeLinkBtn').click();
  expect((await respP).status()).toBe(200);
  await expect(page.locator('#shareLink')).toBeVisible();
  await expect(page.locator('#shareOpts')).toBeHidden();
  await expect(page.locator('#linkSummary')).toContainText('已加密码，需输入密码打开');
  await expect(page.locator('#copyBtn')).toHaveText('复制链接');
  await expect(page.locator('#qrBtn')).toBeVisible();

  // 生成后：管理入口与撤回直接显示，不用再点「更多设置」
  await expect(page.locator('#saveStatus')).toContainText('已加入本机信件盒');
  await expect(page.locator('#manageBox')).toBeVisible();
  await expect(page.locator('#manageBtn')).toBeVisible();
  await expect(page.locator('#manageExportBtn')).toBeVisible();
  await expect(page.locator('#manageOpenBox')).toBeVisible();
  await expect(page.locator('#revokeBtn')).toBeVisible();
  await expect(page.locator('#manageHint')).toBeHidden();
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
  for (const sel of ['#makeLinkBtn', '#againBtn', '#editBtn', '.chip[data-exp="30d"]', '#passToggle']) {
    const b = await page.locator(sel).boundingBox();
    expect(b, sel).toBeTruthy();
    expect(b.height, sel + ' 高度').toBeGreaterThanOrEqual(44);
  }
  await noOverflow();

  // 生成后在 360px 窄屏下管理入口与撤回也直接可见且不溢出
  await page.setViewportSize({ width: 360, height: 640 });
  await page.locator('#makeLinkBtn').click();
  await expect(page.locator('#shareLink')).toBeVisible();
  await expect(page.locator('#manageBox')).toBeVisible();
  await noOverflow();
  const box2 = await sheet.boundingBox();
  expect(Math.abs(box2.width - 360)).toBeLessThanOrEqual(1);
  expect(Math.abs(box2.y + box2.height - 640)).toBeLessThanOrEqual(2);
  for (const sel of ['#copyBtn', '#qrBtn', '#revokeBtn', '#manageBtn', '#manageExportBtn', '#manageOpenBox']) {
    const b = await page.locator(sel).boundingBox();
    expect(b, sel).toBeTruthy();
    expect(b.height, sel + ' 高度').toBeGreaterThanOrEqual(44);
  }
});
