// node --test server/duplicate-users.test.js
// #209: a username or email that's already in use is refused with a clear
// message, ignoring case, wherever an account is created.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { startFixture } = require('../test-support/session-fixture.cjs');

test('duplicate usernames and emails are refused with a clear message', async t => {
  const mail = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'kept-duplicate-users-')), 'mail.jsonl');
  const fixture = await startFixture({ env: { KEPT_TEST_MAIL_CAPTURE_FILE: mail } });
  t.after(() => fixture.close());
  const call = async (pathname, { body, method = body ? 'POST' : 'GET', token } = {}) => {
    const response = await fetch(fixture.origin + '/api' + pathname, { method,
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, body: await response.json().catch(() => null) };
  };
  await call('/setup/admin', { body: { username: 'admin', password: 'admin-test-password' } });
  const token = (await call('/auth/login', { body: { username: 'admin', password: 'admin-test-password' } })).body.token;
  const create = body => call('/users', { token, body: { password: 'member-test-password', role: 'user', ...body } });

  assert.equal((await create({ username: 'jdoe', email: 'jdoe@example.com' })).status, 201);

  const sameName = await create({ username: 'JDoe', email: 'someone@example.com' });
  assert.deepEqual([sameName.status, sameName.body.error], [409, 'That username is already taken.']);

  const sameEmail = await create({ username: 'jane', email: '  JDoe@Example.com ' });
  assert.deepEqual([sameEmail.status, sameEmail.body.error], [409, 'An account with that email address already exists.']);

  assert.equal((await create({ username: 'jane', email: 'jane@example.com' })).status, 201, 'unique details still work');
  assert.equal((await create({ username: 'noemail' })).status, 201, 'email stays optional');
  assert.equal((await create({ username: 'noemail2' })).status, 201, 'accounts without an email are not duplicates of each other');

  // Self-registration.
  await call('/settings/registration', { method: 'PATCH', token, body: { selfRegistrationEnabled: true, requireApproval: false } });
  const registered = await call('/auth/register', { body: { username: 'visitor', email: 'JANE@example.com', password: 'visitor-test-password' } });
  assert.deepEqual([registered.status, registered.body.error], [409, 'An account with that email address already exists.']);
  const taken = await call('/auth/register', { body: { username: 'Jane', email: 'visitor@example.com', password: 'visitor-test-password' } });
  assert.deepEqual([taken.status, taken.body.error], [409, 'That username is already taken.']);

  // Inviting someone who already has an account.
  assert.equal((await call('/settings/invites', { method: 'PATCH', token, body: { inviteByEmailEnabled: true } })).status, 200);
  const invite = await call('/users/invite', { token, body: { email: 'Jane@Example.com' } });
  assert.deepEqual([invite.status, invite.body.error], [409, 'An account with that email address already exists.']);
  assert.equal((await call('/users/invite', { token, body: { email: 'new.person@example.com' } })).status, 201);

  const accounts = await fixture.sql('SELECT username FROM users ORDER BY id');
  assert.deepEqual(accounts.map(row => row.username), ['admin', 'jdoe', 'jane', 'noemail', 'noemail2']);
});
