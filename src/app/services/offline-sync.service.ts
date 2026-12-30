import { prepareNoteImage } from '../utils/note-images';
import { HttpClient, HttpErrorResponse, HttpEventType, HttpHeaders } from '@angular/common/http';
import { Injectable, NgZone, OnDestroy } from '@angular/core';
import { Capacitor, registerPlugin, type PluginListenerHandle } from '@capacitor/core';
import { BehaviorSubject, firstValueFrom, Subject, Subscription } from 'rxjs';
import { environment } from 'src/environments/environment';
import { NoteAttachmentI, NoteI } from '../interfaces/notes';
import { uploadTimeoutMs } from '../utils/attachments';
import { ReminderI } from '../interfaces/reminder';
import { AuthService } from './auth.service';
import { OfflineStoreService, OutboxEntry } from './offline-store.service';
import { Workspace, ResourceType, ResourceChange, MutationOutcome, NativeAction } from '../interfaces/workspace';
import { uiText } from '../i18n/messages';
import { noteContentKey } from '../utils/note-conflict';

export type NoteCacheChange = { noteSyncIds: string[]; positionsOnly?: boolean };

export type OfflineSyncState = 'offline' | 'syncing' | 'saved' | 'error';

type SyncAppPlugin = {
  addListener(event: 'resume' | 'appStateChange', callback: (state?: { isActive?: boolean }) => void): Promise<PluginListenerHandle>;
};

type SyncSnapshot = {
  protocolVersion?: number;
  labels?: any[]; binders?: any[]; savedPlaces?: any[]; preferences?: any[];
  notes: NoteI[];
  reminders: ReminderI[];
  attachments: NoteAttachmentI[];
  cursor: number;
  serverTime: number;
};

type SyncChange = ResourceChange;

@Injectable({ providedIn: 'root' })
export class OfflineSyncService implements OnDestroy {
  readonly state$ = new BehaviorSubject<OfflineSyncState>(navigator.onLine ? 'saved' : 'offline');
  readonly lastSyncedAt$ = new BehaviorSubject<number | null>(null);
  readonly pendingCount$ = new BehaviorSubject(0);
  readonly storageBlocked$ = new BehaviorSubject(false);
  readonly storageFullMessage = "Your server's storage is full - please upgrade or delete some files/images.";
  // Uploads the server rejected, or whose file can't be read on this device.
  readonly uploadsRejected$ = new BehaviorSubject(0);
  readonly uploadRejectedMessage = "A photo or file couldn't be uploaded. It's kept on this device and tried again each time Kept syncs. Your other changes still sync.";
  // Why the last sync failed, as the server put it, for the sync status (#226).
  readonly lastError$ = new BehaviorSubject('');
  // The note that change was about, when there is one, so the status can link to it.
  readonly lastErrorNoteId$ = new BehaviorSubject<number | null>(null);
  // Versions of a note lost to an edit on another device, to keep as copies (#225).
  readonly conflictCopies$ = new Subject<Record<string, any>>();
  static readonly CONFLICT_COPY_MIN_WAIT_MS = 30_000;
  readonly cacheChanged$ = new Subject<NoteCacheChange | void>();
  private readonly apiUrl = environment.apiUrl;
  private readonly syncRequestTimeoutMs = 12000;
  // The first full download is the whole library: a large one from a small
  // server over a home connection takes far longer than 12 seconds (#207). It
  // only gives up when no data has arrived for a while.
  private readonly snapshotIdleTimeoutMs = 30000;
  private readonly snapshotMaxMs = 10 * 60_000;
  // Photos are kept for offline use in the background, two at a time, once
  // the sync has been idle for a few seconds. Downloading them sooner, or more
  // at once, held up the notes and the previews on screen (#231).
  private readonly mediaCacheConcurrency = 2;
  private readonly mediaCacheQuietSeconds = 3;
  private mediaCaching?: Promise<void>;
  private mediaQueue: string[] = [];
  private mediaPartition = '';
  private degradedUntil = 0;
  private connectionUnavailable = !navigator.onLine;
  private retryTimer?: ReturnType<typeof setTimeout>;
  private retryAttempt = 0;
  private readonly retryDelays = [5000, 15000, 30000];
  private running = false;
  private rerun = false;
  private bootstrapIfEmptyRequested = false;
  private currentPartition = '';
  protocolVersion = 1;
  private activeContext?: { partition: string; userId?: number; workspace: Workspace; epoch: number; headers: HttpHeaders };
  private epoch = 0;
  private pendingRead = 0;
  private serverGeneration = '';
  get generation() {return this.auth.isLocal ? this.auth.workspace.local?.generation : this.serverGeneration;}
  get writesLocally() { return this.auth.isLocal || this.protocolVersion >= 2; }
  private destroyed = false;
  private authSubscription: Subscription;
  private appHandles: PluginListenerHandle[] = [];

  private recoverConnection = () => {
    this.zone.run(() => this.syncNow({ recovery: true }).catch(console.error));
  };

  private connectionLost = () => {
    this.zone.run(() => this.markConnectionDegraded());
  };

  private visibilityChanged = () => {
    if (document.visibilityState === 'visible') this.recoverConnection();
  };

