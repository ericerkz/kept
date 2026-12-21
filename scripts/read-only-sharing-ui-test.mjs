import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { startFixture } from '../test-support/session-fixture.cjs';

// View-only sharing (#138). The owner picks Edit or View per person: a toggle
// on the row with a mouse, a short list of choices on touch screens. A viewer
// can read and pin the note, but nothing they do changes it.
const fixture = await startFixture();
let browser;
try {
  const password = 'read-only-sharing-ui-password';
  const accounts = { owner: { username: 'owner', displayName: 'Owner', password } };
  assert.ok((await fetch(fixture.origin + '/api/setup/admin', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(accounts.owner) })).ok);
  const tokenFor = async credentials => (await (await fetch(fixture.origin + '/api/auth/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(credentials) })).json()).token;
  const ownerToken = await tokenFor(accounts.owner);
  async function api(path, body, token = ownerToken, method = body === undefined ? 'GET' : 'POST') {
    const response = await fetch(fixture.origin + '/api' + path, { method,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    assert.ok(response.ok, `${method} ${path}: ${await response.clone().text()}`);
    return response.status === 204 ? null : response.json();
  }
  const ids = {};
  for (const name of ['Jo', 'Sam']) {
    accounts[name] = { username: `${name.toLowerCase()}-user`, displayName: name, password };
    ids[name] = (await api('/users', { ...accounts[name], role: 'user' })).id;
  }
  for (const name of ['owner', 'Jo', 'Sam']) await api('/users/me/mark-demo-notes-created', {}, await tokenFor(accounts[name]));
  const note = await api('/notes', { noteTitle: 'Her list', noteBody: '', isCbox: true, labels: [], images: [],
    checkBoxes: [{ id: 1, data: 'Milk', done: false }, { id: 2, data: 'Eggs', done: false }] });
  const access = async () => Object.fromEntries((await api(`/notes/${note.id}/collaborators`)).map(person => [person.displayName, person.access]));
  async function until(check, message) {
    for (let attempt = 0; attempt < 50; attempt++) {
      if (await check()) return;
      await new Promise(resolve => setTimeout(resolve, 200));
    }
    assert.fail(message);
  }

  browser = await chromium.launch({ headless: true });
  async function open(who, options) {
    const context = await browser.newContext({ ...options, serviceWorkers: 'block' });
    const session = await (await context.request.get(fixture.origin + '/api/auth/browser/session')).json();
    assert.ok((await context.request.post(fixture.origin + '/api/auth/browser/login', {
      data: accounts[who], headers: { 'X-CSRF-Token': session.csrfToken, Origin: fixture.origin } })).ok());
    await context.addInitScript(() => localStorage.setItem('kept_notification_permission_prompt_dismissed', '1'));
    const page = await context.newPage();
    page.setDefaultTimeout(15000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(fixture.origin);
    return { context, page, errors };
  }
  const desktop = { viewport: { width: 1280, height: 900 } };
  const phone = { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true };
  async function openNote(page) {
    await page.getByText('Her list', { exact: true }).first().click();
    await page.locator('app-input .cbox-container').first().waitFor();
    await page.waitForTimeout(600);
  }
  async function openShareMenu(page, mobile) {
    await page.evaluate(mobile => {
      const buttons = [...document.querySelectorAll(mobile ? 'app-input .mobile-icon.colab' : 'app-input .colab.pop')];
      (buttons.find(button => button.closest('.modal-container')) || buttons.pop()).click();
    }, mobile);
    const menu = page.locator('app-input .collaboratorMenu[data-is-tooltip-open="true"], .collaboratorMenu[data-is-tooltip-open="true"]').first();
    await menu.locator('.share-user').filter({ hasText: 'Jo' }).waitFor();
    return menu;
  }
  const row = (menu, name) => menu.locator('.share-user').filter({ hasText: name });

  // The owner on a computer: new people start on Edit, and View is one click.
  {
    const { context, page, errors } = await open('owner', desktop);
    await openNote(page);
    const menu = await openShareMenu(page, false);
    assert.equal(await row(menu, 'Jo').locator('.access-toggle').count(), 0, 'no toggle until the note is shared with them');
    await row(menu, 'Jo').locator('input[type="checkbox"]').check();
    await row(menu, 'Sam').locator('input[type="checkbox"]').check();
    await until(async () => (await access()).Jo === 'edit' && (await access()).Sam === 'edit', 'new people can edit');
    const toggle = row(menu, 'Jo').locator('.access-toggle');
    assert.equal(await toggle.getByRole('radio', { name: 'Edit' }).getAttribute('aria-checked'), 'true');
    await toggle.getByRole('radio', { name: 'View' }).click();
    await until(async () => (await access()).Jo === 'view', 'switching Jo to View is saved');
    assert.equal(await row(menu, 'Jo').locator('input[type="checkbox"]').isChecked(), true, 'the toggle did not unshare them');
    assert.deepEqual(errors, []);
    await context.close();
  }

  // The owner on a phone: tapping someone shared with opens their choices.
  {
    const { context, page, errors } = await open('owner', phone);
    await openNote(page);
    const menu = await openShareMenu(page, true);
    assert.equal(await row(menu, 'Jo').locator('.access-chip').innerText().then(text => text.trim().split('\n')[0].trim()), 'View');
    await row(menu, 'Sam').locator('.user-name').tap();
    await menu.locator('.access-sheet').waitFor();
    await menu.locator('.access-sheet .access-option').filter({ hasText: 'View' }).tap();
    await until(async () => (await access()).Sam === 'view', 'Sam switched to View from the sheet');
    await row(menu, 'Sam').locator('.user-name').tap();
    await menu.locator('.access-sheet .access-option').filter({ hasText: 'Edit' }).tap();
    await until(async () => (await access()).Sam === 'edit', 'and back to Edit');
    assert.equal(await row(menu, 'Sam').locator('input[type="checkbox"]').isChecked(), true, 'tapping a shared person did not unshare them');
    assert.deepEqual(errors, []);
    await context.close();
  }

  // Jo can read and pin the note, but nothing she does changes it.
  const before = await api(`/notes/${note.id}`);
  const joToken = await tokenFor(accounts.Jo);
  {
    const { context, page, errors } = await open('Jo', desktop);
    const card = page.locator('app-notes .note-container').filter({ hasText: 'Her list' }).first();
    // In a mixed view a note you can only read has the book next to its pin.
    await card.locator('.access-mark.view-only').waitFor();
    assert.equal(await card.locator('.access-mark.view-only').getAttribute('aria-label'), 'View only · shared by Owner');
    const milk = card.locator('.overview-cbox-row').filter({ hasText: 'Milk' }).locator('.cbox-icon');
    const box = await milk.boundingBox();
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    await page.locator('app-input .cbox-container').first().waitFor();
    assert.equal((await api(`/notes/${note.id}`)).checkBoxes[0].done, false, 'a card checkbox opens the note instead of ticking');
    const editorRoot = page.locator('app-input.view-only');
    await editorRoot.locator('.view-only-pill').waitFor();
    assert.equal(await editorRoot.locator('.note-title').last().getAttribute('contenteditable'), 'false');
    assert.equal(await editorRoot.locator('.cbox-note[data-cbox-id]').first().getAttribute('contenteditable'), 'false');
    for (const hidden of ['.icons .color', '.icons .image', '.icons .attachment', '.cbox-cancel-icon', '.cbox-ph-container']) {
      assert.equal(await editorRoot.locator(hidden).first().isVisible().catch(() => false), false, `${hidden} is hidden`);
    }
    await editorRoot.locator('.cbox-note[data-cbox-id]').first().click();
    await page.keyboard.type('Chocolate');
    await editorRoot.locator('.pin-icon').click();
    await page.locator('app-input.view-only .close-btn').click();
    await until(async () => (await api(`/notes/${note.id}`, undefined, joToken)).pinned === true, 'her pin is saved');
    const after = await api(`/notes/${note.id}`);
    assert.deepEqual([after.noteTitle, after.checkBoxes.map(item => [item.data, item.done]), after.updatedAt],
      [before.noteTitle, before.checkBoxes.map(item => [item.data, item.done]), before.updatedAt], 'the note itself is unchanged');
    assert.equal(after.pinned, false, 'the pin is hers alone');
    await page.waitForTimeout(1500);
    assert.equal(await page.getByText('This note is view only.').count(), 0, 'nothing she did was refused, because nothing was sent');
    assert.deepEqual(errors, []);
    await context.close();
  }
  console.log('Read-only sharing: Edit by default, View from the desktop toggle and the phone sheet, and a viewer can pin but not change the note.');
} finally {
  await browser?.close();
  await fixture.close();
}
