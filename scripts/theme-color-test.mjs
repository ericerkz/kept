// node scripts/theme-color-test.mjs   (needs `npm run build` first)
// #214: installed apps colour the status and navigation bars from
// <meta name="theme-color">. It must match the theme in use: dark grey in dark
// mode, the brand yellow in light mode, whether chosen or following the system.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { startFixture } from '../test-support/session-fixture.cjs';

const DARK = '#202124', LIGHT = '#feefc3';
const fixture = await startFixture();
let browser;
try {
  const credentials = { username: 'theme-colour', password: 'theme-colour-password' };
  let token;
  const api = async (path, body, method = body ? 'POST' : 'GET') => {
    const response = await fetch(`${fixture.origin}/api${path}`, { method,
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: body ? JSON.stringify(body) : undefined });
    assert.ok(response.ok, `${method} ${path}: ${response.status}`);
    return response.status === 204 ? null : response.json();
  };
  await api('/setup/admin', credentials);
  token = (await api('/auth/login', credentials)).token;
  await api('/users/me/mark-demo-notes-created', {});

  // The colour the browser would use: the first theme-color tag whose media matches.
  const barColor = page => page.evaluate(() => [...document.querySelectorAll('meta[name="theme-color"]')]
    .find(meta => !meta.media || matchMedia(meta.media).matches)?.content);
  const isLight = page => page.evaluate(() => document.body.classList.contains('light-theme'));

  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ serviceWorkers: 'block', colorScheme: 'dark', viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  await context.addInitScript(() => localStorage.setItem('kept_notification_permission_prompt_dismissed', '1'));
  const page = await context.newPage();
  page.setDefaultTimeout(15000);
  // Change the device's appearance. The page renders a couple of frames first:
  // Chromium doesn't tell a listener made during startup about a change emulated
  // before its first frames, which a real device never does.
  const frames = () => page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
  const setDevice = async colorScheme => { await frames(); await page.emulateMedia({ colorScheme }); await frames(); };

  // Before signing in, the device's appearance decides.
  await page.goto(fixture.origin, { waitUntil: 'domcontentloaded' });
  assert.equal(await barColor(page), DARK, 'dark device: dark bars on the sign-in page');
  await setDevice('light');
  await page.waitForFunction(() => document.body.classList.contains('light-theme'));
  assert.equal(await barColor(page), LIGHT, 'light device: yellow bars');
  await setDevice('dark');
  await page.waitForFunction(() => !document.body.classList.contains('light-theme'));

  // A chosen theme wins over the device's appearance.
  await api('/users/me/preferences', { theme: 'light', followSystemTheme: false }, 'PATCH');
  await page.getByLabel('Username', { exact: true }).fill(credentials.username);
  await page.getByLabel('Password', { exact: true }).fill(credentials.password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.locator('app-notes').waitFor();
  assert.equal(await isLight(page), true);
  assert.equal(await barColor(page), LIGHT, 'chosen light theme on a dark device: yellow bars');

  await api('/users/me/preferences', { theme: 'dark', followSystemTheme: false }, 'PATCH');
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.locator('app-notes').waitFor();
  await page.waitForFunction(() => !document.body.classList.contains('light-theme'));
  await setDevice('light');
  assert.equal(await barColor(page), DARK, 'chosen dark theme on a light device: dark bars');

  // Following the system: the bars change along with the device.
  await api('/users/me/preferences', { followSystemTheme: true }, 'PATCH');
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.locator('app-notes').waitFor();
  await page.waitForFunction(() => document.body.classList.contains('light-theme'));
  assert.equal(await barColor(page), LIGHT);
  await setDevice('dark');
  await page.waitForFunction(() => !document.body.classList.contains('light-theme'));
  assert.equal(await barColor(page), DARK, 'switching the device to dark updates the bars live');
  console.log('PASS theme-color follows the sign-in page, chosen themes and the system appearance, live');
} finally {
  await browser?.close();
  await fixture.close();
}
