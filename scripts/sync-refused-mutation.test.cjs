// node --test scripts/sync-refused-mutation.test.cjs
// Issue #176: a change the server refuses for good (400/403/404) must leave
// the outbox, restore the server's version and be recorded as a conflict;
// otherwise it is retried forever and blocks every later change.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createStore } = require('../test-support/workspace-store.cjs');

async function setup(name) {
  const store = createStore();
  const workspace = await store.ensureServerWorkspace(name);
  await store.reconcile(workspace, { snapshot: { note: [{ id: 5, syncId: 'shared', noteTitle: 'Shared note', labels: [], attachments: [] }] }, cursor: 1 });
  const deleted = await store.commitMutation(workspace, 'note.delete', 'shared', { id: 5, syncId: 'shared' });
  void deleted;
  const [entry] = await store.listOutbox(workspace.partition);
  return { store, workspace, entry };
}

test('a permanently refused delete leaves the queue and the note comes back', async t => {
  const { store, workspace, entry } = await setup('refused-delete');
  t.after(async () => { (await store.open()).close(); });
  assert.equal(entry.type, 'note.delete');
  assert.equal(await store.getNoteBySyncId(workspace.partition, 'shared'), undefined, 'optimistically removed');

  await store.reconcile(workspace, { sent: [entry],
    results: [{ operationId: entry.operationId, ok: false, status: 403, error: 'Only the owner can delete a note.' }] });

  assert.deepEqual(await store.listOutbox(workspace.partition), []);
  assert.equal((await store.getNoteBySyncId(workspace.partition, 'shared'))?.noteTitle, 'Shared note');
  const conflicts = await store.listConflicts(workspace.partition);
  assert.equal(conflicts.length, 1);
  assert.equal(conflicts[0].reason, 'Only the owner can delete a note.');
  assert.equal(conflicts[0].operation.operationId, entry.operationId);
});

for (const outcome of [
  { ok: false, error: 'A note label is waiting to synchronize.' },
  { ok: false, status: 409, error: 'The note changed before this update could be saved.' },
  { ok: false, status: 507, error: 'Storage quota exceeded.' }
]) {
  test(`a retryable refusal stays queued (${outcome.status || 'no status'})`, async t => {
    const { store, workspace, entry } = await setup(`retryable-${outcome.status || 'none'}`);
    t.after(async () => { (await store.open()).close(); });
    await store.reconcile(workspace, { sent: [entry], results: [{ operationId: entry.operationId, ...outcome }] });
    assert.equal((await store.listOutbox(workspace.partition)).length, 1);
    assert.deepEqual(await store.listConflicts(workspace.partition), []);
  });
}

for (const status of [400,403,404]) {
  test(`refused text edits remain recoverable and queued (${status})`, async t => {
    const { store, workspace } = await setup(`refused-content-${status}`);
    t.after(async () => { (await store.open()).close(); });
    // Remove the setup deletion, then queue a genuine content edit.
    const [deletion] = await store.listOutbox(workspace.partition);
    await store.reconcile(workspace, { sent: [deletion], results: [{ operationId: deletion.operationId, ok: false, status: 403 }] });
    await store.commitMutation(workspace, 'note.upsert', 'shared', { id: 5, syncId: 'shared', noteTitle: 'Unsaved work', noteBody: '<p>Keep this text</p>' });
    const [entry] = await store.listOutbox(workspace.partition);
    await store.reconcile(workspace, { sent: [entry], results: [{ operationId: entry.operationId, ok: false, status }] });
    assert.equal((await store.listOutbox(workspace.partition)).length, 1);
    assert.equal((await store.getNoteBySyncId(workspace.partition, 'shared')).noteBody, '<p>Keep this text</p>');
  });
}

// #225: a note save records the server version it started from, so the server
// can tell whether it replaces an edit this device never saw.
test('queued note saves record the server version they started from', async t => {
  const store = createStore();
  t.after(async () => { (await store.open()).close(); });
  const workspace = await store.ensureServerWorkspace('note-base');
  await store.reconcile(workspace, { snapshot: { note: [{ id: 9, syncId: 'groceries', noteTitle: 'Groceries', noteBody: 'Milk',
    images: [], labels: [], attachments: [], lwwOperationId: 'server-1' }] }, cursor: 1 });
  await store.commitMutation(workspace, 'note.upsert', 'groceries', { id: 9, syncId: 'groceries', noteTitle: 'Groceries', noteBody: 'Milk and' });
  await store.commitMutation(workspace, 'note.upsert', 'groceries', { id: 9, syncId: 'groceries', noteTitle: 'Groceries', noteBody: 'Milk and eggs' });
  const queued = await store.listOutbox(workspace.partition);
  assert.equal(queued.length, 2);
  for (const entry of queued) {
    assert.equal(entry.base.operationId, 'server-1', 'every queued save starts from the version the first one saw');
    assert.equal(entry.base.contentKey, JSON.stringify(['Groceries', 'Milk', 0]));
  }
  await store.commitMutation(workspace, 'note.upsert', 'new-note', { syncId: 'new-note', noteTitle: 'New', noteBody: '' });
  assert.equal((await store.listOutbox(workspace.partition)).find(entry => entry.syncId === 'new-note').base, undefined,
    'a note the server has not seen has no base');
});

// #231: a reminder edit queued while its note was deleted elsewhere was
// refused with 404 on every sync and left "1 waiting" for good.
async function reminderSetup(name) {
  const store = createStore();
  const workspace = await store.ensureServerWorkspace(name);
  await store.reconcile(workspace, { snapshot: {
    note: [{ id: 5, syncId: 'shared', noteTitle: 'Shared note', labels: [], attachments: [] }],
    reminder: [{ id: 8, syncId: 'reminder-8', noteId: 5, dueAtUtc: '2026-12-10T09:00:00.000Z', status: 'pending', title: 'Shared note' }]
  }, cursor: 1 });
  await store.commitMutation(workspace, 'reminder.upsert', 'reminder-8',
    { id: 8, syncId: 'reminder-8', noteId: 5, dueAtUtc: '2026-12-10T09:00:00.000Z', status: 'dismissed', title: 'Shared note' });
  const [entry] = await store.listOutbox(workspace.partition);
  return { store, workspace, entry };
}

test('a reminder edit refused because its note is gone leaves the queue', async t => {
  const { store, workspace, entry } = await reminderSetup('reminder-note-gone');
  t.after(async () => { (await store.open()).close(); });
  assert.equal(entry.type, 'reminder.upsert');
  await store.reconcile(workspace, { sent: [entry],
    results: [{ operationId: entry.operationId, ok: false, status: 404, error: 'Note not found.' }] });
  assert.deepEqual(await store.listOutbox(workspace.partition), []);
  assert.equal((await store.listConflicts(workspace.partition)).length, 1, 'what was dropped is still recorded');
});

for (const status of [400, 403]) {
  test(`a reminder edit refused for another reason stays queued (${status})`, async t => {
    const { store, workspace, entry } = await reminderSetup(`reminder-refused-${status}`);
    t.after(async () => { (await store.open()).close(); });
    await store.reconcile(workspace, { sent: [entry], results: [{ operationId: entry.operationId, ok: false, status }] });
    assert.equal((await store.listOutbox(workspace.partition)).length, 1);
    assert.equal((await store.listReminders(workspace.partition))[0]?.status, 'dismissed');
  });
}
