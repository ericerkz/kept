// node scripts/note-text-links-ui-test.mjs   (needs `npm run build` first)
// Links in an open note's text: a click edits them and Ctrl/Cmd+click opens
// them, as in checklist rows. On touch screens a tap opens a link unless that
// text is being edited. Links in code never open. Removing a link's preview
// card leaves the link in the text, and it stays a link, not a card.
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright';
import { startFixture } from '../test-support/session-fixture.cjs';

const fixture = await startFixture();
let browser;
try {
  const credentials = { username: 'text-links', password: 'text-links-password' };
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
  const site = 'https://example.com/plain', mail = 'mailto:camp@example.com', article = 'https://example.com/article';
  const create = (noteTitle, noteBody) => api('/notes', { noteTitle, noteBody, images: [], labels: [], checkBoxes: [] });
  const links = await create('Links', `<div>Visit <a class="no-link-preview" href="${site}">the site</a> or <a href="${mail}">write to us</a> soon.</div>`
    + `<pre><code>curl https://example.com/in-code</code></pre>`);

  const launch = async (engine, touch, account = credentials) => {
    browser = await engine.launch({ headless: true });
    const context = await browser.newContext({ serviceWorkers: 'block',
      viewport: touch ? { width: 390, height: 844 } : { width: 1200, height: 900 },
      ...(touch ? { hasTouch: true, ...(engine === chromium ? { isMobile: true } : {}) } : {}) });
    await context.addInitScript(() => {
      localStorage.setItem('kept_notification_permission_prompt_dismissed', '1');
      window.__opened = [];
      window.open = href => { window.__opened.push(href); return null; };
    });
    const page = await context.newPage();
    page.setDefaultTimeout(15000);
    await page.goto(fixture.origin, { waitUntil: 'domcontentloaded' });
    page.on('dialog', dialog => dialog.accept(page.dialogAnswers?.shift() ?? ''));
    await page.getByLabel('Username', { exact: true }).fill(account.username);
    await page.getByLabel('Password', { exact: true }).fill(account.password);
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await page.locator('app-notes').waitFor();
    return page;
  };
  const openNote = async (page, id) => {
    await page.locator(`app-notes .note-container[data-note-id="${id}"] .title`).click();
    const editor = page.locator('app-input .note-main:visible').last();
    const body = editor.locator('.note-body:not(.ph)').first();
    await body.waitFor();
    return { editor, body };
  };
  const opened = page => page.evaluate(() => window.__opened.splice(0));
  const editing = page => page.evaluate(() => !!document.activeElement?.classList.contains('note-body'));
  const blur = page => page.evaluate(() => { document.activeElement?.blur(); getSelection().removeAllRanges(); });
  const caretIn = (page, href) => page.evaluate(href => {
    const node = getSelection().anchorNode;
    return !!(node && (node.nodeType === 1 ? node : node.parentElement).closest(`a[href="${href}"]`));
  }, href);

  // Desktop: a click edits, Ctrl/Cmd+click opens.
  {
    const page = await launch(chromium, false);
    const { body } = await openNote(page, links.id);
    const siteLink = body.locator(`a[href="${site}"]`), mailLink = body.locator(`a[href="${mail}"]`);
    await siteLink.waitFor();
    assert.equal(await body.locator('.editor-link-preview-slot').count(), 0, 'a link whose preview was removed shows no card');
    await blur(page);
    await siteLink.click();
    await page.waitForTimeout(200);
    assert.deepEqual(await opened(page), [], 'a plain click on a link edits the text');
    assert.ok(await editing(page) && await caretIn(page, site), 'the caret lands in the link');
    const modifier = process.platform === 'darwin' ? 'Meta' : 'Control';
    await siteLink.click({ modifiers: [modifier] });
    await mailLink.click({ modifiers: [modifier] });
    await page.waitForTimeout(200);
    assert.deepEqual(await opened(page), [site, mail], 'Ctrl/Cmd+click opens web and email links');
    const code = body.locator('pre');
    assert.equal(await code.locator('a').count(), 0, 'a URL in code shows as code, not a link');
    await code.click({ modifiers: [modifier] });
    await page.waitForTimeout(200);
    assert.deepEqual(await opened(page), [], 'Ctrl/Cmd+click in code opens nothing');
    console.log('PASS desktop: click edits a link, Ctrl/Cmd+click opens it, code never opens');
    await browser.close();
    browser = undefined;
  }

  // Touch: a tap opens a link unless the text is being edited; a long press is left alone.
  for (const [engine, label] of [[chromium, 'Android-sized Chromium'], [webkit, 'iPhone-sized WebKit']]) {
    const page = await launch(engine, true);
    const { body } = await openNote(page, links.id);
    const siteLink = body.locator(`a[href="${site}"]`);
    await siteLink.waitFor();
    await blur(page);
    await siteLink.tap();
    await page.waitForTimeout(300);
    assert.deepEqual(await opened(page), [site], `${label}: tapping a link opens it`);
    assert.equal(await editing(page), false, `${label}: and doesn't start editing or open the keyboard`);
    assert.equal(await body.getAttribute('contenteditable'), 'true', `${label}: the text stays editable`);

    // Tap the word "soon.", which isn't part of a link.
    const word = await body.evaluate(el => {
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      while (walker.nextNode()) {
        const node = walker.currentNode, at = node.textContent.indexOf('soon.');
        if (at < 0) continue;
        const range = document.createRange(); range.setStart(node, at); range.setEnd(node, at + 5);
        const box = range.getBoundingClientRect(), frame = el.getBoundingClientRect();
        return { x: box.x + box.width / 2 - frame.x, y: box.y + box.height / 2 - frame.y };
      }
    });
    await body.tap({ position: word });
    await page.waitForTimeout(300);
    assert.equal(await editing(page), true, `${label}: tapping the text still edits it`);
    await siteLink.tap();
    await page.waitForTimeout(300);
    assert.deepEqual(await opened(page), [], `${label}: while editing, a tap on a link places the caret`);

    await blur(page);
    await body.locator('pre').tap();
    await page.waitForTimeout(300);
    assert.deepEqual(await opened(page), [], `${label}: a tap in code opens nothing`);

    // WebKit can't construct synthetic touches, so this runs in Chromium; the code path is shared.
    if (engine === chromium) {
      await blur(page);
      const box = await siteLink.boundingBox();
      const point = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
      const touchEvent = (type, at) => siteLink.evaluate((el, { type, at }) => {
        const t = new Touch({ identifier: 9, target: el, clientX: at.x, clientY: at.y });
        el.dispatchEvent(new TouchEvent(type, { bubbles: true, cancelable: true, touches: type === 'touchend' ? [] : [t], changedTouches: [t] }));
      }, { type, at });
      await touchEvent('touchstart', point);
      await page.waitForTimeout(450);
      await touchEvent('touchend', point);
      await page.waitForTimeout(200);
      assert.deepEqual(await opened(page), [], `${label}: a long press doesn't open the link`);
      assert.equal(await body.getAttribute('contenteditable'), 'true', `${label}: and the text stays editable`);
    }
    console.log(`PASS ${label}: tap opens a link unless editing, code and long presses don't`);
    await browser.close();
    browser = undefined;
  }

  // Shared notes and unlocked locked notes use the same editor and behave the same.
  {
    const modifier = process.platform === 'darwin' ? 'Meta' : 'Control';
    const checkLinks = async (page, body, label) => {
      const siteLink = body.locator(`a[href="${site}"]`);
      await siteLink.waitFor();
      await blur(page);
      await siteLink.click();
      await page.waitForTimeout(200);
      assert.deepEqual(await opened(page), [], `${label}: a click edits the link`);
      assert.ok(await caretIn(page, site), `${label}: with the caret in it`);
      await siteLink.click({ modifiers: [modifier] });
      await page.waitForTimeout(200);
      assert.deepEqual(await opened(page), [site], `${label}: Ctrl/Cmd+click opens it`);
    };
    const friend = { username: 'text-links-friend', password: credentials.password };
    const friendUser = await api('/users', friend);
    const shared = await create('Shared links', `<div>Shared: <a class="no-link-preview" href="${site}">the site</a> here.</div>`);
    await api(`/notes/${shared.id}/collaborators`, { userIds: [friendUser.id] }, 'PUT');
    let page = await launch(chromium, false, friend);
    await checkLinks(page, (await openNote(page, shared.id)).body, 'shared note');
    await browser.close();
    browser = undefined;

    const secret = await create('Locked links', `<div>Private: <a class="no-link-preview" href="${site}">the site</a> here.</div>`);
    page = await launch(chromium, false);
    const first = await openNote(page, secret.id);
    await first.editor.locator('.more').first().click();
    page.dialogAnswers = ['links passcode', 'links passcode'];
    await page.getByText('Lock note', { exact: true }).click();
    for (let attempt = 0; attempt < 40 && (await api(`/notes/${secret.id}`)).lockHash !== 'e2e:v1'; attempt++) await page.waitForTimeout(250);
    assert.equal((await api(`/notes/${secret.id}`)).lockHash, 'e2e:v1', 'the note is locked');
    await page.reload();
    await page.locator('app-notes').waitFor();
    page.dialogAnswers = ['links passcode'];
    await checkLinks(page, (await openNote(page, secret.id)).body, 'unlocked locked note');
    console.log('PASS shared notes and unlocked locked notes behave the same');
    await browser.close();
    browser = undefined;
  }

  // Removing a preview card leaves the link, and it stays a plain link.
  {
    const note = await create('Reading', `<div>Read ${article} today</div>`);
    const page = await launch(chromium, false);
    const { body } = await openNote(page, note.id);
    const remove = body.locator('.editor-link-preview-remove').first();
    await remove.waitFor();
    await remove.click();
    const link = body.locator(`a.no-link-preview[href="${article}"]`);
    await link.waitFor();
    assert.equal(await link.textContent(), article, 'the URL stays in the text');
    await page.waitForTimeout(1200);
    assert.equal(await body.locator('.editor-link-preview-slot').count(), 0, 'and it does not turn back into a card');
    await page.keyboard.press('Escape');
    await page.locator('app-input .note-main.modal-open, app-input .note-main:visible .note-body:not(.ph)').first().waitFor({ state: 'detached' }).catch(() => {});
    let saved = '';
    for (let attempt = 0; attempt < 40 && !saved.includes('no-link-preview'); attempt++) {
      saved = (await api(`/notes/${note.id}`)).noteBody || '';
      if (!saved.includes('no-link-preview')) await page.waitForTimeout(250);
    }
    assert.match(saved, new RegExp(`<a[^>]*class="no-link-preview"[^>]*>${article.replace(/[/.]/g, '\\$&')}</a>`), 'the note saves it as a link');
    assert.match(saved, /Read .*today/, 'the text around it is kept');
    const card = page.locator(`app-notes .note-container[data-note-id="${note.id}"]`);
    await card.locator(`a[href="${article}"]`).waitFor();
    assert.equal(await card.locator('app-link-preview').count(), 0, 'the note card shows the link, not a preview');
    const cards = await api('/notes?view=card');
    assert.equal((cards.notes || cards).find(item => item.id === note.id).linkCount, 0, 'and counts no hidden previews');

    const reopened = await openNote(page, note.id);
    await reopened.body.locator(`a.no-link-preview[href="${article}"]`).waitFor();
    assert.equal(await reopened.body.locator('.editor-link-preview-slot').count(), 0, 'reopening keeps it a plain link');
    console.log('PASS removing a preview keeps the link as plain text, in the editor, the card and after reopening');
    await browser.close();
    browser = undefined;
  }
} finally {
  await browser?.close();
  await fixture.close();
}
