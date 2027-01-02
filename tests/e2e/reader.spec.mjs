/* 纯净阅读模式：长信从信纸切换到系统阅读字体的全屏阅读层，
   字号 / 行距 / 纸色可调并记住偏好，底部操作区固定且触控目标不小于 44px。 */
import { test, expect } from '@playwright/test';
import { makePlainLink, makeEncryptedLink } from './helpers.mjs';

const LONG = ('海边的夕阳落在你肩上，风把树叶吹得沙沙响。我们沿着长长的堤岸慢慢走，谁也没有急着说话。').repeat(8).slice(0, 270);

async function openLetterPage(page, id) {
  await page.goto('/s/' + id);
  await page.locator('#flipHint').click();
  await expect(page.locator('#readDock')).toBeVisible();
}

test('阅读模式：打开长信、调字号行距纸色、偏好记住、回到信纸', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const { id } = await makePlainLink(page, { body: LONG, to: '小满', from: '阿树' });
  await openLetterPage(page, id);

  // 长文在信纸上可读，并在底部提示可以切阅读模式
  await expect(page.locator('#readerBtn')).toBeVisible();
  await page.locator('#readerBtn').click();
  const dialog = page.locator('#readerDialog');
  await expect(dialog).toBeVisible();
  await expect(page.locator('#readerBody')).toHaveText(LONG);
  await expect(page.locator('#readerMeta')).toContainText('小满');
  await expect(page.locator('#readerSign')).toContainText('阿树');

  // 全屏铺满视口，且 390px 下无横向溢出
  const box = await dialog.boundingBox();
  expect(Math.abs(box.width - 390)).toBeLessThanOrEqual(2);
  expect(Math.abs(box.height - 844)).toBeLessThanOrEqual(2);
  const overflow = await page.evaluate(() => ({
    doc: document.documentElement.scrollWidth - window.innerWidth,
    sheet: document.querySelector('.reader-sheet').scrollWidth - document.querySelector('.reader-sheet').clientWidth,
    article: document.querySelector('#readerArticle').scrollWidth - document.querySelector('#readerArticle').clientWidth,
  }));
  expect(overflow.doc).toBeLessThanOrEqual(1);
  expect(overflow.sheet).toBeLessThanOrEqual(1);
  expect(overflow.article).toBeLessThanOrEqual(1);

  // 默认：中字 20px / 标准行距 / 浅色纸
  await expect(dialog).toHaveAttribute('data-reader-theme', 'paper');
  const style0 = await page.locator('#readerBody').evaluate(el => {
    const cs = getComputedStyle(el);
    return { size: parseFloat(cs.fontSize), lh: parseFloat(cs.lineHeight), family: cs.fontFamily };
  });
  expect(style0.size).toBe(20);
  expect(style0.lh).toBeCloseTo(39, 1);
  expect(style0.family).not.toContain('Fusion Pixel');

  // 触控目标不小于 44px
  for (const sel of ['#readerClose', '#readerClose2', '#readerReply', '#readerWrite', '#readerRegrow',
    '[data-reader-size="23"]', '[data-reader-lh="2.3"]', 'button[data-reader-theme="dark"]', '[data-reader-font="sans"]']) {
    const b = await page.locator(sel).boundingBox();
    expect(b, sel + ' 应有布局盒').toBeTruthy();
    expect(b.height, sel + ' 高度应不小于 44px').toBeGreaterThanOrEqual(44);
  }

  // 调大字 + 宽松 + 护眼纸，样式与 aria-pressed 同步
  await page.locator('[data-reader-size="23"]').click();
  await page.locator('[data-reader-lh="2.3"]').click();
  await page.locator('button[data-reader-theme="eye"]').click();
  await expect(dialog).toHaveAttribute('data-reader-theme', 'eye');
  await expect(page.locator('[data-reader-size="23"]')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('[data-reader-lh="2.3"]')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('button[data-reader-theme="eye"]')).toHaveAttribute('aria-pressed', 'true');
  await page.locator('[data-reader-font="sans"]').click();
  await expect(page.locator('[data-reader-font="sans"]')).toHaveAttribute('aria-pressed', 'true');
  const style1 = await page.locator('#readerBody').evaluate(el => {
    const cs = getComputedStyle(el);
    return { size: parseFloat(cs.fontSize), lh: parseFloat(cs.lineHeight), family: cs.fontFamily };
  });
  expect(style1.size).toBe(23);
  expect(style1.lh).toBeCloseTo(23 * 2.3, 1);
  expect(style1.family).not.toBe(style0.family);
  expect(style1.family).toMatch(/PingFang|Noto Sans|Microsoft YaHei|sans-serif/i);
  const stored = await page.evaluate(() => JSON.parse(localStorage.getItem('shuxin-reader-prefs-v1') || '{}'));
  expect(stored).toEqual({ size: 23, lh: 2.3, theme: 'eye', font: 'sans' });

  // 回信链接带上原信收件人与主题
  const replyHref = await page.locator('#readerReply').getAttribute('href');
  expect(replyHref).toContain('write=1');
  expect(replyHref).toContain('to=' + encodeURIComponent('阿树'));
  expect(replyHref).toContain('theme=');

  // Esc 关闭并把焦点还给「阅读模式」按钮；再次打开仍记得偏好
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect.poll(() => page.evaluate(() => document.activeElement && document.activeElement.id)).toBe('readerBtn');
  await page.locator('#readerBtn').click();
  await expect(dialog).toBeVisible();
  await expect(dialog).toHaveAttribute('data-reader-theme', 'eye');
  await expect(page.locator('[data-reader-size="23"]')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('[data-reader-font="sans"]')).toHaveAttribute('aria-pressed', 'true');

  // 深色纸色切换后仍无溢出
  await page.locator('button[data-reader-theme="dark"]').click();
  await expect(dialog).toHaveAttribute('data-reader-theme', 'dark');
  const darkOverflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(darkOverflow).toBeLessThanOrEqual(1);

  // 阅读层里点「再长一次」：关闭阅读层并回到看树
  await page.locator('#readerRegrow').click();
  await expect(dialog).toBeHidden();
  await expect(page.locator('#readDock')).toBeHidden();
});

