// node scripts/whats-new-ui-test.mjs   (needs `npm run build` first)
// On a managed server, after an update, every signed-in user sees one line,
// "Kept was updated to X", linking to the release, until they dismiss it.
// It waits while a plan notice is showing: one banner at a time.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { startFixture } from '../test-support/session-fixture.cjs';

const fixture = await startFixture({ env: { KEPT_MANAGED_HOSTING: '1' } });
let browser;
try {
  const port = new URL(fixture.origin).port;
  const appOrigin = `http://localhost:${port}`, server = `http://127.0.0.1:${port}`;
  const post = async (path, body, token) => (await fetch(`${server}/api${path}`, { method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) })).json();
  await post('/setup/admin', { username: 'owner', password: 'owner-test-password' });
  const owner = (await post('/auth/login', { username: 'owner', password: 'owner-test-password' })).token;
  await post('/users', { username: 'member', password: 'member-test-password' }, owner);
  const updatedTo = version => fixture.sql('INSERT OR REPLACE INTO app_settings (key, value) VALUES (?, ?)',
    ['updated_to', JSON.stringify({ version, at: new Date().toISOString() })]);
  const notice = { kind: 'ending', endsAt: new Date(Date.now() + 5 * 86400000).toISOString(), deletesAt: null, dismissible: true, actionUrl: 'https://account.example.test/plan' };

  browser = await chromium.launch({ headless: true });
  for (const [label, user, width, height, native, version] of [
    ['desktop member', 'member', 1280, 800, null, '1.9.9'],
    ['phone web owner', 'owner', 390, 844, null, '1.9.10'],
    ['iOS app member', 'member', 390, 844, 'ios', '1.9.11']]) {
    await updatedTo(version);
    const context = await browser.newContext({ serviceWorkers: 'block', viewport: { width, height }, ...(width < 600 ? { isMobile: true, hasTouch: true } : {}) });
    await context.addInitScript(({ native, server }) => {
      localStorage.setItem('kept_notification_permission_prompt_dismissed', '1');
      if (native) { window.KEPT_API_URL = server; window.CapacitorCustomPlatform = { name: native, plugins: {} }; }
    }, { native, server });
    // Start with a plan notice showing.
    let planNotice = true;
    await context.route('**/api/settings/managed-hosting', async route => {
      const response = await route.fetch();
      route.fulfill({ response, json: { ...(await response.json()), notice: planNotice ? notice : null } });
    });
    const page = await context.newPage();
    page.setDefaultTimeout(15000);
    await page.goto(native ? appOrigin : `${fixture.origin}/login`);
    await page.getByLabel('Username', { exact: true }).fill(user);
    await page.getByLabel('Password', { exact: true }).fill(`${user}-test-password`);
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await page.locator('app-notes').waitFor();

    const plan = page.locator('.plan-notice:not(.whats-new)');
    const line = page.locator('.plan-notice.whats-new');
    await plan.waitFor();
    await page.waitForTimeout(500);
    assert.equal(await line.count(), 0, `${label}: waits while the plan notice shows`);
    await plan.locator('.plan-notice-dismiss').click();

    await line.waitFor();
    assert.equal((await line.locator('p').innerText()).trim(), `Kept was updated to ${version}.`);
    const link = line.getByRole('link', { name: 'See what’s new' });
    assert.equal(await link.getAttribute('href'), `https://github.com/ericerkz/kept/releases/tag/v${version}`);
    assert.equal(await link.getAttribute('target'), '_blank');
    const box = await line.boundingBox();
    const bar = await page.locator('app-navbar .main-container').first().boundingBox();
    assert.ok(box.y >= bar.y + bar.height - 1, `${label}: below the toolbar`);
    for (const [x, y] of [[0.1, 0.5], [0.5, 0.5], [0.97, 0.5]]) {
      const reaches = await page.evaluate(({ x, y, r }) => !!document.elementFromPoint(r.x + r.width * x, r.y + r.height * y)?.closest('.whats-new'), { x, y, r: box });
      assert.ok(reaches, `${label}: nothing covers it at ${x},${y}`);
    }

    // Dismissed on the server: gone after a reload too.
    const dismissed = page.waitForResponse(response => response.url().endsWith('/api/whats-new/dismiss') && response.ok());
    await line.getByRole('button', { name: 'Dismiss update notice' }).click();
    await dismissed;
    assert.equal(await line.count(), 0);
    await page.reload();
    await page.locator('app-notes').waitFor();
    await page.waitForTimeout(1500);
    assert.equal(await line.count(), 0, `${label}: stays dismissed`);
    console.log(`PASS ${label}`);
    await context.close();
  }
} finally {
  await browser?.close();
  await fixture.close();
}
