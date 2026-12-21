const { test } = require('node:test');
const assert = require('node:assert/strict');
const { startFixture } = require('../test-support/session-fixture.cjs');

// A note can be shared with someone as view only (#138): they see it, and can
// pin it or set their own reminder, but every way of changing it is refused.
test('view-only sharing: viewers can read and pin, every edit path refuses them, editors are unaffected', { timeout: 30_000 }, async () => {
  const fixture = await startFixture();
  let sequence = 0;
  const password = 'read-only-sharing-password';
  async function api(path, body, token, method = body === undefined ? 'GET' : 'POST', status = 200) {
    const response = await fetch(fixture.origin + '/api' + path, { method,
      headers: { ...(body instanceof FormData ? {} : { 'Content-Type': 'application/json' }), ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: body === undefined ? undefined : body instanceof FormData ? body : JSON.stringify(body) });
    assert.equal(response.status, status, `${method} ${path}: ${await response.clone().text()}`);
    return status === 204 ? null : response.json();
  }
  async function mutate(payload, token, { physicalMs = Date.now(), syncId } = {}) {
    const operationId = `read-only-${++sequence}`;
    const response = await api('/sync/mutations', { protocolVersion: 2, mutations: [{ type: 'note.upsert', syncId, payload,
      operationId, lww: { physicalMs, logical: sequence, deviceId: 'read-only-test', operationId } }] }, token);
    return response.results[0];
  }
  try {
    await api('/setup/admin', { username: 'owner', password }, undefined, 'POST', 201);
    const owner = (await api('/auth/login', { username: 'owner', password })).token;
    const people = {};
    for (const username of ['viewer', 'editor']) {
      const user = await api('/users', { username, displayName: username, password }, owner, 'POST', 201);
      people[username] = { ...user, token: (await api('/auth/login', { username, password })).token };
    }
    const { viewer, editor } = people;
    const note = await api('/notes', { noteTitle: 'Her list', noteBody: 'Hands off', isCbox: true, labels: [], images: [],
      checkBoxes: [{ id: 1, data: 'Milk', done: false }] }, owner, 'POST', 201);

    // New people can edit unless the owner says otherwise.
    let shared = await api(`/notes/${note.id}/collaborators`, { userIds: [viewer.id, editor.id], viewOnlyUserIds: [viewer.id] }, owner, 'PUT');
    assert.deepEqual(Object.fromEntries(shared.map(person => [person.username, person.access])), { viewer: 'view', editor: 'edit' });
    // An older app that doesn't send access leaves it as it was.
    shared = await api(`/notes/${note.id}/collaborators`, { userIds: [viewer.id, editor.id] }, owner, 'PUT');
    assert.equal(shared.find(person => person.username === 'viewer').access, 'view');

    const asViewer = await api(`/notes/${note.id}`, undefined, viewer.token);
    assert.equal(asViewer.viewOnly, true);
    assert.equal((await api(`/notes/${note.id}`, undefined, editor.token)).viewOnly, false);
    assert.equal((await api(`/notes/${note.id}`, undefined, owner)).viewOnly, false);
    const cards = await api('/notes?view=card&limit=20', undefined, viewer.token);
    assert.equal(cards.notes.find(card => card.id === note.id).viewOnly, true, 'the overview knows too');

    // Every way of changing it is refused.
    await api(`/notes/${note.id}`, { noteTitle: 'Mine now' }, viewer.token, 'PATCH', 403);
    await api(`/notes/${note.id}`, { ...asViewer, noteBody: 'Changed' }, viewer.token, 'PUT', 403);
    await api(`/notes/${note.id}/checklist-items`, { text: 'Chocolate' }, viewer.token, 'POST', 403);
    await api(`/notes/${note.id}/checklist-items/1`, { done: true }, viewer.token, 'PATCH', 403);
    const form = new FormData();
    form.append('file', new Blob(['not allowed'], { type: 'text/plain' }), 'note.txt');
    await api(`/notes/${note.id}/attachments`, form, viewer.token, 'POST', 403);
    const edit = await mutate({ ...asViewer, checkBoxes: [{ id: 1, data: 'Milk', done: true }] }, viewer.token, { syncId: note.syncId });
    assert.deepEqual([edit.ok, edit.status, edit.error], [false, 403, 'This note is view only.']);
    // An out-of-date save would otherwise still merge its checklist ticks.
    const stale = await mutate({ ...asViewer, checkBoxes: [{ id: 1, data: 'Milk', done: true }] }, viewer.token, { syncId: note.syncId, physicalMs: 1 });
    assert.equal(stale.ok, false);
    const stored = await api(`/notes/${note.id}`, undefined, owner);
    assert.deepEqual([stored.noteTitle, stored.noteBody, stored.checkBoxes.map(item => item.done)], ['Her list', 'Hands off', [false]]);
    assert.equal(stored.attachments?.length || 0, 0);

    // Their own pin still works, through REST and sync, without touching the note.
    await api(`/notes/${note.id}`, { pinned: true }, viewer.token, 'PATCH', 204);
    assert.equal((await api(`/notes/${note.id}`, undefined, viewer.token)).pinned, true);
    assert.equal((await api(`/notes/${note.id}`, undefined, owner)).pinned, false, 'the pin is theirs alone');
    const unpin = await mutate({ ...asViewer, pinned: false }, viewer.token, { syncId: note.syncId });
    assert.equal(unpin.ok, true, JSON.stringify(unpin));
    assert.equal((await api(`/notes/${note.id}`, undefined, viewer.token)).pinned, false);
    assert.equal((await api(`/notes/${note.id}`, undefined, owner)).updatedAt, stored.updatedAt, 'pinning did not edit the note');

    // Editors are unaffected.
    await api(`/notes/${note.id}/checklist-items/1`, { done: true }, editor.token, 'PATCH');
    assert.equal((await api(`/notes/${note.id}`, undefined, owner)).checkBoxes[0].done, true);

    // Leaving and undoing can't turn View into Edit.
    await api(`/notes/${note.id}`, undefined, viewer.token, 'DELETE', 204);
    await api(`/notes/${note.id}/collaborators/rejoin`, {}, viewer.token, 'POST', 204);
    assert.equal((await api(`/notes/${note.id}`, undefined, viewer.token)).viewOnly, true);

    // The owner can switch them to Edit.
    await api(`/notes/${note.id}/collaborators`, { userIds: [viewer.id, editor.id], viewOnlyUserIds: [] }, owner, 'PUT');
    await api(`/notes/${note.id}`, { noteTitle: 'Ours now' }, viewer.token, 'PATCH', 204);
    assert.equal((await api(`/notes/${note.id}`, undefined, owner)).noteTitle, 'Ours now');
  } finally { await fixture.close(); }
});
