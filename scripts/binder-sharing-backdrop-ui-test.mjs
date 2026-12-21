import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { startFixture } from '../test-support/session-fixture.cjs';

// Sharing a binder from the Edit binders dialog dims the page once, not twice,
// including while you remove someone (a click inside the sharing dialog used to
// close Edit binders under it, swapping in the sharing dialog's own darker
// layer). On a phone the menu drawer's dimming steps aside for Edit binders.
// Sharing opened on its own still dims the page.
const fixture = await startFixture();
let browser;
try {
  const credentials = { username: 'binder-backdrop', password: 'isolated-binder-backdrop-password' };
  assert.ok((await fetch(fixture.origin + '/api/setup/admin', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(credentials) })).ok);
  const login = await (await fetch(fixture.origin + '/api/auth/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(credentials) })).json();
  const call = (path, body, method = 'POST') => fetch(fixture.origin + '/api' + path, { method,
    headers: { Authorization: `Bearer ${login.token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  await call('/users/me/mark-demo-notes-created', {});
  const abby = await (await call('/users', { username: 'abby-user', displayName: 'Abby', password: credentials.password, role: 'user' })).json();
  assert.ok((await call('/notes', { noteTitle: 'Filed', noteBody: '', binder: 'Work', labels: [], images: [], checkBoxes: [] })).ok);
  const binder = (await (await call('/binders', undefined, 'GET')).json()).binders.find(item => item.name === 'Work');

  browser = await chromium.launch({ headless: true });
  for (const [name, options] of [['desktop', { viewport: { width: 1280, height: 900 } }], ['phone', { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true }]]) {
    assert.ok((await call(`/binders/${binder.id}/members`, { userIds: [abby.id] }, 'PUT')).ok);
    const context = await browser.newContext({ ...options, serviceWorkers: 'block' });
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
    // Every visible full-page dimming layer, so a second one shows up.
    const dimLayers = () => page.evaluate(() => [...document.querySelectorAll('app-sidenav .modal-container, app-sidenav .binder-sharing-backdrop, app-sidenav .sidebar-backdrop')]
      .filter(element => { const style = getComputedStyle(element); return style.display !== 'none' && style.visibility !== 'hidden' && Number(style.opacity) > 0 && style.backgroundColor !== 'rgba(0, 0, 0, 0)'; })
      .map(element => element.className.split(' ')[0]));

    if (name === 'phone') await page.locator('app-navbar .pic-container').click();
    await page.getByRole('button', { name: 'Edit binders', exact: true }).click();
    await page.getByRole('button', { name: /^(Share|People in) Work$/ }).click();
    await backdrop.waitFor();
    assert.equal(await background(), 'rgba(0, 0, 0, 0)', `${name}: sharing over Edit binders adds no second dimming layer`);
    assert.deepEqual(await dimLayers(), ['modal-container'], `${name}: one dimming layer`);

    // Removing someone keeps Edit binders open under it, still one layer.
    const row = page.getByRole('dialog').locator('label').filter({ hasText: 'Abby' });
    if (name === 'desktop') await row.getByRole('checkbox').uncheck();
    else {
      await row.locator('.member-name').tap();
      await page.locator('.access-sheet .access-option').filter({ hasText: 'Remove from binder' }).tap();
    }
    await page.waitForTimeout(300);
    assert.deepEqual(await dimLayers(), ['modal-container'], `${name}: still one dimming layer after removing someone`);
    await page.getByRole('dialog').getByRole('button', { name: 'Save', exact: true }).click();
    await backdrop.waitFor({ state: 'detached' });
    assert.deepEqual(await dimLayers(), ['modal-container'], `${name}: back on Edit binders after saving`);

    if (name === 'desktop') {
      // Opened from the menu (a binder shared with you), sharing has no dialog under it and dims the page itself.
      await page.getByRole('button', { name: /^(Share|People in) Work$/ }).click();
      await backdrop.waitFor();
      assert.notEqual(await backdrop.evaluate(element => {
        element.classList.remove('over-dialog');
        return getComputedStyle(element).backgroundColor;
      }), 'rgba(0, 0, 0, 0)', 'sharing on its own still dims the page');
      await page.keyboard.press('Escape');
      await backdrop.waitFor({ state: 'detached' });
    }
    assert.deepEqual(errors, []);
    await context.close();
  }
  console.log('Binder sharing backdrop: one dimming layer over Edit binders, including while removing someone and on a phone; sharing on its own still dims the page.');
} finally {
  await browser?.close();
  await fixture.close();
}