  constructor(
    private http: HttpClient,
    private auth: AuthService,
    private store: OfflineStoreService,
    private zone: NgZone
  ) {
    this.authSubscription = (this.auth.accessChanges$ || this.auth.currentUser$).subscribe(user => {
      const previous = this.currentPartition;
      this.currentPartition = this.auth.isLocal ? this.auth.workspace.local?.partition || '' : user?.id ? this.store.partition(user.id) : '';
      if (previous !== this.currentPartition) {
        this.protocolVersion = 1; this.epoch++;
        try { if (localStorage.getItem(`kept_sync_protocol:${this.currentPartition}`) === '2') this.protocolVersion = 2; } catch {}
      }
      if (previous !== this.currentPartition) {
        this.clearRetryTimer();
        this.storageBlocked$.next(false);
        this.uploadsRejected$.next(0);
        this.lastError$.next('');
        this.lastErrorNoteId$.next(null);
        this.lastSyncedAt$.next(this.readLastSyncedAt());
        this.pendingRead++;
        this.pendingCount$.next(0);
        this.retryAttempt = 0;
        this.degradedUntil = 0;
        this.connectionUnavailable = !navigator.onLine;
        this.bootstrapIfEmptyRequested = false;
        if (this.currentPartition && !this.auth.isLocal) void this.refreshPendingCount();
      }
      if (!user && previous && !previous.startsWith('local:') && !this.currentPartition) {
        this.store.listOutbox(previous).then(pending => { if (!pending.length) return this.store.purgePartition(previous); return undefined; }).catch(console.error);
      }
      if (this.auth.isLocal) { if (previous !== this.currentPartition || this.state$.value !== 'error') this.state$.next('saved'); this.cacheChanged$.next(); }
      if (user) this.syncNow({ bootstrapIfEmpty: true }).catch(console.error);
    });
    window.addEventListener('online', this.recoverConnection);
    window.addEventListener('offline', this.connectionLost);
    document.addEventListener('visibilitychange', this.visibilityChanged);
    void this.bindAppResume();
  }

  ngOnDestroy() {
    this.destroyed = true;
    this.authSubscription.unsubscribe();
    this.clearRetryTimer();
    window.removeEventListener('online', this.recoverConnection);
    window.removeEventListener('offline', this.connectionLost);
    document.removeEventListener('visibilitychange', this.visibilityChanged);
    for (const handle of this.appHandles) void handle.remove();
  }

  private async bindAppResume() {
    if (!Capacitor.isNativePlatform() || !Capacitor.isPluginAvailable('App')) return;
    const app = ((window as any).Capacitor?.Plugins?.App || registerPlugin<SyncAppPlugin>('App')) as SyncAppPlugin;
    for (const event of ['resume', 'appStateChange'] as const) {
      try {
        const handle = await app.addListener(event, state => {
          if (event === 'resume' || state?.isActive) this.recoverConnection();
        });
        if (this.destroyed) await handle.remove();
        else this.appHandles.push(handle);
      } catch (error) {
        console.warn('Could not register sync resume listener', error);
      }
    }
  }

  get partition() {
    return this.auth.isLocal ? this.auth.workspace.local?.partition || '' : this.currentPartition;
  }

  // True once nothing for this item is waiting to reach the server (or there's
  // no server), false if it's still waiting after timeoutMs.
  async waitUntilSent(syncId: string, timeoutMs: number): Promise<boolean> {
    const until = Date.now() + timeoutMs;
    for (;;) {
      if (this.auth.isLocal) return true;
      const partition = this.currentPartition;
      if (!partition || this.destroyed) return false;
      if (!(await this.store.listOutbox(partition)).some(entry => entry.syncId === syncId)) return true;
      if (Date.now() >= until) return false;
      await new Promise(resolve => setTimeout(resolve, 250));
    }
  }

  async workspace() {
    await this.auth.workspace.ready;
    if (this.auth.isLocal) {
      if (!this.auth.workspace.local) throw new Error('Local workspace is not ready.');
      const workspace = await this.store.getWorkspace(this.auth.workspace.local.id);
      if (!workspace) throw new Error('The device workspace is missing.');
      return workspace;
    }
    if (!this.partition) throw new Error('No active workspace.');
    const workspace = await this.store.ensureServerWorkspace(this.partition);
    this.serverGeneration = workspace.generation;
    return workspace;
  }

  async commit<T extends Record<string, any>>(type: OutboxEntry['type'], syncId: string, payload: T, options?: { blobs?: Array<{ key: string; value: Blob }>; attachments?: Record<string,any>[]; action?: NativeAction }): Promise<T> {
    try {
      const value = await this.store.commitMutation(await this.workspace(), type, syncId, payload, options);
      this.cacheChanged$.next(this.noteCacheChange([{type,syncId,payload:value}]));
      if (this.auth.isLocal) this.state$.next('saved');
      else {
        await this.readPending();
        void this.syncNow().catch(console.error);
      }
      return value;
    } catch (error) { this.state$.next('error'); throw error; }
  }

  async trashNotes(syncIds: string[]) {
    try {
      const result = await this.store.trashNotes(await this.workspace(), syncIds, this.auth.currentUser?.id);
      // One publication and one sync kick for the entire durable batch.
      this.cacheChanged$.next({noteSyncIds:syncIds});
      if (this.auth.isLocal) this.state$.next('saved');
      else {
        await this.readPending();
        void this.syncNow().catch(console.error);
      }
      return result;
    } catch (error) { this.state$.next('error'); throw error; }
  }

  isConnectionDegraded() {
    return this.connectionUnavailable || Date.now() < this.degradedUntil;
  }

