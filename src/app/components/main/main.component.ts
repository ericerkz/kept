import { uiLocale, uiWeekdays, uiText, uiPlural, uiTimepickerLabels } from 'src/app/i18n/messages';
import { NativeWorkspaceService } from 'src/app/services/native-workspace.service';
import { WorkspaceBackupService } from 'src/app/services/workspace-backup.service';
import { DeviceServerMoveService } from 'src/app/services/device-server-move.service';
import { Router } from '@angular/router';
import { AfterViewInit, Component, ElementRef, NgZone, OnDestroy, OnInit, ViewChild } from '@angular/core';
import { TimepickerUI, type ConfirmEventData } from 'timepicker-ui';
import { Capacitor, registerPlugin } from '@capacitor/core';
import { KeptAction, KeptActionPlan, KeptPlanExecution, KeptPlanValidation } from 'src/app/interfaces/ai';
import { AiService } from 'src/app/services/ai.service';
import { ReminderService } from 'src/app/services/reminder.service';
import { SharedService } from 'src/app/services/shared.service';
import { NotesService } from 'src/app/services/notes.service';
import { ShareUserI } from 'src/app/interfaces/users';
import { bgColors } from 'src/app/interfaces/tooltip';
import { LocationSavedPlacesService, type LocationSavedPlace } from 'src/app/services/location-saved-places.service';
import { androidSmartCaptureUiAllowed, isNativePhonePlatform } from 'src/app/utils/platform';
import { AuthService } from 'src/app/services/auth.service';
import { OfflineSyncService } from 'src/app/services/offline-sync.service';
import { OfflineSmartCaptureService } from 'src/app/services/offline-smart-capture.service';
import { UserPreferencesService } from 'src/app/services/user-preferences.service';
import { ensureTimepickerWheelPlugin } from 'src/app/utils/timepicker-wheel';
import { VoiceNotesService } from 'src/app/services/voice-notes.service';
import { filter, firstValueFrom, type Subscription } from 'rxjs';
import { QuickAddService, quickAddBodyHtml } from 'src/app/services/quick-add.service';

declare var Snackbar: any;

interface SmartCaptureEstimateAction {
  type: string;
  intent?: string;
  confidence?: number;
}

interface SmartCaptureEstimate {
  transcript?: string;
  status?: 'starting' | 'listening' | 'transcribing' | 'planning';
  estimatedActions?: SmartCaptureEstimateAction[];
}

type AndroidSmartCaptureProvider = 'gemini-nano' | 'local-model' | 'rules' | 'none';

interface AndroidLocalModelStatus {
  installed: boolean;
  downloading: boolean;
  downloadProgress?: number;
  modelName?: string;
  modelVersion?: string;
  sizeBytes?: number;
  error?: string;
}

interface AndroidSmartCaptureStatus {
  currentProvider: AndroidSmartCaptureProvider;
  available: boolean;
  nano?: {
    available: boolean;
    provider: 'gemini-nano';
    downloading: boolean;
    baseModelName?: string;
    reasonUnavailable?: string;
    statusCode?: string;
    structuredOutput?: boolean;
  };
  localModel?: AndroidLocalModelStatus;
  lastRun?: {
    provider: AndroidSmartCaptureProvider;
    baseModelName?: string;
    structuredOutput?: boolean;
    at?: string;
  } | null;
}

interface SmartCaptureResult {
  actionPlan?: KeptActionPlan;
  transcript?: string;
  text?: string;
  provider?: AndroidSmartCaptureProvider;
}

interface KeptSmartCapturePlugin {
  checkPermissions(): Promise<{
    microphone: string;
    speechRecognition: string;
    speechRecognitionAvailable: boolean;
  }>;
  requestMicrophoneAccess(): Promise<any>;
  requestSpeechAccess(): Promise<any>;
  startVoiceCapture(input?: {
    locale?: string;
    language?: string;
  }): Promise<{
    listening: boolean;
    text: string;
  }>;
  stopVoiceCapture(): Promise<{
    text: string;
    isFinal: boolean;
    status: string;
    listening: boolean;
  }>;
  cancelVoiceCapture(): Promise<void>;
  addListener(
    eventName: 'voiceTranscript',
    listenerFunc: (event: {
      text?: string;
      isFinal?: boolean;
      status?: 'idle' | 'starting' | 'listening' | 'transcribing' | 'final' | 'cancelled' | 'error';
      listening?: boolean;
      error?: string;
    }) => void
  ): Promise<{ remove: () => Promise<void> }>;
  getStatus(): Promise<AndroidSmartCaptureStatus>;
  analyze(input: {
    text: string;
    timezone?: string;
    locale?: string;
    schemaVersion?: number;
    context?: unknown;
  }): Promise<SmartCaptureResult>;
}

interface KeptModelManagerPlugin {
  getStatus(): Promise<AndroidLocalModelStatus>;
  downloadModel(): Promise<AndroidLocalModelStatus>;
  deleteModel(): Promise<void>;
}

const KeptSmartCapture = registerPlugin<KeptSmartCapturePlugin>('KeptSmartCapture');
const KeptModelManager = registerPlugin<KeptModelManagerPlugin>('KeptModelManager');

@Component({
    selector: 'app-main',
    templateUrl: './main.component.html',
    styleUrls: ['./main.component.scss'],
    standalone: false
})

export class MainComponent implements OnInit, AfterViewInit, OnDestroy {
  // The desktop side menu is fixed 94px from the top, below the header. Banners
  // above the page (a new release, a backup reminder) push the page down, so
  // the menu starts below them until they scroll away.
  @ViewChild('layoutRow') private layoutRow?: ElementRef<HTMLElement>;
  private sidenavTopFrame?: number;
  private sidenavTopObserver?: ResizeObserver;
  private readonly scheduleSidenavTop = () => {
    if (this.sidenavTopFrame !== undefined || this.destroyed) return;
    this.sidenavTopFrame = requestAnimationFrame(() => {
      this.sidenavTopFrame = undefined;
      const row = this.layoutRow?.nativeElement;
      if (!row) return;
      const top = `${Math.max(94, Math.round(row.getBoundingClientRect().top + 30))}px`;
      if (document.documentElement.style.getPropertyValue('--kept-sidenav-top') !== top) document.documentElement.style.setProperty('--kept-sidenav-top', top);
    });
  };


  get nativePhoneLayout() {
    return isNativePhonePlatform();
  }
  installHelpOpen = false;
  smartCaptureOpen = false;
  smartCaptureListening = false;
  smartCaptureLoading = false;
  smartCaptureRunning = false;
  smartVoiceCapturing = false;
  smartCaptureAvailable = false;
  smartCaptureTranscript = '';
  smartCaptureEstimate: SmartCaptureEstimate | null = null;
  smartCapturePlan: KeptActionPlan | null = null;
  smartCaptureValidation: KeptPlanValidation | null = null;
  smartCaptureResult: KeptPlanExecution | null = null;
  smartCaptureError = '';
  smartCaptureProvider: 'ios' | 'gemini-nano' | 'local-model' | null = null;
  showGemmaFallbackInstallPrompt = false;
  gemmaFallbackInstalling = false;
  gemmaFallbackProgress?: number;
  gemmaFallbackError = '';
  smartCaptureInstallPromptRequested = false;
  androidSmartCaptureStatus: AndroidSmartCaptureStatus | null = null;
  smartShareUsers: ShareUserI[] = [];
  selectedSmartActions = new Set<number>();
  smartReminderActionIndex: number | null = null;
  smartReminderDate = '';
  smartReminderTime = '';
  get calendarWeekdays() { return uiWeekdays(); }
  calendarMonth = this.startOfMonth(new Date());
  private smartReminderTimePicker?: TimepickerUI;
  private smartReminderTimePickerInput?: HTMLInputElement;
  private smartVoiceTranscriptListener?: { remove: () => Promise<void> | void };
  private gemmaFallbackProgressTimer?: number;
  private smartCaptureEventHandler = (event: Event) => this.handleSmartCaptureEvent(event as CustomEvent);
  private smartCaptureEstimateEventHandler = (event: Event) => this.handleSmartCaptureEstimateEvent(event as CustomEvent);
  readonly smartProposalColors = Object.values(bgColors).filter(color => !!color);
  private smartProposalColorCache = new Map<string, string>();
  private smartSavedPlaces: LocationSavedPlace[] = [];
  private smartSavedPlacesLoaded = false;
  private smartCaptureValidatedOffline = false;

