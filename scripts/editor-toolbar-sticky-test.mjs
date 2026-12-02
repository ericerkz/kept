// node scripts/editor-toolbar-sticky-test.mjs   (needs `npm run build` first)
// #201: in a long note on desktop, the editor toolbar stays at the bottom of
// the window instead of sitting past the end of the note. Short notes, notes
// with a background image and the phone layout keep their existing layout.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { startFixture } from '../test-support/session-fixture.cjs';

const fixture = await startFixture();
let browser;
try {
  const credentials = { username: 'toolbar', password: 'toolbar-test-password' };
  let token;
  const api = async (path, body, method = body ? 'POST' : 'GET') => {
    const response = await fetch(`${fixture.origin}/api${path}`, { method,
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: body ? JSON.stringify(body) : undefined });
    assert.ok(response.ok, `${method} ${path}: ${response.status}`);
    return response.status === 204 ? null : response.json();
  };
  await api('/setup/admin', credentials);
  token = (await api('/auth/login', credentials)).token;
  await api('/users/me/mark-demo-notes-created', {});
  const longBody = Array.from({ length: 80 }, (_, i) => `<div>Line ${i + 1} of a long note, long enough to wrap now and then.</div>`).join('');
  const note = (noteTitle, extra) => api('/notes', { noteTitle, noteBody: longBody, labels: [], images: [], checkBoxes: [], ...extra });
  const notes = {
    long: await note('Long plain note'),
    coloured: await note('Long coloured note', { bgColor: '#d2e3fc' }),
    patterned: await note('Long patterned note', { bgColor: '#1a4a4a', pattern: 'travel' }),
    checklist: await note('Long checklist', { noteBody: '', isCbox: true,
      checkBoxes: Array.from({ length: 60 }, (_, id) => ({ id, data: `Item ${id + 1}`, done: false, indentLevel: 0 })) }),
    short: await note('Short note', { noteBody: '<div>Just one line.</div>' })
  };

  browser = await chromium.launch({ headless: true });
  const open = async (page, item) => {
    await page.locator(`app-notes .note-container[data-note-id="${item.id}"] .title`).click();
    const editor = page.locator('app-notes .modal app-input .note-main:visible').last();
    await editor.locator('.icons-container').waitFor();
    await page.waitForTimeout(300);
    return editor;
  };
  const toolbar = editor => editor.evaluate(el => {
    const bar = el.querySelector(':scope > .icons-container');
    const r = bar.getBoundingClientRect(), main = el.getBoundingClientRect();
    return { top: r.top, bottom: r.bottom, mainBottom: main.bottom, viewport: innerHeight,
      background: getComputedStyle(bar).backgroundColor, noteBackground: getComputedStyle(el).backgroundColor };
  });

  for (const theme of ['dark', 'light']) {
    await api('/users/me/preferences', { theme, followSystemTheme: false }, 'PATCH');
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, serviceWorkers: 'block' });
    await context.addInitScript(() => localStorage.setItem('kept_notification_permission_prompt_dismissed', '1'));
    const page = await context.newPage();
    page.setDefaultTimeout(15000);
    await page.goto(fixture.origin, { waitUntil: 'domcontentloaded' });
    await page.getByLabel('Username', { exact: true }).fill(credentials.username);
    await page.getByLabel('Password', { exact: true }).fill(credentials.password);
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await page.locator('app-notes').waitFor();

    for (const name of ['long', 'coloured', 'patterned', 'checklist']) {
      const editor = await open(page, notes[name]);
      const bar = await toolbar(editor);
      assert.ok(bar.mainBottom > bar.viewport + 100, `${theme}, ${name}: the note is taller than the window`);
      assert.ok(bar.top >= 0 && bar.bottom <= bar.viewport + 1, `${theme}, ${name}: toolbar is on screen when the note opens (${Math.round(bar.top)}–${Math.round(bar.bottom)} of ${bar.viewport})`);
      assert.equal(bar.background, bar.noteBackground, `${theme}, ${name}: toolbar uses the note's colour, so text doesn't show through`);
      // Its menus open on screen from the pinned toolbar.
      await editor.locator(':scope > .icons-container .more').click();
      const menu = page.locator('[data-tooltip="true"].moreMenu[data-is-tooltip-open="true"]').first();
      await menu.waitFor();
      const box = await menu.boundingBox();
      assert.ok(box.y >= 0 && box.y + box.height <= bar.viewport, `${theme}, ${name}: the ··· menu opens on screen`);
      await page.keyboard.press('Escape');
      await page.mouse.click(5, 5);
      // Close is reachable without scrolling.
      await editor.getByRole('button', { name: 'Close', exact: true }).click();
      await editor.waitFor({ state: 'hidden' });
    }

    // A short note keeps its toolbar directly under the text, as before.
    const short = await open(page, notes.short);
    const bar = await toolbar(short);
    // (The note keeps its usual few pixels of padding under the toolbar.)
    assert.ok(bar.mainBottom - bar.bottom >= 0 && bar.mainBottom - bar.bottom <= 12, `${theme}: short note toolbar stays at the end of the note`);
    await short.getByRole('button', { name: 'Close', exact: true }).click();
    await context.close();
    console.log(`✔ ${theme} mode: long plain, coloured, patterned and checklist notes keep their toolbar on screen; short notes are unchanged`);
  }

  // Phone layout: the existing bottom bar is still the one shown.
  const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, serviceWorkers: 'block' });
  await phone.addInitScript(() => localStorage.setItem('kept_notification_permission_prompt_dismissed', '1'));
  const page = await phone.newPage();
  page.setDefaultTimeout(15000);
  await page.goto(fixture.origin, { waitUntil: 'domcontentloaded' });
  await page.getByLabel('Username', { exact: true }).fill(credentials.username);
  await page.getByLabel('Password', { exact: true }).fill(credentials.password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.locator(`app-notes .note-container[data-note-id="${notes.long.id}"] .title`).click();
  const bottom = page.locator('app-input .mobile-bottom-bar:visible').last();
  await bottom.waitFor();
  const r = await bottom.boundingBox();
  assert.ok(r.y + r.height <= 844 + 1 && r.y > 600, 'phone bottom bar stays at the bottom of the screen');
  assert.equal(await page.locator('app-input .note-main:visible > .icons-container:visible').count(), 0, 'desktop toolbar stays hidden on phones');
  await phone.close();
  console.log('✔ phone layout keeps its own bottom bar');
} finally {
  await browser?.close();
  await fixture.close();
}