  private async readPending(partition = this.currentPartition, epoch = this.epoch) {
    if (!partition || this.auth.isLocal || this.destroyed || partition !== this.currentPartition || epoch !== this.epoch) return [];
    const read = ++this.pendingRead;
    const entries = await this.store.listOutbox(partition);
    if (!this.destroyed && !this.auth.isLocal && partition === this.currentPartition && epoch === this.epoch && read === this.pendingRead) {
      this.pendingCount$.next(entries.length);
    }
    return entries;
  }

  private readLastSyncedAt() {
    if (!this.currentPartition || this.auth.isLocal) return null;
    try {
      const time = Number(localStorage.getItem(`kept_last_synced_at:${this.currentPartition}`));
      return Number.isSafeInteger(time) && time > 0 && time <= Date.now() ? time : null;
    } catch { return null; }
  }

  private async refreshPendingCount(partition = this.currentPartition, epoch = this.epoch) {
    try { await this.readPending(partition, epoch); }
    catch (error) {
      if (!this.destroyed && partition === this.currentPartition && epoch === this.epoch) {
        this.state$.next('error');
        console.error('Could not read queued changes', error);
      }
    }
  }

  markConnectionDegraded(durationMs = 10000) {
    if (this.destroyed || this.auth.isLocal) return;
    this.connectionUnavailable = true;
    this.degradedUntil = Math.max(this.degradedUntil, Date.now() + durationMs);
    if (this.state$.value !== 'error') this.state$.next('offline');
    if (!navigator.onLine) this.clearRetryTimer();
    this.scheduleDegradedRetries();
  }

  clearConnectionDegraded() {
    this.degradedUntil = 0;
    if (this.destroyed || !navigator.onLine || !this.connectionUnavailable) return;
    // Called only after a successful server request, never just an online event.
    this.connectionUnavailable = false;
    this.retryAttempt = 0;
    this.clearRetryTimer();
    this.state$.next('syncing');
    if (!this.running) queueMicrotask(() => this.syncNow().catch(console.error));
  }

  async enqueue(type: OutboxEntry['type'], syncId: string, payload: unknown) {
    if (this.auth.isLocal) { this.state$.next('saved'); return this.store.nextStamp(0); }
    if (!this.currentPartition) throw new Error('No active offline partition.');
    try {
      const syncState = await this.store.getSyncState(this.currentPartition);
      const stamp = this.store.nextStamp(syncState.serverOffsetMs);
      await this.store.enqueue(this.currentPartition, type, syncId, payload, stamp);
      await this.readPending();
      this.syncNow().catch(console.error);
      return stamp;
    } catch (error) {
      this.clearRetryTimer();
      this.state$.next('error');
      throw error;
    }
  }

  async syncNow(options: { bootstrapIfEmpty?: boolean; recovery?: boolean } = {}) {
    if (this.destroyed || this.auth.isLocal || !this.auth.currentUser || !this.currentPartition) return;
    if (options.bootstrapIfEmpty) this.bootstrapIfEmptyRequested = true;
    if (!navigator.onLine) {
      this.markConnectionDegraded();
      await this.refreshPendingCount();
      return;
    }
    if (this.running) {
      if (!options.recovery) this.rerun = true;
      return;
    }
    if (this.connectionUnavailable && !options.recovery) {
      this.scheduleDegradedRetries();
      await this.refreshPendingCount();
      return;
    }
    this.clearRetryTimer();
    this.running = true;

    const identity = {partition:this.partition,userId:this.auth.currentUser?.id,epoch:this.epoch,headers:this.auth.authHeaders()};
    const bootstrapIfEmpty = this.bootstrapIfEmptyRequested;
    this.bootstrapIfEmptyRequested = false;
    if (!this.connectionUnavailable) this.state$.next('syncing');
    try {
      const workspace = await this.workspace();
      this.protocolVersion = workspace.protocolVersion || this.protocolVersion;
      if (identity.epoch !== this.epoch || workspace.partition !== identity.partition) {const error = new Error('Workspace changed.');error.name='StaleSyncResponse';throw error;}
      this.activeContext = {...identity,workspace};
      const state = await this.store.getSyncState(this.currentPartition);
      const hasCachedNotes = bootstrapIfEmpty && await this.store.hasNotes(this.currentPartition);
      const pending = await this.readPending(identity.partition, identity.epoch);
      this.publishBlockedUploads(pending);
      if (!pending.length && (state.cursor === 0 || (bootstrapIfEmpty && !hasCachedNotes))) {
        await this.bootstrap();
      }
      // A change the server keeps refusing stays queued, but it mustn't stop
      // changes from other devices coming in (#226). Pull them, then report it.
      let sendError: unknown;
      try { await this.flushOutbox(); }
      catch (error) {
        if (this.isOfflineError(error) || (error instanceof Error && error.name === 'StaleSyncResponse')) throw error;
        sendError = error;
      }
      await this.pullChanges();
      if (sendError) throw sendError;
      const remaining = await this.readPending(identity.partition, identity.epoch);
      if (this.destroyed || identity.epoch !== this.epoch || identity.partition !== this.currentPartition) return;
      if (!navigator.onLine) this.markConnectionDegraded();
      else {
        this.clearConnectionDegraded();
        this.retryAttempt = 0;
        this.clearRetryTimer();
        if (!this.rerun) {
          // A reachable server isn't enough: pending media or another pass
          // must finish before we claim that everything has synchronized.
          if (!remaining.length) {
            const time = Date.now();
            this.lastSyncedAt$.next(time);
            // Optional UI history only; failure here must not fail a saved note.
            try { localStorage.setItem(`kept_last_synced_at:${identity.partition}`, String(time)); } catch {}
          }
          this.lastError$.next('');
          this.lastErrorNoteId$.next(null);
          this.state$.next('saved');
        }
      }
    } catch (error) {
      if (this.destroyed || identity.epoch !== this.epoch || identity.partition !== this.currentPartition ||
          (error instanceof Error && error.name === 'StaleSyncResponse')) return;
      this.bootstrapIfEmptyRequested ||= bootstrapIfEmpty;
      if (this.isOfflineError(error)) {
        this.markConnectionDegraded();
      }
      else {
        this.clearRetryTimer();
        this.rerun = false;
        this.lastErrorNoteId$.next(await this.errorNoteId(error, identity.partition));
        this.lastError$.next(this.errorReason(error));
        this.state$.next('error');
        console.error('Offline sync failed', error);
      }
      await this.refreshPendingCount(identity.partition, identity.epoch);
    } finally {
      this.running = false;
      this.activeContext = undefined;
      if (this.rerun) {
        this.rerun = false;
        queueMicrotask(() => this.syncNow().catch(console.error));
      }
    }
  }

