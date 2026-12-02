// node --test server/note-view-state.test.js
// #211: collapsing a checklist's Completed section is saved for the person who
// did it, through sync, without counting as an edit of the note.
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { startFixture } = require('../test-support/session-fixture.cjs');

test('the Completed section stays collapsed for that user only, and the note is not edited', async t => {
  const fixture = await startFixture();
  t.after(() => fixture.close());
  const call = async (path, { body, method = body ? 'POST' : 'GET', token } = {}) => {
    const response = await fetch(fixture.origin + '/api' + path, { method,
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const result = await response.json().catch(() => null);
    assert.ok(response.ok, `${method} ${path}: ${response.status} ${JSON.stringify(result)}`);
    return result;
  };
  const owner = { username: 'owner', password: 'owner-test-password' }, friend = { username: 'friend', password: 'friend-test-password' };
  await call('/setup/admin', { body: owner });
  const ownerToken = (await call('/auth/login', { body: owner })).token;
  const friendUser = await call('/users', { token: ownerToken, body: friend });
  const friendToken = (await call('/auth/login', { body: friend })).token;
  const note = await call('/notes', { token: ownerToken, body: { noteTitle: 'Groceries', noteBody: '', isCbox: true, labels: [], images: [],
    checkBoxes: [{ id: 1, data: 'Milk', done: false, indentLevel: 0 }, { id: 2, data: 'Bread', done: true, indentLevel: 0 }] } });
  await call(`/notes/${note.id}/collaborators`, { method: 'PUT', token: ownerToken, body: { userIds: [friendUser.id] } });
  const before = await call(`/notes/${note.id}`, { token: ownerToken });

  const result = await call('/sync/mutations', { token: ownerToken, body: { protocolVersion: 2, responseMode: 'ack', mutations: [{
    operationId: 'collapse-1', type: 'note.view-state', syncId: note.syncId,
    payload: { syncId: note.syncId, completedChecklistCollapsed: true },
    lww: { physicalMs: Date.now(), logical: 0, deviceId: 'phone', operationId: 'collapse-1' } }] } });
  assert.equal(result.results[0].ok, true);

  const mine = await call(`/notes/${note.id}`, { token: ownerToken });
  const theirs = await call(`/notes/${note.id}`, { token: friendToken });
  assert.equal(mine.completedChecklistCollapsed, true);
  assert.equal(theirs.completedChecklistCollapsed, false, 'each person keeps their own view');
  for (const field of ['updatedAt', 'lwwPhysicalMs', 'lwwDeviceId', 'noteTitle']) assert.equal(mine[field], before[field], `${field} unchanged`);
});
