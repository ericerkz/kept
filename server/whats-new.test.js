// node --test server/whats-new.test.js
// On a managed server the host updates Kept, so its users never learn that a
// new version arrived. After an update, everyone on the server gets one
// dismissible line for a week: "Kept was updated to X · See what's new".
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { startFixture } = require('../test-support/session-fixture.cjs');
const { version: KEPT_VERSION } = require('../package.json');

const MANAGED = { KEPT_MANAGED_HOSTING: '1' };

async function setup(t, env = MANAGED) {
  const fixture = await startFixture({ env });
  t.after(() => fixture.close());
  const call = async (path, { body, method = body ? 'POST' : 'GET', token, status } = {}) => {
    const response = await fetch(fixture.origin + '/api' + path, { method,
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    if (status) assert.equal(response.status, status, `${method} ${path}`);
    else assert.ok(response.ok, `${method} ${path}: ${response.status}`);
    return response.json();
  };
  const setting = async key => (await fixture.sql('SELECT value FROM app_settings WHERE key = ?', [key]))[0]?.value ?? null;
  const setSetting = (key, value) => value === null
    ? fixture.sql('DELETE FROM app_settings WHERE key = ?', [key])
    : fixture.sql('INSERT OR REPLACE INTO app_settings (key, value) VALUES (?, ?)', [key, value]);
  return { fixture, call, setting, setSetting };
}

const signIn = async (call, username) => (await call('/auth/login', { body: { username, password: `${username}-test-password` } })).token;

test('startup notices an update only on a managed server that already has accounts', async t => {
  const { fixture, call, setting, setSetting } = await setup(t);
  // A brand-new server: no record and no accounts on its first start.
  assert.equal(await setting('last_run_version'), KEPT_VERSION);
  assert.equal(await setting('updated_to'), null);
  await call('/setup/admin', { body: { username: 'owner', password: 'owner-test-password' } });
  const owner = await signIn(call, 'owner');
  assert.equal(await call('/whats-new', { token: owner }), null);

  // An existing server starting the first release that keeps a record.
  await setSetting('last_run_version', null);
  await fixture.restart();
  assert.equal(JSON.parse(await setting('updated_to')).version, KEPT_VERSION);
  assert.deepEqual(await call('/whats-new', { token: owner }),
    { version: KEPT_VERSION, releaseUrl: `https://github.com/ericerkz/kept/releases/tag/v${KEPT_VERSION}` });

  // A newer version than the last run.
  await setSetting('updated_to', null);
  await setSetting('last_run_version', '1.0.0');
  await fixture.restart();
  assert.equal(JSON.parse(await setting('updated_to')).version, KEPT_VERSION);

  // The same version again, or a rollback, says nothing.
  for (const last of [KEPT_VERSION, '99.0.0']) {
    await setSetting('updated_to', null);
    await setSetting('last_run_version', last);
    await fixture.restart();
    assert.equal(await setting('updated_to'), null, `last run ${last}`);
    assert.equal(await setting('last_run_version'), KEPT_VERSION);
  }
});

test('the line shows for a week, per user, per version; never on self-hosted servers', async t => {
  const { fixture, call, setSetting } = await setup(t);
  await call('/setup/admin', { body: { username: 'owner', password: 'owner-test-password' } });
  const owner = await signIn(call, 'owner');
  await call('/users', { token: owner, body: { username: 'member', password: 'member-test-password' } });
  const member = await signIn(call, 'member');
  const updated = (version, daysAgo) => setSetting('updated_to', JSON.stringify({ version, at: new Date(Date.now() - daysAgo * 86400000).toISOString() }));

  await updated('1.9.9', 6);
  assert.equal((await call('/whats-new', { token: member })).version, '1.9.9', 'members see it too');
  await updated('1.9.9', 8);
  assert.equal(await call('/whats-new', { token: owner }), null, 'gone after 7 days');

  await updated('1.9.9', 0);
  await call('/whats-new/dismiss', { token: owner, body: { version: '1.9.9' } });
  assert.equal(await call('/whats-new', { token: owner }), null, 'dismissed for this user');
  assert.equal((await call('/whats-new', { token: member })).version, '1.9.9', 'still there for others');
  await updated('1.9.10', 0);
  assert.equal((await call('/whats-new', { token: owner })).version, '1.9.10', 'the next version shows again');

  await call('/whats-new/dismiss', { token: owner, body: { version: 'latest<script>' }, status: 400 });
  await call('/whats-new', { status: 401 });

  // Self-hosted: never, even with a record left behind.
  await fixture.restart({ KEPT_MANAGED_HOSTING: '0' });
  assert.equal(await call('/whats-new', { token: member }), null);
});

test('a self-hosted server keeps no record', async t => {
  const { setting } = await setup(t, {});
  assert.equal(await setting('last_run_version'), null);
  assert.equal(await setting('updated_to'), null);
});
