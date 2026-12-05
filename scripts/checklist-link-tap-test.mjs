// node scripts/checklist-link-tap-test.mjs   (needs `npm run build` first)
// A link in a checklist row opens when tapped (in the iOS and Android apps,
// in the system browser), unless that row is being edited. Long-presses keep
// the system's text menu. With a mouse, Ctrl/Cmd+click opens the link.
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright';
import { startFixture } from '../test-support/session-fixture.cjs';

const fixture = await startFixture();
let browser;
try {
  const credentials = { username: 'link-tap', password: 'link-tap-password' };
  let token;
  const api = async (path, body) => {
    const response = await fetch(`${fixture.origin}/api${path}`, { method: body ? 'POST' : 'GET',
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: body ? JSON.stringify(body) : undefined });
    assert.ok(response.ok, `${path}: ${response.status}`);
    return response.json();
  };
  await api('/setup/admin', credentials);
  token = (await api('/auth/login', credentials)).token;
  await api('/users/me/mark-demo-notes-created', {});
  const url = 'https://example.com/tent';
  const note = await api('/notes', { noteTitle: 'Camping', noteBody: '', isCbox: true, labels: [], images: [], checkBoxes: [
    { id: 1, data: `Buy <a href="${url}">the tent</a> today`, done: false, indentLevel: 0 },
    { id: 2, data: 'Pack the stove', done: false, indentLevel: 0 }] });

  for (const [engine, label, touch] of [[chromium, 'Android-sized Chromium', true], [webkit, 'iPhone-sized WebKit', true], [chromium, 'desktop', false]]) {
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
    await page.getByLabel('Username', { exact: true }).fill(credentials.username);
    await page.getByLabel('Password', { exact: true }).fill(credentials.password);
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await page.locator('app-notes').waitFor();
    await page.locator(`app-notes .note-container[data-note-id="${note.id}"] .title`).click();
    const editor = page.locator('app-input .note-main:visible').last();
    const row = editor.locator('[data-cbox-id="1"]'), link = row.locator('a');
    await link.waitFor();
    const opened = () => page.evaluate(() => window.__opened.splice(0));
    const editing = () => page.evaluate(() => document.activeElement?.getAttribute('data-cbox-id') || null);
    const blur = () => page.evaluate(() => { document.activeElement?.blur(); getSelection().removeAllRanges(); });

    if (touch) {
      await blur();
      await link.tap();
      await page.waitForTimeout(300);
      assert.deepEqual(await opened(), [url], `${label}: tapping the link opens it`);
      assert.equal(await editing(), null, `${label}: and doesn't start editing the row`);

      await row.locator('text=today').tap().catch(() => row.tap({ position: { x: 4, y: 8 } }));
      await page.waitForTimeout(300);
      assert.equal(await editing(), '1', `${label}: tapping the row's text still edits it`);
      await link.tap();
      await page.waitForTimeout(300);
      assert.deepEqual(await opened(), [], `${label}: while editing, a tap places the caret instead`);
      assert.equal(await editing(), '1');

      // A long press is left to the system (text selection or its menu).
      // WebKit can't construct synthetic touches, so this runs in Chromium; the code path is shared.
      if (engine === chromium) {
        await blur();
        const box = await link.boundingBox();
        const point = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
        const touchEvent = (type, at) => link.evaluate((el, { type, at }) => {
          const t = new Touch({ identifier: 7, target: el, clientX: at.x, clientY: at.y });
          el.dispatchEvent(new TouchEvent(type, { bubbles: true, cancelable: true, touches: type === 'touchend' ? [] : [t], changedTouches: [t] }));
        }, { type, at });
        await touchEvent('touchstart', point);
        await page.waitForTimeout(450);
        await touchEvent('touchend', point);
        await page.waitForTimeout(200);
        assert.deepEqual(await opened(), [], `${label}: a long press doesn't open the link`);
      }
    } else {
      await blur();
      await link.click();
      await page.waitForTimeout(200);
      assert.deepEqual(await opened(), [], `${label}: a plain click edits the row`);
      assert.equal(await editing(), '1');
      await link.click({ modifiers: [process.platform === 'darwin' ? 'Meta' : 'Control'] });
      await page.waitForTimeout(200);
      assert.deepEqual(await opened(), [url], `${label}: Ctrl/Cmd+click opens the link`);
    }
    console.log(`PASS ${label}`);
    await browser.close();
    browser = undefined;
  }
} finally {
  await browser?.close();
  await fixture.close();
}