  showDeviceSyncInvite = false;
  private destroyed = false;

  // The shared binder on screen, when it's shared with you as view only (#138).
  viewOnlyBinder() {
    const id = Number(this.router.url.match(/^\/shared-binder\/(\d+)/)?.[1]);
    return id ? this.Shared.sharedBinders.find(binder => binder.id === id && binder.viewOnly) || null : null;
  }

  constructor(
    public Shared: SharedService,
    public auth: AuthService,
    public backups: WorkspaceBackupService,
    private nativeWorkspace: NativeWorkspaceService,
    private ai: AiService,
    private notes: NotesService,
    private reminders: ReminderService,
    private savedPlaces: LocationSavedPlacesService,
    private offlineSmartCapture: OfflineSmartCaptureService,
    private ngZone: NgZone,
    public offlineSync: OfflineSyncService,
    private preferences: UserPreferencesService,
    private deviceMove: DeviceServerMoveService,
    private router: Router,
    private quickAdd: QuickAddService,
    private voice: VoiceNotesService
  ) {}

  openMobileComposer() {
    this.Shared.openMobileComposer.next(true)
  }

  private async initializeDeviceSyncInvite() {
    await this.auth.workspace.ready;
    if (this.destroyed) return;
    if (await this.deviceMove.resumeCloudMove()) return;
    await this.deviceMove.ready;
    if (!this.destroyed) this.ngZone.run(() => { this.showDeviceSyncInvite = this.deviceMove.claimInvite(); });
  }

  tryDeviceSync() {
    this.showDeviceSyncInvite = false;
    return this.deviceMove.openCloudMove();
  }

  async startSmartCapture() {
    if (this.isAndroidSmartCapture() && !this.androidSmartCaptureUiAllowed()) return;

    if (this.isAndroidSmartCapture()) {
      this.smartCaptureInstallPromptRequested = true;
      await this.refreshSmartCaptureAvailability(true);
      if (!this.smartCaptureAvailable) {
        this.showGemmaFallbackInstallPrompt = true;
        return;
      }
      await this.beginSmartCaptureListening();
      return;
    }

    if (this.isIosSmartCapture()) {
      if (!this.smartCaptureAvailable) {
        await this.refreshSmartCaptureAvailability();
        if (!this.smartCaptureAvailable) return;
      }
      await this.beginSmartCaptureListening();
    }
  }

  smartCaptureEntryVisible() {
    if (this.isAndroidSmartCapture() && !this.androidSmartCaptureUiAllowed()) return false;
    return this.smartCaptureAvailable || this.isAndroidSmartCapture();
  }

  androidSmartCaptureUiAllowed() {
    return androidSmartCaptureUiAllowed();
  }

  gemmaFallbackProgressPercent() {
    if (this.gemmaFallbackProgress == null) return null;
    return Math.round(Math.max(0, Math.min(1, this.gemmaFallbackProgress)) * 100);
  }

  private openSmartCaptureListening() {
    this.setSmartCaptureDocumentLock(true);
    this.smartCaptureError = '';
    this.smartCaptureOpen = true;
    this.smartCaptureListening = true;
    this.smartCaptureTranscript = '';
    this.smartCaptureEstimate = null;
    this.smartCapturePlan = null;
    this.smartCaptureValidation = null;
    this.smartCaptureResult = null;
    this.selectedSmartActions.clear();
    this.smartProposalColorCache.clear();
    this.smartShareUsers = [];
    this.closeSmartReminderPicker();
  }

  async beginSmartCaptureListening() {
    if (!this.isIosSmartCapture() && !this.isAndroidSmartCapture()) return;
    this.openSmartCaptureListening();
    const plugin = this.smartVoicePlugin();
    if (!plugin?.startVoiceCapture) {
      this.smartCaptureError = uiText('main.smart_capture_is_waiting_for_the_voice_capture_plugin');
      return;
    }

    try {
      await this.loadSmartSavedPlaces(true);
      if (this.isAndroidSmartCapture()) await this.ensureAndroidSmartCaptureVoicePermissions();
      await this.bindVoiceTranscriptListener(plugin);
      if (this.isAndroidSmartCapture()) {
        await this.nextPaint();
        await plugin.startVoiceCapture({ locale: navigator.language });
      } else {
        await plugin.startVoiceCapture();
      }
      this.smartCaptureListening = true;
      this.smartVoiceCapturing = true;
    } catch (error: any) {
      this.smartVoiceCapturing = false;
      this.smartCaptureListening = false;
      this.smartCaptureLoading = false;
      this.smartCaptureError = error?.message || 'Could not start Smart Capture voice input.';
    }
  }

  private nextPaint() {
    return new Promise<void>(resolve => {
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
    });
  }

  installPwa() {
    // If the browser fired beforeinstallprompt (Android Chrome / desktop
    // PWA-capable), invoke it directly; otherwise show iOS-style "Add to
    // Home Screen" walkthrough.
    if (this.Shared.deferredInstallPrompt) {
      const promptEvent = this.Shared.deferredInstallPrompt
      this.Shared.deferredInstallPrompt = undefined
      promptEvent.prompt()
      promptEvent.userChoice.finally(() => this.Shared.updateInstallVisibility())
      return
    }
    this.installHelpOpen = true
  }

  dismissInstallFab(event: Event) {
    event.stopPropagation()
    this.Shared.dismissInstallFab()
  }

  ngOnInit(): void {
    void this.initializeDeviceSyncInvite();
    this.refreshSmartCaptureAvailability();
    if (this.isAndroidSmartCapture()) {
      setTimeout(() => this.ngZone.run(() => this.refreshSmartCaptureAvailability()), 800);
    }
    window.addEventListener('kept-smart-capture-estimate', this.smartCaptureEstimateEventHandler as EventListener);
    window.addEventListener('kept-smart-capture-plan', this.smartCaptureEventHandler as EventListener);
    window.addEventListener('smartCaptureCompleted', this.smartCaptureEventHandler as EventListener);
    (window as any).KeptSmartCapture = {
      ...((window as any).KeptSmartCapture || {}),
      receiveEstimate: (payload: SmartCaptureEstimate) => this.ngZone.run(() => this.receiveSmartCaptureEstimate(payload)),
      receivePlan: (payload: any) => this.ngZone.run(() => this.receiveSmartCapture(payload))
    };
  }

  ngAfterViewInit(): void {
    // Whichever part of Kept found the recording: a note open at startup may be first.
    this.voiceRecovered = this.voice.recovered$.subscribe(() => {
      try { Snackbar.show({ pos: 'bottom-left', text: uiText('voice.recovered'), duration: 6000 }); } catch {}
    });
    this.ngZone.runOutsideAngular(() => {
      window.addEventListener('scroll', this.scheduleSidenavTop, { capture: true, passive: true });
      window.addEventListener('resize', this.scheduleSidenavTop, { passive: true });
      if (typeof ResizeObserver === 'function') {
        this.sidenavTopObserver = new ResizeObserver(this.scheduleSidenavTop);
        this.sidenavTopObserver.observe(document.body);
      }
      this.scheduleSidenavTop();
    });
    void this.openQuickAdd();
    void this.recoverVoiceNotes();
  }

  // Recordings left from when Kept was closed or stopped by the phone (#236).
  private async recoverVoiceNotes() {
    await this.auth.workspace.ready;
    await firstValueFrom(this.notes.notesList$.pipe(filter(notes => !!notes)));
    if (this.destroyed) return;
    await this.voice.refresh();
    await this.voice.recover();
  }

