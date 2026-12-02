import { uiText } from 'src/app/i18n/messages';
import { LabelsService } from './labels.service';
import { AuthService } from './auth.service';
import { sanitizeNoteHtml } from '../utils/note-html';
import { newChecklistItemId } from '../../../shared/checklist-merge';
import { Injectable } from '@angular/core';
import {
  KeptAction,
  KeptActionPlan,
  KeptPlanExecution,
  KeptPlanValidation,
  SetReminderAction
} from '../interfaces/ai';
import { NoteI } from '../interfaces/notes';
import { NotesService } from './notes.service';
import { ReminderService } from './reminder.service';

const OFFLINE_ACTION_TYPES = new Set([
  'create_text_note',
  'create_todo_note',
  'set_reminder', 'append_to_note', 'add_checklist_items', 'add_labels', 'archive_note', 'trash_note'
]);

@Injectable({ providedIn: 'root' })
export class OfflineSmartCaptureService {
  constructor(
    private notes: NotesService,
    private reminders: ReminderService, private labels: LabelsService, private auth: AuthService
  ) {}

  validate(transcript: string, inputPlan: KeptActionPlan): KeptPlanValidation {
    const normalizedPlan = this.normalizePlan(transcript, inputPlan);
    const errors: string[] = [];
    const warnings = [uiText(this.auth.isLocal
      ? 'offline_smart_capture.smart_capture_will_save_these_changes_on_this_device'
      : 'offline_smart_capture.smart_capture_will_save_these_changes_on_this_device_and_sync_the')];
    let createdNoteAvailable = false;

    if (!normalizedPlan.actions.length) errors.push(uiText('offline_smart_capture.at_least_one_action_is_required'));

    normalizedPlan.actions.forEach((action, index) => {
      const label = `actions[${index}]`;
      if (!OFFLINE_ACTION_TYPES.has(action.type)) {
        errors.push(`${label}.type requires an internet connection.`);
        return;
      }

      if (['append_to_note','add_checklist_items','add_labels','archive_note','trash_note'].includes(action.type) && !Number.isSafeInteger(action.noteId)) errors.push(`${label}.noteId is required.`);
      if (action.type === 'create_text_note' && !this.actionTitle(action) && !this.actionText(action)) {
        errors.push(`${label}.title or text is required.`);
      }
      if (action.type === 'create_todo_note' && !this.checklistItems(action).length) {
        errors.push(`${label}.items are required.`);
      }
      if (action.type === 'set_reminder') {
        const reminder = action as SetReminderAction;
        if (!reminder.noteId && !createdNoteAvailable) {
          errors.push(`${label}.noteId is required unless a previous action creates a note.`);
        }
        if (!reminder.dueAtUtc && !this.isLocationReminder(reminder)) {
          errors.push(`${label} needs a date and time or a saved location.`);
        }
        if (reminder.dueAtUtc) {
          const due = new Date(reminder.dueAtUtc);
          if (Number.isNaN(due.getTime())) errors.push(`${label}.dueAtUtc must be a valid date.`);
          else reminder.dueAtUtc = due.toISOString();
        }
        if (this.hasAnyLocationField(reminder) && !this.isLocationReminder(reminder)) {
          errors.push(`${label} has incomplete location details.`);
        }
        if (this.isLocationReminder(reminder)) {
          if (!Number.isFinite(Number(reminder.latitude))) errors.push(`${label}.latitude must be a valid number.`);
          if (!Number.isFinite(Number(reminder.longitude))) errors.push(`${label}.longitude must be a valid number.`);
          reminder.latitude = Number(reminder.latitude);
          reminder.longitude = Number(reminder.longitude);
          reminder.locationTrigger = reminder.locationTrigger === 'leave' ? 'leave' : 'arrive';
          reminder.radiusMeters = Number(reminder.radiusMeters ?? 120);
          if (!Number.isFinite(reminder.radiusMeters) || reminder.radiusMeters <= 0) {
            errors.push(`${label}.radiusMeters must be a positive number.`);
          }
        }
      }

      if (action.type === 'create_text_note' || action.type === 'create_todo_note') {
        createdNoteAvailable = true;
      }
    });

    return {
      valid: errors.length === 0,
      ok: errors.length === 0,
      errors,
      warnings,
      normalizedPlan,
      requiresConfirmation: true
    };
  }

