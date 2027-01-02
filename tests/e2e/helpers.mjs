import { expect } from '@playwright/test';

export const LETTER_BODY = '海边的夕阳落在你肩上。';

export async function openShareMore(page, which = 'opts') {
  const toggle = page.locator(which === 'link' ? '#linkMoreToggle' : '#optsMoreToggle');
  const panel = page.locator(which === 'link' ? '#linkMore' : '#optsMore');
  if (await panel.isHidden()) await toggle.click();
  await expect(panel).toBeVisible();
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
}

export async function bootHome(page, path = '/') {
  await page.goto(path);
  await expect(page.locator('html')).toHaveAttribute('data-booted', '1');
  await expect(page.locator('#app')).toHaveAttribute('data-ready', '1');
}

export async function openWriting(page) {
  await page.locator('#flipBtn').click();
  await expect(page.locator('#letter')).toBeEditable();
  await expect(page.locator('#doneBtn')).toBeVisible();
}

export async function composeAndShare(page, { body = LETTER_BODY, to = '小满', from = '阿树' } = {}) {
  await bootHome(page);
  await openWriting(page);
  if (to) await page.locator('#toName').fill(to);
  if (from) await page.locator('#fromName').fill(from);
  await page.locator('#letter').fill(body);
  await page.locator('#doneBtn').click();
  await page.locator('#breakBtn').click();
  await expect(page.locator('#sharePanel')).toBeVisible();
  await expect(page.locator('#shareOpts')).toBeVisible();
}

export function letterIdFromUrl(url) {
  const m = /\/s\/([a-z0-9]{6,16})/.exec(url || '');
  return m ? m[1] : '';
}

export async function makePlainLink(page, opts = {}) {
  await composeAndShare(page, opts);
  const responsePromise = page.waitForResponse(r => /\/api\/letters$/.test(new URL(r.url()).pathname) && r.request().method() === 'POST');
  await page.locator('#makeLinkBtn').click();
  const response = await responsePromise;
  expect(response.status()).toBe(200);
  const data = await response.json();
  await expect(page.locator('#shareLink')).toBeVisible();
  await expect(page.locator('#shareUrl')).toHaveValue(new RegExp('/s/' + data.id));
  return { data, id: data.id };
}

export async function makeEncryptedLink(page, pass, opts = {}) {
  await composeAndShare(page, opts);
  await openShareMore(page);
  await page.locator('#passToggle').click();
  await expect(page.locator('#passBox')).toBeVisible();
  await page.locator('#sharePass').fill(pass);
  const requestPromise = page.waitForRequest(r => /\/api\/letters$/.test(new URL(r.url()).pathname) && r.method() === 'POST');
  const responsePromise = page.waitForResponse(r => /\/api\/letters$/.test(new URL(r.url()).pathname) && r.request().method() === 'POST');
  await page.locator('#makeLinkBtn').click();
  const req = await requestPromise;
  const response = await responsePromise;
  expect(response.status()).toBe(200);
  const data = await response.json();
  await expect(page.locator('#shareLink')).toBeVisible();
  await expect(page.locator('#shareUrl')).toHaveValue(new RegExp('/s/' + data.id));
  return { data, id: data.id, requestBody: req.postDataJSON() };
}