  async bootstrap() {
    if (!this.currentPartition) return;
    const snapshot = await this.withTimeout(this.fetchSnapshot(), this.snapshotMaxMs);
    const workspace = this.activeContext?.workspace || await this.workspace();
    await this.store.reconcile(workspace, { snapshot: this.snapshotResources(snapshot), cursor: snapshot.cursor || 0, serverTime: snapshot.serverTime });
    if (snapshot.protocolVersion === 2) {
      this.protocolVersion = 2;
      await this.store.patchWorkspace(workspace.id, { protocolVersion: 2 });
      try { localStorage.setItem(`kept_sync_protocol:${workspace.partition}`,'2'); } catch {}
    }
    await this.applyCachedPreferences(workspace);
    // Show the notes now; their images are kept for offline use afterwards,
    // without holding up the notes or the rest of the sync (#207).
    this.cacheChanged$.next();
    this.cacheNoteMediaInBackground(snapshot.notes || [], workspace.partition);
  }

  private fetchSnapshot() {
    return new Promise<SyncSnapshot>((resolve, reject) => {
      let idle: ReturnType<typeof setTimeout> | undefined;
      let subscription: Subscription | undefined;
      const finish = () => { clearTimeout(idle); subscription?.unsubscribe(); };
      const waitForData = () => {
        clearTimeout(idle);
        idle = setTimeout(() => {
          finish();
          const error = new Error('Request timed out.');
          error.name = 'KeptRequestTimeout';
          reject(error);
        }, this.snapshotIdleTimeoutMs);
      };
      subscription = this.http.get<SyncSnapshot>(`${this.apiUrl}/sync/bootstrap`, {
        headers: this.requestHeaders(), params: { protocolVersion: '2' }, observe: 'events', reportProgress: true
      }).subscribe({
        next: event => {
          waitForData();
          if (event.type === HttpEventType.Response) { finish(); resolve(event.body as SyncSnapshot); }
        },
        error: error => { finish(); reject(error); }
      });
      waitForData();
    });
  }

