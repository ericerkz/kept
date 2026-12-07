import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright';
import { startFixture } from '../test-support/session-fixture.cjs';

// Tab indentation and bullet/number continuation in the note body (npm run build first).
const fixture = await startFixture();
const password = 'test-password-123';
const api = async (route, body) => {
  const response = await fetch(fixture.origin + '/api' + route, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  assert.ok(response.ok, await response.clone().text()); return response.json();
};
const engine = process.env.KEPT_TEST_BROWSER === 'webkit' ? webkit : chromium;
let browser;
try {
  await api('/setup/admin', { username: 'owner', password });
  browser = await engine.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, locale: 'en-US' });
  const page = await context.newPage(); page.setDefaultTimeout(12000);
  const errors = []; page.on('pageerror', error => errors.push(error.message));
  await page.goto(fixture.origin + '/login');
  await page.getByLabel('Username', { exact: true }).fill('owner');
  await page.getByLabel('Password', { exact: true }).fill(password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.waitForURL(fixture.origin + '/');
  await page.locator('app-notes').waitFor();

  await page.getByPlaceholder('Take a note…').first().click();
  const editor = page.locator('app-input .note-main:visible').last();
  const body = editor.locator('.note-body[contenteditable="true"]').first();
  const reset = () => body.evaluate(element => { element.replaceChildren(); element.focus(); });
  const lines = () => body.evaluate(element => {
    const result = [];
    for (const node of element.childNodes) {
      const text = (node.textContent || '').replace(/ /g, ' ');
      const margin = node.nodeType === 1 ? node.style.marginLeft || (node.style.marginRight ? `R${node.style.marginRight}` : '') : '';
      if (text || node.nodeType === 1) result.push(margin ? `${margin}|${text}` : text);
    }
    return result.filter((line, index, all) => line || index < all.length - 1);
  });

  // Tab / Shift+Tab / Backspace change the indentation of the current line.
  await reset();
  await page.keyboard.type('Line');
  await page.keyboard.press('Tab');
  await page.keyboard.press('Tab');
  assert.deepEqual(await lines(), ['48px|Line']);
  assert.ok(await body.evaluate(element => element.contains(document.activeElement) || element === document.activeElement), 'Tab keeps the focus in the body');
  await page.keyboard.press('Shift+Tab');
  assert.deepEqual(await lines(), ['24px|Line']);
  // Home doesn't move to the line start on macOS, so place the caret directly.
  await body.evaluate(element => getSelection().collapse(element.querySelector('div').firstChild, 0));
  await page.keyboard.press('Backspace');
  assert.deepEqual(await lines(), ['Line']);

  // Bullets continue with the same indentation; an empty bullet ends the list.
  await reset();
  await page.keyboard.type('- Milk');
  await page.keyboard.press('Tab');
  await page.keyboard.press('End');
  await page.keyboard.press('Enter');
  await page.keyboard.type('Bread');
  await page.keyboard.press('Enter');
  await page.keyboard.press('Enter');
  await page.keyboard.type('Done');
  assert.deepEqual(await lines(), ['24px|- Milk', '24px|- Bread', '24px|Done']);

  // Numbers count up in both "1." and "1)" form; an empty number ends the list.
  for (const separator of ['.', ')']) {
    await reset();
    await page.keyboard.type(`9${separator} One`);
    await page.keyboard.press('Enter');
    await page.keyboard.type('Two');
    await page.keyboard.press('Enter');
    await page.keyboard.press('Enter');
    await page.keyboard.type('After');
    const [first, second, third] = await lines();
    assert.deepEqual([first, second, third], [`9${separator} One`, `10${separator} Two`, 'After'], `numbering with "${separator}"`);
  }

  // Plain lines and text that only starts with a number are left alone.
  await reset();
  await page.keyboard.type('1990 was a year');
  await page.keyboard.press('Enter');
  await page.keyboard.type('x');
  assert.deepEqual(await lines(), ['1990 was a year', 'x']);

  // Undo and redo reverse indentation steps, with typing around them intact.
  const focusInBody = () => body.evaluate(element => element.contains(document.activeElement));
  await reset();
  await page.keyboard.type('Line');
  await page.keyboard.press('Tab');
  await page.keyboard.press('ControlOrMeta+z');
  assert.deepEqual(await lines(), ['Line'], 'undo removes the indentation');
  await page.keyboard.press('ControlOrMeta+Shift+z');
  assert.deepEqual(await lines(), ['24px|Line'], 'redo puts it back');
  // WebKit merges typing before and after the indent into one undo step, so
  // this part only holds in Chromium.
  if (engine === chromium) {
    await page.keyboard.type(' more');
    await page.keyboard.press('ControlOrMeta+z');
    assert.deepEqual(await lines(), ['24px|Line'], 'undo removes the typing first');
    await page.keyboard.press('ControlOrMeta+z');
    assert.deepEqual(await lines(), ['Line'], 'then the indentation');
    await page.keyboard.press('ControlOrMeta+Shift+z');
  }
  // Home doesn't move to the line start on macOS, so place the caret directly.
  await body.evaluate(element => getSelection().collapse(element.querySelector('div').firstChild, 0));
  await page.keyboard.press('Backspace');
  assert.deepEqual(await lines(), ['Line']);
  await editor.locator('.undo:not(.r)').first().dispatchEvent('mousedown');
  assert.deepEqual(await lines(), ['24px|Line'], 'the Undo button reverses Backspace outdenting');

  // Undo brings back the marker removed by ending a list.
  await reset();
  await page.keyboard.type('- Milk');
  await page.keyboard.press('Enter');
  await page.keyboard.press('Enter');
  assert.deepEqual(await lines(), ['- Milk']);
  // WebKit undoes the whole typed list in one step, so check this in Chromium.
  if (engine === chromium) {
    await page.keyboard.press('ControlOrMeta+z');
    assert.deepEqual(await lines(), ['- Milk', '- ']);
  }

  // Keyboard users can leave the body: Shift+Tab with nothing to outdent, or
  // Tab after Escape, moves focus instead of indenting.
  await reset();
  await page.keyboard.type('Plain');
  await page.keyboard.press('Shift+Tab');
  assert.equal(await focusInBody(), false, 'Shift+Tab on an unindented line moves focus');
  await body.focus();
  await page.keyboard.press('Escape');
  await page.keyboard.press('Tab');
  assert.equal(await focusInBody(), false, 'Tab after Escape moves focus');
  assert.deepEqual(await lines(), ['Plain'], 'neither indents');
  await body.focus();
  await page.keyboard.press('End');
  await page.keyboard.press('Tab');
  assert.deepEqual(await lines(), ['24px|Plain'], 'Tab indents again once you are back');

  // Right-to-left lines are indented from their start, and keep it once saved.
  await reset();
  await page.keyboard.type('שלום עולם');
  await page.keyboard.press('Tab');
  assert.deepEqual(await lines(), ['R24px|שלום עולם']);
  await page.keyboard.press('Shift+Tab');
  assert.deepEqual(await lines(), ['שלום עולם']);
  await page.keyboard.press('Tab');
  await editor.locator('.close-btn').first().click();
  let saved = '';
  for (let i = 0; i < 100 && !saved.includes('margin-right'); i++) {
    saved = String((await fixture.sql('SELECT noteBody FROM notes ORDER BY id DESC LIMIT 1'))[0]?.noteBody || '');
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.match(saved, /margin-right:\s*24px/, `the server keeps the right-to-left indentation: ${saved}`);

  assert.deepEqual(errors, []);
  console.log(`${engine.name()}: tab indentation, bullet and number continuation, undo, focus and right-to-left passed`);
} finally { await browser?.close(); await fixture.close(); }
