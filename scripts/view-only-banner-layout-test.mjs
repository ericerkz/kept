// node scripts/view-only-banner-layout-test.mjs   (needs `npm run build` first)
// A binder shared with you as view only shows a banner in place of "Take a
// note" (#138). In the phone apps the toolbar floats over the top of the page,
// so the banner must sit below it, not underneath, with the usual gap above the
// notes. Native shells are emulated with a custom Capacitor platform; signing
// a native shell in to a server needs its own setup, so there the banner is
// placed where the app puts it, on the device workspace, and gets the same
// styles. The web case opens a real view-only binder.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { startFixture } from '../test-support/session-fixture.cjs';

const fixture = await startFixture();
let browser, owner;
const password = 'view-only-banner-layout-password';
async function api(path, body, token = owner, method = body === undefined ? 'GET' : 'POST', status = 200) {
  const response = await fetch(fixture.origin + '/api' + path, { method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body) });
  assert.equal(response.status, status, `${method} ${path}: ${await response.clone().text()}`);
  return status === 204 ? null : response.json();
}
try {
  await api('/setup/admin', { username: 'owner', displayName: 'Eric', password }, undefined, 'POST', 201);
  owner = (await api('/auth/login', { username: 'owner', password })).token;
  await api('/users/me/mark-demo-notes-created', {});
  const viewer = await api('/users', { username: 'viewer-user', displayName: 'Abby', password }, owner, 'POST', 201);
  await api('/users/me/mark-demo-notes-created', {}, (await api('/auth/login', { username: 'viewer-user', password })).token);
  const operationId = 'binder-1';
  const binder = (await api('/sync/mutations', { protocolVersion: 2, mutations: [{ type: 'binder.upsert', syncId: 'binder-banner',
    payload: { name: 'Toronto Apartments' }, operationId, lww: { physicalMs: Date.now(), logical: 1, deviceId: 'ui', operationId } }] })).results[0];
  await api('/notes', { noteTitle: 'Listing', noteBody: 'In the binder', binder: 'Toronto Apartments', labels: [], images: [], checkBoxes: [] }, owner, 'POST', 201);
  await api(`/binders/${binder.id}/members`, { userIds: [viewer.id], viewOnlyUserIds: [viewer.id] }, owner, 'PUT');

  browser = await chromium.launch({ headless: true });
  for (const [platform, width, height] of [['ios', 390, 844], ['android', 412, 915], ['web', 390, 844]]) {
    const label = `${platform} ${width}x${height}`;
    const context = await browser.newContext({ serviceWorkers: 'block', viewport: { width, height }, isMobile: true, hasTouch: true });
    await context.addInitScript(name => {
      if (name !== 'web') window.CapacitorCustomPlatform = { name, plugins: {} };
      localStorage.setItem('kept_notification_permission_prompt_dismissed', '1');
    }, platform);
    const page = await context.newPage();
    page.setDefaultTimeout(15000);
    const banner = page.locator('.view-only-binder');
    if (platform === 'web') {
      const session = await (await context.request.get(fixture.origin + '/api/auth/browser/session')).json();
      assert.ok((await context.request.post(fixture.origin + '/api/auth/browser/login', {
        data: { username: 'viewer-user', password }, headers: { 'X-CSRF-Token': session.csrfToken, Origin: fixture.origin } })).ok());
      await page.goto(`${fixture.origin}/shared-binder/${binder.id}`, { waitUntil: 'domcontentloaded' });
      await banner.waitFor();
    } else {
      await page.goto(fixture.origin, { waitUntil: 'domcontentloaded' });
      await page.getByRole('button', { name: 'Use on this device', exact: true }).click();
      await page.locator('app-notes .note-container').first().waitFor();
      const dismiss = page.locator('.device-sync-invite .device-sync-invite-dismiss');
      if (await dismiss.count()) { await dismiss.click(); await page.locator('.device-sync-invite').waitFor({ state: 'detached' }); }
      await page.evaluate(() => {
        const notes = document.querySelector('app-main .padding > app-notes');
        const scope = [...notes.parentElement.attributes].find(a => a.name.startsWith('_ngcontent'))?.name;
        const div = document.createElement('div');
        div.className = 'view-only-binder';
        if (scope) div.setAttribute(scope, '');
        div.textContent = 'Shared by Eric as view only. You can see its notes and pin them, but not change them or add notes to this binder.';
        notes.parentElement.insertBefore(div, notes);
      });
      await banner.waitFor();
    }
    await page.locator('app-notes .note-container').first().waitFor();
    await page.waitForTimeout(500);
    const bar = await page.locator('app-navbar .main-container').first().boundingBox();
    const box = await banner.boundingBox();
    const notesTop = await page.locator('app-notes .main-container').first().evaluate(el => {
      const first = el.querySelector('.note-container, h2, h3, .section-title, .pinned-title, [class*="title"]');
      return (first || el).getBoundingClientRect().top;
    });
    assert.ok(box.y >= bar.y + bar.height, `${label}: the banner (${box.y}) is below the toolbar (${bar.y + bar.height})`);
    assert.ok(notesTop > box.y + box.height, `${label}: the notes start below the banner`);
    assert.ok(notesTop - (box.y + box.height) <= 60, `${label}: without a large gap (${Math.round(notesTop - box.y - box.height)}px)`);
    console.log(`PASS ${label}: the view-only banner sits below the toolbar`);
    await context.close();
  }
} finally {
  await browser?.close();
  await fixture.close();
}
