/* 第十八轮：新手引导、不可见控件、分享面板分组/收起/二维码保存、撤回闭锁、
   再写确认、回一封主题延续与草稿冲突提示、慢网加载反馈。 */
import { test, expect } from '@playwright/test';
import { bootHome, openWriting, composeAndShare, makePlainLink, openShareMore, LETTER_BODY } from './helpers.mjs';

test('新手引导与隐形控件：翻面有文字，撕开写完才出现，Tab 不会落到看不见的控件', async ({ page }) => {
  await bootHome(page);
  // 首页极简：顶部说明/步骤条/照片提示已移除
  await expect(page.locator('#valueProp')).toHaveCount(0);
  await expect(page.locator('#guideLine')).toHaveCount(0);
  await expect(page.locator('#photoNote')).toHaveCount(0);
  await expect(page.locator('#flipBtn')).toContainText('翻面写信');
  await expect(page.locator('#breakBtn')).toBeHidden();

  for (let i = 0; i < 12; i++) {
    await page.keyboard.press('Tab');
    const info = await page.evaluate(() => {
      const a = document.activeElement;
      if (!a || a === document.body) return null;
      const s = getComputedStyle(a);
      const r = a.getBoundingClientRect();
      return { id: a.id, cls: a.className, vis: s.visibility, op: Number(s.opacity), w: r.width, h: r.height };
    });
    if (!info) continue;
    expect(info.vis, `Tab 焦点落在隐藏控件 ${info.id || info.cls}`).not.toBe('hidden');
    expect(info.op, `Tab 焦点落在透明控件 ${info.id || info.cls}`).toBeGreaterThan(0.05);
    expect(info.w).toBeGreaterThan(0);
    expect(info.h).toBeGreaterThan(0);
  }

  await openWriting(page);
  await expect(page.locator('#under')).toHaveCSS('visibility', 'hidden');
  // 首页极简文案已移除，不应再出现在无障碍树
  await expect(page.locator('#valueProp')).toHaveCount(0);
  await expect(page.locator('#guideLine')).toHaveCount(0);
  await expect(page.locator('#breakBtn')).toBeHidden();
  await page.locator('#letter').fill('写一点内容再撕开。');
  // 写信面不摆「撕开」；回到正面（准备寄出）且有正文时才出现
  await expect(page.locator('#breakBtn')).toBeHidden();
  await page.locator('#doneBtn').click();
  await expect(page.locator('#breakBtn')).toBeVisible();
});

