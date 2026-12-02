// node scripts/device-sync-invite-layout-test.mjs   (needs `npm run build` first)
// In the iOS and Android apps, notes kept on the device show a one-time
// invitation to sync. On phones the toolbar floats over the top of the page,
// so the invitation must sit below it, not underneath, with the usual gap above
// the notes. Native shells are emulated with a custom Capacitor platform.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { startFixture } from '../test-support/session-fixture.cjs';

const fixture = await startFixture();
let browser;
try {
  browser = await chromium.launch({ headless: true });
  for (const [platform, width, height] of [['ios', 390, 844], ['android', 412, 915], ['ios', 844, 390]]) {
    const label = `${platform} ${width}x${height}`;
    const context = await browser.newContext({ serviceWorkers: 'block', viewport: { width, height }, isMobile: true, hasTouch: true });
    await context.addInitScript(name => {
      const offering = { available: true, price: '$3.99', trialDays: 14 };
      window.Capacitor = {
        PluginHeaders: [{ name: 'KeptManagedHosting', methods: [{ name: 'getOffering', rtype: 'promise' }] }],
        nativePromise: async (plugin, method) => plugin === 'KeptManagedHosting' && method === 'getOffering' ? offering : Promise.reject(new Error('unavailable'))
      };
      window.CapacitorCustomPlatform = { name, plugins: {} };
      localStorage.setItem('kept_notification_permission_prompt_dismissed', '1');
    }, platform);
    const page = await context.newPage();
    page.setDefaultTimeout(15000);
    await page.goto(fixture.origin, { waitUntil: 'domcontentloaded' });
    await page.getByRole('button', { name: 'Use on this device', exact: true }).click();
    const invite = page.locator('.device-sync-invite');
    await invite.waitFor();
    await page.locator('app-notes .note-container').first().waitFor();
    await page.waitForTimeout(500);
    const bar = await page.locator('app-navbar .main-container').first().boundingBox();
    const box = await invite.boundingBox();
    const firstLabelOrCard = await page.locator('app-notes .main-container').first().evaluate(el => {
      const first = el.querySelector('.note-container, h2, h3, .section-title, .pinned-title, [class*="title"]');
      return (first || el).getBoundingClientRect().top;
    });
    assert.ok(box.y >= bar.y + bar.height, `${label}: the invitation (${box.y}) is below the toolbar (${bar.y + bar.height})`);
    assert.ok(firstLabelOrCard > box.y + box.height, `${label}: the notes start below the invitation`);
    // Below 600px the toolbar floats; wider layouts keep their usual spacing.
    if (width < 600) assert.ok(firstLabelOrCard - (box.y + box.height) <= 60, `${label}: without a large gap (${Math.round(firstLabelOrCard - box.y - box.height)}px)`);
    // Every part of it takes taps (nothing from the notes lies on top), and
    // dismissing it removes it.
    for (const [x, y] of [[0.1, 0.8], [0.5, 0.85], [0.95, 0.5]]) {
      const hit = await page.evaluate(({ x, y, r }) => document.elementFromPoint(r.x + r.width * x, r.y + r.height * y)?.closest('.device-sync-invite') !== null, { x, y, r: box });
      assert.ok(hit, `${label}: a tap at ${x},${y} of the invitation reaches it`);
    }
    await invite.locator('.device-sync-invite-dismiss').click();
    await invite.waitFor({ state: 'detached' });
    console.log(`PASS ${label}: the invitation sits below the toolbar`);
    await context.close();
  }
} finally {
  await browser?.close();
  await fixture.close();
}
