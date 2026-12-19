// node scripts/note-grid-reflow-ui-test.mjs   (needs `npm run build` first)
// Issue #247: on an Android tablet in portrait (800x1280), collapsing the menu
// turns two columns of notes into three. Cards must still animate their width,
// but each card should move once, straight to its new place, and stop. They
// should not be re-aimed mid-move or keep shuffling.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { startFixture } from '../test-support/session-fixture.cjs';

const fixture = await startFixture();
let browser;
try {
  const credentials = { username: 'reflow', password: 'reflow-test-password' };
  const api = async (path, body) => {
    const response = await fetch(fixture.origin + '/api' + path, { method: body === undefined ? 'GET' : 'POST',
      headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    assert.ok(response.ok, `${path} ${response.status}`);
    return response.json();
  };
  await api('/setup/admin', credentials);
  // The welcome notes mix pictures, a drawing and a link preview, so cards
  // differ in height the way they did in the report.

  browser = await chromium.launch({ headless: true });
  const open = async options => {
    const context = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 800, height: 1280 }, hasTouch: true, isMobile: true, ...options });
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
    // Lay the grid out as the Android tablet app does. Signing in as the app
    // would need its native bridge, so only the platform check is switched.
    await page.evaluate(() => { window.Capacitor.isNativePlatform = () => true; window.dispatchEvent(new Event('resize')); });
    await page.waitForTimeout(1200);
    return { context, page, errors };
  };

  // Toggle the menu and record, every frame, where the first cards sit inside
  // the larger (unpinned) grid. Measuring inside the grid ignores the whole
  // grid shifting as the menu narrows, which is page layout, not card movement.
  const toggleMenu = async page => {
    await page.evaluate(() => {
      window.__frames = [];
      const started = performance.now();
      const sample = () => {
        const grid = [...document.querySelectorAll('app-notes .notes-layout')]
          .sort((a, b) => b.childElementCount - a.childElementCount)[0];
        const origin = grid.getBoundingClientRect();
        window.__frames.push({ at: performance.now() - started, cards: [...grid.querySelectorAll(':scope > .note-container')].slice(0, 8).map(card => {
          const box = card.getBoundingClientRect();
          return { x: box.left - origin.left, y: box.top - origin.top, width: box.width };
        }) });
        if (performance.now() - started < 1400) requestAnimationFrame(sample);
      };
      requestAnimationFrame(sample);
    });
    await page.locator('.pic-container .menu-icon').first().click();
    await page.waitForTimeout(1600);
    return page.evaluate(() => window.__frames);
  };
  const columns = frame => new Set(frame.cards.map(card => Math.round(card.x))).size;
  const widths = frames => frames.flatMap(frame => frame.cards.map(card => card.width));
  const settledAt = frames => {
    let last = 0;
    for (let index = 1; index < frames.length; index++) {
      if (JSON.stringify(frames[index].cards) !== JSON.stringify(frames[index - 1].cards)) last = frames[index].at;
    }
    return last;
  };
  const courseChanges = frames => {
    const changes = [];
    for (let card = 0; card < frames[0].cards.length; card++) {
      for (const axis of ['x', 'y']) {
        let direction = 0;
        for (let index = 1; index < frames.length; index++) {
          const step = frames[index].cards[card][axis] - frames[index - 1].cards[card][axis];
          if (Math.abs(step) <= 1) continue;
          if (direction && Math.sign(step) !== direction) changes.push(`card ${card} ${axis} at ${Math.round(frames[index].at)}ms`);
          direction = Math.sign(step);
        }
      }
    }
    return changes;
  };

  const { context, page, errors } = await open();
  const collapse = await toggleMenu(page);
  assert.equal(columns(collapse[0]), 2, 'two columns beside the open menu');
  assert.equal(columns(collapse.at(-1)), 3, 'three columns beside the collapsed menu');
  const [wide, narrow] = [collapse[0].cards[0].width, collapse.at(-1).cards[0].width];
  assert.ok(widths(collapse).some(width => width < wide - 1 && width > narrow + 1), 'card width animates on the way');
  assert.deepEqual(courseChanges(collapse), [], 'each card moves once, straight to its new place');
  assert.ok(settledAt(collapse) < 800, `cards settle promptly after collapsing (last moved at ${Math.round(settledAt(collapse))}ms)`);

  const expand = await toggleMenu(page);
  assert.equal(columns(expand.at(-1)), 2, 'two columns again once the menu reopens');
  assert.ok(widths(expand).some(width => width > narrow + 1 && width < wide - 1), 'card width animates back');
  assert.deepEqual(courseChanges(expand), [], 'each card moves once on the way back');
  assert.ok(settledAt(expand) < 800, `cards settle promptly after expanding (last moved at ${Math.round(settledAt(expand))}ms)`);
  assert.deepEqual(errors, []);
  await context.close();

  // With reduced motion, cards go straight to their new size and place.
  const reduced = await open({ reducedMotion: 'reduce' });
  const still = await toggleMenu(reduced.page);
  assert.equal(columns(still.at(-1)), 3);
  assert.ok(!widths(still).some(width => width < wide - 1 && width > narrow + 1), 'no width animation with reduced motion');
  assert.deepEqual(reduced.errors, []);
  await reduced.context.close();

  console.log('note grid reflow: ok');
} finally {
  await browser?.close();
  await fixture.close();
}
