// Voice notes (#236): recording and transcription in the phone apps, playback
// everywhere. The phone's recorder is simulated. Run after npm run build.
// SHOTS=folder saves screenshots.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { chromium, webkit } from 'playwright';
import { startFixture } from '../test-support/session-fixture.cjs';

const m4a = readFileSync(new URL('../test-support/fixtures/voice-note.m4a', import.meta.url)).toString('base64');
const wav = (() => {
  const samples = 16000 * 30, buffer = Buffer.alloc(44 + samples * 2);
  buffer.write('RIFF', 0); buffer.writeUInt32LE(36 + samples * 2, 4); buffer.write('WAVEfmt ', 8); buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20); buffer.writeUInt16LE(1, 22); buffer.writeUInt32LE(16000, 24); buffer.writeUInt32LE(32000, 28);
  buffer.writeUInt16LE(2, 32); buffer.writeUInt16LE(16, 34); buffer.write('data', 36); buffer.writeUInt32LE(samples * 2, 40);
  return buffer;
})();

// The KeptVoiceNotes plugin as the phone apps implement it. Recordings outlive
// the page, as they do on a phone.
function phone({ m4a, transcription }) {
  const listeners = new Map();
  let next = 0;
  const all = () => JSON.parse(localStorage.getItem('test_recordings') || '[]');
  const save = list => localStorage.setItem('test_recordings', JSON.stringify(list));
  const size = atob(m4a).length;
  const emit = (event, data) => { for (const entry of listeners.values()) if (entry.event === event) entry.callback(data); };
  let active;
  const finish = () => { const done = { ...active, size }; save([...all().filter(item => item.recordingId !== done.recordingId), done]); active = undefined; return done; };
  const methods = {
    getStatus: () => ({ recording: true, transcription }),
    requestMicrophoneAccess: () => ({ granted: window.testMicrophone !== false }),
    start: ({ reference, maxDurationMs, language }) => {
      if (maxDurationMs !== 3600000 || !language) throw new Error('unexpected start options');
      active = { recordingId: `rec-${Date.now()}`, reference, startedAt: Date.now(), durationMs: 0, size };
      save([...all(), active]);
      return { recordingId: active.recordingId, transcription };
    },
    pause: () => {}, resume: () => {},
    stop: () => ({ recording: finish() }),
    discard: ({ recordingId }) => { if (active?.recordingId === recordingId) active = undefined; save(all().filter(item => item.recordingId !== recordingId)); },
    listRecordings: () => ({ recordings: all() }),
    readRecordingChunk: ({ offset, length }) => { if (window.testReadFails) throw new Error('unreadable'); return { base64: btoa(atob(m4a).slice(offset, offset + length)) }; }
  };
  window.testPhone = {
    all, active: () => active,
    say: (text, isFinal) => emit('voiceTranscript', { recordingId: active.recordingId, text, isFinal }),
    at: durationMs => { active.durationMs = durationMs; for (let i = 0; i < 48; i++) emit('voiceLevel', { recordingId: active.recordingId, durationMs, level: Math.abs(Math.sin(i * 1.7) * Math.cos(i * 0.43)) }); },
    fail: () => { const { recordingId, durationMs } = active; finish(); emit('voiceState', { recordingId, state: 'stopped', durationMs, reason: 'error' }); },
    transcriptionStopped: () => emit('voiceTranscriptionStopped', { recordingId: active.recordingId }),
    end: reason => { const recording = finish(); emit('voiceState', { recordingId: recording.recordingId, state: 'stopped', durationMs: recording.durationMs, reason, recording }); }
  };
  window.CapacitorCustomPlatform = { name: 'android', plugins: {} };
  localStorage.setItem('kept_notification_permission_prompt_dismissed', '1');
  window.Capacitor = {
    PluginHeaders: [{ name: 'KeptVoiceNotes', methods: [...Object.keys(methods).map(name => ({ name, rtype: 'promise' })), { name: 'addListener', rtype: 'callback' }, { name: 'removeListener', rtype: 'promise' }] }],
    nativePromise: async (plugin, method, options) => {
      if (method === 'readRecordingChunk' && window.testSlowRead) await new Promise(resolve => setTimeout(resolve, 1200));
      return structuredClone(await methods[method]?.(options || {}));
    },
    nativeCallback: (plugin, method, options, callback) => { const id = String(++next); listeners.set(id, { event: options.eventName, callback }); return id; }
  };
}

