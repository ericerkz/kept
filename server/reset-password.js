// Sets a new password for an account from the server itself, for when no admin
// can sign in to do it (#268):
//
//   docker exec -it kept-app node server/reset-password.js [username] [--turn-off-2fa]
//
// Running it takes access to Kept's database, so it grants nothing that access
// doesn't already. The password is asked for, never an argument: arguments end
// up in the shell's history and in the list of running processes.
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const readline = require('readline');
const sqlite3 = require('sqlite3');
const { hashPassword } = require('./password-hash');

const COMMAND = 'docker exec -it kept-app node server/reset-password.js';
const dbPath = process.env.SQLITE_PATH || path.join(process.env.DATA_DIR || path.join(__dirname, '..', 'data'), 'kept.sqlite');

class Refused extends Error {}

// Asks without showing what's typed.
function askPassword(question) {
  return new Promise((resolve, reject) => {
    const prompt = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true, historySize: 0 });
    let answered = false;
    prompt.question(question, answer => { answered = true; prompt.close(); process.stdout.write('\n'); resolve(answer); });
    prompt._writeToOutput = () => {};
    prompt.on('close', () => { if (!answered) { process.stdout.write('\n'); reject(new Refused('Nothing was changed.')); } });
  });
}

// From a script: printf '%s' "$PASSWORD" | docker exec -i …
async function pipedPassword() {
  let text = '';
  for await (const chunk of process.stdin) text += chunk;
  return text.replace(/\r?\n$/, '');
}

async function main() {
  const args = process.argv.slice(2);
  const turnOff2fa = args.includes('--turn-off-2fa');
  const unknown = args.find(arg => arg.startsWith('-') && arg !== '--turn-off-2fa');
  const names = args.filter(arg => !arg.startsWith('-'));
  if (unknown || names.length > 1) throw new Refused(`Usage: ${COMMAND} <username> [--turn-off-2fa]`);
  if (!fs.existsSync(dbPath)) throw new Refused(`There is no Kept database at ${dbPath}. Run this where Kept runs, with the same SQLITE_PATH or DATA_DIR.`);

  const db = await new Promise((resolve, reject) => {
    const connection = new sqlite3.Database(dbPath, sqlite3.OPEN_READWRITE, error => error ? reject(error) : resolve(connection));
  });
  // Kept is usually running, and may be saving something.
  db.configure('busyTimeout', 10_000);
  const all = (sql, params = []) => new Promise((resolve, reject) => db.all(sql, params, (error, rows) => error ? reject(error) : resolve(rows)));
  const run = (sql, params = []) => new Promise((resolve, reject) => db.run(sql, params, error => error ? reject(error) : resolve()));
  try {
    const users = await all('SELECT id, username, displayName, role, enabled, totpEnabled FROM users ORDER BY id');
    const list = () => users.map(user => `  ${user.username}${user.displayName && user.displayName !== user.username ? ` (${user.displayName})` : ''}${
      [user.role === 'admin' && 'admin', user.totpEnabled && 'two-factor sign-in on', !user.enabled && 'disabled'].filter(Boolean).map(note => ` - ${note}`).join('')}`).join('\n');
    if (!users.length) throw new Refused('This server has no accounts yet. Open Kept in a browser to set it up.');
    if (!names.length) {
      console.log(`Accounts on this server:\n${list()}\n\nTo set a new password: ${COMMAND} <username>`);
      return;
    }
    const username = names[0].trim().toLowerCase();
    const user = users.find(item => item.username === username);
    if (!user) throw new Refused(`There is no account called "${username}". Accounts on this server:\n${list()}`);

    let password;
    if (process.stdin.isTTY) {
      password = await askPassword(`New password for ${user.username} (at least 8 characters, not shown as you type): `);
      if (password.length < 8) throw new Refused('The password must be at least 8 characters. Nothing was changed.');
      if (password !== await askPassword('The same password again: ')) throw new Refused('The passwords are different. Nothing was changed.');
    } else {
      password = await pipedPassword();
      if (!password) throw new Refused(`No password was given. Add -it so it can be asked for: ${COMMAND} ${user.username}`);
      if (password.length < 8) throw new Refused('The password must be at least 8 characters. Nothing was changed.');
    }

    const salt = crypto.randomBytes(16).toString('hex');
    await run('BEGIN IMMEDIATE');
    try {
      await run('UPDATE users SET passwordHash = ?, passwordSalt = ? WHERE id = ?', [hashPassword(password, salt), salt, user.id]);
      if (turnOff2fa) await run('UPDATE users SET totpSecret = NULL, totpBackupCodes = NULL, totpEnabled = 0 WHERE id = ?', [user.id]);
      await run('DELETE FROM sessions WHERE userId = ?', [user.id]);
      await run('COMMIT');
    } catch (error) { await run('ROLLBACK').catch(() => {}); throw error; }

    console.log(`The password for ${user.username} has been changed, and the account is signed out everywhere.`);
    if (turnOff2fa) console.log(user.totpEnabled ? 'Two-factor sign-in is now off. Turn it on again in Settings.' : 'Two-factor sign-in was already off.');
    else if (user.totpEnabled) console.log('Two-factor sign-in is still on. If you have lost it and your backup codes, run this again with --turn-off-2fa.');
    if (!user.enabled) console.log('This account is disabled, so an admin has to enable it before it can be used.');
    if (['1', 'true'].includes(String(process.env.KEPT_DISABLE_PASSWORD_LOGIN || '').trim().toLowerCase())) console.log('Password sign-in is turned off on this server (KEPT_DISABLE_PASSWORD_LOGIN), so the password works only once that is removed.');
  } finally { await new Promise(resolve => db.close(resolve)); }
}

main().catch(error => {
  console.error(error instanceof Refused ? error.message : `The password could not be changed: ${error.message}`);
  process.exitCode = 1;
});
