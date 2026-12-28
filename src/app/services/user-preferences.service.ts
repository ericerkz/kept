import { Injectable } from '@angular/core';
import { BehaviorSubject } from 'rxjs';
import { AuthService } from './auth.service';
import type { UserI } from '../interfaces/users';
import { applyBrandIcons } from '../utils/brand-icons';
import { shareNoteTextSize } from '../utils/native-text-size';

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
  // "I'm boring": the minimalist icon instead of the mascot, on this device.
  boringMode: boolean;
}

const DEFAULT_PREFERENCES: UserPreferences = {
  useTwentyFourHourTime: false,
  moveCompletedChecklistItemsToBottom: true,
  tickChecklistFromOverview: true,
  richLinkPreviews: true,
  notePreviewTextSize: 'default',
  showPastReminders: false,
  defaultNoteColor: '',
  boringMode: false,
};

// Saved on the account when the server supports it (newer servers send them
// with the account). Older servers, and device-only workspaces, keep them on
// the device as before.
const ACCOUNT_DISPLAY_KEYS = ['useTwentyFourHourTime', 'moveCompletedChecklistItemsToBottom'] as const;
type AccountDisplayPreferences = Pick<UserPreferences, typeof ACCOUNT_DISPLAY_KEYS[number]>;

@Injectable({ providedIn: 'root' })
export class UserPreferencesService {
  private readonly storageKey = 'kept_user_preferences';
  private readonly copiedToAccountKey = 'kept_display_preferences_copied_to_account';
  readonly preferences$ = new BehaviorSubject<UserPreferences>(this.load());
  private loadedServerPreferenceToken = '';

  constructor(private auth: AuthService) {
    let boring: boolean | undefined;
    let textSize: string | undefined;
    this.preferences$.subscribe(value => {
      if (value.boringMode !== boring) applyBrandIcons(boring = value.boringMode);
      if (value.notePreviewTextSize !== textSize) shareNoteTextSize(textSize = value.notePreviewTextSize);
    });
    this.auth.accessChanges$.subscribe(user => {
      if (this.auth.isLocal) { this.preferences$.next(this.load()); this.apply({ showPastReminders: this.auth.workspace.local?.preferences.showPastReminders === true, defaultNoteColor: this.auth.workspace.local?.preferences.defaultNoteColor || '' }); return; }
      if (!user) {
        this.loadedServerPreferenceToken = '';
        this.apply({ showPastReminders: false, defaultNoteColor: '' });
        return;
      }
      const copied = this.copyDeviceChoicesToAccount(user);
      this.apply({ showPastReminders: user.showPastReminders === true, defaultNoteColor: user.defaultNoteColor || '', ...this.accountDisplay(user), ...copied });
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

  async updateAccountDisplay(patch: Partial<AccountDisplayPreferences>) {
    const previous = Object.fromEntries(Object.keys(patch).map(key => [key, (this.value as any)[key]])) as Partial<AccountDisplayPreferences>;
    this.apply(patch);
    if (this.auth.isLocal || !this.accountHasDisplay(this.auth.currentUser)) return;
    try { await this.auth.updateAccountPreferences(patch); }
    catch (error) { this.apply(previous); throw error; }
  }

  private accountHasDisplay(user: Partial<UserI> | null | undefined) {
    return !!user && ACCOUNT_DISPLAY_KEYS.every(key => typeof user[key] === 'boolean');
  }

  private accountDisplay(user: Partial<UserI>): Partial<AccountDisplayPreferences> {
    return this.accountHasDisplay(user) ? Object.fromEntries(ACCOUNT_DISPLAY_KEYS.map(key => [key, user[key]])) : {};
  }

  // Once per device, the first time its server keeps these on the account:
  // a choice made on this device before then is copied up if the account
  // still has the default. After that the account decides. Marked per device,
  // so a second person signing in on a shared device gets their own choices.
  private copyDeviceChoicesToAccount(user: Partial<UserI>): Partial<AccountDisplayPreferences> {
    if (!this.accountHasDisplay(user)) return {};
    try {
      if (localStorage.getItem(this.copiedToAccountKey)) return {};
      localStorage.setItem(this.copiedToAccountKey, '1');
    } catch { return {}; }
    const patch: Partial<AccountDisplayPreferences> = {};
    for (const key of ACCOUNT_DISPLAY_KEYS) {
      if (this.value[key] !== DEFAULT_PREFERENCES[key] && user[key] === DEFAULT_PREFERENCES[key]) patch[key] = this.value[key];
    }
    if (Object.keys(patch).length) this.auth.updateAccountPreferences(patch).catch(() => {});
    return patch;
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
        boringMode: parsed.boringMode === true,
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
