// node --test scripts/checklist-indent-sections.test.cjs
// With "move checked items to the bottom" on, checked rows are shown in a
// Completed section but stay where they were in the stored list. Indenting
// follows the visible section and keeps subtrees contiguous in stored order,
// so parentage remains stable when rows are checked, unchecked or saved.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const ts = require('typescript');

function load(file) {
  const exports = {};
  const decorator = () => value => value;
  vm.runInNewContext(ts.transpileModule(fs.readFileSync(file, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, experimentalDecorators: true }
  }).outputText, {
    exports, console, window: {}, document: {},
    require(id) {
      if (id === '@capacitor/core') return { registerPlugin: () => ({}) };
      if (id === '@angular/core') return { Component: decorator, ViewChildren: () => () => {}, ViewChild: () => () => {}, Input: () => () => {}, HostBinding: () => () => {}, HostListener: () => () => {} };
      if (id.endsWith('/i18n/messages')) return require('../test-support/i18n.cjs');
      if (/\/(checklist-sort|checkbox-indent|checklist-placement)$/.test(id)) return load(`src/app/utils/${id.split('/').at(-1)}.ts`);
      return {};
    }
  });
  return exports;
}
const { InputComponent } = load('src/app/components/input/input.component.ts');
const { NotesComponent } = load('src/app/components/notes/notes.component.ts');

function editor(moveCompletedToBottom) {
  const e = Object.create(InputComponent.prototype);
  Object.assign(e, {
    activeChecklistId: 'default',
    checkBoxes: [
      { id: 0, data: 'Milk', done: false, indentLevel: 0 },
      { id: 1, data: 'Eggs', done: true, indentLevel: 0 },
      { id: 2, data: 'Bread', done: false, indentLevel: 0 }
    ],
    noteToEdit: {},
    cboxHistory: [], cboxHistoryIndex: -1,
    inputLength: { value: {}, next() {} },
    noteContainer: { nativeElement: { querySelectorAll: () => [] } },
    preferences: { value: { moveCompletedChecklistItemsToBottom: moveCompletedToBottom } },
    cd: { detectChanges() {} },
    syncCboxDomIntoModel() {}, queueAutosave() {}, focusCboxById() {}
  });
  e.resetCboxHistory();
  return e;
}
const row = (e, data) => e.checkBoxes.find(cb => cb.data === data);

test('Tab nests a row under the row shown above it, skipping the hidden checked row', () => {
  const e = editor(true);
  assert.equal(e.adjustCboxIndentLevel(2, 1), true);
  assert.equal(row(e, 'Bread').indentLevel, 1);
});

test('checking the parent checks the child shown under it', () => {
  const e = editor(true);
  e.adjustCboxIndentLevel(2, 1);
  e.toggleCboxDoneWithChildren(0);
  assert.equal(row(e, 'Milk').done, true);
  assert.equal(row(e, 'Bread').done, true, 'Bread was shown nested under Milk');
});

test('without the Completed section, stored order still decides', () => {
  const e = editor(false);
  e.adjustCboxIndentLevel(2, 1);
  e.toggleCboxDoneWithChildren(0);
  assert.equal(row(e, 'Milk').done, true);
  assert.equal(row(e, 'Bread').done, false, 'Bread is shown under Eggs here, not under Milk');
});

const copy = value => JSON.parse(JSON.stringify(value));
const values = (e, key) => Array.from(e.checkBoxes, cb => cb[key]);

test('checking Milk, unchecking Eggs and reopening never reparents Bread (editor and overview)', () => {
  for (const separateDone of [true, false]) {
    const e = editor(separateDone);
    e.adjustCboxIndentLevel(2, 1);
    const parent = separateDone ? 0 : 1;
    const unrelated = separateDone ? 1 : 0;
    assert.deepEqual(values(e, 'id'), separateDone ? [0, 2, 1] : [0, 1, 2]);
    const completed = !e.checkBoxes.find(cb => cb.id === parent).done;
    e.toggleCboxDoneWithChildren(parent);
    assert.equal(row(e, 'Bread').done, completed);
    const reopened = editor(separateDone);
    reopened.checkBoxes = copy(e.checkBoxes);
    const card = Object.create(NotesComponent.prototype);
    card.preferences = reopened.preferences;
    card.toggleChecklistItemWithChildren(reopened.checkBoxes, unrelated);
    assert.equal(row(reopened, 'Bread').done, completed, 'the unrelated item cannot adopt Bread');
    card.toggleChecklistItemWithChildren(reopened.checkBoxes, parent);
    assert.equal(row(reopened, 'Bread').done, !completed);
    assert.equal(row(reopened, 'Bread').indentLevel, 1);
    assert.deepEqual(values(reopened, 'id'), values(e, 'id'), 'completion does not reorder rows');
  }
});

test('a checked child still belongs to its open parent', () => {
  const e = editor(true);
  e.checkBoxes = [
    { id: 0, data: 'Milk', done: false, indentLevel: 0 },
    { id: 2, data: 'Bread', done: true, indentLevel: 1 },
    { id: 1, data: 'Eggs', done: true, indentLevel: 0 }
  ];
  e.toggleCboxDoneWithChildren(0);
  e.toggleCboxDoneWithChildren(0);
  assert.equal(row(e, 'Bread').done, false, 'unchecking the parent also restores its child');
  assert.equal(row(e, 'Eggs').done, true);
});

test('nesting is one undoable edit, and redo restores the same saved hierarchy', () => {
  const e = editor(true);
  e.adjustCboxIndentLevel(2, 1);
  assert.equal(e.cboxHistory.length, 2);
  e.stepCboxHistory('undo');
  assert.deepEqual(values(e, 'id'), [0, 1, 2]);
  assert.deepEqual(values(e, 'indentLevel'), [0, 0, 0]);
  e.stepCboxHistory('redo');
  assert.deepEqual(values(e, 'id'), [0, 2, 1]);
  assert.deepEqual(values(e, 'indentLevel'), [0, 1, 0]);
  e.toggleCboxDoneWithChildren(0);
  assert.equal(row(e, 'Bread').done, true);
});

test('sorting and an independent second checklist keep the new subtree intact', () => {
  const e = editor(true);
  e.checkBoxes.forEach(cb => cb.listId = 'a');
  e.checkBoxes.push({ id: 3, listId: 'b', data: 'Other list', done: false, indentLevel: 0 });
  e.notePlainText = value => value;
  e.adjustCboxIndentLevel(2, 1);
  e.sortCboxItems(undefined, 'a');
  assert.deepEqual(values(e, 'id'), [0, 2, 1, 3]);
  e.toggleCboxDoneWithChildren(0);
  assert.equal(row(e, 'Bread').done, true);
  assert.equal(row(e, 'Other list').done, false);
});

test('Undoing nesting preserves text entered since the previous structural edit', () => {
  const e = editor(true);
  row(e, 'Bread').data = '<b>Bread and butter</b>';
  e.adjustCboxIndentLevel(2, 1);
  e.stepCboxHistory('undo');
  assert.deepEqual(values(e, 'id'), [0, 1, 2]);
  assert.equal(e.checkBoxes[2].data, '<b>Bread and butter</b>');
  assert.equal(e.checkBoxes[2].indentLevel, 0);
});
