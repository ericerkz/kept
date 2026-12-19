const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const ts = require('typescript');

// Opening the app with a library whose photos aren't all kept on the device
// must show the notes at once, not after downloading every missing photo (#231).
function loadClass(file, name, navigator) {
  const exports = {};
  const decorator = () => value => value;
  vm.runInNewContext(ts.transpileModule(fs.readFileSync(file, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, experimentalDecorators: true }
  }).outputText, { exports, navigator, console: { ...console, error() {} }, require(id) {
    if (id === '@angular/core') return { Injectable: decorator };
    if (id === '@capacitor/core') return { registerPlugin: () => ({}) };
    if (id.endsWith('/i18n/messages')) return require('../test-support/i18n.cjs');
    return {};
  } });
  return exports[name];
}
const Notes = loadClass('src/app/services/notes.service.ts', 'NotesService', { onLine: true });

const kept = '/api/uploads/images/kept.jpg';
const missing = ['/api/uploads/images/missing-1.jpg', '/api/uploads/images/missing-2.jpg'];
const library = [
  { id: 1, syncId: 'a', pinned: true, sortOrder: 1, noteBody: `<p>Kept</p><img src="${kept}">`, images: [] },
  { id: 2, syncId: 'b', pinned: false, sortOrder: 3, noteBody: '', images: [{ id: 'img', dataUrl: missing[0] }] },
  { id: 3, syncId: 'c', pinned: false, sortOrder: 2, noteBody: `<img src="${missing[1]}">`, images: [] }
];

function service() {
  const notes = Object.create(Notes.prototype);
  const calls = { downloads: [], queued: [], published: [] };
  Object.assign(notes, {
    notesList$: { value: null }, cachedNotesPublishVersion: 0,
    auth: {
      isLocal: false, usesBrowserSession: false,
      canonicalImageUrl: url => url, authenticatedImageUrl: url => url,
      // A slow server: no photo download ever finishes during the test.
      prepareImageUrl: url => { calls.downloads.push(url); return new Promise(() => {}); }
    },
    offlineSync: {
      partition: 'p', generation: 1, writesLocally: true,
      keepNoteMediaOffline: list => calls.queued.push(Array.from(list, note => note.id))
    },
    offlineStore: {
      listNotes: async () => library.map(note => ({ ...note })),
      getNotesBySyncIds: async (_partition, ids) => library.filter(note => ids.includes(note.syncId)).map(note => ({ ...note })),
      offlineMediaUrl: async (_partition, url) => url === kept ? 'blob:kept' : url
    },
    withOptimisticNotes: list => list,
    publishNotes(list) { calls.published.push(list); notes.notesList$.value = list; }
  });
  return { notes, calls };
}

test('cached notes appear without waiting for photos the device has not kept yet', async () => {
  const { notes, calls } = service();
  const shown = await Promise.race([
    notes.publishCachedNotes('').then(() => true),
    new Promise(resolve => setTimeout(() => resolve(false), 500))
  ]);
  assert.equal(shown, true, 'showing the notes must not wait on photo downloads');
  assert.equal(calls.downloads.length, 0, 'no photo is downloaded before the notes appear');
  const published = calls.published.at(-1);
  assert.deepEqual(Array.from(published, note => note.id), [1, 2, 3]);
  assert.match(published[0].noteBody, /blob:kept/, 'a photo kept on the device is shown from it');
  assert.equal(published[1].images[0].dataUrl, missing[0], 'a missing photo keeps its address for the card to fetch');
  assert.match(published[2].noteBody, new RegExp(missing[1]));
});

test('opening the app queues the photos it has not kept yet, top of the list first, once per library', async () => {
  const { notes, calls } = service();
  await notes.publishCachedNotes('');
  assert.deepEqual(calls.queued, [[1, 2, 3]]);
  await notes.publishCachedNotes('');
  await notes.publishCachedNotes('', { noteSyncIds: ['b'] });
  assert.equal(calls.queued.length, 1, 'later reads of the same library do not queue everything again');
  notes.offlineSync.generation = 2;
  await notes.publishCachedNotes('');
  assert.equal(calls.queued.length, 2, 'a different library queues its own photos');
});

test('opening a note fetches only that note\'s missing photos for the editor', async () => {
  const { notes, calls } = service();
  await notes.publishCachedNotes('');
  const opened = notes.withOfflineMedia(calls.published.at(-1)[1]);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls.downloads, [missing[0]]);
  void opened;

  notes.offlineSync.writesLocally = false;
  const note = { id: 9, noteBody: `<img src="${missing[1]}">`, images: [] };
  assert.equal(await notes.withOfflineMedia(note), note, 'older servers keep their own image preparation');
});
