// node --test src/app/utils/checkbox-indent.test.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MAX_INDENT_LEVEL, descendantIndexes, displayedIndentLevelAt, reindentChecklistItems, maxIndentLevelAt, normalizeIndentLevel, normalizeIndentLevels } from './checkbox-indent.ts';

const rows = (...levels: number[]) => levels.map(indentLevel => ({ indentLevel }));

test('normalizeIndentLevel clamps to 0..MAX', () => {
  assert.equal(normalizeIndentLevel(undefined), 0);
  assert.equal(normalizeIndentLevel('nope'), 0);
  assert.equal(normalizeIndentLevel(-3), 0);
  assert.equal(normalizeIndentLevel(2.7), 2);
  assert.equal(normalizeIndentLevel(MAX_INDENT_LEVEL), MAX_INDENT_LEVEL);
  assert.equal(normalizeIndentLevel(99), MAX_INDENT_LEVEL);
});

test('a row may go one level deeper than the row above, up to MAX', () => {
  assert.equal(maxIndentLevelAt(rows(0, 0), 0), 0, 'first row stays at root');
  assert.equal(maxIndentLevelAt(rows(0, 0), 1), 1);
  assert.equal(maxIndentLevelAt(rows(0, 2), 1), 1, 'no jumping two levels at once');
  assert.equal(maxIndentLevelAt(rows(MAX_INDENT_LEVEL - 1, 0), 1), MAX_INDENT_LEVEL);
  assert.equal(maxIndentLevelAt(rows(MAX_INDENT_LEVEL, 0), 1), MAX_INDENT_LEVEL, 'capped at MAX');
});

test('a chain of rows can be indented down to MAX_INDENT_LEVEL and no further', () => {
  const items = rows(0, 0, 0, 0, 0);
  // Indent every row as deep as it is allowed to go, top to bottom.
  for (let i = 0; i < items.length; i++) {
    for (let step = 0; step < MAX_INDENT_LEVEL + 2; step++) {
      items[i].indentLevel = Math.min(items[i].indentLevel + 1, maxIndentLevelAt(items, i));
    }
  }
  assert.deepEqual(items.map(item => item.indentLevel), [0, 1, 2, 3, MAX_INDENT_LEVEL]);
});

test('descendantIndexes covers the contiguous deeper block', () => {
  const items = rows(0, 1, 2, 1, 0);
  assert.deepEqual(descendantIndexes(items, 0), [1, 2, 3]);
  assert.deepEqual(descendantIndexes(items, 1), [2]);
  assert.deepEqual(descendantIndexes(items, 2), []);
  assert.deepEqual(descendantIndexes(items, 4), []);
});

test('normalizeIndentLevels removes orphaned deep rows after reorder', () => {
  assert.deepEqual(normalizeIndentLevels(rows(2, 0, 3, 2, 1)).map(item => item.indentLevel), [0, 0, 1, 2, 1]);
  assert.deepEqual(normalizeIndentLevels(rows(0, 1, 3, 0, 2)).map(item => item.indentLevel), [0, 1, 2, 0, 1]);
});

test('normalizeIndentLevels repairs filtered checklist sections without changing stored rows', () => {
  const stored = [
    { done: true, indentLevel: 0 },
    { done: false, indentLevel: 1 },
    { done: false, indentLevel: 2 },
    { done: true, indentLevel: 1 }
  ];

  assert.deepEqual(
    normalizeIndentLevels(stored.filter(item => !item.done)).map(item => item.indentLevel),
    [0, 1]
  );
  assert.deepEqual(
    normalizeIndentLevels(stored.filter(item => item.done)).map(item => item.indentLevel),
    [0, 1]
  );
  assert.deepEqual(stored.map(item => item.indentLevel), [0, 1, 2, 1]);
});


