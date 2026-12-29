import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { startFixture } from '../test-support/session-fixture.cjs';

// Deleting several notes from Trash one after another in the device-only app:
// each disappears once and never comes back. Run after npm run build.
const fixture = await startFixture();
let browser;
try {
  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, serviceWorkers: 'block' });
  await context.addInitScript(() => {
    window.CapacitorCustomPlatform = { name: 'android', plugins: {} };
    localStorage.setItem('kept_notification_permission_prompt_dismissed', '1');
  });
  const page = await context.newPage();
  page.setDefaultTimeout(15000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(fixture.origin, { waitUntil: 'domcontentloaded' });
  await page.getByText('Use on this device').click();
  await page.locator('app-notes [data-note-id]').first().waitFor();
  await page.waitForTimeout(1000);
  // Put the example notes in the trash.
  await page.evaluate(async () => {
    const db = await new Promise(resolve => { const open = indexedDB.open('kept-offline-v1'); open.onsuccess = () => resolve(open.result); });
    const store = db.transaction('notes', 'readwrite').objectStore('notes');
    const rows = await new Promise(resolve => { const request = store.getAll(); request.onsuccess = () => resolve(request.result); });
    for (const row of rows) store.put({ ...row, value: { ...row.value, trashed: true, trashedAt: new Date().toISOString() } });
    await new Promise(resolve => { store.transaction.oncomplete = resolve; });
    db.close();
  });
  await page.goto(fixture.origin + '/trash', { waitUntil: 'domcontentloaded' });
  const cards = page.locator('app-notes [data-note-id]');
  await cards.nth(5).waitFor();
  const ids = await cards.evaluateAll(list => list.map(card => card.dataset.noteId));
  const deleted = ids.slice(0, 4);
  // Note every time a deleted note is on the page after it was deleted.
  await page.evaluate(() => {
    window.removed = new Set(); window.returned = [];
    const check = () => { for (const id of window.removed) if (document.querySelector(`app-notes [data-note-id="${id}"]`)) window.returned.push(id); requestAnimationFrame(check); };
    requestAnimationFrame(check);
  });
  for (const id of deleted) {
    const card = page.locator(`app-notes [data-note-id="${id}"]`);
    await card.locator('.trash-actions .delete').click();
    await card.waitFor({ state: 'detached' });
    await page.evaluate(id => window.removed.add(id), id);
    await page.waitForTimeout(700);
  }
  await page.waitForTimeout(6500);
  assert.deepEqual(await page.evaluate(() => [...new Set(window.returned)]), [], 'a deleted note never comes back');
  assert.deepEqual(await cards.evaluateAll(list => list.map(card => card.dataset.noteId)), ids.slice(4));

  // Undo still brings a note back, and it stays.
  const undone = page.locator(`app-notes [data-note-id="${ids[4]}"]`);
  await undone.locator('.trash-actions .delete').click();
  await undone.waitFor({ state: 'detached' });
  await page.getByText('Undo', { exact: true }).click();
  await undone.waitFor();
  await page.waitForTimeout(5500);
  assert.equal(await undone.count(), 1);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await undone.waitFor();
  assert.deepEqual(await cards.evaluateAll(list => list.map(card => card.dataset.noteId)), ids.slice(4), 'the others are gone for good');
  assert.deepEqual(errors, []);
  console.log('Notes deleted from Trash one after another disappear once, and Undo still works.');
} finally {
  await browser?.close();
  await fixture.close();
}