  private async flushOutbox() {
    if (!this.currentPartition) return;
    let entries = await this.store.listOutbox(this.currentPartition);
    const workspace = this.activeContext?.workspace || await this.workspace();
    for (let entry of entries.filter(entry => entry.type === 'image.upload')) {
      let payload = entry.payload as any;
      let blob = await this.store.getBlob(workspace.partition, `media:${payload.url}`);
      // A photo missing from device storage can never upload. Set it aside
      // rather than stopping every other change from syncing (#213).
      if (!blob) { await this.setUploadAside(workspace, entry); continue; }
      // Normalize legacy failed uploads too. Preserve already-supported JPEG
      // bytes so retrying an accepted upload keeps its original content hash.
      let prepared: Awaited<ReturnType<typeof prepareNoteImage>>;
      try { prepared = await prepareNoteImage(blob, payload.filename || 'image', { keepJpegBytes: true }); }
      catch { await this.setUploadAside(workspace, entry); continue; }
      if (prepared.changed) {
        entry = await this.store.prepareQueuedImage(workspace, entry, prepared.blob, prepared.name);
        payload = entry.payload as any; blob = prepared.blob;
      }
      const body = await this.uploadCopy(blob);
      if (!body) { await this.setUploadAside(workspace, entry); continue; }
      const form = new FormData(); form.append('image',body,payload.filename || 'image'); form.append('operationId',entry.operationId);
      try {
        const uploaded = await this.withTimeout(firstValueFrom(this.http.post<{url:string}>(`${this.apiUrl}/uploads/images`,form,{headers:this.requestHeaders()})),uploadTimeoutMs(body.size));
        await this.store.acknowledgeImage(workspace,entry,uploaded.url);
      } catch (error) {
        await this.keepBlockedUpload(error, workspace, entry);
      }
    }
    entries = await this.store.listOutbox(workspace.partition);
    const encryptedRefs = (entry: OutboxEntry): string[] => {
      if (entry.type !== 'note.upsert' || (entry.payload as any)?.lockHash !== 'e2e:v1') return [];
      try { const files = JSON.parse((entry.payload as any).encryptedContent || '').files; return Array.isArray(files) ? files : []; }
      catch { return []; }
    };
    const needed = new Set(entries.flatMap(encryptedRefs));
    // Upload encrypted replacement files first. A quota/network failure must
    // never publish a new envelope and delete the old recoverable copies.
    const sealedUploads = entries.filter(entry => needed.has(entry.syncId) && ['attachment.upload', 'attachment.upsert'].includes(entry.type));
    if (sealedUploads.length) await this.flushAttachmentUploads(sealedUploads);
    entries = await this.store.listOutbox(workspace.partition);
    const uploads = entries.filter(entry => entry.type === 'attachment.upload' || entry.type === 'attachment.upsert');
    const waitingFiles = new Set(uploads.map(entry => entry.syncId));
    const waitingEncryptedNotes = new Set(entries.filter(entry => encryptedRefs(entry).some(id => waitingFiles.has(id))).map(entry => entry.syncId));
    // A note cannot publish device-only image URLs. Keep dependent changes
    // queued until their image uploads succeed, while unrelated edits proceed.
    const imageUrls = entries.filter(entry => entry.type === 'image.upload').map(entry => (entry.payload as { url: string }).url);
    const deferredNotes = new Set(entries.filter(entry => entry.type === 'note.upsert' &&
      imageUrls.some(url => JSON.stringify(entry.payload).includes(url))).map(entry => entry.syncId));
    const mutations = entries.filter(entry => !['image.upload','attachment.upload','attachment.upsert'].includes(entry.type) &&
      !(entry.type.startsWith('note.') && deferredNotes.has(entry.syncId)) &&
      !deferredNotes.has((entry.payload as any)?.noteSyncId) &&
      !waitingEncryptedNotes.has(entry.syncId) && !waitingEncryptedNotes.has((entry.payload as any)?.noteSyncId));
    for (let offset = 0; offset < mutations.length; offset += 500) await this.flushMutations(mutations.slice(offset,offset + 500));
    const attemptedSealed = new Set(sealedUploads.map(entry => entry.operationId));
    const remainingUploads = uploads.filter(entry => !attemptedSealed.has(entry.operationId));
    if (remainingUploads.length) await this.flushAttachmentUploads(remainingUploads);
    const remaining = await this.store.listOutbox(workspace.partition);
    this.requestHeaders();
    this.publishBlockedUploads(remaining);
  }

  private publishBlockedUploads(entries: OutboxEntry[]) {
    this.storageBlocked$.next(entries.some(entry => entry.blockedBy === 'storage'));
    this.uploadsRejected$.next(entries.filter(entry => entry.blockedBy === 'rejected').length);
  }

  private async keepBlockedUpload(error: unknown, workspace: Workspace, entry: OutboxEntry) {
    const status = error instanceof HttpErrorResponse ? error.status : 0;
    // 507: the server is full. 400/413/415/422: it won't take this file.
    // 409/410: a retried upload the server already refused or deleted, which
    // would fail the same way every time (#226).
    // Signed-out, permission, server and network errors still stop the sync.
    const reason = status === 507 ? 'storage' : [400, 409, 410, 413, 415, 422].includes(status) ? 'rejected' : undefined;
    if (!reason) throw error;
    // The server answered, so this is neither a network outage nor a reason to
    // discard local media or stop syncing other notes. It's retried next sync.
    this.requestHeaders();
    this.clearConnectionDegraded();
    if (await this.store.markUploadBlocked(workspace, entry, reason) && reason === 'storage') this.storageBlocked$.next(true);
  }

  private async setUploadAside(workspace: Workspace, entry: OutboxEntry) {
    this.requestHeaders();
    await this.store.markUploadBlocked(workspace, entry, 'rejected');
  }

  // WebKit can't put a File read back from IndexedDB into a request body
  // ("Unable to read form data file"). The iOS app's request bridge then sends
  // the upload empty, which the server rejects (#213). Upload a copy that's
  // already in memory instead. Returns undefined if the file can't be read.
  private async uploadCopy(blob: Blob): Promise<Blob | undefined> {
    try { return new Blob([await blob.arrayBuffer()], { type: blob.type }); }
    catch { return undefined; }
  }

  private noteCacheChange(entries: Array<{ type: string; syncId: string; payload: unknown }>, results?: MutationOutcome[]): NoteCacheChange | undefined {
    const ids = new Set<string>();
    const positionsOnly = entries.every(entry => entry.type === 'note.reorder');
    for (const entry of entries) {
      if (entry.type === 'note.reorder') {
        const positions = results ? results[entries.indexOf(entry)]?.positions : (entry.payload as any)?.positions;
        for (const id of positions ? positions.map((position: any) => position.syncId) : (entry.payload as any)?.syncIds || []) ids.add(id);
      }
      else if (['note.upsert','note.delete','note.organization','note.binder','note.view-state'].includes(entry.type)) ids.add(entry.syncId);
      else return undefined; // Catalogue, media and related resources need a full refresh.
    }
    return {noteSyncIds:[...ids], ...(positionsOnly ? {positionsOnly:true} : {})};
  }

