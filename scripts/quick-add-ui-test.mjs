// node scripts/quick-add-ui-test.mjs   (needs `npm run build` first)
// The quick add link, /new#title=…&text=…&url=…, opens a new note filled in
// with those details (the browser extension uses it). It survives signing in,
// and the note isn't saved until the user closes or edits it.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { startFixture } from '../test-support/session-fixture.cjs';

const fixture = await startFixture();
let browser;
try {
  const credentials = { username: 'quick-add', password: 'quick-add-test-password' };
  const post = (path, body) => fetch(fixture.origin + '/api' + path, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  assert.ok((await post('/setup/admin', credentials)).ok);
  const { token } = await (await post('/auth/login', credentials)).json();
  const notes = async () => {
    const response = await (await fetch(fixture.origin + '/api/notes', { headers: { Authorization: `Bearer ${token}` } })).json();
    return (Array.isArray(response) ? response : response.notes || []).filter(note => !note.trashed);
  };
  const link = params => `${fixture.origin}/new#${new URLSearchParams(params)}`;

  browser = await chromium.launch({ headless: true });
  const open = async ({ signedIn = true, phone = false } = {}) => {
    const context = await browser.newContext({ serviceWorkers: 'block',
      ...(phone ? { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true } : { viewport: { width: 1280, height: 860 } }) });
    await context.addInitScript(() => localStorage.setItem('kept_notification_permission_prompt_dismissed', '1'));
    if (signedIn) {
      const session = await (await context.request.get(fixture.origin + '/api/auth/browser/session')).json();
      assert.ok((await context.request.post(fixture.origin + '/api/auth/browser/login', {
        data: credentials, headers: { 'X-CSRF-Token': session.csrfToken, Origin: fixture.origin } })).ok());
    }
    const page = await context.newPage();
    page.setDefaultTimeout(15000);
    return { context, page };
  };
  const composer = page => page.locator('app-input .note-main:visible').first();
  const title = page => composer(page).locator('.note-title[contenteditable]');
  const body = page => composer(page).locator('.note-body[contenteditable]').first();

  // Signed in, desktop: opens filled in, as text only, and waits for the user.
  {
    const { context, page } = await open();
    await page.goto(link({ title: 'Reading <img src=x onerror="window.pwned=1"> list', text: 'First line\nSecond line', url: 'https://example.com/article?a=1&b=2' }));
    await title(page).waitFor();
    assert.equal(new URL(page.url()).pathname, '/');
    assert.equal(new URL(page.url()).hash, '', 'the details leave the address bar');
    assert.equal(await title(page).innerText(), 'Reading <img src=x onerror="window.pwned=1"> list');
    assert.equal(await page.evaluate(() => window.pwned), undefined);
    assert.match(await body(page).innerText(), /First line\nSecond line/);
    // The link shows as its preview card, as it will in the saved note.
    assert.equal(await body(page).locator('.editor-link-preview-slot').getAttribute('data-url'), 'https://example.com/article?a=1&b=2');
    await body(page).locator('.editor-link-preview-slot .editor-link-preview-card').waitFor();
    await page.waitForTimeout(1500);
    assert.ok(!(await notes()).some(note => note.noteTitle.includes('Reading')), 'opening the link saves nothing by itself');
    await composer(page).locator('.close-btn').click();
    let saved;
    for (let i = 0; i < 50 && !saved; i++) {
      saved = (await notes()).find(note => note.noteTitle.includes('Reading'));
      if (!saved) await page.waitForTimeout(200);
    }
    assert.ok(saved, 'closing saves the note');
    assert.match(saved.noteBody, /href="https:\/\/example\.com\/article\?a=1&amp;b=2"/);
    assert.ok(!/<img/i.test(saved.noteTitle));
    console.log('PASS signed in: filled in, text only, saved on close');
    await context.close();
  }

  // Just a page, nothing selected: the link alone, shown as its large card.
  {
    const { context, page } = await open();
    const url = 'https://example.com/only-a-page';
    await page.goto(link({ title: 'Only a page', url }));
    await body(page).locator('.editor-link-preview-card').waitFor();
    assert.equal(await title(page).innerText(), '', 'the card has the page\'s title');
    assert.equal(await body(page).locator('.editor-link-preview-slot').getAttribute('data-url'), url);
    await composer(page).locator('.close-btn').click();
    let saved;
    for (let i = 0; i < 50 && !saved; i++) {
      saved = (await notes()).find(note => note.noteBody?.includes('only-a-page'));
      if (!saved) await page.waitForTimeout(200);
    }
    assert.ok(saved, 'closing saves the note');
    assert.equal(saved.noteTitle, '');
    await page.locator(`app-notes .note-main--link-only`).first().waitFor();
    console.log('PASS just a page: saved as a link note');
    await context.close();
  }

  // Signed out: the details wait through the sign-in page.
  {
    const { context, page } = await open({ signedIn: false });
    await page.goto(link({ title: 'After sign in', url: 'javascript:alert(1)' }));
    await page.getByLabel('Username', { exact: true }).fill(credentials.username);
    await page.getByLabel('Password', { exact: true }).fill(credentials.password);
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await title(page).waitFor();
    assert.equal(await title(page).innerText(), 'After sign in');
    assert.equal(await body(page).locator('a[href], [data-url]').count(), 0, 'only web links are kept');
    // Typing counts as saving it, like any new note.
    await body(page).click();
    await page.keyboard.type('typed');
    let saved;
    for (let i = 0; i < 50 && !saved; i++) {
      saved = (await notes()).find(note => note.noteTitle === 'After sign in');
      if (!saved) await page.waitForTimeout(200);
    }
    assert.ok(saved, 'editing saves the note');
    // It opens once: reloading doesn't bring it back.
    await page.goto(fixture.origin + '/');
    await page.locator('app-notes').waitFor();
    await page.waitForTimeout(1000);
    assert.equal(await composer(page).count(), 0);
    console.log('PASS signed out: kept through sign-in, opened once');
    await context.close();
  }

  // Phone: the full-screen composer, and closing a page that was never touched saves nothing.
  {
    const before = (await notes()).length;
    const { context, page } = await open({ phone: true });
    await page.goto(link({ text: 'Only a selection' }));
    await body(page).waitFor();
    assert.match(await body(page).innerText(), /Only a selection/);
    assert.ok((await composer(page).boundingBox()).width >= 380, 'the phone composer fills the screen');
    await page.close({ runBeforeUnload: true });
    await new Promise(resolve => setTimeout(resolve, 1500));
    assert.equal((await notes()).length, before, 'closing the tab without touching it saves nothing');
    console.log('PASS phone: opens full screen, untouched isn\'t saved');
    await context.close();
  }
} finally {
  await browser?.close();
  await fixture.close();
}
