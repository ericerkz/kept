const { test } = require('node:test');
const assert = require('node:assert/strict');
const { startFixture } = require('../test-support/session-fixture.cjs');

// 24-hour time and moving completed checklist items are saved on the account,
// through the preferences route and through sync, with the old device defaults.
test('24-hour time and completed-item placement are account preferences', async () => {
  const fixture = await startFixture();
  let token, counter = 0;
  async function request(route, body, method = body ? 'POST' : 'GET', status = 200) {
    const response = await fetch(fixture.origin + '/api' + route, { method,
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: body ? JSON.stringify(body) : undefined });
    assert.equal(response.status, status, await response.clone().text());
    return response.json();
  }
  const send = async payload => (await request('/sync/mutations', { protocolVersion: 2, mutations: [{ type: 'preferences.patch',
    syncId: 'account-preferences', payload, operationId: `display-${++counter}`,
    lww: { physicalMs: Date.now() + counter, logical: counter, deviceId: 'display-test', operationId: `display-${counter}` } }] })).results[0];
  try {
    const credentials = { username: 'display-owner', password: 'display-preferences-password' };
    await request('/setup/admin', credentials, 'POST', 201);
    token = (await request('/auth/login', credentials)).token;
    const before = await request('/users/me/preferences');
    assert.equal(before.useTwentyFourHourTime, false);
    assert.equal(before.moveCompletedChecklistItemsToBottom, true);

    const changed = await request('/users/me/preferences', { useTwentyFourHourTime: true, moveCompletedChecklistItemsToBottom: false }, 'PATCH');
    assert.equal(changed.useTwentyFourHourTime, true);
    assert.equal(changed.moveCompletedChecklistItemsToBottom, false);
    await request('/users/me/preferences', { useTwentyFourHourTime: 'yes' }, 'PATCH', 400);
    const boot = await request('/sync/bootstrap?protocolVersion=2');
    assert.equal(boot.preferences[0].useTwentyFourHourTime, true, 'other devices get the change through sync');
    assert.equal(boot.preferences[0].moveCompletedChecklistItemsToBottom, false);

    const synced = await send({ moveCompletedChecklistItemsToBottom: true });
    assert.equal(synced.ok, true);
    assert.equal(synced.canonical.moveCompletedChecklistItemsToBottom, true);
    assert.equal(synced.canonical.useTwentyFourHourTime, true);
    assert.equal((await send({ useTwentyFourHourTime: 1 })).ok, false);
    await fixture.restart();
    const after = await request('/users/me/preferences');
    assert.equal(after.useTwentyFourHourTime, true);
    assert.equal(after.moveCompletedChecklistItemsToBottom, true);

    await request('/users', { username: 'another', password: 'another-display-password' }, 'POST', 201);
    token = (await request('/auth/login', { username: 'another', password: 'another-display-password' })).token;
    const other = await request('/users/me/preferences');
    assert.equal(other.useTwentyFourHourTime, false, 'each account has its own choice');
    assert.equal(other.moveCompletedChecklistItemsToBottom, true);
  } finally { await fixture.close(); }
});