  // A quick add link (/new#…) that waited for sign-in: open its note.
  private async openQuickAdd() {
    await this.auth.workspace.ready;
    if (this.destroyed || (!this.auth.isLocal && !this.auth.currentUser)) return;
    const quickAdd = this.quickAdd.take();
    if (!quickAdd) return;
    // Just a page: save the link alone, so the note shows as its large preview
    // card, which has the page's title. Selected text keeps the title above it.
    const linkOnly = !!quickAdd.url && !quickAdd.text && this.preferences.value.richLinkPreviews;
    this.Shared.widgetCreateRequested.next({
      requestId: `${Date.now()}-${Math.random().toString(36).slice(2)}`,
      type: 'plain', title: linkOnly ? '' : quickAdd.title, bodyHtml: quickAddBodyHtml(quickAdd),
      quickAdd: { closeWhenSaved: quickAdd.close, labels: quickAdd.labels, color: quickAdd.color, pattern: quickAdd.pattern }
    });
  }

  private voiceRecovered?: Subscription;

  ngOnDestroy(): void {
    this.destroyed = true;
    this.voiceRecovered?.unsubscribe();
    window.removeEventListener('scroll', this.scheduleSidenavTop, { capture: true });
    window.removeEventListener('resize', this.scheduleSidenavTop);
    this.sidenavTopObserver?.disconnect();
    if (this.sidenavTopFrame !== undefined) cancelAnimationFrame(this.sidenavTopFrame);
    document.documentElement.style.removeProperty('--kept-sidenav-top');
    window.removeEventListener('kept-smart-capture-estimate', this.smartCaptureEstimateEventHandler as EventListener);
    window.removeEventListener('kept-smart-capture-plan', this.smartCaptureEventHandler as EventListener);
    window.removeEventListener('smartCaptureCompleted', this.smartCaptureEventHandler as EventListener);
    this.stopGemmaFallbackProgressPolling();
    this.cancelNativeVoiceCapture();
    this.setSmartCaptureDocumentLock(false);
  }

  private handleSmartCaptureEstimateEvent(event: CustomEvent) {
    this.ngZone.run(() => this.receiveSmartCaptureEstimate(event.detail || (event as any).data || {}));
  }

  private handleSmartCaptureEvent(event: CustomEvent) {
    this.ngZone.run(() => this.receiveSmartCapture(event.detail || (event as any).data || {}));
  }

  receiveSmartCaptureEstimate(payload: SmartCaptureEstimate) {
    if (!payload?.estimatedActions?.length) return;
    if (payload.transcript) this.smartCaptureTranscript = payload.transcript;
    this.smartCaptureEstimate = payload;
    this.setSmartCaptureDocumentLock(true);
    this.smartCaptureOpen = true;
    this.smartCaptureListening = payload.status === 'listening';
    this.smartCaptureError = '';
  }

  async receiveSmartCapture(payload: { transcript?: string; actionPlan?: KeptActionPlan; plan?: KeptActionPlan }) {
    const actionPlan = payload.actionPlan || payload.plan;
    if (!actionPlan) {
      if (payload.transcript) this.smartCaptureTranscript = payload.transcript;
      return;
    }
    this.smartCaptureTranscript = payload.transcript || '';
    this.smartCapturePlan = actionPlan;
    this.smartProposalColorCache.clear();
    this.setSmartCaptureDocumentLock(true);
    this.smartCaptureEstimate = null;
    this.smartCaptureResult = null;
    this.smartCaptureError = '';
    this.smartCaptureValidation = null;
    this.smartCaptureOpen = true;
    this.smartCaptureListening = false;
    this.closeSmartReminderPicker();
    this.selectedSmartActions = new Set((actionPlan.actions || []).map((_action, index) => index));
    this.loadSmartShareUsers();
    await this.validateSmartCapture();
  }

  async validateSmartCapture() {
    if (!this.smartCapturePlan) return;
    const selectedBefore = new Set(this.selectedSmartActions);
    const previousActionCount = this.smartCapturePlan.actions?.length || 0;
    this.smartCaptureLoading = true;
    this.smartCaptureError = '';
    this.smartCaptureValidatedOffline = false;
    try {
      if (this.auth.isLocal || !navigator.onLine) {
        this.smartCaptureValidation = this.offlineSmartCapture.validate(this.smartCaptureTranscript, this.smartCapturePlan);
        this.smartCaptureValidatedOffline = true;
        if (this.auth.isLocal) {
          await this.nativeWorkspace.ready;
          const supported = this.nativeWorkspace.capabilities$.value?.offlineCaptureActions || [];
          const unavailable = this.smartCaptureValidation.normalizedPlan.actions.find(action=>!supported.includes(action.type));
          if (unavailable) {
            this.smartCaptureValidation.valid = false;this.smartCaptureValidation.ok = false;
            this.smartCaptureValidation.errors.push(`This app version does not support ${unavailable.type} in device-only Smart Capture.`);
          }
        }
      } else {
        try {
          this.smartCaptureValidation = await this.ai.validatePlan(this.smartCaptureTranscript, this.smartCapturePlan);
        } catch (error: any) {
          if (error?.status !== 0) throw error;
          this.smartCaptureValidation = this.offlineSmartCapture.validate(this.smartCaptureTranscript, this.smartCapturePlan);
          this.smartCaptureValidatedOffline = true;
        }
      }
      this.smartCapturePlan = this.smartCaptureValidation.normalizedPlan;
      this.ensureSmartProposalColors(this.smartCapturePlan);
      const nextIndexes = (this.smartCapturePlan.actions || []).map((_action, index) => index);
      this.selectedSmartActions = previousActionCount === nextIndexes.length
        ? new Set(nextIndexes.filter(index => selectedBefore.has(index)))
        : new Set(nextIndexes);
      this.selectReminderActions();
    } catch (error: any) {
      this.smartCaptureError = error?.error?.error || error?.error?.errors?.join(' ') || 'Could not validate Smart Capture plan.';
    } finally {
      this.smartCaptureLoading = false;
    }
  }

  toggleSmartAction(index: number, checked: boolean) {
    const indexes = checked
      ? [index, ...this.connectedShareActionIndexes(index), ...this.connectedReminderActionIndexes(index), ...this.prerequisiteActionIndexes(index)]
      : [index, ...this.connectedShareActionIndexes(index), ...this.connectedReminderActionIndexes(index), ...this.dependentActionIndexes(index)];
    for (const actionIndex of indexes) {
      if (checked) this.selectedSmartActions.add(actionIndex);
      else this.selectedSmartActions.delete(actionIndex);
    }
  }

  private selectReminderActions() {
    for (const [index, action] of (this.smartCapturePlan?.actions || []).entries()) {
      if (this.isReminderProposal(action)) this.selectedSmartActions.add(index);
    }
  }

  isSmartActionSelected(index: number) {
    return this.selectedSmartActions.has(index);
  }

  selectedActionIndexes() {
    return (this.smartCapturePlan?.actions || [])
      .map((_action, index) => index)
      .filter(index => this.isSmartActionSelected(index));
  }

  private isReminderAction(action: any) {
    return action?.type === 'set_reminder'
      || action?.type === 'reminder'
      || action?.intent === 'reminder'
      || !!(action?.dueAtUtc || action?.dueAt || action?.datetime || action?.dateTime);
  }

  isReminderProposal(action: any) {
    return this.isReminderAction(action) || this.proposalBadge(action) === 'Reminder';
  }

