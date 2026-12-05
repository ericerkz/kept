// node scripts/drawing-move-selection-test.mjs   (needs `npm run build` first)
// Moving or resizing a selection in a drawing must not erase what the
// selection passes over. The moved piece is placed on top of it.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { startFixture } from '../test-support/session-fixture.cjs';

const fixture = await startFixture();
let browser;
try {
  const credentials = { username: 'drawer', password: 'drawer-test-password' };
  const api = async (path, body, token) => (await fetch(`${fixture.origin}/api${path}`, { method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) })).json();
  await api('/setup/admin', credentials);
  const { token } = await api('/auth/login', credentials);
  await api('/users/me/mark-demo-notes-created', {}, token);

  browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.addInitScript(() => localStorage.setItem('kept_notification_permission_prompt_dismissed', '1'));
  await page.goto(fixture.origin + '/login');
  await page.getByLabel('Username', { exact: true }).fill(credentials.username);
  await page.getByLabel('Password', { exact: true }).fill(credentials.password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.locator('app-notes').waitFor();
  await page.locator('[data-pop="New note with drawing"]').first().click();
  const canvas = page.locator('canvas:visible').first();
  await canvas.waitFor();
  await page.waitForFunction(() => { const c = document.querySelector('canvas'); return c && c.width >= 640 && c.height >= 360; });
  const box = await canvas.boundingBox();
  const at = (x, y) => ({ x: box.x + x, y: box.y + y });

  // Ink inside a box given in CSS pixels relative to the canvas.
  const ink = (x, y, w, h) => canvas.evaluate((c, r) => {
    const sx = c.width / c.clientWidth, sy = c.height / c.clientHeight;
    const data = c.getContext('2d').getImageData(Math.round(r.x * sx), Math.round(r.y * sy), Math.round(r.w * sx), Math.round(r.h * sy)).data;
    let count = 0;
    for (let i = 3; i < data.length; i += 4) if (data[i]) count++;
    return count;
  }, { x, y, w, h });
  const drag = async (from, to, steps = 25) => {
    await page.mouse.move(from.x, from.y);
    await page.mouse.down();
    await page.mouse.move(to.x, to.y, { steps });
    await page.mouse.up();
  };

  // A long horizontal line to cross, and a separate mark to move.
  await drag(at(60, 200), at(540, 200), 40);
  await drag(at(100, 60), at(140, 100), 10);
  const line = () => ink(60, 190, 480, 20);
  const before = await line();
  assert.ok(before > 300, `the line was drawn (${before})`);
  assert.ok(await ink(80, 40, 80, 80) > 20, 'the mark was drawn');

  // Select the mark, then drag it down across the line and out the other side.
  await page.getByRole('button', { name: 'Select', exact: true }).first().click();
  await drag(at(80, 40), at(160, 120), 8);
  await drag(at(120, 80), at(420, 300), 60);
  assert.equal(await line(), before, 'the line it passed over is untouched');
  assert.equal(await ink(80, 40, 80, 80), 0, 'the mark left its old place');
  assert.ok(await ink(380, 260, 80, 80) > 20, 'the mark is in its new place');

  // Resizing over other content leaves it alone too: move the mark onto the
  // line, then shrink it with a corner handle.
  await drag(at(420, 300), at(420, 200), 30);
  const lineAround = async () => [await ink(60, 190, 300, 20), await ink(480, 190, 60, 20)];
  const [leftBefore, rightBefore] = await lineAround();
  assert.ok(leftBefore > 200 && rightBefore > 40);
  const handle = await page.locator('.resize-handle.nw:visible').first().boundingBox();
  await drag({ x: handle.x + handle.width / 2, y: handle.y + handle.height / 2 }, { x: handle.x + 40, y: handle.y + 40 }, 20);
  assert.deepEqual(await lineAround(), [leftBefore, rightBefore], 'resizing leaves the line beside the piece untouched');
  assert.ok(await ink(380, 160, 80, 80) > 0, 'the shrunken mark is still there');

  assert.deepEqual(errors, []);
  console.log('PASS moving and resizing a selection keeps what it passes over');
} finally {
  await browser?.close();
  await fixture.close();
}
