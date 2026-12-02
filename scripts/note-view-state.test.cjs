// node --test scripts/note-view-state.test.cjs
// #211, app side: collapsing a checklist's Completed section is this user's
// view of the note, queued on its own, never as an edit of the note.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createStore } = require('../test-support/workspace-store.cjs');

const row = (id, data, done = false) => ({ id, data, done, indentLevel: 0 });
const note = (extra = {}) => ({ id: 5, syncId: 'list', noteTitle: 'Groceries', noteBody: '', isCbox: true, labels: [], images: [],
  checkBoxes: [row(1, 'Milk'), row(2, 'Bread', true)], completedChecklistCollapsed: false,
  updatedAt: '2026-11-01T00:00:00.000Z', lwwPhysicalMs: 1000, lwwLogical: 0, lwwDeviceId: 'server', ...extra });
const visible = async (store, workspace) => (await store.listNotes(workspace.partition)).find(item => item.syncId === 'list');

test('collapsing is queued as a view change, survives newer server edits, and is kept once confirmed', async t => {
  const store = createStore(), workspace = await store.ensureServerWorkspace('view-state');
  t.after(async () => (await store.open()).close());
  await store.reconcile(workspace, { snapshot: { note: [note()] }, cursor: 1 });

  await store.commitMutation(workspace, 'note.view-state', 'list', { completedChecklistCollapsed: true });
  const [operation] = await store.listOutbox(workspace.partition);
  assert.equal(operation.type, 'note.view-state');
  assert.deepEqual(operation.payload, { syncId: 'list', completedChecklistCollapsed: true }, 'only the setting is sent');
  let shown = await visible(store, workspace);
  assert.equal(shown.completedChecklistCollapsed, true);
  assert.equal(shown.updatedAt, note().updatedAt, 'not an edit of the note');
  assert.equal(shown.lwwPhysicalMs, 1000);

  // Someone edits the note before this is confirmed: their edit shows, and so does the collapse.
  await store.reconcile(workspace, { changes: [{ sequence: 2, resourceType: 'note', resourceSyncId: 'list', operation: 'upsert',
    payload: note({ noteTitle: 'Weekly groceries', lwwPhysicalMs: 2000 }) }], cursor: 2 });
  shown = await visible(store, workspace);
  assert.deepEqual([shown.noteTitle, shown.completedChecklistCollapsed], ['Weekly groceries', true]);

  // Confirmed (an "ack" carries no note): the server copy is kept, with the setting.
  await store.reconcile(workspace, { sent: [operation], results: [{ operationId: operation.operationId, ok: true }] });
  assert.equal((await store.listOutbox(workspace.partition)).length, 0);
  shown = await visible(store, workspace);
  assert.deepEqual([shown.noteTitle, shown.completedChecklistCollapsed, shown.checkBoxes.length], ['Weekly groceries', true, 2]);
});

test('a view change for a note that is gone is dropped, not retried forever', async t => {
  const store = createStore(), workspace = await store.ensureServerWorkspace('view-state-gone');
  t.after(async () => (await store.open()).close());
  await store.reconcile(workspace, { snapshot: { note: [note()] }, cursor: 1 });
  await store.commitMutation(workspace, 'note.view-state', 'list', { completedChecklistCollapsed: true });
  const [operation] = await store.listOutbox(workspace.partition);
  await store.reconcile(workspace, { sent: [operation], results: [{ operationId: operation.operationId, ok: false, status: 404, error: 'Note not found.' }] });
  assert.equal((await store.listOutbox(workspace.partition)).length, 0);
});