  async runSmartCapture(selectedOnly = false) {
    if (!this.smartCapturePlan || !this.smartCaptureValidation?.valid) return;
    const selectedActionIndexes = selectedOnly ? this.selectedActionIndexes() : undefined;
    const preparedPlan = this.prepareSmartCapturePlan(selectedActionIndexes);
    if (!preparedPlan) return;
    this.smartCaptureRunning = true;
    this.smartCaptureError = '';
    this.smartCaptureResult = null;
    try {
      const executeOffline = this.auth.isLocal || this.smartCaptureValidatedOffline || !navigator.onLine;
      this.smartCaptureResult = executeOffline
        ? await this.offlineSmartCapture.execute(preparedPlan, selectedActionIndexes)
        : await this.ai.executePlan(this.smartCaptureTranscript, preparedPlan, {
            confirmed: true,
            selectedActionIndexes
          });
      if (!this.smartCaptureResult.ok) {
        throw { error: { failed: this.smartCaptureResult.failed } };
      }
      const confirmedActions = selectedActionIndexes
        ? preparedPlan.actions.filter((_action, index) => selectedActionIndexes.includes(index))
        : preparedPlan.actions;
      await this.syncNativeConfirmedReminders(confirmedActions);
      if (!executeOffline) {
        await this.notes.ensureNotesVisible(this.smartCaptureResult.createdNoteIds || []);
        await this.notes.load(undefined, { cacheBust: true });
        await this.reminders.load();
      }
      this.closeSmartCapture();
      requestAnimationFrame(() => requestAnimationFrame(() => {
        window.dispatchEvent(new CustomEvent('kept-smart-capture-notes-added'));
        window.dispatchEvent(new Event('resize'));
      }));
    } catch (error: any) {
      const errors = error?.error?.errors || error?.error?.failed?.map((f: any) => f.error);
      this.smartCaptureError = Array.isArray(errors) ? (errors.join(' ')) : ((error?.error?.error || 'Could not run Smart Capture plan.'));
    } finally {
      this.smartCaptureRunning = false;
    }
  }

  private prepareSmartCapturePlan(selectedActionIndexes?: number[]) {
    if (!this.smartCapturePlan) return null;
    this.ensureSmartProposalColors(this.smartCapturePlan);
    const selected = selectedActionIndexes ? new Set(selectedActionIndexes) : null;
    const plan: KeptActionPlan = {
      ...this.smartCapturePlan,
      actions: this.smartCapturePlan.actions.map(action => ({ ...action }))
    };

    for (let index = 0; index < plan.actions.length; index++) {
      if (selected && !selected.has(index)) continue;
      const action = plan.actions[index] as any;
      if ((action.type === 'create_text_note' || action.type === 'create_todo_note') && !action.bgColor) {
        action.bgColor = this.proposalColor(action, index);
      }
      if (action.type !== 'set_reminder' || this.smartReminderHasTrigger(action)) continue;
      this.smartCaptureError = uiText('main.pick_a_reminder_date_and_time_before_running_smart_capture');
      this.openSmartReminderPicker(index);
      return null;
    }

    this.smartCapturePlan = plan;
    return plan;
  }

  closeSmartCapture() {
    this.smartCaptureOpen = false;
    this.setSmartCaptureDocumentLock(false);
    this.smartCaptureListening = false;
    this.smartCaptureLoading = false;
    this.smartCaptureRunning = false;
    this.smartVoiceCapturing = false;
    this.smartCaptureEstimate = null;
    this.smartCapturePlan = null;
    this.smartCaptureValidation = null;
    this.smartCaptureResult = null;
    this.smartCaptureError = '';
    this.smartCaptureValidatedOffline = false;
    this.smartShareUsers = [];
    this.selectedSmartActions.clear();
    this.closeSmartReminderPicker();
    this.removeVoiceTranscriptListener();
  }

  async cancelSmartCapture() {
    await this.cancelNativeVoiceCapture();
    this.closeSmartCapture();
  }

  async toggleSmartVoiceCapture() {
    if (!this.isIosSmartCapture() && !this.isAndroidSmartCapture()) return;
    if (this.smartVoiceCapturing) {
      await this.stopNativeVoiceCapture();
      return;
    }
    await this.beginSmartCaptureListening();
  }

  async finishSmartCaptureVoice() {
    if (this.smartCaptureLoading) return;
    this.smartCaptureLoading = true;
    this.smartCaptureError = '';
    try {
      const command = await this.commandForSmartCapturePlanning();
      if (!command) {
        this.smartCaptureError = uiText('main.say_something_first_then_tap_done');
        return;
      }
      const plugin = this.keptIntelligencePlugin();
      if (this.isAndroidSmartCapture()) {
        await this.loadSmartSavedPlaces(true);
        const result = await KeptSmartCapture.analyze({
          text: command,
          timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
          locale: navigator.language,
          schemaVersion: 1,
          context: await this.smartCaptureContext()
        });
        if (!result?.actionPlan) {
          this.smartCaptureError = uiText('main.smart_capture_did_not_return_an_action_plan');
          return;
        }
        await this.receiveSmartCapture({ transcript: result.transcript || result.text || command, actionPlan: result.actionPlan });
        return;
      }
      if (!plugin?.processTextCommand) {
        this.smartCaptureError = uiText('main.smart_capture_is_waiting_for_the_ios_planning_plugin');
        return;
      }
      await this.loadSmartSavedPlaces(true);
      const savedLocations = this.smartSavedLocationsContext();
      const result = await plugin.processTextCommand({
        command,
        savedLocations,
        context: await this.smartCaptureContext()
      });
      if (!result?.actionPlan) {
        this.smartCaptureError = uiText('main.smart_capture_did_not_return_an_action_plan');
        return;
      }
      await this.receiveSmartCapture({ transcript: command, actionPlan: result?.actionPlan });
    } catch (error: any) {
      // The Android plugin rejects with a code for errors meant for the user, so they can be translated.
      this.smartCaptureError = error?.code === 'smart_capture_no_items'
        ? uiText('main.couldn_t_come_up_with_items_for_that_list_try_listing_them')
        : error?.code === 'smart_capture_preparing'
          ? uiText('main.smart_capture_is_still_getting_ready_on_this_phone_try_again_in_a')
          : error?.message || uiText('main.could_not_prepare_the_smart_capture_proposal');
    } finally {
      this.smartCaptureLoading = false;
    }
  }

  async smartPrimaryAction() {
    if (this.smartCapturePlan) {
      await this.runSmartCapture(true);
      return;
    }
    await this.finishSmartCaptureVoice();
  }

  smartPrimaryLabel() {
    if (!this.smartCapturePlan) return this.smartCaptureLoading || this.smartCaptureEstimate ? (uiText('main.planning')) : (uiText('common.done'));
    return this.smartCaptureRunning ? (uiText('settings.saving')) : (uiText('user_management.approve'));
  }

  smartPrimaryDisabled() {
    if (!this.smartCapturePlan) return this.smartCaptureLoading || !!this.smartCaptureEstimate;
    return this.smartCaptureRunning || !this.selectedActionIndexes().length || !this.smartCaptureValidation?.valid;
  }

  smartVoiceIcon() {
    return this.smartVoiceCapturing ? 'stop' : 'mic';
  }

  private keptIntelligencePlugin() {
    return (window as any).Capacitor?.Plugins?.KeptIntelligence;
  }

  private smartVoicePlugin() {
    return this.isAndroidSmartCapture() ? KeptSmartCapture : this.keptIntelligencePlugin();
  }

  private async smartCaptureContext() {
    const workspace = await this.offlineSync.workspace();
    const notes = this.Shared.note.all.filter(note=>!note.locked && !note.trashed).slice(0,100).map(note=>({
      id:note.id,syncId:note.syncId,title:note.noteTitle,bodyPreview:String(note.noteBody || '').slice(0,1000),
      type:note.isCbox ? 'todo' : 'text',checklistPreview:(note.checkBoxes || []).slice(0,30),labels:note.labels,updatedAt:note.updatedAt
    }));
    return {workspace:{id:workspace.id,generation:workspace.generation,revision:workspace.revision,mode:workspace.mode},
      localMode:this.auth.isLocal,offline:this.auth.isLocal || !navigator.onLine,
      savedLocations:this.smartSavedLocationsContext(),currentUser:this.auth.currentUser ? {id:this.auth.currentUser.id,username:this.auth.currentUser.username,displayName:this.auth.currentUser.displayName} : null,
      recentNotes:notes,candidateNotes:notes,labels:this.Shared.label.list,users:[]};
  }

  isIosSmartCapture() {
    return Capacitor.getPlatform() === 'ios';
  }

  isAndroidSmartCapture() {
    return Capacitor.getPlatform() === 'android';
  }

  private async loadSmartSavedPlaces(force = false) {
    if (this.smartSavedPlacesLoaded && !force) return;
    try {
      this.smartSavedPlaces = await this.savedPlaces.list();
      this.smartSavedPlacesLoaded = true;
    } catch (error) {
      console.warn('Could not load saved locations for Smart Capture', error);
      this.smartSavedPlaces = [];
      this.smartSavedPlacesLoaded = true;
    }
  }

