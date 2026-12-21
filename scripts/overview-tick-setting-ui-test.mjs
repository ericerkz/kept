import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { startFixture } from '../test-support/session-fixture.cjs';

// "Tick checklist items from the notes overview" (#254): on by default; when
// it's off on a device, a checkbox on a card opens the note instead.
const fixture = await startFixture();
let browser;
try {
  const credentials = { username: 'overview-tick', password: 'isolated-overview-tick-password' };
  assert.ok((await fetch(fixture.origin + '/api/setup/admin', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(credentials)
  })).ok);
  const login = await (await fetch(fixture.origin + '/api/auth/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(credentials)
  })).json();
  async function api(path, body) {
    const response = await fetch(fixture.origin + '/api' + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { Authorization: `Bearer ${login.token}`, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    assert.ok(response.ok, await response.clone().text());
    return response.json();
  }
  await api('/users/me/mark-demo-notes-created', {});
  const note = await api('/notes', { noteTitle: 'Overview ticking', noteBody: '', isCbox: true, labels: [], images: [],
    checkBoxes: [{ id: 1, data: 'Milk', done: false }, { id: 2, data: 'Eggs', done: false }, { id: 3, data: 'Bread', done: false }] });
  const done = async text => (await api(`/notes/${note.id}`)).checkBoxes.find(item => item.data === text)?.done;

  browser = await chromium.launch({ headless: true });
  async function open(options) {
    const context = await browser.newContext({ ...options, serviceWorkers: 'block' });
    const session = await (await context.request.get(fixture.origin + '/api/auth/browser/session')).json();
    assert.ok((await context.request.post(fixture.origin + '/api/auth/browser/login', {
      data: credentials, headers: { 'X-CSRF-Token': session.csrfToken, Origin: fixture.origin }
    })).ok());
    await context.addInitScript(() => localStorage.setItem('kept_notification_permission_prompt_dismissed', '1'));
    const page = await context.newPage();
    page.setDefaultTimeout(15000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    return { context, page, errors };
  }
  const setting = page => page.locator('.preference-row').filter({ hasText: 'Tick checklist items from the notes overview' }).locator('input[type="checkbox"]');
  async function setTicking(page, enabled) {
    await page.goto(fixture.origin + '/settings', { waitUntil: 'domcontentloaded' });
    await setting(page).waitFor();
    if (await setting(page).isChecked() !== enabled) await setting(page).click();
    assert.equal(await setting(page).isChecked(), enabled);
    assert.equal(JSON.parse(await page.evaluate(() => localStorage.getItem('kept_user_preferences'))).tickChecklistFromOverview, enabled);
  }
  async function overviewBox(page, text) {
    await page.goto(fixture.origin, { waitUntil: 'domcontentloaded' });
    const card = page.locator('app-notes .note-container').filter({ hasText: 'Overview ticking' }).first();
    const row = card.locator('.overview-cbox-row').filter({ has: page.locator('.overview-cbox-content', { hasText: new RegExp(`^${text}$`) }) });
    await row.waitFor();
    await page.waitForTimeout(500);
    return row.locator('.cbox-icon');
  }
  async function until(check, message) {
    for (let attempt = 0; attempt < 40; attempt++) {
      if (await check()) return;
      await new Promise(resolve => setTimeout(resolve, 200));
    }
    assert.fail(message);
  }
  const editorOpen = page => page.locator('app-input .cbox-container').first().waitFor();
  // At the checkbox's position on screen, as a finger or pointer would: with
  // ticking off, the row beneath it takes the touch.
  async function at(locator) {
    const box = await locator.boundingBox();
    return [box.x + box.width / 2, box.y + box.height / 2];
  }

  // Touch: on by default, then turned off on this device.
  {
    const { context, page, errors } = await open({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
    await page.goto(fixture.origin + '/settings', { waitUntil: 'domcontentloaded' });
    await setting(page).waitFor();
    assert.equal(await setting(page).isChecked(), true, 'on by default');
    await setTicking(page, false);
    const milk = await overviewBox(page, 'Milk');
    await page.touchscreen.tap(...await at(milk));
    await editorOpen(page);
    assert.equal(await done('Milk'), false, 'a tap on a card checkbox opens the note and leaves the item unticked');
    // The choice stays after a reload.
    await page.goto(fixture.origin + '/settings', { waitUntil: 'domcontentloaded' });
    await setting(page).waitFor();
    assert.equal(await setting(page).isChecked(), false);
    await setTicking(page, true);
    await page.touchscreen.tap(...await at(await overviewBox(page, 'Eggs')));
    await until(async () => await done('Eggs') === true, 'turned back on, a tap ticks the item');
    assert.equal(await page.locator('app-input .cbox-container').count(), 0, 'ticking does not open the note');
    assert.deepEqual(errors, []);
    await context.close();
  }

  // Mouse: a separate device keeps its own choice.
  {
    const { context, page, errors } = await open({ viewport: { width: 1280, height: 900 } });
    await setTicking(page, false);
    await page.mouse.click(...await at(await overviewBox(page, 'Bread')));
    await editorOpen(page);
    assert.equal(await done('Bread'), false, 'a click on a card checkbox opens the note and leaves the item unticked');
    assert.deepEqual(errors, []);
    await context.close();
  }
  console.log('Overview ticking setting: on by default, off opens the note on touch and with a mouse, kept after reload, and back on ticks again.');
} finally {
  await browser?.close();
  await fixture.close();
}
