import { Injectable } from '@angular/core';
import { BehaviorSubject } from 'rxjs';
import { AuthService } from './auth.service';

export type NotePreviewTextSize = 'compact' | 'default' | 'large' | 'extra-large' | 'huge';
export const NOTE_PREVIEW_TEXT_SIZES: readonly NotePreviewTextSize[] = ['compact', 'default', 'large', 'extra-large', 'huge'];

export interface UserPreferences {
  useTwentyFourHourTime: boolean;
  moveCompletedChecklistItemsToBottom: boolean;
  // Saved per device: someone may want ticking from cards on a desktop but not on a phone (#254).
  tickChecklistFromOverview: boolean;
  richLinkPreviews: boolean;
  notePreviewTextSize: NotePreviewTextSize;
  showPastReminders: boolean;
  defaultNoteColor: string;
}

const DEFAULT_PREFERENCES: UserPreferences = {
  useTwentyFourHourTime: false,
  moveCompletedChecklistItemsToBottom: true,
  tickChecklistFromOverview: true,
  richLinkPreviews: true,
  notePreviewTextSize: 'default',
  showPastReminders: false,
  defaultNoteColor: '',
};

@Injectable({ providedIn: 'root' })
export class UserPreferencesService {
  private readonly storageKey = 'kept_user_preferences';
  readonly preferences$ = new BehaviorSubject<UserPreferences>(this.load());
  private loadedServerPreferenceToken = '';

  constructor(private auth: AuthService) {
    this.auth.accessChanges$.subscribe(user => {
      if (this.auth.isLocal) { this.preferences$.next(this.load()); this.apply({ showPastReminders: this.auth.workspace.local?.preferences.showPastReminders === true, defaultNoteColor: this.auth.workspace.local?.preferences.defaultNoteColor || '' }); return; }
      if (!user) {
        this.loadedServerPreferenceToken = '';
        this.apply({ showPastReminders: false, defaultNoteColor: '' });
        return;
      }
      this.apply({ showPastReminders: user.showPastReminders === true, defaultNoteColor: user.defaultNoteColor || '' });
      if (user.token === this.loadedServerPreferenceToken) return;
      this.loadedServerPreferenceToken = user.token;
      this.auth.loadAccountPreferences().catch(() => {});
    });
  }

  get value() {
    return this.preferences$.value;
  }

  update(patch: Partial<UserPreferences>) {
    this.apply(patch);
  }

  async updateShowPastReminders(enabled: boolean) {
    const previous = this.value.showPastReminders;
    this.apply({ showPastReminders: enabled });
    try {
      await this.auth.updateAccountPreferences({ showPastReminders: enabled });
    } catch (error) {
      this.apply({ showPastReminders: previous });
      throw error;
    }
  }

  async updateDefaultNoteColor(color: string) {
    if (color !== '' && !/^#[0-9a-f]{6}$/i.test(color)) return;
    const previous = this.value.defaultNoteColor;
    this.apply({ defaultNoteColor: color });
    try { await this.auth.updateAccountPreferences({ defaultNoteColor: color }); }
    catch (error) { this.apply({ defaultNoteColor: previous }); throw error; }
  }

  private get scopedStorageKey() { return this.auth?.isLocal ? `${this.storageKey}:${this.auth.workspace.local?.id || 'local'}` : this.storageKey; }

  private load(): UserPreferences {
    try {
      const raw = localStorage.getItem(this.scopedStorageKey);
      if (!raw) return { ...DEFAULT_PREFERENCES };
      const parsed = JSON.parse(raw) as Partial<UserPreferences>;
      return {
        useTwentyFourHourTime: parsed.useTwentyFourHourTime === true,
        moveCompletedChecklistItemsToBottom: parsed.moveCompletedChecklistItemsToBottom !== false,
        tickChecklistFromOverview: parsed.tickChecklistFromOverview !== false,
        richLinkPreviews: parsed.richLinkPreviews !== false,
        notePreviewTextSize: this.normalizeNotePreviewTextSize(parsed.notePreviewTextSize),
        showPastReminders: parsed.showPastReminders === true,
        defaultNoteColor: '',
      };
    } catch {
      return { ...DEFAULT_PREFERENCES };
    }
  }

  private normalizeNotePreviewTextSize(value: unknown): NotePreviewTextSize {
    return (NOTE_PREVIEW_TEXT_SIZES as readonly string[]).includes(value as string)
      ? value as NotePreviewTextSize
      : 'default';
  }

  private apply(patch: Partial<UserPreferences>) {
    const next = { ...this.value, ...patch };
    this.preferences$.next(next);
    this.save(next);
  }

  private save(value: UserPreferences) {
    try {
      localStorage.setItem(this.scopedStorageKey, JSON.stringify(value));
    } catch {}
  }
}
