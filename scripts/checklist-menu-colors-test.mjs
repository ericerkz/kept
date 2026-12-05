// node scripts/checklist-menu-colors-test.mjs   (needs `npm run build` first)
// #206: the checklist's ··· menu sits inside the note, so it must not take the
// note's text colour. Its text has to stand out from its own background in
// dark and light mode, on light and dark note colours, on desktop and phone.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { startFixture } from '../test-support/session-fixture.cjs';

const fixture = await startFixture();
let browser;
try {
  const credentials = { username: 'menu-colours', password: 'menu-colours-password' };
  let token;
  const api = async (path, body, method = body ? 'POST' : 'GET') => {
    const response = await fetch(`${fixture.origin}/api${path}`, { method,
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: body ? JSON.stringify(body) : undefined });
    assert.ok(response.ok, `${method} ${path}: ${response.status}`);
    return response.status === 204 ? null : response.json();
  };
  await api('/setup/admin', credentials);
  token = (await api('/auth/login', credentials)).token;
  await api('/users/me/mark-demo-notes-created', {});
  const notes = {};
  for (const [name, bgColor] of [['light note', '#d2e3fc'], ['dark note', '#1e3a5f'], ['default note', '']]) {
    notes[name] = await api('/notes', { noteTitle: name, noteBody: '', isCbox: true, bgColor, labels: [], images: [],
      checkBoxes: [{ id: 0, data: 'Milk', done: false, indentLevel: 0 }, { id: 1, data: 'Bread', done: true, indentLevel: 0 }] });
  }

  // Relative luminance contrast (WCAG) between two computed rgb() colours.
  const contrast = (a, b) => {
    const lum = c => {
      const [r, g, bl] = c.match(/\d+(\.\d+)?/g).slice(0, 3).map(Number).map(v => v / 255)
        .map(v => v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
      return 0.2126 * r + 0.7152 * g + 0.0722 * bl;
    };
    const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x);
    return (hi + 0.05) / (lo + 0.05);
  };

  browser = await chromium.launch({ headless: true });
  for (const theme of ['dark', 'light']) {
    await api('/users/me/preferences', { theme, followSystemTheme: false }, 'PATCH');
    for (const phone of [false, true]) {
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
      assert.equal(await page.evaluate(() => document.body.classList.contains('light-theme')), theme === 'light', `${theme} theme applied`);
      for (const [name, note] of Object.entries(notes)) {
        await page.locator(`app-notes .note-container[data-note-id="${note.id}"] .title`).click();
        const editor = page.locator('app-input .note-main:visible').last();
        await editor.locator('.cbox-note[data-cbox-id]').first().click();
        await editor.locator('.checklist-menu-button').first().click({ force: true });
        const menu = page.locator('.checklist-menu[data-is-tooltip-open="true"]');
        await menu.waitFor();
        const colours = await menu.evaluate(el => ({
          background: getComputedStyle(el).backgroundColor,
          texts: [...el.querySelectorAll('div[role="menuitem"]:not(.disabled) span')].map(span => getComputedStyle(span).color)
        }));
        for (const text of colours.texts) {
          const ratio = contrast(text, colours.background);
          assert.ok(ratio >= 4.5, `${theme}, ${phone ? 'phone' : 'desktop'}, ${name}: menu text ${text} on ${colours.background} has contrast ${ratio.toFixed(2)}`);
        }
        await page.keyboard.press('Escape');
        await editor.getByRole('button', { name: 'Close', exact: true }).click().catch(() => page.locator('.mobile-icon.back:visible').first().click());
        await editor.waitFor({ state: 'hidden' });
      }
      await context.close();
    }
    console.log(`✔ ${theme} mode: the checklist menu is readable on light, dark and default notes, desktop and phone`);
  }
} finally {
  await browser?.close();
  await fixture.close();
}
