// node scripts/note-marquee-ui-test.mjs   (needs `npm run build` first)
// Desktop drag-to-select: pressing on empty space and dragging a box selects the
// notes it touches. Shift adds, Escape cancels, a plain click clears, a press on
// a note never starts a box, and phones and touch screens are unaffected.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { startFixture } from '../test-support/session-fixture.cjs';
import { eventually } from '../test-support/eventually.cjs';

const fixture = await startFixture();
let browser;
try {
  const credentials = { username: 'marquee', password: 'marquee-test-password' };
  let token;
  const api = async (path, body) => {
    const response = await fetch(fixture.origin + '/api' + path, { method: body === undefined ? 'GET' : 'POST',
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    assert.ok(response.ok, `${path} ${response.status}`);
    return response.json();
  };
  await api('/setup/admin', credentials);
  token = (await api('/auth/login', credentials)).token;
  await api('/users/me/mark-demo-notes-created', {});
  for (let index = 0; index < 40; index++) {
    await api('/notes', { noteTitle: `Note ${index}`, noteBody: index % 3 ? 'A short body' : 'A longer body that wraps onto a few more lines in the card', images: [], labels: [], checkBoxes: [] });
  }

  browser = await chromium.launch({ headless: true });
  const open = async options => {
    const context = await browser.newContext({ serviceWorkers: 'block', ...options });
    const session = await (await context.request.get(fixture.origin + '/api/auth/browser/session')).json();
    assert.ok((await context.request.post(fixture.origin + '/api/auth/browser/login', {
      data: credentials, headers: { 'X-CSRF-Token': session.csrfToken, Origin: fixture.origin } })).ok());
    await context.addInitScript(() => localStorage.setItem('kept_notification_permission_prompt_dismissed', '1'));
    const page = await context.newPage();
    page.setDefaultTimeout(15000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(fixture.origin + '/');
    await page.locator('app-notes .note-container').first().waitFor();
    await page.waitForTimeout(1200);
    return { context, page, errors };
  };
  const selected = page => page.locator('app-notes .note-container.selected').evaluateAll(cards => cards.map(card => card.getAttribute('data-note-id')).sort());
  const cardBoxes = page => page.locator('app-notes .note-container').evaluateAll(cards => cards.slice(0, 8).map(card => {
    const rect = card.getBoundingClientRect();
    return { id: card.getAttribute('data-note-id'), left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom };
  }));
  // A point just above a card in the first row, which is empty space.
  const emptyNear = async (page, card) => {
    const point = { x: card.left + 20, y: card.top - 6 };
    const empty = await page.evaluate(({ x, y }) => {
      const element = document.elementFromPoint(x, y);
      return !!element && !element.closest('.note-container') && !!element.closest('app-main, app-notes, .w-100');
    }, point);
    assert.ok(empty, 'the start point is empty space');
    return point;
  };

  // Desktop.
  const { context, page, errors } = await open({ viewport: { width: 1280, height: 900 } });
  const cards = await cardBoxes(page);
  const firstRow = cards.filter(card => Math.abs(card.top - cards[0].top) < 4);
  assert.ok(firstRow.length >= 3, 'the first row holds several notes');
  const start = await emptyNear(page, cards[0]);
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  const end = { x: firstRow[2].left + 20, y: firstRow[2].top + 20 };
  await page.mouse.move(end.x, end.y, { steps: 10 });
  const box = await page.locator('.note-marquee').evaluate(element => getComputedStyle(element).borderTopColor);
  assert.equal(box, 'rgb(251, 188, 4)', 'the box uses Kept yellow');
  assert.deepEqual(await selected(page), firstRow.slice(0, 3).map(card => card.id).sort(), 'the touched notes are selected while dragging');
  await page.mouse.up();
  assert.equal(await page.locator('.note-marquee').count(), 0);
  const afterDrag = await selected(page);
  assert.equal(afterDrag.length, 3);
  console.log('PASS dragging a box selects the notes it touches');

  // Shift adds a second group without dropping the first.
  const secondRow = cards.filter(card => card.top > cards[0].bottom - 2).sort((a, b) => a.top - b.top || a.left - b.left);
  const target = secondRow[0];
  await page.keyboard.down('Shift');
  await page.mouse.move(target.left + 20, start.y);
  await page.mouse.down();
  await page.mouse.move(target.left + 20, target.top + 20, { steps: 8 });
  await page.mouse.up();
  await page.keyboard.up('Shift');
  const added = await selected(page);
  assert.ok(afterDrag.every(id => added.includes(id)) && added.includes(target.id), 'Shift+drag adds to the selection');
  console.log('PASS Shift+drag adds to the selection');

  // Escape during a drag puts the previous selection back.
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(firstRow[0].left + 20, firstRow[0].top + 20, { steps: 6 });
  await page.keyboard.press('Escape');
  await page.mouse.up();
  await eventually(async () => assert.deepEqual(await selected(page), added, 'Escape restores the selection from before the drag'));
  assert.equal(await page.locator('.note-marquee').count(), 0);
  console.log('PASS Escape cancels a drag and keeps the earlier selection');

  // A tiny movement is a click: it clears the selection and draws no box.
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(start.x + 2, start.y + 2);
  assert.equal(await page.locator('.note-marquee').count(), 0);
  await page.mouse.up();
  await eventually(async () => assert.deepEqual(await selected(page), [], 'a click on empty space clears the selection'));
  console.log('PASS a click on empty space clears the selection');

  // Pressing on a note never starts a box.
  await page.mouse.move(cards[1].left + 30, cards[1].top + 30);
  await page.mouse.down();
  await page.mouse.move(cards[1].left + 200, cards[1].top + 200, { steps: 6 });
  assert.equal(await page.locator('.note-marquee').count(), 0, 'no box from a press on a note');
  await page.mouse.up();
  await page.keyboard.press('Escape');
  await page.waitForTimeout(600);
  console.log('PASS a press on a note never starts a box');

  // Dragging near the bottom of the window scrolls it.
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.waitForTimeout(200);
  const fresh = await cardBoxes(page);
  const scrollStart = await emptyNear(page, fresh[0]);
  await page.mouse.move(scrollStart.x, scrollStart.y);
  await page.mouse.down();
  await page.mouse.move(scrollStart.x + 300, 895, { steps: 10 });
  await page.waitForTimeout(800);
  const scrolled = await page.evaluate(() => window.scrollY);
  await page.mouse.up();
  assert.ok(scrolled > 0, `the window scrolled (${scrolled}px)`);
  assert.ok((await selected(page)).length > firstRow.length, 'notes scrolled into the box are selected');
  console.log('PASS dragging near the bottom scrolls and keeps selecting');
  assert.deepEqual(errors, []);
  await context.close();

  // Phones and touch screens keep long-press; a mouse-style drag does nothing.
  const phone = await open({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  const phoneCards = await cardBoxes(phone.page);
  await phone.page.mouse.move(4, phoneCards[0].top + 10);
  await phone.page.mouse.down();
  await phone.page.mouse.move(300, phoneCards[0].bottom + 80, { steps: 8 });
  assert.equal(await phone.page.locator('.note-marquee').count(), 0, 'no box on a phone layout');
  await phone.page.mouse.up();
  assert.deepEqual(await selected(phone.page), []);
  console.log('PASS phones and touch screens are unaffected');
  await phone.context.close();
} finally {
  await browser?.close();
  await fixture.close();
}
