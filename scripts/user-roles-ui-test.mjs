// node scripts/user-roles-ui-test.mjs   (needs `npm run build` first)
// #210: an admin promotes a user to admin and back from the Users list, with a
// confirmation first and the result shown on that user's row. Refusals show
// there too, and admins get no role button for themselves.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { startFixture } from '../test-support/session-fixture.cjs';
import { eventually } from '../test-support/eventually.cjs';

const fixture = await startFixture();
let browser;
try {
  const credentials = { username: 'owner', password: 'owner-test-password' };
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
  await api('/users', { username: 'helper', displayName: 'Helper', password: 'helper-test-password', role: 'admin' });

  browser = await chromium.launch({ headless: true });
  for (const [phone, theme] of [[false, 'dark'], [true, 'light']]) {
    const label = phone ? 'phone' : 'desktop';
    const person = `person-${label}`;
    await api('/users', { username: person, displayName: `Sam ${label}`, password: 'person-test-password', role: 'user' });
    const context = await browser.newContext({ serviceWorkers: 'block', colorScheme: theme,
      viewport: phone ? { width: 390, height: 844 } : { width: 1200, height: 900 }, ...(phone ? { isMobile: true, hasTouch: true } : {}) });
    await context.addInitScript(() => localStorage.setItem('kept_notification_permission_prompt_dismissed', '1'));
    const page = await context.newPage();
    page.setDefaultTimeout(15000);
    // Sign in as the second admin so the original admin's refusal can be shown.
    await page.goto(fixture.origin, { waitUntil: 'domcontentloaded' });
    await page.getByLabel('Username', { exact: true }).fill('helper');
    await page.getByLabel('Password', { exact: true }).fill('helper-test-password');
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await page.locator('app-notes').waitFor();
    await page.goto(`${fixture.origin}/users`, { waitUntil: 'domcontentloaded' });

    const row = name => page.locator('.user-row').filter({ has: page.locator('.user-handle', { hasText: new RegExp(`^${name}$`) }) });
    // The confirmation fades in; clicking during the fade can scroll the page
    // to where it is moving from.
    const fadedIn = name => row(name).locator('.role-confirmation-inline')
      .evaluate(el => Promise.all(el.getAnimations().map(animation => animation.finished)));
    await row(person).waitFor();
    assert.equal(await row('helper').locator('.role-change').count(), 0, `${label}: no role button on your own row`);

    // Promote, with a confirmation first.
    await row(person).locator('.role-change').click();
    const confirm = row(person).locator('.role-confirmation-inline');
    assert.match(await confirm.innerText(), new RegExp(`Make Sam ${label} an administrator\\?`));
    await page.waitForTimeout(400); // let the fade-in finish
    await page.screenshot({ path: process.env.SCREENSHOT_DIR ? `${process.env.SCREENSHOT_DIR}/user-roles-${label}.png` : undefined });
    await confirm.getByRole('button', { name: 'Make admin' }).click();
    await row(person).locator('.role-feedback', { hasText: `Sam ${label} is now an administrator.` }).waitFor();
    assert.equal(await row(person).locator('.role-pill').evaluate(el => el.textContent.trim()), 'admin');
    assert.equal(await row(person).locator('.role-change').evaluate(el => el.textContent.trim()), 'Make user');

    // Cancel leaves it alone; then demote.
    await row(person).locator('.role-change').click();
    await fadedIn(person);
    await row(person).locator('.role-confirmation-inline').getByRole('button', { name: 'Cancel' }).click();
    await eventually(async () => assert.equal(await row(person).locator('.role-confirmation-inline').count(), 0));
    await row(person).locator('.role-change').click();
    await fadedIn(person);
    await row(person).locator('.role-confirmation-inline').getByRole('button', { name: 'Make user' }).click();
    await row(person).locator('.role-feedback', { hasText: `Sam ${label} is now a regular user.` }).waitFor();
    assert.equal(await row(person).locator('.role-pill').evaluate(el => el.textContent.trim()), 'user');

    // A refusal from the server shows on the row it's about.
    await row('owner').locator('.role-change').click();
    await fadedIn('owner');
    await row('owner').locator('.role-confirmation-inline').getByRole('button', { name: 'Make user' }).click();
    const refusal = row('owner').locator('.role-feedback.error');
    await refusal.waitFor();
    assert.equal(await refusal.innerText(), 'The original administrator account must stay an administrator.');
    assert.ok(await refusal.evaluate(el => { const r = el.getBoundingClientRect(); return r.top >= 0 && r.bottom <= innerHeight; }), `${label}: refusal on screen`);
    assert.equal(await row('owner').locator('.role-pill').evaluate(el => el.textContent.trim()), 'admin');
    console.log(`PASS ${label} (${theme}): promote and demote with confirmation; refusal shown on the row; no button for yourself`);
    await context.close();
  }
} finally {
  await browser?.close();
  await fixture.close();
}
