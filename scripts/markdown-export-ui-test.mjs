import assert from 'node:assert/strict';
import AdmZip from 'adm-zip';
import { chromium } from 'playwright';
import { startFixture } from '../test-support/session-fixture.cjs';

// Settings → Markdown saves notes other tools can open: real Markdown, photos
// as files, and one file per note even when two share a title.
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
const fixture = await startFixture();
let browser;
try {
  const credentials = { username: 'markdown-export', password: 'isolated-markdown-export-password' };
  let token;
  const post = async (path, body) => {
    const response = await fetch(fixture.origin + '/api' + path, { method: 'POST', body: body instanceof FormData ? body : JSON.stringify(body),
      headers: { ...(body instanceof FormData ? {} : { 'Content-Type': 'application/json' }), ...(token ? { Authorization: `Bearer ${token}` } : {}) } });
    assert.ok(response.ok, await response.clone().text());
    return response.json();
  };
  await post('/setup/admin', credentials);
  token = (await post('/auth/login', credentials)).token;
  await post('/users/me/mark-demo-notes-created', {});
  const form = new FormData(); form.append('image', new Blob([png], { type: 'image/png' }), 'cat.png');
  const { url } = await post('/uploads/images', form);
  const drawing = `data:image/png;base64,${png.toString('base64')}`;
  const plain = { labels: [], images: [], checkBoxes: [] };
  await post('/notes', { ...plain, noteTitle: 'Trip: 1/2 &amp; more', noteBody: `<h1>Plan</h1><b>Pack</b> bags<div class="inline-note-image-wrap" contenteditable="false"><img class="inline-note-image" src="${url}" alt="My cat"></div>`,
    images: [{ id: 'a', dataUrl: drawing, name: 'Drawing', placement: 'bottom' }] });
  await post('/notes', { ...plain, noteTitle: 'Same', noteBody: 'first' });
  await post('/notes', { ...plain, noteTitle: 'same', noteBody: 'second' });
  await post('/notes', { ...plain, noteTitle: '', noteBody: 'no title' });
  await post('/notes', { ...plain, noteTitle: 'Broken photo', noteBody: 'text', images: [{ id: 'b', dataUrl: '/api/uploads/images/missing.png', name: 'Gone', placement: 'top' }] });

  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, serviceWorkers: 'block', acceptDownloads: true });
  const session = await (await context.request.get(fixture.origin + '/api/auth/browser/session')).json();
  await context.request.post(fixture.origin + '/api/auth/browser/login', { data: credentials, headers: { 'X-CSRF-Token': session.csrfToken, Origin: fixture.origin } });
  await context.addInitScript(() => localStorage.setItem('kept_notification_permission_prompt_dismissed', '1'));
  const page = await context.newPage();
  page.setDefaultTimeout(15000);
  const errors = []; page.on('pageerror', error => errors.push(error.message));
  await page.goto(fixture.origin + '/settings', { waitUntil: 'domcontentloaded' });
  const [download] = await Promise.all([page.waitForEvent('download'), page.locator('.export-section').getByRole('button', { name: 'Markdown' }).click()]);
  const zip = new AdmZip(await download.path());
  await page.getByText("Images that couldn't be included: 1.").waitFor();

  const names = zip.getEntries().map(entry => entry.entryName);
  const date = new Date().toISOString().slice(0, 10), files = names.filter(name => name.endsWith('.md')).sort();
  assert.equal(files.length, 5, `every note has its own file: ${files}`);
  assert.deepEqual(files.map(name => name.replace(/^\d{4}-\d\d-\d\d - /, '')).sort((a, b) => a.localeCompare(b)),
    ['Broken photo.md', files.some(name => name.endsWith('Same (2).md')) ? 'same.md' : 'Same.md', files.some(name => name.endsWith('Same (2).md')) ? 'Same (2).md' : 'same (2).md', 'Trip- 1-2 & more.md', 'Untitled note.md'].sort((a, b) => a.localeCompare(b)));
  const read = title => zip.readAsText(files.find(name => name.includes(title)));
  const trip = read('Trip');
  assert.ok(trip.startsWith('---\ntitle: "Trip: 1/2 & more"\ncreated: '), trip);
  assert.ok(trip.includes('\n# Trip: 1/2 & more\n\n## Plan\n\n**Pack** bags  \n![My cat](images/'), trip);
  assert.ok(!/<(?:div|img|b|h1)\b|data:|\/api\//.test(trip), 'no HTML, embedded data or private addresses');
  const linked = [...trip.matchAll(/!\[[^\]]*\]\(([^)]+)\)/g)].map(match => match[1]);
  assert.equal(linked.length, 2);
  for (const path of linked) assert.deepEqual(zip.readFile(path), png, `${path} is in the ZIP`);
  assert.ok(!/!\[|missing/.test(read('Broken photo')), 'an image that could not be fetched leaves no broken link');
  assert.deepEqual(errors, []);
  console.log(`Markdown export: ${files.length} notes and ${linked.length} images saved as files, dated ${date}.`);
} finally {
  await browser?.close();
  await fixture.close();
}
