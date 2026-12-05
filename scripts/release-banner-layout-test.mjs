// node scripts/release-banner-layout-test.mjs   (needs `npm run build` first)
// The new-release banner shows above the page for admins. Nothing may cover it:
// on desktop the side menu is fixed below the header, so it must start below
// the banner (and return to its usual place once the banner scrolls away); on
// phones the floating toolbar must not cover it either.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { startFixture } from '../test-support/session-fixture.cjs';

const fixture = await startFixture();
let browser;
try {
  const credentials = { username: 'admin', password: 'admin-test-password' };
  const api = async (path, body, token) => (await fetch(`${fixture.origin}/api${path}`, { method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) })).json();
  await api('/setup/admin', credentials);
  const { token } = await api('/auth/login', credentials);
  await api('/users/me/mark-demo-notes-created', {}, token);
  for (let i = 0; i < 24; i++) await api('/notes', { noteTitle: `Note ${i}`, noteBody: 'Some text to give the page height. '.repeat(6), isCbox: false, labels: [], images: [] }, token);
  const update = { current: '1.9.8', latest: '1.9.9', releaseUrl: 'https://github.com/ericerkz/kept/releases/tag/v1.9.9', releaseNotes: 'Fixes.',
    publishedAt: null, isOutdated: true, suppressed: false, dismissedForever: false, dismissedUntil: null, checkedAt: null, checkError: null };

  browser = await chromium.launch({ headless: true });
  for (const [label, width, height, native, outdated] of [
    ['desktop, no update', 1280, 800, null, false], ['desktop', 1280, 800, null, true],
    ['phone web', 390, 844, null, true], ['phone app', 390, 844, 'ios', true]]) {
    const context = await browser.newContext({ serviceWorkers: 'block', viewport: { width, height }, ...(width < 600 ? { isMobile: true, hasTouch: true } : {}) });
    await context.addInitScript(name => {
      localStorage.setItem('kept_notification_permission_prompt_dismissed', '1');
      if (name) window.CapacitorCustomPlatform = { name, plugins: {} };
    }, native);
    await context.route('**/api/admin/update-status', route => route.fulfill({ json: { ...update, isOutdated: outdated } }));
    const page = await context.newPage();
    page.setDefaultTimeout(15000);
    await page.goto(fixture.origin + (native ? '' : '/login'));
    if (native) await page.getByText('Your own server', { exact: true }).click();
    await page.getByLabel('Username', { exact: true }).fill(credentials.username);
    await page.getByLabel('Password', { exact: true }).fill(credentials.password);
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await page.locator('app-notes .note-container').first().waitFor();
    await page.waitForTimeout(400);
    const sidenavTop = () => page.locator('app-sidenav').first().evaluate(el => Math.round(el.getBoundingClientRect().top));

    if (!outdated) {
      assert.equal(await page.locator('.update-banner').count(), 0);
      assert.equal(await sidenavTop(), 94, `${label}: the side menu is where it always was`);
    } else {
      const banner = page.locator('.update-banner');
      await banner.waitFor();
      const box = await banner.boundingBox();
      const bar = await page.locator('app-navbar .main-container').first().boundingBox();
      assert.ok(box.y >= bar.y + bar.height - 1, `${label}: the banner is below the toolbar`);
      for (const [x, y] of [[0.05, 0.5], [0.1, 0.9], [0.5, 0.5], [0.95, 0.5]]) {
        const reaches = await page.evaluate(({ x, y, r }) => !!document.elementFromPoint(r.x + r.width * x, r.y + r.height * y)?.closest('.update-banner'), { x, y, r: box });
        assert.ok(reaches, `${label}: nothing covers the banner at ${x},${y}`);
      }
      assert.ok(await page.getByText('1.9.9', { exact: true }).isVisible(), `${label}: the version line shows`);
      if (width >= 600) {
        assert.ok(await sidenavTop() >= Math.round(box.y + box.height), `${label}: the side menu starts below the banner`);
        // Once the banner scrolls away, the menu goes back to its usual place.
        await page.mouse.wheel(0, 600);
        await page.waitForTimeout(300);
        assert.equal(await sidenavTop(), 94, `${label}: after scrolling, the side menu is back below the header`);
      }
    }
    console.log(`PASS ${label}`);
    await context.close();
  }
} finally {
  await browser?.close();
  await fixture.close();
}
