const test = require('node:test');
const assert = require('node:assert/strict');
const { startFixture } = require('../test-support/session-fixture.cjs');

const DAY = 24 * 60 * 60 * 1000;
const credentials = { username: 'owner', displayName: 'Owner', password: 'test-password-123' };
const daysLeft = iso => (Date.parse(iso) - Date.now()) / DAY;

async function call(fixture, route, { method = 'GET', body, headers = {}, status = 200 } = {}) {
  const response = await fetch(fixture.origin + route, {
    method, headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers },
    body: body ? JSON.stringify(body) : undefined
  });
  assert.equal(response.status, status, `${route}: ${await response.clone().text()}`);
  return response;
}
async function nativeSession(fixture) {
  await call(fixture, '/api/setup/admin', { method: 'POST', body: credentials, status: 201 });
  const { token } = await (await call(fixture, '/api/auth/login', { method: 'POST', body: credentials })).json();
  return { token, headers: { Authorization: `Bearer ${token}` } };
}
const storedExpiry = async (fixture, token) => (await fixture.sql('SELECT expiresAt FROM sessions WHERE token = ?', [token]))[0].expiresAt;
const setExpiry = (fixture, token, days) =>
  fixture.sql('UPDATE sessions SET expiresAt = ? WHERE token = ?', [new Date(Date.now() + days * DAY).toISOString(), token]);

test('sessions last 90 days by default and renew when used', async () => {
  const fixture = await startFixture();
  try {
    const { token, headers } = await nativeSession(fixture);
    assert.ok(Math.abs(daysLeft(await storedExpiry(fixture, token)) - 90) < 0.01);

    // A session from the old 30-day default is renewed on its next use.
    await setExpiry(fixture, token, 10);
    await call(fixture, '/api/notes', { headers });
    assert.ok(Math.abs(daysLeft(await storedExpiry(fixture, token)) - 90) < 0.01);

    // Renewed less than a day ago: left alone, so each request doesn't write.
    await setExpiry(fixture, token, 89.5);
    const before = await storedExpiry(fixture, token);
    await call(fixture, '/api/notes', { headers });
    assert.equal(await storedExpiry(fixture, token), before);

    // Expired sessions are not brought back.
    await setExpiry(fixture, token, -1);
    await call(fixture, '/api/notes', { headers, status: 401 });
    assert.ok(daysLeft(await storedExpiry(fixture, token)) < 0);
  } finally { await fixture.close(); }
});

test('a custom session length is used and applies to existing sessions', async () => {
  const fixture = await startFixture({ env: { KEPT_SESSION_TTL_DAYS: '14' } });
  try {
    const { token, headers } = await nativeSession(fixture);
    assert.ok(Math.abs(daysLeft(await storedExpiry(fixture, token)) - 14) < 0.01);

    // A session made under a longer setting is brought down to the new length.
    await setExpiry(fixture, token, 80);
    await call(fixture, '/api/notes', { headers });
    assert.ok(Math.abs(daysLeft(await storedExpiry(fixture, token)) - 14) < 0.01);
  } finally { await fixture.close(); }
});

test('browser sessions renew their cookie and stored session when used', async () => {
  const fixture = await startFixture();
  try {
    await call(fixture, '/api/setup/admin', { method: 'POST', body: credentials, status: 201 });
    let cookie = '';
    const anonymous = await call(fixture, '/api/auth/browser/session');
    cookie = anonymous.headers.get('set-cookie').split(';')[0];
    let csrf = (await anonymous.json()).csrfToken;
    const login = await call(fixture, '/api/auth/browser/login', { method: 'POST', body: credentials, headers: { Cookie: cookie, 'X-CSRF-Token': csrf } });
    cookie = login.headers.get('set-cookie').split(';')[0];

    await fixture.sql('UPDATE browser_sessions SET expiresAt = ?', [Date.now() + 10 * DAY]);
    await fixture.sql('UPDATE sessions SET expiresAt = ?', [new Date(Date.now() + 10 * DAY).toISOString()]);
    const used = await call(fixture, '/api/notes', { headers: { Cookie: cookie } });
    const expires = /Expires=([^;]+)/.exec(used.headers.get('set-cookie') || '')?.[1];
    assert.ok(expires, 'the cookie is sent again with a new end date');
    assert.ok(Math.abs(daysLeft(expires) - 90) < 0.01);
    const [stored] = await fixture.sql('SELECT expiresAt FROM browser_sessions');
    assert.ok(Math.abs((stored.expiresAt - Date.now()) / DAY - 90) < 0.01);
    const [token] = await fixture.sql('SELECT expiresAt FROM sessions');
    assert.ok(Math.abs(daysLeft(token.expiresAt) - 90) < 0.01);
  } finally { await fixture.close(); }
});
