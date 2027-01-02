import { HttpClient } from '@angular/common/http';
import { Injectable, NgZone } from '@angular/core';
import { Capacitor, registerPlugin, type PluginListenerHandle } from '@capacitor/core';
import { Subject, firstValueFrom, timeout } from 'rxjs';
import { environment } from '../../environments/environment';
import { uiLocale } from '../i18n/messages';
import type { NoteAttachmentI, NoteI } from '../interfaces/notes';
import { voiceNoteFilename } from '../utils/attachments';
import { MAX_FILE_BYTES } from '../utils/note-images';
import { createUuid } from '../utils/uuid';
import { AuthService } from './auth.service';
import { EncryptedFilesService } from './encrypted-files.service';
import { NoteLockService } from './note-lock.service';
import { NotesService } from './notes.service';
import { OfflineStoreService } from './offline-store.service';
import { OfflineSyncService } from './offline-sync.service';

// Voice notes (#236): recorded by the phone apps, for up to an hour, while Kept
// is on screen. KeptVoiceNotesPlugin is what the apps implement; they transcribe
// on the phone. On iOS, Apple's servers are the fallback, as in Smart Capture.
export const VOICE_NOTE_LIMIT_MS = 60 * 60_000;
export const VOICE_NOTE_WARNING_MS = 2 * 60_000;
const CHUNK = 512 * 1024;

export type VoiceTranscription = 'available' | 'downloadable' | 'unavailable';
export type VoiceStopReason = 'user' | 'limit' | 'background' | 'interrupted' | 'error';
// A finished recording the app keeps until Kept has stored it with its note.
export interface VoiceRecording {
  recordingId: string;
  reference: string;
  startedAt: number;
  durationMs: number;
  size: number;
}
type VoiceState = { recordingId: string; state: 'recording' | 'paused' | 'stopped'; durationMs: number; reason?: VoiceStopReason; recording?: VoiceRecording };
type VoiceLevel = { recordingId: string; level: number; durationMs: number };
type VoiceTranscript = { recordingId: string; text: string; isFinal: boolean };
type VoiceTranscriptionStopped = { recordingId: string };

export interface KeptVoiceNotesPlugin {
  getStatus(input: { language: string }): Promise<{ recording: boolean; transcription: VoiceTranscription }>;
  requestMicrophoneAccess(): Promise<{ granted: boolean }>;
  start(input: { reference: string; language: string; maxDurationMs: number }): Promise<{ recordingId: string; transcription: VoiceTranscription }>;
  pause(input: { recordingId: string }): Promise<void>;
  resume(input: { recordingId: string }): Promise<void>;
  // Resolves once the last words have been sent and the file is complete.
  stop(input: { recordingId: string }): Promise<{ recording: VoiceRecording }>;
  // Deletes a recording, stopping it first if it's still running.
  discard(input: { recordingId: string }): Promise<void>;
  listRecordings(): Promise<{ recordings: VoiceRecording[] }>;
  readRecordingChunk(input: { recordingId: string; offset: number; length: number }): Promise<{ base64: string }>;
  addListener(event: 'voiceState', callback: (event: VoiceState) => void): Promise<PluginListenerHandle>;
  addListener(event: 'voiceLevel', callback: (event: VoiceLevel) => void): Promise<PluginListenerHandle>;
  addListener(event: 'voiceTranscript', callback: (event: VoiceTranscript) => void): Promise<PluginListenerHandle>;
  addListener(event: 'voiceTranscriptionStopped', callback: (event: VoiceTranscriptionStopped) => void): Promise<PluginListenerHandle>;
}

export interface VoiceSession {
  recordingId: string;
  transcription: VoiceTranscription | 'stopped';
  state: 'recording' | 'paused' | 'saving';
  durationMs: number;
  levels: number[];
  // Redraws the recording panel. Sound levels arrive about ten times a second,
  // too often to check the whole app for changes.
  changed?: () => void;
}

export interface VoiceNoteOwner {
  transcript(text: string, isFinal: boolean): void;
  // The recording ended by itself: at the limit, when Kept left the screen, or
  // when something else took the microphone.
  ended(recording: VoiceRecording | undefined, reason: VoiceStopReason): void;
}

@Injectable({ providedIn: 'root' })
export class VoiceNotesService {
  // Whether this app can record and the note's server accepts audio.
  available = false;
  session?: VoiceSession;
  // Recordings added to a note that may already be open.
  readonly recovered$ = new Subject<{ noteId: number; attachment: NoteAttachmentI }>();
  private owner?: VoiceNoteOwner;
  private listeners?: Promise<unknown>;
  private recovering?: Promise<void>;
  // Recordings an open editor is still storing, so recovery leaves them alone.
  private readonly held = new Map<string, VoiceNoteOwner>();
  private readonly files = new WeakMap<File, string>();