  private smartSavedLocationsContext() {
    return this.smartSavedPlaces.map(place => ({
      id: place.id,
      label: String(place.placeType || 'other').toLowerCase(),
      displayName: place.name,
      latitude: place.latitude,
      longitude: place.longitude,
      radiusMeters: place.radiusMeters ?? 120
    }));
  }

  private async syncNativeConfirmedReminders(actions: KeptAction[]) {
    if (!this.isIosSmartCapture() || this.auth.isLocal) return;
    if (!actions.some(action => action.type === 'set_reminder')) return;

    const plugin = this.keptIntelligencePlugin();
    if (!plugin?.getCapabilities || !plugin?.syncConfirmedReminders) return;

    try {
      const capabilities = await plugin.getCapabilities();
      const foundationModels = capabilities?.foundationModels;
      const available = foundationModels?.isAvailable === true
        || foundationModels?.availability === 'available';
      if (!available) return;
      await plugin.syncConfirmedReminders({ actions });
    } catch (error) {
      console.warn('Could not sync Smart Capture reminders to Apple Reminders', error);
    }
  }

  private async refreshSmartCaptureAvailability(revealAndroidInstallPrompt = false) {
    if (!revealAndroidInstallPrompt) this.showGemmaFallbackInstallPrompt = false;
    this.gemmaFallbackError = '';
    if (this.isAndroidSmartCapture()) {
      await this.refreshAndroidSmartCaptureStatus(revealAndroidInstallPrompt);
      return;
    }

    if (!this.isIosSmartCapture()) {
      this.smartCaptureAvailable = false;
      this.smartCaptureProvider = null;
      return;
    }

    const plugin = this.keptIntelligencePlugin();
    if (!plugin?.startVoiceCapture || !plugin?.processTextCommand) {
      this.smartCaptureAvailable = false;
      this.smartCaptureProvider = null;
      return;
    }

    if (!plugin?.getCapabilities) {
      this.smartCaptureAvailable = true;
      this.smartCaptureProvider = 'ios';
      return;
    }

    try {
      const capabilities = await plugin.getCapabilities();
      const foundationModels = capabilities?.foundationModels;
      this.smartCaptureAvailable = foundationModels?.isAvailable === true
        || foundationModels?.availability === 'available';
      this.smartCaptureProvider = this.smartCaptureAvailable ? 'ios' : null;
    } catch {
      this.smartCaptureAvailable = false;
      this.smartCaptureProvider = null;
    }
  }

  private async refreshAndroidSmartCaptureStatus(revealInstallPrompt = false) {
    try {
      const status = await KeptSmartCapture.getStatus();
      this.androidSmartCaptureStatus = status;
      if (this.androidNanoAvailable(status)) {
        // Gemini Nano is built into the phone, so the Gemma download isn't needed.
        this.smartCaptureAvailable = true;
        this.smartCaptureProvider = 'gemini-nano';
        this.showGemmaFallbackInstallPrompt = false;
      } else if (this.androidLocalModelInstalled(status)) {
        this.smartCaptureAvailable = true;
        this.smartCaptureProvider = 'local-model';
        this.showGemmaFallbackInstallPrompt = false;
      } else {
        this.smartCaptureAvailable = false;
        this.smartCaptureProvider = null;
        this.showGemmaFallbackInstallPrompt = revealInstallPrompt;
      }
      this.gemmaFallbackProgress = this.androidLocalModelStatus(status)?.downloadProgress;
    } catch (error: any) {
      this.androidSmartCaptureStatus = null;
      this.smartCaptureAvailable = false;
      this.smartCaptureProvider = null;
      this.showGemmaFallbackInstallPrompt = revealInstallPrompt;
      this.gemmaFallbackError = revealInstallPrompt ? (error?.message || uiText('main.smart_capture_setup_is_unavailable_rebuild_the_android_app_with_t')) : '';
    }
  }

  private androidStatusProvider(status: AndroidSmartCaptureStatus | any): AndroidSmartCaptureProvider | undefined {
    return status?.currentProvider || status?.current_provider;
  }

  private androidLocalModelStatus(status: AndroidSmartCaptureStatus | any): AndroidLocalModelStatus | undefined {
    return status?.localModel || status?.local_model;
  }

  private androidNanoAvailable(status: AndroidSmartCaptureStatus | any): boolean {
    return status?.available === true && this.androidStatusProvider(status) === 'gemini-nano';
  }

  private androidLocalModelInstalled(status: AndroidSmartCaptureStatus | any): boolean {
    const localModel = this.androidLocalModelStatus(status);
    return localModel?.installed === true
      || (status?.available === true && this.androidStatusProvider(status) === 'local-model');
  }

  private async ensureAndroidSmartCaptureVoicePermissions() {
    if (!this.isAndroidSmartCapture()) return;
    const permissions = await KeptSmartCapture.checkPermissions();
    if (permissions.microphone !== 'granted') await KeptSmartCapture.requestMicrophoneAccess();
    const speechRecognition = permissions.speechRecognition;
    if (speechRecognition !== 'granted') {
      await KeptSmartCapture.requestSpeechAccess();
    }
  }

  async installGemmaFallbackModel() {
    if (!this.isAndroidSmartCapture() || this.gemmaFallbackInstalling) return;
    this.smartCaptureInstallPromptRequested = true;
    this.gemmaFallbackInstalling = true;
    this.gemmaFallbackError = '';
    this.gemmaFallbackProgress = 0;
    this.startGemmaFallbackProgressPolling();
    try {
      const modelStatus = await KeptModelManager.downloadModel();
      this.gemmaFallbackProgress = modelStatus.downloadProgress ?? (modelStatus.installed ? 1 : this.gemmaFallbackProgress);
      if (!modelStatus.installed) {
        throw new Error(modelStatus.error || 'The local Gemma model could not be installed.');
      }
      await this.refreshAndroidSmartCaptureStatus(false);
      this.smartCaptureAvailable = true;
      this.smartCaptureProvider = 'local-model';
      this.showGemmaFallbackInstallPrompt = false;
      this.gemmaFallbackProgress = undefined;
      this.gemmaFallbackError = '';
      await this.beginSmartCaptureListening();
    } catch (error: any) {
      this.gemmaFallbackError = error?.message || String(error) || 'The local Gemma model could not be installed.';
    } finally {
      this.stopGemmaFallbackProgressPolling();
      this.gemmaFallbackInstalling = false;
    }
  }

  private startGemmaFallbackProgressPolling() {
    this.stopGemmaFallbackProgressPolling();
    this.gemmaFallbackProgressTimer = window.setInterval(async () => {
      try {
        const modelStatus = await KeptModelManager.getStatus();
        this.ngZone.run(() => {
          this.gemmaFallbackProgress = modelStatus.downloadProgress ?? (modelStatus.installed ? 1 : this.gemmaFallbackProgress ?? 0);
        });
      } catch {
        // The final download result will surface errors; progress polling is best-effort.
      }
    }, 500);
  }

  private stopGemmaFallbackProgressPolling() {
    if (this.gemmaFallbackProgressTimer == null) return;
    window.clearInterval(this.gemmaFallbackProgressTimer);
    this.gemmaFallbackProgressTimer = undefined;
  }

  private async bindVoiceTranscriptListener(plugin: any) {
    if (!plugin?.addListener || this.smartVoiceTranscriptListener) return;
    const listener = plugin.addListener('voiceTranscript', ({ text, status, listening, error }: {
      text?: string;
      isFinal?: boolean;
      status?: 'idle' | 'starting' | 'listening' | 'transcribing' | 'final' | 'cancelled' | 'error';
      listening?: boolean;
      error?: string;
    }) => {
      this.ngZone.run(() => {
        if (text) this.smartCaptureTranscript = text;
        if (status === 'starting') {
          this.smartCaptureLoading = true;
          this.smartCaptureListening = false;
        }
        if (status === 'listening' || listening === true) {
          this.smartCaptureListening = true;
          this.smartCaptureLoading = false;
        }
        if (status === 'transcribing') {
          this.smartCaptureLoading = true;
        }
        if (status === 'final' || status === 'cancelled' || listening === false) {
          this.smartCaptureLoading = false;
          this.smartVoiceCapturing = false;
          this.smartCaptureListening = false;
        }
        if (status === 'error') {
          this.smartCaptureError = error || 'Could not hear anything clearly.';
          this.smartCaptureLoading = false;
          this.smartVoiceCapturing = false;
          this.smartCaptureListening = false;
        }
      });
    });
    this.smartVoiceTranscriptListener = typeof listener?.then === 'function' ? await listener : listener;
  }

