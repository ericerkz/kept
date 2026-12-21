import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { startFixture } from '../test-support/session-fixture.cjs';

// The Binders and Labels sections collapse and expand in the desktop menu,
// both when it's full width and when it's narrowed to icons. In the narrow
// menu the chevron used to turn while the list stayed open.
const fixture = await startFixture();
let browser;
try {
  const credentials = { username: 'sidebar-sections', password: 'isolated-sidebar-sections-password' };
  assert.ok((await fetch(fixture.origin + '/api/setup/admin', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(credentials) })).ok);
  const login = await (await fetch(fixture.origin + '/api/auth/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(credentials) })).json();
  const post = (path, body) => fetch(fixture.origin + '/api' + path, { method: 'POST',
    headers: { Authorization: `Bearer ${login.token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  await post('/users/me/mark-demo-notes-created', {});
  assert.ok((await post('/notes', { noteTitle: 'Filed', noteBody: '', binder: 'Work', labels: [{ name: 'Errands', added: true }], images: [], checkBoxes: [] })).ok);

  browser = await chromium.launch({ headless: true });
  for (const narrow of [true, false]) {
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, serviceWorkers: 'block' });
    const session = await (await context.request.get(fixture.origin + '/api/auth/browser/session')).json();
    assert.ok((await context.request.post(fixture.origin + '/api/auth/browser/login', {
      data: credentials, headers: { 'X-CSRF-Token': session.csrfToken, Origin: fixture.origin } })).ok());
    await context.addInitScript(narrow => {
      localStorage.setItem('kept_notification_permission_prompt_dismissed', '1');
      if (!sessionStorage.getItem('sidebar-set')) {
        localStorage.setItem('kept_sidebar_collapsed', String(narrow));
        sessionStorage.setItem('sidebar-set', '1');
      }
    }, narrow);
    const page = await context.newPage();
    page.setDefaultTimeout(15000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(fixture.origin);
    const sidebar = page.locator('app-sidenav .main-sidebar');
    await sidebar.waitFor();
    assert.equal(await sidebar.evaluate(element => element.classList.contains('close')), narrow, narrow ? 'narrow menu' : 'full menu');
    const label = narrow ? 'narrow' : 'full';
    // Let the first sync finish redrawing the menu before toggling.
    await page.waitForLoadState('networkidle');
    await page.waitForTimeout(800);
    for (const [section, list] of [['.sidenav-binders-header', '#sidebar-binders'], ['.sidenav-labels-header:not(.sidenav-binders-header)', '#sidebar-labels']]) {
      const toggle = page.locator(`app-sidenav ${section} .section-toggle`);
      const items = page.locator(`app-sidenav ${list}`);
      await items.locator('.item').first().waitFor();
      assert.equal(await items.isVisible(), true, `${label}: ${list} starts open`);
      await toggle.click();
      // Rows ease into place for 80ms on desktop; let the menu settle between clicks.
      await page.waitForTimeout(300);
      assert.equal(await toggle.getAttribute('aria-expanded'), 'false', `${label}: ${list} toggle collapses`);
      assert.equal(await items.isVisible(), false, `${label}: collapsing ${list} hides it`);
      await toggle.click();
      await page.waitForTimeout(300);
      assert.equal(await toggle.getAttribute('aria-expanded'), 'true', `${label}: ${list} toggle expands`);
      await items.locator('.item').first().waitFor();
      assert.equal(await items.isVisible(), true, `${label}: expanding ${list} shows it again`);
    }
    assert.deepEqual(errors, []);
    await context.close();
  }
  console.log('Sidebar sections: Binders and Labels collapse and expand in both the narrow and full desktop menu.');
} finally {
  await browser?.close();
  await fixture.close();
}
