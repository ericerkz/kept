// node scripts/checklist-completed-collapse-test.mjs   (needs `npm run build` first)
// #211: collapsing a checklist's Completed section stays collapsed when the
// note is reopened and after a reload, and is saved for this user on the server
// without counting as an edit of the note. Expanding again sticks too.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { startFixture } from '../test-support/session-fixture.cjs';
import { eventually } from '../test-support/eventually.cjs';

const fixture = await startFixture();
let browser;
try {
  const credentials = { username: 'collapse', password: 'collapse-test-password' };
  let token;
  const api = async (path, body) => {
    const response = await fetch(`${fixture.origin}/api${path}`, { method: body ? 'POST' : 'GET',
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: body ? JSON.stringify(body) : undefined });
    assert.ok(response.ok, `${path}: ${response.status}`);
    return response.json();
  };
  await api('/setup/admin', credentials);
  token = (await api('/auth/login', credentials)).token;
  await api('/users/me/mark-demo-notes-created', {});

  browser = await chromium.launch({ headless: true });
  for (const phone of [false, true]) {
    const label = phone ? 'phone' : 'desktop';
    const note = await api('/notes', { noteTitle: `Groceries ${label}`, noteBody: '', isCbox: true, labels: [], images: [],
      checkBoxes: [{ id: 1, data: 'Milk', done: false, indentLevel: 0 }, { id: 2, data: 'Bread', done: true, indentLevel: 0 }] });
    const context = await browser.newContext({ serviceWorkers: 'block',
      viewport: phone ? { width: 390, height: 844 } : { width: 1200, height: 900 }, ...(phone ? { isMobile: true, hasTouch: true } : {}) });
    await context.addInitScript(() => localStorage.setItem('kept_notification_permission_prompt_dismissed', '1'));
    const page = await context.newPage();
    page.setDefaultTimeout(15000);
    const sent = [];
    page.on('request', request => { if (request.url().endsWith('/api/sync/mutations')) sent.push(...JSON.parse(request.postData() || '{}').mutations || []); });
    await page.goto(fixture.origin, { waitUntil: 'domcontentloaded' });
    await page.getByLabel('Username', { exact: true }).fill(credentials.username);
    await page.getByLabel('Password', { exact: true }).fill(credentials.password);
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await page.locator('app-notes').waitFor();

    const open = async () => {
      await page.locator(`app-notes .note-container[data-note-id="${note.id}"] .title`).click();
      const editor = page.locator('app-input .note-main:visible').last();
      await editor.locator('.completed-items-header').waitFor();
      return editor;
    };
    const expanded = editor => editor.locator('.completed-items-header .cbox-arrow.rotate').count().then(count => count > 0);
    const close = async editor => {
      await editor.getByRole('button', { name: 'Close', exact: true }).click().catch(() => page.locator('.mobile-icon.back:visible').first().click());
      await page.locator('app-input .note-main:visible').waitFor({ state: 'detached' }).catch(() => {});
    };
    const serverView = async () => (await api(`/notes/${note.id}`)).completedChecklistCollapsed;
    const waitForServer = async expected => {
      for (let i = 0; i < 50 && await serverView() !== expected; i++) await page.waitForTimeout(100);
      assert.equal(await serverView(), expected, `${label}: saved on the server`);
    };

    let editor = await open();
    assert.equal(await expanded(editor), true, `${label}: starts expanded`);
    await editor.locator('.completed-items-header').click();
    await eventually(async () => assert.equal(await expanded(editor), false));
    await close(editor);
    await waitForServer(true);

    editor = await open();
    assert.equal(await expanded(editor), false, `${label}: still collapsed when reopened`);
    await close(editor);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.locator('app-notes').waitFor();
    editor = await open();
    assert.equal(await expanded(editor), false, `${label}: still collapsed after a reload`);

    await editor.locator('.completed-items-header').click();
    await close(editor);
    await waitForServer(false);
    editor = await open();
    assert.equal(await expanded(editor), true, `${label}: expanding again sticks too`);
    await close(editor);

    assert.ok(sent.some(mutation => mutation.type === 'note.view-state'), `${label}: sent as a view change`);
    assert.ok(!sent.some(mutation => mutation.type === 'note.upsert' && mutation.syncId === note.syncId), `${label}: never as an edit of the note`);
    const stored = (await fixture.sql('SELECT updatedAt FROM notes WHERE id = ?', [note.id]))[0];
    assert.equal(stored.updatedAt, note.updatedAt, `${label}: the note's edit time is unchanged`);
    console.log(`PASS ${label}: Completed stays collapsed (reopen, reload), expands again, saved per user without editing the note`);
    await context.close();
  }
} finally {
  await browser?.close();
  await fixture.close();
}
