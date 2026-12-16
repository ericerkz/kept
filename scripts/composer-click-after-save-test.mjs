// node scripts/composer-click-after-save-test.mjs   (needs `npm run build` first)
// #239: after saving with Cmd/Ctrl+Enter the composer stays open. Clicking a
// note then closed it on mousedown, the notes jumped up under the pointer and
// the click missed. The click now lands, clicking away still saves and closes
// the composer, and dragging a text selection out of it keeps it open.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { startFixture } from '../test-support/session-fixture.cjs';

const fixture = await startFixture();
let browser;
try {
  const credentials = { username: 'composer-click', password: 'composer-click-test-password' };
  let token;
  const api = async (path, body) => {
    const response = await fetch(fixture.origin + '/api' + path, { method: body === undefined ? 'GET' : 'POST',
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    assert.ok(response.ok, `${path} ${response.status}`);
    return response.json();
  };
  await api('/setup/admin', credentials);
  token = (await api('/auth/login', credentials)).token;
  await api('/users/me/mark-demo-notes-created', {});
  for (let index = 0; index < 4; index++) await api('/notes', { noteTitle: `Existing ${index}`, noteBody: 'body', images: [], labels: [], checkBoxes: [] });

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
  const freshPage = async () => { await page.goto(fixture.origin + '/'); await page.locator('app-notes .note-container').first().waitFor(); await page.waitForTimeout(800); };
  const composerOpen = async () => await page.locator('app-input:not(.editing) .note-main:visible').count() > 0;
  await freshPage();

  // Save with the shortcut, then press and release on the new note where it was.
  await page.getByPlaceholder('Take a note…').first().click();
  await page.locator('app-input .note-title[contenteditable]:visible').first().fill('Fresh note');
  await page.locator('app-input .note-body[contenteditable]:visible').first().fill('typed then saved with the shortcut');
  await page.keyboard.press('ControlOrMeta+Enter');
  const card = page.locator('app-notes .note-container', { hasText: 'Fresh note' }).first();
  await card.waitFor();
  await page.waitForTimeout(800);
  assert.ok(await composerOpen(), 'the composer stays open after the shortcut (#179)');
  const box = await card.locator('.note-main').boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + 20);
  await page.mouse.down();
  await page.waitForTimeout(150);
  await page.mouse.up();
  await page.locator('app-input .note-main:visible .note-title', { hasText: 'Fresh note' }).waitFor();
  console.log('PASS the note clicked after Cmd/Ctrl+Enter opens');

  // Clicking an empty part of the app still saves the typed note and closes the composer.
  await freshPage();
  await page.getByPlaceholder('Take a note…').first().click();
  await page.locator('app-input .note-title[contenteditable]:visible').first().fill('Saved by clicking away');
  await page.mouse.click(150, 700);
  await page.locator('app-notes .note-container', { hasText: 'Saved by clicking away' }).waitFor();
  assert.equal(await composerOpen(), false);
  console.log('PASS clicking away saves and closes the composer');

  // A text selection dragged out of the composer keeps it open.
  await freshPage();
  await page.getByPlaceholder('Take a note…').first().click();
  const body = page.locator('app-input .note-body[contenteditable]:visible').first();
  await body.fill('Some words to select with the mouse');
  const bodyBox = await body.boundingBox();
  await page.mouse.move(bodyBox.x + 5, bodyBox.y + bodyBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(150, 700, { steps: 8 });
  await page.mouse.up();
  await page.waitForTimeout(1000);
  assert.ok(await composerOpen(), 'the composer stays open');
  assert.match(await page.evaluate(() => String(window.getSelection())), /^Some words/);
  console.log('PASS a selection dragged out of the composer keeps it open');
  assert.deepEqual(errors, []);
} finally {
  await browser?.close();
  await fixture.close();
}