  private async removeVoiceTranscriptListener() {
    const listener = this.smartVoiceTranscriptListener;
    this.smartVoiceTranscriptListener = undefined;
    await listener?.remove?.();
  }

  private async stopNativeVoiceCapture() {
    const plugin = this.smartVoicePlugin();
    this.smartVoiceCapturing = false;
    this.smartCaptureListening = false;
    this.smartCaptureLoading = false;
    if (!plugin?.stopVoiceCapture) return this.smartCaptureTranscript;
    const result = await plugin.stopVoiceCapture();
    if (result?.text) this.smartCaptureTranscript = result.text;
    return result?.text || this.smartCaptureTranscript;
  }

  private async commandForSmartCapturePlanning() {
    if (this.smartVoiceCapturing || this.smartCaptureListening) {
      return (await this.stopNativeVoiceCapture() || '').trim();
    }
    return (this.smartCaptureTranscript || '').trim();
  }

  private async cancelNativeVoiceCapture() {
    const plugin = this.smartVoicePlugin();
    this.smartVoiceCapturing = false;
    this.smartCaptureListening = false;
    this.smartCaptureLoading = false;
    if (plugin?.cancelVoiceCapture) await plugin.cancelVoiceCapture().catch(() => {});
    await this.removeVoiceTranscriptListener();
  }

  private setSmartCaptureDocumentLock(locked: boolean) {
    document.body.classList.toggle('kept-smart-capture-open', locked);
  }

  openSmartReminderPicker(index: number, event?: Event) {
    event?.stopPropagation();
    const action = this.smartCapturePlan?.actions?.[index] as any;
    const existing = action?.dueAtUtc ? new Date(action.dueAtUtc) : null;
    const baseDate = existing && !Number.isNaN(existing.getTime()) ? existing : new Date();
    this.smartReminderActionIndex = index;
    this.smartReminderDate = existing && !Number.isNaN(existing.getTime()) ? this.formatLocalDateInput(existing) : '';
    this.smartReminderTime = existing && !Number.isNaN(existing.getTime()) ? this.formatTimeInput(existing) : '';
    this.calendarMonth = this.startOfMonth(baseDate);
    this.destroySmartReminderTimePicker();
  }

  closeSmartReminderPicker() {
    this.smartReminderActionIndex = null;
    this.smartReminderDate = '';
    this.smartReminderTime = '';
    this.destroySmartReminderTimePicker();
  }

  confirmSmartReminderDate(timeInput: HTMLInputElement) {
    if (!this.smartReminderDate) return;
    this.createSmartReminderTimePicker(timeInput);
    this.smartReminderTimePicker?.open();
  }

  cancelSmartReminderDate() {
    this.closeSmartReminderPicker();
  }

  calendarMonthLabel() {
    return this.calendarMonth.toLocaleDateString(uiLocale(), { month: 'long', year: 'numeric' });
  }

  calendarDays() {
    const month = this.calendarMonth.getMonth();
    const year = this.calendarMonth.getFullYear();
    const first = new Date(year, month, 1);
    const start = new Date(first);
    start.setDate(1 - first.getDay());
    const today = this.todayDateInput();
    const selected = this.smartReminderDate;

    return Array.from({ length: 42 }, (_value, index) => {
      const date = new Date(start);
      date.setDate(start.getDate() + index);
      const iso = this.formatLocalDateInput(date);
      return {
        date: iso,
        day: date.getDate(),
        currentMonth: date.getMonth() === month,
        disabled: iso < today,
        selected: iso === selected,
        today: iso === today
      };
    });
  }

  shiftCalendarMonth(delta: number) {
    const next = new Date(this.calendarMonth);
    next.setMonth(next.getMonth() + delta);
    this.calendarMonth = this.startOfMonth(next);
  }

  selectCalendarDate(date: string) {
    if (date < this.todayDateInput()) return;
    this.smartReminderDate = date;
  }

  private async applySmartReminderTime(timeInput: HTMLInputElement) {
    if (this.smartReminderActionIndex === null || !this.smartCapturePlan) return;
    const time = this.toTwentyFourHourTime(this.smartReminderTime || timeInput.value);
    if (!this.smartReminderDate || !time) return;
    const dueAt = new Date(`${this.smartReminderDate}T${time}`);
    if (Number.isNaN(dueAt.getTime())) return;

    const actions = this.smartCapturePlan.actions.map((action, index) => {
      if (index !== this.smartReminderActionIndex) return { ...action };
      return {
        ...(action as any),
        dueAtUtc: dueAt.toISOString(),
        timezone: (action as any).timezone || Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
      };
    });
    this.smartCapturePlan = { ...this.smartCapturePlan, actions };
    this.closeSmartReminderPicker();
    await this.validateSmartCapture();
  }

  private createSmartReminderTimePicker(timeInput: HTMLInputElement) {
    if (this.preferences.value.useTwentyFourHourTime) ensureTimepickerWheelPlugin();
    if (this.smartReminderTimePicker && this.smartReminderTimePickerInput === timeInput) return;
    this.destroySmartReminderTimePicker();
    this.smartReminderTimePickerInput = timeInput;
    timeInput.value = this.smartReminderTime || this.currentTimeValue();
    this.smartReminderTimePicker = new TimepickerUI(timeInput, {
      labels: uiTimepickerLabels(),
      clock: {
        type: this.preferences.value.useTwentyFourHourTime ? '24h' : '12h',
        currentTime: { time: new Date(), updateInput: true }
      },
      ui: {
        mode: this.preferences.value.useTwentyFourHourTime ? 'compact-wheel' : 'clock',
        editable: true
      },
      callbacks: {
        onConfirm: (data: ConfirmEventData) => {
          this.ngZone.run(() => {
            const hour = String(data.hour || '').padStart(2, '0');
            const minutes = String(data.minutes || '').padStart(2, '0');
            const period = data.type ? ` ${data.type}` : '';
            this.smartReminderTime = `${hour}:${minutes}${period}`;
            setTimeout(() => this.applySmartReminderTime(timeInput), 0);
          });
        }
      }
    });
    this.smartReminderTimePicker.create();
  }

  private destroySmartReminderTimePicker() {
    this.smartReminderTimePicker?.destroy({ keepInputValue: true });
    this.smartReminderTimePicker = undefined;
    this.smartReminderTimePickerInput = undefined;
  }

  private todayDateInput() {
    const date = new Date();
    date.setHours(0, 0, 0, 0);
    return this.formatLocalDateInput(date);
  }

  private formatLocalDateInput(date: Date) {
    const yyyy = date.getFullYear();
    const mm = String(date.getMonth() + 1).padStart(2, '0');
    const dd = String(date.getDate()).padStart(2, '0');
    return `${yyyy}-${mm}-${dd}`;
  }

  private formatTimeInput(date: Date) {
    if (this.preferences.value.useTwentyFourHourTime) {
      return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
    }
    let hour = date.getHours();
    const minutes = String(date.getMinutes()).padStart(2, '0');
    const period = hour >= 12 ? 'PM' : 'AM';
    hour = hour % 12 || 12;
    return `${String(hour).padStart(2, '0')}:${minutes} ${period}`;
  }

  private currentTimeValue() {
    return this.formatTimeInput(new Date());
  }

  private startOfMonth(date: Date) {
    return new Date(date.getFullYear(), date.getMonth(), 1);
  }

