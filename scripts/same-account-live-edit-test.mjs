import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { startFixture } from '../test-support/session-fixture.cjs';

// Run after npm run build. A note open in the editor shows edits made with the
// same account on another device, without being closed, and its own saves
// coming back never replace text typed since.
const fixture = await startFixture();
let browser;
try {
  const credentials = { username: 'owner', displayName: 'Owner', password: 'test-password-123' };
  const api = async (path, method = 'GET', body, token) => {
    const response = await fetch(fixture.origin + '/api' + path, {
      method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: body ? JSON.stringify(body) : undefined
    });
    assert.ok(response.ok, `${path}: ${response.status}`);
    return response.status === 204 ? null : response.json();
  };
  await api('/setup/admin', 'POST', credentials);
  await fixture.sql('UPDATE users SET demoNotesCreatedAt = ?', [new Date().toISOString()]);
  const { token } = await api('/auth/login', 'POST', credentials);
  browser = await chromium.launch({ headless: true });

  async function signedInContext() {
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, serviceWorkers: 'block' });
    await context.addInitScript(() => localStorage.setItem('kept_notification_permission_prompt_dismissed', '1'));
    const session = await (await context.request.get(fixture.origin + '/api/auth/browser/session')).json();
    assert.ok((await context.request.post(fixture.origin + '/api/auth/browser/login', {
      data: credentials, headers: { 'X-CSRF-Token': session.csrfToken, Origin: fixture.origin }
    })).ok());
    return context;
  }
  async function openNote(context, id) {
    const page = await context.newPage();
    page.setDefaultTimeout(10000);
    page.on('pageerror', error => console.error('Browser error:', error));
    await page.route(/https:\/\/(fonts\.|cdn\.jsdelivr)/, route => route.abort());
    await page.goto(fixture.origin, { waitUntil: 'domcontentloaded' });
    await page.locator(`app-notes .note-container[data-note-id="${id}"] .title`).click();
    const editor = page.locator('app-input .note-main:visible').last();
    const body = editor.locator('.note-body[contenteditable]:not(.note-body-after)');
    await body.waitFor();
    return { page, editor, body };
  }
  async function typeAtEnd(target, text) {
    await target.body.click();
    await target.page.keyboard.press('ControlOrMeta+End');
    await target.page.keyboard.type(text);
  }
  const storedBody = async id => (await fixture.sql('SELECT noteBody FROM notes WHERE id = ?', [id]))[0].noteBody;

  const laptop = await signedInContext();
  const phone = await signedInContext();
  for (const where of ['another device']) {
    const note = await api('/notes', 'POST', {
      noteTitle: `Shopping (${where})`, noteBody: '<div>Milk</div>', isCbox: false, pinned: false,
      bgColor: '', bgImage: '', checkBoxes: [], images: [], labels: [], archived: false, trashed: false
    }, token);
    const id = note.id;
    const open = await openNote(laptop, id);
    const other = await openNote(phone, id);

    // An edit elsewhere appears in the open note while it stays open.
    await typeAtEnd(other, ' and eggs');
    await other.editor.getByRole('button', { name: 'Close', exact: true }).click();
    await assert.doesNotReject(open.body.filter({ hasText: 'Milk and eggs' }).waitFor({ timeout: 10000 }),
      `the open note shows the edit from ${where}`);

    // Then typing in the open note keeps both, and its own saves coming back
    // don't undo what's typed after them.
    await typeAtEnd(open, ' and bread');
    await open.page.waitForTimeout(1500);
    await typeAtEnd(open, ' and tea');
    await open.page.waitForTimeout(2500);
    assert.match(await open.body.innerText(), /Milk and eggs and bread and tea/, `typing stays after own saves (${where})`);
    await open.editor.getByRole('button', { name: 'Close', exact: true }).click();
    for (let i = 0; i < 50 && !/and tea/.test(await storedBody(id)); i++) await open.page.waitForTimeout(200);
    assert.match(await storedBody(id), /Milk and eggs and bread and tea/, `the server has every edit (${where})`);
    await open.page.close();
    await other.page.close();
    console.log(`Open note took the edit from ${where} and kept its own typing.`);
  }
  await laptop.close();
  await phone.close();
} finally {
  await browser?.close();
  await fixture.close();
}