  constructor(private http: HttpClient, private auth: AuthService, private notes: NotesService, private sync: OfflineSyncService,
    private store: OfflineStoreService, private noteLock: NoteLockService, private encryptedFiles: EncryptedFilesService, private zone: NgZone) {}

  private readonly plugin = Capacitor.isNativePlatform() && Capacitor.isPluginAvailable('KeptVoiceNotes')
    ? registerPlugin<KeptVoiceNotesPlugin>('KeptVoiceNotes') : null;

  async refresh() {
    if (!this.plugin) return;
    try {
      const { recording } = await this.plugin.getStatus({ language: this.language });
      this.available = recording && await this.serverAcceptsAudio();
    } catch (error) {
      console.warn('Could not check voice notes', error);
      this.available = false;
    }
  }

  // Null if the microphone isn't allowed.
  async start(noteSyncId: string, owner: VoiceNoteOwner): Promise<VoiceSession | null> {
    if (!this.plugin || this.session) throw new Error('Recording is not available.');
    if (!(await this.plugin.requestMicrophoneAccess()).granted) return null;
    this.listeners ||= this.listen(this.plugin);
    await this.listeners;
    this.owner = owner;
    try {
      // The app stores the reference with the file. After a crash it says which
      // note, and whose, the recording belongs to.
      const reference = JSON.stringify({ partition: this.sync.partition, noteSyncId });
      const { recordingId, transcription } = await this.plugin.start({ reference, language: this.language, maxDurationMs: VOICE_NOTE_LIMIT_MS });
      this.held.set(recordingId, owner);
      return this.session = { recordingId, transcription, state: 'recording', durationMs: 0, levels: [] };
    } catch (error) {
      this.owner = undefined;
      throw error;
    }
  }

  async togglePause() {
    const session = this.session;
    if (!this.plugin || !session || session.state === 'saving') return;
    const paused = session.state === 'paused';
    await (paused ? this.plugin.resume(session) : this.plugin.pause(session));
    // It may have been stopped meanwhile.
    if (this.session === session && (session.state as VoiceSession['state']) !== 'saving') session.state = paused ? 'recording' : 'paused';
    session.changed?.();
  }

  async stop(): Promise<VoiceRecording | undefined> {
    const session = this.session;
    if (!this.plugin || !session) return undefined;
    session.state = 'saving';
    session.changed?.();
    try {
      return (await this.plugin.stop({ recordingId: session.recordingId })).recording;
    } finally { this.finish(session); }
  }

  async discard() {
    const session = this.session;
    if (!this.plugin || !session) return;
    this.finish(session);
    this.held.delete(session.recordingId);
    await this.plugin.discard({ recordingId: session.recordingId });
  }

  async file(recording: VoiceRecording): Promise<File> {
    if (!this.plugin) throw new Error('Recording is not available.');
    if (!Number.isSafeInteger(recording.size) || recording.size <= 0 || recording.size > MAX_FILE_BYTES) throw new Error('The recording is empty or too large.');
    const parts: Uint8Array<ArrayBuffer>[] = [];
    for (let offset = 0; offset < recording.size;) {
      const { base64 } = await this.plugin.readRecordingChunk({ recordingId: recording.recordingId, offset, length: Math.min(CHUNK, recording.size - offset) });
      const bytes = Uint8Array.from(atob(base64), letter => letter.charCodeAt(0));
      if (!bytes.length || bytes.length > recording.size - offset) throw new Error('The recording could not be read completely.');
      parts.push(bytes);
      offset += bytes.length;
    }
    const file = new File(parts, voiceNoteFilename(new Date(recording.startedAt), recording.durationMs), { type: 'audio/mp4', lastModified: recording.startedAt });
    this.files.set(file, recording.recordingId);
    return file;
  }

  // The file is safely with its note, so the app's own copy can go. Files that
  // aren't recordings are ignored.
  async stored(file: File) {
    const recordingId = this.files.get(file);
    if (!recordingId) return;
    this.files.delete(file);
    await this.remove(recordingId);
  }

  // The editor closed. Anything it couldn't store is tried again from here.
  release(owner: VoiceNoteOwner) {
    const recover = () => {
      const kept = [...this.held].filter(([, holder]) => holder === owner);
      for (const [recordingId] of kept) this.held.delete(recordingId);
      if (kept.length) void this.recover();
    };
    if (this.session && this.owner === owner) void this.stop().catch(console.error).finally(recover);
    else recover();
  }

  // Attaches recordings left behind when Kept was closed or crashed, or that
  // couldn't be stored.
  recover(): Promise<void> {
    return this.recovering ||= this.recoverRecordings().finally(() => { this.recovering = undefined; });
  }

