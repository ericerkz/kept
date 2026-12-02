// Touch-state regressions. Native iOS/Android edit menus still need device checks.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const ts = require('typescript');

let now = 0, nextTimer = 0, selection;
const timers = new Map();
const schedule = (callback, delay = 0) => {
  const id = ++nextTimer;
  timers.set(id, { callback, at: now + delay });
  return id;
};
function advance(ms) {
  const end = now + ms;
  for (;;) {
    const next = [...timers].filter(([, timer]) => timer.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
    if (!next) break;
    now = next[1].at;
    timers.delete(next[0]);
    next[1].callback();
  }
  now = end;
}
const fakeDocument = { activeElement: null };
function load(file) {
  const exports = {};
  const decorator = () => value => value;
  vm.runInNewContext(ts.transpileModule(fs.readFileSync(file, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, experimentalDecorators: true }
  }).outputText, {
    exports, console, window: { getSelection: () => selection }, document: fakeDocument,
    setTimeout: schedule, clearTimeout: id => timers.delete(id), requestAnimationFrame: callback => callback(),
    require(id) {
      if (id === '@angular/core') return { Component: decorator, ViewChild: () => () => {}, Input: () => () => {}, HostBinding: () => () => {}, HostListener: () => () => {} };
      if (id.endsWith('/i18n/messages')) return require('../test-support/i18n.cjs');
      if (/\/(checklist-sort|checkbox-indent|checklist-placement)$/.test(id)) return load(`src/app/utils/${id.split('/').at(-1)}.ts`);
      return {};
    }
  });
  return exports;
}
const { InputComponent } = load('src/app/components/input/input.component.ts');
const point = (x = 100, y = 100, identifier = 1) => ({ clientX: x, clientY: y, identifier });
const touch = (...points) => ({ touches: points });
const end = (...points) => ({ changedTouches: points });
function row() {
  now = 0;
  timers.clear();
  fakeDocument.activeElement = null;
  selection = { isCollapsed: true, anchorNode: null, focusNode: null };
  const editor = Object.create(InputComponent.prototype);
  const el = {
    contentEditable: 'true', isConnected: true, focuses: 0, blurs: 0, dataset: { cboxId: '3' },
    focus() { this.focuses++; fakeDocument.activeElement = this; },
    blur() { this.blurs++; fakeDocument.activeElement = null; },
    contains(node) { return node?.owner === this; }, closest() { return null; }
  };
  editor.caretMoves = 0;
  editor.placeCboxCaretAtPoint = () => editor.caretMoves++;
  editor.rememberTextHistoryTarget = () => {};
  return { editor, el };
}
function select(el) {
  selection = { isCollapsed: false, anchorNode: { owner: el }, focusNode: { owner: el } };
  return selection;
}

test('a stationary hold restores editability without focusing or moving the caret', () => {
  const { editor, el } = row();
  editor.cboxTextTouchStart(touch(point()), 3, el);
  assert.equal(el.contentEditable, 'false');
  advance(299);
  assert.equal(el.contentEditable, 'false');
  advance(1);
  assert.equal(el.contentEditable, 'true');
  editor.focusCboxFromTouch(end(point()), 3, el);
  assert.equal(el.focuses, 0);
  assert.equal(editor.caretMoves, 0);
  assert.equal(timers.size, 0);
});

for (const held of [false, true]) test(`scrolling ${held ? 'after' : 'before'} the hold timer keeps editing off until release`, () => {
  const { editor, el } = row();
  editor.cboxTextTouchStart(touch(point()), 3, el);
  if (held) advance(300);
  editor.cboxTextTouchMove(touch(point(100, 160)), 3, el);
  advance(400);
  assert.equal(el.contentEditable, 'false');
  editor.focusCboxFromTouch(end(point(100, 160)), 3, el);
  assert.equal(el.contentEditable, 'true');
  assert.equal(el.focuses, 0);
  assert.equal(editor.caretMoves, 0);
});

test('native selection and selection-handle movement survive release', () => {
  const { editor, el } = row();
  editor.cboxTextTouchStart(touch(point()), 3, el);
  advance(300);
  const originalSelection = select(el);
  fakeDocument.activeElement = el;
  editor.cboxTextTouchMove(touch(point(100, 160)), 3, el);
  assert.equal(el.contentEditable, 'true');
  editor.focusCboxFromTouch(end(point(100, 160)), 3, el);
  assert.equal(selection, originalSelection);
  assert.equal(el.blurs, 0);
  assert.equal(editor.caretMoves, 0);
});

