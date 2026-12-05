// node --test scripts/checklist-base.test.cjs
// #208, app side: a queued note save records the server's checklist it started
// from, and the app shows items added elsewhere while that save waits.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createStore } = require('../test-support/workspace-store.cjs');

const row = (id, data, done = false) => ({ id, data, done, indentLevel: 0 });
const note = checkBoxes => ({ id: 5, syncId: 'list', noteTitle: 'Shopping', noteBody: '', isCbox: true, labels: [], images: [], checkBoxes });
const change = (sequence, checkBoxes) => ({ sequence, resourceType: 'note', resourceSyncId: 'list', operation: 'upsert', payload: note(checkBoxes) });

test('a queued save keeps the server copy it started from, even after newer server changes arrive', async t => {
  const store = createStore(), workspace = await store.ensureServerWorkspace('checklist-base');
  t.after(async () => (await store.open()).close());
  await store.reconcile(workspace, { snapshot: { note: [note([row(1, 'Milk'), row(2, 'Bread')])] }, cursor: 1 });

  // Tick Milk on this device; the save waits to sync.
  await store.commitMutation(workspace, 'note.upsert', 'list', note([row(1, 'Milk', true), row(2, 'Bread')]));
  let queued = (await store.listOutbox(workspace.partition)).filter(entry => entry.type === 'note.upsert');
  assert.deepEqual(queued[0].baseCheckBoxes.map(item => item.data), ['Milk', 'Bread']);
  assert.equal(queued[0].payload.baseCheckBoxes, undefined, 'the base never goes into the note itself');

  // Meanwhile the server reports Banana, added elsewhere.
  await store.reconcile(workspace, { changes: [change(2, [row(1, 'Milk'), row(2, 'Bread'), row(3, 'Banana')])], cursor: 2 });
  const visible = (await store.listNotes(workspace.partition)).find(item => item.syncId === 'list');
  assert.deepEqual(visible.checkBoxes.map(item => [item.data, item.done]), [['Milk', true], ['Bread', false], ['Banana', false]],
    'the pending tick and the new item both show');

  // A second edit made from that view keeps the first save's base, so Banana
  // can't look like something this device deleted.
  await store.commitMutation(workspace, 'note.upsert', 'list', { ...visible, checkBoxes: [...visible.checkBoxes, row(4, 'Eggs')] });
  queued = (await store.listOutbox(workspace.partition)).filter(entry => entry.type === 'note.upsert');
  assert.equal(queued.length, 2);
  assert.ok(queued.every(entry => JSON.stringify(entry.baseCheckBoxes.map(item => item.data)) === '["Milk","Bread"]'));
});

test('direct queueing records the base too; notes new to the server have none', async t => {
  const store = createStore(), workspace = await store.ensureServerWorkspace('checklist-base-enqueue');
  t.after(async () => (await store.open()).close());
  await store.reconcile(workspace, { snapshot: { note: [note([row(1, 'Milk')])] }, cursor: 1 });
  const stamp = store.nextStamp(0);
  const entry = await store.enqueue(workspace.partition, 'note.upsert', 'list', note([row(1, 'Milk', true)]), stamp);
  assert.deepEqual(entry.baseCheckBoxes.map(item => item.data), ['Milk']);
  const fresh = await store.enqueue(workspace.partition, 'note.upsert', 'brand-new', { syncId: 'brand-new', checkBoxes: [] }, store.nextStamp(0));
  assert.equal(fresh.baseCheckBoxes, undefined);
});

test('encrypted notes are never merged locally', async t => {
  const store = createStore(), workspace = await store.ensureServerWorkspace('checklist-base-encrypted');
  t.after(async () => (await store.open()).close());
  const locked = checkBoxes => ({ ...note(checkBoxes), locked: true, lockHash: 'e2e:v1', encryptedContent: 'sealed' });
  await store.reconcile(workspace, { snapshot: { note: [locked([])] }, cursor: 1 });
  await store.commitMutation(workspace, 'note.upsert', 'list', locked([]));
  await store.reconcile(workspace, { changes: [{ ...change(2, []), payload: locked([row(9, 'Server copy')]) }], cursor: 2 });
  const visible = (await store.listNotes(workspace.partition)).find(item => item.syncId === 'list');
  assert.deepEqual(visible.checkBoxes, [], 'the queued encrypted save is shown as is');
});
