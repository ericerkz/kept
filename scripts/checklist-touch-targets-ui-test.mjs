import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { startFixture } from '../test-support/session-fixture.cjs';

// Checklist checkboxes and drag handles get 44px touch targets on touch
// screens (#205), while mouse layouts keep their compact size.
const fixture = await startFixture();
try {
  const credentials = { username: 'touch-test', password: 'isolated-touch-test-password' };
  const setup = await fetch(fixture.origin + '/api/setup/admin', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(credentials)
  });
  assert.ok(setup.ok);
  const login = await (await fetch(fixture.origin + '/api/auth/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(credentials)
  })).json();
  const note = await fetch(fixture.origin + '/api/notes', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${login.token}` },
    body: JSON.stringify({
      noteTitle: 'Touch target check', noteBody: '', isCbox: true, labels: [], images: [],
      checkBoxes: [
        { id: 1, data: 'Milk', done: false },
        { id: 2, data: 'Eggs', done: false, indentLevel: 1 },
        { id: 3, data: 'Bread', done: false }
      ]
    })
  });
  assert.ok(note.ok);
  // An untitled card: its first row makes room for the pin.
  const untitled = await fetch(fixture.origin + '/api/notes', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${login.token}` },
    body: JSON.stringify({ noteTitle: '', noteBody: '', isCbox: true, labels: [], images: [],
      checkBoxes: [{ id: 1, data: 'Untitled one', done: false }, { id: 2, data: 'Untitled two', done: false }, { id: 3, data: 'Untitled three', done: false }] })
  });
  assert.ok(untitled.ok);

  const browser = await chromium.launch({ headless: true });
  try {
    const open = async options => {
      const context = await browser.newContext({ ...options, serviceWorkers: 'block' });
      const session = await (await context.request.get(fixture.origin + '/api/auth/browser/session')).json();
      assert.ok((await context.request.post(fixture.origin + '/api/auth/browser/login', {
        data: credentials, headers: { 'X-CSRF-Token': session.csrfToken, Origin: fixture.origin }
      })).ok());
      await context.addInitScript(() => localStorage.setItem('kept_notification_permission_prompt_dismissed', '1'));
      const page = await context.newPage();
      await page.goto(fixture.origin);
      await page.getByText('Touch target check', { exact: true }).first().click();
      await page.locator('app-input .cbox-container').first().waitFor();
      await page.waitForTimeout(800);
      return { context, page };
    };
    const measure = page => page.evaluate(() => {
      const rect = element => {
        const box = element.getBoundingClientRect();
        return { left: box.left, top: box.top, right: box.right, bottom: box.bottom, width: box.width, height: box.height };
      };
      const rows = [...document.querySelectorAll('app-input .cbox-container')].map(row => ({
        row: rect(row),
        move: rect(row.querySelector('.cbox-move-icon')),
        box: rect(row.querySelector('.cbox-icon')),
        text: rect(row.querySelector('.cbox-note')),
        boxMask: getComputedStyle(row.querySelector('.cbox-icon')).maskSize,
        moveMask: getComputedStyle(row.querySelector('.cbox-move-icon')).maskSize
      }));
      const textLeft = element => rect(element).left + parseFloat(getComputedStyle(element).paddingLeft);
      return {
        rows,
        rowTextLeft: textLeft(document.querySelector('app-input .cbox-container .cbox-note')),
        plus: rect(document.querySelector('app-input .cbox-plus-icon')),
        placeholderTextLeft: textLeft(document.querySelector('app-input .cbox-ph-container .cbox-note.ph'))
      };
    });

    // Phone: 44px targets, 22px glyphs, no overlap between handle and checkbox.
    {
      const { context, page } = await open({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
      assert.ok(await page.evaluate(() => matchMedia('(pointer: coarse)').matches));
      const layout = await measure(page);
      assert.equal(layout.rows.length, 3);
      for (const row of layout.rows) {
        assert.equal(row.box.width, 44);
        assert.equal(row.box.height, 44);
        assert.equal(row.move.width, 44);
        assert.equal(row.move.height, 44);
        assert.equal(row.boxMask, '22px 22px');
        assert.equal(row.moveMask, '22px 22px');
        assert.ok(row.move.right <= row.box.left, 'drag handle must not overlap the checkbox');
        assert.ok(row.box.right <= row.text.left, 'checkbox must not overlap the text');
        assert.ok(row.row.height >= 44);
      }
      // The empty "List item" row lines up with the checklist rows.
      assert.equal(layout.plus.left + layout.plus.width / 2, layout.rows[0].box.left + layout.rows[0].box.width / 2);
      assert.equal(layout.placeholderTextLeft, layout.rowTextLeft);

      // A tap near the edge of the target, outside the old 24px box, checks the item.
      const milk = layout.rows[0].box;
      await page.touchscreen.tap(milk.left + 4, milk.top + 4);
      await page.locator('app-input .cbox-container:has(.cbox-note:text-is("Milk")) .cbox-icon.done').waitFor();
      // Tapping the drag handle does not toggle the checkbox next to it.
      const breadHandle = await page.locator('app-input .cbox-container:has(.cbox-note:text-is("Bread")) .cbox-move-icon').boundingBox();
      assert.ok(breadHandle, 'Bread has a visible drag handle');
      await page.touchscreen.tap(breadHandle.x + breadHandle.width - 4, breadHandle.y + breadHandle.height / 2);
      await page.waitForTimeout(300);
      assert.equal(await page.locator('app-input .cbox-container:has(.cbox-note:text-is("Bread")) .cbox-icon.done').count(), 0);
      await context.close();
      console.log('touch: 44px checkbox and drag handle targets passed.');
    }

    // Mouse: the compact desktop layout is unchanged.
    {
      const { context, page } = await open({ viewport: { width: 1200, height: 900 } });
      assert.ok(await page.evaluate(() => matchMedia('(pointer: fine)').matches));
      const layout = await measure(page);
      for (const row of layout.rows.slice(0, 3)) {
        assert.equal(row.box.width, 24);
        assert.equal(row.box.height, 24);
        assert.equal(row.move.width, 36);
        assert.equal(row.boxMask, '18px 18px');
        assert.ok(row.row.height < 44);
      }
      assert.equal(layout.plus.width, 24);
      await context.close();
      console.log('mouse: compact checklist layout unchanged passed.');
    }

    // Touch, note cards in the list: compact previews like with a mouse, each
    // checkbox level with its text (a 44px box there put the text above it).
    {
      const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, serviceWorkers: 'block' });
      const session = await (await context.request.get(fixture.origin + '/api/auth/browser/session')).json();
      assert.ok((await context.request.post(fixture.origin + '/api/auth/browser/login', {
        data: credentials, headers: { 'X-CSRF-Token': session.csrfToken, Origin: fixture.origin }
      })).ok());
      await context.addInitScript(() => localStorage.setItem('kept_notification_permission_prompt_dismissed', '1'));
      const page = await context.newPage();
      await page.goto(fixture.origin);
      const card = page.locator('app-notes .note-container').filter({ hasText: 'Touch target check' }).first();
      await card.locator('.overview-cbox-row').first().waitFor();
      await page.waitForTimeout(500);
      // The first rendered line of each item's text, measured from the text itself.
      const measureCard = target => target.locator('.overview-cbox-row').evaluateAll(elements => elements.map(row => {
        const box = row.querySelector('.cbox-icon').getBoundingClientRect();
        const walker = document.createTreeWalker(row.querySelector('.overview-cbox-note'), NodeFilter.SHOW_TEXT);
        let node; while ((node = walker.nextNode()) && !node.textContent.trim());
        const range = document.createRange(); range.selectNodeContents(node);
        const line = [...range.getClientRects()].sort((a, b) => a.top - b.top)[0];
        return { width: box.width, height: box.height, mask: getComputedStyle(row.querySelector('.cbox-icon')).maskSize,
          offset: Math.abs((box.top + box.height / 2) - (line.top + line.height / 2)), row: Math.round(row.getBoundingClientRect().height) };
      }));
      const rows = await measureCard(card);
      assert.ok(rows.length >= 2);
      for (const row of rows) {
        assert.deepEqual([row.width, row.height, row.mask], [24, 24, '18px 18px'], 'card checkboxes stay compact');
        assert.ok(row.offset <= 1.5, `each checkbox is centred on its first line of text (off by ${row.offset}px)`);
        assert.ok(row.row < 44);
      }
      // Untitled cards: the room kept for the pin doesn't make the first row taller.
      const untitledRows = await measureCard(page.locator('app-notes .note-container').filter({ hasText: 'Untitled one' }).first());
      assert.equal(new Set(untitledRows.map(row => row.row)).size, 1, `untitled rows are evenly spaced (${untitledRows.map(row => row.row)})`);
      for (const row of untitledRows) assert.ok(row.offset <= 1.5, `untitled card checkbox centred (off by ${row.offset}px)`);
      // Ticking from the card still works with a tap.
      const breadBox = card.locator('.overview-cbox-row').filter({ hasText: 'Bread' }).locator('.cbox-icon');
      await breadBox.scrollIntoViewIfNeeded();
      const box = await breadBox.boundingBox();
      await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
      // Ticked items may move to the collapsed Completed section, so check it's no longer an unticked row.
      await page.waitForFunction(() => ![...document.querySelectorAll('app-notes .overview-cbox-row')]
        .some(row => row.textContent.includes('Bread') && !row.querySelector('.cbox-icon.done') && row.getClientRects().length));
      await context.close();
      console.log('touch: note cards keep compact, centred, evenly spaced checklist rows passed.');
    }
  } finally {
    await browser.close();
  }
} finally {
  await fixture.close();
}
