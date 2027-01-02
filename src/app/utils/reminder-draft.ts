import type { ReminderI, ReminderRepeatRule, ReminderRepeatType } from '../interfaces/reminder';

// A reminder as its dialog shows it, in this device's own time.
export function reminderDraft(reminder: { dueAtUtc?: string | null; repeatRule?: ReminderI['repeatRule'] | ReminderRepeatRule }) {
  const two = (value: number) => String(value).padStart(2, '0');
  const due = reminder.dueAtUtc ? new Date(reminder.dueAtUtc) : undefined;
  let rule = reminder.repeatRule as string | Partial<ReminderRepeatRule> | null | undefined;
  if (typeof rule === 'string') try { rule = JSON.parse(rule) as Partial<ReminderRepeatRule>; } catch { rule = undefined; }
  return {
    date: due ? `${due.getFullYear()}-${two(due.getMonth() + 1)}-${two(due.getDate())}` : '',
    time: due ? `${two(due.getHours())}:${two(due.getMinutes())}` : '',
    repeatType: (rule?.type || 'none') as ReminderRepeatType,
    repeatDays: rule?.type === 'custom_days' ? Math.max(1, Number(rule.intervalDays) || 1) : 2,
    moveToTop: !!rule?.moveToTopOnTrigger
  };
}
