// node --test src/app/utils/setup-token.test.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { captureSetupToken, setupToken } from './setup-token.ts';

function addressBar(pathname: string, hash: string, search = '') {
  const replaced: string[] = [];
  const state = { navigationId: 1 };
  return {
    replaced, state,
    location: { pathname, search, hash },
    history: { state, replaceState: (keptState: unknown, _title: string, url: string) => { assert.equal(keptState, state); replaced.push(url); } }
  };
}

test('leaves the address alone when the link has no setup token', () => {
  for (const hash of ['', '#', '#url=https%3A%2F%2Fexample.com&label=Read']) {
    const bar = addressBar('/new', hash);
    captureSetupToken(bar);
    assert.deepEqual(bar.replaced, []);
  }
  assert.equal(setupToken(), null);
});

test('keeps the token from a setup link and removes it from the address', () => {
  const bar = addressBar('/setup', '#token=one-time%2Btoken', '?from=provider');
  captureSetupToken(bar);
  assert.equal(setupToken(), 'one-time+token');
  assert.deepEqual(bar.replaced, ['/setup?from=provider']);
});

test('keeps the rest of the fragment when the token is only part of it', () => {
  const bar = addressBar('/', '#token=second&other=value');
  captureSetupToken(bar);
  assert.equal(setupToken(), 'second');
  assert.deepEqual(bar.replaced, ['/#other=value']);
});
