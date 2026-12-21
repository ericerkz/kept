import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { startFixture } from '../test-support/session-fixture.cjs';

// View-only binder members (#138). The owner picks Edit or View per member in
// the binder sharing dialog: a toggle with a mouse, a short list of choices
// on a phone. A View member sees the binder's notes read only, and has no way
// to add notes to it.
const fixture = await startFixture();
let browser, sequence = 0, owner;
const password = 'read-only-binder-ui-password';
async function api(path, body, token = owner, method = body === undefined ? 'GET' : 'POST', status = 200) {
  const response = await fetch(fixture.origin + '/api' + path, { method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body) });
  assert.equal(response.status, status, `${method} ${path}: ${await response.clone().text()}`);
  return status === 204 ? null : response.json();
}
async function until(check, message) {
  for (let attempt = 0; attempt < 50; attempt++) {
    if (await check()) return;
    await new Promise(resolve => setTimeout(resolve, 200));
  }
  assert.fail(message);
}
async function signIn(username, options) {
  const context = await browser.newContext({ ...options, serviceWorkers: 'block' });
  const session = await (await context.request.get(fixture.origin + '/api/auth/browser/session')).json();
  assert.ok((await context.request.post(fixture.origin + '/api/auth/browser/login', {
    data: { username, password }, headers: { 'X-CSRF-Token': session.csrfToken, Origin: fixture.origin } })).ok());
  await context.addInitScript(() => localStorage.setItem('kept_notification_permission_prompt_dismissed', '1'));
  const page = await context.newPage();
  page.setDefaultTimeout(15000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(fixture.origin);
  await page.locator('app-sidenav').waitFor({ state: 'attached' });
  return { context, page, errors };
}
const desktop = { viewport: { width: 1280, height: 900 } };
const phone = { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true };
try {
  await api('/setup/admin', { username: 'owner', password }, undefined, 'POST', 201);
  owner = (await api('/auth/login', { username: 'owner', password })).token;
  await api('/users/me/mark-demo-notes-created', {});
  const people = {};
  for (const [username, displayName] of [['kids-user', 'Kids'], ['sam-user', 'Sam']]) {
    people[displayName] = await api('/users', { username, displayName, password }, owner, 'POST', 201);
    people[displayName].token = (await api('/auth/login', { username, password })).token;
    await api('/users/me/mark-demo-notes-created', {}, people[displayName].token);
  }
  const operationId = `binder-${++sequence}`;
  const binder = (await api('/sync/mutations', { protocolVersion: 2, mutations: [{ type: 'binder.upsert', syncId: 'binder-recipes',
    payload: { name: 'Recipes' }, operationId, lww: { physicalMs: Date.now(), logical: sequence, deviceId: 'ui', operationId } }] })).results[0];
  const recipe = await api('/notes', { noteTitle: 'Pancakes', noteBody: 'Flour and eggs', binder: 'Recipes', labels: [], images: [], checkBoxes: [] }, owner, 'POST', 201);
  const access = async () => Object.fromEntries((await api(`/binders/${binder.id}/members`)).members.map(member => [member.displayName, member.access]));
  browser = await chromium.launch({ headless: true });

  // The owner on a computer shares the binder: Edit by default, View for Kids.
  {
    const { context, page, errors } = await signIn('owner', desktop);
    await page.getByRole('button', { name: 'Edit binders', exact: true }).click();
    await page.getByRole('button', { name: /^(Share|People in) Recipes$/ }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByText('People with View can see its notes', { exact: false }).waitFor();
    const row = name => dialog.locator('label').filter({ hasText: name });
    await row('Kids').getByRole('checkbox').check();
    await row('Sam').getByRole('checkbox').check();
    assert.equal(await row('Kids').getByRole('radio', { name: 'Edit' }).getAttribute('aria-checked'), 'true', 'new members can edit');
    await row('Kids').getByRole('radio', { name: 'View' }).click();
    assert.equal(await row('Kids').getByRole('checkbox').isChecked(), true, 'the toggle did not remove them');
    await dialog.getByRole('button', { name: 'Save', exact: true }).click();
    await dialog.waitFor({ state: 'hidden' });
    assert.deepEqual(await access(), { Kids: 'view', Sam: 'edit' });
    assert.deepEqual(errors, []);
    await context.close();
  }

  // The owner on a phone: tapping a member opens their choices.
  {
    const { context, page, errors } = await signIn('owner', phone);
    await page.locator('app-navbar .pic-container').click();
    await page.getByRole('button', { name: 'Edit binders', exact: true }).click();
    await page.getByRole('button', { name: /^(Share|People in) Recipes$/ }).click();
    const dialog = page.getByRole('dialog');
    const sam = dialog.locator('label').filter({ hasText: 'Sam' });
    await sam.locator('.access-chip').waitFor();
    await sam.locator('.member-name').tap();
    await dialog.locator('.access-sheet').waitFor();
    await dialog.locator('.access-sheet .access-option').filter({ hasText: 'View' }).tap();
    assert.equal(await sam.getByRole('checkbox').isChecked(), true, 'tapping a member did not remove them');
    await dialog.getByRole('button', { name: 'Save', exact: true }).tap();
    await dialog.waitFor({ state: 'hidden' });
    assert.deepEqual(await access(), { Kids: 'view', Sam: 'view' });
    await api(`/binders/${binder.id}/members`, { userIds: [people.Kids.id, people.Sam.id], viewOnlyUserIds: [people.Kids.id] }, owner, 'PUT');
    assert.deepEqual(errors, []);
    await context.close();
  }

  // Kids see the binder read only, and can't add to it.
  const before = await api(`/notes/${recipe.id}`);
  const ownNote = await api('/notes', { noteTitle: 'My own note', noteBody: '', labels: [], images: [], checkBoxes: [] }, people.Kids.token, 'POST', 201);
  {
    const { context, page, errors } = await signIn('kids-user', desktop);
    const sidebarBinder = page.locator('app-sidenav .received-binder').filter({ hasText: 'Recipes' });
    await sidebarBinder.locator('.binder-view-only').waitFor();
    await sidebarBinder.click();
    await page.locator('.view-only-binder').waitFor();
    assert.equal(await page.locator('app-input.desktop-placeholder-input').count(), 0, 'no Take a note bar in the binder');
    const card = page.locator(`app-notes [data-note-id="${recipe.id}"]`);
    await card.locator('.mini-glyph.view-only').waitFor();
    await card.click();
    await page.locator('app-input.view-only .view-only-pill').waitFor();
    assert.equal(await page.locator('app-input.view-only .note-body[contenteditable]').first().getAttribute('contenteditable'), 'false');
    await page.locator('app-input.view-only .close-btn').click();
    // Recipes isn't offered as somewhere to move their own note.
    await page.goto(fixture.origin);
    await page.locator(`app-notes [data-note-id="${ownNote.id}"]`).click();
    await page.locator('.modal-container app-input .note-title').filter({ hasText: 'My own note' }).waitFor();
    await page.waitForTimeout(400);
    await page.evaluate(() => [...document.querySelectorAll('app-input .more.pop')].find(button => button.closest('.modal-container'))?.click());
    await page.locator('.moreMenu[data-is-tooltip-open="true"]').getByText('Move to binder').click();
    const binderMenu = page.locator('.binderMenu[data-is-tooltip-open="true"]');
    await binderMenu.waitFor();
    assert.equal(await binderMenu.locator('.binder-choice').filter({ hasText: 'Recipes' }).count(), 0, 'a view-only binder is not a destination');
    const after = await api(`/notes/${recipe.id}`);
    assert.deepEqual([after.noteBody, after.updatedAt], [before.noteBody, before.updatedAt], 'the binder note is unchanged');
    assert.deepEqual(errors, []);
    await context.close();
  }

  // On a phone there's no new-note button in the binder either.
  {
    const { context, page, errors } = await signIn('kids-user', phone);
    await page.goto(`${fixture.origin}/shared-binder/${binder.id}`);
    await page.locator('.view-only-binder').waitFor();
    assert.equal(await page.locator('.mobile-compose-fab').count(), 0);
    assert.deepEqual(errors, []);
    await context.close();
  }
  console.log('Read-only binders: Edit by default, View from the desktop toggle and the phone sheet, and View members see notes read only and cannot add to the binder.');
} finally {
  await browser?.close();
  await fixture.close();
}
