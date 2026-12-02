// node scripts/duplicate-user-ui-test.mjs   (needs `npm run build` first)
// #209: when an admin creates a user whose username or email is taken, the
// reason shows right under the form, where they are looking.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { startFixture } from '../test-support/session-fixture.cjs';

const fixture = await startFixture();
let browser;
try {
  const credentials = { username: 'admin', password: 'admin-test-password' };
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
  await api('/users', { username: 'jdoe', email: 'jdoe@example.com', password: 'member-test-password', role: 'user' });

  browser = await chromium.launch({ headless: true });
  for (const phone of [false, true]) {
    const label = phone ? 'phone' : 'desktop';
    const context = await browser.newContext({ serviceWorkers: 'block',
      viewport: phone ? { width: 390, height: 844 } : { width: 1200, height: 900 }, ...(phone ? { isMobile: true, hasTouch: true } : {}) });
    await context.addInitScript(() => localStorage.setItem('kept_notification_permission_prompt_dismissed', '1'));
    const page = await context.newPage();
    page.setDefaultTimeout(15000);
    await page.goto(fixture.origin, { waitUntil: 'domcontentloaded' });
    await page.getByLabel('Username', { exact: true }).fill(credentials.username);
    await page.getByLabel('Password', { exact: true }).fill(credentials.password);
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await page.locator('app-notes').waitFor();
    await page.goto(`${fixture.origin}/users`, { waitUntil: 'domcontentloaded' });

    const form = page.locator('form.user-form').first();
    const submit = async (username, email) => {
      await form.locator('input[name="username"]').fill(username);
      await form.locator('input[name="email"]').fill(email);
      await form.locator('input[name="password"]').fill('member-test-password');
      await form.locator('button[type="submit"]').click();
    };
    const feedback = page.locator('.create-user-feedback');
    const shownUnderForm = async expected => {
      await feedback.filter({ hasText: expected }).waitFor();
      assert.equal(await feedback.count(), 1, `${label}: one message`);
      assert.ok(await feedback.evaluate(el => { const r = el.getBoundingClientRect(); return r.top >= 0 && r.bottom <= innerHeight; }),
        `${label}: "${expected}" is on screen without scrolling`);
      assert.equal(await page.locator('.global-msg:not(.create-user-feedback)').count(), 0, `${label}: nothing at the top of the page`);
    };

    await submit('JDoe', `other-${label}@example.com`);
    await shownUnderForm('That username is already taken.');
    await submit(`new-${label}`, 'JDOE@example.com');
    await shownUnderForm('An account with that email address already exists.');
    await page.screenshot({ path: process.env.SCREENSHOT_DIR ? `${process.env.SCREENSHOT_DIR}/duplicate-user-${label}.png` : undefined });
    await submit(`new-${label}`, `new-${label}@example.com`);
    await shownUnderForm('User created.');
    await page.getByText(`new-${label}`, { exact: true }).first().waitFor();
    console.log(`PASS ${label}: duplicate username and email explained under the form; a new user is still created`);
    await context.close();
  }
} finally {
  await browser?.close();
  await fixture.close();
}
