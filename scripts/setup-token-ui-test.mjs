import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { startFixture } from '../test-support/session-fixture.cjs';

// A provider's setup link carries the server's setup token after #token=.
// Kept's own setup screen sends it when creating the first account or
// restoring a backup, and takes it out of the address straight away.
const setupToken = 'setup-token-from-the-link';
const env = { KEPT_ALLOW_RESTORE: '1', KEPT_SETUP_TOKEN: setupToken };
const fixtures = await Promise.all([startFixture({ env }), startFixture({ env }), startFixture({ env }), startFixture({ env: { KEPT_ALLOW_RESTORE: '1' } })]);
const [created, refused, restored, selfHosted] = fixtures;
const credentials = { username: 'setup-link', password: 'setup-link-password-123' };
let browser;
try {
  browser = await chromium.launch({ headless: true });
  const hasUsers = async fixture => (await (await fetch(fixture.origin + '/api/setup/status')).json()).hasUsers;
  async function open(fixture, link) {
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, serviceWorkers: 'block' });
    const page = await context.newPage();
    page.setDefaultTimeout(15000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(fixture.origin + link);
    await page.waitForURL(url => url.pathname === '/setup');
    await page.locator('input[name="username"]').waitFor();
    assert.doesNotMatch(page.url(), /token/, 'the token leaves the address bar');
    return { page, errors };
  }
  async function createAccount(page) {
    await page.locator('input[name="username"]').fill(credentials.username);
    await page.locator('input[name="password"]').fill(credentials.password);
    await page.locator('input[name="confirmPassword"]').fill(credentials.password);
    await page.locator('app-setup button[type="submit"]').click();
  }

  // Opened at the site's root, the redirect to /setup still keeps the token.
  const first = await open(created, '/#token=' + setupToken);
  await createAccount(first.page);
  await first.page.waitForURL(url => url.pathname !== '/setup');
  assert.equal(await hasUsers(created), true);
  assert.deepEqual(first.errors, []);

  // Without the link, the screen shows the server's reason and nothing is created.
  const plain = await open(refused, '/setup');
  await createAccount(plain.page);
  await plain.page.getByText('A valid setup token is required to complete initial setup.').waitFor();
  assert.equal(await hasUsers(refused), false);

  // A server with no setup token works as before.
  const ordinary = await open(selfHosted, '/setup');
  await createAccount(ordinary.page);
  await ordinary.page.waitForURL(url => url.pathname !== '/setup');
  assert.equal(await hasUsers(selfHosted), true);
  assert.deepEqual(ordinary.errors, []);

  // Restoring from the setup screen sends the token too.
  const login = await (await fetch(created.origin + '/api/auth/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(credentials)
  })).json();
  const authorization = { Authorization: `Bearer ${login.token}` };
  const backup = await (await fetch(created.origin + '/api/admin/backup/now', { method: 'POST', headers: authorization })).json();
  const bytes = Buffer.from(await (await fetch(`${created.origin}/api/admin/backup/download/${backup.filename}`, { headers: authorization })).arrayBuffer());
  const restore = await open(restored, '/setup#token=' + setupToken);
  await restore.page.locator('input[name="isRestoringFromBackup"]').check();
  await restore.page.locator('.restore-upload input[type="file"]').setInputFiles({ name: 'kept.sqlite', mimeType: 'application/octet-stream', buffer: bytes });
  await restore.page.locator('.restore-upload .btn-primary').click();
  await restore.page.waitForURL(url => url.pathname === '/login');
  assert.equal(await hasUsers(restored), true);
  assert.equal((await fetch(restored.origin + '/api/auth/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(credentials)
  })).status, 200);
  assert.deepEqual(restore.errors, []);
  console.log('Setup token link: account creation, refusal without the link, restore, ordinary setup without a token, and address-bar cleanup passed.');
} finally {
  await browser?.close();
  await Promise.all(fixtures.map(fixture => fixture.close()));
}
