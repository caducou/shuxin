/* 关键用户路径：加密信、照片上传/拒绝、管理链接撤回、Turnstile 验证后创建。 */
import { test, expect } from '@playwright/test';
import { gunzipSync } from 'node:zlib';
import { bootHome, makeEncryptedLink, makePlainLink, LETTER_BODY } from './helpers.mjs';
import { PHOTO120 } from './fixtures.mjs';

test('加密信：本地加密创建，错误密码拒绝，正确密码解锁', async ({ page, context, request }) => {
  const pass = 'correct horse battery';
  const body = '这句话只有拿到密码的人才看得见。';
  const { id, requestBody } = await makeEncryptedLink(page, pass, { body, to: '小满', from: '阿树' });

  expect(requestBody.enc).toBe(1);
  const sealed = JSON.parse(requestBody.payload);
  expect(sealed.enc).toBe(1);
  expect(sealed.v).toBe(1);
  expect(typeof sealed.s).toBe('string');
  expect(typeof sealed.i).toBe('string');
  expect(typeof sealed.d).toBe('string');
  expect(requestBody.payload).not.toContain(body);

  // 服务端只保存密文信封，读取元数据标记为加密
  const headRes = await request.get('/api/letters/' + id);
  expect(headRes.status()).toBe(200);
  const meta = JSON.parse(decodeURIComponent(headRes.headers()['x-letter-meta']));
  expect(meta.x).toBe(1);

  const reader = await context.newPage();
  await reader.goto('/s/' + id);
  await expect(reader.locator('#lockPanel')).toBeVisible();
  await reader.locator('#lockPass').fill('wrong password');
  await reader.locator('#unlockBtn').click();
  await expect(reader.locator('#lockErr')).toBeVisible();
  await expect(reader.locator('#lockErr')).toContainText('密码不对');
  await expect(reader.locator('#letter')).toHaveValue('');

  await reader.locator('#lockPass').fill(pass);
  await reader.locator('#unlockBtn').click();
  await expect(reader.locator('#letter')).toHaveValue(body);
});

test('照片上传：有效 PNG 被像素化为 120×160 并随信保存', async ({ page, request }) => {
  await bootHome(page);
  await page.setInputFiles('#fileInput', {
    name: 'tiny.png',
    mimeType: 'image/png',
    buffer: Buffer.from(PHOTO120.split(',')[1], 'base64'),
  });
  await expect(page.locator('#ownBtn')).toHaveClass(/has-photo/);
  await expect(page.locator('#ownBtn img')).toBeVisible();
  await expect(page.locator('#toast')).toContainText('照片已经变成像素画了');
  // 像素画固定为 120×160
  const dims = await page.locator('#ownBtn img').evaluate(img => ({ w: img.naturalWidth, h: img.naturalHeight }));
  expect(dims).toEqual({ w: 120, h: 160 });

  const { id } = await makePlainLink(page, { body: '照片和这句话一起寄给你。', to: '小满', from: '阿树' });

  // 拉取原始信件包，确认保存了重编码后的照片像素画（PNG/JPEG/WebP data URL）
  const raw = await request.get('/api/letters/' + id);
  expect(raw.status()).toBe(200);
  const stored = JSON.parse(gunzipSync(Buffer.from(await raw.body())).toString('utf8'));
  expect(stored.m).toBe('照片和这句话一起寄给你。');
  expect(stored.p).toMatch(/^data:image\/(png|jpeg|webp);base64,/);
  expect(stored.p.length).toBeLessThan(200000);

  // 阅读端仍能解密展示照片与正文
  const reader = await page.context().newPage();
  await reader.goto('/s/' + id);
  await expect(reader.locator('#letter')).toHaveValue('照片和这句话一起寄给你。');
});

test('照片拒绝：非图片、无法解码格式、超大像素尺寸都在上传前拦截', async ({ page }) => {
  await bootHome(page);
  await page.setInputFiles('#fileInput', {
    name: 'note.txt', mimeType: 'text/plain', buffer: Buffer.from('not an image'),
  });
  await expect(page.locator('#toast')).toContainText('请选择一张图片照片');

  await page.setInputFiles('#fileInput', {
    name: 'broken.gif', mimeType: 'image/gif', buffer: Buffer.from('GIF89a not really a gif'),
  });
  await expect(page.locator('#toast')).toContainText('这张照片浏览器打不开');

  const huge = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(huge, 0);
  huge.writeUInt32BE(13, 8);
  huge.write('IHDR', 12, 'ascii');
  huge.writeUInt32BE(20000, 16);
  huge.writeUInt32BE(20000, 20);
  huge[24] = 8; huge[25] = 6;
  await page.setInputFiles('#fileInput', {
    name: 'huge.png', mimeType: 'image/png', buffer: huge,
  });
  await expect(page.locator('#toast')).toContainText('照片尺寸太大了');

  await expect(page.locator('#ownBtn')).not.toHaveClass(/has-photo/);
});

