import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { startFixture } from '../test-support/session-fixture.cjs';

// On a tablet the system's Cut/Copy menu covers the space right above selected
// text, so Kept's formatting bar goes below it (#270). With a mouse it's above.
const fixture = await startFixture();
let browser;
try {
  const credentials = { username: 'selection-bar', password: 'isolated-selection-bar-password' };
  const post = (path, body, token) => fetch(fixture.origin + '/api' + path, { method: 'POST', body: JSON.stringify(body),
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) } }).then(response => response.json());
  await post('/setup/admin', credentials);
  const { token } = await post('/auth/login', credentials);
  await post('/users/me/mark-demo-notes-created', {}, token);
  await post('/notes', { noteTitle: 'Short', noteBody: 'Keep things tidy', labels: [], images: [], checkBoxes: [] }, token);
  await post('/notes', { noteTitle: 'Long', noteBody: Array.from({ length: 60 }, (_, line) => `Line ${line} of text`).join('<br>'), labels: [], images: [], checkBoxes: [] }, token);

  browser = await chromium.launch({ headless: true });
  for (const touch of [true, false]) {
    const context = await browser.newContext({ viewport: { width: 820, height: 1180 }, hasTouch: touch, serviceWorkers: 'block' });
    const session = await (await context.request.get(fixture.origin + '/api/auth/browser/session')).json();
    await context.request.post(fixture.origin + '/api/auth/browser/login', { data: credentials, headers: { 'X-CSRF-Token': session.csrfToken, Origin: fixture.origin } });
    await context.addInitScript(() => localStorage.setItem('kept_notification_permission_prompt_dismissed', '1'));
    const page = await context.newPage();
    page.setDefaultTimeout(15000);
    for (const [title, text] of [['Short', 'things'], ['Long', 'Line 3 '], ['Long', 'Line 20 ']]) {
      await page.goto(fixture.origin, { waitUntil: 'domcontentloaded' });
      await page.locator('app-notes .note-container').filter({ hasText: title }).first().click();
      const body = page.locator('.modal app-input .note-body').filter({ visible: true }).first();
      await body.waitFor();
      await page.waitForTimeout(500);
      const point = await body.boundingBox();
      if (touch) await page.touchscreen.tap(point.x + 30, point.y + 12); else await page.mouse.click(point.x + 30, point.y + 12);
      const selected = await page.evaluate(text => {
        const root = [...document.querySelectorAll('.modal app-input .note-body')].find(element => element.offsetParent);
        const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
        for (let node; (node = walker.nextNode());) if (node.data.includes(text)) {
          getSelection().setBaseAndExtent(node, node.data.indexOf(text), node, node.data.indexOf(text) + text.length);
          const { top, bottom } = getSelection().getRangeAt(0).getBoundingClientRect();
          return { top, bottom };
        }
      }, text);
      const bar = page.locator('.selection-format-toolbar');
      await bar.waitFor();
      const box = await bar.boundingBox();
      const name = `${touch ? 'touch' : 'mouse'}, "${text}" in ${title}`;
      if (touch) assert.ok(box.y >= selected.bottom + 32 || box.y + box.height <= selected.top - 72, `${name}: the bar at ${box.y} leaves the system menu above ${selected.top} clear`);
      else assert.ok(box.y + box.height <= selected.top, `${name}: the bar is above the text`);
      // Every button can really be tapped: not cut off or under something.
      const hidden = await bar.locator('button').evaluateAll(buttons => buttons.filter(button => {
        const rect = button.getBoundingClientRect(), hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
        return !button.contains(hit);
      }).map(button => button.className || button.textContent));
      assert.deepEqual(hidden, [], `${name}: every button can be tapped`);
      if (process.env.SHOT) await page.screenshot({ path: `${process.env.SHOT}/bar-${touch ? 'touch' : 'mouse'}-${title}-${text.trim().replace(' ', '')}.png` });
      const bold = bar.locator('.bold');
      if (touch) await bold.tap(); else await bold.click();
      assert.ok(await page.evaluate(() => document.queryCommandState('bold')), `${name}: Bold applies to the selection`);
    }
    await context.close();
  }
  console.log('The formatting bar stays clear of the system menu after a touch selection, and works.');
} finally {
  await browser?.close();
  await fixture.close();
}
