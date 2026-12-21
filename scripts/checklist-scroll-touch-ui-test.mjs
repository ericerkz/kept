import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { startFixture } from '../test-support/session-fixture.cjs';

// A scroll that starts on a checklist checkbox, or on a card's delete button,
// leaves the item alone; a tap still ticks or deletes it (#250).
const fixture = await startFixture();
let browser;
try {
  const credentials = { username: 'scroll-touch', password: 'isolated-scroll-touch-password' };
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
  const items = Array.from({ length: 24 }, (_, index) => ({ id: index + 1, data: `Item ${index + 1}`, done: false }));
  const note = await api('/notes', { noteTitle: 'Scroll test list', noteBody: '', isCbox: true, labels: [], images: [], checkBoxes: items });
  const saved = async () => (await api(`/notes/${note.id}`)).checkBoxes;

  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, serviceWorkers: 'block' });
  const session = await (await context.request.get(fixture.origin + '/api/auth/browser/session')).json();
  assert.ok((await context.request.post(fixture.origin + '/api/auth/browser/login', {
    data: credentials, headers: { 'X-CSRF-Token': session.csrfToken, Origin: fixture.origin }
  })).ok());
  await context.addInitScript(() => localStorage.setItem('kept_notification_permission_prompt_dismissed', '1'));
  const page = await context.newPage();
  page.setDefaultTimeout(15000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const cdp = await context.newCDPSession(page);
  const centre = async locator => {
    await locator.scrollIntoViewIfNeeded();
    const box = await locator.boundingBox();
    return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  };
  // A finger that lands on the control and drags upwards, as when scrolling.
  async function scrollFrom(locator) {
    const { x, y } = await centre(locator);
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
    for (let step = 1; step <= 8; step++) {
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y: y - step * 20 }] });
    }
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await page.waitForTimeout(600);
  }
  async function until(check, message) {
    for (let attempt = 0; attempt < 40; attempt++) {
      if (await check()) return;
      await page.waitForTimeout(200);
    }
    assert.fail(message);
  }
  async function tap(locator) {
    const { x, y } = await centre(locator);
    await page.touchscreen.tap(x, y);
  }

  // Note cards in the list.
  await page.goto(fixture.origin);
  const card = page.locator('app-notes .note-container').filter({ hasText: 'Scroll test list' }).first();
  const cardRow = text => card.locator('.overview-cbox-row').filter({ has: page.locator('.overview-cbox-content', { hasText: new RegExp(`^${text}$`) }) });
  await cardRow('Item 2').waitFor();
  await page.waitForTimeout(500);
  await scrollFrom(cardRow('Item 2').locator('.cbox-icon'));
  assert.equal((await saved()).find(item => item.data === 'Item 2').done, false, 'scrolling from a card checkbox leaves it unticked');
  // Phones keep showing the delete button of the row last touched, as if hovered.
  await page.addStyleTag({ content: '.overview-cbox-row .cbox-cancel-icon { visibility: visible !important; }' });
  await scrollFrom(cardRow('Item 3').locator('.cbox-cancel-icon'));
  assert.ok((await saved()).some(item => item.data === 'Item 3'), 'scrolling from a card delete button keeps the item');
  assert.equal(await card.count(), 1);
  assert.equal(await page.locator('app-input .cbox-container').count(), 0, 'the scroll did not open the note');
  await tap(cardRow('Item 3').locator('.cbox-cancel-icon'));
  await until(async () => !(await saved()).some(item => item.data === 'Item 3'), 'tapping a card delete button still deletes');
  await tap(cardRow('Item 2').locator('.cbox-icon'));
  await until(async () => (await saved()).find(item => item.data === 'Item 2').done, 'tapping a card checkbox still ticks it');

  // The open note.
  await page.reload();
  await page.getByText('Scroll test list', { exact: true }).first().click();
  const editorRow = text => page.locator('app-input .cbox-container').filter({ has: page.locator('.cbox-note', { hasText: new RegExp(`^${text}$`) }) });
  await editorRow('Item 5').waitFor();
  await page.waitForTimeout(800);
  for (const text of ['Item 5', 'Item 6']) {
    await scrollFrom(editorRow(text).locator('.cbox-icon'));
    assert.equal(await editorRow(text).locator('.cbox-icon.done').count(), 0, `scrolling from ${text}'s checkbox leaves it unticked`);
  }
  await tap(editorRow('Item 5').locator('.cbox-icon'));
  await page.locator('app-input .cbox-icon.done').first().waitFor();
  assert.equal(await page.locator('app-input .cbox-container:has(.cbox-icon.done)').filter({ hasText: 'Item 6' }).count(), 0);
  assert.deepEqual(errors, []);
  console.log('Checklist touch: scrolls from checkboxes and card delete buttons change nothing, and taps still work.');
} finally {
  await browser?.close();
  await fixture.close();
}
