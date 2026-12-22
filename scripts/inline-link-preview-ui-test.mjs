// node scripts/inline-link-preview-ui-test.mjs   (needs `npm run build` first)
// A link with other text beside it on its line, as in a command or a sentence,
// stays in the text. A link alone on its line, or beside other links, still
// becomes a preview card. KEPT_TEST_BROWSER=webkit runs it in WebKit.
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright';
import { startFixture } from '../test-support/session-fixture.cjs';

const engine = process.env.KEPT_TEST_BROWSER === 'webkit' ? webkit : chromium;
const fixture = await startFixture();
let browser;
try {
  const credentials = { username: 'inline-links', password: 'inline-links-password' };
  let token;
  const api = async (path, body, method = body ? 'POST' : 'GET') => {
    const response = await fetch(`${fixture.origin}/api${path}`, { method,
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: body ? JSON.stringify(body) : undefined });
    assert.ok(response.ok, `${path}: ${response.status}`);
    return response.status === 204 ? null : response.json();
  };
  await api('/setup/admin', credentials);
  token = (await api('/auth/login', credentials)).token;
  await api('/users/me/mark-demo-notes-created', {});
  const create = async (noteTitle, noteBody) => {
    const { id } = await api('/notes', { noteTitle, noteBody, images: [], labels: [], checkBoxes: [] });
    return { id, noteTitle, saved: (await api(`/notes/${id}`)).noteBody };
  };
  const a = 'https://example.com/a', b = 'https://example.com/b';
  // [title, body, preview cards, text that must stay visible]
  const samples = [
    ['Command', `curl -sSL ${a} | sh`, 0, `curl -sSL ${a} | sh`],
    ['Words after', `${a} is down`, 0, `${a} is down`],
    ['Formatted words', `<div><b>Open</b> <i>${a}</i></div>`, 0, a],
    ['Labelled link', `<div>Read <a href="${a}">the guide</a> first</div>`, 0, 'Read the guide first'],
    ['Two in a command', `diff ${a} ${b}`, 0, `diff ${a} ${b}`],
    ['Alone', a, 1, ''],
    ['Alone in a paragraph', `<p>Before</p><p><b><a href="${a}">Guide</a></b></p><p>After</p>`, 1, 'After'],
    ['Alone between breaks', `Before<br>${a}<br>After`, 1, 'After'],
    ['Alone between newlines', `Before\n${a}\nAfter`, 1, 'After'],
    ['Links together', `${a} ${b}`, 2, ''],
    ['Quoted', `curl "${a}" | sh`, 0, `curl "${a}" | sh`],
    ['Punctuation', `- ${a}.`, 0, `- ${a}.`],
    ['Mixed lines', `<div>wget ${a}</div><div>${b}</div>`, 1, `wget ${a}`]
  ];
  const notes = [];
  for (const [title, html, cards, text] of samples) notes.push({ ...await create(title, html), cards, text });
  const typing = await create('Typing', 'Notes');

  browser = await engine.launch({ headless: true });
  const launch = async touch => {
    const context = await browser.newContext({ serviceWorkers: 'block',
      viewport: touch ? { width: 390, height: 844 } : { width: 1200, height: 900 },
      ...(touch ? { hasTouch: true } : {}) });
    await context.addInitScript(() => {
      localStorage.setItem('kept_notification_permission_prompt_dismissed', '1');
      window.__opened = [];
      window.open = href => { window.__opened.push(href); return null; };
    });
    const page = await context.newPage();
    page.setDefaultTimeout(15000);
    page.errors = [];
    page.on('pageerror', error => page.errors.push(error.message));
    await page.route(url => url.pathname.endsWith('/link-preview'), route => route.fulfill({ json: { title: 'Example', domain: 'example.com' } }));
    await page.goto(fixture.origin, { waitUntil: 'domcontentloaded' });
    await page.getByLabel('Username', { exact: true }).fill(credentials.username);
    await page.getByLabel('Password', { exact: true }).fill(credentials.password);
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await page.locator('app-notes .note-container').first().waitFor();
    return page;
  };
  const card = (page, id) => page.locator(`app-notes .note-container[data-note-id="${id}"]`);
  const body = page => page.locator('app-notes .modal app-input .note-body[contenteditable]');
  const open = async (page, id) => { await card(page, id).locator('.title').click(); await body(page).waitFor(); };
  const close = async page => {
    await page.locator('app-notes .modal app-input').getByRole('button', { name: 'Close', exact: true }).click();
    await body(page).waitFor({ state: 'hidden' });
  };
  const opened = page => page.evaluate(() => window.__opened.splice(0));
  const blur = page => page.evaluate(() => { document.activeElement?.blur(); getSelection().removeAllRanges(); });
  const pointOf = (page, text) => body(page).evaluate(async (el, text) => {
    // The note may still be animating open.
    for (let last = ''; last !== (last = JSON.stringify(el.getBoundingClientRect()));) await new Promise(resolve => setTimeout(resolve, 100));
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const at = walker.currentNode.textContent.indexOf(text);
      if (at < 0) continue;
      const range = document.createRange();
      range.setStart(walker.currentNode, at);
      range.setEnd(walker.currentNode, at + text.length);
      const rect = range.getClientRects()[0];
      return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
    }
  }, text);

  const page = await launch(false);
  for (const note of notes) {
    const overview = card(page, note.id);
    assert.equal(await overview.locator('app-link-preview').count(), note.cards, `${note.noteTitle}: cards on the overview`);
    assert.ok((await overview.innerText()).includes(note.text), `${note.noteTitle}: text on the overview`);
    assert.equal(await overview.locator('.link-overflow-chip').count(), 0, `${note.noteTitle}: no "more links" for links in the text`);
    await open(page, note.id);
    assert.equal(await body(page).locator('.editor-link-preview-slot').count(), note.cards, `${note.noteTitle}: cards in the editor`);
    assert.ok((await body(page).innerText()).includes(note.text), `${note.noteTitle}: text in the editor`);
    await close(page);
    assert.equal((await api(`/notes/${note.id}`)).noteBody, note.saved, `${note.noteTitle}: opening doesn't change the note`);
  }
  console.log('PASS: links with other text beside them stay in the text; other links keep their cards');

  // Pasting into a command keeps it a command; on its own line it's a card.
  await open(page, typing.id);
  const paste = text => body(page).evaluate((el, text) => {
    const clipboardData = new DataTransfer();
    clipboardData.setData('text/plain', text);
    el.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }));
  }, text);
  await body(page).evaluate(el => {
    el.focus();
    getSelection().selectAllChildren(el);
    getSelection().collapseToEnd();
  });
  await page.keyboard.press('Enter');
  await page.keyboard.type('curl -O ');
  await paste(a);
  await page.keyboard.type(' --silent');
  assert.equal(await body(page).locator('.editor-link-preview-slot').count(), 0, 'a URL pasted into a command stays text');
  assert.match((await body(page).innerText()).replace(/\u00a0/g, ' '), new RegExp(`curl -O ${a} --silent`));
  await page.keyboard.press('Enter');
  await paste(b);
  await body(page).locator('.editor-link-preview-slot').waitFor();
  assert.equal(await body(page).locator('.editor-link-preview-slot').getAttribute('data-url'), b);
  await close(page);
  const saved = (await api(`/notes/${typing.id}`)).noteBody.replace(/&nbsp;|\u00a0/g, ' ');
  assert.ok(saved.includes(`curl -O ${a} --silent`) && saved.includes(b), saved);
  console.log('PASS: a URL pasted into a command stays text; pasted on its own line it becomes a card');

  // A URL in the text has no card to open it from, so it opens like a link.
  const modifier = process.platform === 'darwin' ? 'Meta' : 'Control';
  await open(page, notes[0].id);
  const at = await pointOf(page, a), word = await pointOf(page, 'curl');
  await page.mouse.click(at.x, at.y);
  assert.deepEqual(await opened(page), [], 'a plain click edits the text');
  await page.keyboard.down(modifier);
  await page.mouse.click(word.x, word.y);
  await page.mouse.click(at.x, at.y);
  await page.keyboard.up(modifier);
  assert.deepEqual(await opened(page), [a], 'Ctrl/Cmd+click opens only the URL');
  assert.deepEqual(page.errors, []);
  await page.context().close();

  const phone = await launch(true);
  await open(phone, notes[0].id);
  await blur(phone);
  const tap = await pointOf(phone, a);
  await phone.touchscreen.tap(tap.x, tap.y);
  await phone.waitForTimeout(300);
  assert.deepEqual(await opened(phone), [a], 'a tap opens the URL');
  assert.deepEqual(phone.errors, []);
  console.log('PASS: a URL in the text opens with Ctrl/Cmd+click or a tap');
} finally {
  await browser?.close();
  await fixture.close();
}
