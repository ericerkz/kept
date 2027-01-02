const { test } = require('node:test');
const assert = require('node:assert/strict');
const { startFixture } = require('../test-support/session-fixture.cjs');

test("overview=1 pages through only what Kept's first page shows (#276)", async () => {
  const fixture = await startFixture();
  try {
    const call = async (route, token, body, method = body ? 'POST' : 'GET') => {
      const response = await fetch(fixture.origin + '/api' + route, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body && JSON.stringify(body) });
      assert.ok(response.ok, `${method} ${route}: ${await response.clone().text()}`);
      return response.status === 204 ? null : response.json();
    };
    const signIn = async username => (await call('/auth/login', null, { username, password: 'overview-password' })).token;
    await call('/setup/admin', null, { username: 'owner', displayName: 'Owner', password: 'overview-password' });
    const owner = await signIn('owner');
    const family = (await call('/users', owner, { username: 'family', displayName: 'Family', password: 'overview-password' })).id;
    const add = (noteTitle, more = {}) => call('/notes', owner, { noteTitle, noteBody: 'text', isCbox: false, labels: [], images: [], checkBoxes: [], ...more });
    const titles = async (query, token = owner) => (await call(`/notes?view=card&${query}`, token)).notes.map(note => note.noteTitle);

    await add('Oldest');
    await add('Pinned', { pinned: true });
    await add('Pinned in a binder', { pinned: true, binder: 'Work' });
    const shared = await add('Shared');
    // Newer, so they come first and fill a small page.
    for (let i = 0; i < 4; i++) await add(`Work ${i}`, { binder: 'Work' });
    const archived = await add('Archived'), trashed = await add('In the trash');
    await call(`/notes/${archived.id}`, owner, { archived: true }, 'PATCH');
    await call(`/notes/${trashed.id}`, owner, { trashed: true }, 'PATCH');

    const everything = await titles('limit=100');
    assert.equal(everything.length, 10, 'without it every note still counts');
    assert.ok(!(await titles('limit=5')).includes('Oldest'));
    assert.deepEqual(await titles('limit=5&overview=1'), ['Pinned', 'Shared', 'Oldest'], 'pinned first, then the order arranged in Kept');
    assert.deepEqual(await titles('limit=100&overview=0'), everything);

    // Pages follow on from each other.
    const first = await call('/notes?view=card&limit=2&overview=1', owner);
    assert.deepEqual(first.notes.map(note => note.noteTitle), ['Pinned', 'Shared']);
    assert.deepEqual(await titles(`limit=2&overview=1&cursor=${encodeURIComponent(first.nextCursor)}`), ['Oldest']);
    // And it narrows a search.
    assert.deepEqual(await titles('limit=5&q=Pinned'), ['Pinned in a binder', 'Pinned']);
    assert.deepEqual(await titles('limit=5&overview=1&q=Pinned'), ['Pinned']);

    // Each person's own binder decides, not the owner's.
    await call(`/notes/${shared.id}/collaborators`, owner, { userIds: [family] }, 'PUT');
    const token = await signIn('family');
    assert.deepEqual(await titles('limit=5&overview=1', token), ['Shared']);
    await call('/users/me/preferences', token, { inheritSharedBinders: false }, 'PATCH');
    await call(`/notes/${shared.id}/organization`, token, { binder: 'Mine' }, 'PATCH');
    assert.deepEqual(await titles('limit=5&overview=1', token), []);
    assert.deepEqual(await titles('limit=5&overview=1'), ['Pinned', 'Shared', 'Oldest']);
  } finally { await fixture.close(); }
});