  private toTwentyFourHourTime(value: string) {
    if (!value) return '';
    const time = value.trim().toUpperCase().replace(/\./g, '');
    const twelveHour = time.match(/^(\d{1,2}):(\d{2})\s*(AM|PM)$/);
    if (twelveHour) {
      let hour = Number(twelveHour[1]);
      if (twelveHour[3] === 'PM' && hour < 12) hour += 12;
      if (twelveHour[3] === 'AM' && hour === 12) hour = 0;
      return `${String(hour).padStart(2, '0')}:${twelveHour[2]}`;
    }
    const twentyFourHour = time.match(/^(\d{1,2}):(\d{2})$/);
    if (!twentyFourHour) return '';
    const hour = Number(twentyFourHour[1]);
    const minutes = Number(twentyFourHour[2]);
    if (hour > 23 || minutes > 59) return '';
    return `${String(hour).padStart(2, '0')}:${twentyFourHour[2]}`;
  }

  actionTitle(action: KeptAction) {
    return action.type.replace(/_/g, ' ');
  }

  actionSummary(action: KeptAction) {
    const anyAction = action as any;
    if (action.type === 'create_text_note') return anyAction.title || anyAction.text || 'Create a text note';
    if (action.type === 'create_todo_note') return `${anyAction.title || 'New checklist'} · ${(anyAction.items || []).length} items`;
    if (action.type === 'append_to_note') return anyAction.text || 'Append text';
    if (action.type === 'add_checklist_items') return `${(anyAction.items || []).length} checklist items`;
    if (action.type === 'add_labels') return (anyAction.labels || []).join(', ');
    if (action.type === 'set_reminder') return this.smartReminderSummary(anyAction);
    if (action.type === 'share_note') return `${(anyAction.userIds || []).length} collaborator(s)`;
    return 'Smart action';
  }

  actionMeta(action: KeptAction) {
    const noteId = (action as any).noteId;
    return noteId ? (uiText('main.note_value0', { value0: (noteId) })) : ('');
  }

  proposalColor(action: KeptAction, _index: number) {
    const anyAction = action as any;
    if (anyAction.bgColor) return anyAction.bgColor;
    // A proposal that updates an existing note shows that note's own colour so it's obvious
    // which note is being changed.
    const existingColor = this.existingNoteProposalColor(action);
    if (existingColor) return existingColor;
    const key = this.smartProposalColorKey(action, _index);
    const existing = this.smartProposalColorCache.get(key);
    if (existing) return existing;
    const color = this.smartProposalColors[Math.floor(Math.random() * this.smartProposalColors.length)];
    this.smartProposalColorCache.set(key, color);
    return color;
  }

  private existingNoteProposalColor(action: KeptAction) {
    const targetsExistingNote = ['append_to_note', 'add_checklist_items', 'add_labels', 'set_reminder', 'share_note', 'archive_note', 'trash_note'];
    if (!targetsExistingNote.includes(action.type)) return null;
    const noteId = this.numericNoteId((action as any).noteId);
    if (!noteId) return null;
    const note = (this.notes.notesList$.value || []).find(item => item.id === noteId);
    if (!note) return null;
    // Notes without a colour are plain white/default.
    return note.bgColor || '#ffffff';
  }

  private ensureSmartProposalColors(plan: KeptActionPlan) {
    for (const [index, action] of (plan.actions || []).entries()) {
      const anyAction = action as any;
      if ((action.type === 'create_text_note' || action.type === 'create_todo_note') && !anyAction.bgColor) {
        anyAction.bgColor = this.proposalColor(action, index);
      }
    }
  }

  private smartProposalColorKey(action: KeptAction, index: number) {
    const anyAction = action as any;
    return [
      index,
      action.type,
      anyAction.title || '',
      anyAction.text || anyAction.body || '',
      Array.isArray(anyAction.items) ? anyAction.items.join('|') : ''
    ].join('::');
  }

  proposalHasDarkBackground(action: KeptAction) {
    const color = String((action as any).bgColor || '');
    return !!color && !this.isLightColor(color);
  }

  private isLightColor(color: string) {
    const rgb = this.parseColor(color);
    if (!rgb) return false;
    return ((rgb.r * 299) + (rgb.g * 587) + (rgb.b * 114)) / 1000 > 160;
  }

