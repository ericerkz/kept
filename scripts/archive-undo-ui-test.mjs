import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { startFixture } from '../test-support/session-fixture.cjs';

// Archiving from an open note offers Undo, and the message stays above the
// phone's navigation buttons (#257). In light theme the page's scrollbar
// handle is visible, and the header icons are evenly spaced (#264). The iOS
// app's page offset doesn't reach into note cards (#272).
const fixture = await startFixture();
let browser;
try {
  const credentials = { username: 'archive-undo', password: 'isolated-archive-undo-password' };
  const json = (path, body, token, method = 'POST') => fetch(fixture.origin + '/api' + path, {
    method: body === undefined ? 'GET' : method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body)
  }).then(async response => { assert.ok(response.ok, await response.clone().text()); return response.json(); });
  await json('/setup/admin', credentials);
  const { token } = await json('/auth/login', credentials);
  await json('/users/me/mark-demo-notes-created', {}, token);
  const note = await json('/notes', { noteTitle: 'Archive me', noteBody: 'Some text', labels: [], images: [], checkBoxes: [] }, token);
  const archived = async () => !!(await json(`/notes/${note.id}`, undefined, token)).archived;
  const until = async (check, message) => {
    for (let attempt = 0; attempt < 50; attempt++) { if (await check()) return; await new Promise(resolve => setTimeout(resolve, 100)); }
    assert.fail(message);
  };

  browser = await chromium.launch({ headless: true, ignoreDefaultArgs: ['--hide-scrollbars'] });
  async function open(options) {
    const context = await browser.newContext({ colorScheme: 'light', ...options, serviceWorkers: 'block' });
    const session = await (await context.request.get(fixture.origin + '/api/auth/browser/session')).json();
    assert.ok((await context.request.post(fixture.origin + '/api/auth/browser/login', {
      data: credentials, headers: { 'X-CSRF-Token': session.csrfToken, Origin: fixture.origin }
    })).ok());
    await context.addInitScript(() => localStorage.setItem('kept_notification_permission_prompt_dismissed', '1'));
    const page = await context.newPage();
    page.setDefaultTimeout(15000);
    await page.goto(fixture.origin, { waitUntil: 'domcontentloaded' });
    await page.locator('app-notes .note-container').first().waitFor();
    return { context, page };
  }
  const bar = page => page.locator('.snackbar-container');

  for (const [name, options, button] of [
    ['phone', { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true }, '.mobile-icon.archive'],
    ['desktop', { viewport: { width: 1280, height: 800 } }, '.archive.pop']
  ]) {
    const { context, page } = await open(options);
    const inset = 48;
    if (name === 'phone') {
      const cdp = await context.newCDPSession(page);
      await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { bottom: inset, bottomMax: inset } });
    }
    await page.locator('app-notes .note-container', { hasText: 'Archive me' }).first().click();
    await page.locator(`.modal app-input ${button}`).filter({ visible: true }).click();
    await bar(page).filter({ hasText: 'Note archived' }).waitFor();
    await until(archived, `${name}: the note is archived`);
    await page.waitForTimeout(700);
    const box = await bar(page).boundingBox();
    const height = options.viewport.height;
    if (name === 'phone') assert.ok(box.y + box.height <= height - inset, `the message ends at ${box.y + box.height}, above the navigation buttons at ${height - inset}`);
    assert.ok(box.x >= 0 && box.x + box.width <= options.viewport.width && box.y > 0, `${name}: the message is on screen`);
    await bar(page).getByRole('button').click();
    await until(async () => !(await archived()), `${name}: Undo restores the note`);
    await page.locator('app-notes .note-container', { hasText: 'Archive me' }).first().waitFor();
    await context.close();
  }

  const { context, page } = await open({ viewport: { width: 1280, height: 500 } });
  const thumb = await page.evaluate(() => getComputedStyle(document.body, '::-webkit-scrollbar-thumb').backgroundColor);
  assert.equal(thumb, 'rgba(60, 64, 67, 0.3)', "the page's scrollbar handle uses the light theme's colour");
  // The space you see: the icons are drawn 24px and 20px wide inside 48px buttons.
  const gaps = await page.evaluate(() => {
    const rect = selector => document.querySelector('app-navbar ' + selector).getBoundingClientRect();
    const view = rect('.view'), theme = rect('.theme-toggle'), avatar = rect('.user-pic');
    const middle = theme.left + theme.width / 2;
    return [middle - 10 - (view.left + view.width / 2 + 12), avatar.left - (middle + 10)];
  });
  assert.ok(Math.abs(gaps[0] - gaps[1]) <= 4, `header gaps are ${gaps.join(' and ')}`);

  const gap = () => page.evaluate(() => {
    const card = [...document.querySelectorAll('app-notes .note-container')].find(element => element.textContent.includes('Archive me'));
    return card.querySelector('.body').getBoundingClientRect().top - card.querySelector('.title').getBoundingClientRect().bottom;
  });
  const before = await gap();
  await page.addStyleTag({ content: 'app-main section{margin-top:52px!important}' });
  assert.equal(await gap(), before, "the iOS app's page offset adds no space inside a card");
  await context.close();
  console.log('Archiving from an open note offers Undo above the navigation buttons; header spacing, scrollbar and iOS card spacing are right.');
} finally {
  await browser?.close();
  await fixture.close();
}
