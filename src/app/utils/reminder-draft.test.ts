import { test } from 'node:test';
import assert from 'node:assert/strict';
import { reminderDraft } from './reminder-draft.ts';

test('a reminder fills its dialog in, in local time', () => {
  const due = new Date(2027, 0, 5, 9, 5).toISOString();
  assert.deepEqual(reminderDraft({ dueAtUtc: due, repeatRule: null }), { date: '2027-01-05', time: '09:05', repeatType: 'none', repeatDays: 2, moveToTop: false });
  // Stored as text, or an object for a note that hasn't been saved yet.
  for (const rule of [{ type: 'custom_days', intervalDays: 10, moveToTopOnTrigger: true }, '{"type":"custom_days","intervalDays":10,"moveToTopOnTrigger":true}'])
    assert.deepEqual(reminderDraft({ dueAtUtc: due, repeatRule: rule as any }), { date: '2027-01-05', time: '09:05', repeatType: 'custom_days', repeatDays: 10, moveToTop: true });
  assert.equal(reminderDraft({ dueAtUtc: due, repeatRule: '{"type":"none","moveToTopOnTrigger":true}' }).moveToTop, true);
  assert.equal(reminderDraft({ dueAtUtc: due, repeatRule: 'not json' }).repeatType, 'none');
  assert.equal(reminderDraft({ dueAtUtc: null }).date, '');
});
