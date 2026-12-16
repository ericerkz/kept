const { test } = require('node:test');
const assert = require('node:assert/strict');
const { startFixture } = require('../test-support/session-fixture.cjs');
const { isLegacyDefaultColour } = require('./note-colour');

test('only white and the old theme backgrounds count as legacy Default colours', () => {
  for (const colour of ['#FFFFFF', '#fff', 'white', 'rgb(255, 255, 255)', 'rgb(248, 249, 250)', 'rgb(32, 33, 36)', '#202124'])
    assert.equal(isLegacyDefaultColour(colour), true, colour);
  for (const colour of ['', '#e2e8ed', 'rgb(226, 232, 237)', '#fff8b8', 'rgb(255, 255, 254)', null, undefined])
    assert.equal(isLegacyDefaultColour(colour), false, String(colour));
});

test('legacy white and theme colours become Default, on devices too, and are not saved again (#235)', async () => {
  const fixture = await startFixture();
  let token;
  const credentials = { username: 'owner', displayName: 'Owner', password: 'test-password-123' };
  async function request(path, body, method = body ? 'POST' : 'GET', status = 200) {
    const response = await fetch(fixture.origin + '/api' + path, { method,
      headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined
    });
    assert.equal(response.status, status, await response.clone().text());
    return response.json();
  }
  const stamp = (operationId, offset = 0) => ({ physicalMs: Date.now() + 1000 + offset, logical: 0, deviceId: 'colour-test', operationId });
  try {
    await request('/setup/admin', credentials, 'POST', 201);
    token = (await request('/auth/login', credentials)).token;

    // New saves of a legacy colour are stored as Default.
    const posted = await request('/notes', { noteTitle: 'Posted white', bgColor: 'rgb(255, 255, 255)' }, 'POST', 201);
    assert.equal((await request(`/notes/${posted.id}`)).bgColor, '');
    const synced = await request('/sync/mutations', { protocolVersion: 2, mutations: [{ type: 'note.upsert', syncId: 'note-legacy-sync',
      operationId: 'legacy-sync', payload: { noteTitle: 'Synced white', noteBody: '', bgColor: '#FFFFFF' }, lww: stamp('legacy-sync') }] });
    assert.equal(synced.results[0].ok, true, JSON.stringify(synced.results[0]));
    const syncedNote = (await request('/sync/bootstrap?protocolVersion=2')).notes.find(note => note.syncId === 'note-legacy-sync');
    assert.equal(syncedNote.bgColor, '');
    assert.equal((await request('/users/me/preferences', { defaultNoteColor: '#FFFFFF' }, 'PATCH')).defaultNoteColor, '');
    const preference = await request('/sync/mutations', { protocolVersion: 2, mutations: [{ type: 'preferences.patch', syncId: 'account-preferences',
      operationId: 'legacy-preference', payload: { defaultNoteColor: '#202124' }, lww: stamp('legacy-preference', 1) }] });
    assert.equal(preference.results[0].ok, true);
    assert.equal((await request('/users/me/preferences')).defaultNoteColor, '');

    // Notes an older version saved with those colours are fixed once at startup.
    const white = await request('/notes', { noteTitle: 'Old white' }, 'POST', 201);
    const dark = await request('/notes', { noteTitle: 'Old dark' }, 'POST', 201);
    const grey = await request('/notes', { noteTitle: 'Old light grey' }, 'POST', 201);
    const chosen = await request('/notes', { noteTitle: 'Chosen mist', bgColor: '#e2e8ed' }, 'POST', 201);
    await fixture.sql('UPDATE notes SET bgColor = ? WHERE id = ?', ['rgb(255, 255, 255)', white.id]);
    await fixture.sql('UPDATE notes SET bgColor = ? WHERE id = ?', ['rgb(32, 33, 36)', dark.id]);
    await fixture.sql('UPDATE notes SET bgColor = ? WHERE id = ?', ['#f8f9fa', grey.id]);
    await fixture.sql("UPDATE users SET defaultNoteColor = '#ffffff'");
    await fixture.sql("DELETE FROM app_settings WHERE key = 'legacyDefaultColoursCleared'");
    const before = await fixture.sql('SELECT id, updatedAt FROM notes WHERE id IN (?, ?, ?)', [white.id, dark.id, grey.id]);
    const { cursor } = await request('/sync/changes?protocolVersion=2&cursor=0&limit=1');

    await fixture.restart();
    for (const note of [white, dark, grey]) assert.equal((await request(`/notes/${note.id}`)).bgColor, '', `note ${note.id}`);
    assert.equal((await request(`/notes/${chosen.id}`)).bgColor, '#e2e8ed');
    assert.equal((await request('/users/me/preferences')).defaultNoteColor, '');
    assert.deepEqual(await fixture.sql('SELECT id, updatedAt FROM notes WHERE id IN (?, ?, ?)', [white.id, dark.id, grey.id]), before);
    // Devices hear about it through the changes feed.
    const changes = (await request(`/sync/changes?protocolVersion=2&cursor=${cursor}`)).changes;
    for (const note of [white, dark, grey]) {
      const change = changes.find(item => item.resourceType === 'note' && item.payload?.id === note.id);
      assert.ok(change, `change for note ${note.id}`);
      assert.equal(change.payload.bgColor, '');
    }
    for (const change of changes.filter(item => item.payload?.id === chosen.id)) assert.equal(change.payload.bgColor, '#e2e8ed');

    // It runs only once.
    await fixture.sql('UPDATE notes SET bgColor = ? WHERE id = ?', ['rgb(255, 255, 255)', white.id]);
    await fixture.restart();
    assert.equal((await fixture.sql('SELECT bgColor FROM notes WHERE id = ?', [white.id]))[0].bgColor, 'rgb(255, 255, 255)');
  } finally { await fixture.close(); }
});