test('separate checklists never share indentation or child completion boundaries', () => {
  const items = [
    { listId: 'a', indentLevel: 0 }, { listId: 'a', indentLevel: 1 },
    { listId: 'b', indentLevel: 1 }, { listId: 'b', indentLevel: 2 }
  ];
  assert.equal(maxIndentLevelAt(items, 2), 0);
  assert.deepEqual(descendantIndexes(items, 0), [1]);
  assert.deepEqual(normalizeIndentLevels(items).map(item => item.indentLevel), [0, 1, 0, 1]);
  assert.deepEqual(items.map(item => item.indentLevel), [0, 1, 1, 2]);
});

test('explicit nesting stores the visible parent and child together across completion changes', () => {
  const original = [
    { data: 'Milk', done: false, indentLevel: 0 },
    { data: 'Eggs', done: true, indentLevel: 0 },
    { data: 'Bread', done: false, indentLevel: 0 },
    { data: 'Jam', done: true, indentLevel: 1 }
  ];
  const nested = reindentChecklistItems(original, 2, 1, { separateDone: true });
  assert.deepEqual(nested.map(row => row.data), ['Milk', 'Bread', 'Jam', 'Eggs']);
  assert.deepEqual(nested.map(row => row.indentLevel), [0, 1, 2, 0]);
  assert.deepEqual(descendantIndexes(nested, 0), [1, 2]);
  nested.forEach(row => row.done = true);
  assert.deepEqual(descendantIndexes(nested, 3), [], 'unchecking Eggs cannot adopt Bread');
  assert.deepEqual(original.map(row => row.data), ['Milk', 'Eggs', 'Bread', 'Jam'], 'input order untouched');
  assert.equal(original[2].indentLevel, 0, 'input depths untouched');
});

test('outdenting keeps siblings attached to their original parent', () => {
  const original = rows(0, 1, 2, 1, 0).map((row, id) => ({ ...row, id }));
  for (const separateDone of [false, true]) {
    const result = reindentChecklistItems(original, 1, 0, { separateDone });
    assert.deepEqual(result.map(row => row.id), [0, 3, 1, 2, 4]);
    assert.deepEqual(result.map(row => row.indentLevel), [0, 1, 0, 1, 0]);
    assert.deepEqual(descendantIndexes(result, 0), [1]);
    assert.deepEqual(descendantIndexes(result, 2), [3]);
  }
});

test('Completed nesting uses displayed depths while preserving hidden ancestors', () => {
  const items = [
    { id: 0, indentLevel: 0, done: false },
    { id: 1, indentLevel: 1, done: true },
    { id: 2, indentLevel: 0, done: true }
  ];
  assert.equal(displayedIndentLevelAt(items, 1, { separateDone: true }), 0);
  const nested = reindentChecklistItems(items, 2, 1, { separateDone: true });
  assert.deepEqual(nested.map(row => row.indentLevel), [0, 1, 2]);
  assert.deepEqual(descendantIndexes(nested, 1), [2]);
  assert.equal(displayedIndentLevelAt(nested, 2, { separateDone: true }), 1);
});

test('nesting never crosses lists, exceeds maximum depth, or changes rows on a no-op', () => {
  const items = [
    { id: 0, listId: 'a', indentLevel: 0 },
    { id: 1, listId: 'b', indentLevel: 0 },
    { id: 2, listId: 'b', indentLevel: 0 }
  ];
  assert.equal(reindentChecklistItems(items, 1, 1, { separateDone: true }), items);
  const nested = reindentChecklistItems(items, 2, 1, { separateDone: true });
  assert.equal(nested[0], items[0]);
  assert.deepEqual(nested.map(row => row.indentLevel), [0, 0, 1]);
  assert.equal(reindentChecklistItems(items, -1, 1), items);
  const deep = rows(0, 1, 2, 3).map((row, id) => ({ ...row, id, done: id === 3 }));
  deep.push({ id: 4, indentLevel: 0, done: true });
  assert.equal(reindentChecklistItems(deep, 4, 1, { separateDone: true }), deep);
});
