import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { startFixture } from '../test-support/session-fixture.cjs';
import { eventually } from '../test-support/eventually.cjs';

// Locking, relocking and removing locks from the selection menu on a phone,
// with one passcode entered once for several notes. Run after npm run build.
const fixture = await startFixture();
let browser;
try {
  const credentials = { username: 'owner', displayName: 'Owner', password: 'test-password-123' };
  let token;
  const api = async (path, method = 'GET', body) => {
    const response = await fetch(fixture.origin + '/api' + path, {
      method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: body ? JSON.stringify(body) : undefined
    });
    assert.ok(response.ok, `${path}: ${response.status}`);
    return response.status === 204 ? null : response.json();
  };
  await api('/setup/admin', 'POST', credentials);
  await fixture.sql('UPDATE users SET demoNotesCreatedAt = ?', [new Date().toISOString()]);
  token = (await api('/auth/login', 'POST', credentials)).token;
  const notes = {};
  for (const name of ['One', 'Two', 'Three & four']) notes[name] = await api('/notes', 'POST', {
    noteTitle: name.replace('&', '&amp;'), noteBody: `Secret text of ${name[0]}`, isCbox: false, checkBoxes: [], images: [], labels: [],
    pinned: false, bgColor: '', bgImage: '', archived: false, trashed: false });
  const saved = name => api(`/notes/${notes[name].id}`);

  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, serviceWorkers: 'block' });
  await context.addInitScript(() => localStorage.setItem('kept_notification_permission_prompt_dismissed', '1'));
  const page = await context.newPage();
  page.setDefaultTimeout(15000);
  const errors = [], asked = [];
  let answers = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('dialog', dialog => {
    asked.push(dialog.message());
    const answer = dialog.type() === 'prompt' ? answers.shift() : '';
    return answer === undefined ? dialog.dismiss() : dialog.accept(answer);
  });
  await page.goto(fixture.origin, { waitUntil: 'domcontentloaded' });
  await page.getByLabel('Username', { exact: true }).fill(credentials.username);
  await page.getByLabel('Password', { exact: true }).fill(credentials.password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();

  const cdp = await context.newCDPSession(page);
  const card = name => page.locator(`app-notes .note-container[data-note-id="${notes[name].id}"]`);
  const select = async (...names) => {
    for (const name of names) {
      await card(name).scrollIntoViewIfNeeded();
      const box = await card(name).boundingBox();
      const point = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] });
      await page.waitForTimeout(600);
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      await page.waitForFunction(id => document.querySelector(`app-notes [data-note-id="${id}"]`)?.classList.contains('selected'), notes[name].id);
    }
  };
  const menu = page.locator('.selectionMoreMenu');
  const openMenu = async expected => {
    await page.locator('.selection-icon.more').tap();
    await menu.waitFor({ state: 'visible' });
    const shown = (await menu.locator('div:visible').allInnerTexts()).map(text => text.trim());
    assert.deepEqual(shown.filter(text => /lock/i.test(text)), expected);
    const box = await menu.boundingBox();
    assert.ok(box.x >= 0 && box.x + box.width <= 390 && box.y >= 0 && box.y + box.height <= 844, 'the menu fits the screen');
  };
  const choose = (name, ...passcodes) => { answers = passcodes; asked.length = 0; return menu.getByText(name, { exact: true }).tap(); };
  const cleared = () => page.locator('.selection-navbar').waitFor({ state: 'hidden' });
  await card('One').waitFor();
  await page.waitForTimeout(1000);

  // Cancelling changes nothing and keeps the selection.
  await select('One', 'Two');
  await openMenu(['Lock note']);
  await choose('Lock note');
  await eventually(async () => assert.equal(asked.length, 1));
  assert.equal(await page.locator('.selection-count').innerText(), '2 selected');

  // One passcode, entered and confirmed once, locks both; each has its own key.
  await openMenu(['Lock note']);
  await choose('Lock note', 'first', 'first');
  await cleared();
  assert.equal(asked.length, 2);
  await eventually(async () => {
    const [one, two] = [await saved('One'), await saved('Two')];
    for (const note of [one, two]) { assert.equal(note.lockHash, 'e2e:v1'); assert.doesNotMatch(JSON.stringify(note), /Secret text/); }
    assert.notEqual(one.lockSalt, two.lockSalt);
  });

  // Just locked, both are still open here until relocked.
  await select('One', 'Two');
  await openMenu(['Relock note', 'Remove lock']);
  await choose('Relock note');
  await cleared();
  for (const name of ['One', 'Two']) await card(name).getByText('Locked note').waitFor();

  await select('Three & four');
  await openMenu(['Lock note']);
  await choose('Lock note', 'second', 'second');
  await cleared();
  await eventually(async () => assert.equal((await saved('Three & four')).lockHash, 'e2e:v1'));
  await page.reload({ waitUntil: 'domcontentloaded' });
  await card('Three & four').getByText('Locked note').waitFor();
  await page.waitForTimeout(1000);

  // A shared passcode is asked for once; the note with another one is named.
  await select('One', 'Two', 'Three & four');
  await openMenu(['Remove lock']);
  const byNote = { One: 'first', Two: 'first', 'Three & four': 'second' };
  answers = []; asked.length = 0;
  page.removeAllListeners('dialog');
  page.on('dialog', dialog => { asked.push(dialog.message().split('\n')[0]); return dialog.accept(byNote[asked.at(-1)] || ''); });
  await menu.getByText('Remove lock', { exact: true }).tap();
  await cleared();
  assert.equal(asked.length, 2, `asked for ${asked}`);
  assert.ok(asked.includes('Three & four'));
  await eventually(async () => {
    for (const name of Object.keys(notes)) {
      const note = await saved(name);
      assert.equal(!!note.locked, false);
      assert.equal(note.noteBody, `Secret text of ${name[0]}`);
    }
  });
  await card('One').getByText('Secret text of O').waitFor();
  assert.deepEqual(errors, []);
  console.log('Lock, relock and remove lock work from the phone selection menu, for one note or several with one passcode.');
} finally {
  await browser?.close();
  await fixture.close();
}
