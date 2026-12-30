const { test } = require('node:test');
const assert = require('node:assert/strict');
const { startFixture } = require('../test-support/session-fixture.cjs');

test('audio attachments (#236)', async () => {
  const fixture = await startFixture();
  try {
    const credentials = { username: 'audio-owner', password: 'audio-attachment-password' };
    let token;
    const api = async (path, body) => {
      const form = body instanceof FormData;
      return fetch(`${fixture.origin}/api${path}`, { method: body ? 'POST' : 'GET',
        headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body && !form ? { 'Content-Type': 'application/json' } : {}) },
        body: body && !form ? JSON.stringify(body) : body });
    };
    await api('/setup/admin', credentials);
    token = (await (await api('/auth/login', credentials)).json()).token;
    // Apps only offer recording when the server says it takes audio.
    assert.equal((await (await api('/client/capabilities')).json()).audioAttachments, true);
    const note = await (await api('/notes', { noteTitle: 'Audio', noteBody: '', isCbox: false, labels: [], images: [] })).json();
    const upload = (name, type) => {
      const form = new FormData();
      form.append('file', new Blob(['not really audio'], { type }), name);
      return api(`/notes/${note.id}/attachments`, form);
    };
    for (const [name, type] of [['a.m4a', 'audio/mp4'], ['b.m4a', 'audio/x-m4a'], ['c.mp3', 'audio/mpeg'], ['d.wav', 'audio/wav'],
      ['e.ogg', 'audio/ogg'], ['f.aac', 'audio/aac'], ['g.flac', 'audio/flac']]) {
      const response = await upload(name, type);
      assert.equal(response.status, 201, `${name}: ${await response.clone().text()}`);
      const saved = await response.json();
      assert.equal(saved.originalName, name);
      const file = await api(`/attachments/${saved.id}`);
      // Audio is served like every other attachment: as a download, never as a page.
      assert.equal(file.headers.get('content-type'), 'application/octet-stream');
      assert.match(file.headers.get('content-disposition'), /^attachment;/);
      assert.equal(file.headers.get('x-content-type-options'), 'nosniff');
    }
    for (const [name, type] of [['a.mp3', 'audio/mp4'], ['a.html', 'audio/mp4'], ['a.mp4', 'video/mp4'], ['a.m4a', 'text/html'], ['a.svg', 'audio/mpeg']]) {
      const response = await upload(name, type);
      assert.equal(response.status, 400, `${name} as ${type} is refused`);
      assert.match((await response.json()).error, /not allowed/);
    }
  } finally { await (fixture.close || fixture.stop).call(fixture); }
});
