// Edit reminder (#274): a reminder's own dialog, filled in, from the note and
// its card. Run after npm run build. SHOTS=folder saves screenshots.
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright';
import { startFixture } from '../test-support/session-fixture.cjs';

const fixture = await startFixture();
const browsers = [];
try {
  const owner = { username: 'owner', displayName: 'Owner', password: 'edit-reminder-ui-password' };
  const json = { 'Content-Type': 'application/json' };
  assert.ok((await fetch(fixture.origin + '/api/setup/admin', { method: 'POST', headers: json, body: JSON.stringify(owner) })).ok);
  const signIn = async () => (await fetch(fixture.origin + '/api/auth/login', { method: 'POST', headers: json, body: JSON.stringify(owner) })).json();
  let session = await signIn();
  const api = async (path, body, method = body === undefined ? 'GET' : 'POST') => {
    const response = await fetch(fixture.origin + '/api' + path, { method, headers: { Authorization: `Bearer ${session.token}`, ...json }, body: body === undefined ? undefined : JSON.stringify(body) });
    assert.ok(response.ok, `${method} ${path}: ${await response.clone().text()}`);
    return response.status === 204 ? null : response.json();
  };
  await api('/users/me/mark-demo-notes-created', {});
  session = await signIn(); // now without the example notes
  const until = async (check, message) => {
    for (let attempt = 0; attempt < 60; attempt++) { const value = await check(); if (value) return value; await new Promise(resolve => setTimeout(resolve, 150)); }
    assert.fail(message);
  };
  // Next month, so the dates stay in the future and the calendar has to turn to it.
  const soon = new Date(); soon.setMonth(soon.getMonth() + 1, 10); soon.setHours(14, 35, 0, 0);
  const PLACE = { locationName: 'Corner shop', latitude: 45.5, longitude: -73.5, radiusMeters: 350, locationTrigger: 'leave' };
  const add = async (noteTitle, reminder) => {
    const note = await api('/notes', { noteTitle, noteBody: 'x', isCbox: false, labels: [], images: [], checkBoxes: [] });
    return { ...note, noteTitle, reminder: await api('/reminders', { noteId: note.id, timezone: 'UTC', ...reminder }) };
  };
  const saved = async note => (await api('/reminders')).find(item => item.noteId === note.id);
  const shot = async (page, name) => { if (process.env.SHOTS) { await page.waitForTimeout(350); await page.screenshot({ path: `${process.env.SHOTS}/${name}.png` }); } };
  const errors = [];

  async function open(type, { phone = false, app = '', dark = false } = {}) {
    const browser = await type.launch({ headless: true });
    browsers.push(browser);
    const context = await browser.newContext({ viewport: phone ? { width: 390, height: 844 } : { width: 1200, height: 900 }, hasTouch: phone, serviceWorkers: 'block', colorScheme: dark ? 'dark' : 'light' });
    await context.addInitScript(({ session, app }) => {
      localStorage.setItem('kept_notification_permission_prompt_dismissed', '1');
      if (!app) return;
      localStorage.setItem('gk_session', JSON.stringify({ ...session.user, token: session.token }));
      window.CapacitorCustomPlatform = { name: app, plugins: {} };
      const methods = { getPermissionStatus: { foregroundGranted: true, backgroundGranted: true, status: 'granted' }, getNotificationPermissionStatus: { granted: true } };
      window.Capacitor = { PluginHeaders: [{ name: 'KeptGeofence', methods: Object.keys(methods).map(name => ({ name, rtype: 'promise' })) }], nativePromise: async (plugin, method) => structuredClone(methods[method] || {}) };
    }, { session, app });
    const page = await context.newPage();
    page.setDefaultTimeout(8000);
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(fixture.origin, { waitUntil: 'domcontentloaded' });
    if (!app) {
      await page.getByLabel('Username', { exact: true }).fill(owner.username);
      await page.getByLabel('Password', { exact: true }).fill(owner.password);
      await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    }
    await page.locator('app-notes [data-note-id]').first().waitFor();
    await page.waitForTimeout(700);
    return page;
  }
  const card = (page, note) => page.locator(`app-notes .note-container[data-note-id="${note.id}"]`);
  const button = (scope, name) => scope.getByRole('button', { name, exact: true });
  const dialog = page => page.locator('.reminder-date-dialog:visible');
  const day = date => String(date.getDate());
  const clock = page => page.locator('.tp-ui-hour').first().inputValue().then(async hour => `${Number(hour)}:${await page.locator('.tp-ui-minutes').first().inputValue()}`);
  const confirmTime = async page => { await page.locator('.tp-ui-ok-btn').click(); };
  const openNote = async (page, note) => { await card(page, note).locator('.title').click(); await page.locator('app-notes .modal app-input .reminder-chip:visible').waitFor(); };
  const close = async page => { await page.keyboard.press('Escape'); await page.locator('app-notes .modal app-input').waitFor({ state: 'detached' }); };

  for (const [name, type, options] of [['Chromium', chromium, {}], ['phone-sized WebKit', webkit, { phone: true, dark: true }]]) {
    const note = await add(`Dentist ${name}`, { dueAtUtc: soon.toISOString(), repeatRule: { type: 'custom_days', intervalDays: 10, moveToTopOnTrigger: true } });
    const place = await add(`Milk ${name}`, PLACE);
    const page = await open(type, options);

    // On the card: the menu, then the dialog as the reminder was set.
    await card(page, note).locator('.reminder-chip').click();
    const menu = card(page, note).locator('.reminder-picker');
    await button(menu, 'Edit reminder').waitFor();
    assert.deepEqual((await menu.getByRole('button').allInnerTexts()).map(text => text.trim()), ['Edit reminder', 'Remove reminder']);
    await shot(page, `${options.phone ? 'phone' : 'desktop'}-1-menu`);
    await button(menu, 'Edit reminder').click();
    await dialog(page).getByText('Edit reminder', { exact: true }).waitFor();
    assert.equal((await dialog(page).locator('.rd-day.selected').innerText()).trim(), day(soon));
    assert.equal(await dialog(page).locator('input[type=number]').inputValue(), '10');
    assert.equal(await dialog(page).locator('input[type=checkbox]').isChecked(), true);
    await shot(page, `${options.phone ? 'phone' : 'desktop'}-2-date`);
    await button(dialog(page), 'Cancel').click();
    await dialog(page).waitFor({ state: 'detached' });
    assert.equal((await saved(note)).dueAtUtc, soon.toISOString(), 'cancelling changes nothing');

    // Another day, same time and repeat.
    await card(page, note).locator('.reminder-chip').click();
    await button(menu, 'Edit reminder').click();
    await dialog(page).locator('.rd-day:not(.outside)').filter({ hasText: /^\s*20\s*$/ }).click();
    await button(dialog(page), 'Pick time').click();
    await page.locator('.tp-ui-ok-btn').waitFor();
    assert.equal(await clock(page), '2:35', 'the clock opens at the time it was set for');
    await confirmTime(page);
    const moved = new Date(soon); moved.setDate(20);
    await shot(page, `${options.phone ? 'phone' : 'desktop'}-4-moved`);
    const after = await until(async () => { const value = await saved(note); return value.dueAtUtc === moved.toISOString() && value; }, 'the new day is saved');
    assert.equal(after.id, note.reminder.id, 'it is the same reminder');
    assert.deepEqual(JSON.parse(after.repeatRule), { type: 'custom_days', intervalDays: 10, moveToTopOnTrigger: true });

    // In the note, with the repeat taken off.
    await openNote(page, note);
    const editor = page.locator('app-notes .modal app-input');
    await editor.locator('.reminder-chip:visible').click();
    await shot(page, `${options.phone ? 'phone' : 'desktop'}-5-note-menu`);
    await button(editor.locator('.reminder-picker'), 'Edit reminder').click();
    assert.equal((await dialog(page).locator('.rd-day.selected').innerText()).trim(), '20');
    await button(dialog(page), 'None').or(dialog(page).locator('.rd-repeat-options button').first()).first().click();
    await button(dialog(page), 'Pick time').click();
    await page.locator('.tp-ui-ok-btn').waitFor();
    await confirmTime(page);
    await until(async () => JSON.parse((await saved(note)).repeatRule || '{}').type !== 'custom_days', 'the repeat is taken off');
    assert.equal((await saved(note)).dueAtUtc, moved.toISOString());
    await close(page);

    // A browser shows a location reminder but can't choose a place.
    await card(page, place).locator('.reminder-chip').click();
    await button(card(page, place).locator('.reminder-picker'), 'Remove reminder').waitFor();
    assert.deepEqual((await card(page, place).locator('.reminder-picker').getByRole('button').allInnerTexts()).map(text => text.trim()), ['Remove reminder']);
    console.log(`PASS ${name}: a date reminder is edited from its card and its note`);
  }

  // The phone apps choose places. From the card, the note opens on its dialog.
  const shop = await add('Shopping', PLACE);
  const phone = await open(chromium, { phone: true, app: 'android' });
  await card(phone, shop).locator('.reminder-chip').click();
  await button(card(phone, shop).locator('.reminder-picker'), 'Edit reminder').click();
  await dialog(phone).getByRole('heading', { name: 'Edit reminder' }).waitFor();
  assert.equal(await dialog(phone).locator('input[name=mapPinName]').inputValue(), 'Corner shop');
  await dialog(phone).locator('.rd-arrive-choice').filter({ hasText: 'Remind me when I leave' }).waitFor();
  await shot(phone, 'app-3-place');
  await button(dialog(phone), 'Cancel').click();
  await dialog(phone).waitFor({ state: 'detached' });
  const editor = phone.locator('app-notes .modal app-input');
  const edit = async () => { await editor.locator('.reminder-chip:visible').click(); await button(editor.locator('.reminder-picker'), 'Edit reminder').click(); };
  await edit();
  await dialog(phone).locator('.rd-arrive-choice').click();
  await dialog(phone).locator('input[name=mapPinName]').fill('Market');
  await button(dialog(phone), 'Save changes').click();
  const changed = await until(async () => { const value = await saved(shop); return value.locationName === 'Market' && value; }, 'the place is saved');
  assert.deepEqual([changed.id, changed.locationTrigger, changed.radiusMeters, changed.latitude, changed.status], [shop.reminder.id, 'arrive', 350, 45.5, 'pending'], 'the rest stays as it was');
  assert.ok(changed.scheduleVersion > shop.reminder.scheduleVersion, 'phones watch for it again');

  // Changed to a date instead, which leaves nothing of the place behind.
  await edit();
  await dialog(phone).locator('.rd-place-back').click();
  await dialog(phone).locator('.rd-place-back').click();
  await dialog(phone).locator('.rd-choice-card').first().click();
  await dialog(phone).getByRole('button', { name: 'Next month' }).click();
  await dialog(phone).locator('.rd-day:not(.outside)').filter({ hasText: /^\s*15\s*$/ }).click();
  await button(dialog(phone), 'Pick time').click();
  await phone.locator('.tp-ui-ok-btn').waitFor();
  await confirmTime(phone);
  const dated = await until(async () => { const value = await saved(shop); return value.dueAtUtc && value; }, 'the date is saved');
  assert.deepEqual([dated.id, dated.locationName, dated.latitude, dated.radiusMeters], [shop.reminder.id, null, null, null]);
  console.log('PASS Android app: a location reminder is edited, then changed to a date');
  assert.deepEqual(errors, []);
} finally {
  await Promise.all(browsers.map(browser => browser.close()));
  await (fixture.close || fixture.stop).call(fixture);
}
