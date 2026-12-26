/* Service Worker：预缓存、离线回退与降级说明页、新版本更新提示条。 */
import { test, expect } from '@playwright/test';
import { bootHome } from './helpers.mjs';

async function waitControlled(page) {
  await page.evaluate(async () => {
    const reg = await navigator.serviceWorker.ready;
    if (!navigator.serviceWorker.controller) {
      await new Promise(resolve => navigator.serviceWorker.addEventListener('controllerchange', resolve, { once: true }));
    }
    return !!reg;
  });
}

test('Service Worker 缓存首屏，离线回退缓存，缓存缺失时返回离线说明页', async ({ page, context }) => {
  await bootHome(page);
  await waitControlled(page);
  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('data-booted', '1');
  await expect(page.locator('#app')).toHaveAttribute('data-ready', '1');
  expect(await page.evaluate(() => !!navigator.serviceWorker.controller)).toBe(true);
  expect(await page.evaluate(() => caches.keys())).toContain('shuxin-v51');
  expect(await page.evaluate(async () => {
    const c = await caches.open('shuxin-v51');
    return !!(await c.match('./index.html')) && !!(await c.match('./js/app.js?v=66'));
  })).toBe(true);

  // 离线时已缓存的首页仍能打开
  await context.setOffline(true);
  const cached = await page.goto('/');
  expect(cached.status()).toBe(200);
  await expect(page.locator('html')).toHaveAttribute('data-booted', '1');

  // 清掉缓存后离线导航：SW 返回可读的离线说明页（503），不是浏览器错误页
  await page.evaluate(async () => {
    for (const k of await caches.keys()) await caches.delete(k);
  });
  const offline = await page.goto('/not-cached');
  expect(offline.status()).toBe(503);
  await expect(page.locator('body')).toContainText('当前网络断开了');
  await expect(page.locator('body')).toContainText('回到首页');

  await context.setOffline(false);
});

test('检测到新版本 Service Worker 时显示更新提示条', async ({ page }) => {
  // 捕获页面注册得到的同一 registration，随后派发 updatefound + installed 状态变化，
  // 验证前端的新版本检测、提示条展示与“稍后”关闭逻辑（浏览器不允许测试直接替换已安装的 SW 脚本）。
  await page.addInitScript(() => {
    if (!('serviceWorker' in navigator) || !navigator.serviceWorker) return;
    const proto = Object.getPrototypeOf(navigator.serviceWorker);
    const origRegister = proto.register;
    if (typeof origRegister !== 'function') return;
    proto.register = function (...args) {
      return origRegister.apply(this, args).then(reg => {
        window.__e2eSwReg = reg;
        window.__e2eSwUpdate = () => {
          const fake = new EventTarget();
          fake.state = 'installing';
          try {
            Object.defineProperty(reg, 'installing', { configurable: true, get: () => fake });
          } catch { /* ignore */ }
          reg.dispatchEvent(new Event('updatefound'));
          fake.state = 'installed';
          fake.dispatchEvent(new Event('statechange'));
        };
        return reg;
      });
    };
  });
  await bootHome(page);
  await waitControlled(page);
  await page.reload();
  await expect(page.locator('#app')).toHaveAttribute('data-ready', '1');
  await expect(page.locator('#updateBar')).toBeHidden();

  await page.evaluate(() => window.__e2eSwUpdate());
  await expect(page.locator('#updateBar')).toBeVisible({ timeout: 10000 });
  await page.locator('#updateDismiss').click();
  await expect(page.locator('#updateBar')).toBeHidden();
});

test('预缓存部分失败时离线回退到保留的旧版缓存（含旧 ?v= 资源）', async ({ page, context }) => {
  await bootHome(page);
  await waitControlled(page);
  await page.reload();
  await expect(page.locator('#app')).toHaveAttribute('data-ready', '1');
  // 模拟新版预缓存不完整：删掉当前缓存，只留一版旧缓存（旧版本号资源 + 旧首页）
  await page.evaluate(async () => {
    const old = await caches.open('shuxin-v40');
    await old.put('./index.html', new Response('<!doctype html><title>old</title>旧版首页兜底', { headers: { 'content-type': 'text/html; charset=utf-8' } }));
    await old.put('./', new Response('<!doctype html><title>old</title>旧版首页兜底', { headers: { 'content-type': 'text/html; charset=utf-8' } }));
    await old.put('./style.css?v=55', new Response('/* old css */', { headers: { 'content-type': 'text/css' } }));
    await caches.delete('shuxin-v51');
  });
  await context.setOffline(true);
  // 新版 ?v=66 样式离线时应命中旧缓存的 ?v=55（ignoreSearch 兜底），而不是 503
  const css = await page.evaluate(async () => {
    const r = await fetch('/style.css?v=66');
    return { status: r.status, text: await r.text() };
  });
  expect(css.status).toBe(200);
  expect(css.text).toContain('old css');
  // 导航离线回退旧版首页
  const nav = await page.goto('/');
  expect(nav.status()).toBe(200);
  await expect(page.locator('body')).toContainText('旧版首页兜底');
  await context.setOffline(false);
});
