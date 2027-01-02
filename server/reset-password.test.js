const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { existsSync } = require('node:fs');
const { spawn } = require('node:child_process');
const { startFixture } = require('../test-support/session-fixture.cjs');

// Runs the command beside the server, with what a script would pipe to it.
function reset(database, args, input = '', env = {}) {
  return new Promise(resolve => {
    const child = spawn(process.execPath, ['server/reset-password.js', ...args], { cwd: path.join(__dirname, '..'), env: { ...process.env, SQLITE_PATH: database, ...env } });
    let output = '';
    child.stdout.on('data', data => { output += data; });
    child.stderr.on('data', data => { output += data; });
    child.on('exit', code => resolve({ code, output }));
    child.stdin.end(input);
  });
}

test('a password is reset from the server while Kept runs (#268)', async () => {
  const fixture = await startFixture();
  const database = path.join(fixture.directory, 'test.sqlite');
  try {
    const json = { 'Content-Type': 'application/json' };
    const post = (route, body, headers = {}) => fetch(fixture.origin + '/api' + route, { method: 'POST', headers: { ...json, ...headers }, body: JSON.stringify(body) });
    const signIn = (username, password) => post('/auth/login', { username, password });
    assert.match((await reset(database, [])).output, /no accounts yet/);
    await post('/setup/admin', { username: 'Owner', displayName: 'The owner', password: 'forgotten-password' });
    const { token } = await (await signIn('owner', 'forgotten-password')).json();
    const auth = { Authorization: `Bearer ${token}` };
    assert.equal((await post('/users', { username: 'partner', displayName: 'partner', password: 'partner-password' }, auth)).status, 201);
    const partner = (await (await signIn('partner', 'partner-password')).json()).token;
    const works = async headers => (await fetch(fixture.origin + '/api/notes', { headers })).status;
    // A browser's session is a cookie, which has to stop working too.
    const anonymous = await fetch(fixture.origin + '/api/auth/browser/session');
    const { csrfToken } = await anonymous.json();
    const browser = await post('/auth/browser/login', { username: 'owner', password: 'forgotten-password' }, { Cookie: anonymous.headers.get('set-cookie').split(';')[0], 'X-CSRF-Token': csrfToken, Origin: fixture.origin });
    const cookie = { Cookie: browser.headers.get('set-cookie').split(';')[0] };
    assert.deepEqual([await works(auth), await works(cookie), await works({ Authorization: `Bearer ${partner}` })], [200, 200, 200]);

    const list = await reset(database, []);
    assert.equal(list.code, 0);
    assert.match(list.output, /^ {2}owner \(The owner\) - admin$/m);
    assert.match(list.output, /^ {2}partner$/m);

    // Nothing below changes anything.
    const before = await fixture.sql('SELECT * FROM users ORDER BY id');
    for (const [args, input, message] of [[['nobody'], 'a-new-password', /no account called "nobody"[\s\S]*partner/], [['owner'], '', /Add -it/], [['owner'], 'short', /at least 8 characters/],
      [['owner', 'partner'], 'a-new-password', /Usage/], [['owner', '--2fa'], 'a-new-password', /Usage/]]) {
      const refused = await reset(database, args, input);
      assert.equal(refused.code, 1, args.join(' '));
      assert.match(refused.output, message);
    }
    assert.deepEqual(await fixture.sql('SELECT * FROM users ORDER BY id'), before);
    const missing = path.join(fixture.directory, 'elsewhere.sqlite');
    assert.match((await reset(missing, ['owner'], 'a-new-password')).output, /no Kept database/);
    assert.equal(existsSync(missing), false, 'a wrong path leaves no empty database behind');

    // Typed in any case, as when signing in.
    await fixture.sql("UPDATE users SET totpEnabled = 1, totpSecret = 'x', totpBackupCodes = '[]' WHERE username = 'owner'");
    const done = await reset(database, ['OWNER'], 'a-new-password\n');
    assert.equal(done.code, 0, done.output);
    assert.match(done.output, /password for owner has been changed[\s\S]*Two-factor sign-in is still on/);
    assert.doesNotMatch(done.output, /a-new-password/);
    assert.deepEqual([await works(auth), await works(cookie), await works({ Authorization: `Bearer ${partner}` })], [401, 401, 200], 'only that account is signed out');
    assert.equal((await (await signIn('owner', 'a-new-password')).json()).requires2FA, true);

    const both = await reset(database, ['owner', '--turn-off-2fa'], 'another-password', { KEPT_DISABLE_PASSWORD_LOGIN: '1' });
    assert.match(both.output, /Two-factor sign-in is now off[\s\S]*KEPT_DISABLE_PASSWORD_LOGIN/);
    assert.equal((await signIn('owner', 'forgotten-password')).status, 401);
    assert.equal((await signIn('owner', 'another-password')).status, 200);
    assert.equal((await signIn('partner', 'partner-password')).status, 200, 'other accounts keep their password');
  } finally { await fixture.close(); }
});
