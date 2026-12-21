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
    await card.waitFor();
    // Every note here is read only and the owner's, so the banner says it once:
    // no book on the cards, and no owner avatars.
    assert.equal(await card.locator('.access-mark').count(), 0, 'no book in a view-only binder');
    assert.equal(await card.locator('.shared-indicator').count(), 0, 'no owner avatar in a view-only binder');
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
  // A View member can still be let to edit one note in the binder: their row
  // shows View (from the binder), and Edit adds a share of its own.
  const kidsViewOnly = async () => (await api(`/notes/${recipe.id}`, undefined, people.Kids.token)).viewOnly;
  {
    const { context, page, errors } = await signIn('owner', desktop);
    await page.goto(`${fixture.origin}/binder/Recipes`);
    const card = page.locator(`app-notes [data-note-id="${recipe.id}"]`);
    await card.hover();
    await card.locator('.colab.pop').click();
    const menu = page.locator('.collaboratorMenu[data-is-tooltip-open="true"]');
    const kids = menu.locator('.share-user').filter({ hasText: 'Kids' });
    await kids.locator('.access-toggle').waitFor();
    assert.equal(await kids.getByRole('radio', { name: 'View' }).getAttribute('aria-checked'), 'true', 'shows the View they have from the binder');
    assert.match(await kids.innerText(), /Via Recipes/);
    // The menu sits outside the app's font rules; "Via" used to fall back to a serif.
    assert.match(await kids.locator('.share-user-via').evaluate(element => getComputedStyle(element).fontFamily), /Roboto/);
    assert.equal(await kids.locator('input[type="checkbox"]').isDisabled(), true, 'binder access is still changed in the binder');
    assert.equal(await menu.locator('.share-user').filter({ hasText: 'Sam' }).locator('.access-toggle').count(), 0, 'Edit members of the binder stay as they are');
    await kids.getByRole('radio', { name: 'Edit' }).click();
    await until(async () => (await kidsViewOnly()) === false, 'Edit for this note is saved');
    await until(async () => await kids.getByRole('radio', { name: 'Edit' }).getAttribute('aria-checked') === 'true', 'the row shows Edit');
    assert.deepEqual(errors, []);
    await context.close();
  }
  // In the view-only binder, that one note shows the Kept pencil on its avatar.
  {
    const { context, page, errors } = await signIn('kids-user', desktop);
    await page.goto(`${fixture.origin}/shared-binder/${binder.id}`);
    const card = page.locator(`app-notes [data-note-id="${recipe.id}"]`);
    await card.locator('.access-mark.can-edit').waitFor();
    assert.equal(await card.locator('.access-mark.can-edit').getAttribute('aria-label'), 'You can edit this note');
    assert.deepEqual(errors, []);
    await context.close();
  }
  {
    const { context, page, errors } = await signIn('owner', phone);
    await page.goto(`${fixture.origin}/binder/Recipes`);
    await page.locator(`app-notes [data-note-id="${recipe.id}"]`).click();
    await page.locator('app-input .note-title').filter({ hasText: 'Pancakes' }).first().waitFor();
    await page.waitForTimeout(600);
    await page.evaluate(() => {
      const buttons = [...document.querySelectorAll('app-input .mobile-icon.colab')];
      (buttons.find(button => button.closest('.modal-container')) || buttons.pop()).click();
    });
    const menu = page.locator('.collaboratorMenu[data-is-tooltip-open="true"]').first();
    const kids = menu.locator('.share-user').filter({ hasText: 'Kids' });
    await kids.locator('.access-chip').waitFor();
    assert.match(await kids.locator('.access-chip').innerText(), /Edit/);
    // Its checkbox is disabled (the access comes from the binder), so Playwright won't tap
    // inside the label on its own; a real tap on the screen still reaches the row.
    const chip = await kids.locator('.access-chip').boundingBox();
    await page.touchscreen.tap(chip.x + chip.width / 2, chip.y + chip.height / 2);
    await menu.locator('.access-sheet').waitFor();
    assert.equal(await menu.locator('.access-sheet .stop-sharing').count(), 0, 'no Stop sharing: they keep the binder');
    await menu.locator('.access-sheet .access-option').filter({ hasText: 'View' }).tap();
    await until(async () => (await kidsViewOnly()) === true, 'View goes back to the binder access');
    assert.deepEqual(errors, []);
    await context.close();
  }
  console.log('Read-only binders: Edit by default, View from the desktop toggle and the phone sheet, View members see notes read only and cannot add to the binder, and one note can still let them edit.');
} finally {
  await browser?.close();
  await fixture.close();
}