  private async recoverRecordings() {
    if (!this.plugin) return;
    try {
      const { recordings } = await this.plugin.listRecordings();
      for (const recording of recordings) {
        if (this.held.has(recording.recordingId) || this.session?.recordingId === recording.recordingId) continue;
        try { await this.recoverRecording(recording); }
        catch (error) { console.warn('Could not recover a recording; it will be retried.', error); }
      }
    } catch (error) { console.warn('Could not look for recordings to recover', error); }
  }

  private async recoverRecording(recording: VoiceRecording) {
    const partition = this.sync.partition;
    let reference: { partition?: string; noteSyncId?: string } = {};
    try { reference = JSON.parse(recording.reference) || {}; } catch {}
    // Another account's recording waits on this phone until they're back.
    if (!partition || reference.partition !== partition) return;
    if (!(recording.size > 0)) { await this.remove(recording.recordingId); return; }
    let note = reference.noteSyncId ? await this.store.getNoteBySyncId(partition, reference.noteSyncId) : undefined;
    // Shared as view only since it was recorded: keep it in a note of its own.
    if (note?.viewOnly) note = undefined;
    const encrypted = !!note && this.noteLock.isEncrypted(note);
    // Its file must be encrypted too, so it waits until the note is unlocked.
    if (note && encrypted && !this.noteLock.isUnlocked(note)) return;
    const file = await this.file(recording);
    if (this.sync.partition !== partition) return;
    if (note) {
      const saved = encrypted ? this.noteLock.attachmentViews(note) : note.attachments || [];
      if (saved.some(item => item.originalName === file.name)) { await this.stored(file); return; }
    } else {
      // Nothing had been typed yet, or the note can no longer take it.
      const id = await this.notes.add({ syncId: `note-${createUuid()}`, noteTitle: '', noteBody: '', isCbox: false, checkBoxes: [], images: [], labels: [],
        pinned: false, archived: false, trashed: false, bgImage: '' } as unknown as NoteI);
      if (!id || id === -1) return;
      note = { id } as NoteI;
    }
    const attachment = encrypted ? await this.encryptedFiles.uploadAttachment(note, file) : await this.notes.uploadAttachment(note.id!, file);
    await this.stored(file);
    await this.notes.load();
    this.zone.run(() => this.recovered$.next({ noteId: note!.id!, attachment }));
  }

  private async remove(recordingId: string) {
    this.held.delete(recordingId);
    try { await this.plugin?.discard({ recordingId }); }
    catch (error) { console.warn('Could not remove a stored recording', error); }
  }

  private listen(plugin: KeptVoiceNotesPlugin) {
    const current = (recordingId: string) => this.session?.recordingId === recordingId ? this.session : undefined;
    return Promise.all([
      plugin.addListener('voiceLevel', event => {
        const session = current(event.recordingId);
        if (!session || session.state !== 'recording') return;
        session.durationMs = event.durationMs;
        session.levels = [...session.levels.slice(-47), Math.min(1, Math.max(0, event.level || 0))];
        session.changed?.();
      }),
      plugin.addListener('voiceTranscript', event => this.zone.run(() => {
        if (current(event.recordingId)) this.owner?.transcript(event.text, event.isFinal);
      })),
      plugin.addListener('voiceTranscriptionStopped', event => {
        const session = current(event.recordingId);
        if (!session) return;
        session.transcription = 'stopped';
        session.changed?.();
      }),
      plugin.addListener('voiceState', event => this.zone.run(() => {
        const session = current(event.recordingId);
        if (!session) return;
        session.durationMs = event.durationMs;
        if (event.state !== 'stopped') {
          if (session.state !== 'saving') session.state = event.state;
          session.changed?.();
        } else if (session.state !== 'saving') {
          // stop() reports its own result; this one ended by itself.
          const owner = this.owner;
          session.state = 'saving';
          session.changed?.();
          this.finish(session);
          owner?.ended(event.recording, event.reason || 'error');
        }
      }))
    ]);
  }

  private finish(session: VoiceSession) {
    if (this.session !== session) return;
    this.session = undefined;
    this.owner = undefined;
    session.changed = undefined;
  }

  private get language() { return uiLocale() || navigator.language || 'en'; }

  // Servers older than this feature refuse audio files. The answer is kept so
  // recording still works offline.
  private async serverAcceptsAudio() {
    if (this.auth.isLocal) return true;
    const key = `kept_audio_attachments:${this.sync.partition}`;
    try {
      const capabilities = await firstValueFrom(this.http.get<{ audioAttachments?: boolean }>(`${environment.apiUrl}/client/capabilities`,
        { headers: this.auth.authHeaders() }).pipe(timeout(8000)));
      const accepts = capabilities.audioAttachments === true;
      try { localStorage.setItem(key, accepts ? '1' : '0'); } catch {}
      return accepts;
    } catch (error: any) {
      if (error?.status === 404) return false;
      try { return localStorage.getItem(key) === '1'; } catch { return false; }
    }
  }
}
