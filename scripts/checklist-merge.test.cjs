// node --test scripts/checklist-merge.test.cjs
// #208: checklists merged item by item, so a save from an older copy can't
// delete items added, or undo ticks made, elsewhere in the meantime.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mergeChecklists, newChecklistItemId, MIN_RANDOM_ID, MAX_RANDOM_ID } = require('../shared/checklist-merge');

const row = (id, data, extra = {}) => ({ id, data, done: false, indentLevel: 0, ...extra });
const texts = list => list.map(item => item.data);

test('the #208 case: an item added elsewhere survives a save from an older copy', () => {
  const base = [row(1, 'Milk'), row(2, 'Bread')];
  const stored = [...base, row(3, 'Banana')]; // added by an integration
  const saved = [row(1, 'Milk', { done: true }), row(2, 'Bread')]; // the app ticked Milk, never saw Banana
  const { checkBoxes } = mergeChecklists(stored, saved, base);
  assert.deepEqual(texts(checkBoxes), ['Milk', 'Bread', 'Banana']);
  assert.equal(checkBoxes[0].done, true);
});

test('deletions on either side are kept', () => {
  const base = [row(1, 'Milk'), row(2, 'Bread'), row(3, 'Eggs')];
  const stored = [row(1, 'Milk'), row(3, 'Eggs')]; // Bread removed elsewhere
  const saved = [row(1, 'Milk'), row(2, 'Bread')]; // Eggs removed by this app
  assert.deepEqual(texts(mergeChecklists(stored, saved, base).checkBoxes), ['Milk']);
});

test('fields changed on different sides both apply; when both changed one, the winning side decides', () => {
  const base = [row(1, 'Milk')];
  const stored = [row(1, 'Milk', { done: true })]; // ticked on another phone
  const saved = [row(1, 'Oat milk')]; // reworded here
  assert.deepEqual(mergeChecklists(stored, saved, base).checkBoxes, [row(1, 'Oat milk', { done: true })]);
  const both = mergeChecklists([row(1, 'Whole milk')], [row(1, 'Oat milk')], base);
  assert.equal(both.checkBoxes[0].data, 'Oat milk', 'a newer save wins');
  const older = mergeChecklists([row(1, 'Whole milk')], [row(1, 'Oat milk')], base, { incomingWins: false });
  assert.equal(older.checkBoxes[0].data, 'Whole milk', 'an older save loses');
});

test('order: a reorder is kept, and items from the other side go after the item they followed', () => {
  const base = [row(1, 'A'), row(2, 'B'), row(3, 'C')];
  const stored = [row(1, 'A'), row(2, 'B'), row(9, 'B2'), row(3, 'C')]; // B2 inserted after B elsewhere
  const saved = [row(3, 'C'), row(1, 'A'), row(2, 'B')]; // dragged C to the top here
  assert.deepEqual(texts(mergeChecklists(stored, saved, base).checkBoxes), ['C', 'A', 'B', 'B2']);
  const unmoved = mergeChecklists(stored, [row(1, 'A'), row(2, 'B', { done: true }), row(3, 'C')], base);
  assert.deepEqual(texts(unmoved.checkBoxes), ['A', 'B', 'B2', 'C'], 'the stored order stays when this save did not reorder');
});

test('two different items created with the same ID are both kept; the same item sent again is not doubled', () => {
  const base = [row(1, 'Milk')];
  const stored = [row(1, 'Milk'), row(2, 'Banana')]; // "highest + 1" elsewhere
  const saved = [row(1, 'Milk'), row(2, 'Apples')]; // "highest + 1" here too
  const { checkBoxes, renamed } = mergeChecklists(stored, saved, base, { random: () => 0.5 });
  assert.deepEqual(texts(checkBoxes).sort(), ['Apples', 'Banana', 'Milk']);
  assert.equal(new Set(checkBoxes.map(item => item.id)).size, 3, 'IDs are unique again');
  assert.equal(checkBoxes.find(item => item.data === 'Banana').id, 2, 'the stored item keeps its ID');
  assert.ok(renamed.has(2));
  const resent = mergeChecklists([row(1, 'Milk'), row(2, 'Apples')], [row(1, 'Milk'), row(2, 'Apples')], base);
  assert.deepEqual(texts(resent.checkBoxes), ['Milk', 'Apples']);
});

test('autosaves of a new item, queued together, leave one item with the final text (#251)', () => {
  const base = [row(1, 'Milk')];
  const id = MIN_RANDOM_ID + 12345;
  let stored = base;
  for (const text of ['Negotiate', 'Negotiate car', 'Negotiate car deal']) {
    stored = mergeChecklists(stored, [row(1, 'Milk'), row(id, text)], base).checkBoxes;
  }
  assert.deepEqual(texts(stored), ['Milk', 'Negotiate car deal']);
  assert.equal(stored[1].id, id);
});

test('an older save still adds its new items and removes the ones it deleted', () => {
  const base = [row(1, 'Milk'), row(2, 'Bread')];
  const stored = [row(1, 'Milk', { done: true }), row(2, 'Bread'), row(3, 'Banana')];
  const saved = [row(1, 'Milk'), row(4, 'Eggs')]; // offline: deleted Bread, added Eggs
  const { checkBoxes } = mergeChecklists(stored, saved, base, { incomingWins: false });
  // Eggs followed Milk on the device, so it goes right after Milk.
  assert.deepEqual(texts(checkBoxes), ['Milk', 'Eggs', 'Banana']);
  assert.equal(checkBoxes[0].done, true, 'the newer tick stays');
});

test('lists and nesting travel with their items; unknown item fields are kept', () => {
  const base = [row(1, 'Parent', { listId: 'a' }), row(2, 'Child', { listId: 'a', indentLevel: 1, colour: 'x' })];
  const stored = [...base, row(3, 'Other list', { listId: 'b' })];
  const saved = [row(1, 'Parent', { listId: 'a' }), row(2, 'Child', { listId: 'a', indentLevel: 2, colour: 'x' })];
  const { checkBoxes } = mergeChecklists(stored, saved, base);
  assert.deepEqual(checkBoxes.map(item => [item.data, item.listId, item.indentLevel]), [['Parent', 'a', 0], ['Child', 'a', 2], ['Other list', 'b', 0]]);
  assert.equal(checkBoxes[1].colour, 'x');
});

test('without a base (older apps) there is no merge', () => {
  assert.equal(mergeChecklists([row(1, 'A')], [row(2, 'B')], undefined), null);
});

test('new item IDs are random, unique, and leave room for "highest + 1" from older apps', () => {
  const taken = new Set();
  for (let i = 0; i < 2000; i++) {
    const id = newChecklistItemId(taken);
    assert.ok(Number.isSafeInteger(id) && id >= MIN_RANDOM_ID && id < MAX_RANDOM_ID);
    assert.ok(Number.isSafeInteger(id + 1_000_000));
    assert.ok(!taken.has(id));
    taken.add(id);
  }
  let calls = 0;
  const sequence = [0.25, 0.25, 0.75];
  const first = newChecklistItemId([], () => sequence[calls++]);
  calls = 0;
  assert.notEqual(newChecklistItemId([first], () => sequence[calls++]), first, 'a taken ID is never reused');
});
