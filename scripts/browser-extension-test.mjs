// node scripts/browser-extension-test.mjs   (needs `npm run build` first)
// Loads browser-extension/ into Chromium: set the server address on its
// options page, then save a page and its selected text into a new note, after
// which its window closes by itself.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { startFixture } from '../test-support/session-fixture.cjs';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
// Its colours and patterns must match Kept's palette.
const check = spawnSync(process.execPath, [path.join(root, 'scripts/build-extension-appearance.mjs'), '--check'], { encoding: 'utf8' });
assert.equal(check.status, 0, check.stderr);
const fixture = await startFixture();
const temp = await mkdtemp(path.join(tmpdir(), 'kept-extension-'));
let context;
try {
  const credentials = { username: 'extension', password: 'extension-test-password' };
  const post = (p, body) => fetch(fixture.origin + '/api' + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  assert.ok((await post('/setup/admin', credentials)).ok);
  const { token } = await (await post('/auth/login', credentials)).json();
  const notes = async () => {
    const response = await (await fetch(fixture.origin + '/api/notes', { headers: { Authorization: `Bearer ${token}` } })).json();
    return Array.isArray(response) ? response : response.notes || [];
  };

  // Reading the selection needs the click that grants activeTab, which a test
  // can't make, so the test copy may read every page instead.
  const extension = path.join(temp, 'extension');
  await cp(path.join(root, 'browser-extension'), extension, { recursive: true });
  const manifest = JSON.parse(await readFile(path.join(extension, 'manifest.json'), 'utf8'));
  assert.deepEqual(manifest.permissions.sort(), ['activeTab', 'contextMenus', 'scripting', 'storage'], 'no access to sites in the real one');
  assert.equal(manifest.host_permissions, undefined);
  await writeFile(path.join(extension, 'manifest.json'), JSON.stringify({ ...manifest, host_permissions: ['<all_urls>'] }));

  // Extensions need the full Chromium build (not the headless shell). Set
  // KEPT_EXTENSION_CHROMIUM to use one from another Playwright version.
  context = await chromium.launchPersistentContext(path.join(temp, 'profile'), {
    channel: 'chromium', headless: true, viewport: { width: 1200, height: 800 },
    ...(process.env.KEPT_EXTENSION_CHROMIUM ? { executablePath: process.env.KEPT_EXTENSION_CHROMIUM } : {}),
    args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`]
  });
  const worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker');
  const extensionId = new URL(worker.url()).host;

  // Installing opens the options page, which asks for the server address.
  // Chrome shows it inside its extensions page.
  const isOptions = page => page.url().includes('/options.html') || page.url().includes(`options=${extensionId}`);
  const optionsOpened = async () => {
    for (let i = 0; i < 50; i++) {
      if (context.pages().some(isOptions)) return;
      await new Promise(resolve => setTimeout(resolve, 200));
    }
    assert.fail('the options page opens');
  };
  await optionsOpened();
  const options = await context.newPage();
  await options.goto(`chrome-extension://${extensionId}/options.html`);
  await options.locator('#server').fill('not a web address');
  await options.getByRole('button', { name: 'Save' }).click();
  assert.match(await options.locator('#status').innerText(), /doesn't look like a web address/);
  await options.locator('#server').fill(fixture.origin + '/login');
  await options.getByRole('button', { name: 'Save' }).click();
  await options.getByRole('link', { name: /Open Kept/ }).waitFor();
  assert.equal(await options.locator('#server').inputValue(), fixture.origin, 'trims the page from the address');
  assert.deepEqual(await worker.evaluate(() => chrome.storage.sync.get('server')), { server: fixture.origin });
  console.log('PASS options page saves the server address');

  // Defaults for new notes: labels, and Kept's colours and patterns, drawn as
  // previews. They're saved as they change.
  await options.locator('#colours [data-color="aqua"]').waitFor();
  assert.ok(await options.locator('#colours .swatch').count() > 50, 'shows Kept\'s colours');
  assert.ok(await options.locator('#patterns .pattern[data-pattern]').count() > 20, 'shows Kept\'s patterns');
  assert.match(await options.locator('#patterns [data-pattern="lemons"]').evaluate(el => el.style.backgroundImage), /^url\("data:image\/svg\+xml,/);
  await options.locator('#labels').fill('Reading list, Web, reading list');
  await options.locator('#labels').press('Tab');
  await options.locator('#colours [data-color="aqua"]').click();
  await options.locator('#patterns [data-pattern="lemons"]').click();
  assert.equal(await options.locator('#colours [data-color="aqua"]').getAttribute('aria-pressed'), 'true');
  assert.equal(await options.locator('#labels').inputValue(), 'Reading list, Web');
  // The pattern previews show on the chosen colour.
  assert.equal(await options.locator('#patterns [data-pattern="lemons"]').evaluate(el => getComputedStyle(el).backgroundColor), 'rgb(203, 240, 248)');
  assert.deepEqual(await worker.evaluate(() => chrome.storage.sync.get(['labels', 'color', 'pattern'])),
    { labels: ['Reading list', 'Web'], color: 'aqua', pattern: 'lemons' });
  console.log('PASS options page saves labels, colour and pattern for new notes');

  // Addresses with characters that need escaping survive the trip.
  assert.equal(await worker.evaluate(() => keptExtension.quickAddUrl('https://kept.example.com/', { title: 'A & B', text: 'x=1&y=2', url: 'javascript:alert(1)' })),
    'https://kept.example.com/new#title=A+%26+B&text=x%3D1%26y%3D2&close=1');
  assert.equal(await worker.evaluate(() => keptExtension.quickAddUrl('https://kept.example.com', { title: 'T' }, { labels: ['Reading list', 'Web'], color: 'aqua', pattern: 'lemons' })),
    'https://kept.example.com/new#title=T&label=Reading+list&label=Web&color=aqua&pattern=lemons&close=1');

  // Sign in to Kept in this browser, then save a page with text selected.
  const session = await (await context.request.get(fixture.origin + '/api/auth/browser/session')).json();
  assert.ok((await context.request.post(fixture.origin + '/api/auth/browser/login', {
    data: credentials, headers: { 'X-CSRF-Token': session.csrfToken, Origin: fixture.origin } })).ok());
  await context.addInitScript(() => localStorage.setItem('kept_notification_permission_prompt_dismissed', '1'));
  await context.route('https://news.example.test/**', route => route.fulfill({ contentType: 'text/html',
    body: '<title>An article &amp; more</title><p id="a">First paragraph.</p><p id="b">Second paragraph.</p>' }));
  const article = await context.newPage();
  await article.goto('https://news.example.test/story?id=7&ref=home');
  await article.evaluate(() => {
    const range = document.createRange();
    range.setStart(document.getElementById('a').firstChild, 0);
    range.setEnd(document.getElementById('b').firstChild, 6);
    getSelection().removeAllRanges(); getSelection().addRange(range);
  });
  const opened = context.waitForEvent('page', { predicate: page => page.url().startsWith(fixture.origin) });
  await worker.evaluate(async () => {
    const [tab] = await chrome.tabs.query({ url: 'https://news.example.test/*' });
    await keptExtension.savePage(tab);
  });
  const kept = await opened;
  kept.setDefaultTimeout(15000);
  const closed = kept.waitForEvent('close', { timeout: 20000 });
  const windowType = await worker.evaluate(async origin => (await chrome.windows.getAll({ populate: true }))
    .find(win => win.tabs.some(tab => tab.url?.startsWith(origin)))?.type, fixture.origin);
  assert.equal(windowType, 'popup', 'opens in its own small window');
  const composer = kept.locator('app-input .note-main:visible').first();
  await composer.locator('.note-title[contenteditable]').waitFor();
  assert.equal(await composer.locator('.note-title[contenteditable]').innerText(), 'An article & more');
  const body = composer.locator('.note-body[contenteditable]').first();
  assert.match(await body.innerText(), /First paragraph\.\n+Second/);
  assert.equal(await body.locator('.editor-link-preview-slot').getAttribute('data-url'), 'https://news.example.test/story?id=7&ref=home');
  await body.locator('.editor-link-preview-slot .editor-link-preview-card').waitFor();
  // It's saved as it opens, says so, and the window closes by itself.
  await kept.locator('.quick-add-saved', { hasText: 'Saved' }).waitFor();
  await closed;
  assert.equal(await worker.evaluate(async origin => (await chrome.windows.getAll({ populate: true }))
    .some(win => win.tabs.some(tab => tab.url?.startsWith(origin))), fixture.origin), false, 'the window is gone');
  let saved;
  for (let i = 0; i < 50 && !saved; i++) {
    saved = (await notes()).find(note => note.noteTitle === 'An article &amp; more' || note.noteTitle === 'An article & more');
    if (!saved) await new Promise(resolve => setTimeout(resolve, 200));
  }
  assert.ok(saved, 'the note is saved');
  assert.match(saved.noteBody, /news\.example\.test\/story\?id=7&amp;ref=home/);
  assert.deepEqual((saved.labels || []).map(label => label.name).sort(), ['Reading list', 'Web']);
  assert.match(saved.bgColor, /^(#cbf0f8|rgb\(203, 240, 248\))$/i);
  assert.equal(saved.pattern, 'lemons');
  console.log(`PASS saving a page with selected text and the defaults, then the window closes (extension ${extensionId})`);

  // With no server address set, the button opens the options page instead.
  await worker.evaluate(() => chrome.storage.sync.clear());
  for (const page of context.pages().filter(isOptions)) await page.close();
  await worker.evaluate(async () => keptExtension.savePage((await chrome.tabs.query({ url: 'https://news.example.test/*' }))[0]));
  await optionsOpened();
  console.log('PASS no server address: opens the options page');
} finally {
  await context?.close();
  await fixture.close();
  await rm(temp, { recursive: true, force: true });
}
