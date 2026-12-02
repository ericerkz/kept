// node --test server/checklist-sync.test.js
// #208: checklist items added elsewhere must survive an app saving from an
// older copy, and integrations change one item at a time on the server.
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { startFixture } = require('../test-support/session-fixture.cjs');

async function setup(t) {
  const fixture = await startFixture();
  t.after(() => fixture.close());
  const call = async (path, { body, method = body ? 'POST' : 'GET', token, expected } = {}) => {
    const response = await fetch(fixture.origin + '/api' + path, { method,
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const result = response.status === 204 ? null : await response.json();
    if (expected !== undefined) assert.equal(response.status, expected, JSON.stringify(result));
    else assert.ok(response.ok, `${method} ${path}: ${response.status} ${JSON.stringify(result)}`);
    return result;
  };
  const owner = { username: 'shopper', password: 'shopper-test-password' };
  const friend = { username: 'partner', password: 'partner-test-password' };
  await call('/setup/admin', { body: owner });
  const ownerToken = (await call('/auth/login', { body: owner })).token;
  const friendUser = await call('/users', { body: friend, token: ownerToken });
  const friendToken = (await call('/auth/login', { body: friend })).token;
  const row = (id, data, done = false) => ({ id, data, done, indentLevel: 0 });
  const note = await call('/notes', { token: ownerToken, body: { noteTitle: 'Shopping', noteBody: '', isCbox: true, labels: [], images: [],
    checkBoxes: [row(1, 'Milk'), row(2, 'Bread')] } });
  let counter = 0;
  // An app's save over the sync protocol, as offline-sync.service sends it.
  const save = (token, current, checkBoxes, { base, physicalMs = Date.now(), title } = {}) => {
    const operationId = `app-${++counter}`;
    return call('/sync/mutations', { token, body: { protocolVersion: 2, responseMode: 'ack', mutations: [{
      operationId, type: 'note.upsert', syncId: current.syncId,
      payload: { ...current, ...(title ? { noteTitle: title } : {}), checkBoxes },
      lww: { physicalMs, logical: 0, deviceId: `phone-${counter}`, operationId },
      ...(base ? { baseCheckBoxes: base } : {}) }] } });
  };
  const get = (token = ownerToken) => call(`/notes/${note.id}`, { token });
  return { fixture, call, ownerToken, friendToken, friendUser, note, row, save, get };
}

test('the #208 case: an item an integration added survives a phone saving from an older copy', async t => {
  const { call, ownerToken, note, row, save, get } = await setup(t);
  const phoneCopy = await get(); // the phone has Milk and Bread
  // The bridge appends Banana the old way: read, append, write the whole list back.
  const bridgeRead = await get();
  await call(`/notes/${note.id}`, { method: 'PATCH', token: ownerToken, body: { checkBoxes: [...bridgeRead.checkBoxes, row(3, 'Banana')] } });
  // Two seconds later the phone ticks Milk, from its copy without Banana.
  const result = await save(ownerToken, phoneCopy, [row(1, 'Milk', true), row(2, 'Bread')], { base: phoneCopy.checkBoxes });
  assert.equal(result.results[0].ok, true);
  const after = await get();
  assert.deepEqual(after.checkBoxes.map(item => [item.data, item.done]), [['Milk', true], ['Bread', false], ['Banana', false]]);
});

test('an app without the update still replaces the whole list (unchanged behaviour for old apps)', async t => {
  const { call, ownerToken, note, row, save, get } = await setup(t);
  const phoneCopy = await get();
  await call(`/notes/${note.id}`, { method: 'PATCH', token: ownerToken, body: { checkBoxes: [...phoneCopy.checkBoxes, row(3, 'Banana')] } });
  await save(ownerToken, phoneCopy, [row(1, 'Milk', true), row(2, 'Bread')]);
  assert.deepEqual((await get()).checkBoxes.map(item => item.data), ['Milk', 'Bread']);
});

test('a save older than the stored note still applies its checklist changes, but nothing else', async t => {
  const { call, ownerToken, note, row, save, get } = await setup(t);
  const offlineCopy = await get();
  const before = Date.now() - 60_000; // edited offline a minute ago
  await call(`/notes/${note.id}`, { method: 'PATCH', token: ownerToken, body: { checkBoxes: [...offlineCopy.checkBoxes, row(3, 'Banana')] } });
  const result = await save(ownerToken, offlineCopy, [row(1, 'Milk'), row(4, 'Eggs')],
    { base: offlineCopy.checkBoxes, physicalMs: before, title: 'Offline title' });
  assert.equal(result.results[0].ok, true);
  assert.equal(result.results[0].skipped, undefined, 'not skipped any more');
  const after = await get();
  assert.deepEqual(after.checkBoxes.map(item => item.data), ['Milk', 'Eggs', 'Banana'], 'Eggs added, Bread removed, Banana kept');
  assert.equal(after.noteTitle, 'Shopping', 'the rest of an older save still loses');
  const again = await save(ownerToken, offlineCopy, [row(1, 'Milk'), row(2, 'Bread')], { base: offlineCopy.checkBoxes, physicalMs: before - 1000 });
  assert.equal(again.results[0].skipped, true, 'an older save with no checklist change is skipped as before');
});

test('two people adding at once, both with "highest + 1", keep both items', async t => {
  const { ownerToken, friendToken, call, note, friendUser, row, save, get } = await setup(t);
  await call(`/notes/${note.id}/collaborators`, { method: 'PUT', token: ownerToken, body: { userIds: [friendUser.id] } });
  const mine = await get(), theirs = await get(friendToken);
  await save(ownerToken, mine, [...mine.checkBoxes, row(3, 'Apples')], { base: mine.checkBoxes });
  await save(friendToken, theirs, [...theirs.checkBoxes, row(3, 'Pears')], { base: theirs.checkBoxes });
  const after = await get();
  assert.deepEqual(after.checkBoxes.map(item => item.data).sort(), ['Apples', 'Bread', 'Milk', 'Pears']);
  assert.equal(new Set(after.checkBoxes.map(item => item.id)).size, 4);
});

test('checklist item endpoints change one item against the stored note', async t => {
  const { call, ownerToken, friendToken, friendUser, fixture, note, get } = await setup(t);
  const path = `/notes/${note.id}/checklist-items`;
  const added = await call(path, { token: ownerToken, body: { text: 'Cheese & crackers' }, expected: 201 });
  assert.ok(added.item.id >= 2 ** 40, 'a random item ID');
  assert.equal(added.item.data, 'Cheese &amp; crackers');
  assert.deepEqual(added.note.checkBoxes.map(item => item.data), ['Milk', 'Bread', 'Cheese &amp; crackers']);
  const ticked = await call(`${path}/${added.item.id}`, { method: 'PATCH', token: ownerToken, body: { done: true } });
  assert.equal(ticked.item.done, true);
  const moved = await call(`${path}/${added.item.id}`, { method: 'PATCH', token: ownerToken, body: { beforeItemId: 1 } });
  assert.deepEqual(moved.note.checkBoxes.map(item => item.id)[0], added.item.id);
  await call(`${path}/2`, { method: 'DELETE', token: ownerToken });
  assert.deepEqual((await get()).checkBoxes.map(item => item.data), ['Cheese &amp; crackers', 'Milk']);
  // Each change is a normal server edit that apps pick up through sync.
  const stored = (await fixture.sql('SELECT lwwDeviceId FROM notes WHERE id = ?', [note.id]))[0];
  assert.equal(stored.lwwDeviceId, 'server');
  // Errors.
  await call(`${path}/999`, { method: 'PATCH', token: ownerToken, body: { done: true }, expected: 404 });
  await call(path, { token: ownerToken, body: { text: '  ' }, expected: 400 });
  await call(path, { token: friendToken, body: { text: 'Not shared' }, expected: 404 });
  await call(`/notes/${note.id}/collaborators`, { method: 'PUT', token: ownerToken, body: { userIds: [friendUser.id] } });
  await call(path, { token: friendToken, body: { text: 'From my partner' }, expected: 201 });
  await fixture.sql("UPDATE notes SET locked = 1, lockHash = 'e2e:v1' WHERE id = ?", [note.id]);
  await call(path, { token: ownerToken, body: { text: 'Encrypted' }, expected: 409 });
});

test('a new list added through the endpoint gets its place in the body', async t => {
  const { call, ownerToken, note } = await setup(t);
  const result = await call(`/notes/${note.id}/checklist-items`, { token: ownerToken, body: { text: 'Tent', listId: 'camping' }, expected: 201 });
  assert.equal(result.item.listId, 'camping');
  assert.match(result.note.noteBody, /kept-checklist-anchor"><\/div><div class="kept-checklist-anchor kept-list-camping"/);
  await call(`/notes/${note.id}/checklist-items`, { token: ownerToken, body: { text: 'Which list?' }, expected: 400 });
});
