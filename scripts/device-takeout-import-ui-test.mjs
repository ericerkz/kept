import assert from 'node:assert/strict';
import AdmZip from 'adm-zip';
import { chromium } from 'playwright';
import { startFixture } from '../test-support/session-fixture.cjs';

// Google Keep's Takeout ZIP imports into the notes on this device, without a
// server (#262): text, links, checklists, labels, colours, pins, dates, photos.
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
const usec = day => Date.UTC(2021, 0, day) * 1000;
const keep = (title, extra) => ({ title, color: 'DEFAULT', isTrashed: false, isPinned: false, isArchived: false,
  createdTimestampUsec: usec(1), userEditedTimestampUsec: usec(2), ...extra });
function takeout(notes, folder = 'Takeout/Keep/') {
  const zip = new AdmZip();
  notes.forEach((note, index) => {
    zip.addFile(`${folder}note-${index}.json`, Buffer.from(JSON.stringify(note)));
    zip.addFile(`${folder}note-${index}.html`, Buffer.from('<html></html>'));
  });
  zip.addFile(`${folder}photo.jpg`, png);
  return { name: 'takeout.zip', mimeType: 'application/zip', buffer: zip.toBuffer() };
}
const notes = [
  keep('Trip & plans', { textContent: 'Pack <light>\nBook hotel', color: 'YELLOW', isPinned: true, labels: [{ name: 'Travel' }, { name: 'travel' }],
    annotations: [{ url: 'https://example.com/hotel', title: 'Hotel' }, { url: 'javascript:alert(1)', title: 'Bad' }] }),
  keep('Groceries', { listContent: [{ text: 'Milk', isChecked: true }, { text: 'Bread', isChecked: false }], labels: [{ name: 'Home' }] }),
  // Takeout names this photo .jpeg in the note, and .jpg in the ZIP.
  keep('Photo', { textContent: 'A photo', attachments: [{ filePath: 'photo.jpeg', mimetype: 'image/jpeg' }] }),
  keep('Old', { textContent: 'Archived', isArchived: true }),
  keep('Gone', { textContent: 'In the bin', isTrashed: true }),
  ...Array.from({ length: 60 }, (_, index) => keep(`Bulk ${index}`, { textContent: `Text ${index}` }))
];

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
  page.setDefaultTimeout(20000);
  const errors = [], uploads = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('request', request => { if (/\/api\/import/.test(request.url())) uploads.push(request.url()); });
  await page.goto(fixture.origin, { waitUntil: 'domcontentloaded' });
  await page.getByText('Use on this device').click();
  await page.locator('app-navbar .pic-container').waitFor();

  await page.goto(fixture.origin + '/settings', { waitUntil: 'domcontentloaded' });
  const input = page.locator('.takeout-section input[type="file"]');
  await input.waitFor({ state: 'attached' });
  assert.equal(await page.locator('.export-section').count(), 0, 'only the import is added to device-only settings');
  await page.locator('.takeout-section .instruction-toggle').click();
  await page.getByText('nothing is uploaded').waitFor();
  assert.ok(!/LAN|proxy/i.test(await page.locator('.takeout-section').innerText()), 'no advice about servers');
  const result = page.locator('.takeout-result');

  await input.setInputFiles(takeout(notes));
  await result.filter({ hasText: 'Imported 64 of 65 notes' }).waitFor();
  assert.match(await result.innerText(), /1 pinned/);
  await input.setInputFiles(takeout(notes));
  await result.filter({ hasText: 'Imported 0 of 65 notes' }).waitFor();
  assert.match(await result.innerText(), /64/, 'importing the same ZIP again skips the notes already here');

  const zip = new AdmZip(); zip.addFile('Takeout/Drive/report.json', Buffer.from('{}'));
  await input.setInputFiles({ name: 'other.zip', mimeType: 'application/zip', buffer: zip.toBuffer() });
  await page.locator('.error.takeout-result').filter({ hasText: 'No Google Keep notes were found' }).waitFor();

  // Everything is on the device after reopening the app.
  await page.goto(fixture.origin, { waitUntil: 'domcontentloaded' });
  const card = title => page.locator('app-notes .note-container').filter({ hasText: title }).first();
  await card('Trip & plans').waitFor();
  const stored = await page.evaluate(async () => {
    const db = await new Promise((resolve, reject) => { const open = indexedDB.open('kept-offline-v1'); open.onsuccess = () => resolve(open.result); open.onerror = reject; });
    const all = name => new Promise(resolve => { const request = db.transaction(name).objectStore(name).getAll(); request.onsuccess = () => resolve(request.result); });
    const [notes, labels, blobs] = [await all('notes'), await all('labels'), await all('blobs')];
    return { notes: notes.map(row => row.value), labels: labels.map(row => row.value), blobs: blobs.map(row => ({ key: row.blobKey, type: row.value.type, size: row.value.size })) };
  });
  const find = title => stored.notes.find(note => note.noteTitle === title);
  const trip = find('Trip &amp; plans');
  assert.ok(trip.pinned && trip.bgColor === '#fff8b8');
  assert.match(trip.noteBody, /Pack &lt;light&gt;<br>Book hotel<br><a [^>]*href="https:\/\/example\.com\/hotel"/);
  assert.ok(!/javascript:/.test(trip.noteBody));
  assert.deepEqual([trip.createdAt, trip.updatedAt], ['2021-01-01T00:00:00.000Z', '2021-01-02T00:00:00.000Z']);
  assert.deepEqual(trip.labels.map(label => label.name), ['Travel']);
  assert.equal(stored.labels.filter(label => /^travel$/i.test(label.name)).length, 1);
  assert.equal(trip.labels[0].id, stored.labels.find(label => label.name === 'Travel').id);
  assert.deepEqual(find('Groceries').checkBoxes.map(box => [box.data, box.done]), [['Milk', true], ['Bread', false]]);
  assert.equal(find('Old').archived, true);
  assert.equal(find('Gone'), undefined);
  assert.equal(new Set(stored.notes.map(note => note.id)).size, stored.notes.length, 'every note has its own id');
  const image = find('Photo').images[0];
  assert.deepEqual(stored.blobs.find(blob => blob.key === `media:${image.dataUrl}`), { key: `media:${image.dataUrl}`, type: 'image/jpeg', size: png.length });
  await card('A photo').locator('img').first().scrollIntoViewIfNeeded();
  await page.waitForFunction(() => [...document.querySelectorAll('app-notes .note-container')].find(card => card.textContent.includes('A photo'))?.querySelector('app-note-preview-images img, .note-images img')?.naturalWidth > 0);
  assert.deepEqual(uploads, [], 'nothing is sent to a server');
  assert.deepEqual(errors, []);
  console.log('Google Keep imports into a device-only library with its text, links, lists, labels, colours, pins, dates and photos, and never twice.');
} finally {
  await browser?.close();
  await fixture.close();
}
