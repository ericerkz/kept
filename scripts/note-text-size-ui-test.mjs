import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { startFixture } from '../test-support/session-fixture.cjs';

// Extra large and Huge note text sizes apply to overview cards and the editor
// (#218). Compact / Default / Large keep their existing card sizes, and the
// editor only grows for Large and above.
const fixture = await startFixture();
let browser;
try {
  const credentials = { username: 'owner', displayName: 'Owner', password: 'test-password-123' };
  const setup = await fetch(fixture.origin + '/api/setup/admin', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(credentials)
  });
  assert.ok(setup.ok);
  await fixture.sql('UPDATE users SET demoNotesCreatedAt = ?', [new Date().toISOString()]);
  const login = await (await fetch(fixture.origin + '/api/auth/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(credentials)
  })).json();
  const note = await fetch(fixture.origin + '/api/notes', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${login.token}` },
    body: JSON.stringify({
      noteTitle: 'Larger text sizes',
      noteBody: 'A short body used to measure font size.',
      labels: [], images: []
    })
  });
  assert.ok(note.ok);

  browser = await chromium.launch({ headless: true });
  const open = async viewport => {
    const context = await browser.newContext({ serviceWorkers: 'block', viewport });
    const session = await (await context.request.get(fixture.origin + '/api/auth/browser/session')).json();
    assert.ok((await context.request.post(fixture.origin + '/api/auth/browser/login', {
      data: credentials, headers: { 'X-CSRF-Token': session.csrfToken, Origin: fixture.origin }
    })).ok());
    await context.addInitScript(() => localStorage.setItem('kept_notification_permission_prompt_dismissed', '1'));
    const page = await context.newPage();
    page.setDefaultTimeout(15000);
    await page.route(/https:\/\/(fonts\.|cdn\.jsdelivr)/, route => route.abort());
    await page.goto(fixture.origin, { waitUntil: 'domcontentloaded' });
    await page.locator('app-notes .note-container .title').filter({ hasText: 'Larger text sizes' }).waitFor();
    return { context, page };
  };
  const px = (page, selector) => page.locator(selector).first().evaluate(el => parseFloat(getComputedStyle(el).fontSize));
  const cardSizes = page => Promise.all([
    px(page, '.main-container .note-container .title'),
    px(page, '.main-container .note-container .body')
  ]);
  const editorSizes = async page => {
    await page.getByText('Larger text sizes', { exact: true }).click();
    const editor = page.locator('app-input .note-main:visible').last();
    await editor.waitFor();
    const title = await editor.locator('.note-title[contenteditable]').evaluate(el => parseFloat(getComputedStyle(el).fontSize));
    const body = await editor.locator('.note-body[contenteditable]:not(.note-body-after)').evaluate(el => parseFloat(getComputedStyle(el).fontSize));
    const close = editor.getByRole('button', { name: 'Close', exact: true });
    if (await close.isVisible()) await close.click();
    else await editor.locator('.mobile-top-bar .mobile-icon.back').click();
    await editor.waitFor({ state: 'hidden' });
    return [title, body];
  };
  const chooseSize = async (page, name) => {
    await page.goto(fixture.origin + '/settings', { waitUntil: 'domcontentloaded' });
    const group = page.getByRole('group', { name: 'Note text size' });
    await group.waitFor();
    const labels = await group.locator('button').allTextContents();
    assert.deepEqual(labels.map(text => text.trim()), ['Compact', 'Default', 'Large', 'Extra large', 'Huge']);
    await group.getByRole('button', { name, exact: true }).click();
    await page.goto(fixture.origin, { waitUntil: 'domcontentloaded' });
    await page.locator('app-notes .note-container .title').filter({ hasText: 'Larger text sizes' }).waitFor();
  };
  const near = (actual, expected, label) => {
    assert.ok(Math.abs(actual - expected) < 0.6, `${label}: expected ${expected}px, got ${actual}px`);
  };

  // Desktop: Extra large and Huge step up clearly past Default, in both views.
  {
    const { context, page } = await open({ width: 1280, height: 900 });
    const [defaultTitle, defaultBody] = await cardSizes(page);
    near(defaultTitle, 16, 'desktop default card title');
    near(defaultBody, 18, 'desktop default card body');
    const [defaultEditorTitle, defaultEditorBody] = await editorSizes(page);
    near(defaultEditorTitle, 16, 'desktop default editor title');
    near(defaultEditorBody, 14, 'desktop default editor body');

    await chooseSize(page, 'Extra large');
    assert.equal(await page.locator('.main-container.preview-text-extra-large').count(), 1);
    const [xlTitle, xlBody] = await cardSizes(page);
    near(xlTitle, 20, 'desktop extra-large card title');
    near(xlBody, 23.2, 'desktop extra-large card body');
    const [xlEditorTitle, xlEditorBody] = await editorSizes(page);
    near(xlEditorTitle, 20, 'desktop extra-large editor title');
    near(xlEditorBody, 18.4, 'desktop extra-large editor body');
    assert.ok(xlBody > defaultBody + 3, 'extra-large card body should be clearly larger than default');
    assert.ok(xlEditorBody > defaultEditorBody + 3, 'extra-large editor body should be clearly larger than default');

    await chooseSize(page, 'Huge');
    assert.equal(await page.locator('.main-container.preview-text-huge').count(), 1);
    const [hugeTitle, hugeBody] = await cardSizes(page);
    near(hugeTitle, 24, 'desktop huge card title');
    near(hugeBody, 28, 'desktop huge card body');
    const [hugeEditorTitle, hugeEditorBody] = await editorSizes(page);
    near(hugeEditorTitle, 24, 'desktop huge editor title');
    near(hugeEditorBody, 22.4, 'desktop huge editor body');
    assert.ok(hugeBody > xlBody + 3, 'huge card body should be clearly larger than extra-large');
    assert.ok(hugeEditorBody > xlEditorBody + 2, 'huge editor body should be clearly larger than extra-large');
    console.log('desktop: Extra large and Huge scale cards and the editor');
    await context.close();
  }

  // Phone: the same options scale the tighter mobile preview and editor typography.
  {
    const { context, page } = await open({ width: 390, height: 844 });
    const [defaultTitle, defaultBody] = await cardSizes(page);
    near(defaultTitle, 14, 'mobile default card title');
    near(defaultBody, 13, 'mobile default card body');

    await chooseSize(page, 'Extra large');
    const [xlTitle, xlBody] = await cardSizes(page);
    near(xlTitle, 18.4, 'mobile extra-large card title');
    near(xlBody, 17.6, 'mobile extra-large card body');
    const [, xlEditorBody] = await editorSizes(page);
    near(xlEditorBody, 18.4, 'mobile extra-large editor body');
    assert.ok(xlBody > defaultBody + 2);

    await chooseSize(page, 'Huge');
    const [hugeTitle, hugeBody] = await cardSizes(page);
    near(hugeTitle, 22.4, 'mobile huge card title');
    near(hugeBody, 21.6, 'mobile huge card body');
    const [, hugeEditorBody] = await editorSizes(page);
    near(hugeEditorBody, 22.4, 'mobile huge editor body');
    assert.ok(hugeBody > xlBody + 2);
    console.log('mobile: Extra large and Huge scale cards and the editor');
    await context.close();
  }
} finally {
  await browser?.close();
  await fixture.close();
}
