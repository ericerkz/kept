const test = require('node:test');
const assert = require('node:assert/strict');
const { startFixture } = require('../test-support/session-fixture.cjs');

// Smart Capture saves its reminders on the server. They used to have no sync
// id and record no sync change, so the Android and iOS apps, which show their
// synced copy, never received them: a location reminder looked right in the
// preview, then its note arrived without it.
async function setup() {
  const fixture = await startFixture();
  const credentials = { username: 'owner', password: 'smart-capture-reminder-sync-password' };
  await fetch(fixture.origin + '/api/setup/admin', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(credentials) });
  const token = (await (await fetch(fixture.origin + '/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(credentials) })).json()).token;
  const api = async (path, body, method = body === undefined ? 'GET' : 'POST', status = 200) => {
    const response = await fetch(fixture.origin + '/api' + path, { method,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    assert.equal(response.status, status, `${method} ${path}: ${await response.clone().text()}`);
    return response.json();
  };
  await api('/users/me/mark-demo-notes-created', {});
  return { fixture, api };
}

// The plan the Android app sends for "remind me when I get to Metro to buy milk".
function locationPlan(title) {
  return { summary: `Reminder: ${title}`, confidence: 'high', requiresConfirmation: true, unresolvedQuestions: [], actions: [
    { type: 'create_text_note', title, text: title },
    { type: 'set_reminder', title, text: title, targetNoteHint: title, timezone: 'America/Toronto', intent: 'new', createNoteIfMissing: true,
      locationPhrase: 'Metro', locationTrigger: 'arrive', locationName: 'Metro, 444 Yonge St', latitude: 43.6596, longitude: -79.383, radiusMeters: 150 }] };
}

test('a Smart Capture location reminder reaches the phone apps through sync', { timeout: 30_000 }, async () => {
  const { fixture, api } = await setup();
  try {
    const { cursor } = await api('/sync/changes?protocolVersion=2');
    const run = async title => api('/ai/action-plan/execute', { transcript: `remind me when I get to Metro to ${title}`,
      actionPlan: locationPlan(title), executeOptions: { confirmed: true } });
    const first = await run('buy milk');
    assert.equal(first.ok, true, JSON.stringify(first));
    // Each gets a sync id of its own.
    const second = await run('buy eggs');
    assert.equal(second.ok, true, JSON.stringify(second));

    const reminders = await api('/reminders');
    assert.equal(reminders.length, 2);
    for (const reminder of reminders) {
      assert.match(reminder.syncId, /^reminder-/);
      assert.ok(Number(reminder.lwwPhysicalMs) > 0, 'stamped for sync');
    }
    const { changes } = await api(`/sync/changes?protocolVersion=2&cursor=${cursor}`);
    const synced = changes.filter(change => change.resourceType === 'reminder' && change.operation === 'upsert');
    assert.deepEqual(synced.map(change => change.resourceSyncId).sort(), reminders.map(reminder => reminder.syncId).sort());
    for (const change of synced) {
      assert.deepEqual([change.payload.locationName, change.payload.latitude, change.payload.longitude, change.payload.locationTrigger],
        ['Metro, 444 Yonge St', 43.6596, -79.383, 'arrive']);
    }
  } finally { await fixture.close(); }
});

test('reminders saved without a sync id are sent to the phone apps after an update', { timeout: 30_000 }, async () => {
  const { fixture, api } = await setup();
  try {
    const result = await api('/ai/action-plan/execute', { transcript: 'remind me when I get to Metro to buy milk',
      actionPlan: locationPlan('buy milk'), executeOptions: { confirmed: true } });
    assert.equal(result.ok, true);
    // As the old code saved it: no sync id, no stamp, and no change in the sync log.
    await fixture.sql("UPDATE reminders SET syncId = '', lwwPhysicalMs = 0, lwwOperationId = ''");
    await fixture.sql("DELETE FROM sync_changes WHERE resourceType = 'reminder'");
    const { cursor } = await api('/sync/changes?protocolVersion=2');
    await fixture.restart();
    const [reminder] = await api('/reminders');
    assert.match(reminder.syncId, /^reminder-/);
    const { changes } = await api(`/sync/changes?protocolVersion=2&cursor=${cursor}`);
    const synced = changes.find(change => change.resourceType === 'reminder' && change.resourceSyncId === reminder.syncId);
    assert.ok(synced, 'the repaired reminder is in the sync log');
    assert.equal(synced.payload.locationName, 'Metro, 444 Yonge St');
  } finally { await fixture.close(); }
});