  async execute(plan: KeptActionPlan, selectedActionIndexes?: number[]): Promise<KeptPlanExecution> {
    const selected = selectedActionIndexes ? new Set(selectedActionIndexes) : null;
    const result: KeptPlanExecution = {
      ok: true,
      executed: [],
      failed: [],
      createdNoteIds: [],
      updatedNoteIds: [],
      createdLabelIds: [],
      reminderIds: []
    };
    let lastCreatedNote: NoteI | null = null;

    for (let index = 0; index < plan.actions.length; index += 1) {
      if (selected && !selected.has(index)) continue;
      const action = plan.actions[index];
      try {
        if (action.type === 'create_text_note' || action.type === 'create_todo_note') {
          const note = this.noteFromAction(action);
          const noteId = await this.notes.add(note);
          if (noteId === -1) throw new Error('The note could not be saved offline.');
          lastCreatedNote = { ...note, id: noteId };
          result.createdNoteIds.push(noteId);
          result.executed.push({ type: action.type, noteId });
          continue;
        }

        if (action.type === 'set_reminder') {
          const reminderAction = action as SetReminderAction;
          const noteId = reminderAction.noteId || lastCreatedNote?.id;
          if (!noteId) throw new Error('The reminder does not have a note.');
          const reminder = await this.reminders.create({
            noteId,
            dueAtUtc: reminderAction.dueAtUtc,
            timezone: reminderAction.timezone || Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
            title: this.actionTitle(reminderAction) || lastCreatedNote?.noteTitle || 'Reminder',
            body: this.actionText(reminderAction) || lastCreatedNote?.noteBody || '',
            locationName: reminderAction.locationName,
            latitude: reminderAction.latitude,
            longitude: reminderAction.longitude,
            radiusMeters: reminderAction.radiusMeters ?? (reminderAction.locationName ? 120 : undefined),
            locationTrigger: reminderAction.locationTrigger
          });
          if (!reminder) throw new Error('The reminder could not be saved offline.');
          result.reminderIds.push(reminder.id);
          result.updatedNoteIds.push(noteId);
          result.executed.push({ type: action.type, reminderId: reminder.id, noteId });
          continue;
        }

        if (['append_to_note','add_checklist_items','add_labels','archive_note','trash_note'].includes(action.type)) {
          const note = await this.notes.get(action.noteId!);
          if (!note || note.locked) throw new Error('Unlock the target note before updating it with Smart Capture.');
          if (action.type === 'append_to_note') note.noteBody = `${note.noteBody || ''}<p>${sanitizeNoteHtml(this.actionText(action))}</p>`;
          if (action.type === 'add_checklist_items') {
            if (!note.isCbox) throw new Error('The target note is not a checklist.');
            const rows = note.checkBoxes || [];
            const listId = rows[rows.length - 1]?.listId;
            const taken = new Set(rows.map(row => Number(row.id)));
            const nextId = () => { const id = newChecklistItemId(taken); taken.add(id); return id; };
            note.checkBoxes = [...rows, ...this.checklistItems(action).map(data=>({id:nextId(),...(listId ? {listId} : {}),data:sanitizeNoteHtml(data),done:false}))];
          }
          if (action.type === 'add_labels') {
            await this.labels.load();
            for (const name of (action as any).labels || []) {
              let label = this.labels.labelsList$.value.find(item=>item.name.toLowerCase() === String(name).toLowerCase());
              if (!label) { await this.labels.add({name:String(name)}); label = this.labels.labelsList$.value.find(item=>item.name.toLowerCase() === String(name).toLowerCase()); }
              if (label && !(note.labels || []).some(item=>item.id === label!.id)) note.labels = [...(note.labels || []),{...label,added:true}];
            }
          }
          if (action.type === 'archive_note') note.archived = true;
          if (action.type === 'trash_note') { note.trashed = true; note.trashedAt = new Date().toISOString(); }
          await this.notes.update(note,note.id!); result.updatedNoteIds.push(note.id!); result.executed.push({type:action.type,noteId:note.id}); continue;
        }
        throw new Error(`${action.type} requires an internet connection.`);
      } catch (error: any) {
        result.ok = false;
        result.failed.push({
          index,
          type: action.type,
          error: error?.message || String(error)
        });
        break;
      }
    }

    return result;
  }

  private normalizePlan(transcript: string, inputPlan: KeptActionPlan): KeptActionPlan {
    const actions: KeptAction[] = [];
    let createdNoteAvailable = false;

    for (const rawAction of inputPlan.actions || []) {
      const action = this.normalizeAction(rawAction);
      if (action.type === 'set_reminder' && !action.noteId && !createdNoteAvailable) {
        const noteText = this.reminderNoteText(action, transcript);
        actions.push({
          type: 'create_text_note',
          title: this.actionTitle(action) || noteText,
          text: this.actionText(action) || noteText
        });
        createdNoteAvailable = true;
      }
      actions.push(action);
      if (action.type === 'create_text_note' || action.type === 'create_todo_note') {
        createdNoteAvailable = true;
      }
    }

    return {
      summary: String(inputPlan.summary || '').trim(),
      confidence: inputPlan.confidence || 'medium',
      requiresConfirmation: true,
      actions,
      unresolvedQuestions: [...(inputPlan.unresolvedQuestions || [])]
    };
  }