  private async flushMutations(entries: OutboxEntry[]) {
    if (!this.currentPartition || !entries.length) return;
    const response = await this.withTimeout(firstValueFrom(this.http.post<{
      protocolVersion?: number; results: MutationOutcome[];
      serverTime: number;
      snapshot?: SyncSnapshot;
    }>(`${this.apiUrl}/sync/mutations`, {
      protocolVersion: 2,
      responseMode: 'ack',
      mutations: entries.map(entry => ({
        operationId: entry.operationId,
        type: entry.type,
        syncId: entry.syncId,
        payload: entry.payload,
        lww: entry.lww,
        // Lets the server merge this save's checklist item by item (#208).
        ...(entry.baseCheckBoxes ? { baseCheckBoxes: entry.baseCheckBoxes } : {}),
        // Lets the server tell whether this device saw the version it replaces (#225).
        ...(entry.base ? { baseOperationId: entry.base.operationId } : {})
      }))
    }, { headers: this.requestHeaders() })), this.syncRequestTimeoutMs);
    const workspace = this.activeContext?.workspace || await this.workspace();
    const snapshot = response.snapshot ? this.snapshotResources(response.snapshot) : undefined;
    const results = (response.results || []).map((result, index) => {
      const entry = entries[index];
      const type = entry?.type.split('.')[0] as ResourceType;
      const canonical = snapshot?.[type]?.find(value => value['syncId'] === entry.syncId);
      return { ...result, operationId: result.operationId || entry?.operationId,
        ...(canonical ? { canonical } : {}) };
    });
    const changed = await this.store.reconcile(workspace, { results, sent: entries, snapshot,
      cursor: response.snapshot?.cursor, serverTime: response.serverTime });
    this.keepLostVersions(entries, results);
    if (changed) this.cacheChanged$.next(response.snapshot ? undefined : this.noteCacheChange(entries,results));
    const pendingIds = new Set((await this.store.listOutbox(workspace.partition)).map(entry=>entry.operationId));
    // reconcile drops only permanently refused changes (see
    // isPermanentRejection), so a failure that left the queue was refused for
    // good. Say so once rather than leaving the queue stuck on "Couldn't sync".
    // A view setting or reminder dropped because its note is gone isn't worth
    // a message (#211, #231).
    const quiet = new Set(entries.filter(entry => entry.type === 'note.view-state' || entry.type === 'reminder.upsert').map(entry => entry.operationId));
    const refused = results.filter(result => !result.ok && !pendingIds.has(result.operationId) && !quiet.has(result.operationId));
    if (refused.length) this.announceRefusedChanges(refused);
    const failed = results.find(result => !result.ok && pendingIds.has(result.operationId));
    if (failed) {
      const entry = entries.find(item => item.operationId === failed.operationId);
      throw Object.assign(new Error(failed.error || 'A queued change could not be synchronized.'),
        { noteSyncId: entry ? this.entryNoteSyncId(entry) : undefined });
    }
  }

  // Two devices changed a note before they synced (#225). The newer save still
  // wins; when the other one changed what the note says, keep it as a copy.
  // Only for saves that waited at least 30 seconds to go out, as when this
  // device was offline: people editing a shared note live save within
  // seconds, and the newer edit keeps winning quietly there, as before.
  private keepLostVersions(entries: OutboxEntry[], results: Array<MutationOutcome & Record<string, any>>) {
    // Autosave queues several saves of one note; only its last one is kept.
    const lost = new Map<string, Record<string, any>>();
    entries.forEach((entry, index) => {
      const result = results[index];
      if (entry.type !== 'note.upsert' || !entry.base || !result?.ok) return;
      if (!(Date.now() - Number(entry.createdAt) >= OfflineSyncService.CONFLICT_COPY_MIN_WAIT_MS)) return;
      const saved = entry.payload as Record<string, any>;
      if (saved?.['lockHash'] === 'e2e:v1') return;
      const savedKey = noteContentKey(saved);
      // This device's save lost: keep it if it changed what the note says and
      // differs from the version that won.
      const current = result['current'] || (result['superseded'] ? result['payload'] : undefined);
      if (result['superseded'] && current && savedKey !== entry.base.contentKey && savedKey !== noteContentKey(current)) {
        lost.set(entry.syncId, saved);
      }
      // This device's save won over a version it never saw: keep that version
      // if it changed what the note says.
      const replaced = result['replaced'];
      if (replaced && replaced['lockHash'] !== 'e2e:v1') {
        const replacedKey = noteContentKey(replaced);
        if (replacedKey !== entry.base.contentKey && replacedKey !== savedKey) this.conflictCopies$.next(replaced);
      }
    });
    for (const note of lost.values()) this.conflictCopies$.next(note);
  }

  private announceRefusedChanges(refused: MutationOutcome[]) {
    const reason = refused[0].error || '';
    const text = refused.length === 1
      ? uiText('offline_sync.change_refused', { reason })
      : uiText('offline_sync.changes_refused', { count: refused.length, reason });
    try { (window as any).Snackbar?.show({ pos: 'bottom-left', text, duration: 8000 }); } catch {}
  }

  private snapshotResources(snapshot: SyncSnapshot): Partial<Record<ResourceType, any[]>> {
    return { note: snapshot.notes || [], reminder: snapshot.reminders || [], attachment: snapshot.attachments || [],
      ...(snapshot.protocolVersion === 2 ? { label: snapshot.labels || [], binder: snapshot.binders || [], savedPlace: snapshot.savedPlaces || [], preferences: snapshot.preferences || [] } : {}) };
  }

