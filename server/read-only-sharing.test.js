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

// A binder can be shared with View members (#138): they see its notes, read
// only, and can't add to it, remove from it or move its notes to Trash.
test('view-only binder members: notes are read only, the binder takes no changes, broader access wins', { timeout: 30_000 }, async () => {
  const fixture = await startFixture();
  let sequence = 0;
  const password = 'read-only-binder-password';
  async function api(path, body, token, method = body === undefined ? 'GET' : 'POST', status = 200) {
    const response = await fetch(fixture.origin + '/api' + path, { method,
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body) });
    assert.equal(response.status, status, `${method} ${path}: ${await response.clone().text()}`);
    return status === 204 ? null : response.json();
  }
  async function mutate(type, syncId, payload, token) {
    const operationId = `binder-view-${++sequence}`;
    return (await api('/sync/mutations', { protocolVersion: 2, mutations: [{ type, syncId, payload, operationId,
      lww: { physicalMs: Date.now() + sequence, logical: sequence, deviceId: 'binder-view-test', operationId } }] }, token)).results[0];
  }
  try {
    await api('/setup/admin', { username: 'owner', password }, undefined, 'POST', 201);
    const owner = (await api('/auth/login', { username: 'owner', password })).token;
    const people = {};
    for (const username of ['kid', 'partner']) {
      const user = await api('/users', { username, displayName: username, password }, owner, 'POST', 201);
      people[username] = { ...user, token: (await api('/auth/login', { username, password })).token };
    }
    const { kid, partner } = people;
    const binder = (await mutate('binder.upsert', 'binder-recipes', { name: 'Recipes' }, owner)).canonical
      || (await api('/binders', undefined, owner)).binders.find(item => item.name === 'Recipes');
    const recipe = await api('/notes', { noteTitle: 'Pancakes', noteBody: 'Flour, eggs', binder: 'Recipes', labels: [], images: [], checkBoxes: [] }, owner, 'POST', 201);
    const members = await api(`/binders/${binder.id}/members`, { userIds: [kid.id, partner.id], viewOnlyUserIds: [kid.id] }, owner, 'PUT');
    assert.deepEqual(Object.fromEntries(members.members.map(member => [member.username, member.access])), { kid: 'view', partner: 'edit' });
    // An older app that doesn't send access leaves it as it was.
    await api(`/binders/${binder.id}/members`, { userIds: [kid.id, partner.id] }, owner, 'PUT');
    assert.equal((await api(`/binders/${binder.id}/members`, undefined, owner)).members.find(member => member.id === kid.id).access, 'view');

    assert.equal((await api('/binders', undefined, kid.token)).binders.find(item => item.id === binder.id).viewOnly, true);
    assert.equal((await api('/binders', undefined, partner.token)).binders.find(item => item.id === binder.id).viewOnly, undefined);
    assert.equal((await api(`/notes/${recipe.id}`, undefined, kid.token)).viewOnly, true);
    assert.equal((await api(`/notes/${recipe.id}`, undefined, partner.token)).viewOnly, false);

    // The kid can't change its notes, add to it, remove from it or trash from it.
    await api(`/notes/${recipe.id}`, { noteBody: 'Chocolate' }, kid.token, 'PATCH', 403);
    await api(`/notes/${recipe.id}/binder`, { binderId: null }, kid.token, 'PATCH', 404);
    await api(`/notes/${recipe.id}`, { trashed: true }, kid.token, 'PATCH', 403);
    const own = await api('/notes', { noteTitle: 'My own', noteBody: '', labels: [], images: [], checkBoxes: [] }, kid.token, 'POST', 201);
    await api(`/notes/${own.id}/binder`, { binderId: binder.id }, kid.token, 'PATCH', 403);
    const stored = await api(`/notes/${recipe.id}`, undefined, owner);
    assert.deepEqual([stored.noteBody, stored.trashed, stored.sharedBinder?.id ?? (await api(`/notes/${recipe.id}`, undefined, partner.token)).sharedBinder?.id],
      ['Flour, eggs', false, binder.id]);
    // Edit members carry on as before.
    await api(`/notes/${recipe.id}`, { noteBody: 'Flour, eggs, milk' }, partner.token, 'PATCH', 204);

    // The note's people list says what the binder gives each of them, so the
    // app can show the kid on View and offer Edit for this note.
    const sharing = async () => Object.fromEntries((await api(`/notes/${recipe.id}/collaborators`, undefined, owner))
      .map(person => [person.username, [person.binderAccess, person.directShare]]));
    assert.deepEqual(await sharing(), { kid: ['view', false], partner: ['edit', false] });

    // A direct Edit share is broader than the binder's View, so it wins.
    // (as the app sends it: directUserIds marks a share of its own, not the binder's)
    let shared = await api(`/notes/${recipe.id}/collaborators`, { userIds: [kid.id], directUserIds: [kid.id], viewOnlyUserIds: [] }, owner, 'PUT');
    assert.deepEqual(['binderAccess', 'directShare', 'access'].map(key => shared.find(person => person.id === kid.id)[key]), ['view', true, 'edit']);
    assert.equal((await api(`/notes/${recipe.id}`, undefined, kid.token)).viewOnly, false);
    await api(`/notes/${recipe.id}`, { noteBody: 'Flour, eggs, milk, love' }, kid.token, 'PATCH', 204);
    await api(`/notes/${recipe.id}/collaborators`, { userIds: [], directUserIds: [] }, owner, 'PUT');
    assert.equal((await api(`/notes/${recipe.id}`, undefined, kid.token)).viewOnly, true, 'back to the binder access alone');
    assert.deepEqual((await sharing()).kid, ['view', false]);
    // A direct View share on top of the binder's View is reported as View.
    shared = await api(`/notes/${recipe.id}/collaborators`, { userIds: [kid.id], directUserIds: [kid.id], viewOnlyUserIds: [kid.id] }, owner, 'PUT');
    assert.equal(shared.find(person => person.id === kid.id).access, 'view');
    assert.equal((await api(`/notes/${recipe.id}`, undefined, kid.token)).viewOnly, true);
    await api(`/notes/${recipe.id}/collaborators`, { userIds: [], directUserIds: [] }, owner, 'PUT');

    // Switching them to Edit lets them in; leaving still works for View members.
    await api(`/binders/${binder.id}/members`, { userIds: [kid.id, partner.id], viewOnlyUserIds: [] }, owner, 'PUT');
    assert.equal((await api(`/notes/${recipe.id}`, undefined, kid.token)).viewOnly, false);
    await api(`/binders/${binder.id}/members`, { userIds: [kid.id, partner.id], viewOnlyUserIds: [kid.id] }, owner, 'PUT');
    await api(`/binders/${binder.id}/membership`, undefined, kid.token, 'DELETE', 204);
    await api(`/notes/${recipe.id}`, undefined, kid.token, 'GET', 404);
  } finally { await fixture.close(); }
});
