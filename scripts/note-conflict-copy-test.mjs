import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { startFixture } from '../test-support/session-fixture.cjs';

// Run after npm run build. #225: when a note is changed on two devices before
// they sync, the newer save still wins (last write wins) and the losing
// version is kept as a highlighted "❗" copy, in both directions.
const fixture = await startFixture();
let browser;
try {
  const credentials = { username: 'conflicts', displayName: 'Conflicts', password: 'isolated-conflict-password' };
  let token, sequence = 0;
  const api = async (path, body) => {
    const response = await fetch(fixture.origin + '/api' + path, { method: body ? 'POST' : 'GET',
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
    assert.ok(response.ok, await response.clone().text());
    return response.json();
  };
  await api('/setup/admin', credentials);
  token = (await api('/auth/login', credentials)).token;
  await api('/users/me/mark-demo-notes-created', {});
  // Another device ("desktop") saving through the same sync endpoint.
  const desktopSave = async (syncId, noteTitle, noteBody) => {
    const operationId = `desktop-${++sequence}`;
    const result = await api('/sync/mutations', { protocolVersion: 2, mutations: [{ type: 'note.upsert', syncId, operationId,
      payload: { syncId, noteTitle, noteBody, images: [], labels: [], checkBoxes: [], bgColor: '' },
      lww: { physicalMs: Date.now(), logical: 0, deviceId: 'desktop', operationId } }] });
    assert.equal(result.results[0].ok, true, JSON.stringify(result));
  };
  const bodies = async () => (await fixture.sql('SELECT noteTitle, noteBody FROM notes ORDER BY id'))
    .map(row => [row.noteTitle, row.noteBody.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim()]);

  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, serviceWorkers: 'block' });
  const session = await (await context.request.get(fixture.origin + '/api/auth/browser/session')).json();
  assert.ok((await context.request.post(fixture.origin + '/api/auth/browser/login', {
    data: credentials, headers: { 'X-CSRF-Token': session.csrfToken, Origin: fixture.origin } })).ok());
  await context.addInitScript(() => localStorage.setItem('kept_notification_permission_prompt_dismissed', '1'));
  // Copies are only kept for saves that waited 30 seconds or more to go out.
  await context.clock.install();
  const page = await context.newPage(); page.setDefaultTimeout(15000);
  const errors = []; page.on('pageerror', error => errors.push(error.message));
  const card = title => page.locator('app-notes .note-container', { has: page.locator('.title', { hasText: title }) });
  const editOffline = async (title, text) => {
    await context.setOffline(true);
    await card(title).first().locator('.title').click();
    const body = page.locator('app-notes app-input .note-body[contenteditable]:visible').first();
    await body.click();
    await page.keyboard.press('ControlOrMeta+End');
    await page.keyboard.type(text);
    await page.locator('app-notes .note-main:visible .close-btn').first().click();
    await page.locator('app-notes app-input .note-main:visible').waitFor({ state: 'hidden' }).catch(() => {});
  };
  // The phone was offline for over 30 seconds before it reconnects.
  const reconnect = async () => {
    await page.clock.fastForward(31_000);
    await context.setOffline(false); await page.evaluate(() => window.dispatchEvent(new Event('online')));
  };

  // 1. The phone's offline edit is older: it loses, and the phone keeps it as a copy.
  await desktopSave('groceries', 'Groceries', 'Milk');
  await page.goto(fixture.origin);
  await card('Groceries').waitFor();
  await editOffline('Groceries', ' and eggs');
  await desktopSave('groceries', 'Groceries', 'Milk and bread');
  await reconnect();
  const lostCopy = card('❗ Groceries');
  await lostCopy.waitFor();
  assert.equal(await lostCopy.evaluate(el => el.classList.contains('sync-conflict')), true, 'the copy is highlighted');
  assert.match(await lostCopy.innerText(), /edited on two devices/);
  for (let i = 0; i < 100 && (await bodies()).length < 2; i++) await page.waitForTimeout(100);
  assert.deepEqual((await bodies()).find(([title]) => title === 'Groceries'), ['Groceries', 'Milk and bread'], 'the newer edit wins');
  assert.match((await bodies()).find(([title]) => title === '❗ Groceries')[1], /edited on two devices.*Milk and eggs$/, 'the phone edit is kept');
  console.log('PASS: an older offline edit that lost is kept as a highlighted copy');

  // 2. The phone's offline edit is newer: it wins, and the edit it replaced is kept.
  await desktopSave('todo', 'Todo', 'Call');
  await page.reload();
  await card('Todo').waitFor();
  await context.setOffline(true);
  await desktopSave('todo', 'Todo', 'Call mum');
  await page.waitForTimeout(50);
  await editOffline('Todo', ' and dad');
  await reconnect();
  const replacedCopy = card('❗ Todo');
  await replacedCopy.waitFor();
  assert.equal(await replacedCopy.evaluate(el => el.classList.contains('sync-conflict')), true);
  for (let i = 0; i < 100 && (await bodies()).length < 4; i++) await page.waitForTimeout(100);
  assert.deepEqual((await bodies()).find(([title]) => title === 'Todo'), ['Todo', 'Call and dad'], 'the newer phone edit wins');
  assert.match((await bodies()).find(([title]) => title === '❗ Todo')[1], /edited on two devices.*Call mum$/, 'the replaced edit is kept');
  console.log('PASS: an unseen edit that a newer offline edit replaced is kept as a highlighted copy');

  // 3. Editing the copy's text stops it standing out.
  await replacedCopy.locator('.title').click();
  const body = page.locator('app-notes app-input .note-body[contenteditable]:visible').first();
  await body.click();
  await page.keyboard.press('ControlOrMeta+End');
  await page.keyboard.type(' (checked)');
  await page.locator('app-notes .note-main:visible .close-btn').first().click();
  await page.waitForFunction(() => ![...document.querySelectorAll('app-notes .note-container.sync-conflict')].some(el => el.innerText.includes('(checked)')));
  assert.equal(await card('❗ Groceries').evaluate(el => el.classList.contains('sync-conflict')), true, 'other copies keep their highlight');
  console.log('PASS: editing a copy clears its highlight');

  assert.deepEqual(errors, []);
} finally {
  await browser?.close();
  await fixture.close();
}
