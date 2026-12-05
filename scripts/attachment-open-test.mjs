// node scripts/attachment-open-test.mjs   (needs `npm run build` first)
// #184: clicking an attachment opens PDFs and text files in a new tab instead
// of downloading them. Text formats, XML included, are shown as plain text so
// nothing in them runs. Other files, and the download button, still download.
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright';
import { startFixture } from '../test-support/session-fixture.cjs';

const fixture = await startFixture();
let browser;
try {
  const credentials = { username: 'attachment-open', password: 'attachment-open-password' };
  let token;
  const api = async (path, body, method = body ? 'POST' : 'GET') => {
    const isForm = body instanceof FormData;
    const response = await fetch(`${fixture.origin}/api${path}`, { method,
      headers: { ...(isForm || !body ? {} : { 'Content-Type': 'application/json' }), ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: body === undefined ? undefined : isForm ? body : JSON.stringify(body) });
    assert.ok(response.ok, `${method} ${path}: ${response.status} ${await response.clone().text()}`);
    return response.json();
  };
  await api('/setup/admin', credentials);
  token = (await api('/auth/login', credentials)).token;
  await api('/users/me/mark-demo-notes-created', {});
  const note = await api('/notes', { noteTitle: 'Trip documents', noteBody: '', isCbox: false, labels: [], images: [] });
  const files = {
    'itinerary.txt': ['text/plain', 'Day 1: Lisbon'],
    'feed.xml': ['application/xml', '<?xml version="1.0"?><html xmlns="http://www.w3.org/1999/xhtml"><script>window.opener=null;document.title="RAN"</script><p>Hello</p></html>'],
    'ticket.pdf': ['application/pdf', '%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj 2 0 obj<</Type/Pages/Kids[]/Count 0>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF'],
    'budget.xlsx': ['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'PK\u0003\u0004not really a spreadsheet']
  };
  for (const [name, [type, contents]] of Object.entries(files)) {
    const form = new FormData();
    form.append('file', new Blob([contents], { type }), name);
    await api(`/notes/${note.id}/attachments`, form);
  }

  // Headless Chromium has no PDF viewer (like Chrome on Android); WebKit, as in Safari, does.
  for (const engine of [chromium, webkit]) {
  browser = await engine.launch({ headless: true });
  for (const place of ['note card', 'editor']) {
    const context = await browser.newContext({ serviceWorkers: 'block', acceptDownloads: true, viewport: { width: 1200, height: 900 } });
    await context.addInitScript(() => localStorage.setItem('kept_notification_permission_prompt_dismissed', '1'));
    const page = await context.newPage();
    page.setDefaultTimeout(15000);
    await page.goto(fixture.origin, { waitUntil: 'domcontentloaded' });
    await page.getByLabel('Username', { exact: true }).fill(credentials.username);
    await page.getByLabel('Password', { exact: true }).fill(credentials.password);
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await page.locator('app-notes').waitFor();
    let scope = page.locator(`app-notes .note-container[data-note-id="${note.id}"]`);
    if (place === 'editor') {
      await scope.locator('.title').click();
      scope = page.locator('app-input .note-main:visible').last();
    }
    const card = name => scope.locator('.attachment-card').filter({ hasText: name });
    await card('itinerary.txt').waitFor();

    const opened = async name => {
      const [tab] = await Promise.all([context.waitForEvent('page'), card(name).locator('.attachment-name').click()]);
      await tab.waitForURL(/^blob:/);
      return tab;
    };
    const text = await opened('itinerary.txt');
    assert.equal(await text.evaluate(() => document.contentType), 'text/plain', `${place}: text opens as plain text`);
    assert.equal((await text.locator('body').innerText()).trim(), 'Day 1: Lisbon');
    await text.close();

    const xml = await opened('feed.xml');
    assert.equal(await xml.evaluate(() => document.contentType), 'text/plain', `${place}: XML is shown as text, never as markup`);
    assert.notEqual(await xml.title(), 'RAN', `${place}: nothing in the file runs`);
    assert.match(await xml.locator('body').innerText(), /<script>/);
    await xml.close();

    // PDFs open in a tab only where the browser can show them (not headless
    // Chromium, nor Chrome on Android); otherwise they download as before.
    if (await page.evaluate(() => navigator.pdfViewerEnabled === true)) {
      const pdf = await opened('ticket.pdf');
      assert.equal(await pdf.evaluate(() => document.contentType), 'application/pdf', `${place}: the PDF opens in a tab`);
      await pdf.close();
    } else {
      const before = context.pages().length;
      const [pdf] = await Promise.all([page.waitForEvent('download'), card('ticket.pdf').locator('.attachment-name').click()]);
      assert.equal(pdf.suggestedFilename(), 'ticket.pdf', `${place}: without a PDF viewer, the PDF downloads under its own name`);
      assert.equal(context.pages().length, before, `${place}: and no blank tab is left`);
      assert.equal(await card('ticket.pdf').getAttribute('title'), null);
    }

    // Office files and archives can't be shown in a browser, so they download.
    const pages = context.pages().length;
    const [office] = await Promise.all([page.waitForEvent('download'), card('budget.xlsx').locator('.attachment-name').click()]);
    assert.equal(office.suggestedFilename(), 'budget.xlsx');
    assert.equal(context.pages().length, pages, `${place}: no tab for a spreadsheet`);
    // The download button always downloads.
    const [saved] = await Promise.all([page.waitForEvent('download'), card('itinerary.txt').locator('.attachment-download').click({ force: true })]);
    assert.equal(saved.suggestedFilename(), 'itinerary.txt');
    assert.equal(context.pages().length, pages, `${place}: the download button opens no tab`);
    assert.equal(await card('itinerary.txt').getAttribute('title'), 'Open attachment');
    assert.equal(await card('budget.xlsx').getAttribute('title'), null);
    console.log(`PASS ${engine.name()} ${place}: PDFs and text open in a tab (XML as text); other files and the download button download`);
    await context.close();
  }
  await browser.close();
  browser = undefined;
  }
} finally {
  await browser?.close();
  await fixture.close();
}
