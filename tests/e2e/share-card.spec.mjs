/* 分享卡片：生成后把封面、称呼与链接二维码画成一张 1080×1440 的图片，
   只在本地 Canvas 绘制，支持保存 PNG 与系统分享图片；带密码的信不出现称呼，长链接降级时不提供。 */
import { test, expect } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { makePlainLink, makeEncryptedLink, composeAndShare } from './helpers.mjs';

const canvasStats = page => page.evaluate(() => {
  const c = document.querySelector('#shareCardCanvas');
  const ctx = c.getContext('2d');
  const { data } = ctx.getImageData(0, 0, c.width, c.height);
  let dark = 0;
  // 二维码区域（约 x 360..720 / y 900..1274）里的深色像素数量，用来确认真的画了码
  for (let y = 900; y < 1270; y += 2) {
    for (let x = 360; x < 720; x += 2) {
      const i = (y * c.width + x) * 4;
      if (data[i] < 90 && data[i + 1] < 90 && data[i + 2] < 90) dark++;
    }
  }
  return { w: c.width, h: c.height, dark, dataUrlLength: c.toDataURL().length };
});

const topRegionSignature = page => page.evaluate(() => {
  // 称呼与署名的区域（y 640..840），用来核对带密码时称呼不会出现在卡片上
  const c = document.querySelector('#shareCardCanvas');
  return c.getContext('2d').getImageData(0, 640, c.width, 200).data.join(',');
});

test('分享卡片：生成预览、互斥展开与窄屏不溢出', async ({ page }) => {
  const { id } = await makePlainLink(page, { body: '卡片上看得到封面和二维码。', to: '小满', from: '阿树' });
  const cardBtn = page.locator('#cardBtn');
  await expect(cardBtn).toBeVisible();
  await expect(cardBtn).toHaveAttribute('aria-expanded', 'false');
  await expect(page.locator('#shareCard')).toBeHidden();

  await cardBtn.click();
  await expect(page.locator('#shareCard')).toBeVisible();
  await expect(cardBtn).toHaveAttribute('aria-expanded', 'true');
  await expect(page.locator('#shareCardCanvas')).toHaveAttribute('aria-label', /含封面、称呼与链接二维码/);
  const stats = await canvasStats(page);
  expect(stats.w).toBe(1080);
  expect(stats.h).toBe(1440);
  expect(stats.dark).toBeGreaterThan(1500); // 二维码已画上
  expect(stats.dataUrlLength).toBeGreaterThan(20000);

  // 卡片与二维码互斥：打开二维码会收起卡片，反之亦然
  await page.locator('#qrBtn').click();
  await expect(page.locator('#shareQr')).toBeVisible();
  await expect(page.locator('#shareCard')).toBeHidden();
  await expect(cardBtn).toHaveAttribute('aria-expanded', 'false');
  await cardBtn.click();
  await expect(page.locator('#shareCard')).toBeVisible();
  await expect(page.locator('#shareQr')).toBeHidden();
  await expect(page.locator('#qrBtn')).toHaveAttribute('aria-expanded', 'false');

  // 390px 视口：面板与预览不横向溢出
  const fit = await page.evaluate(() => {
    const panel = document.querySelector('#sharePanel');
    const box = document.querySelector('#shareCard').getBoundingClientRect();
    return {
      overflow: panel.scrollWidth - panel.clientWidth,
      left: box.left,
      right: box.right,
      vw: window.innerWidth,
    };
  });
  expect(fit.overflow).toBeLessThanOrEqual(1);
  expect(fit.left).toBeGreaterThanOrEqual(0);
  expect(fit.right).toBeLessThanOrEqual(fit.vw);

  // 保存图片按钮的触控高度
  const btnBox = await page.locator('#cardSave').boundingBox();
  expect(btnBox.height).toBeGreaterThanOrEqual(36);
  expect(id).toMatch(/^[a-z0-9]+$/);

  // 收起卡片
  await cardBtn.click();
  await expect(page.locator('#shareCard')).toBeHidden();
  await expect(cardBtn).toHaveAttribute('aria-expanded', 'false');
});