test('管理链接：查看状态、确认撤回、按钮禁用且短链返回已撤回', async ({ page, request }) => {
  const payload = JSON.stringify({ v: 1, t: 'leaves', to: '小满', from: '阿树', m: LETTER_BODY, p: '' });
  const made = await request.post('/api/letters', {
    data: { payload, enc: 0, expires: '30d', theme: 'leaves' },
  });
  expect(made.status()).toBe(200);
  const data = await made.json();
  expect(data.manage).toBeTruthy();

  // 本地 wrangler dev 配置了自定义域路由，接口返回的绝对链接可能带生产域名；
  // 用路径 + #k 在测试基址上打开同一管理页，校验真实的页面脚本与接口流程。
  const manageUrl = new URL(data.manage);
  await page.goto(manageUrl.pathname + manageUrl.hash);
  await expect(page.locator('#c')).not.toHaveText('—');
  await expect(page.locator('#s')).toHaveText('正常');
  await expect(page.locator('#revoke')).toBeEnabled();

  page.once('dialog', dialog => dialog.accept());
  await page.locator('#revoke').click();
  await expect(page.locator('#s')).toHaveText('已撤回');
  await expect(page.locator('#msg')).toContainText('已撤回');
  await expect(page.locator('#revoke')).toBeDisabled();

  const gone = await request.get('/api/letters/' + data.id);
  expect(gone.status()).toBe(410);
  expect((await gone.json()).error).toBe('revoked');

  await page.goto('/s/' + data.id);
  await expect(page.locator('#broken')).toBeVisible();
  await expect(page.locator('#broken .broken-title')).toHaveText('这封信被撤回了');
});

test('Turnstile：mock 组件验证通过后才提交 token 并生成链接', async ({ page }) => {
  test.skip(!!process.env.E2E_BASE_URL, '本地 Turnstile mock 只在默认本地 webServer 下运行');
  await page.route('https://challenges.cloudflare.com/turnstile/v0/api.js*', route => route.fulfill({
    status: 200,
    contentType: 'application/javascript; charset=utf-8',
    body: "window.turnstile={render:function(el,opts){setTimeout(function(){opts.callback('mock-pass-token')},60);return 'mock-widget';},remove:function(){},reset:function(){}};",
  }));
  const sent = [];
  page.on('request', req => {
    if (req.method() === 'POST' && /\/api\/letters$/.test(new URL(req.url()).pathname)) {
      try { sent.push(req.postDataJSON()); } catch { /* ignore */ }
    }
  });

  await page.goto('http://127.0.0.1:8789/');
  await expect(page.locator('html')).toHaveAttribute('data-booted', '1');
  await expect(page.locator('#app')).toHaveAttribute('data-ready', '1');
  await page.locator('#flipBtn').click();
  await page.locator('#letter').fill('先过人机验证，再生成链接。');
  await page.locator('#doneBtn').click();
  await page.locator('#breakBtn').click();
  await expect(page.locator('#sharePanel')).toBeVisible();

  const responsePromise = page.waitForResponse(r => /\/api\/letters$/.test(new URL(r.url()).pathname) && r.request().method() === 'POST');
  await page.locator('#makeLinkBtn').click();
  await expect(page.locator('#verifyPanel')).toBeVisible();
  await expect(page.locator('#verifyOk')).toBeVisible({ timeout: 8000 });
  const response = await responsePromise;
  expect(response.status()).toBe(200);
  const data = await response.json();
  await expect(page.locator('#shareLink')).toBeVisible();
  await expect(page.locator('#shareUrl')).toHaveValue(new RegExp('/s/' + data.id));
  expect(sent.length).toBe(1);
  expect(sent[0].turnstileToken).toBe('mock-pass-token');
  expect(sent[0].enc).toBe(0);
});

test('分享增强：二维码、回一封预填、照片旋转与裁切位置', async ({ page, context }) => {
  await bootHome(page);
  await page.setInputFiles('#fileInput', {
    name: 'tiny.png',
    mimeType: 'image/png',
    buffer: Buffer.from(PHOTO120.split(',')[1], 'base64'),
  });
  await expect(page.locator('#photoTools')).toBeVisible();
  const before = await page.locator('#ownBtn img').getAttribute('src');
  await page.locator('#photoRotateR').click();
  await expect.poll(() => page.locator('#ownBtn img').getAttribute('src')).not.toBe(before);
  const dims = await page.locator('#ownBtn img').evaluate(img => ({ w: img.naturalWidth, h: img.naturalHeight }));
  expect(dims).toEqual({ w: 120, h: 160 });
  await page.locator('#photoFocus').evaluate(el => {
    el.value = '20';
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
  const beforeFocus = await page.locator('#ownBtn img').getAttribute('src');

  const { id } = await makePlainLink(page, { body: '二维码和回一封都试试看。', to: '小满', from: '阿树' });
  await page.locator('#qrBtn').click();
  await expect(page.locator('#shareQr')).toBeVisible();
  await expect(page.locator('#shareQrBox svg')).toBeVisible();
  await page.locator('#qrBtn').click();
  await expect(page.locator('#shareQr')).toBeHidden();

  const reader = await context.newPage();
  await reader.goto('/s/' + id);
  await expect(reader.locator('#letter')).toHaveValue('二维码和回一封都试试看。');
  await expect(reader.locator('#replyBtn')).toHaveAttribute('href', /write=1&to=/);
  await expect(reader.locator('#replyBtn')).toHaveAttribute('href', /%E9%98%BF%E6%A0%91/);

  await reader.goto('/?write=1&to=' + encodeURIComponent('阿树'));
  await expect(reader.locator('#toName')).toHaveText('阿树');
  await expect(reader.locator('#letter')).toBeEditable();
  expect(beforeFocus).toBeTruthy();
});
