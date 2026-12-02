// node scripts/native-sign-in-session-notice-test.mjs   (needs `npm run build` first)
// In the iOS and Android apps, signing in must never show "Session expired":
// not when the server asks for a 2FA code, and not for a mistyped password.
// Both answer with a 401 before anyone is signed in. A real expiry (a saved
// session the server no longer accepts) still shows it. The apps are emulated
// with a custom Capacitor platform, the server on another origin as in the
// real apps (KEPT_API_URL).
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { startFixture } from '../test-support/session-fixture.cjs';

const fixture = await startFixture();
let browser;
try {
  const port = new URL(fixture.origin).port;
  const appOrigin = `http://localhost:${port}`, server = `http://127.0.0.1:${port}`;
  const credentials = { username: 'phone-user', password: 'phone-user-password' };
  const setup = await (await fetch(`${server}/api/setup/admin`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(credentials) })).json();
  const userId = setup.user?.id || 1;

  browser = await chromium.launch({ headless: true });
  for (const platform of ['ios', 'android']) {
    const context = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 390, height: 844 }, hasTouch: true });
    await context.addInitScript(({ name, server }) => {
      window.KEPT_API_URL = server;
      window.CapacitorCustomPlatform = { name, plugins: {} };
      localStorage.setItem('kept_notification_permission_prompt_dismissed', '1');
      window.__sessionNotices = 0;
      const watch = () => new MutationObserver(() => {
        if (/Session expired/.test(document.body.innerText) && !window.__sessionNoticeShowing) { window.__sessionNotices++; window.__sessionNoticeShowing = true; }
        if (!/Session expired/.test(document.body.innerText)) window.__sessionNoticeShowing = false;
      }).observe(document.body, { childList: true, subtree: true, characterData: true });
      document.readyState === 'loading' ? document.addEventListener('DOMContentLoaded', watch) : watch();
    }, { name: platform, server });
    const page = await context.newPage();
    page.setDefaultTimeout(15000);
    const notices = () => page.evaluate(() => window.__sessionNotices);
    const signIn = async (password, code) => {
      await page.getByLabel('Username', { exact: true }).fill(credentials.username);
      await page.getByLabel('Password', { exact: true }).fill(password);
      await page.getByRole('button', { name: 'Sign in', exact: true }).click();
      if (code) {
        await page.locator('input[name="totpToken"]').fill(code);
        await page.getByRole('button', { name: /Verify|Sign in/ }).first().click();
      }
    };
    await page.goto(appOrigin);
    await page.getByLabel('Username', { exact: true }).waitFor();

    // A mistyped password is just that.
    await signIn('not-the-password');
    await page.getByText('Username or password is incorrect.', { exact: false }).waitFor();
    await page.waitForTimeout(300);
    assert.equal(await notices(), 0, `${platform}: a wrong password doesn't say the session expired`);

    // An account with 2FA: the server first asks for the code.
    const backupCode = platform === 'ios' ? 'IOSCODE1' : 'ANDCODE1';
    await fixture.sql('UPDATE users SET totpEnabled = 1, totpSecret = ?, totpBackupCodes = ? WHERE id = ?', ['JBSWY3DPEHPK3PXP', JSON.stringify([backupCode]), userId]);
    await signIn(credentials.password, backupCode);
    await page.locator('app-notes').waitFor();
    await page.waitForTimeout(1500);
    assert.equal(await notices(), 0, `${platform}: signing in with 2FA doesn't say the session expired`);
    await fixture.sql('UPDATE users SET totpEnabled = 0 WHERE id = ?', [userId]);

    // A saved session the server no longer accepts is a real expiry.
    await fixture.sql('DELETE FROM sessions WHERE userId = ?', [userId]);
    await page.reload();
    await page.waitForTimeout(2500);
    assert.ok(await notices() >= 1 || await page.getByLabel('Username', { exact: true }).isVisible(),
      `${platform}: an expired saved session is still reported (or sends you to sign in)`);
    console.log(`PASS ${platform}: no false "Session expired" when signing in`);
    await context.close();
  }
} finally {
  await browser?.close();
  await fixture.close();
}
