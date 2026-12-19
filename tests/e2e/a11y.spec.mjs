/* 无障碍、深色模式对比度与 360/390px 移动端布局回归。 */
import { test, expect } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { bootHome, composeAndShare } from './helpers.mjs';

async function axeColorContrast(page) {
  const results = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa']).disableRules(['nested-interactive']).analyze();
  return results.violations.map(v => ({ id: v.id, impact: v.impact, nodes: v.nodes.map(n => n.html.slice(0, 160)) }));
}

test('360px 与 390px：主题色块、工具栏、分享面板不溢出，标签可见', async ({ page }) => {
  for (const width of [390, 360]) {
    await page.setViewportSize({ width, height: 844 });
    await bootHome(page);
    const layout = await page.evaluate(() => {
      const bad = [];
      const vw = document.documentElement.clientWidth;
      const check = (sel) => {
        document.querySelectorAll(sel).forEach((el, i) => {
          const r = el.getBoundingClientRect();
          if (!r.width || !r.height) return;
          if (r.left < -1 || r.right > vw + 1) bad.push({ sel, i, left: Math.round(r.left), right: Math.round(r.right), vw });
        });
      };
      ['.wordmark', '.privacy-link', '#dock', '.fronts', '.swatch', '#flipBtn', '#breakBtn'].forEach(check);
      const names = [...document.querySelectorAll('.swatch')].map(el => getComputedStyle(el, '::after').content);
      const gridOverlap = [];
      const cards = [...document.querySelectorAll('.swatch')].map(el => el.getBoundingClientRect());
      for (let i = 0; i < cards.length; i++) for (let j = i + 1; j < cards.length; j++) {
        const a = cards[i], b = cards[j];
        if (a.left < b.right - 1 && b.left < a.right - 1 && a.top < b.bottom - 1 && b.top < a.bottom - 1) gridOverlap.push([i, j]);
      }
      return { bad, names, gridOverlap, vw };
    });
    expect(layout.bad, `width=${width} 溢出元素`).toEqual([]);
    expect(layout.gridOverlap, `width=${width} 色块重叠`).toEqual([]);
    expect(layout.names.length).toBe(7);
    for (const n of layout.names) {
      expect(n).not.toBe('none');
      expect(n).not.toBe('normal');
    }
  }

  await page.setViewportSize({ width: 360, height: 844 });
  await composeAndShare(page);
  const panel = await page.evaluate(() => {
    const el = document.querySelector('#sharePanel');
    const pr = el.getBoundingClientRect();
    const vw = document.documentElement.clientWidth;
    const controls = [...el.querySelectorAll('button, input')].filter(c => {
      const s = getComputedStyle(c);
      return s.display !== 'none' && s.visibility !== 'hidden' && c.getClientRects().length;
    }).map(c => {
      const r = c.getBoundingClientRect();
      return { id: c.id, text: (c.textContent || c.getAttribute('aria-label') || '').trim().slice(0, 16), left: r.left, right: r.right, width: r.width };
    });
    return { pr: { left: pr.left, right: pr.right, width: pr.width }, vw, scrollW: el.scrollWidth, clientW: el.clientWidth, controls };
  });
  expect(panel.pr.left).toBeGreaterThanOrEqual(-1);
  expect(panel.pr.right).toBeLessThanOrEqual(panel.vw + 1);
  expect(panel.scrollW).toBeLessThanOrEqual(panel.clientW + 1);
  for (const c of panel.controls) {
    expect(c.left, `${c.id || c.text} 左侧溢出`).toBeGreaterThanOrEqual(panel.pr.left - 1);
    expect(c.right, `${c.id || c.text} 右侧溢出`).toBeLessThanOrEqual(panel.pr.right + 1);
  }
});

test('深色模式：首页、分享面板、隐私页保持深色配色并通过对比度检查', async ({ page }) => {
  await page.emulateMedia({ colorScheme: 'dark' });
  await bootHome(page);
  const bg = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
  expect(bg).toBe('rgb(21, 23, 26)');
  const pageContrast = await axeColorContrast(page);
  expect(pageContrast, '首页深色模式对比度').toEqual([]);

  await composeAndShare(page);
  const shareContrast = await axeColorContrast(page);
  expect(shareContrast, '分享面板深色模式对比度').toEqual([]);

  await page.goto('/privacy');
  await expect(page.locator('body')).toContainText('隐私说明');
  const privBg = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
  expect(privBg).not.toBe('rgb(255, 255, 255)');
  const privContrast = await axeColorContrast(page);
  expect(privContrast, '隐私页深色模式对比度').toEqual([]);
});

test('浅色模式：首页与分享面板通过对比度检查，按钮都有可读名称', async ({ page }) => {
  await bootHome(page);
  expect(await axeColorContrast(page)).toEqual([]);
  await composeAndShare(page);
  expect(await axeColorContrast(page)).toEqual([]);
});

test('帮助弹窗：键盘 Tab 循环在弹窗内，Esc 关闭后焦点回到触发按钮', async ({ page }) => {
  await bootHome(page);
  const about = page.locator('#aboutBtn');
  await about.focus();
  await page.keyboard.press('Enter');
  const dialog = page.locator('#help');
  await expect(dialog).toBeVisible();
  // Tab 多次仍应留在 dialog 内
  for (let i = 0; i < 8; i++) {
    await page.keyboard.press('Tab');
    const inside = await page.evaluate(() => !!document.activeElement && !!document.activeElement.closest('dialog#help'));
    expect(inside).toBe(true);
  }
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(about).toBeFocused();
});