test('分享面板：分组标题、摘要、危险色撤回、管理链接卡片、二维码保存与收起重开', async ({ page }) => {
  await composeAndShare(page);
  await expect(page.locator('#optsMore')).toBeHidden();
  await expect(page.locator('#expTitle')).toBeHidden();
  await openShareMore(page);
  await expect(page.locator('#expTitle')).toBeVisible();
  await expect(page.locator('#expTitle')).toHaveText('链接有效期');
  await expect(page.locator('#viewsTitle')).toBeVisible();
  await expect(page.locator('#viewsTitle')).toHaveText('对方能打开几次');
  const responsePromise = page.waitForResponse(r => /\/api\/letters$/.test(new URL(r.url()).pathname) && r.request().method() === 'POST');
  await page.locator('#makeLinkBtn').click();
  const created = await (await responsePromise).json();
  await expect(page.locator('#shareLink')).toBeVisible();
  await expect(page.locator('#shareUrl')).toHaveValue(new RegExp('/s/' + created.id));
  await expect(page.locator('#linkSummary')).toContainText('30 天后失效');
  await expect(page.locator('#linkSummary')).toContainText('不限打开次数');
  await expect(page.locator('#linkMore')).toBeHidden();
  await expect(page.locator('#manageBox')).toBeHidden();
  await openShareMore(page, 'link');
  await expect(page.locator('#revokeBtn')).toHaveClass(/danger/);
  await expect(page.locator('#revokeBtn')).toBeVisible();
  await expect(page.locator('#manageBox')).toBeVisible();
  await expect(page.locator('#manageBox')).toContainText('复制管理链接');
  await expect(page.locator('#manageBox')).toContainText('务必保存');

  // 保存二维码
  await page.locator('#qrBtn').click();
  await expect(page.locator('#shareQr')).toBeVisible();
  await expect(page.locator('#qrSave')).toBeVisible();
  const downloadPromise = page.waitForEvent('download');
  await page.locator('#qrSave').click();
  const download = await downloadPromise;
  expect(download.suggestedFilename()).toMatch(/^shuxin-qr-[a-z0-9]+\.svg$/);

  // 收起面板看树，再打开
  await page.locator('#shareClose').click();
  await expect(page.locator('#sharePanel')).toBeHidden();
  await expect(page.locator('#reopenShare')).toBeVisible();
  await page.locator('#reopenShare').click();
  await expect(page.locator('#sharePanel')).toBeVisible();
  await expect(page.locator('#shareUrl')).toHaveValue(/\/s\//);
  await expect(page.locator('#reopenShare')).toBeHidden();
});

test('撤回后界面闭锁：链接清空、复制与二维码禁用、摘要改写；再写一封需确认', async ({ page }) => {
  await makePlainLink(page);
  await openShareMore(page, 'link');
  page.once('dialog', d => d.accept());
  await page.locator('#revokeBtn').click();
  await expect(page.locator('#revokeBtn')).toBeDisabled();
  await expect(page.locator('#revokeBtn')).toHaveText('已撤回');
  await expect(page.locator('#copyBtn')).toBeDisabled();
  await expect(page.locator('#qrBtn')).toBeDisabled();
  await expect(page.locator('#shareUrl')).toHaveValue('');
  await expect(page.locator('#linkSummary')).toContainText('已撤回 · 链接已失效');
  await expect(page.locator('#linkMeta')).toBeHidden();
  // 管理链接同样进入终态：按钮禁用、密钥清掉、整个管理区隐藏
  await expect(page.locator('#manageBtn')).toBeDisabled();
  await expect(page.locator('#manageBox')).toBeHidden();
  expect(await page.evaluate(() => document.querySelector('#manageBtn').dataset.url)).toBeUndefined();
  expect(await page.evaluate(() => document.querySelector('#manageUrl').value)).toBe('');

  // 点「再写一封」取消时保留当前内容与草稿
  page.once('dialog', d => d.dismiss());
  await page.locator('#againBtn2').click();
  await expect(page.locator('#letter')).toHaveValue(LETTER_BODY);
  // 确认后才清空
  page.once('dialog', d => d.accept());
  await page.locator('#againBtn2').click();
  await expect(page.locator('#letter')).toHaveValue('');
});

test('回一封：延续主题、说明非站内对话；已有草稿时保留草稿并提示冲突', async ({ page, request }) => {
  const payload = JSON.stringify({ v: 1, t: 'maple', to: '小满', from: '阿树', m: '枫叶红了。', p: '' });
  const made = await request.post('/api/letters', { data: { payload, enc: 0, expires: '30d', theme: 'maple' } });
  expect(made.status()).toBe(200);
  const data = await made.json();

  const reader = await page.context().newPage();
  await reader.goto('/s/' + data.id);
  await expect(reader.locator('#letter')).toHaveValue('枫叶红了。');
  await expect(reader.locator('#replyBtn')).toHaveAttribute('href', /theme=maple/);
  await reader.close();

  // 无草稿：预填收件人、延续 maple 主题并说明这不是站内对话
  await page.goto('/?write=1&to=' + encodeURIComponent('阿树') + '&theme=maple');
  await expect(page.locator('#toName')).toHaveText('阿树');
  await expect(page.locator('.swatch[data-theme="maple"]')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('#letter')).toBeEditable();
  await expect(page.locator('#toast')).toContainText('不是站内对话', { timeout: 8000 });

  // 有草稿且收件人不同：保留草稿与草稿主题，提示手动改收件人
  await page.goto('/privacy');
  await page.evaluate(() => sessionStorage.setItem('shuxin-draft-v1', JSON.stringify({
    v: 1, enc: 0, to: '旧收信人', from: '', m: '草稿正文别丢。', theme: 'snow', photo: '', expires: '1d', maxViews: 3,
  })));
  await page.goto('/?write=1&to=' + encodeURIComponent('阿树') + '&theme=maple');
  await expect(page.locator('#toName')).toHaveText('旧收信人');
  await expect(page.locator('#letter')).toHaveValue('草稿正文别丢。');
  await expect(page.locator('.swatch[data-theme="snow"]')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('#toast')).toContainText('要回复「阿树」请手动改一下', { timeout: 8000 });
});

test('短链弱网：延迟显示一行打开提示，加载完成后收起并展示信件', async ({ page, request }) => {
  const payload = JSON.stringify({ v: 1, t: 'leaves', to: '小满', from: '阿树', m: '慢一点也没关系。', p: '' });
  const made = await request.post('/api/letters', { data: { payload, enc: 0, expires: '30d', theme: 'leaves' } });
  const data = await made.json();

  await page.route('**/api/letters/' + data.id, async route => {
    await new Promise(resolve => setTimeout(resolve, 1400));
    await route.continue();
  });
  await page.goto('/s/' + data.id);
  await expect(page.locator('#readOpening')).toBeVisible();
  await expect(page.locator('#readOpening')).toContainText('正在打开这封信');
  await expect(page.locator('#letter')).toHaveValue('慢一点也没关系。', { timeout: 15000 });
  await expect(page.locator('#readOpening')).toBeHidden();
});

test('iOS zoom 下信纸字号按 zoom 反推：视觉 12px 对应实际 16px，不被内联 12px 盖掉', async ({ page }) => {
  await bootHome(page);
  await openWriting(page);
  // 模拟 iOS 小屏 CSS：zoom .75。触发 fitText 后实际字号应为 16px（视觉仍 12px）
  await page.evaluate(() => { document.querySelector('#letter').style.zoom = '.75'; });
  await page.locator('#letter').fill('缩放字号测试。');
  const fs = await page.evaluate(() => getComputedStyle(document.querySelector('#letter')).fontSize);
  expect(fs).toBe('16px');
  // 去掉 zoom 后恢复 12px
  await page.evaluate(() => { document.querySelector('#letter').style.zoom = ''; });
  await page.locator('#letter').fill('缩放字号测试二。');
  const fs2 = await page.evaluate(() => getComputedStyle(document.querySelector('#letter')).fontSize);
  expect(fs2).toBe('12px');
});
