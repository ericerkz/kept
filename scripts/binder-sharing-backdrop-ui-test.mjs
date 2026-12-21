import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { startFixture } from '../test-support/session-fixture.cjs';

// Sharing a binder from the Edit binders dialog dims the page once, not twice.
// Sharing opened on its own still dims the page.
const fixture = await startFixture();
let browser;
try {
  const credentials = { username: 'binder-backdrop', password: 'isolated-binder-backdrop-password' };
  assert.ok((await fetch(fixture.origin + '/api/setup/admin', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(credentials) })).ok);
  const login = await (await fetch(fixture.origin + '/api/auth/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(credentials) })).json();
  const post = (path, body) => fetch(fixture.origin + '/api' + path, { method: 'POST',
    headers: { Authorization: `Bearer ${login.token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  await post('/users/me/mark-demo-notes-created', {});
  assert.ok((await post('/notes', { noteTitle: 'Filed', noteBody: '', binder: 'Work', labels: [], images: [], checkBoxes: [] })).ok);

  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, serviceWorkers: 'block' });
  const session = await (await context.request.get(fixture.origin + '/api/auth/browser/session')).json();
  assert.ok((await context.request.post(fixture.origin + '/api/auth/browser/login', {
    data: credentials, headers: { 'X-CSRF-Token': session.csrfToken, Origin: fixture.origin } })).ok());
  await context.addInitScript(() => localStorage.setItem('kept_notification_permission_prompt_dismissed', '1'));
  const page = await context.newPage();
  page.setDefaultTimeout(15000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(fixture.origin);
  await page.waitForLoadState('networkidle');

  const backdrop = page.locator('app-sidenav .binder-sharing-backdrop');
  const background = () => backdrop.evaluate(element => getComputedStyle(element).backgroundColor);

  await page.getByRole('button', { name: 'Edit binders', exact: true }).click();
  await page.locator('app-sidenav .binder-share-button').first().click();
  await backdrop.waitFor();
  assert.equal(await background(), 'rgba(0, 0, 0, 0)', 'sharing over Edit binders adds no second dimming layer');
  // Opened from the menu (a binder shared with you), sharing has no dialog under it and dims the page itself.
  assert.notEqual(await backdrop.evaluate(element => {
    element.classList.remove('over-dialog');
    return getComputedStyle(element).backgroundColor;
  }), 'rgba(0, 0, 0, 0)', 'sharing on its own still dims the page');
  await page.keyboard.press('Escape');
  await backdrop.waitFor({ state: 'detached' });

  assert.deepEqual(errors, []);
  console.log('Binder sharing backdrop: one dimming layer over Edit binders, and sharing on its own still dims the page.');
} finally {
  await browser?.close();
  await fixture.close();
}