  private async flushAttachmentUploads(entries: OutboxEntry[]) {
    if (!this.currentPartition) return;
    const workspace = this.activeContext?.workspace || await this.workspace();
    for (const entry of entries) {
      if (!(await this.store.listOutbox(workspace.partition)).some(pending=>pending.operationId === entry.operationId)) continue;
      const payload = entry.payload as {
        noteSyncId: string;
        blobKey: string;
        filename: string;
        syncId: string;
      };
      const note = await this.store.getNoteBySyncId(this.currentPartition,payload.noteSyncId);
      if (!note?.id || note.id < 0) continue;
      const blob = await this.store.getBlob(workspace.partition, payload.blobKey || `attachment:${entry.syncId}`);
      const body = blob && await this.uploadCopy(blob);
      if (!blob || !body) { await this.setUploadAside(workspace, entry); continue; }
      const formData = new FormData();
      formData.append('file', body, payload.filename || (payload as any).originalName || 'attachment');
      formData.append('operationId', entry.operationId);
      formData.append('syncId', entry.syncId);
      try {
        const attachment = await this.withTimeout(
          firstValueFrom(this.http.post<NoteAttachmentI>(
            `${this.apiUrl}/notes/${note.id}/attachments?syncId=${encodeURIComponent(entry.syncId)}`,
            formData,
            { headers: this.requestHeaders() }
          )),
          uploadTimeoutMs(body.size)
        );
        await this.store.putBlob(workspace.partition, `attachment:${entry.syncId}`, blob);
        await this.store.reconcile(workspace,{sent:[entry],results:[{ok:true,operationId:entry.operationId,canonical:attachment as any}]});
        this.cacheChanged$.next();
      } catch (error) {
        await this.keepBlockedUpload(error, workspace, entry);
      }
    }
  }

  private async pullChanges() {
    if (!this.currentPartition) return;
    let state = await this.store.getSyncState(this.currentPartition);
    let hasMore = true;
    let changed = false;
    let fullRefresh = false;
    let positionsOnly = true;
    const noteSyncIds = new Set<string>();
    while (hasMore) {
      const response = await this.withTimeout(firstValueFrom(this.http.get<{
        protocolVersion?: number; changes: SyncChange[];
        cursor: number;
        hasMore: boolean;
        serverTime: number;
      }>(`${this.apiUrl}/sync/changes`, {
        headers: this.requestHeaders(),
        params: { cursor: String(state.cursor), limit: '500', protocolVersion: '2', notePositions: '1' }
      })), this.syncRequestTimeoutMs);
      const workspace = this.activeContext?.workspace || await this.workspace();
      const fullNotes = new Set((response.changes || []).filter(change => change.resourceType === 'note' && change.operation !== 'delete').map(change => change.resourceSyncId));
      const positions = (response.changes || []).filter(change => change.resourceType === 'notePosition' && change.operation !== 'delete' && !fullNotes.has(change.resourceSyncId))
        .map(change => ({ syncId: change.resourceSyncId, id: Number(change.payload?.['id']) }));
      if (positions.length && (await this.store.missingNotePositions(workspace.partition, positions)).length) {
        // A restored/partial cache may know a position before it knows the note.
        // Recover one consistent snapshot before advancing past those changes.
        await this.bootstrap();
        state = await this.store.getSyncState(this.currentPartition);
        changed = true;
        continue;
      }
      for (const change of response.changes || []) {
        if (change.resourceType !== 'notePosition') positionsOnly = false;
        if (change.resourceType === 'note' || change.resourceType === 'notePosition') noteSyncIds.add(change.resourceSyncId);
        else fullRefresh = true;
      }
      changed = await this.store.reconcile(workspace, { changes: response.changes || [], cursor: response.cursor ?? state.cursor, serverTime: response.serverTime }) || changed;
      // Notes that arrive after the first full sync need their images kept for
      // offline use too, not just the ones in that first download.
      const arrived = (response.changes || []).filter(change => change.resourceType === 'note' && change.operation !== 'delete' && change.payload)
        .map(change => change.payload as unknown as NoteI);
      if (arrived.length) this.cacheNoteMediaInBackground(arrived, workspace.partition);
      if (response.protocolVersion === 2 && this.protocolVersion !== 2) {
        await this.bootstrap();
      }
      state = await this.store.getSyncState(this.currentPartition);
      hasMore = !!response.hasMore;
    }
    await this.applyCachedPreferences(await this.workspace());
    if (changed) this.cacheChanged$.next(fullRefresh ? undefined : {noteSyncIds:[...noteSyncIds],positionsOnly});
  }

  private async applyCachedPreferences(workspace: Workspace) {
    if (this.protocolVersion !== 2) return;
    const [preferences] = await this.store.listResources<any>('preferences',workspace.partition);
    if (preferences) this.auth.applyWorkspacePreferences(preferences);
  }

  // A short reason for the sync status: the server's own message when there is
  // one, otherwise the HTTP status.
  private errorReason(error: unknown): string {
    if (error instanceof HttpErrorResponse) {
      const message = typeof error.error?.error === 'string' ? error.error.error : '';
      return (message || `HTTP ${error.status}`).slice(0, 200);
    }
    return error instanceof Error ? error.message.slice(0, 200) : '';
  }

  // The note a queued change belongs to: the note itself, or the one a
  // reminder, photo or file is attached to. Note order spans many notes.
  private entryNoteSyncId(entry: OutboxEntry): string | undefined {
    if (entry.type.startsWith('note.')) return entry.type === 'note.reorder' ? undefined : entry.syncId;
    const noteSyncId = (entry.payload as Record<string, unknown> | undefined)?.['noteSyncId'];
    return typeof noteSyncId === 'string' && noteSyncId ? noteSyncId : undefined;
  }