test('a quick tap still focuses and places the caret', () => {
  const { editor, el } = row();
  editor.cboxTextTouchStart(touch(point()), 3, el);
  advance(100);
  editor.focusCboxFromTouch(end(point()), 3, el);
  assert.equal(el.contentEditable, 'true');
  assert.equal(el.focuses, 1);
  assert.equal(editor.caretMoves, 1);
  advance(400);
  assert.equal(editor.caretMoves, 1);
});

test('a normal tap can dismiss a selection that already existed at touch start', () => {
  const { editor, el } = row();
  select(el);
  fakeDocument.activeElement = el;
  editor.cboxTextTouchStart(touch(point()), 3, el);
  editor.focusCboxFromTouch(end(point()), 3, el);
  assert.equal(editor.caretMoves, 1);
});

test('a native menu opening before the timer restores editing and owns the release', () => {
  const { editor, el } = row();
  editor.cboxTextTouchStart(touch(point()), 3, el);
  editor.cboxTextContextMenu(3, el);
  assert.equal(el.contentEditable, 'true');
  assert.equal(timers.size, 0);
  editor.focusCboxFromTouch(end(point()), 3, el);
  assert.equal(el.focuses, 0);
  assert.equal(editor.caretMoves, 0);
});

test('an already-focused field stays editable during scrolling', () => {
  const { editor, el } = row();
  fakeDocument.activeElement = el;
  editor.cboxTextTouchStart(touch(point()), 3, el);
  editor.cboxTextTouchMove(touch(point(100, 160)), 3, el);
  editor.focusCboxFromTouch(end(point(100, 160)), 3, el);
  assert.equal(el.contentEditable, 'true');
  assert.equal(el.blurs, 0);
  assert.equal(editor.caretMoves, 0);
});

test('cancel and replacement touches restore the old field and cancel old timers', () => {
  const { editor, el } = row();
  editor.cboxTextTouchStart(touch(point()), 3, el);
  const next = { ...el };
  editor.cboxTextTouchStart(touch(point(100, 100, 2)), 4, next);
  assert.equal(el.contentEditable, 'true');
  assert.equal(next.contentEditable, 'false');
  assert.equal(timers.size, 1);
  editor.cboxTextTouchCancel(3, el); // A stale cancel must not cancel the new row.
  assert.equal(timers.size, 1);
  editor.cboxTextTouchCancel(4, next);
  assert.equal(next.contentEditable, 'true');
  assert.equal(timers.size, 0);
});

test('multiple fingers cancel the gesture without focusing a field', () => {
  const { editor, el } = row();
  editor.cboxTextTouchStart(touch(point()), 3, el);
  editor.cboxTextTouchMove(touch(point(), point(120, 100, 2)), 3, el);
  assert.equal(el.contentEditable, 'true');
  assert.equal(timers.size, 0);
  editor.focusCboxFromTouch(end(point()), 3, el);
  assert.equal(el.focuses, 0);
});

test('a removed field cannot be activated by its pending timer', () => {
  const { editor, el } = row();
  editor.cboxTextTouchStart(touch(point()), 3, el);
  el.isConnected = false;
  advance(300);
  assert.equal(editor.cboxTextTouch, undefined);
  assert.equal(el.contentEditable, 'true');
  assert.equal(el.focuses, 0);
});

test('the delayed focus handler leaves native long-press selection alone', () => {
  const { editor, el } = row();
  editor.cboxTextTouchStart(touch(point()), 3, el);
  advance(300);
  const originalSelection = select(el);
  fakeDocument.activeElement = el;
  editor.cboxInputFocus({ target: el });
  advance(0);
  assert.equal(selection, originalSelection);
  assert.equal(editor.caretMoves, 0);
});

test('closing an editor restores the field and cancels its hold timer', () => {
  const { editor, el } = row();
  editor.notePlaceholder = { nativeElement: {} };
  editor.noteMain = { nativeElement: {} };
  editor.cboxTextTouchStart(touch(point()), 3, el);
  editor.toggleNoteVisibility(false);
  assert.equal(el.contentEditable, 'true');
  assert.equal(timers.size, 0);
  assert.equal(editor.cboxTextTouch, undefined);
  assert.equal(editor.noteMain.nativeElement.hidden, true);
});

test('an explicit keyboard caret range still takes precedence over an old selection', () => {
  const { editor, el } = row();
  const selected = select(el);
  let restored;
  selected.removeAllRanges = () => {};
  selected.addRange = range => restored = range;
  const intended = { commonAncestorContainer: { owner: el } };
  editor.pendingCboxFocusRange = intended;
  fakeDocument.activeElement = el;
  editor.cboxInputFocus({ target: el });
  advance(0);
  assert.equal(restored, intended);
});
