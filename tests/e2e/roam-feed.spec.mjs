/* 漫游信息流：手机端默认列表、翻页、筛选、失败重试、空态与场景切换。 */
import { test, expect } from '@playwright/test';

const BASE_TIME = 1767200000;

function fakeLetter(i, theme = 'leaves', extra = {}) {
  return {
    id: 'f' + String(i).padStart(9, '0'),
    to: '小满',
    from: '阿树',
    theme,
    body: '第 ' + i + ' 封测试信，写给路过的人。',
    createdAt: BASE_TIME - i * 60,
    views: i % 4,
    ...extra,
  };
}

/* 拦截公开信接口，返回可预测的两页数据；state.mode 可切换 fail / empty 测异常路径 */
async function mockFeed(page, { paged = true } = {}) {
  const state = { mode: 'ok', calls: [] };
  const ownLetter = fakeLetter(1, 'leaves');
  const first = Array.from({ length: 20 }, (_, i) => fakeLetter(i, i % 2 ? 'petals' : 'leaves'));
  const second = Array.from({ length: 5 }, (_, i) => fakeLetter(20 + i, 'leaves'));
  const json = body => ({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
  await page.route(/\/api\/roam\/letters\/[a-z0-9]+\/view$/, route =>
    route.fulfill(json({ ok: true, counted: true, views: 9 })));
  await page.route(/\/api\/roam\/letters(\?.*)?$/, async route => {
    const req = route.request();
    if (req.method() !== 'GET') return route.continue();
    const url = new URL(req.url());
    state.calls.push(url.search);
    if (state.mode === 'fail') return route.abort();
    if (state.mode === 'empty') return route.fulfill(json({ letters: [], nextCursor: null }));
    if (url.searchParams.get('ids')) {
      return route.fulfill(json({ letters: [ownLetter], missing: [], pending: [] }));
    }
    if (url.searchParams.get('sort') === 'hot') {
      const hot = [fakeLetter(7, 'maple', { views: 42 }), fakeLetter(2, 'snow', { views: 3 })];
      return route.fulfill(json({ letters: hot, nextCursor: null, hot: true }));
    }
    if (url.searchParams.get('theme')) {
      return route.fulfill(json({ letters: [fakeLetter(1, 'petals'), fakeLetter(3, 'petals')], nextCursor: null }));
    }
    if (url.searchParams.get('cursor') === 'cur-2') {
      return route.fulfill(json({ letters: second, nextCursor: null }));
    }
    return route.fulfill(json({ letters: first, nextCursor: paged ? 'cur-2' : null }));
  });
  return state;
}

test('手机默认信息流：卡片列表、翻页与读信', async ({ page }) => {
  const state = await mockFeed(page);
  await page.goto('/roam');
  await expect(page.locator('#feedView')).toBeVisible();
  await expect(page.locator('#scene')).toBeHidden();
  await expect(page.locator('#viewToggle')).toHaveText('场景模式');
  const cards = page.locator('#feedList .feed-card');
  await expect(cards).toHaveCount(20);
  await expect(page.locator('#feedMeta')).toContainText('已加载 20 封 · 还有更早的信');
  await expect(page.locator('#feedMore')).toBeVisible();
  await expect(cards.first()).toContainText('第 0 封测试信');
  await expect(cards.first().locator('.feed-tag')).toHaveText('绿叶');
  await expect(cards.first()).toContainText('写给 小满');
  await expect(cards.first()).toContainText('—— 阿树');

  // 点「再往前翻」：追加第二页到尽头
  await page.locator('#feedMore').click();
  await expect(cards).toHaveCount(25);
  await expect(page.locator('#feedMeta')).toContainText('已加载 25 封 · 已到路的尽头');
  await expect(page.locator('#feedMore')).toBeHidden();
  expect(state.calls.some(s => s.includes('cursor=cur-2') && s.includes('limit=20'))).toBe(true);

  // 读整封并上报打开次数：卡片上的阅读数随之更新
  await cards.first().click();
  await expect(page.locator('#letterDialog')).toBeVisible();
  await expect(page.locator('#letterBody')).toContainText('第 0 封测试信');
  await expect(page.locator('#feedList .feed-card').first().locator('.feed-views')).toHaveText('读过 9 次');
  await page.locator('#letterClose').click();
  await expect(page.locator('#letterDialog')).toBeHidden();
});

test('信息流筛选：主题、热门与只看我种的', async ({ page }) => {
  // 本用例只验筛选：关闭游标，避免滚到底自动翻页的时机影响首屏计数
  const state = await mockFeed(page, { paged: false });
  await page.addInitScript(() => {
    localStorage.setItem('shuxin-roam-own', JSON.stringify({ f000000001: 'own-token' }));
  });
  await page.goto('/roam');
  await expect(page.locator('#feedList .feed-card')).toHaveCount(20);

  // 主题筛选：请求带 theme=petals，只留粉樱
  await page.locator('.feed-chip[data-feed-theme="petals"]').click();
  await expect(page.locator('#feedList .feed-card')).toHaveCount(2);
  await expect(page.locator('.feed-chip[data-feed-theme="petals"]')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('#feedList .feed-card').first()).toHaveAttribute('data-theme', 'petals');
  expect(state.calls.some(s => s.includes('theme=petals'))).toBe(true);

  // 回到全部再点热门：请求带 sort=hot，按打开次数排序
  await page.locator('.feed-chip[data-feed-theme=""]').click();
  await expect(page.locator('#feedList .feed-card')).toHaveCount(20);
  await page.locator('[data-feed-sort="hot"]').click();
  await expect(page.locator('#feedList .feed-card')).toHaveCount(2);
  await expect(page.locator('[data-feed-sort="hot"]')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('#feedList .feed-card').first()).toHaveAttribute('data-theme', 'maple');
  await expect(page.locator('#feedList .feed-card').first().locator('.feed-views')).toHaveText('读过 42 次');
  await expect(page.locator('#feedMeta')).toContainText('热门只看最近的信');
  expect(state.calls.some(s => s.includes('sort=hot'))).toBe(true);

  // 只看我种的：用本机凭证按 ids 回查，卡片带「我种的」标记
  await page.locator('#feedOwn').click();
  await expect(page.locator('#feedOwn')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('#feedList .feed-card')).toHaveCount(1);
  await expect(page.locator('#feedList .feed-card .feed-mine')).toHaveText('我种的');
  await expect(page.locator('#feedMeta')).toContainText('共 1 封你种过的信');
  expect(state.calls.some(s => decodeURIComponent(s).includes('ids=f000000001'))).toBe(true);

  // 空态：接口返回空列表时给出明确提示
  state.mode = 'empty';
  await page.goto('/roam');
  await expect(page.locator('#feedEmpty')).toContainText('路上还没有公开信');
  await expect(page.locator('#feedList .feed-card')).toHaveCount(0);
});

test('信息流加载失败：显示重试，恢复后继续加载', async ({ page }) => {
  const state = await mockFeed(page);
  state.mode = 'fail';
  await page.goto('/roam');
  await expect(page.locator('#feedEmpty')).toContainText('没加载出来');
  await expect(page.locator('#feedRetry')).toBeVisible();
  await expect(page.locator('#feedList .feed-card')).toHaveCount(0);
  state.mode = 'ok';
  await page.locator('#feedRetry').click();
  await expect(page.locator('#feedList .feed-card')).toHaveCount(20);
  await expect(page.locator('#feedRetry')).toBeHidden();
  await expect(page.locator('#feedEmpty')).toBeHidden();
});

test('信息流与场景切换：360px 无横向溢出、触控尺寸达标', async ({ page }) => {
  await mockFeed(page);
  await page.setViewportSize({ width: 360, height: 760 });
  await page.goto('/roam');
  await expect(page.locator('#feedView')).toBeVisible();

  const sizes = await page.evaluate(() => ({
    doc: document.documentElement.scrollWidth,
    win: window.innerWidth,
    feed: document.querySelector('#feedView').scrollWidth,
    feedClient: document.querySelector('#feedView').clientWidth,
  }));
  expect(sizes.doc).toBeLessThanOrEqual(sizes.win + 1);
  expect(sizes.feed).toBeLessThanOrEqual(sizes.feedClient + 1);

  // 用几何尺寸直接量（不滚动页面，避免把底部按钮滚进视口触发自动翻页）
  const heights = await page.evaluate(() => ['.feed-tab', '.feed-chip', '.feed-card', '#feedMore']
    .map(sel => {
      const el = document.querySelector(sel);
      return el ? Math.round(el.getBoundingClientRect().height) : 0;
    }));
  for (const h of heights) expect(h).toBeGreaterThanOrEqual(44);

  // 切到场景模式：画布出现、信息流隐藏、地址栏记住 scene=1
  await page.locator('#viewToggle').click();
  await expect(page.locator('#scene')).toBeVisible();
  await expect(page.locator('#feedView')).toBeHidden();
  await expect(page.locator('#viewToggle')).toHaveText('信息流');
  expect(page.url()).toContain('scene=1');
  const canvasBox = await page.locator('#scene').boundingBox();
  expect(canvasBox.width).toBeLessThanOrEqual(360 + 1);

  // 切回信息流：保留已加载的列表，地址栏回到 view=feed
  await page.locator('#viewToggle').click();
  await expect(page.locator('#feedView')).toBeVisible();
  await expect(page.locator('#feedList .feed-card')).toHaveCount(20);
  expect(page.url()).toContain('view=feed');
});

test('信息流接口：热门排序、主题筛选与打开次数', async ({ page, request }) => {
  const seed = async (theme, body) => {
    const res = await request.post('/api/roam/letters', {
      data: { to: '小满', from: '阿树', body, theme, publicAck: true },
    });
    expect(res.status()).toBe(200);
    return (await res.json()).letter.id;
  };
  const first = await seed('maple', '真实的枫红信：甲');
  const second = await seed('snow', '真实的雪林信：乙');
  const third = await seed('snow', '真实的雪林信：丙');

  // 主题筛选只返回对应主题
  const snow = await (await request.get('/api/roam/letters?theme=snow')).json();
  expect(snow.letters.length).toBeGreaterThanOrEqual(2);
  expect(snow.letters.every(l => l.theme === 'snow')).toBe(true);
  expect(snow.letters.map(l => l.id)).toContain(second);
  expect(snow.letters.map(l => l.id)).not.toContain(first);

  // 打开计数：同 IP 同信件只计一次，不存在的树返回 404
  const v1 = await request.post('/api/roam/letters/' + first + '/view');
  expect(v1.status()).toBe(200);
  expect((await v1.json()).counted).toBe(true);
  const v2 = await request.post('/api/roam/letters/' + first + '/view');
  expect(v2.status()).toBe(200);
  expect((await v2.json()).counted).toBe(false);
  const bad = await request.post('/api/roam/letters/aaaaaaaaaa/view');
  expect(bad.status()).toBe(404);

  // 热门：带 views、一次给完不翻页，打开过的排在没打开的前面
  const hot = await (await request.get('/api/roam/letters?sort=hot')).json();
  expect(hot.hot).toBe(true);
  expect(hot.nextCursor).toBe(null);
  const mine = hot.letters.find(l => l.id === first);
  expect(mine && mine.views).toBe(1);
  const zero = hot.letters.findIndex(l => l.views === 0);
  if (zero >= 0) expect(hot.letters.indexOf(mine)).toBeLessThan(zero);

  // 页面：手机默认信息流，首张是最新种下的第三封；点开后计数增加
  await page.goto('/roam');
  await expect(page.locator('#feedView')).toBeVisible();
  const firstCard = page.locator('#feedList .feed-card').first();
  await expect(firstCard).toHaveAttribute('data-id', third);
  await firstCard.click();
  await expect(page.locator('#letterDialog')).toBeVisible();
  await expect(page.locator('#letterBody')).toContainText('真实的雪林信：丙');
  await expect(page.locator('#feedList .feed-card[data-id="' + third + '"] .feed-views'))
    .toHaveText('读过 1 次');
});