test('分享卡片：保存 PNG', async ({ page }) => {
  const { id } = await makePlainLink(page, { body: '把这张卡片存成图片。', to: '小满', from: '阿树' });
  await page.locator('#cardBtn').click();
  await expect(page.locator('#shareCard')).toBeVisible();
  const dlPromise = page.waitForEvent('download');
  await page.locator('#cardSave').click();
  const dl = await dlPromise;
  expect(dl.suggestedFilename()).toBe('shuxin-card-' + id + '.png');
  const file = await dl.path();
  const buf = await readFile(file);
  expect(buf.length).toBeGreaterThan(10000);
  // PNG 文件头
  expect(buf.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
  await expect(page.locator('#toast')).toContainText('分享卡片已保存');
});

test('分享卡片：系统分享图片', async ({ page }) => {
  await page.addInitScript(() => {
    window.__cardShared = [];
    Object.defineProperty(navigator, 'share', {
      configurable: true,
      value: async data => { window.__cardShared.push(data); },
    });
    Object.defineProperty(navigator, 'canShare', {
      configurable: true,
      value: data => !!(data && data.files && data.files.length),
    });
  });
  const { id } = await makePlainLink(page, { body: '把卡片直接分享出去。', to: '小满', from: '阿树' });
  await page.locator('#cardBtn').click();
  await expect(page.locator('#shareCard')).toBeVisible();
  const shareBtn = page.locator('#cardShare');
  await expect(shareBtn).toBeVisible();
  await shareBtn.click();
  await expect.poll(() => page.evaluate(() => window.__cardShared.length)).toBe(1);
  const info = await page.evaluate(() => {
    const s = window.__cardShared[0];
    const f = s.files[0];
    return { name: f.name, type: f.type, size: f.size, title: s.title, text: s.text };
  });
  expect(info.name).toBe('shuxin-card-' + id + '.png');
  expect(info.type).toBe('image/png');
  expect(info.size).toBeGreaterThan(10000);
  expect(info.title).toContain('见信如树');
  expect(info.text).toBeTruthy();
  await expect(page.locator('#toast')).toContainText('分享卡片已发出');
});

test('分享卡片：带密码的信不显示称呼', async ({ page }) => {
  page.on('dialog', d => d.accept());
  // 带密码：卡片只提示需要密码，名字区域不随收信人/署名变化
  await makeEncryptedLink(page, 'card-pass-8', { body: '带密码的信，卡片上不写名字。', to: '小满', from: '阿树' });
  await page.locator('#cardBtn').click();
  await expect(page.locator('#shareCard')).toBeVisible();
  await expect(page.locator('#shareCardCanvas')).toHaveAttribute('aria-label', /带密码/);
  const lockedA = await topRegionSignature(page);

  // 同一浏览器里返回重写，换名字再生成一封带密码的信
  await page.locator('#editBtn2').click();
  await expect(page.locator('#letter')).toBeEditable();
  await expect(page.locator('#doneBtn')).toBeVisible();
  await page.locator('#toName').fill('阿青');
  await page.locator('#fromName').fill('大石');
  await page.locator('#doneBtn').click();
  await page.locator('#breakBtn').click();
  await expect(page.locator('#sharePanel')).toBeVisible();
  await page.locator('#makeLinkBtn').click();
  await expect(page.locator('#shareLink')).toBeVisible();
  await page.locator('#cardBtn').click();
  await expect(page.locator('#shareCard')).toBeVisible();
  const lockedB = await topRegionSignature(page);
  expect(lockedB).toBe(lockedA);
});

test('分享卡片：长链接降级时不提供', async ({ page }) => {
  await page.route('**/api/letters', route => route.fulfill({
    status: 500,
    contentType: 'application/json',
    body: JSON.stringify({ error: 'internal' }),
  }));
  await composeAndShare(page, { body: '这次没能生成短链。', to: '小满', from: '阿树' });
  await page.locator('#makeLinkBtn').click();
  await expect(page.locator('#shareLink')).toBeVisible();
  // 长链接直接写在地址里：没有固定短链可扫码，卡片入口隐藏
  await expect(page.locator('#linkMeta')).toBeVisible();
  await expect(page.locator('#cardBtn')).toBeHidden();
  await expect(page.locator('#shareCard')).toBeHidden();
  // 但普通分享动作仍然可用
  await expect(page.locator('#copyBtn')).toBeVisible();
  await expect(page.locator('#qrBtn')).toBeVisible();
});
