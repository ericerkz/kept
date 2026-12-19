const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const { sanitizeNoteContent } = require('../server/note-html');

// The example notes as the app builds them, checked against the server's real
// sanitizer: whatever the server strips would vanish once the note syncs.
const cache = new Map();
function load(file) {
  file = path.resolve(file);
  if (cache.has(file)) return cache.get(file);
  const exports = {};
  cache.set(file, exports);
  const compiled = ts.transpileModule(fs.readFileSync(file, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true }
  }).outputText;
  vm.runInNewContext(compiled, { exports, fetch, File, require(id) {
    if (!id.startsWith('.')) return require(id);
    const target = path.resolve(path.dirname(file), id);
    return target.endsWith('.json') ? require(target) : load(`${target}.ts`);
  } });
  return exports;
}
const demo = load('src/app/utils/demo-notes.ts');
const label = { id: 4, name: 'Sweet Thoughts' };
const album = [{ id: 'demo-album-1', dataUrl: '/api/uploads/images/abc.webp', name: 'aurora.webp', placement: 'bottom' }];
// Self-closing tags are the only formatting the sanitizer may change.
const normalized = html => String(html || '').replace(/\s*\/>/g, '>');
const imgSources = html => [...String(html || '').matchAll(/<img[^>]+src=["']([^"']+)["']/gi)].map(match => match[1]);
const variants = [createAll({ linkCard: true, albumImages: album }), createAll({ albumImages: album }), createAll()];
function createAll(options) { return demo.createDemoNotes(label, options); }

test('every example note keeps its images, inline images, pattern and text through the server sanitizer', () => {
  for (const notes of variants) for (const note of notes) {
    const saved = demo.demoNoteForSaving(note);
    const clean = sanitizeNoteContent(saved);
    assert.deepEqual(Array.from(clean.images, image => image.dataUrl), Array.from(saved.images, image => image.dataUrl), `${note.demoKey}: image addresses`);
    assert.deepEqual(imgSources(clean.noteBody), imgSources(saved.noteBody), `${note.demoKey}: inline images`);
    assert.equal(normalized(clean.noteBody), normalized(saved.noteBody), `${note.demoKey}: body`);
    if (Object.hasOwn(saved, 'pattern')) assert.equal(clean.pattern, saved.pattern, `${note.demoKey}: pattern`);
  }
});

test('the doodle is a PNG drawing, as the drawing editor saves', () => {
  const doodle = variants[0].find(note => note.demoKey === 'drawing');
  assert.deepEqual({ ...doodle.images[0], dataUrl: undefined },
    { id: 'drawing', name: 'Handwritten List|bg:rules', placement: 'top', dataUrl: undefined });
  assert.match(doodle.images[0].dataUrl, /^data:image\/png;base64,/);
  const png = Buffer.from(doodle.images[0].dataUrl.split(',')[1], 'base64');
  assert.equal(png.subarray(1, 4).toString(), 'PNG');
  assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [400, 400]);
});

test('each note has its own key, which is not saved, so seeding never depends on list order', () => {
  for (const notes of variants) {
    const keys = notes.map(note => note.demoKey);
    assert.equal(new Set(keys).size, keys.length);
    for (const key of ['reminder', 'files', 'album']) assert.ok(keys.includes(key));
    for (const note of notes) {
      assert.equal(note.isDemo, true);
      assert.equal('demoKey' in demo.demoNoteForSaving(note), false);
    }
  }
  assert.equal(variants[0].length, 11);
  assert.equal(variants[1].length, 10, 'without the link card');
});

test('the link card is only a link, so it shows as one large preview', () => {
  const [withCard, withoutCard] = variants;
  const card = withCard.find(note => note.demoKey === 'linkCard');
  assert.equal(card.noteTitle, '');
  assert.match(card.noteBody, /^https:\/\/[^\s<]+$/);
  assert.deepEqual([card.images.length, card.checkBoxes.length, card.isCbox, card.pinned], [0, 0, false, true]);
  const links = note => note.find(item => item.demoKey === 'links').noteBody;
  assert.match(links(withCard), /the card next to this one/);
  assert.doesNotMatch(links(withoutCard), /the card next to this one/, 'no reference to a card that is not there');
});

test('the album shows the photos it is given and every bundled photo exists', () => {
  assert.deepEqual(Array.from(variants[0].find(note => note.demoKey === 'album').images), album);
  assert.equal(variants[2].find(note => note.demoKey === 'album').images.length, 0);
  assert.equal(demo.demoAlbumPhotoFiles.length, 5);
  for (const name of demo.demoAlbumPhotoFiles) {
    const file = path.join('src/assets/images/demo-album', name);
    assert.ok(fs.statSync(file).size < 80 * 1024, `${name} stays small`);
  }
});
