// node scripts/quick-add-ui-test.mjs   (needs `npm run build` first)
// The quick add link, /new#title=…&text=…&url=…, opens a new note filled in
// with those details and saves it (the browser extension uses it). It survives
// signing in. With close=1, a window opened for it closes once it's saved,
// unless the user moves the mouse in it or types.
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
  const savedBar = page => page.locator('.quick-add-saved', { hasText: 'Saved' });
  const waitForNote = async (page, find) => {
    for (let i = 0; i < 50; i++) {
      const note = (await notes()).find(find);
      if (note) return note;
      await page.waitForTimeout(200);
    }
    assert.fail('the note is saved');
  };

  // Signed in, desktop: opens filled in, as text only, and is saved straight away.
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
    await savedBar(page).waitFor();
    const saved = await waitForNote(page, note => note.noteTitle.includes('Reading'));
    assert.match(saved.noteBody, /href="https:\/\/example\.com\/article\?a=1&amp;b=2"/);
    assert.ok(!/<img/i.test(saved.noteTitle));
    // Without close=1 the page stays, and closing the note doesn't make another.
    await page.waitForTimeout(2500);
    assert.ok(!page.isClosed());
    await composer(page).locator('.close-btn').click();
    await page.waitForTimeout(1000);
    assert.equal((await notes()).filter(note => note.noteTitle.includes('Reading')).length, 1);
    console.log('PASS signed in: filled in, text only, saved when opened');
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
    const saved = await waitForNote(page, note => note.noteBody?.includes('only-a-page'));
    assert.equal(saved.noteTitle, '');
    await composer(page).locator('.close-btn').click();
    await page.locator(`app-notes .note-main--link-only`).first().waitFor();
    console.log('PASS just a page: saved as a link note');
    await context.close();
  }

  // Labels, colour and pattern from the link. An existing label is matched
  // whatever its case, a missing one is created, and unknown values are ignored.
  {
    assert.ok((await fetch(fixture.origin + '/api/labels', { method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify({ name: 'Web' }) })).ok);
    const { context, page } = await open();
    await page.goto(`${fixture.origin}/new#title=Styled&url=${encodeURIComponent('https://example.com/styled')}&label=Reading+list&label=web&label=READING+LIST&color=aqua&pattern=lemons`);
    const saved = await waitForNote(page, note => note.noteBody?.includes('example.com/styled'));
    assert.deepEqual((saved.labels || []).map(label => label.name).sort(), ['Reading list', 'Web']);
    assert.match(saved.bgColor, /^(#cbf0f8|rgb\(203, 240, 248\))$/i);
    assert.equal(saved.pattern, 'lemons');
    const labels = await (await fetch(fixture.origin + '/api/labels', { headers: { Authorization: `Bearer ${token}` } })).json();
    assert.equal((Array.isArray(labels) ? labels : labels.labels).filter(label => label.name.toLowerCase() === 'web').length, 1, 'no second Web label');

    await page.goto(`${fixture.origin}/new#title=Plain&url=${encodeURIComponent('https://example.com/plain')}&color=nope&pattern=nope&color=__proto__`);
    const plain = await waitForNote(page, note => note.noteBody?.includes('example.com/plain'));
    assert.ok(!plain.pattern, 'an unknown pattern is ignored');
    assert.ok(!/cbf0f8|203, 240, 248/i.test(plain.bgColor || ''), 'an unknown colour is ignored');
    console.log('PASS labels, colour and pattern from the link');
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
    await waitForNote(page, note => note.noteTitle === 'After sign in');
    // Typing afterwards updates the same note.
    await body(page).click();
    await page.keyboard.type('typed');
    await waitForNote(page, note => note.noteTitle === 'After sign in' && note.noteBody.includes('typed'));
    assert.equal((await notes()).filter(note => note.noteTitle === 'After sign in').length, 1);
    // It opens once: reloading doesn't bring it back.
    await page.goto(fixture.origin + '/');
    await page.locator('app-notes').waitFor();
    await page.waitForTimeout(1000);
    assert.equal(await composer(page).count(), 0);
    console.log('PASS signed out: kept through sign-in, opened once');
    await context.close();
  }

  // Phone: the full-screen composer.
  {
    const { context, page } = await open({ phone: true });
    await page.goto(link({ text: 'Only a selection' }));
    await body(page).waitFor();
    assert.match(await body(page).innerText(), /Only a selection/);
    assert.ok((await composer(page).boundingBox()).width >= 380, 'the phone composer fills the screen');
    await waitForNote(page, note => note.noteBody?.includes('Only a selection'));
    console.log('PASS phone: opens full screen, saved');
    await context.close();
  }

  // close=1 in a window opened for it, as the bookmarklet does: it closes once
  // the note is saved, or stays open if the mouse moves in it.
  {
    const { context, page } = await open();
    await page.goto(fixture.origin + '/');
    const popup = async details => {
      const [opened] = await Promise.all([context.waitForEvent('page'),
        page.evaluate(url => { window.open(url, '_blank', 'width=520,height=720'); }, link({ ...details, close: 1 }))]);
      opened.setDefaultTimeout(15000);
      return opened;
    };
    const closing = await popup({ title: 'Closes by itself', url: 'https://example.com/closes' });
    const closed = closing.waitForEvent('close', { timeout: 15000 });
    await savedBar(closing).waitFor();
    await closed;
    await waitForNote(page, note => note.noteBody?.includes('example.com/closes'));

    const staying = await popup({ title: 'Stays open', text: 'Some text', url: 'https://example.com/stays' });
    await composer(staying).waitFor();
    await staying.mouse.move(100, 200);
    await staying.mouse.move(140, 260);
    await savedBar(staying).waitFor();
    await staying.waitForTimeout(3500);
    assert.ok(!staying.isClosed(), 'moving the mouse keeps it open');
    await body(staying).getByText('Some text').click();
    await staying.keyboard.press('End');
    await staying.keyboard.type(' my thoughts');
    await staying.waitForTimeout(1500);
    await staying.close({ runBeforeUnload: true });
    await waitForNote(page, note => note.noteBody?.includes('example.com/stays') && note.noteBody.includes('my thoughts'));
    console.log('PASS close=1: closes once saved, or stays open for more');

    // A slow server: "Saved" shows as soon as the note is saved in the browser,
    // and the window waits for the server before it closes.
    const slow = route => setTimeout(() => route.continue().catch(() => {}), 4000);
    await context.route('**/api/sync/mutations', slow);
    await context.route('**/api/notes', route => route.request().method() === 'POST' ? slow(route) : route.continue());
    const waiting = await popup({ title: 'Slow server', url: 'https://example.com/slow' });
    const waitingClosed = waiting.waitForEvent('close', { timeout: 20000 });
    await composer(waiting).waitFor();
    const shownAt = Date.now();
    await savedBar(waiting).waitFor({ timeout: 1500 });
    assert.ok(Date.now() - shownAt < 1500, 'the animation does not wait for the server');
    await waiting.waitForTimeout(2500);
    assert.ok(!waiting.isClosed(), 'the window waits until the server has the note');
    await waitingClosed;
    await context.unroute('**/api/sync/mutations');
    await context.unroute('**/api/notes');
    await waitForNote(page, note => note.noteBody?.includes('example.com/slow'));
    console.log('PASS slow server: Saved straight away, closes once the server has it');
    await context.close();
  }
} finally {
  await browser?.close();
  await fixture.close();
}
