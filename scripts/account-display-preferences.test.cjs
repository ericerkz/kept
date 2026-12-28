const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const ts = require('typescript');
const { BehaviorSubject } = require('rxjs');

// 24-hour time and moving completed checklist items follow the account where
// the server supports it. A choice made on a device before then is copied up
// once, and older servers keep the device's choice.
const source = ts.transpileModule(fs.readFileSync('src/app/services/user-preferences.service.ts', 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, experimentalDecorators: true }
}).outputText;

function device(saved) {
  const storage = new Map(saved ? [['kept_user_preferences', JSON.stringify(saved)]] : []);
  return { storage, open(auth) {
    const exports = {};
    vm.runInNewContext(source, { exports, localStorage: { getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value) },
      require(name) {
        if (name === '@angular/core') return { Injectable: () => value => value };
        if (name === 'rxjs') return { BehaviorSubject };
        if (name === '../utils/brand-icons') return { applyBrandIcons: () => {} };
        if (name === '../utils/native-text-size') return { shareNoteTextSize: () => {} };
        return {};
      } });
    return new exports.UserPreferencesService(auth);
  } };
}
function account(fields) {
  const auth = { isLocal: false, saved: [], loadAccountPreferences: async () => {},
    updateAccountPreferences: async patch => { auth.saved.push(patch); auth.accessChanges$.next({ ...auth.currentUser, ...patch }); } };
  auth.accessChanges$ = new BehaviorSubject(null);
  auth.signIn = user => { auth.currentUser = user; auth.accessChanges$.next(user); };
  auth.accessChanges$.subscribe(user => { if (user) auth.currentUser = user; });
  auth.user = { token: 'one', ...fields };
  return auth;
}
const supported = { useTwentyFourHourTime: false, moveCompletedChecklistItemsToBottom: true };
const plain = value => JSON.parse(JSON.stringify(value)); // objects from the sandbox compare by value

test('a choice made on this device is copied to the account once, and the account decides after that', async () => {
  const phone = device({ useTwentyFourHourTime: true, moveCompletedChecklistItemsToBottom: false });
  const auth = account(supported);
  const prefs = phone.open(auth);
  auth.signIn(auth.user);
  assert.deepEqual(plain(auth.saved), [{ useTwentyFourHourTime: true, moveCompletedChecklistItemsToBottom: false }]);
  assert.equal(prefs.value.useTwentyFourHourTime, true);
  assert.equal(prefs.value.moveCompletedChecklistItemsToBottom, false);
  // Changed on another device: this one follows, and never copies its old choice again.
  auth.signIn({ ...auth.currentUser, useTwentyFourHourTime: false, moveCompletedChecklistItemsToBottom: true });
  assert.equal(prefs.value.useTwentyFourHourTime, false);
  assert.equal(prefs.value.moveCompletedChecklistItemsToBottom, true);
  const again = account(supported);
  const reopened = phone.open(again);
  again.signIn(again.user);
  assert.deepEqual(plain(again.saved), [], 'nothing is copied a second time');
  assert.equal(reopened.value.useTwentyFourHourTime, false);
});

test('a choice the account already has is kept, and a device left on the defaults copies nothing', () => {
  const laptop = device({ useTwentyFourHourTime: true });
  const auth = account({ useTwentyFourHourTime: false, moveCompletedChecklistItemsToBottom: false });
  const prefs = laptop.open(auth);
  auth.signIn(auth.user);
  assert.deepEqual(plain(auth.saved), [{ useTwentyFourHourTime: true }], 'only the setting still at its default is copied');
  assert.equal(prefs.value.moveCompletedChecklistItemsToBottom, false);
  const fresh = device();
  const other = account({ useTwentyFourHourTime: true, moveCompletedChecklistItemsToBottom: true });
  const freshPrefs = fresh.open(other);
  other.signIn(other.user);
  assert.deepEqual(plain(other.saved), []);
  assert.equal(freshPrefs.value.useTwentyFourHourTime, true, 'a new device shows the account choice');
});

test('a second person signing in on a shared device gets their own choices', () => {
  const tablet = device({ useTwentyFourHourTime: true });
  const first = account(supported);
  tablet.open(first);
  first.signIn(first.user);
  assert.deepEqual(plain(first.saved), [{ useTwentyFourHourTime: true }]);
  const second = account(supported);
  const prefs = tablet.open(second);
  second.signIn({ ...second.user, token: 'two' });
  assert.deepEqual(plain(second.saved), []);
  assert.equal(prefs.value.useTwentyFourHourTime, false);
});

test('servers that keep these on each device keep using the device choice', async () => {
  const phone = device({ useTwentyFourHourTime: true });
  const auth = account({});
  const prefs = phone.open(auth);
  auth.signIn(auth.user);
  assert.equal(prefs.value.useTwentyFourHourTime, true);
  await prefs.updateAccountDisplay({ moveCompletedChecklistItemsToBottom: false });
  assert.deepEqual(plain(auth.saved), [], 'nothing is sent to a server that would ignore it');
  assert.equal(prefs.value.moveCompletedChecklistItemsToBottom, false);
  assert.equal(phone.storage.get('kept_display_preferences_copied_to_account'), undefined, 'the copy still happens once the server supports it');
});

test('a change is saved to the account, and undone if saving fails', async () => {
  const auth = account(supported);
  const prefs = device().open(auth);
  auth.signIn(auth.user);
  await prefs.updateAccountDisplay({ useTwentyFourHourTime: true });
  assert.deepEqual(plain(auth.saved), [{ useTwentyFourHourTime: true }]);
  auth.updateAccountPreferences = async () => { throw new Error('offline'); };
  await assert.rejects(prefs.updateAccountDisplay({ useTwentyFourHourTime: false }), /offline/);
  assert.equal(prefs.value.useTwentyFourHourTime, true);
});
