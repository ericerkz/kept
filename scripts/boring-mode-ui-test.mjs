import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { startFixture } from '../test-support/session-fixture.cjs';

// "I'm boring": swaps the mascot for the minimalist lockup in the header and
// side menu, the browser and home-screen icons for the minimalist app icon,
// and asks the phone apps to switch their icon.
const fixture = await startFixture();
let browser;
try {
  const credentials = { username: 'boring-mode', password: 'isolated-boring-mode-password' };
  assert.ok((await fetch(fixture.origin + '/api/setup/admin', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(credentials)
  })).ok);
  const login = await (await fetch(fixture.origin + '/api/auth/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(credentials)
  })).json();
  await fetch(fixture.origin + '/api/users/me/mark-demo-notes-created', {
    method: 'POST', headers: { Authorization: `Bearer ${login.token}`, 'Content-Type': 'application/json' }, body: '{}'
  });

  browser = await chromium.launch({ headless: true });
  async function open(options, platform) {
    const context = await browser.newContext({ ...options, serviceWorkers: 'block' });
    const session = await (await context.request.get(fixture.origin + '/api/auth/browser/session')).json();
    assert.ok((await context.request.post(fixture.origin + '/api/auth/browser/login', {
      data: credentials, headers: { 'X-CSRF-Token': session.csrfToken, Origin: fixture.origin }
    })).ok());
    await context.addInitScript(name => {
      localStorage.setItem('kept_notification_permission_prompt_dismissed', '1');
      if (!name) return;
      // A phone app whose native side has the icon plugin; calls are recorded.
      window.appIconCalls = [];
      window.CapacitorCustomPlatform = { name, plugins: {} };
      window.Capacitor = {
        PluginHeaders: [{ name: 'KeptAppIcon', methods: [{ name: 'setIcon', rtype: 'promise' }] }],
        nativePromise: (plugin, method, options) => {
          if (plugin === 'KeptAppIcon') window.appIconCalls.push(`${method}:${options.name}`);
          return Promise.resolve();
        }
      };
    }, platform);
    const page = await context.newPage();
    page.setDefaultTimeout(15000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    return { context, page, errors };
  }
  const setting = page => page.locator('.preference-row').filter({ hasText: "I'm boring" }).locator('input[type="checkbox"]');
  async function setBoring(page, enabled) {
    await page.goto(fixture.origin + '/settings', { waitUntil: 'domcontentloaded' });
    await setting(page).waitFor();
    await page.locator('.preference-row').filter({ hasText: "Replace Kept's adorable mascot with a boring minimalist icon." }).waitFor();
    if (await setting(page).isChecked() !== enabled) await setting(page).click();
    assert.equal(await setting(page).isChecked(), enabled);
    assert.equal(await page.evaluate(() => Object.keys(localStorage).filter(key => key.startsWith('kept_user_preferences'))
      .some(key => JSON.parse(localStorage.getItem(key)).boringMode)), enabled);
  }
  const icons = page => page.evaluate(() => Array.from(document.head.querySelectorAll('link[rel="icon"], link[rel="apple-touch-icon"], link[rel="manifest"]'))
    .map(link => `${link.rel} ${link.getAttribute('href')}${link.media ? ' ' + link.media : ''}`));
  const visibleSrc = locator => locator.evaluateAll(images => images.filter(image => image.getBoundingClientRect().width > 0).map(image => image.getAttribute('src').split('/').pop()));
  const theme = page => page.evaluate(() => document.body.classList.contains('light-theme') ? 'light' : 'dark');

  // Desktop browser.
  {
    const { context, page, errors } = await open({ viewport: { width: 1280, height: 900 } });
    await page.goto(fixture.origin, { waitUntil: 'domcontentloaded' });
    const header = page.locator('app-navbar .keep-img img');
    await header.first().waitFor();
    assert.deepEqual(await visibleSrc(header), ['keep2x.fw.png'], 'off by default: the mascot');
    const originalIcons = await icons(page);
    assert.ok(originalIcons.some(icon => icon.startsWith('icon /favicon.ico')));

    await setBoring(page, true);
    // The settings pages swap their mascot too, straight away.
    for (const path of ['/settings', '/users']) {
      if (path !== '/settings') await page.goto(fixture.origin + path, { waitUntil: 'domcontentloaded' });
      const brand = page.locator('.brand-row img');
      await brand.first().waitFor();
      assert.deepEqual(await visibleSrc(brand), [`kept-lockup-${await theme(page)}.svg`], `${path} shows the lockup`);
      assert.equal(await page.locator('.brand-row span').count(), 0, `${path} drops the separate "Kept" text`);
      const brandBox = await brand.filter({ visible: true }).boundingBox();
      assert.ok(brandBox.height >= 44 && brandBox.width > brandBox.height * 2, `${path} lockup is ${brandBox.width}x${brandBox.height}`);
    }
    await page.goto(fixture.origin, { waitUntil: 'domcontentloaded' });
    await header.first().waitFor();
    const current = await theme(page);
    assert.deepEqual(await visibleSrc(header), [`kept-lockup-${current}.svg`], 'the lockup for the current theme replaces the mascot');
    assert.equal(await page.locator('app-navbar .first-col .text').count(), 0, 'the lockup carries the name, so the "Kept" text goes');
    const box = await header.filter({ visible: true }).boundingBox();
    assert.ok(box.height >= 40 && box.height <= 50 && box.width > box.height * 2, `header lockup is ${box.width}x${box.height}`);
    const boringIcons = favicon => [
      'apple-touch-icon /assets/images/boring/kept-icon-yellow-180.png',
      'apple-touch-icon /assets/images/boring/kept-icon-yellow-180.png',
      'apple-touch-icon /assets/images/boring/kept-icon-yellow-512.png',
      `icon /assets/images/boring/favicon-${favicon}-32.png`,
      'manifest /assets/boring.webmanifest',
    ];
    const tabIcon = theme => theme === 'light' ? 'yellow' : 'dark';
    assert.deepEqual((await icons(page)).sort(), boringIcons(tabIcon(current)), "the tab icon matches Kept's theme");
    // Switching theme switches the lockup and the tab icon.
    const other = current === 'light' ? 'dark' : 'light';
    await page.evaluate(() => document.body.classList.toggle('light-theme'));
    assert.deepEqual(await visibleSrc(header), [`kept-lockup-${other}.svg`]);
    await page.waitForFunction(href => document.querySelector('link[rel="icon"]').getAttribute('href') === href, `/assets/images/boring/favicon-${tabIcon(other)}-32.png`);
    assert.deepEqual((await icons(page)).sort(), boringIcons(tabIcon(other)));
    await page.evaluate(() => document.body.classList.toggle('light-theme'));
    await page.waitForFunction(href => document.querySelector('link[rel="icon"]').getAttribute('href') === href, `/assets/images/boring/favicon-${tabIcon(current)}-32.png`);
    for (const path of ['/assets/boring.webmanifest', '/assets/images/boring/favicon-yellow-32.png', '/assets/images/boring/favicon-dark-32.png', '/assets/images/boring/kept-icon-yellow-512.png', '/assets/images/boring/kept-lockup-dark.svg']) {
      assert.equal((await page.request.get(fixture.origin + path)).status(), 200, path);
    }

    // Turning it off puts everything back, without a reload.
    await setBoring(page, false);
    assert.deepEqual(await icons(page), originalIcons);
    await page.goto(fixture.origin, { waitUntil: 'domcontentloaded' });
    await header.first().waitFor();
    assert.deepEqual(await visibleSrc(header), ['keep2x.fw.png']);
    assert.equal(await page.locator('app-navbar .first-col .text').count(), 1);
    assert.deepEqual(errors, []);
    await context.close();
  }

  // Welcome page, before anyone signs in.
  {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, serviceWorkers: 'block' });
    await context.addInitScript(() => localStorage.setItem('kept_user_preferences', JSON.stringify({ boringMode: true })));
    const page = await context.newPage();
    await page.goto(fixture.origin + '/welcome', { waitUntil: 'domcontentloaded' });
    const lockup = page.locator('.welcome-brand .kept-lockup').filter({ visible: true });
    await lockup.waitFor();
    const box = await lockup.boundingBox();
    assert.ok(box.height >= 36 && box.width > box.height * 2, `welcome lockup is ${box.width}x${box.height}`);
    assert.equal(await page.locator('.welcome-brand .brand-mascot').count(), 0);
    await context.close();
  }

  // Phone app: the side menu shows the lockup and the app is asked to switch icons.
  for (const platform of ['android', 'ios']) {
    const { context, page, errors } = await open({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true }, platform);
    // The phone apps don't use the browser sign-in: start on this device.
    await page.goto(fixture.origin, { waitUntil: 'domcontentloaded' });
    await page.getByText('Use on this device').click();
    await page.locator('app-navbar .pic-container').waitFor();
    await page.waitForFunction(() => window.appIconCalls.length > 0);
    assert.deepEqual(await page.evaluate(() => window.appIconCalls), ['setIcon:default'], `${platform}: the app is told the current choice once`);
    await setBoring(page, true);
    assert.deepEqual(await page.evaluate(() => window.appIconCalls), ['setIcon:default', 'setIcon:minimal'], `${platform}: turning it on switches the app icon`);
    await page.goto(fixture.origin, { waitUntil: 'domcontentloaded' });
    await page.locator('app-navbar .pic-container').click();
    const branding = page.locator('app-sidenav .sidebar-branding img');
    await branding.first().waitFor();
    await page.waitForTimeout(400);
    assert.deepEqual(await visibleSrc(branding), [`kept-lockup-${await theme(page)}.svg`], `${platform}: the side menu shows the lockup`);
    assert.equal(await page.locator('app-sidenav .sidebar-branding .branding-text').count(), 0);
    assert.deepEqual(await page.evaluate(() => window.appIconCalls), ['setIcon:minimal'], `${platform}: after a restart the app is told once more`);
    assert.deepEqual(errors, []);
    await context.close();
  }
  console.log("I'm boring: off by default; on swaps the header and side menu to the lockup for the theme, the browser and home-screen icons, and the phone app icon; off restores them.");
} finally {
  await browser?.close();
  await fixture.close();
}
