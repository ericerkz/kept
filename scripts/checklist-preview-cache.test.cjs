// node --test scripts/checklist-preview-cache.test.cjs
// The notes grid measures each checklist row to decide how many fit on its
// card. Measuring sanitizes the row's HTML, and that ran for every visible row
// on every change detection pass, a large share of each pass on big libraries
// (#228, #238). It's now done once per row until the row's text changes.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const ts = require('typescript');

let sanitized = 0;
function load(file) {
  const exports = {};
  const decorator = () => value => value;
  vm.runInNewContext(ts.transpileModule(fs.readFileSync(file, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, experimentalDecorators: true }
  }).outputText, {
    exports, console, document: {}, window: {}, setTimeout, clearTimeout, WeakMap,
    require(id) {
      if (id === '@angular/core') return { Component: decorator, ViewChild: () => () => {}, ViewChildren: () => () => {}, HostListener: () => () => {} };
      if (id.endsWith('/i18n/messages')) return require('../test-support/i18n.cjs');
      if (id.endsWith('/note-html')) return {
        sanitizeNoteHtml: html => { sanitized++; return html; },
        createNoteHtmlContainer: () => ({ set innerHTML(html) { this.textContent = String(html).replace(/<[^>]+>/g, ''); } }),
        hasJoinedNoteUrls: () => false
      };
      if (id === 'rxjs') return { filter() {}, first() {}, timeout() {} };
      return new Proxy({}, { get: () => function () {} });
    }
  });
  return exports;
}
const { NotesComponent } = load('src/app/components/notes/notes.component.ts');
const grid = Object.create(NotesComponent.prototype);
const row = (id, data) => ({ id, data, done: false, indentLevel: 0 });

test('rows are measured once, not on every pass', () => {
  const items = [row(1, 'Milk'), row(2, 'Bread'), row(3, 'Eggs')];
  sanitized = 0;
  const first = grid.overviewChecklistPreview(items);
  assert.equal(sanitized, 3);
  for (let pass = 0; pass < 50; pass++) assert.deepEqual(grid.overviewChecklistPreview(items), first);
  assert.equal(sanitized, 3, 'later passes reuse the measurements');
});

test('a row is measured again once its text changes, so the card stays right', () => {
  const long = 'A very long checklist item that certainly wraps onto three lines of its card';
  const items = Array.from({ length: 7 }, (_, index) => row(index, 'Short'));
  assert.equal(grid.overviewChecklistPreview(items).items.length, 7);
  items[0].data = long;
  items[1].data = long;
  items[2].data = long;
  items[3].data = long;
  const preview = grid.overviewChecklistPreview(items);
  assert.equal(preview.items.length, 3, 'three 3-line rows fill the 11-line budget before a fourth fits');
  assert.equal(preview.more, 4);
});