const fixture = await startFixture();
const browsers = [];
try {
  const password = 'voice-notes-ui-password';
  const owner = { username: 'owner', displayName: 'Owner', password };
  const json = { 'Content-Type': 'application/json' };
  assert.ok((await fetch(fixture.origin + '/api/setup/admin', { method: 'POST', headers: json, body: JSON.stringify(owner) })).ok);
  const signIn = async () => (await fetch(fixture.origin + '/api/auth/login', { method: 'POST', headers: json, body: JSON.stringify(owner) })).json();
  let session = await signIn();
  const api = async (path, body, method = body === undefined ? 'GET' : 'POST') => {
    const form = body instanceof FormData;
    const response = await fetch(fixture.origin + '/api' + path, { method, headers: { Authorization: `Bearer ${session.token}`, ...(form ? {} : json) },
      body: body === undefined ? undefined : form ? body : JSON.stringify(body) });
    assert.ok(response.ok, `${method} ${path}: ${await response.clone().text()}`);
    return response.status === 204 ? null : response.json();
  };
  await api('/users/me/mark-demo-notes-created', {});
  session = await signIn(); // now without the example notes
  const note = (noteTitle, noteBody, more = {}) => api('/notes', { noteTitle, noteBody, isCbox: false, labels: [], images: [], checkBoxes: [], ...more });
  const until = async (check, message) => {
    for (let attempt = 0; attempt < 60; attempt++) { const value = await check(); if (value) return value; await new Promise(resolve => setTimeout(resolve, 150)); }
    assert.fail(message);
  };
  const titled = async title => (await api('/notes?view=full')).notes?.find(item => item.noteTitle === title) || (await api('/notes')).find?.(item => item.noteTitle === title);
  const stored = async id => api(`/notes/${id}`);
  const RECORDING = /^Voice note \d{4}-\d\d-\d\d \d\d\.\d\d\.\d\d \((\d+)m(\d\d)s\)\.m4a$/;

  const chrome = await chromium.launch({ headless: true });
  browsers.push(chrome);
  const errors = [];
  async function open({ transcription = 'available', app = true, dark = false, before, context } = {}) {
    context ||= await chrome.newContext({ viewport: { width: 390, height: 780 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true, serviceWorkers: 'block' });
    if (app) await context.addInitScript(phone, { m4a, transcription });
    await context.addInitScript(({ session, app }) => {
      if (app) localStorage.setItem('gk_session', JSON.stringify({ ...session.user, token: session.token }));
      localStorage.setItem('kept_notification_permission_prompt_dismissed', '1');
    }, { session, app });
    const page = await context.newPage();
    page.setDefaultTimeout(8000);
    page.on('pageerror', error => errors.push(error.message));
    page.on('dialog', dialog => dialog.accept(page.passcode));
    await before?.(context, page);
    await page.goto(fixture.origin, { waitUntil: 'domcontentloaded' });
    if (!app) {
      await page.getByLabel('Username', { exact: true }).fill(owner.username);
      await page.getByLabel('Password', { exact: true }).fill(password);
      await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    }
    await page.locator('app-notes').waitFor();
    await page.waitForTimeout(700);
    if (dark) await page.evaluate(() => { document.body.classList.remove('light-theme'); document.documentElement.style.colorScheme = 'dark'; });
    return { context, page };
  }
  const shot = async (page, name) => { if (process.env.SHOTS) { await page.waitForTimeout(400); await page.screenshot({ path: `${process.env.SHOTS}/${name}.png` }); } };
  const compose = async page => { await page.locator('.mobile-compose-fab').tap(); await page.locator('app-input .note-body[contenteditable]:visible').waitFor(); };
  const openNote = async (page, title) => { await page.locator('app-notes').getByText(title, { exact: true }).first().tap(); await page.locator('app-input .mobile-bottom-bar:visible').waitFor(); await page.waitForTimeout(500); };
  const say = (page, text, final = true) => page.evaluate(([text, final]) => window.testPhone.say(text, final), [text, final]);
  const at = (page, ms) => page.evaluate(ms => window.testPhone.at(ms), ms);
  const body = page => page.locator('app-input .note-body[contenteditable]:visible').last();
  const panel = page => page.locator('app-voice-recorder');
  const left = page => page.evaluate(() => window.testPhone.all().length);
  const back = async page => { await page.locator('app-input .mobile-icon.back:visible').last().tap(); };

  const scenarios = {
    async 'a new voice note is transcribed, saved and playable'() {
      const { context, page } = await open();
      await compose(page);
      await shot(page, '1-start');
      await page.getByRole('button', { name: 'Voice', exact: true }).tap();
      await panel(page).waitFor();
      assert.equal(await page.locator('.mobile-new-note-starters:visible').count(), 0);
      assert.equal(await page.locator('app-input .mobile-bottom-bar:visible').count(), 0, 'the panel replaces the toolbar');
      await panel(page).getByText('Kept must stay open and on screen while recording.').waitFor();
      await say(page, 'The cabinets arrive on the 14th.');
      await say(page, 'he wants us to', false);
      await say(page, 'he wants us to pick <b>tile</b>', false);
      await at(page, 134_000);
      assert.equal(await body(page).innerText().then(text => text.trim()), 'The cabinets arrive on the 14th. he wants us to pick <b>tile</b>', 'speech is text, never markup');
      assert.match(await panel(page).innerText(), /2:14/);
      await shot(page, '2-recording');
      // The phone's navigation buttons or home indicator cover the bottom edge.
      const cdp = await context.newCDPSession(page);
      await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { bottom: 48, bottomMax: 48 } });
      await page.waitForTimeout(200);
      const [stop, note] = await Promise.all([panel(page).locator('.voice-stop').boundingBox(), panel(page).boundingBox()]);
      assert.ok(stop.y + stop.height <= 780 - 48, `the buttons clear the navigation bar (${stop.y + stop.height})`);
      assert.ok(Math.abs(note.y + note.height - 780) < 2, 'and the panel still fills the space behind it');
      await shot(page, '2b-navigation-bar');
      await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: {} });
      // With the keyboard up, the panel sits on top of it.
      await page.evaluate(() => document.documentElement.style.setProperty('--keyboard-offset', '300px'));
      const lifted = await panel(page).boundingBox();
      assert.ok(Math.abs(lifted.y + lifted.height - 480) < 2, `the panel is above the keyboard (${lifted.y + lifted.height})`);
      await page.evaluate(() => document.documentElement.style.setProperty('--keyboard-offset', '0px'));
      await page.waitForTimeout(1200);
      const draft = await until(async () => (await api('/notes')).notes?.[0] || (await api('/notes'))[0], 'the words are saved while recording');
      assert.match((await stored(draft.id)).noteBody, /14th\./);
      assert.doesNotMatch((await stored(draft.id)).noteBody, /he wants/, 'unsettled words are not saved');
      await say(page, 'He wants us to pick the tile.');
      await panel(page).getByRole('button', { name: 'Stop and save' }).tap();
      await panel(page).waitFor({ state: 'detached' });
      const saved = await until(async () => { const value = await stored(draft.id); return value.attachments.length && value; }, 'the recording is attached');
      assert.match(saved.attachments[0].originalName, RECORDING);
      assert.equal(saved.attachments[0].mimeType, 'audio/mp4');
      assert.match(saved.noteBody, /14th\. He wants us to pick the tile\./);
      assert.equal(saved.attachments[0].fileSize, Buffer.from(m4a, 'base64').length, 'every byte arrived');
      await until(async () => await left(page) === 0, 'the phone drops its copy once stored');
      await page.locator('app-input app-audio-player:visible').getByText('0:00 / 2:14').waitFor();
      await shot(page, '3-saved');
      await back(page);
      await page.locator('app-notes app-audio-player').getByText('2:14', { exact: true }).waitFor();
      await shot(page, '4-overview');
      await context.close();
      await api(`/notes/${draft.id}`, undefined, 'DELETE').catch(() => undefined);
    },
    async 'recording into a checklist note stops when Kept leaves the screen'() {
      const target = await note('Shopping', '', { isCbox: true, checkBoxes: [{ id: 1, data: 'Milk', done: false }] });
      const { context, page } = await open();
      await openNote(page, 'Shopping');
      await page.locator('app-input .mobile-icon.attachment:visible').last().tap();
      const menu = page.locator('.attach-menu[data-is-tooltip-open="true"]');
      await menu.getByText('Add file').waitFor();
      const [menuBox, clip] = await Promise.all([menu.boundingBox(), page.locator('app-input .mobile-icon.attachment:visible').last().boundingBox()]);
      assert.ok(Math.abs(menuBox.y + menuBox.height - clip.y) < 24, 'the menu opens by the paperclip');
      await shot(page, '5-menu');
      await menu.getByText('Record voice').tap();
      await panel(page).waitFor();
      await say(page, 'And some bread');
      await at(page, 768_000);
      await page.evaluate(() => window.testPhone.end('background'));
      await page.locator('app-input').getByText('Kept left the screen. Everything up to then was saved.').waitFor();
      await shot(page, '8-interrupted');
      const saved = await until(async () => { const value = await stored(target.id); return value.attachments.length && /bread/.test(value.noteBody) && value; }, 'saved with its words');
      assert.match(saved.attachments[0].originalName, /\(12m48s\)\.m4a$/);
      assert.equal(saved.checkBoxes[0].data, 'Milk', 'the list is untouched');
      await context.close();
    },
    async 'discarding removes the recording and its words only'() {
      const target = await note('Ideas', '<div>Typed before</div>', { bgColor: '#77172e' });
      const { context, page } = await open();
      await openNote(page, 'Ideas');
      await page.locator('app-input .mobile-icon.attachment:visible').last().tap();
      await page.locator('.attach-menu[data-is-tooltip-open="true"]').getByText('Record voice').tap();
      await panel(page).waitFor();
      await say(page, 'Never mind this');
      await at(page, 9000);
      await shot(page, '11-coloured');
      await panel(page).getByRole('button', { name: 'Discard' }).tap();
      await panel(page).waitFor({ state: 'detached' });
      assert.equal(await left(page), 0);
      await until(async () => !/Never mind/.test((await stored(target.id)).noteBody), 'its words are gone');
      assert.match((await stored(target.id)).noteBody, /Typed before/);
      assert.equal((await stored(target.id)).attachments.length, 0);
      await context.close();
    },
    async 'closing the note while recording keeps the recording'() {
      const target = await note('Close me', 'x');
      const { context, page } = await open();
      await openNote(page, 'Close me');
      await page.locator('app-input .mobile-icon.attachment:visible').last().tap();
      await page.locator('.attach-menu[data-is-tooltip-open="true"]').getByText('Record voice').tap();
      await panel(page).waitFor();
      await at(page, 5000);
      await back(page);
      await until(async () => (await stored(target.id)).attachments.length === 1, 'attached on close');
      await until(async () => await left(page) === 0, 'and removed from the phone');
      await context.close();
    },
    async 'a recording the phone could not finish is added later'() {
      const target = await note('Unfinished', 'x');
      const { context, page } = await open();
      await openNote(page, 'Unfinished');
      await page.locator('app-input .mobile-icon.attachment:visible').last().tap();
      await page.locator('.attach-menu[data-is-tooltip-open="true"]').getByText('Record voice').tap();
      await panel(page).waitFor();
      await page.evaluate(() => window.testPhone.fail());
      await page.locator('.voice-notice').getByText('The recording is safe on this phone.').waitFor();
      assert.equal(await panel(page).count(), 0);
      await back(page);
      await until(async () => (await stored(target.id)).attachments.length === 1, 'added once the phone can read it');
      await context.close();
    },
    async 'closing while a recording that ended by itself is being stored keeps it once'() {
      const target = await note('One hour', 'x');
      const { context, page } = await open();
      await openNote(page, 'One hour');
      await page.locator('app-input .mobile-icon.attachment:visible').last().tap();
      await page.locator('.attach-menu[data-is-tooltip-open="true"]').getByText('Record voice').tap();
      await panel(page).waitFor();
      await at(page, 3_600_000);
      await page.evaluate(() => { window.testSlowRead = true; window.testPhone.end('limit'); });
      await panel(page).getByText('Saving…').waitFor();
      await back(page);
      const saved = await until(async () => { const value = await stored(target.id); return value.attachments.length && value; }, 'attached');
      assert.match(saved.attachments[0].originalName, /\(60m00s\)\.m4a$/);
      await page.waitForTimeout(3500);
      assert.equal((await stored(target.id)).attachments.length, 1, 'only once');
      assert.equal(await left(page), 0);
      await context.close();
    },
    async 'a crash loses nothing, in an existing or a brand new note'() {
      const target = await note('Crash', 'before');
      const { context, page } = await open();
      await openNote(page, 'Crash');
      await page.locator('app-input .mobile-icon.attachment:visible').last().tap();
      await page.locator('.attach-menu[data-is-tooltip-open="true"]').getByText('Record voice').tap();
      await panel(page).waitFor();
      await page.reload({ waitUntil: 'domcontentloaded' });
      await until(async () => (await stored(target.id)).attachments.length === 1, 'recovered into its note');
      await until(async () => await left(page) === 0, 'once');
      await page.locator('app-input app-audio-player:visible').waitFor(); // Kept reopens the note
      const count = async () => { const list = await api('/notes'); return (list.notes || list).filter(item => !item.noteTitle && !item.noteBody).length; };
      const had = await count();
      await page.locator('.snackbar-container').getByText('Kept recovered an unsaved recording').waitFor();
      await page.evaluate(() => document.querySelectorAll('.snackbar-container').forEach(el => el.remove()));
      await back(page);
      await page.waitForTimeout(600);
      await compose(page);
      await page.getByRole('button', { name: 'Voice', exact: true }).tap();
      await panel(page).waitFor();
      await page.reload({ waitUntil: 'domcontentloaded' });
      await until(async () => await count() === had + 1, 'recovered into a new note');
      await until(async () => await left(page) === 0, 'once');
      // Someone else's recording stays where it is.
      await page.evaluate(() => localStorage.setItem('test_recordings', JSON.stringify([{ recordingId: 'other', reference: JSON.stringify({ partition: 'someone-else', noteSyncId: 'x' }), startedAt: 1, durationMs: 1, size: 10 }])));
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.waitForTimeout(2500);
      assert.equal(await left(page), 1);
      assert.equal(await count(), had + 1);
      await context.close();
    },
    async 'a recording that could not be stored is kept and tried again'() {
      const target = await note('Try again', 'x');
      const { context, page } = await open();
      await openNote(page, 'Try again');
      await page.evaluate(() => { window.testReadFails = true; });
      await page.locator('app-input .mobile-icon.attachment:visible').last().tap();
      await page.locator('.attach-menu[data-is-tooltip-open="true"]').getByText('Record voice').tap();
      await panel(page).waitFor();
      await panel(page).getByRole('button', { name: 'Stop and save' }).tap();
      await panel(page).waitFor({ state: 'detached' });
      await page.waitForTimeout(800);
      assert.equal(await left(page), 1, 'the phone still has it');
      await page.evaluate(() => { window.testReadFails = false; });
      await back(page);
      await until(async () => (await stored(target.id)).attachments.length === 1, 'stored when it can be');
      await until(async () => await left(page) === 0, 'then dropped');
      await context.close();
    },
    async 'an encrypted note seals its recording'() {
      const target = await note('Secret', 'private');
      const { context, page } = await open();
      page.passcode = 'fixture-passcode-91';
      await openNote(page, 'Secret');
      await page.locator('app-input .mobile-icon.more:visible').last().tap();
      await page.locator('.moreMenu[data-is-tooltip-open="true"]').getByText('Lock note', { exact: true }).tap();
      await until(async () => (await stored(target.id)).locked, 'locked');
      await page.waitForTimeout(500);
      await page.locator('app-input .mobile-icon.attachment:visible').last().tap();
      await page.locator('.attach-menu[data-is-tooltip-open="true"]').getByText('Record voice').tap();
      await panel(page).waitFor();
      await say(page, 'a private thought');
      await at(page, 4000);
      await panel(page).getByRole('button', { name: 'Stop and save' }).tap();
      const saved = await until(async () => { const value = await stored(target.id); return value.attachments.length === 1 && value; }, 'attached');
      assert.equal(saved.attachments[0].originalName, 'encrypted.keptenc');
      assert.doesNotMatch(JSON.stringify(saved), /private thought|Voice note/, 'neither the words nor the name reach the server');
      await page.locator('app-input app-audio-player:visible').getByText('0:00 / 0:04').waitFor();
      await context.close();
    },
    async 'what each phone and server can do'() {
      const dark = await open({ transcription: 'unavailable', dark: true });
      await compose(dark.page);
      await dark.page.getByRole('button', { name: 'Voice', exact: true }).tap();
      await panel(dark.page).getByText('This phone can’t transcribe speech, so only audio is saved.').waitFor();
      await at(dark.page, 134_000);
      await shot(dark.page, '6-no-transcription');
      await at(dark.page, 3_480_500);
      await panel(dark.page).getByText('2 minutes left. The recording will stop and save at one hour.').waitFor();
      await shot(dark.page, '7-limit');
      await at(dark.page, 3_560_000);
      await panel(dark.page).getByText('1 minute left.').waitFor();
      await panel(dark.page).getByRole('button', { name: 'Pause' }).tap();
      await panel(dark.page).getByText('Paused').waitFor();
      await panel(dark.page).getByRole('button', { name: 'Resume' }).tap();
      await panel(dark.page).getByRole('button', { name: 'Discard' }).tap();
      await panel(dark.page).waitFor({ state: 'detached' });
      await dark.page.evaluate(() => { window.testMicrophone = false; });
      await dark.page.getByRole('button', { name: 'Voice', exact: true }).tap();
      await dark.page.getByText('Allow Kept to use the microphone').waitFor();
      assert.equal(await panel(dark.page).count(), 0);
      await dark.context.close();
      const old = await open({ before: context => context.route('**/api/client/capabilities', route => route.fulfill({ json: { serverVersion: '1.9.12' } })) });
      await compose(old.page);
      await old.page.waitForTimeout(500);
      assert.equal(await old.page.getByRole('button', { name: 'Voice', exact: true }).count(), 0, 'not with a server that refuses audio');
      await old.context.close();
      const web = await open({ app: false });
      await compose(web.page);
      await web.page.waitForTimeout(500);
      assert.equal(await web.page.getByRole('button', { name: 'Voice', exact: true }).count(), 0, 'not in a browser');
      await web.context.close();
    },
    async 'notes on this device only'() {
      const context = await chrome.newContext({ viewport: { width: 390, height: 780 }, hasTouch: true, isMobile: true, serviceWorkers: 'block' });
      await context.addInitScript(phone, { m4a, transcription: 'available' });
      const page = await context.newPage();
      page.setDefaultTimeout(8000);
      page.on('pageerror', error => errors.push(error.message));
      await page.goto(fixture.origin, { waitUntil: 'domcontentloaded' });
      await page.getByText('Use on this device').click();
      await page.locator('app-notes [data-note-id]').first().waitFor();
      await compose(page);
      await page.getByRole('button', { name: 'Voice', exact: true }).tap();
      await panel(page).waitFor();
      for (let i = 0; i < 24; i++) await say(page, `Kept here, sentence number ${i + 1} of a longer talk.`);
      await at(page, 65_000);
      const [last, top] = await Promise.all([body(page).locator('> div').last().boundingBox(), panel(page).boundingBox()]);
      assert.ok(last.y + last.height <= top.y && last.y + last.height > top.y - 90, 'the newest words stay in view, above the panel');
      assert.ok(await body(page).locator('> div').filter({ hasText: 'sentence' }).count() > 1, 'a long talk is split into paragraphs');
      await shot(page, '12-long');
      await panel(page).getByRole('button', { name: 'Stop and save' }).tap();
      await page.locator('app-input app-audio-player:visible').getByText('0:00 / 1:05').waitFor();
      await until(async () => await left(page) === 0, 'stored on the device');
      await context.close();
    },
    async 'no scrollbar pushes the panel off centre'() {
      // Android's scrollbar takes up width. Headless Chromium hides scrollbars unless told not to.
      const browser = await chromium.launch({ headless: true, ignoreDefaultArgs: ['--hide-scrollbars'] });
      browsers.push(browser);
      await note('Long note', '<div>line</div>'.repeat(80));
      const context = await browser.newContext({ viewport: { width: 390, height: 780 }, hasTouch: true, serviceWorkers: 'block' });
      const { page } = await open({ context });
      await openNote(page, 'Long note');
      const scroller = page.locator('app-input .note-main:visible').last();
      const track = () => scroller.evaluate(el => el.offsetWidth - el.clientWidth);
      assert.equal(await track(), 0, 'nor while editing');
      await page.locator('app-input .mobile-icon.attachment:visible').last().tap();
      await page.locator('.attach-menu[data-is-tooltip-open="true"]').getByText('Record voice').tap();
      await panel(page).waitFor();
      assert.equal(await track(), 0);
      const [box, stop] = await Promise.all([panel(page).boundingBox(), panel(page).locator('.voice-stop').boundingBox()]);
      // On some computers the page also keeps room for its own scrollbar; the phone apps turn that off.
      const width = await page.evaluate(() => document.documentElement.offsetWidth);
      assert.ok(Math.abs(box.width - width) < 1, `the panel is full width (${box.width} of ${width})`);
      assert.ok(Math.abs(stop.x + stop.width / 2 - width / 2) < 1, `Stop is centred (${stop.x + stop.width / 2})`);
      const from = await scroller.evaluate(el => { el.scrollTop = 0; return el.scrollTop; });
      await scroller.hover({ position: { x: 100, y: 200 } });
      await page.mouse.wheel(0, 300);
      await until(async () => await scroller.evaluate(el => el.scrollTop) > from, 'the note still scrolls');
      await shot(page, '13-no-scrollbar');
      await context.close();
    },
    async 'a recording stays just above the toolbar until the text pushes it down'() {
      const target = await note('Short', 'A few words');
      const form = new FormData();
      form.append('file', new Blob([Buffer.from(m4a, 'base64')], { type: 'audio/mp4' }), 'Voice note.m4a');
      await api(`/notes/${target.id}/attachments`, form);
      const { context, page } = await open();
      // The phone apps keep room for their fixed toolbar inside the text and under the labels.
      await page.addStyleTag({ content: '.mobile-compose-mode .note-main .note-container:not(.has-checklist) .note-body{padding-bottom:86px!important}.mobile-compose-mode .labels-container{margin-bottom:82px!important}' });
      await page.locator(`app-notes .note-container[data-note-id="${target.id}"] .title`).tap();
      const player = page.locator('app-input app-audio-player:visible');
      await player.waitFor();
      const gap = async () => {
        const [box, bar] = [await player.boundingBox(), await page.locator('app-input .mobile-bottom-bar:visible').last().boundingBox()];
        return bar.y - box.y - box.height;
      };
      for (const [width, height] of [[402, 874], [375, 667], [411, 914], [360, 640]]) {
        await page.setViewportSize({ width, height });
        await page.waitForTimeout(200);
        assert.ok(await gap() >= 8 && await gap() <= 24, `${width}x${height}: ${await gap()} between the player and the toolbar`);
      }
      const main = page.locator('.modal-container app-input .note-main');
      assert.equal(await main.evaluate(el => getComputedStyle(el).scrollbarWidth), 'none', 'no scrollbar on a phone');
      // The space above it is the note's text.
      const box = await player.boundingBox();
      await page.touchscreen.tap(180, box.y - 60);
      await page.keyboard.press('ControlOrMeta+End');
      await page.keyboard.type(' and more');
      for (let line = 0; line < 30; line++) await page.keyboard.press('Enter');
      await page.keyboard.type('the end');
      assert.ok(await main.evaluate(el => el.scrollHeight - el.clientHeight) > 100, 'a long text scrolls');
      await main.evaluate(el => { el.scrollTop = el.scrollHeight; });
      const [end, after] = [await body(page).evaluate(el => el.getBoundingClientRect().bottom), await player.boundingBox()];
      assert.ok(after.y >= end, 'the text pushes the player down');
      await until(async () => /A few words and more/.test((await stored(target.id)).noteBody), 'the text is saved');
      await context.close();
    },
    async 'recordings and audio files play on a computer'() {
      const target = await note('Listen', 'to this');
      for (const [bytes, type, name] of [[Buffer.from(m4a, 'base64'), 'audio/mp4', 'Voice note 2026-12-29 09.05.07 (0m04s).m4a'], [wav, 'audio/wav', 'interview.wav']]) {
        const form = new FormData();
        form.append('file', new Blob([bytes], { type }), name);
        await api(`/notes/${target.id}/attachments`, form);
      }
      const safari = await webkit.launch({ headless: true });
      browsers.push(safari);
      const page = await (await safari.newContext({ viewport: { width: 1200, height: 900 }, serviceWorkers: 'block' })).newPage();
      page.setDefaultTimeout(8000);
      if (process.env.DEBUG) page.on('console', message => console.log('     console:', message.text()));
      page.on('pageerror', error => errors.push(error.message));
      await page.goto(fixture.origin, { waitUntil: 'domcontentloaded' });
      await page.getByLabel('Username', { exact: true }).fill(owner.username);
      await page.getByLabel('Password', { exact: true }).fill(password);
      await page.getByRole('button', { name: 'Sign in', exact: true }).click();
      const card = page.locator(`app-notes .note-container[data-note-id="${target.id}"]`);
      await card.locator('app-audio-player').first().waitFor();
      const playing = players => players.evaluateAll(items => items.map(item => item.querySelector('.audio-play').getAttribute('aria-label')));
      const cards = card.locator('app-audio-player');
      const interview = cards.filter({ hasText: 'interview.wav' });
      await interview.getByRole('button', { name: 'Play' }).click();
      await until(async () => (await playing(interview))[0] === 'Pause', 'it plays');
      // Notes arriving or changing meanwhile must not stop it.
      await interview.evaluate(player => { player.dataset.same = '1'; });
      await note('Arrived while listening', 'x');
      await page.locator('app-notes').getByText('Arrived while listening').waitFor();
      await api(`/notes/${target.id}`, { ...(await stored(target.id)), noteBody: 'to this, edited' }, 'PATCH').catch(() => api(`/notes/${target.id}`, { noteBody: 'to this, edited' }, 'PUT'));
      await card.getByText('to this, edited').waitFor();
      await page.waitForTimeout(800);
      assert.equal(await interview.getAttribute('data-same'), '1', 'the same player');
      assert.equal((await playing(interview))[0], 'Pause', 'still playing');
      await interview.getByRole('button', { name: 'Pause' }).click();
      await cards.nth(0).getByRole('button', { name: 'Play' }).click();
      await until(async () => (await playing(cards))[0] === 'Pause', 'the first plays');
      await cards.nth(1).getByRole('button', { name: 'Play' }).click();
      await until(async () => (await playing(cards)).join() === 'Play,Pause', 'starting another pauses it');
      assert.equal(await page.locator('.modal-container:visible app-input').count(), 0, 'playing does not open the note');
      await shot(page, '9-computer-overview');
      await card.locator('.title').click();
      const players = page.locator('app-input app-audio-player:visible');
      await players.first().waitFor();
      const recording = players.filter({ hasNotText: 'interview.wav' });
      await recording.getByRole('button', { name: 'Play' }).click();
      await until(async () => /0:0[1-4] \/ 0:04/.test(await recording.innerText()), 'the time moves');
      await recording.getByRole('slider').evaluate(input => { input.value = '3'; input.dispatchEvent(new Event('input', { bubbles: true })); });
      await until(async () => /0:0[34] \/|0:00 \//.test(await recording.innerText()), 'it can be moved');
      await recording.getByRole('button', { name: 'More' }).click();
      await shot(page, '10-computer-note');
      await recording.getByRole('menuitem', { name: 'Delete' }).click();
      await until(async () => (await stored(target.id)).attachments.length === 1, 'deleted');
      assert.match((await stored(target.id)).noteBody, /to this/, 'the words stay');
    }
  };
  const only = process.argv[2];
  const run = Object.entries(scenarios).filter(([name]) => !only || name.includes(only));
  // The first one looks for the newest note, so it runs before the others.
  let failed = 0;
  const attempt = async ([name, scenario]) => {
    try { await scenario(); console.log(`ok   ${name}`); }
    catch (error) { failed++; if (process.env.SHOTS) for (const [i, page] of browsers.flatMap(browser => browser.contexts()).flatMap(context => context.pages()).entries()) await page.screenshot({ path: `${process.env.SHOTS}/fail-${name.slice(0, 12)}-${i}.png` }).catch(() => {}); console.log(`FAIL ${name}\n     ${String(error.message).slice(0, 700)}`); }
  };
  if (run.length) await attempt(run.shift());
  await Promise.all([0, 1, 2].map(async () => { while (run.length) await attempt(run.shift()); }));
  assert.deepEqual(errors, []);
  assert.equal(failed, 0, `${failed} voice note checks failed`);
} finally {
  await Promise.all(browsers.map(browser => browser.close()));
  await (fixture.close || fixture.stop).call(fixture);
}
