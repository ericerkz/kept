// node --test src/app/interfaces/workspace-rejection.test.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isPermanentRejection, VIEW_ONLY_ERROR } from './workspace.ts';

test('a save refused because the note is view only is dropped, not retried (#138)', () => {
  assert.equal(isPermanentRejection({ ok: false, status: 403, error: VIEW_ONLY_ERROR }, 'note.upsert'), true);
});

test('other refused note saves stay queued, so no edit is lost to a temporary refusal', () => {
  for (const outcome of [{ ok: false, status: 403, error: 'Note not accessible.' }, { ok: false, status: 403 }, { ok: false, status: 404, error: VIEW_ONLY_ERROR }]) {
    assert.equal(isPermanentRejection(outcome, 'note.upsert'), false, JSON.stringify(outcome));
  }
  assert.equal(isPermanentRejection({ ok: false, status: 403 }, 'note.delete'), true, 'deletions keep their existing rule');
});
