// node --test server/user-roles.test.js
// #210: admins can change another user's role after the account exists, but
// never in a way that leaves the server without a working administrator.
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { startFixture } = require('../test-support/session-fixture.cjs');

async function setup(t, env) {
  const fixture = await startFixture({ env });
  t.after(() => fixture.close());
  const call = async (pathname, { body, method = body ? 'POST' : 'GET', token } = {}) => {
    const response = await fetch(fixture.origin + '/api' + pathname, { method,
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, body: await response.json().catch(() => null) };
  };
  const login = async username => (await call('/auth/login', { body: { username, password: `${username}-test-password` } })).body.token;
  await call('/setup/admin', { body: { username: 'owner', password: 'owner-test-password' } });
  const owner = await login('owner');
  const make = async (username, role = 'user') => (await call('/users', { token: owner, body: { username, password: `${username}-test-password`, role } })).body;
  const setRole = (token, id, role) => call(`/users/${id}/role`, { method: 'PATCH', token, body: { role } });
  return { fixture, call, login, owner, make, setRole };
}

test('an admin can promote and demote other users, effective at once', async t => {
  const { call, login, owner, make, setRole } = await setup(t);
  const person = await make('person'), other = await make('other');
  const personToken = await login('person');
  assert.equal((await setRole(personToken, other.id, 'admin')).status, 403, 'regular users cannot change roles');

  const promoted = await setRole(owner, person.id, 'admin');
  assert.deepEqual([promoted.status, promoted.body.role], [200, 'admin']);
  assert.equal((await call('/users', { token: personToken })).status, 200, 'no need to sign in again');

  const demoted = await setRole(owner, person.id, 'user');
  assert.deepEqual([demoted.status, demoted.body.role], [200, 'user']);
  assert.equal((await call('/users', { token: personToken })).status, 403, 'admin access ends immediately');
  assert.equal((await setRole(owner, person.id, 'user')).status, 200, 'setting the same role again is harmless');
});

test('lockout paths are refused', async t => {
  const { fixture, login, owner, make, setRole } = await setup(t);
  const helper = await make('helper', 'admin'), person = await make('person');
  const helperToken = await login('helper');
  const ownerId = (await fixture.sql("SELECT id FROM users WHERE username = 'owner'"))[0].id;

  const self = await setRole(helperToken, helper.id, 'user');
  assert.deepEqual([self.status, self.body.error], [400, 'You cannot change your own role.']);
  const original = await setRole(helperToken, ownerId, 'user');
  assert.deepEqual([original.status, original.body.error], [403, 'The original administrator account must stay an administrator.']);
  assert.equal((await setRole(owner, person.id, 'superuser')).status, 400);
  assert.equal((await setRole(owner, 99999, 'admin')).status, 404);
  // "At least one administrator" is also enforced, but through the API it is
  // already covered: the admin making the change is always another admin.
});

test('with password sign-in off, the last admin linked to single sign-on stays an admin', async t => {
  const issuer = 'https://sso.example.test';
  const { fixture, login, make, setRole } = await setup(t, { KEPT_OIDC_ISSUER: issuer, KEPT_OIDC_CLIENT_ID: 'kept-test' });
  const linked = await make('linked', 'admin'), helper = await make('helper', 'admin'), person = await make('person');
  const now = new Date().toISOString();
  await fixture.sql('INSERT INTO oidc_identities(issuer,subject,userId,email,createdAt,updatedAt) VALUES(?,?,?,?,?,?)', [issuer, 'subject-1', linked.id, null, now, now]);
  const helperToken = await login('helper'); // before password sign-in goes away
  await fixture.restart({ KEPT_DISABLE_PASSWORD_LOGIN: '1' });

  const refused = await setRole(helperToken, linked.id, 'user');
  assert.deepEqual([refused.status, refused.body.error], [400, 'Password sign-in is off, so at least one administrator must be linked to single sign-on.']);
  // The issue's onboarding flow: promote someone who signed up with SSO.
  await fixture.sql('INSERT INTO oidc_identities(issuer,subject,userId,email,createdAt,updatedAt) VALUES(?,?,?,?,?,?)', [issuer, 'subject-2', person.id, null, now, now]);
  assert.equal((await setRole(helperToken, person.id, 'admin')).status, 200);
  assert.equal((await setRole(helperToken, linked.id, 'user')).status, 200, 'allowed once another linked admin exists');
  await fixture.restart(); // throws if the server would no longer start with password sign-in off
});