  // The id to open the note a failed change belongs to, if it is still here.
  private async errorNoteId(error: unknown, partition: string): Promise<number | null> {
    const syncId = (error as { noteSyncId?: unknown } | null)?.noteSyncId;
    if (typeof syncId !== 'string' || !partition) return null;
    try {
      const id = (await this.store.getNoteBySyncId(partition, syncId))?.id;
      return Number.isSafeInteger(id) && id !== 0 && id !== -1 ? id! : null;
    } catch { return null; }
  }

  private isOfflineError(error: unknown) {
    // The iOS native HTTP bridge uses -1 for transport failures; browser and
    // Android requests use 0. Neither status represents a server response.
    return this.isRequestTimeout(error) ||
      (error instanceof HttpErrorResponse && [-1, 0, 502, 503, 504].includes(error.status));
  }

  private requestHeaders() {
    if (this.activeContext && (this.activeContext.epoch !== this.epoch || this.partition !== this.activeContext.partition || this.auth.isLocal)) {
      const error = new Error('Obsolete synchronization request.');error.name = 'StaleSyncResponse';throw error;
    }
    return this.activeContext?.headers || this.auth.authHeaders();
  }

  private async withTimeout<T>(promise: Promise<T>, timeoutMs: number) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await Promise.race([
        promise,
        new Promise<T>((_resolve, reject) => {
          timer = setTimeout(() => {
            const error = new Error('Request timed out.');
            error.name = 'KeptRequestTimeout';
            reject(error);
          }, timeoutMs);
        })
      ]);
      if (this.activeContext && (this.activeContext.epoch !== this.epoch || this.auth.isLocal || this.partition !== this.activeContext.partition || this.auth.currentUser?.id !== this.activeContext.userId)) {
        const error = new Error('Obsolete synchronization response.'); error.name = 'StaleSyncResponse'; throw error;
      }
      this.clearConnectionDegraded();
      return result;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private isRequestTimeout(error: unknown) {
    return error instanceof Error && error.name === 'KeptRequestTimeout';
  }

  private scheduleDegradedRetries() {
    if (this.auth.isLocal || this.destroyed || !navigator.onLine || !this.currentPartition || this.retryTimer !== undefined) return;
    const delay = this.retryDelays[Math.min(this.retryAttempt, this.retryDelays.length - 1)];
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      this.retryAttempt += 1;
      this.zone.run(() => this.syncNow({ recovery: true }).catch(console.error));
    }, delay);
  }

  private clearRetryTimer() {
    if (this.retryTimer !== undefined) clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
  }

  // Photos of the notes just shown go to the front of the queue, so they're
  // kept before the rest of the library's.
  keepNoteMediaOffline(notes: NoteI[]) {
    if (this.currentPartition) this.cacheNoteMediaInBackground(notes, this.currentPartition, true);
  }

  private cacheNoteMediaInBackground(notes: NoteI[], partition: string, first = false) {
    if (partition !== this.mediaPartition) { this.mediaQueue = []; this.mediaPartition = partition; }
    const urls = new Set<string>();
    for (const note of notes) {
      (note.images || []).forEach(image => {
        if (image.dataUrl) urls.add(image.dataUrl);
      });
      for (const match of String(note.noteBody || '').matchAll(/<img[^>]+src=["']([^"']+)["']/gi)) {
        if (match[1]) urls.add(match[1]);
      }
    }
    const added = [...urls].filter(url => !url.startsWith('data:') && !url.startsWith('blob:'));
    const rest = this.mediaQueue.filter(url => !urls.has(url));
    this.mediaQueue = first ? [...added, ...rest] : [...rest, ...added];
    // One run at a time; it takes whatever is queued, including photos queued while it runs.
    this.mediaCaching ||= this.cacheQueuedMedia(partition).catch(console.error)
      .finally(() => { this.mediaCaching = undefined; if (this.mediaQueue.length && this.mediaPartition === this.currentPartition) this.cacheNoteMediaInBackground([], this.mediaPartition); });
  }

  private async afterSyncIdle(partition: string) {
    for (let idle = 0; idle < this.mediaCacheQuietSeconds;) {
      await new Promise(resolve => setTimeout(resolve, 1000));
      if (this.destroyed || partition !== this.currentPartition) return false;
      idle = this.running ? 0 : idle + 1;
    }
    return true;
  }

  private async cacheQueuedMedia(partition: string) {
    if (!await this.afterSyncIdle(partition) || !navigator.onLine) return;
    // A couple at a time, skipping images already kept on this device, so a
    // repeated full download doesn't fetch the whole photo library again.
    const worker = async () => {
      for (;;) {
        if (partition !== this.currentPartition || partition !== this.mediaPartition || !navigator.onLine) return;
        const url = this.mediaQueue.shift();
        if (url === undefined) return;
        try {
          const canonical = this.auth.canonicalImageUrl(url);
          if (await this.store.getBlob(partition, `media:${canonical}`)) continue;
          await this.store.cacheMedia(partition, canonical, await this.auth.prepareImageUrl(url));
        } catch { /* Missing media must not prevent notes from syncing. */ }
      }
    };
    await Promise.all(Array.from({ length: this.mediaCacheConcurrency }, worker));
  }
}
