import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { startFixture } from '../test-support/session-fixture.cjs';

// 24-hour time and moving completed checklist items follow the account: a
// device's earlier choice is copied up once, and other devices follow it.
const fixture = await startFixture();
let browser;
try {
  const credentials = { username: 'display-sync', password: 'isolated-display-sync-password' };
  assert.ok((await fetch(fixture.origin + '/api/setup/admin', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(credentials)
  })).ok);
  const login = await (await fetch(fixture.origin + '/api/auth/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(credentials)
  })).json();
  const account = async () => (await fetch(fixture.origin + '/api/users/me/preferences', { headers: { Authorization: `Bearer ${login.token}` } })).json();
  async function until(check, message) {
    for (let attempt = 0; attempt < 50; attempt++) {
      if (await check()) return;
      await new Promise(resolve => setTimeout(resolve, 200));
    }
    assert.fail(message);
  }

  browser = await chromium.launch({ headless: true });
  async function open(saved) {
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, serviceWorkers: 'block' });
    const session = await (await context.request.get(fixture.origin + '/api/auth/browser/session')).json();
    assert.ok((await context.request.post(fixture.origin + '/api/auth/browser/login', {
      data: credentials, headers: { 'X-CSRF-Token': session.csrfToken, Origin: fixture.origin }
    })).ok());
    await context.addInitScript(saved => {
      localStorage.setItem('kept_notification_permission_prompt_dismissed', '1');
      if (saved && !sessionStorage.getItem('seeded')) {
        localStorage.setItem('kept_user_preferences', JSON.stringify(saved));
        sessionStorage.setItem('seeded', '1');
      }
    }, saved);
    const page = await context.newPage();
    page.setDefaultTimeout(15000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    return { context, page, errors };
  }
  const toggle = (page, label) => page.locator('.preference-row').filter({ hasText: label }).locator('input[type="checkbox"]');
  async function settings(page) {
    await page.goto(fixture.origin + '/settings', { waitUntil: 'domcontentloaded' });
    await toggle(page, '24-hour time').waitFor();
  }

  // A phone that chose 24-hour time before this update copies it to the account.
  const phone = await open({ useTwentyFourHourTime: true });
  await settings(phone.page);
  await until(async () => (await account()).useTwentyFourHourTime === true, 'the phone copies its 24-hour choice to the account');
  assert.equal((await account()).moveCompletedChecklistItemsToBottom, true, 'a setting left at its default is not copied');
  assert.equal(await toggle(phone.page, '24-hour time').isChecked(), true);

  // A second device follows the account, and its change reaches the phone.
  const laptop = await open();
  await settings(laptop.page);
  await until(async () => await toggle(laptop.page, '24-hour time').isChecked(), 'the laptop shows the account choice');
  assert.equal(await toggle(laptop.page, 'Move completed checklist items to bottom').isChecked(), true);
  await toggle(laptop.page, 'Move completed checklist items to bottom').click();
  await toggle(laptop.page, '24-hour time').click();
  await until(async () => { const value = await account(); return value.moveCompletedChecklistItemsToBottom === false && value.useTwentyFourHourTime === false; },
    'the laptop saves both changes to the account');

  await settings(phone.page);
  await until(async () => !(await toggle(phone.page, '24-hour time').isChecked()), 'the phone follows the account, not its old choice');
  assert.equal(await toggle(phone.page, 'Move completed checklist items to bottom').isChecked(), false);
  await phone.page.waitForTimeout(1500);
  assert.equal((await account()).useTwentyFourHourTime, false, 'the phone does not copy its old choice up again');
  assert.deepEqual(phone.errors, []);
  assert.deepEqual(laptop.errors, []);
  console.log('Account display settings: a device choice is copied up once, other devices follow, and changes sync both ways.');
} finally {
  await browser?.close();
  await fixture.close();
}
