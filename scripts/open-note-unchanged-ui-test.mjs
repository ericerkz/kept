// Opening and closing a note isn't an edit, whatever its colour, and editing its
// text leaves the colour as it was stored. Run after npm run build.
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright';
import { startFixture } from '../test-support/session-fixture.cjs';

const fixture = await startFixture();
const browsers = [];
try {
  const owner = { username: 'owner', displayName: 'Owner', password: 'open-note-ui-password' };
  const json = { 'Content-Type': 'application/json' };
  assert.ok((await fetch(fixture.origin + '/api/setup/admin', { method: 'POST', headers: json, body: JSON.stringify(owner) })).ok);
  const session = await (await fetch(fixture.origin + '/api/auth/login', { method: 'POST', headers: json, body: JSON.stringify(owner) })).json();
  const api = async (path, body) => {
    const response = await fetch(fixture.origin + '/api' + path, { method: body ? 'POST' : 'GET', headers: { Authorization: `Bearer ${session.token}`, ...json }, body: body && JSON.stringify(body) });
    assert.ok(response.ok, `${path}: ${await response.clone().text()}`);
    return response.json();
  };
  const read = note => api(`/notes/${note.id}`);
  const until = async (check, message) => {
    for (let attempt = 0; attempt < 60; attempt++) { const value = await check(); if (value) return value; await new Promise(resolve => setTimeout(resolve, 150)); }
    assert.fail(message);
  };
  const add = async (noteTitle, more = {}) => ({ noteTitle, ...await api('/notes', { noteTitle, noteBody: '<div>Plain words</div>', isCbox: false, labels: [], images: [], checkBoxes: [], ...more }) });
  for (const name of ['Errands', 'Work']) await api('/labels', { name });
  const rows = [{ id: 1, data: 'Milk', done: false }, { id: 2, data: 'Eggs', done: true }];
  const errors = [];

  for (const [name, type, app] of [['desktop Chromium', chromium, ''], ['the Android app', chromium, 'android'], ['the iPhone app', webkit, 'ios']]) {
    const browser = await type.launch();
    browsers.push(browser);
    const context = await browser.newContext({ viewport: app ? { width: 390, height: 844 } : { width: 1200, height: 900 }, hasTouch: !!app, serviceWorkers: 'block' });
    await context.addInitScript(({ session, app }) => {
      localStorage.setItem('kept_notification_permission_prompt_dismissed', '1');
      if (!app) return;
      localStorage.setItem('gk_session', JSON.stringify({ ...session.user, token: session.token }));
      window.CapacitorCustomPlatform = { name: app, plugins: {} };
    }, { session, app });
    const page = await context.newPage();
    page.setDefaultTimeout(8000);
    page.on('pageerror', error => errors.push(error.message));
    const notes = [
      await add(`Plain ${name}`), await add(`Colour ${name}`, { bgColor: '#77172e' }), await add(`Older colour ${name}`, { bgColor: 'rgb(119, 23, 46)' }),
      await add(`Pattern ${name}`, { bgColor: '#d2e3fc', pattern: 'hearts' }), await add(`Picture ${name}`, { bgColor: '#cbf0f8', bgImage: 'url(/assets/images/backgrounds/travel.svg)' }),
      await add(`Labels ${name}`, { labels: [{ name: 'Work', added: true }, { name: 'Errands', added: true }] }),
      await add(`List ${name}`, { isCbox: true, noteBody: '', bgColor: '#ffb74d', checkBoxes: rows }),
    ];
    await page.goto(fixture.origin, { waitUntil: 'domcontentloaded' });
    if (!app) {
      await page.getByLabel('Username', { exact: true }).fill(owner.username);
      await page.getByLabel('Password', { exact: true }).fill(owner.password);
      await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    }
    const title = note => page.locator(`app-notes .note-container[data-note-id="${note.id}"] .title`);
    const editor = page.locator('app-notes .modal app-input');
    await title(notes[0]).waitFor();
    await page.waitForTimeout(2500); // the example notes are added and synced
    const open = async note => { await title(note).click(); await editor.locator('.note-title[contenteditable]').waitFor(); await page.waitForTimeout(250); };
    const close = async () => { await page.keyboard.press('Escape'); await editor.waitFor({ state: 'detached' }); };

    const examples = (await api('/notes')).filter(note => /Saved Links|Cozy Day|Everything in its|Fancy|Nudge|Lemon|Files Welcome/.test(note.noteTitle));
    if (!app) assert.ok(examples.length >= 6, 'the example notes are there');
    const all = [...notes, ...examples.filter(note => !note.locked)], before = new Map();
    for (const note of all) before.set(note.id, await read(note));
    for (const note of all) { await open(note); await close(); }
    await page.waitForTimeout(1500); // longer than an autosave
    const edited = [];
    for (const note of all) {
      const was = before.get(note.id), now = await read(note);
      if (now.updatedAt !== was.updatedAt || now.bgColor !== was.bgColor) edited.push(`${note.noteTitle}: ${was.bgColor} -> ${now.bgColor}`);
    }
    assert.deepEqual(edited, [], `${name}: opening a note doesn't edit it`);

    // A real edit is saved, with the colour stored as it was.
    for (const note of notes.slice(1, 3)) {
      await open(note);
      await editor.locator('.note-body[contenteditable]').first().click();
      await page.keyboard.type('More ');
      await close();
      const now = await until(async () => { const value = await read(note); return /More/.test(value.noteBody) && value; }, `${name}: the text is saved`);
      assert.equal(now.bgColor, before.get(note.id).bgColor);
    }

    // So is taking a label off.
    const labelled = notes.find(note => note.noteTitle.startsWith('Labels'));
    await open(labelled);
    const label = editor.locator('.label').filter({ hasText: 'Errands' });
    await label.hover();
    await label.locator('.cancel-icon').click();
    await close();
    await until(async () => (await read(labelled)).labels.map(label => label.name).join() === 'Work', `${name}: the label is taken off`);

    // A new colour is saved too, and so is taking it off again.
    const pick = async (colour, saved) => {
      await open(notes[1]);
      const button = editor.locator(app ? '.mobile-bottom-bar .mobile-icon.color' : '.icons .color');
      await button.click();
      const picker = page.locator('app-input .colorMenu[data-is-tooltip-open="true"] app-note-appearance-picker');
      await picker.locator(`[data-bg-color="${colour}"]`).click();
      await until(async () => saved((await read(notes[1])).bgColor), `${name}: the ${colour} colour is saved`);
      // Close the picker, then the note.
      await editor.locator('.note-title[contenteditable]').click();
      await picker.waitFor({ state: 'detached' }).catch(() => picker.waitFor({ state: 'hidden' }));
      await close();
    };
    await pick('apricot', value => value && !/#77172e|rgb\(119, 23, 46\)/.test(value));
    await pick('_', value => value === '');
    console.log(`${name}: ${all.length} notes opened and closed without an edit; text and colour changes still save`);
    await context.close();
  }
  assert.deepEqual(errors, []);
} finally {
  await Promise.all(browsers.map(browser => browser.close()));
  await (fixture.close || fixture.stop).call(fixture);
}
