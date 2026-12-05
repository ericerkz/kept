// node --test server/sync-compression.test.js
// #207: full sync downloads of big libraries are gzipped for clients that
// accept it, so a home server's upload isn't the bottleneck.
const assert = require('node:assert/strict');
const http = require('node:http');
const zlib = require('node:zlib');
const { test } = require('node:test');
const { startFixture } = require('../test-support/session-fixture.cjs');

function rawGet(origin, path, headers) {
  return new Promise((resolve, reject) => {
    http.get(origin + path, { headers }, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('end', () => resolve({ status: response.statusCode, headers: response.headers, body: Buffer.concat(chunks) }));
    }).on('error', reject);
  });
}

test('large sync responses are gzipped when accepted; small ones and other clients get plain JSON', async t => {
  const fixture = await startFixture();
  t.after(() => fixture.close());
  const call = async (path, body, token) => (await fetch(fixture.origin + '/api' + path, { method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) })).json();
  const owner = { username: 'compress', password: 'compress-test-password' };
  await call('/setup/admin', owner);
  const { token } = await call('/auth/login', owner);
  const auth = { Authorization: `Bearer ${token}` };
  const smallChanges = await rawGet(fixture.origin, '/api/sync/changes?cursor=0&protocolVersion=2', { ...auth, 'Accept-Encoding': 'gzip' });
  assert.equal(smallChanges.headers['content-encoding'], undefined, 'small responses are not worth compressing');
  for (let i = 0; i < 60; i++) await call('/notes', { noteTitle: `Note ${i}`, noteBody: `<p>${'Plenty of words in this note. '.repeat(40)}</p>`, isCbox: false, labels: [], images: [] }, token);

  const plain = await rawGet(fixture.origin, '/api/sync/bootstrap?protocolVersion=2', auth);
  assert.equal(plain.headers['content-encoding'], undefined, 'clients that don\'t accept gzip get plain JSON');
  const expected = JSON.parse(plain.body.toString());
  assert.equal(expected.notes.length, 60);

  const gzipped = await rawGet(fixture.origin, '/api/sync/bootstrap?protocolVersion=2', { ...auth, 'Accept-Encoding': 'gzip, deflate, br' });
  assert.equal(gzipped.status, 200);
  assert.equal(gzipped.headers['content-encoding'], 'gzip');
  assert.match(gzipped.headers['content-type'], /application\/json/);
  assert.match(gzipped.headers.vary || '', /Accept-Encoding/i);
  assert.ok(gzipped.body.length * 4 < plain.body.length, `${gzipped.body.length} bytes gzipped vs ${plain.body.length}`);
  const unpacked = JSON.parse(zlib.gunzipSync(gzipped.body).toString());
  assert.deepEqual(unpacked.notes.map(note => note.syncId), expected.notes.map(note => note.syncId));

  // Encoding negotiation: an explicit refusal or a preference for identity wins.
  for (const header of ['gzip;q=0', 'gzip;q=0, identity', '*;q=0, identity', 'identity', 'br', 'gzip;q=0.5, identity']) {
    const refused = await rawGet(fixture.origin, '/api/sync/bootstrap?protocolVersion=2', { ...auth, 'Accept-Encoding': header });
    assert.equal(refused.headers['content-encoding'], undefined, `"${header}" gets plain JSON`);
    assert.equal(JSON.parse(refused.body.toString()).notes.length, 60);
  }
  for (const header of ['GZIP', '*', 'deflate, gzip;q=0.5', 'gzip;q=1, identity;q=0.5']) {
    const accepted = await rawGet(fixture.origin, '/api/sync/bootstrap?protocolVersion=2', { ...auth, 'Accept-Encoding': header });
    assert.equal(accepted.headers['content-encoding'], 'gzip', `"${header}" gets gzip`);
  }

  const changes = await rawGet(fixture.origin, '/api/sync/changes?cursor=0&protocolVersion=2&limit=500', { ...auth, 'Accept-Encoding': 'gzip' });
  assert.equal(changes.headers['content-encoding'], 'gzip', 'the change feed is compressed too');
  assert.ok(JSON.parse(zlib.gunzipSync(changes.body).toString()).changes.length >= 60);
  // Ordinary clients (fetch) decompress transparently.
  assert.equal((await (await fetch(fixture.origin + '/api/sync/bootstrap?protocolVersion=2', { headers: auth })).json()).notes.length, 60);
});