  private normalizeAction(rawAction: KeptAction): KeptAction {
    const raw = rawAction as any;
    const location = raw.location && typeof raw.location === 'object' ? raw.location : {};
    const action: any = {
      ...raw,
      type: String(raw.type || '').trim()
    };
    const title = this.actionTitle(raw);
    const text = this.actionText(raw);
    if (title) action.title = title;
    if (text) action.text = text;
    if (raw.noteId || raw.targetNoteId || raw.targetId) {
      const noteId = Number(raw.noteId || raw.targetNoteId || raw.targetId);
      if (Number.isFinite(noteId) && noteId !== 0) action.noteId = noteId;
    }
    if (action.type === 'create_todo_note') action.items = this.checklistItems(raw);
    action.dueAtUtc = raw.dueAtUtc || raw.dueAt || raw.datetime || raw.dateTime;
    action.locationName = raw.locationName || raw.location_name || raw.triggerLocationName
      || location.displayName || location.name || location.address;
    action.latitude = this.firstDefined(raw.latitude, raw.lat, location.latitude, location.lat);
    action.longitude = this.firstDefined(raw.longitude, raw.lng, raw.lon, location.longitude, location.lng, location.lon);
    action.radiusMeters = this.firstDefined(
      raw.radiusMeters, raw.radius_meters, raw.radius,
      location.radiusMeters, location.radius_meters, location.radius
    );
    action.locationTrigger = raw.locationTrigger || raw.location_trigger || raw.triggerType
      || location.locationTrigger || location.triggerType;
    return action as KeptAction;
  }

  private noteFromAction(action: KeptAction): NoteI {
    const isChecklist = action.type === 'create_todo_note';
    return {
      noteTitle: this.actionTitle(action),
      noteBody: this.actionText(action),
      pinned: false,
      bgColor: String(action.bgColor ?? this.auth.defaultNoteColor ?? ''),
      bgImage: '',
      checkBoxes: isChecklist
        ? (() => { const taken = new Set<number>(); return this.checklistItems(action).map(item => { const id = newChecklistItemId(taken); taken.add(id); return { id, data: item, done: false }; }); })()
        : [],
      images: [],
      isCbox: isChecklist,
      labels: [],
      archived: false,
      trashed: false,
      sortOrder: Date.now()
    };
  }

  private actionTitle(action: any) {
    return String(action?.title ?? action?.noteTitle ?? '').trim();
  }

  private actionText(action: any) {
    return String(action?.text ?? action?.body ?? action?.content ?? action?.noteBody ?? '').trim();
  }

  private checklistItems(action: any) {
    const raw = action?.items ?? action?.checklistItems ?? action?.todos ?? [];
    const items = Array.isArray(raw) ? raw : [raw];
    return items.map(item => typeof item === 'string'
      ? item.trim()
      : String(item?.data ?? item?.text ?? item?.title ?? '').trim()
    ).filter(Boolean);
  }

  private isLocationReminder(action: SetReminderAction) {
    return action.latitude != null
      && action.longitude != null
      && !!action.locationName
      && !!action.locationTrigger;
  }

  private hasAnyLocationField(action: SetReminderAction) {
    return action.latitude != null
      || action.longitude != null
      || !!action.locationName
      || !!action.locationTrigger;
  }

  private reminderNoteText(action: KeptAction, transcript: string) {
    return this.actionText(action)
      || this.actionTitle(action)
      || String(transcript || '')
        .replace(/\b(can you|please|could you)\b/gi, ' ')
        .replace(/\b(remind me|reminder|set a reminder|create a reminder)\b/gi, ' ')
        .replace(/\b(today|tomorrow|tonight|this evening|this morning|this afternoon)\b/gi, ' ')
        .replace(/\b(at|by|around)\s+\d{1,2}(?::\d{2})?\s*(am|pm)?\b/gi, ' ')
        .replace(/\s+/g, ' ')
        .replace(/^\s*to\s+/i, '')
        .trim()
      || 'Reminder';
  }

  private firstDefined(...values: any[]) {
    return values.find(value => value !== undefined && value !== null && value !== '');
  }
}