test('阅读模式：360px 窄屏不横向溢出，工具区可换行', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 640 });
  const { id } = await makePlainLink(page, { body: LONG, to: '小满', from: '阿树' });
  await openLetterPage(page, id);
  await page.locator('#readerBtn').scrollIntoViewIfNeeded();
  await page.locator('#readerBtn').click();
  const dialog = page.locator('#readerDialog');
  await expect(dialog).toBeVisible();
  const m = await page.evaluate(() => {
    const tools = document.querySelector('.reader-tools');
    const sheet = document.querySelector('.reader-sheet');
    const actions = document.querySelector('.reader-actions');
    return {
      docOverflow: document.documentElement.scrollWidth - window.innerWidth,
      toolsOverflow: tools.scrollWidth - tools.clientWidth,
      sheetOverflow: sheet.scrollWidth - sheet.clientWidth,
      actionsOverflow: actions.scrollWidth - actions.clientWidth,
    };
  });
  expect(m.docOverflow).toBeLessThanOrEqual(1);
  expect(m.toolsOverflow).toBeLessThanOrEqual(1);
  expect(m.sheetOverflow).toBeLessThanOrEqual(1);
  expect(m.actionsOverflow).toBeLessThanOrEqual(1);
  await expect(page.locator('#readerClose')).toBeVisible();
  await page.locator('#readerClose').click();
  await expect(dialog).toBeHidden();
});

test('阅读模式：需要口令打开的信件解锁后也能进入阅读模式', async ({ page }) => {
  const pass = 'reader-pass-9';
  const { id } = await makeEncryptedLink(page, pass, { body: '海边的夕阳落在你肩上。', to: '小满', from: '阿树' });
  await page.goto('/s/' + id);
  await expect(page.locator('#lockPanel')).toBeVisible();
  await page.locator('#lockPass').fill(pass);
  await page.locator('#unlockBtn').click();
  await page.locator('#flipHint').click();
  await expect(page.locator('#readerBtn')).toBeVisible();
  await page.locator('#readerBtn').click();
  await expect(page.locator('#readerDialog')).toBeVisible();
  await expect(page.locator('#readerBody')).toHaveText('海边的夕阳落在你肩上。');
});