  private parseColor(color: string) {
    if (!color) return null;
    const hex = color.trim().match(/^#?([a-f\d]{2})([a-f\d]{2})([a-f\d]{2})$/i);
    if (!hex) return null;
    return {
      r: parseInt(hex[1], 16),
      g: parseInt(hex[2], 16),
      b: parseInt(hex[3], 16)
    };
  }

  proposalDisplayActions() {
    return (this.smartCapturePlan?.actions || [])
      .map((action, index) => ({ action, index }))
      .filter(item => !this.shouldHideShareAction(item.index) && !this.shouldHideReminderAction(item.index));
  }

  private shouldHideShareAction(index: number) {
    const action = this.smartCapturePlan?.actions?.[index] as any;
    if (action?.type !== 'share_note') return false;
    return this.findConnectedProposalIndex(index) !== null;
  }

  private shouldHideReminderAction(index: number) {
    const action = this.smartCapturePlan?.actions?.[index] as any;
    if (action?.type !== 'set_reminder') return false;
    return this.findConnectedReminderProposalIndex(index) !== null;
  }

  private connectedShareActionIndexes(index: number) {
    const actions = this.smartCapturePlan?.actions || [];
    return actions
      .map((action, shareIndex) => ({ action: action as any, shareIndex }))
      .filter(item => item.action.type === 'share_note' && this.findConnectedProposalIndex(item.shareIndex) === index)
      .map(item => item.shareIndex);
  }

  private prerequisiteActionIndexes(index: number) {
    const actions = this.smartCapturePlan?.actions || [];
    const action = actions[index] as any;
    if (!action) return [];
    if (this.requiresPreviousCreatedNote(action)) {
      const dependencyIndex = this.previousCreateActionIndex(index);
      return dependencyIndex === null ? [] : [dependencyIndex];
    }
    return [];
  }

  private dependentActionIndexes(index: number) {
    const actions = this.smartCapturePlan?.actions || [];
    const action = actions[index] as any;
    if (action?.type !== 'create_text_note' && action?.type !== 'create_todo_note') return [];
    return actions
      .map((candidate, candidateIndex) => ({ candidate: candidate as any, candidateIndex }))
      .filter(item => item.candidateIndex > index && this.requiresPreviousCreatedNote(item.candidate)
        && this.previousCreateActionIndex(item.candidateIndex) === index)
      .map(item => item.candidateIndex);
  }

  private connectedReminderActionIndexes(index: number) {
    const actions = this.smartCapturePlan?.actions || [];
    return actions
      .map((action, reminderIndex) => ({ action: action as any, reminderIndex }))
      .filter(item => item.action.type === 'set_reminder' && this.findConnectedReminderProposalIndex(item.reminderIndex) === index)
      .map(item => item.reminderIndex);
  }

  private requiresPreviousCreatedNote(action: any) {
    return !this.numericNoteId(action?.noteId)
      && ['set_reminder', 'share_note', 'add_labels', 'append_to_note', 'add_checklist_items'].includes(action?.type);
  }

  private previousCreateActionIndex(beforeIndex: number) {
    const actions = this.smartCapturePlan?.actions || [];
    for (let index = beforeIndex - 1; index >= 0; index--) {
      const action = actions[index] as any;
      if (action?.type === 'create_text_note' || action?.type === 'create_todo_note') return index;
    }
    return null;
  }

  private findConnectedProposalIndex(shareIndex: number) {
    const actions = this.smartCapturePlan?.actions || [];
    const share = actions[shareIndex] as any;
    if (!share || share.type !== 'share_note') return null;
    const shareNoteId = this.numericNoteId(share.noteId);
    if (shareNoteId) {
      const targetIndex = actions.findIndex((action, index) =>
        index !== shareIndex
        && (action as any).type !== 'share_note'
        && (action as any).type !== 'set_reminder'
        && this.numericNoteId((action as any).noteId) === shareNoteId
      );
      if (targetIndex >= 0) return targetIndex;
    }
    for (let index = shareIndex - 1; index >= 0; index--) {
      const action = actions[index] as any;
      if (this.isNoteProposalAction(action)) return index;
    }
    return null;
  }

  private findConnectedReminderProposalIndex(reminderIndex: number) {
    const actions = this.smartCapturePlan?.actions || [];
    const reminder = actions[reminderIndex] as any;
    if (!reminder || reminder.type !== 'set_reminder') return null;
    const reminderNoteId = this.numericNoteId(reminder.noteId);
    if (reminderNoteId) {
      const targetIndex = actions.findIndex((action, index) =>
        index !== reminderIndex
        && (action as any).type !== 'share_note'
        && (action as any).type !== 'set_reminder'
        && this.numericNoteId((action as any).noteId) === reminderNoteId
      );
      if (targetIndex >= 0) return targetIndex;
    }
    for (let index = reminderIndex - 1; index >= 0; index--) {
      const action = actions[index] as any;
      if (this.isNoteProposalAction(action)) return index;
    }
    return null;
  }

  private isNoteProposalAction(action: any) {
    return action?.type === 'create_text_note'
      || action?.type === 'create_todo_note'
      || action?.type === 'append_to_note'
      || action?.type === 'add_checklist_items';
  }

  shareRecipientsForAction(index: number) {
    const action = this.smartCapturePlan?.actions?.[index];
    const userIds = this.connectedShareActionIndexes(index)
      .flatMap(shareIndex => this.actionUserIds(this.smartCapturePlan?.actions?.[shareIndex] as any));
    if (action?.type === 'share_note') userIds.push(...this.actionUserIds(action));
    return [...new Set(userIds)]
      .map(userId => this.smartShareUsers.find(user => user.id === userId) || {
        id: userId,
        username: `User ${userId}`,
        displayName: `User ${userId}`,
        avatarDataUrl: '',
        avatarPreset: 'cat',
        shareCount: 0
      });
  }

  reminderProposalsForAction(index: number) {
    return this.connectedReminderActionIndexes(index)
      .map(reminderIndex => ({
        index: reminderIndex,
        action: this.smartCapturePlan?.actions?.[reminderIndex] as any
      }))
      .filter(item => !!item.action);
  }

  private loadSmartShareUsers() {
    const hasShareAction = !!this.smartCapturePlan?.actions?.some(action => action.type === 'share_note');
    if (!hasShareAction) return;
    this.notes.listShareUsers()
      .then(users => { this.smartShareUsers = users; })
      .catch(error => console.error('Could not load Smart Capture share users', error));
  }

  private numericNoteId(value: any) {
    const id = Number(value);
    return Number.isFinite(id) && id > 0 ? id : null;
  }

  private actionUserIds(action: any) {
    const raw = action?.userIds ?? action?.shareWithUserIds ?? action?.collaboratorUserIds ?? [];
    return (Array.isArray(raw) ? raw : [raw])
      .map(userId => Number(userId))
      .filter(userId => Number.isFinite(userId) && userId > 0);
  }

  estimateActions() {
    return this.smartCaptureEstimate?.estimatedActions?.length
      ? this.smartCaptureEstimate.estimatedActions
      : [{ type: 'create_text_note', intent: 'new', confidence: 0.6 }];
  }

  estimateBadge(action: SmartCaptureEstimateAction) {
    if (action.intent === 'new' || action.type === 'create_text_note' || action.type === 'create_todo_note') return 'New';
    if (action.intent === 'share' || action.type === 'share_note') return 'Share';
    if (action.intent === 'reminder' || action.type === 'set_reminder') return 'Reminder';
    if (action.intent === 'archive' || action.type === 'archive_note') return 'Archive';
    if (action.intent === 'trash' || action.type === 'trash_note') return 'Trash';
    return 'Updates';
  }

  estimateIcon(action: SmartCaptureEstimateAction) {
    if (action.type === 'create_todo_note') return 'checklist';
    if (action.type === 'share_note') return 'group';
    if (action.type === 'set_reminder') return 'notifications';
    if (action.type === 'archive_note') return 'archive';
    if (action.type === 'trash_note') return 'delete';
    if (action.type === 'add_labels') return 'label';
    return 'notes';
  }

  proposalBadge(action: KeptAction) {
    if (action.type === 'create_text_note' || action.type === 'create_todo_note') return 'New';
    if (action.type === 'append_to_note' || action.type === 'add_checklist_items' || action.type === 'add_labels') return 'Updates';
    if (action.type === 'set_reminder') return 'Reminder';
    if (action.type === 'share_note') return 'Share';
    if (action.type === 'archive_note') return 'Archive';
    if (action.type === 'trash_note') return 'Trash';
    return 'Action';
  }

  proposalTitle(action: KeptAction) {
    const anyAction = action as any;
    if (action.type === 'create_text_note' || action.type === 'create_todo_note') return anyAction.title || uiText('main.untitled_note');
    if (action.type === 'append_to_note') return uiText('main.append_to_note');
    if (action.type === 'add_checklist_items') return uiText('main.add_checklist_items');
    if (action.type === 'add_labels') return uiText('main.add_labels');
    if (action.type === 'set_reminder') return uiText('reminder.set_reminder');
    if (action.type === 'share_note') return this.shareNoteTitle(action) || uiText('main.share_note');
    if (action.type === 'archive_note') return uiText('main.archive_note');
    if (action.type === 'trash_note') return uiText('main.move_note_to_trash');
    return this.actionTitle(action);
  }

  private shareNoteTitle(action: KeptAction) {
    const title = (action as any).noteTitle;
    return typeof title === 'string' ? title.trim() : '';
  }

  smartReminderHasTrigger(action: any) {
    return !!action?.dueAtUtc || this.isLocationReminder(action);
  }

  private isLocationReminder(action: any) {
    return action?.latitude != null
      && action?.longitude != null
      && action?.locationName != null
      && action?.locationTrigger != null;
  }

  private smartReminderSummary(action: any) {
    if (action?.dueAtUtc) {
      return new Date(action.dueAtUtc).toLocaleString(uiLocale(), {
        month: 'numeric',
        day: 'numeric',
        year: 'numeric',
        hour: this.preferences.value.useTwentyFourHourTime ? '2-digit' : 'numeric',
        minute: '2-digit',
        hour12: this.preferences.value.useTwentyFourHourTime ? false : undefined
      });
    }
    if (this.isLocationReminder(action)) {
      const trigger = action.locationTrigger === 'leave' ? 'leave' : 'arrive';
      return uiText(trigger === 'leave' ? 'reminder.leave_at' : 'reminder.arrive_at', { place: action.locationName });
    }
    return uiText('main.reminder_time_needed');
  }

  proposalBody(action: KeptAction) {
    const anyAction = action as any;
    if (action.type === 'create_text_note') return anyAction.text || anyAction.body || '';
    if (action.type === 'append_to_note') return anyAction.text || '';
    if (action.type === 'add_labels') return (anyAction.labels || []).join(', ');
    if (action.type === 'set_reminder') return this.smartReminderSummary(anyAction);
    if (action.type === 'share_note') return this.shareNoteTitle(action) ? '' : uiPlural('counts.collaborators', this.actionUserIds(action).length);
    if (action.type === 'archive_note') return uiText('main.this_note_will_move_out_of_the_main_notes_view');
    if (action.type === 'trash_note') return uiText('main.this_note_will_move_to_trash');
    return '';
  }

  proposalChecklistItems(action: KeptAction) {
    const anyAction = action as any;
    if (action.type !== 'create_todo_note' && action.type !== 'add_checklist_items') return [];
    return (anyAction.items || []).map((item: any) => typeof item === 'string' ? item : (item?.data || item?.text || item?.title || '')).filter(Boolean);
  }

  proposalExtra(action: KeptAction) {
    const anyAction = action as any;
    if (action.type === 'add_labels') return uiPlural('counts.labels', (anyAction.labels || []).length);
    if (action.type === 'set_reminder' && anyAction.timezone) return anyAction.timezone;
    if (action.type === 'share_note') return this.shareNoteTitle(action) ? ('') : (uiText('share_intents.shared_note'));
    return this.actionMeta(action);
  }

}
