import { OverviewImage, OverviewImageGroup } from '../../utils/overview-images';
import { uiLocale, uiWeekdays, uiPlural, uiText, uiTimepickerLabels } from 'src/app/i18n/messages';
import { isNoteImageFile } from '../../utils/note-images';
import { drawingPreviewBackground } from '../../utils/drawing-background';
import { checklistAnchorHtml, checklistAnchorId, checklistBodyParts, checklistId, isChecklistAnchor } from '../../utils/checklist-placement';
import { OfflineSyncService } from 'src/app/services/offline-sync.service';
import { BinderDropService } from 'src/app/services/binder-drop.service';
import { NativeWorkspaceService } from 'src/app/services/native-workspace.service';
import { createNoteHtmlContainer, hasJoinedNoteUrls, NO_LINK_PREVIEW_CLASS, sanitizeNoteHtml } from '../../utils/note-html';
import { audioAttachmentType } from './../../utils/attachments';
import { CheckboxI, NoteAttachmentI, NoteI, NoteImageI } from './../../interfaces/notes';
import { AfterViewChecked, ChangeDetectorRef, Component, HostListener, NgZone, OnDestroy, OnInit, ViewChild, ElementRef, ViewChildren, QueryList, inject } from '@angular/core';
import { NoteMarquee } from 'src/app/utils/note-marquee';
import { Capacitor, registerPlugin } from '@capacitor/core';
// @ts-ignore
import Bricks from 'bricks.js'
import { firstValueFrom, Subscription, filter, first, timeout } from 'rxjs';
import { SharedService, type WidgetCreateRequest, type WidgetCreateType } from 'src/app/services/shared.service';
import { createUuid } from 'src/app/utils/uuid';
import { noteAppearance, noteIllustrationBase, notePatternImage, validNotePattern } from '../../utils/note-appearance';
import { bgColors, bgImages } from 'src/app/interfaces/tooltip';
import { LabelI } from 'src/app/interfaces/labels';
import { ActivationEnd, NavigationEnd, Router } from '@angular/router';
import { AuthService } from 'src/app/services/auth.service';
import { ShareUserI } from 'src/app/interfaces/users';
import { NO_REMINDER_PLACE, ReminderService } from 'src/app/services/reminder.service';
import { KeptPluginsService } from 'src/app/services/kept-plugins.service';
import { reminderDraft } from '../../utils/reminder-draft';
import { ReminderRepeatRule, ReminderRepeatType } from 'src/app/interfaces/reminder';
import { NotesService } from 'src/app/services/notes.service';
import { TimepickerUI, type ConfirmEventData } from 'timepicker-ui';
import { NotesToolsPipe } from 'src/app/pipes/notes-tools.pipe';
import { isExpandedNativeFoldable, isNativePhonePlatform, shouldUseFullscreenNoteEditor } from 'src/app/utils/platform';
import { NoteLockService, type SharedPasscode } from 'src/app/services/note-lock.service';
import { EncryptedFilesService, type LockChange } from 'src/app/services/encrypted-files.service';
import { UserPreferencesService } from 'src/app/services/user-preferences.service';
import { ensureTimepickerWheelPlugin } from 'src/app/utils/timepicker-wheel';
import { descendantIndexes, normalizeIndentLevel, normalizeIndentLevels } from 'src/app/utils/checkbox-indent';
import { beginTouchTap, endedAsTap } from 'src/app/utils/touch-tap';
import { CollaboratorAccess, binderViewerAccess, isBinderViewer as isBinderViewerUser, usesCollaboratorAccessSheet, viewOnlyCollaboratorIds as viewOnlyIdsOf, withBinderViewerAccess } from 'src/app/utils/collaborator-access';
import type { InputComponent } from '../input/input.component';

declare var Snackbar: any;
type PluginListenerHandle = { remove: () => Promise<void> | void };
type CapacitorAppPlugin = {
  addListener: (
    eventName: 'appUrlOpen' | 'appStateChange' | 'resume',
    listenerFunc: (event?: { url?: string; isActive?: boolean }) => void
  ) => Promise<PluginListenerHandle>;
};
type KeptWidgetIntentsPlugin = {
  getPendingOpenNoteId: () => Promise<{ noteId: number | null; workspaceId?: string; generation?: string }>;
  acknowledgeOpenNoteId: () => Promise<void>;
  getPendingCreateType: () => Promise<{ type: WidgetCreateType | null; workspaceId?: string; generation?: string }>;
  acknowledgeCreateType: () => Promise<void>;
};
type NoteBodySegment = { type: 'code'; value: string } | { type: 'html'; value: string } | { type: 'url'; value: string } | { type: 'checklist'; value: string } | OverviewImageGroup | { type: 'drawing'; value: string; image: NoteImageI }
type NoteBodyPreview = { segments: NoteBodySegment[]; urls: string[] }
type NoteArchiveSwipe = {
  note: NoteI; card: HTMLElement; identifier: number; width: number;
  startX: number; startY: number; offset: number; horizontal: boolean;
}
type NoteMeta = { rawBody: string; title: string; bgKey: string; urls: string[]; linkOnly: boolean; textColor: string; displayBody: string; bodySegments: NoteBodySegment[]; hiddenLinkCount: number; visibleUrls: string[]; leadImage?: OverviewImage; leadImages: OverviewImage[]; photoCount: number; imageState: NoteImageI[] }
type PullRefreshState = 'idle' | 'pulling' | 'ready' | 'refreshing'
// How many lines each checklist row takes on its card. Measuring means
// sanitizing the row's HTML, and the grid did that for every visible row on
// every change detection pass, a large share of each pass on big libraries
// (#228, #238). Kept per row until its text changes, and held weakly, so an
// unlocked note's rows aren't kept once its card lets them go.
const checklistLineCosts = new WeakMap<CheckboxI, { data: CheckboxI['data']; lines: number }>()
type NoteHistoryEntry = { baseUrl: string; workspaceId: string; generation: string }

// Characters of text kept in each text block of a card. Ten lines of the
// widest card (600 px) at the smallest card text hold about 1,000, and even a
// line of narrow letters fits under 2,000.
const CARD_TEXT_LIMIT = 2500
// Matches the cards' CSS transition, so planned moves feel the same.
const CARD_LAYOUT_ANIMATION_MS = 300
// Shorten a long note's text blocks before the card sanitizes and splits it:
// sanitizing all of a 280 KB transcript held up showing its card. Checklists,
// images and code keep their place, and links in the dropped text stay so the
// card still counts them. Parsing here runs in an inert document.
function trimLongCardHtml(html: string, limit: number) {
  if (html.length <= limit) return html
  const div = createNoteHtmlContainer()
  div.innerHTML = html
  let used = 0
  const dropped: Text[] = []
  const walker = div.ownerDocument.createTreeWalker(div, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, { acceptNode: node => {
    if (node.nodeType === Node.TEXT_NODE) return NodeFilter.FILTER_ACCEPT
    const element = node as Element
    // A new card block starts here: its text gets its own allowance.
    if (element.matches('pre.kept-code')) { used = 0; return NodeFilter.FILTER_REJECT }
    if (element.tagName === 'IMG' || isChecklistAnchor(element)) used = 0
    return element.closest('a[href]') ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_SKIP
  } })
  while (walker.nextNode()) {
    const text = walker.currentNode as Text
    if (used >= limit) { dropped.push(text); continue }
    used += text.data.length
    if (used > limit) text.data = text.data.slice(0, text.data.length - (used - limit)) + '…'
  }
  for (const text of dropped) {
    const links = (text.data.match(/https?:\/\/[^\s"'<>]+/g) || []).join(' ')
    if (links) { text.data = links; continue }
    // Remove the emptied paragraphs too: a transcript has thousands of them.
    let node: Node = text
    for (;;) {
      const parent = node.parentNode
      parent?.removeChild(node)
      if (!parent || parent === div || parent.hasChildNodes()) break
      node = parent
    }
  }
  return div.innerHTML
}
// Cut an element's text after `limit` characters, dropping everything after it.
function truncateText(root: Element, limit: number) {
  const walker = root.ownerDocument.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  let used = 0
  let cut: Node | null = null
  while (walker.nextNode()) {
    const text = walker.currentNode as Text
    used += text.data.length
    if (used > limit) { text.data = text.data.slice(0, Math.max(0, text.data.length - (used - limit))) + '…'; cut = text; break }
  }
  // Remove what follows the cut text, walking up to the root.
  for (let node: Node | null = cut; node && node !== root; node = node.parentNode) {
    while (node.nextSibling) node.parentNode!.removeChild(node.nextSibling)
  }
}
const CapacitorApp = registerPlugin<CapacitorAppPlugin>('App');
const KeptWidgetIntents = registerPlugin<KeptWidgetIntentsPlugin>('KeptWidgetIntents');
@Component({
    selector: 'app-notes',
    templateUrl: './notes.component.html',
    styleUrls: ['./notes.component.scss'],
    providers: [NotesToolsPipe],
    standalone: false
})
export class NotesComponent implements OnInit, OnDestroy, AfterViewChecked {
  readonly drawingPreviewBackground = drawingPreviewBackground;
  activeNote: NoteI | null = null
  get nativePhoneLayout() {
    return isNativePhonePlatform()
  }
  private readonly fetchingCardImages = new Set<string>()
  constructor(public Shared: SharedService, private router: Router, public auth: AuthService, public reminderService: ReminderService, private zone: NgZone, public notesService: NotesService, private cd: ChangeDetectorRef, private notesTools: NotesToolsPipe, public noteLock: NoteLockService, public preferences: UserPreferencesService, private offlineSync: OfflineSyncService, private nativeWorkspace: NativeWorkspaceService, private binderDrop: BinderDropService, private encryptedFiles: EncryptedFilesService) { }

  get notePreviewTextSizeClass() {
    return `preview-text-${this.preferences.value.notePreviewTextSize}`;
  }

  hasVisibleNoteTitle(note: NoteI) {
    return (note.noteTitle || '')
      .replace(/<[^>]*>/g, '')
      .replace(/&nbsp;|&#160;|&#x[a-f0-9]*a0;/gi, '')
      .trim().length > 0
  }

  private subscriptions: Subscription[] = []

  @ViewChild("mainContainer") mainContainer!: ElementRef<HTMLInputElement>
  @ViewChild("modalContainer") modalContainer!: ElementRef<HTMLInputElement>
  @ViewChild("modal") modal!: ElementRef<HTMLInputElement>
  @ViewChild('noteEditor') private noteEditor?: InputComponent
  private modalClosePromise?: Promise<void>
  private noteNavigationReady = false
  private noteNavigationRunning = false
  private noteNavigationAgain = false
  private noteHistoryEntry?: NoteHistoryEntry
  private destroyed = false
  @ViewChild('overviewImageInput') overviewImageInput?: ElementRef<HTMLInputElement>
  @ViewChild('globalReminderTime') globalReminderTime?: ElementRef<HTMLInputElement>
  @ViewChild('loadMoreSentinel') loadMoreSentinel?: ElementRef<HTMLDivElement>
  private pendingPickerNote: NoteI | null = null
  @ViewChildren('noteEl') noteEl!: QueryList<ElementRef<HTMLDivElement>>
  @ViewChildren('noteEL') noteCards!: QueryList<ElementRef<HTMLDivElement>>
  @ViewChildren('title') title!: QueryList<ElementRef<HTMLDivElement>>
  //? -----------------------------------------------------
  currentPage = {
    archive: false,
    trash: false,
    label: undefined as string | undefined,
    binder: undefined as string | undefined,
    sharedBinderId: undefined as string | undefined,
    reminders: false,
    shared: false,
    attachments: false
  }
  currentPageName = ''
  labels: LabelI[] = []
  binderName = ''
  noteWidth = 240
  clickedNoteData: NoteI = {} as NoteI
  collaboratorNote?: NoteI
  collaboratorUsers: ShareUserI[] = []
  selectedCollaboratorIds: number[] = []
  viewOnlyCollaboratorIds: number[] = []
  accessSheetUserId: number | null = null
  readonly usesAccessSheet = usesCollaboratorAccessSheet
  collaboratorSources: ShareUserI[] = []
  collaboratorLoading = false
  collaboratorError = ''
  labelMenuError = ''
  binderMenuError = ''
  isSavingCollaborators = false
  openImagePickerOnModal = false
  editReminderOnModal = false
  activePickerNoteId: number | null = null
  reschedulingPastReminderNoteId: number | null = null
  editingReminder = false

  // Returns the note object the date picker is currently open for. Used by
  // the template's body-level reminder-date-dialog (the dialog is rendered
  // at component root rather than inside each note card so it's not trapped
  // by ancestor transforms — bricks.js applies translate3d to .note-container,
  // which creates a containing block for position:fixed descendants).
  get activePickerNote(): NoteI | null {
    if (this.activePickerNoteId == null) return null
    return this.Shared.note.all.find(n => n.id === this.activePickerNoteId) || null
  }
  customPickerOpen = false
  customDate = ''
  customTime = ''
  get calendarWeekdays() { return uiWeekdays(); }
  calendarMonth = this.startOfMonth(new Date())
  reminderRepeatType: ReminderRepeatType = 'none'
  reminderRepeatCustomDays = 2
  reminderMoveToTopOnTrigger = false
  readonly reminderRepeatOptions: Array<{ value: ReminderRepeatType; label: string }> = [
    { value: 'none', label: 'None' },
    { value: 'daily', label: 'Daily' },
    { value: 'weekly', label: 'Weekly' },
    { value: 'monthly', label: 'Monthly' },
    { value: 'custom_days', label: '...' }
  ]
  private customTimePicker?: TimepickerUI
  private customTimePickerInput?: HTMLInputElement
  private timePickerNote?: NoteI
  private timePickerDateInput?: HTMLInputElement
  private lastMasonrySignature = ''
  private masonrySignatureToken = 0
  private masonryQueued = false
  private packedNoteWidth = 0
  private cardLayoutAnimationUntil = 0
  private cardLayoutAnimationTimer?: ReturnType<typeof setTimeout>
  private noteMetaCache = new WeakMap<NoteI, NoteMeta>()
  private reminderLookupCache?: { reminders: any[]; activeByNoteId: Map<number, any>; firedByNoteId: Map<number, any> }
  private trashCountdownCache = new WeakMap<NoteI, { trashedAt: string; bucket: string; value: string }>()
  private reminderDateCache = new Map<string, string>()
  private pendingPermanentDeletes = new Map<number, { note: NoteI; allIndex: number; pinnedIndex: number; unpinnedIndex: number; timer: ReturnType<typeof setTimeout> }>()
  draggedNoteId?: number
  noteOrderChanged = false
  suppressNextOpen = false
  private overviewImageNote: NoteI | null = null
  // Initial visible chunk is small (≈ a single viewport on most screens) so
  // first paint is instant — masonry renders, the user sees notes, then we
  // expand on the next animation frame to fill in the rest above-the-fold.
  visibleNoteLimit = 24
  private readonly noteRenderChunk = 80
  private readonly initialNoteRenderChunk = 24
  private didInitialExpand = false
  private lastRenderContext = ''
  private loadMoreObserver?: IntersectionObserver
  private isBackfillingFilteredPage = false
  private lastBackfillContext = ''
  private searchLayoutQueued = false
  private smartCaptureLayoutQueued = false
  private pendingSmartCaptureReloadSettle = false
  private smartCaptureNotesAddedHandler = () => this.handleSmartCaptureNotesAdded()
  private observedLoadMoreSentinel?: HTMLDivElement
  private modalScrollRestoreTimers: ReturnType<typeof setTimeout>[] = []
  private modalOpenScrollY = 0
  private modalClosing = false
  private suppressScrollPaginationUntil = 0
  private lastOverviewCheckboxTouchAt = 0
  private keptAppReadyQueued = false
  private keptAppReadySent = false
  private keptAppReadyRetry?: ReturnType<typeof setTimeout>
  private viewportMasonryTimers: ReturnType<typeof setTimeout>[] = []
  private noteCardResizeObserver?: ResizeObserver
  private observedNoteCards = new Set<HTMLElement>()
  private widgetAppUrlOpenHandle?: PluginListenerHandle
  private widgetAppStateHandle?: PluginListenerHandle
  private widgetAppResumeHandle?: PluginListenerHandle
  private pendingWidgetOpenTimer?: ReturnType<typeof setTimeout>
  private pendingWidgetOpenInFlight = false
  //? -----------------------------------------------------
  trackBy(_index: number, item: any) { return item.id }

  isLinkOnlyNote(note: NoteI): boolean {
    return this.noteMeta(note).linkOnly
  }

  openExternalLink(event: MouseEvent, url: string) {
    event.stopPropagation();
    window.open(url, '_blank', 'noopener,noreferrer');
  }

  isLightColor(color: string) {
    const rgb = this.parseColor(color)
    if (!rgb) return false
    return ((rgb.r * 299) + (rgb.g * 587) + (rgb.b * 114)) / 1000 > 160
  }

  noteTextColor(note: NoteI) {
    return this.noteMeta(note).textColor
  }

  // View only and Can edit marks by the pin (#138). In mixed views a shared
  // note you can only read gets the book; in a view-only binder, where every
  // note is read only, the one you can edit gets the pencil. Notes that match
  // their context get nothing.
  inViewOnlyBinder() {
    const binderId = Number(this.currentPage.sharedBinderId)
    return !!binderId && this.Shared.sharedBinders.some(binder => binder.id === binderId && binder.viewOnly)
  }

  noteAccessMark(note: NoteI): 'view' | 'edit' | null {
    if (!note.ownerUserId || note.ownerUserId === this.auth.currentUser?.id) return null
    if (this.inViewOnlyBinder()) return note.viewOnly ? null : 'edit'
    return note.viewOnly ? 'view' : null
  }

  // Touch screens have no hover, so holding the mark shows its tooltip.
  private accessMarkPressTimer?: number
  startAccessMarkPress(event: TouchEvent) {
    const mark = event.currentTarget as HTMLElement
    this.endAccessMarkPress()
    this.accessMarkPressTimer = window.setTimeout(() => {
      mark.classList.add('pop-shown')
      window.setTimeout(() => mark.classList.remove('pop-shown'), 1800)
    }, 450)
  }

  endAccessMarkPress() {
    if (this.accessMarkPressTimer) window.clearTimeout(this.accessMarkPressTimer)
    this.accessMarkPressTimer = undefined
  }

  noteDisplayBody(note: NoteI) {
    return this.noteMeta(note).displayBody
  }

  noteBodySegments(note: NoteI): NoteBodySegment[] {
    return this.noteMeta(note).bodySegments
  }

  noteCoverImages(note: NoteI) { return this.noteMeta(note).leadImages }

  noteHasPhotoPreview(note: NoteI) { return this.noteMeta(note).photoCount > 0 }

  async openPreviewImage(note: NoteI, index: number, event?: Event) {
    event?.stopPropagation()
    if (this.suppressNextOpen) { this.suppressNextOpen = false; return }
    if (this.Shared.selectedNoteIds.value.length) { this.Shared.toggleNoteSelection(note.id!); return }
    if (!await this.openModal(null, note)) return
    // Hydration inserts inline images after opening; follow the original image
    // order, not the cropped/grouped overview DOM. Never save preview markup.
    for (let attempt = 0; attempt < 12; attempt++) {
      await new Promise(resolve => setTimeout(resolve, attempt ? 80 : 0))
      if (this.destroyed || this.clickedNoteData?.id !== note.id || this.modalContainer.nativeElement.style.display !== 'block') return
      const images = this.modal.nativeElement.querySelectorAll<HTMLImageElement>('.note-main .note-images img, .note-main .note-body img')
      const image = images[index]
      if (!image) continue
      let timeoutId: ReturnType<typeof setTimeout> | undefined
      await Promise.race([
        Promise.all(Array.from(images).slice(0, index + 1).map(image => image.decode().catch(() => {}))),
        new Promise(resolve => { timeoutId = setTimeout(resolve, 1200) })
      ]).finally(() => clearTimeout(timeoutId))
      if (this.clickedNoteData?.id !== note.id || this.modalContainer.nativeElement.style.display !== 'block') return
      image.scrollIntoView({ block: 'center', behavior: 'instant' })
      return
    }
  }

  visibleLinkUrls(note: NoteI): string[] {
    return this.noteMeta(note).visibleUrls
  }

  hiddenLinkCount(note: NoteI): number {
    return this.noteMeta(note).hiddenLinkCount
  }

  // A drawing on a card. Until a photo that needs signing in has been fetched,
  // show nothing rather than a broken image from its bare server address.
  imageSrc(src: string) {
    const url = this.auth.authenticatedImageUrl(src)
    if (!this.auth.needsImageFetch(url)) return url
    if (!this.fetchingCardImages.has(url)) {
      this.fetchingCardImages.add(url)
      void this.auth.prepareImageUrl(src).then(() => this.cd.markForCheck(), () => undefined)
    }
    return null
  }

  trackBodySegment(index: number, segment: NoteBodySegment) {
    return `${index}:${segment.type}:${segment.value}`
  }

  // True for hybrid (merged) notes — both a real body and a checklist. The
  // grid card renders the body section in addition to the checkboxes.
  isHybridCard(note: NoteI): boolean {
    if (!note.isCbox) return false
    const text = (note.noteBody || '').replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').trim()
    return text.length > 0
  }

  overviewChecklistPreview(items: CheckboxI[] = []) {
    const visible: CheckboxI[] = []
    const maxRows = 7
    const lineBudget = 11
    let usedLines = 0

    for (const item of items) {
      const lines = this.overviewChecklistLineCost(item)
      if (visible.length && (visible.length >= maxRows || usedLines + lines > lineBudget)) break
      visible.push(item)
      usedLines += lines
    }

    return {
      items: visible,
      more: Math.max(0, items.length - visible.length)
    }
  }

  private overviewChecklistLineCost(item: CheckboxI) {
    const cached = checklistLineCosts.get(item)
    if (cached && cached.data === item.data) return cached.lines
    const length = this.htmlPlainText(item.data).length
    const lines = length <= 34 ? 1 : length <= 72 ? 2 : 3
    checklistLineCosts.set(item, { data: item.data, lines })
    return lines
  }

  overviewChecklistItems(note: NoteI, listId?: string) {
    const checkBoxes = this.cardCheckBoxes(note).filter(row => !listId || checklistId(row) === listId)
    const rows = this.preferences.value.moveCompletedChecklistItemsToBottom
      ? checkBoxes.filter(item => !item.done)
      : checkBoxes
    return normalizeIndentLevels(rows)
  }

  overviewCompletedChecklistCount(note: NoteI, listId?: string) {
    return this.cardCheckBoxes(note).filter(item => item.done && (!listId || checklistId(item) === listId)).length
  }

  // An unlocked encrypted note's card lists its decrypted checklist.
  private cardCheckBoxes(note: NoteI): CheckboxI[] {
    return this.noteLock.isEncrypted(note) ? this.noteLock.cardContent(note).checkBoxes : (note.checkBoxes || [])
  }

  cardAttachments(note: NoteI): NoteAttachmentI[] {
    return this.noteLock.isEncrypted(note) ? this.noteLock.cardContent(note).attachments : (note.attachments || [])
  }

  cardBodyLength(note: NoteI) {
    return this.noteMeta(note).rawBody.length
  }

  // Whether a locked note's card hides its content. It shows while the note
  // is unlocked here, and a timer redraws the card when that runs out.
  lockedCardHidden(note: NoteI) {
    const hidden = this.noteLock.lockPreviewHidden(note)
    if (!hidden && note.locked) this.watchUnlockExpiry(this.noteLock.unlockExpiresAt(note))
    if (!hidden && this.noteLock.isEncrypted(note)) this.prepareCardImages(note)
    return hidden
  }

  // Changes when decrypted images of encrypted notes become available, so
  // their cards redraw with them (noteMeta's cache key).
  private encryptedImagesVersion = 0
  private cardImageRequests = new WeakMap<object, { pending: boolean; complete: boolean; recovery: number }>()
  private cardImageRecovery = 0
  private cardImageRecoveryAt = 0
  private cardImageRecoveryTimer?: ReturnType<typeof setTimeout>

  // Retry failures only after connectivity/foreground recovery. Coalesce the
  // native resume and visibility events, and never overlap an active request.
  private cardImageRecoveryHandler = () => this.recoverCardImages()

  private recoverCardImages() {
    if (this.destroyed || document.visibilityState === 'hidden' || this.cardImageRecoveryTimer) return
    const delay = Math.max(0, this.cardImageRecoveryAt + 5000 - Date.now())
    this.cardImageRecoveryTimer = setTimeout(() => {
      this.cardImageRecoveryTimer = undefined
      if (this.destroyed || document.visibilityState === 'hidden') return
      this.cardImageRecoveryAt = Date.now()
      this.cardImageRecovery++
      this.cd.markForCheck()
    }, delay)
  }

  // Successful preparation is cached per unlocked content. Failed preparation
  // stays quiet through redraws, but gets another attempt after recovery.
  private prepareCardImages(note: NoteI) {
    const content = this.noteLock.content(note)
    if (!content) return
    const previous = this.cardImageRequests.get(content)
    if (previous && (previous.pending || previous.complete || previous.recovery === this.cardImageRecovery)) return
    const request = { pending: true, complete: false, recovery: this.cardImageRecovery }
    this.cardImageRequests.set(content, request)
    void (async () => {
      try {
        const stored = note.isCardPreview && note.id ? await this.notesService.get(note.id) : note
        // A fetch may finish after relock, a new unlock, or navigation away.
        if (!stored || this.destroyed || this.noteLock.lockPreviewHidden(note) || this.noteLock.content(note) !== content) return
        request.complete = await this.encryptedFiles.prepare(stored)
      } catch (error) {
        console.warn('Could not show this note’s images.', error)
      } finally {
        request.pending = false
        // An overlapping recovery event doesn't restart a failed request.
        request.recovery = this.cardImageRecovery
        if (!this.destroyed) {
          this.encryptedImagesVersion++
          this.cd.markForCheck()
        }
      }
    })()
  }

  private unlockExpiryTimer?: ReturnType<typeof setTimeout>
  private unlockExpiryAt = 0

  private watchUnlockExpiry(expiresAt: number) {
    if (!expiresAt || this.destroyed || (this.unlockExpiryTimer && this.unlockExpiryAt <= expiresAt)) return
    if (this.unlockExpiryTimer) clearTimeout(this.unlockExpiryTimer)
    this.unlockExpiryAt = expiresAt
    // Runs in Angular's zone, so change detection redraws the cards; cards
    // still unlocked then schedule the next expiry.
    this.unlockExpiryTimer = setTimeout(() => {
      this.unlockExpiryTimer = undefined
      this.unlockExpiryAt = 0
      this.cd.markForCheck()
    }, Math.max(0, expiresAt - Date.now()) + 50)
  }

  // A checklist change from an encrypted note's card: catches up with the
  // stored version first, then saves an edited copy, sealed like the editor's
  // saves. The card's own rows are copies and are never edited.
  private async changeEncryptedOverviewChecklist(note: NoteI, change: (checkBoxes: CheckboxI[]) => void) {
    if (!note.id || this.noteLock.lockPreviewHidden(note)) return
    try {
      const stored = note.isCardPreview ? await this.notesService.get(note.id) : note
      if (!stored || !await this.noteLock.openExternal(stored)) return
      const checkBoxes = ((this.noteLock.content(stored)?.checkBoxes || []) as CheckboxI[]).map(item => ({ ...item }))
      change(checkBoxes)
      await this.notesService.updateKey({ checkBoxes }, note.id)
    } catch (error) {
      this.showMessage(error instanceof Error && error.message ? error.message : uiText('note_lock.unlock_to_save'))
    }
    this.scheduleBuildMasonry(true)
  }

  checkboxIndentLevel(cb?: CheckboxI) {
    return normalizeIndentLevel(cb?.indentLevel)
  }

  checkboxIndentPx(cb?: CheckboxI) {
    return this.checkboxIndentLevel(cb) * 28
  }

  private toggleChecklistItemWithChildren(checkBoxes: CheckboxI[] = [], id: number) {
    const index = checkBoxes.findIndex(item => item.id === id)
    if (index < 0) return
    // Stored subtrees keep the same parent when rows change completion section.
    const children = descendantIndexes(checkBoxes, index)
    const done = !checkBoxes[index].done
    checkBoxes[index].done = done
    for (const childIndex of children) {
      checkBoxes[childIndex].done = done
    }
  }

  private htmlPlainText(value?: string | null) {
    const div = createNoteHtmlContainer()
    div.innerHTML = sanitizeNoteHtml(String(value || ''))
    return (div.textContent || div.innerText || '').replace(/\s+/g, ' ').trim()
  }

  private noteMeta(note: NoteI) {
    // An unlocked encrypted note's card shows its decrypted content.
    const content = this.noteLock.isEncrypted(note) ? this.noteLock.cardContent(note) : note
    const rawBody = content.noteBody || ''
    const checkBoxes = content.checkBoxes || []
    const images = content.images || []
    const title = note.noteTitle || ''
    const themeKey = document.body.classList.contains('light-theme') ? 'l' : 'd'
    const richLinkPreviews = this.preferences.value.richLinkPreviews && note.linkPreviews !== false
    const bgKey = `${note.bgColor || ''}|${note.bgImage || ''}|${note.pattern || ''}|${note.isCbox ? 1 : 0}|${themeKey}|links:${richLinkPreviews ? 1 : 0}|lists:${Array.from(new Set(checkBoxes.map(checklistId))).join(',')}|media:${this.noteLock.isEncrypted(note) ? this.encryptedImagesVersion : 0}`
    const cached = this.noteMetaCache.get(note)
    if (cached && cached.rawBody === rawBody && cached.title === title && cached.bgKey === bgKey
      && cached.imageState.length === images.length && cached.imageState.every((image, index) => {
        const current = images[index]
        return image.id === current.id && image.dataUrl === current.dataUrl && image.name === current.name && image.placement === current.placement
      })) return cached

    const body = this.auth.authenticatedImageHtml(trimLongCardHtml(rawBody, CARD_TEXT_LIMIT))
    const orderedBody = checklistBodyParts(body, checkBoxes, !!note.isCbox)
      .map(part => part.type === 'text' ? part.html : checklistAnchorHtml(part.id)).join('')
    const bodyPreview = this.buildBodySegments(orderedBody, richLinkPreviews, note.isCbox, images)
    const photoCount = bodyPreview.segments.reduce((count, segment) => count + (segment.type === 'images' ? segment.images.length : 0), 0)
    let bodySegments = bodyPreview.segments
    let leadImage: OverviewImage | undefined
    const firstSegment = bodySegments[0]
    if (firstSegment?.type === 'images' && !images.some(image => image.id === 'drawing' && image.placement === 'top')) {
      leadImage = firstSegment.images[0]
      bodySegments = [...bodySegments]
      if (firstSegment.images.length === 1) bodySegments.shift()
      else bodySegments[0] = { ...firstSegment, images: firstSegment.images.slice(1) }
    }
    const urls = bodyPreview.urls
    const visibleUrls = urls.slice(0, 3)
    const totalLinkCount = note.linkPreviews === false ? 0 : Math.max(note.linkCount || 0, urls.length)
    const hiddenLinkCount = Math.max(0, totalLinkCount - visibleUrls.length)
    const plainBody = body.replace(/<[^>]+>/g, ' ')
    const bodyWithoutUrls = plainBody.replace(/https?:\/\/\S+/g, url => hasJoinedNoteUrls(url) ? url : '').replace(/&nbsp;/g, ' ').trim()
    const linkOnly = !photoCount && !images.length && !note.isCbox && urls.length > 0 && !title.trim() && !bodyWithoutUrls
    const isLightMode = document.body.classList.contains('light-theme');
    const textColor = noteAppearance(note.bgColor, isLightMode, this.hasRealBgImage(note.bgImage)).text;

    const displayBody = richLinkPreviews && urls.length ? this.hideLinksInHtml(body) : body
    const next = { rawBody, title, bgKey, urls, linkOnly, textColor, displayBody, bodySegments, hiddenLinkCount, visibleUrls, leadImage, leadImages: leadImage ? [leadImage] : [], photoCount, imageState: images.map(image => ({ ...image })) }
    this.noteMetaCache.set(note, next)
    return next
  }

  private buildBodySegments(html: string, richLinkPreviews = true, hasChecklist = false, images: NoteImageI[] = []): NoteBodyPreview {
    const div = createNoteHtmlContainer()
    div.innerHTML = sanitizeNoteHtml(html || '')
    div.querySelectorAll('app-link-preview, .editor-link-previews, .editor-link-preview-slot, .lp-card').forEach(el => el.remove())

    if (richLinkPreviews) {
    div.querySelectorAll<HTMLAnchorElement>('a[href]').forEach(anchor => {
      // A link whose preview was removed in the editor stays a link here too.
      if (anchor.closest(`pre, code, .${NO_LINK_PREVIEW_CLASS}`)) return
      if (anchor.querySelector('img')) return
      const href = anchor.href || anchor.getAttribute('href') || ''
      const text = (anchor.textContent || '').trim()
      const url = /^https?:\/\//i.test(href) ? href : (/^https?:\/\//i.test(text) ? text : '')
      if (!url) return
      if (hasJoinedNoteUrls(url)) return
      const placeholder = document.createElement('span')
      placeholder.dataset['previewUrl'] = url.replace(/[),.;:!?]+$/, '')
      anchor.replaceWith(placeholder)
    })

    const walker = document.createTreeWalker(div, NodeFilter.SHOW_TEXT, {
      acceptNode: node => node.parentElement?.closest(`pre, code, .${NO_LINK_PREVIEW_CLASS}`) ? NodeFilter.FILTER_REJECT : /https?:\/\/[^\s"'<>]+/.test(node.textContent || '') ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT
    })
    const textNodes: Text[] = []
    while (walker.nextNode()) textNodes.push(walker.currentNode as Text)
    textNodes.forEach(node => {
      const text = node.textContent || ''
      const fragment = document.createDocumentFragment()
      let lastIndex = 0
      for (const match of text.matchAll(/https?:\/\/[^\s"'<>]+/g)) {
        const rawUrl = match[0]
        const start = match.index || 0
        const url = rawUrl.replace(/[),.;:!?]+$/, '')
        const trailing = rawUrl.slice(url.length)
        if (start > lastIndex) fragment.append(document.createTextNode(text.slice(lastIndex, start)))
        if (hasJoinedNoteUrls(url)) {
          fragment.append(document.createTextNode(rawUrl))
          lastIndex = start + rawUrl.length
          continue
        }
        const placeholder = document.createElement('span')
        placeholder.dataset['previewUrl'] = url
        fragment.append(placeholder)
        if (trailing) fragment.append(document.createTextNode(trailing))
        lastIndex = start + rawUrl.length
      }
      if (lastIndex < text.length) fragment.append(document.createTextNode(text.slice(lastIndex)))
      node.replaceWith(fragment)
    })
    }

    const segments: NoteBodySegment[] = []
    const urls: string[] = []
    const seenUrls = new Set<string>()
    const renderedUrls = new Set<string>()
    let buffer = document.implementation.createHTMLDocument('').createElement('div')
    let wrappers = new Map<Element, Element>()
    let imageIndex = 0

    const flushBuffer = () => {
      // A card shows at most ten lines of each text block. Putting all of a
      // long note on the card (a 280 KB transcript) made every redraw and
      // search slow, so keep only what could ever be visible.
      truncateText(buffer, CARD_TEXT_LIMIT)
      const html = buffer.innerHTML.replace(/^(?:<br\s*\/?>|\s)+|(?:<br\s*\/?>|\s)+$/g, '')
      // Empty paragraphs between adjacent images are layout whitespace, not a
      // reason to split a photo group. Real text/links/checklists always split it.
      if ((buffer.textContent || '').replace(/\u00a0/g, ' ').trim() || buffer.querySelector('hr, table')) {
        segments.push({ type: 'html', value: html })
      }
      buffer = document.implementation.createHTMLDocument('').createElement('div')
      wrappers = new Map()
    }
    const append = (node: Node, ancestors: Element[]) => {
      let parent: Node = buffer
      for (const ancestor of ancestors) {
        let wrapper = wrappers.get(ancestor)
        if (!wrapper) {
          wrapper = ancestor.cloneNode(false) as Element
          wrappers.set(ancestor, wrapper)
          parent.appendChild(wrapper)
        }
        parent = wrapper
      }
      parent.appendChild(node.cloneNode(true))
    }
    const addImage = (src: string, alt: string, index: number) => {
      flushBuffer()
      const image = { src, alt, index }
      const previous = segments[segments.length - 1]
      if (previous?.type === 'images') previous.images.push(image)
      else segments.push({ type: 'images', value: `images-${index}`, images: [image] })
    }
    for (const image of images.filter(image => image.placement === 'top')) {
      if (image.id !== 'drawing') addImage(image.dataUrl, image.name, imageIndex)
      else { flushBuffer(); segments.push({ type: 'drawing', value: `drawing-${imageIndex}`, image }) }
      imageIndex++
    }
    const walk = (root: Node, ancestors: Element[] = []) => {
      for (const node of Array.from(root.childNodes)) {
        if (node instanceof HTMLElement && node.matches('pre.kept-code')) {
          flushBuffer()
          segments.push({ type: 'code', value: node.outerHTML })
        } else if (node instanceof HTMLImageElement) {
          addImage(node.getAttribute('src') || '', node.alt, imageIndex++)
        } else if (hasChecklist && isChecklistAnchor(node)) {
          flushBuffer()
          segments.push({ type: 'checklist', value: checklistAnchorId(node) })
        } else if (node.nodeType === 1 && (node as HTMLElement).dataset?.['previewUrl']) {
          const url = (node as HTMLElement).dataset['previewUrl']!
          if (!seenUrls.has(url)) { seenUrls.add(url); urls.push(url) }
          if (!renderedUrls.has(url) && renderedUrls.size < 3) {
            flushBuffer()
            segments.push({ type: 'url', value: url })
            renderedUrls.add(url)
          }
        } else if (node.nodeType === 1 && (node as Element).querySelector('img, [data-preview-url], .kept-checklist-anchor, pre.kept-code')) {
          walk(node, [...ancestors, node as Element])
        } else {
          append(node, ancestors)
        }
      }
    }
    walk(div)
    flushBuffer()
    for (const image of images.filter(image => image.placement === 'bottom')) {
      if (image.id !== 'drawing') addImage(image.dataUrl, image.name, imageIndex)
      else { flushBuffer(); segments.push({ type: 'drawing', value: `drawing-${imageIndex}`, image }) }
      imageIndex++
    }

    return { segments, urls }
  }

  private normalizeBgImage(data?: string | null) {
    const value = String(data || '').trim()
    if (!value || value === 'url()' || value === 'url("")' || value === "url('')" || value === 'none') return ''
    return value.startsWith('url(') ? value : `url(${value})`
  }

  hasRealBgImage(data?: string | null) {
    return !!this.normalizeBgImage(data)
  }

  private hideLinksInHtml(html: string) {
    const div = createNoteHtmlContainer()
    div.innerHTML = sanitizeNoteHtml(html || '')
    div.querySelectorAll('app-link-preview, .editor-link-previews, .editor-link-preview-slot, .lp-card').forEach(el => el.remove())

    div.querySelectorAll<HTMLAnchorElement>('a[href]').forEach(anchor => {
      if (anchor.closest(`pre, code, .${NO_LINK_PREVIEW_CLASS}`)) return
      const href = anchor.href || anchor.getAttribute('href') || ''
      const text = anchor.textContent || ''
      const url = /^https?:\/\//i.test(href) ? href : text.trim()
      if (/^https?:\/\//i.test(url) && !hasJoinedNoteUrls(url)) anchor.remove()
    })

    const walker = document.createTreeWalker(div, NodeFilter.SHOW_TEXT, {
      acceptNode: node => node.parentElement?.closest(`pre, code, .${NO_LINK_PREVIEW_CLASS}`) ? NodeFilter.FILTER_REJECT : /https?:\/\/[^\s"'<>]+/.test(node.textContent || '') ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT
    })
    const textNodes: Text[] = []
    while (walker.nextNode()) textNodes.push(walker.currentNode as Text)
    textNodes.forEach(node => {
      const next = (node.textContent || '').replace(/https?:\/\/[^\s"'<>]+/g, url => hasJoinedNoteUrls(url) ? url : '').replace(/[ \t]{2,}/g, ' ')
      node.textContent = next
    })

    div.querySelectorAll('br').forEach(br => {
      if (br.closest('pre, code')) return
      const previous = br.previousSibling
      const next = br.nextSibling
      if ((!previous || !previous.textContent?.trim()) && (!next || !next.textContent?.trim())) br.remove()
    })

    return div.innerHTML.trim()
  }

  trashCountdown(note: NoteI) {
    if (!note.trashedAt) return uiPlural('notes.days_left',10)
    // Recompute at most once per minute per note; the value only changes once per day.
    const bucket = `${uiLocale()}|${Math.floor(Date.now() / 60000)}`
    const cached = this.trashCountdownCache.get(note)
    if (cached && cached.trashedAt === note.trashedAt && cached.bucket === bucket) return cached.value
    const trashedAt = new Date(note.trashedAt).getTime()
    if (Number.isNaN(trashedAt)) {
      const fallback = uiPlural('notes.days_left',10)
      this.trashCountdownCache.set(note, { trashedAt: note.trashedAt, bucket, value: fallback })
      return fallback
    }
    const expiresAt = trashedAt + 10 * 24 * 60 * 60 * 1000
    const daysLeft = Math.max(0, Math.ceil((expiresAt - Date.now()) / (24 * 60 * 60 * 1000)))
    const value = uiPlural('notes.days_left',daysLeft)
    this.trashCountdownCache.set(note, { trashedAt: note.trashedAt, bucket, value })
    return value
  }

  private syncCurrentPage(url: string) {
    const path = url.split(/[?#]/, 1)[0].replace(/\/+$/, '') || '/'
    this.currentPage.archive = path === '/archive'
    this.currentPage.trash = path === '/trash'
    this.currentPage.shared = path === '/shared'
    this.currentPage.reminders = path === '/reminders'
    this.currentPage.attachments = path === '/attachments'
    this.currentPage.label = this.labelNameFromUrl(url)
    this.currentPage.binder = this.binderNameFromUrl(url)
    this.currentPage.sharedBinderId = path.match(/^\/shared-binder\/(\d+)$/)?.[1]
    this.updateCurrentPageName()
  }

  private labelNameFromUrl(url: string) {
    const path = url.split('?')[0].split('#')[0]
    const match = path.match(/\/label\/([^/]+)/)
    if (!match) return undefined
    try {
      return decodeURIComponent(match[1])
    } catch {
      return match[1]
    }
  }

  private binderNameFromUrl(url: string) {
    const path = url.split('?')[0].split('#')[0]
    const match = path.match(/\/binder\/([^/]+)/)
    if (!match) return undefined
    try {
      return decodeURIComponent(match[1])
    } catch {
      return match[1]
    }
  }

  private updateCurrentPageName() {
    this.currentPageName = this.currentPage.sharedBinderId ? `shared-binder:${this.currentPage.sharedBinderId}` : this.currentPage.binder ? `binder:${this.currentPage.binder}` : this.currentPage.label ? `label:${this.currentPage.label}` : this.currentPage.archive ? 'archived' : (this.currentPage.trash ? 'trashed' : this.currentPage.reminders ? 'reminders' : this.currentPage.attachments ? 'attachments' : this.currentPage.shared ? 'shared' : 'home')
  }

  private parseColor(color: string) {
    if (!color) return null
    const hex = color.trim().match(/^#?([a-f\d]{2})([a-f\d]{2})([a-f\d]{2})$/i)
    if (hex) {
      return {
        r: parseInt(hex[1], 16),
        g: parseInt(hex[2], 16),
        b: parseInt(hex[3], 16)
      }
    }

    const rgb = color.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/i)
    if (!rgb) return null
    return {
      r: Number(rgb[1]),
      g: Number(rgb[2]),
      b: Number(rgb[3])
    }
  }

  buildMasonry() {
    if (!this.mainContainer || !this.noteEl) return
    // A pack mid-animation would measure in-between widths; the animation
    // repacks when it ends instead.
    if (performance.now() < this.cardLayoutAnimationUntil) return
    let gutter = 10
    const container = this.mainContainer.nativeElement
    const containerStyle = getComputedStyle(container)
    const containerPadding = parseFloat(containerStyle.paddingLeft) + parseFloat(containerStyle.paddingRight)
    let containerWidth = container.clientWidth - containerPadding
    let numberOfColumns = 0
    let masonryWidth = '0px'
    const compactColumnCount = 3
    const compactMinimumNoteWidth = 190
    const compactGridFits = containerWidth >= compactColumnCount * compactMinimumNoteWidth
      + gutter * (compactColumnCount + 1)
    // Native tablets can fit three readable cards in portrait even when three
    // standard 240px cards would not fit beside the collapsed navigation rail.
    // Measure the actual content area so narrower split views still use two.
    const compactNativeGrid = isExpandedNativeFoldable()
      || (Capacitor.isNativePlatform() && !this.nativePhoneLayout
        && containerWidth < compactColumnCount * (240 + gutter))
    const centerLandscapePhoneGrid = this.nativePhoneLayout
      && window.matchMedia('(orientation: landscape)').matches
      && this.Shared.noteViewType.value === 'grid'
    // --
    if (this.Shared.noteViewType.value === 'grid') {
      if (compactNativeGrid && compactGridFits) {
        numberOfColumns = compactColumnCount
        this.noteWidth = Math.floor((containerWidth - gutter * (compactColumnCount + 1)) / compactColumnCount)
      }
      // On mobile screens, use a smaller note width so 2 columns fit.
      else if (containerWidth < 600) {
        this.noteWidth = Math.floor((containerWidth - gutter * 3) / 2)
      } else {
        this.noteWidth = 240
      }
      if (!numberOfColumns) numberOfColumns = Math.floor(containerWidth / (this.noteWidth + gutter))
      if (numberOfColumns < 2 && containerWidth >= 320) numberOfColumns = 2
      if (centerLandscapePhoneGrid) {
        masonryWidth = `${numberOfColumns * this.noteWidth + Math.max(0, numberOfColumns - 1) * gutter}px`
      }
    }
    else {
      if (this.mainContainer.nativeElement.clientWidth >= 600) this.noteWidth = 600
      else this.noteWidth = this.mainContainer.nativeElement.clientWidth - 10
      numberOfColumns = 1
      masonryWidth = `${this.noteWidth}px`
    }
    document.documentElement.style.setProperty('--note-width', this.noteWidth + "px")
    // --
    const sizes = [{ columns: numberOfColumns, gutter: gutter }]
    
    const previousWidth = this.packedNoteWidth
    const nextWidth = this.noteWidth
    // We must wait for the CSS variable to be applied and the notes to resize
    // before we ask Bricks to pack them, otherwise it uses old widths.
    requestAnimationFrame(() => {
      const nodes = this.noteEl.toArray().map(el => el.nativeElement)
      const cards = nodes.flatMap(node => Array.from(node.querySelectorAll<HTMLElement>(':scope > .note-container')))
      // When card width changes (e.g. the menu collapses and a tablet grid
      // gains a column), plan the final layout once at the final width, then
      // animate each card there. Packing while widths animate re-aims cards
      // mid-move as their heights change, and on slower tablets they never
      // settle (#247).
      const animate = !!previousWidth && previousWidth !== nextWidth && cards.length > 0
        && !window.matchMedia('(prefers-reduced-motion: reduce)').matches
      const startTransforms = cards.map(card => card.style.transform)
      if (animate) cards.forEach(card => {
        card.getAnimations().forEach(animation => animation.cancel())
        card.style.transition = 'none'
      })
      nodes.forEach(node => {
        node.style.width = centerLandscapePhoneGrid ? masonryWidth : ''
        node.style.marginInline = centerLandscapePhoneGrid ? 'auto' : ''
        brikcs(node)
      })
      this.packedNoteWidth = nextWidth
      if (animate) this.animateCardsToLayout(cards, startTransforms, previousWidth, nextWidth)
    })

    function brikcs(node: HTMLDivElement) {
      const instance = Bricks({ container: node, packed: 'data-packed', sizes: sizes, position: false });
      instance.pack()
    }
    //? we align the titles to the masonry width
    this.title.forEach(el => {
      if (this.Shared.noteViewType.value === 'list') el.nativeElement.style.maxWidth = masonryWidth
      else el.nativeElement.style.maxWidth = ''
    })
  }

  // Cards are already at their packed size and place; move each one there,
  // once, from where it was, width and position together.
  private animateCardsToLayout(cards: HTMLElement[], startTransforms: string[], fromWidth: number, toWidth: number) {
    cards.forEach((card, index) => {
      const endTransform = card.style.transform
      card.animate([
        { transform: startTransforms[index] || endTransform, width: `${fromWidth}px` },
        { transform: endTransform, width: `${toWidth}px` }
      ], { duration: CARD_LAYOUT_ANIMATION_MS, easing: 'ease' })
    })
    this.cardLayoutAnimationUntil = performance.now() + CARD_LAYOUT_ANIMATION_MS
    clearTimeout(this.cardLayoutAnimationTimer)
    this.cardLayoutAnimationTimer = setTimeout(() => {
      cards.forEach(card => card.style.transition = '')
      // Pick up anything that changed while the cards were moving.
      this.scheduleBuildMasonry(true)
    }, CARD_LAYOUT_ANIMATION_MS + 20)
  }

  scheduleBuildMasonry(force = false) {
    if (!force) {
      const signature = this.masonrySignature()
      if (signature === this.lastMasonrySignature) return
      this.lastMasonrySignature = signature
    }
    if (this.masonryQueued) return
    this.masonryQueued = true
    requestAnimationFrame(() => {
      this.masonryQueued = false
      this.buildMasonry()
    })
  }

  private masonrySignature() {
    // Cheap signature: a token bumped on note-list mutation + the few inputs that
    // can vary outside of the notes list. Avoids iterating every note per CD cycle.
    return this.masonrySignatureToken
      + '|' + this.Shared.noteViewType.value
      + '|' + this.currentPageName
      + '|' + this.Shared.searchQuery
      + '|' + this.Shared.searchScope.value
      + '|' + (this.Shared.composerDraftSyncId || '')
      + '|' + this.visibleNoteLimit
      + '|' + (this.mainContainer?.nativeElement?.clientWidth || 0)
      + '|' + (window?.innerWidth || 0)
  }

  increaseVisibleNoteLimit() {
    this.visibleNoteLimit += this.noteRenderChunk
    if (this.Shared.note.all.length - this.visibleNoteLimit < this.noteRenderChunk) this.loadMoreNotesIfNeeded()
    this.scheduleBuildMasonry(true)
  }

  visibleNotes(notes: NoteI[]) {
    return notes.slice(0, this.visibleNoteLimit)
  }

  canShowMoreLoadedNotes(notes: NoteI[]) {
    return notes.length > this.visibleNoteLimit
  }

  hasMoreServerNotes() {
    return this.notesService.hasMoreNotes
  }

  loadMoreNotesIfNeeded() {
    if (this.notesService.hasMoreNotes) this.notesService.loadNextPage().catch(console.error)
  }

  private pageNotes() {
    return this.notesTools.transform(this.Shared.note.all || [], this.currentPageName, this.Shared.searchQuery, this.Shared.searchScope.value, this.Shared.composerDraftSyncId)
  }

  private maybeBackfillFilteredPage() {
    const notes = this.Shared.note.all || []
    if (!notes.length || !this.notesService.hasMoreNotes || this.isBackfillingFilteredPage) return
    if (this.pageNotes().length) return

    const context = `${this.currentPageName}:${this.Shared.searchQuery}:${notes.length}`
    if (context === this.lastBackfillContext) return
    this.lastBackfillContext = context
    this.isBackfillingFilteredPage = true
    Promise.resolve().then(async () => {
      try {
        while (this.notesService.hasMoreNotes && !this.pageNotes().length) {
          const before = this.Shared.note.all?.length || 0
          await this.notesService.loadNextPage()
          const after = this.Shared.note.all?.length || 0
          if (after <= before) break
        }
      } catch (error) {
        console.error(error)
      } finally {
        this.isBackfillingFilteredPage = false
        this.scheduleBuildMasonry(true)
      }
    })
  }

  private isSearchActive() {
    return !!this.Shared.searchQuery.trim()
  }

  private settleSearchResultsLayout() {
    if (!this.isSearchActive() || this.searchLayoutQueued) return
    this.searchLayoutQueued = true
    requestAnimationFrame(() => requestAnimationFrame(() => {
      this.zone.run(() => {
        this.searchLayoutQueued = false
        const filteredCount = this.pageNotes().length
        if (filteredCount) {
          // Cap initial search render to avoid mounting hundreds of cards at once on 1-letter queries.
          const initialTarget = Math.min(filteredCount, this.noteRenderChunk)
          this.visibleNoteLimit = Math.max(this.visibleNoteLimit, initialTarget, this.initialNoteRenderChunk)
        }
        this.masonrySignatureToken++
        this.scheduleBuildMasonry(true)
        setTimeout(() => this.scheduleBuildMasonry(true), 80)
      })
    }))
  }

  private observeLoadMoreSentinelIfNeeded() {
    if (!this.loadMoreObserver || !this.loadMoreSentinel?.nativeElement) return
    const sentinel = this.loadMoreSentinel.nativeElement
    if (this.observedLoadMoreSentinel === sentinel) return
    if (this.observedLoadMoreSentinel) this.loadMoreObserver.unobserve(this.observedLoadMoreSentinel)
    this.observedLoadMoreSentinel = sentinel
    this.loadMoreObserver.observe(sentinel)
  }

  private handleSmartCaptureNotesAdded() {
    this.pendingSmartCaptureReloadSettle = true
    this.settleSmartCaptureResultsLayout()
  }

  private settleSmartCaptureResultsLayout(notes?: NoteI[] | null) {
    if (!this.pendingSmartCaptureReloadSettle || this.smartCaptureLayoutQueued) return
    this.smartCaptureLayoutQueued = true
    requestAnimationFrame(() => requestAnimationFrame(() => {
      this.zone.run(() => {
        this.smartCaptureLayoutQueued = false
        this.pendingSmartCaptureReloadSettle = false
        const sourceNotes = notes || this.Shared.note.all || []
        const currentPageCount = this.notesTools.transform(sourceNotes, this.currentPageName, this.Shared.searchQuery, this.Shared.searchScope.value).length
        if (currentPageCount) {
          const firstPageTarget = Math.min(currentPageCount, this.noteRenderChunk * 2)
          this.visibleNoteLimit = Math.max(this.visibleNoteLimit, firstPageTarget, this.initialNoteRenderChunk)
          this.didInitialExpand = true
        }
        this.suppressScrollPaginationUntil = Date.now() + 350
        this.masonrySignatureToken++
        this.scheduleBuildMasonry(true)
        setTimeout(() => this.scheduleBuildMasonry(true), 100)
        setTimeout(() => this.scheduleBuildMasonry(true), 260)
        setTimeout(() => window.dispatchEvent(new Event('resize')), 320)
      })
    }))
  }

  @HostListener('window:scroll')
  onWindowScroll() {
    if (Date.now() < this.suppressScrollPaginationUntil) return
    if (this.modalContainer?.nativeElement?.style.display === 'block' || this.modalClosing) return
    const remaining = document.documentElement.scrollHeight - (window.innerHeight + window.scrollY)
    if (remaining < 900) this.increaseVisibleNoteLimit()
  }

  //? modal  -----------------------------------------------------------

  async openModal(clickedNote: HTMLDivElement | null, noteData: NoteI, openImagePicker = false, trackHistory = true) {
    if (this.suppressNextOpen) {
      this.suppressNextOpen = false
      return false
    }
    if (clickedNote && this.Shared.selectedNoteIds.value.length) {
      this.Shared.toggleNoteSelection(noteData.id!)
      return false
    }
    const canOpen = await this.noteLock.ensureUnlocked(noteData)
    if (!canOpen) return false
    if (this.modalClosePromise) await this.modalClosePromise
    if (this.destroyed) return false
    this.openImagePickerOnModal = openImagePicker
    this.Shared.note.id = noteData.id!
    this.clickedNoteEl = clickedNote || undefined
    const source = clickedNote?.getBoundingClientRect()
    this.suppressScrollPagination()
    this.captureModalScrollPosition()
    // A card can still show photos by address only; the editor needs them ready.
    this.clickedNoteData = noteData.isCardPreview ? await this.notesService.get(noteData.id!, { merge: false }).catch(() => noteData)
      : await this.notesService.withOfflineMedia(noteData).catch(() => noteData)
    if (this.noteLock.isLocked(this.clickedNoteData)) this.clickedNoteData = await this.openLockedNote(this.clickedNoteData)
    const modalContainer = this.modalContainer.nativeElement
    modalContainer.style.display = 'block';
    this.cd.detectChanges()
    this.prepareModalOpenAnimation(source)
    clickedNote?.classList.add('hide')
    document.addEventListener('mousedown', this.mouseDownEvent)
    if (trackHistory) await this.openNoteHistory(noteData.id!)
    return true
  }

  mouseDownEvent = (event: Event) => {
    const target = event.target as HTMLElement
    const isTooltipOpen = !!document.querySelector('[data-is-tooltip-open="true"]')
    const isPickerClick = !!target.closest('.reminder-picker') || 
                          !!target.closest('.tp-ui-modal') || 
                          !!target.closest('.tp-ui-wrapper')
    
    // Check if clicking outside app-root (external modals like TimepickerUI)
    const appRoot = document.querySelector('app-root')
    const isOutsideApp = appRoot && !appRoot.contains(target)

    const modalEL = this.modal.nativeElement
    const isInsideModal = modalEL.contains(target)

    if (isInsideModal || isTooltipOpen || isPickerClick || isOutsideApp) {
      return
    }

    this.Shared.saveNote.next(true)
  }

  clickedNoteEl?: HTMLDivElement // needed in setModalStyling()
  private keyboardTrashInFlight = false

  @HostListener('document:keydown', ['$event'])
  onSelectAllKey(event: KeyboardEvent) {
    if (event.defaultPrevented || event.repeat || event.altKey || event.shiftKey ||
      !(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== 'a') return
    const target = event.target as HTMLElement | null
    if (this.isTextEntryTarget(target) || target?.closest?.('app-input, [role="dialog"], dialog') ||
      this.selectionDialogOpen()) return
    event.preventDefault()
    return this.selectAllNotes()
  }

  private selectionDialogOpen() {
    return this.modalContainer?.nativeElement.style.display === 'block' ||
      Array.from(document.querySelectorAll('.modal-container, dialog[open], [role="dialog"], [aria-modal="true"], [data-is-tooltip-open="true"]'))
        .some(element => element.getClientRects().length > 0)
  }

  async selectAllNotes() {
    const page = this.currentPageName
    const query = this.Shared.searchQuery
    const scope = this.Shared.searchScope.value
    const draft = this.Shared.composerDraftSyncId
    const selection = this.Shared.selectedNoteIds.value
    try {
      await this.notesService.loadAllPages()
      // Loading must not resurrect a cleared selection or select a different view.
      if (this.destroyed || this.selectionDialogOpen() || page !== this.currentPageName ||
        query !== this.Shared.searchQuery || scope !== this.Shared.searchScope.value ||
        draft !== this.Shared.composerDraftSyncId || selection !== this.Shared.selectedNoteIds.value) return
      this.Shared.selectedNoteIds.next([...new Set(this.pageNotes().flatMap(note => note.id ? [note.id] : []))])
    } catch {
      this.showMessage(uiText('notes.could_not_select_all_notes_please_try_again'))
    }
  }

  // Desktop drag-to-select: press on empty space around the notes and drag a
  // box across them. Phones, tablets and the apps keep long-press to select.
  private readonly hostElement = inject(ElementRef<HTMLElement>)
  private readonly keptPlugins = inject(KeptPluginsService)
  private readonly marquee = new NoteMarquee({
    canStart: target => this.canStartMarquee(target),
    selected: () => this.Shared.selectedNoteIds.value,
    select: ids => this.zone.run(() => this.Shared.selectedNoteIds.next(ids)),
    clicked: () => { if (this.Shared.selectedNoteIds.value.length) this.zone.run(() => this.Shared.clearNoteSelection()) }
  })

  @HostListener('document:mousedown', ['$event'])
  onMarqueeMouseDown(event: MouseEvent) {
    if (!this.isDesktopKeyboardShortcutView()) return
    this.zone.runOutsideAngular(() => this.marquee.begin(event))
  }

  // Only empty space in the column that holds the composer and the notes: never
  // a note (that drags to reorder), the composer, a control or an open menu.
  private canStartMarquee(target: Element) {
    if (this.modalContainer?.nativeElement.style.display === 'block') return false
    if (document.querySelector('[data-is-tooltip-open="true"]')) return false
    const area = (this.hostElement.nativeElement as HTMLElement).parentElement
    if (!area?.contains(target)) return false
    return !target.closest('.note-container, app-input, app-managed-notice-banner, button, a, input, textarea, select, label, [contenteditable="true"], [role="button"], [data-tooltip]')
  }

  @HostListener('document:keydown.escape', ['$event'])
  onEscapeKey(event: Event) {
    if (event.defaultPrevented) return
    const isTooltipOpen = !!document.querySelector('[data-is-tooltip-open="true"]')
    if (this.modalContainer.nativeElement.style.display === 'block') {
      if (!isTooltipOpen) {
        this.Shared.saveNote.next(true)
      }
      return
    }
    if (!this.isDesktopKeyboardShortcutView()) return
    if (event.defaultPrevented || isTooltipOpen || this.isTextEntryTarget(event.target)) return
    if (this.Shared.selectedNoteIds.value.length) this.Shared.clearNoteSelection()
  }

  /**
   * Bins the selected notes, the way Google Keep does.
   *
   * The guard is the important part: Delete and Backspace have to keep editing
   * text whenever the caret is in the search box, a note body or any other
   * field, so only presses landing outside a text entry count as the shortcut.
   *
   * Trash is deliberately left out. Notes there are already binned, and the
   * only action left would be permanent deletion, which is too destructive to
   * hang off a bare keypress with no confirmation.
   */
  @HostListener('document:keydown.delete', ['$event'])
  @HostListener('document:keydown.backspace', ['$event'])
  async onDeleteKey(event: Event) {
    if (!this.isDesktopKeyboardShortcutView()) return
    if (event.defaultPrevented || (event as KeyboardEvent).repeat || this.keyboardTrashInFlight) return
    if (!this.Shared.selectedNoteIds.value.length) return
    if (this.currentPage.trash) return
    if (this.isTextEntryTarget(event.target)) return
    event.preventDefault()
    this.keyboardTrashInFlight = true
    try {
      await this.Shared.bulkTrashSelected()
    } finally {
      this.keyboardTrashInFlight = false
    }
  }

  private isDesktopKeyboardShortcutView() {
    if (Capacitor.isNativePlatform()) return false
    return window.matchMedia('(min-width: 768px) and (hover: hover) and (pointer: fine)').matches
  }

  private isTextEntryTarget(target: EventTarget | null) {
    const el = target as HTMLElement | null
    if (!el || typeof el.tagName !== 'string') return false
    if (el.isContentEditable) return true
    return ['INPUT', 'TEXTAREA', 'SELECT'].includes(el.tagName)
  }

  closeModal(updateHistory = true): Promise<void> {
    if (this.modalClosing) return this.modalClosePromise || Promise.resolve()
    this.modalClosing = true
    this.suppressScrollPagination()
    document.removeEventListener('mousedown', this.mouseDownEvent)
    let modalContainer = this.modalContainer.nativeElement
    const isMobileModal = shouldUseFullscreenNoteEditor()
    this.prepareModalCloseAnimation()
    if (this.clickedNoteEl) {
      setTimeout(() => {
        this.clickedNoteEl?.classList.remove('hide')
      }, isMobileModal ? 90 : 200)
    }
    this.modalClosePromise = new Promise(resolve => setTimeout(() => {
      modalContainer.style.display = 'none'
      this.openImagePickerOnModal = false
      this.editReminderOnModal = false
      this.modal.nativeElement.removeAttribute('style')
      this.restoreModalScrollPosition()
      this.scheduleIPadMasonrySettle()
      this.schedulePostModalPaginationCheck()
      this.suppressScrollPagination()
      this.modalClosing = false
      this.modalClosePromise = undefined
      resolve()
    }, isMobileModal ? 180 : 400))
    if (updateHistory) {
      const tree = this.router.parseUrl(this.router.url)
      if (Number(tree.queryParams['note']) === this.clickedNoteData?.id) {
        if (window.history.state?.keptNoteNavigation) window.history.back()
        else void this.removeNoteFromUrl().catch(console.error)
      }
    }
    return this.modalClosePromise
  }

  private noteUrl(noteId?: number) {
    const tree = this.router.parseUrl(this.router.url)
    delete tree.queryParams['note']
    if (noteId !== undefined) tree.queryParams['note'] = String(noteId)
    return this.router.serializeUrl(tree)
  }

  private removeNoteFromUrl() {
    return this.router.navigateByUrl(this.noteUrl(), { replaceUrl: true })
  }

  private async openNoteHistory(noteId: number) {
    const workspace = await this.offlineSync.workspace()
    const entry = window.history.state?.keptNoteNavigation
    if (Number(this.router.parseUrl(this.router.url).queryParams['note']) === noteId &&
        entry?.workspaceId === workspace.id && entry?.generation === workspace.generation) { this.noteHistoryEntry = entry; return }
    const baseUrl = this.noteUrl()
    const noteUrl = this.noteUrl(noteId)
    // A directly opened note URL also needs a grid entry beneath it.
    if (Number(this.router.parseUrl(this.router.url).queryParams['note']) === noteId) await this.router.navigateByUrl(baseUrl, { replaceUrl: true })
    this.noteHistoryEntry = { baseUrl, workspaceId: workspace.id, generation: workspace.generation }
    await this.router.navigateByUrl(noteUrl, { state: { keptNoteNavigation: this.noteHistoryEntry } })
  }

  private async syncNoteNavigation() {
    if (!this.noteNavigationReady || this.destroyed) return
    this.noteNavigationAgain = true
    if (this.noteNavigationRunning) return
    this.noteNavigationRunning = true
    try {
      do {
        this.noteNavigationAgain = false
        await this.applyNoteNavigation()
      } while (this.noteNavigationAgain && !this.destroyed)
    } finally { this.noteNavigationRunning = false }
  }

  private async applyNoteNavigation() {
    if (this.modalClosePromise) await this.modalClosePromise
    if (this.destroyed) return
    const requestedUrl = this.router.url
    const rawId = this.router.parseUrl(requestedUrl).queryParams['note']
    const noteId = Number(rawId)
    const validId = !Array.isArray(rawId) && Number.isSafeInteger(noteId) && noteId !== 0 && noteId !== -1
    const open = this.modalContainer.nativeElement.style.display === 'block'
    if (open && validId && this.clickedNoteData?.id === noteId) return
    if (open) {
      const saved = await this.noteEditor?.saveNote(false)
      if (saved === false) {
        // Restoring the editor URL must work even when IndexedDB writes fail.
        await this.router.navigateByUrl(this.noteUrl(this.clickedNoteData.id!), { state: { keptNoteNavigation: this.noteHistoryEntry } })
        return
      }
      await this.closeModal(false)
    }
    if (this.destroyed || this.router.url !== requestedUrl) return
    if (!validId) {
      if (rawId !== undefined) await this.removeNoteFromUrl()
      return
    }
    await this.waitForAuth()
    const workspace = await this.offlineSync.workspace()
    if (this.destroyed || this.router.url !== requestedUrl) return
    const entry = window.history.state?.keptNoteNavigation
    if (entry && (entry.workspaceId !== workspace.id || entry.generation !== workspace.generation)) {
      this.showMessage(uiText('notes.this_note_belongs_to_a_different_account_or_device_library'))
      await this.removeNoteFromUrl()
      return
    }
    if (!entry) { await this.openNoteHistory(noteId); return }
    this.noteHistoryEntry = entry
    try {
      const note = await this.notesService.get(noteId, { merge: false })
      if (this.destroyed || this.router.url !== requestedUrl || this.offlineSync.partition !== workspace.partition || this.offlineSync.generation !== workspace.generation) return
      if (!await this.openModal(null, note, false, false)) await this.removeNoteFromUrl()
    } catch (error) {
      if (this.destroyed || this.router.url !== requestedUrl) return
      console.error('Could not open the note from its URL', error)
      this.showMessage(uiText('notes.this_note_is_unavailable'))
      await this.removeNoteFromUrl()
    }
  }

  private suppressScrollPagination(durationMs = 1200) {
    this.suppressScrollPaginationUntil = Math.max(this.suppressScrollPaginationUntil, Date.now() + durationMs)
  }

  private captureModalScrollPosition() {
    this.clearModalScrollRestoreTimers()
    this.modalOpenScrollY = window.scrollY
  }

  private restoreModalScrollPosition() {
    if (Math.abs(window.scrollY - this.modalOpenScrollY) < 2) return
    this.queueModalScrollRestore(0)
    this.queueModalScrollRestore(80)
  }

  private queueModalScrollRestore(delay: number) {
    const timer = setTimeout(() => {
      requestAnimationFrame(() => window.scrollTo({ top: this.modalOpenScrollY }))
    }, delay)
    this.modalScrollRestoreTimers.push(timer)
  }

  private clearModalScrollRestoreTimers() {
    this.modalScrollRestoreTimers.forEach(timer => clearTimeout(timer))
    this.modalScrollRestoreTimers = []
  }

  private isIPadLikeViewport() {
    const ua = navigator.userAgent || ''
    const platform = navigator.platform || ''
    return /iPad/.test(ua) || /iPad/.test(platform) || (platform === 'MacIntel' && navigator.maxTouchPoints > 1)
  }

  private scheduleIPadMasonrySettle() {
    if (!this.isIPadLikeViewport()) return
    setTimeout(() => this.scheduleBuildMasonry(true), 220)
  }

  private schedulePostModalPaginationCheck() {
    setTimeout(() => {
      const remaining = document.documentElement.scrollHeight - (window.innerHeight + window.scrollY)
      if (remaining < 1200) {
        if (this.hasMoreServerNotes()) this.loadMoreNotesIfNeeded()
        else this.increaseVisibleNoteLimit()
      }
      this.observeLoadMoreSentinelIfNeeded()
    }, 1300)
  }

  private prepareModalOpenAnimation(source?: DOMRect) {
    const modal = this.modal.nativeElement
    this.positionModalAtRest()
    if (!source) {
      modal.style.transition = 'opacity 0.16s ease'
      modal.style.opacity = '0'
      requestAnimationFrame(() => {
        modal.style.opacity = '1'
      })
      return
    }
    const target = modal.getBoundingClientRect()
    this.setModalTransformFromRect(source, target, false)
    requestAnimationFrame(() => {
      modal.style.transition = ''
      modal.style.transform = 'none'
      modal.style.opacity = '1'
    })
  }

  private prepareModalCloseAnimation() {
    const modal = this.modal.nativeElement
    if (!this.clickedNoteEl) {
      modal.style.transition = 'opacity 0.12s ease'
      modal.style.opacity = '0'
      return
    }
    const source = this.clickedNoteEl.getBoundingClientRect()
    const target = modal.getBoundingClientRect()
    this.setModalTransformFromRect(source, target, true)
  }

  private positionModalAtRest() {
    const modal = this.modal.nativeElement
    if (shouldUseFullscreenNoteEditor()) {
      modal.style.transition = 'none'
      modal.style.transformOrigin = 'top left'
      modal.style.transform = 'none'
      modal.style.opacity = '1'
      modal.style.width = '100%'
      modal.style.height = '100%'
      modal.style.left = '0'
      modal.style.top = '0'
      modal.style.borderRadius = '0'
      return
    }
    const width = Math.min(600, window.innerWidth - 34)
    modal.style.transition = 'none'
    modal.style.transformOrigin = 'top left'
    modal.style.transform = 'none'
    modal.style.opacity = '1'
    modal.style.width = `${width}px`
    modal.style.left = `${(window.innerWidth - width) / 2}px`
    modal.style.top = '20px'
    const height = modal.getBoundingClientRect().height
    modal.style.top = `${Math.max(20, (window.innerHeight - height) / 2)}px`
  }

  private setModalTransformFromRect(source: DOMRect, target: DOMRect, animate = false) {
    const modal = this.modal.nativeElement
    const scaleX = source.width / target.width
    const scaleY = source.height / target.height
    const translateX = source.left - target.left
    const translateY = source.top - target.top
    modal.style.transformOrigin = 'top left'
    modal.style.transition = animate ? (shouldUseFullscreenNoteEditor() ? 'transform 0.16s ease, opacity 0.12s ease' : '') : 'none'
    modal.style.transform = `translate(${translateX}px, ${translateY}px) scale(${scaleX}, ${scaleY})`
    modal.style.opacity = animate ? '0.98' : '1'
  }

  //? checkbox  -----------------------------------------------------------

  checkBoxTools(note: NoteI, event: Event) {
    this.Shared.note.id = note.id!
    event?.stopPropagation()
    let actions = {
      check: (cb: CheckboxI) => {
        this.toggleChecklistItemWithChildren(note.checkBoxes || [], cb.id)
        this.scheduleBuildMasonry(true)
      },
      remove: (cb: CheckboxI) => {
        let index = note.checkBoxes?.findIndex(x => x === cb)
        if (index !== undefined) note.checkBoxes?.splice(index, 1)
        this.scheduleBuildMasonry(true)
      }
    }
    this.Shared.note.db.updateKey({ checkBoxes: note.checkBoxes })
    return actions
  }

  async toggleOverviewCheckbox(note: NoteI, cb: CheckboxI, event: Event) {
    if (this.preferences.value.tickChecklistFromOverview === false || note.viewOnly) return
    event.stopPropagation()
    event.preventDefault()
    if (this.ignoreOverviewCheckboxEvent(event)) return
    if (this.noteLock.isEncrypted(note)) return this.changeEncryptedOverviewChecklist(note, checkBoxes => this.toggleChecklistItemWithChildren(checkBoxes, cb.id))
    if (note.isCardPreview && note.id) note = await this.notesService.get(note.id).catch(() => note)
    this.toggleChecklistItemWithChildren(note.checkBoxes || [], cb.id)
    await this.notesService.updateKey({ checkBoxes: note.checkBoxes }, note.id!)
    this.scheduleBuildMasonry(true)
  }

  async removeOverviewCheckbox(note: NoteI, cb: CheckboxI, event: Event) {
    if (note.viewOnly) return
    event.stopPropagation()
    event.preventDefault()
    if (this.ignoreOverviewCheckboxEvent(event)) return
    if (this.noteLock.isEncrypted(note)) return this.changeEncryptedOverviewChecklist(note, checkBoxes => {
      const index = checkBoxes.findIndex(x => x.id === cb.id)
      if (index >= 0) checkBoxes.splice(index, 1)
    })
    if (note.isCardPreview && note.id) note = await this.notesService.get(note.id).catch(() => note)
    const index = note.checkBoxes?.findIndex(x => x.id === cb.id)
    if (index !== undefined && index >= 0) note.checkBoxes?.splice(index, 1)
    await this.notesService.updateKey({ checkBoxes: note.checkBoxes }, note.id!)
    this.scheduleBuildMasonry(true)
  }

  overviewCheckboxTouchStart(event: TouchEvent) {
    event.stopPropagation()
    beginTouchTap(event)
  }

  // Skips the mouse events a phone sends after a tap, and the end of a scroll
  // that started on a card's checkbox or delete button.
  private ignoreOverviewCheckboxEvent(event: Event) {
    if (event.type === 'touchend') {
      this.lastOverviewCheckboxTouchAt = Date.now()
      return !endedAsTap(event as TouchEvent)
    }
    return event.type.startsWith('mouse') && Date.now() - this.lastOverviewCheckboxTouchAt < 500
  }

  //? pin note  -----------------------------------------------------------

  togglePin(noteId: number, pinned: boolean) {
    this.Shared.note.id = noteId
    pinned = !pinned
    this.Shared.note.db.updateKey({ pinned: pinned })
  }

  toggleSelection(note: NoteI, event: Event) {
    event.stopPropagation()
    this.Shared.toggleNoteSelection(note.id!)
  }

  longPressNote(note: NoteI, event: TouchEvent) {
    event.preventDefault()
    this.Shared.toggleNoteSelection(note.id!)
  }

  // ---- Touch interaction state --------------------------------------
  // A single touch produces one of these outcomes:
  //   • quick release, no movement      → tap → opens the note
  //   • horizontal move before holding → swipe → archive on release
  //   • 400ms hold + move               → drag-and-drop reorder
  //   • 400ms hold, no move, release    → toggles multi-select
  private longPressTimer: any = null
  private longPressFired = false
  private longPressStartX = 0
  private longPressStartY = 0

  private touchStartedAt = 0
  private touchMoved = false
  private codeTouchTracking = false
  private noteArchiveSwipe?: NoteArchiveSwipe
  private pendingSwipeArchives = new Set<number>()
  private readonly noteTouchControl = 'button, a, input, textarea, select, [contenteditable="true"], [role="button"], [role="checkbox"], .reminder-chip, .reminder-picker, .check-icon, .cbox-icon, .cbox-cancel-icon, .pin-icon, .icons-container, .cancel-icon, .access-mark'
  pullRefreshState: PullRefreshState = 'idle'
  pullRefreshDistance = 0
  private readonly pullRefreshThreshold = 118
  private readonly pullRefreshMaxDistance = 84
  private pullRefreshStartX = 0
  private pullRefreshStartY = 0
  private pullRefreshTracking = false
  private pullRefreshActive = false
  private pullRefreshSettleTimer?: number
  private pullRefreshStartListener?: (event: TouchEvent) => void
  private pullRefreshMoveListener?: (event: TouchEvent) => void
  private pullRefreshEndListener?: (event: TouchEvent) => void
  private pullRefreshCancelListener?: (event: TouchEvent) => void

  touchDragNote: NoteI | null = null
  private touchDragEl?: HTMLDivElement
  private touchDragMovedFromOrigin = false
  private touchDragNotes?: NoteI[]

  onTouchStart(note: NoteI, event: TouchEvent) {
    this.onTouchCancel()
    const touch = event.touches[0]
    const target = event.target as HTMLElement
    const control = target.closest(this.noteTouchControl)
    // Photo tiles and link preview surfaces are note content: a hold should
    // select/pick up the note. Actual controls (including link actions) keep
    // their own gestures. Code blocks reserve their entire surface below.
    // A quick photo tap still opens the full image note.
    if (!touch || event.touches.length !== 1 || (control && !control.classList?.contains('preview-image-tile'))) return
    this.longPressStartX = touch?.clientX ?? 0
    this.longPressStartY = touch?.clientY ?? 0
    this.longPressFired = false
    this.touchStartedAt = Date.now()
    this.touchMoved = false
    const noteEl = (event.currentTarget as HTMLDivElement) || ((event.target as HTMLElement).closest('.note-container') as HTMLDivElement)
    // Code reserves horizontal movement for scrolling, but a stationary hold
    // still uses the same selection/reordering path as the rest of the card.
    this.codeTouchTracking = !!target.closest('.body-code, pre.kept-code')
    // Leave screen-edge navigation to the OS. Touch events are the sole entry
    // point: mouse drags and trackpad wheel events never start an archive.
    if (!this.codeTouchTracking && !target.closest('app-link-preview, app-note-preview-images') && this.canSwipeArchive(note) && touch.clientX > 32 && touch.clientX < window.innerWidth - 32) {
      this.noteArchiveSwipe = { note, card: noteEl, identifier: touch.identifier,
        width: noteEl.getBoundingClientRect().width, startX: touch.clientX, startY: touch.clientY, offset: 0, horizontal: false }
      this.zone.runOutsideAngular(() => {
        document.addEventListener('touchmove', this.moveNoteArchiveSwipe, { passive: false })
        document.addEventListener('touchstart', this.cancelMultiTouchSwipe, { capture: true, passive: true })
        document.addEventListener('visibilitychange', this.cancelHiddenSwipe)
        window.addEventListener('blur', this.interruptNoteSwipe)
        window.addEventListener('resize', this.interruptNoteSwipe)
      })
    }
    this.longPressTimer = setTimeout(() => {
      this.cancelNoteArchiveSwipe()
      this.longPressFired = true
      this.codeTouchTracking = false
      this.beginTouchDrag(note, noteEl)
    }, 400)
  }

  onTouchMove(event: TouchEvent) {
    // While in drag mode, the document-level non-passive listener handles
    // movement so preventDefault() actually works (Angular binds (touchmove)
    // as passive).
    if (this.touchDragNote) return

    const touch = event.touches[0]
    if (!touch) return
    if (!this.longPressTimer && !this.touchStartedAt) return
    const dx = Math.abs(touch.clientX - this.longPressStartX)
    const dy = Math.abs(touch.clientY - this.longPressStartY)
    if (dx > 10 || dy > 10) {
      this.touchMoved = true
      if (this.longPressTimer) {
        clearTimeout(this.longPressTimer)
        this.longPressTimer = null
      }
    }
  }

  onTouchCancel() {
    this.cancelNoteArchiveSwipe()
    if (this.longPressTimer) {
      clearTimeout(this.longPressTimer)
      this.longPressTimer = null
    }
    if (this.touchDragNote) this.endTouchDrag(false)
    this.touchStartedAt = 0
    this.longPressFired = false
    this.touchMoved = false
    this.codeTouchTracking = false
  }

  onTouchEnd(noteEl: HTMLDivElement, note: NoteI, event: TouchEvent) {
    if (this.longPressTimer) {
      clearTimeout(this.longPressTimer)
      this.longPressTimer = null
    }

    if (this.codeTouchTracking) {
      this.codeTouchTracking = false
      if (this.touchMoved || Date.now() - this.touchStartedAt >= 350) {
        // Header/padding drags may not produce a browser scroll cancellation.
        // Suppress their synthetic click so a scroll attempt cannot open the editor.
        if (event.cancelable) event.preventDefault()
        this.touchStartedAt = 0
        this.suppressNextOpen = true
        setTimeout(() => { this.suppressNextOpen = false }, 350)
        return
      }
    }
    const swipe = this.noteArchiveSwipe
    if (swipe?.horizontal) {
      if (event.cancelable) event.preventDefault()
      const touch = Array.from(event.changedTouches).find(touch => touch.identifier === swipe.identifier)
      const offset = touch ? touch.clientX - swipe.startX : swipe.offset
      const vertical = touch ? Math.abs(touch.clientY - swipe.startY) : 0
      // The move already claimed this gesture. Some WebViews send a
      // non-cancelable touchend after scrolling has been prevented.
      const archive = event.touches.length === 0 && swipe.card.isConnected &&
        swipe.note.id === note.id && this.canSwipeArchive(note) &&
        Math.abs(offset) >= this.swipeArchiveThreshold(swipe.width) && Math.abs(offset) > vertical * 1.5
      this.detachNoteArchiveSwipe()
      this.touchStartedAt = 0
      this.touchMoved = true
      this.suppressNextOpen = true
      setTimeout(() => { this.suppressNextOpen = false }, 350)
      if (archive) {
        this.pendingSwipeArchives.add(note.id!)
        swipe.card.classList.add('note-swipe-leaving')
        swipe.card.style.setProperty('--note-swipe-offset', `${Math.sign(offset) * (swipe.width + 24)}px`)
        void this.zone.run(() => this.toggleArchive(note.id!, false)).then(saved => {
          if (saved) this.clearNoteSwipeVisual(swipe)
          else this.cancelNoteArchiveSwipe(swipe)
        }).finally(() => this.pendingSwipeArchives.delete(note.id!))
      } else this.cancelNoteArchiveSwipe(swipe)
      return
    }
    this.cancelNoteArchiveSwipe()

    if (this.touchDragNote) {
      // The hold-pickup happened. Either we moved (reorder) or we didn't
      // (multi-select). endTouchDrag handles both branches.
      event.preventDefault()
      this.endTouchDrag(true)
      this.touchStartedAt = 0
      this.longPressFired = false
      return
    }

    const wasTap = !this.longPressFired && !this.touchMoved && (Date.now() - this.touchStartedAt) < 350
    this.touchStartedAt = 0
    this.longPressFired = false

    if (wasTap) {
      const target = event.target as HTMLElement
      if (target.closest('button, a, .reminder-chip, .reminder-picker, .check-icon, .cbox-icon, .cbox-cancel-icon, .pin-icon, .icons-container')) return
      event.preventDefault()
      this.openModal(noteEl, note)
      this.suppressNextOpen = true
      setTimeout(() => { this.suppressNextOpen = false }, 350)
    }
  }

  private canSwipeArchive(note: NoteI) {
    return !!note.id && !note.archived && !note.trashed && !this.destroyed &&
      !this.pendingSwipeArchives.has(note.id) && !this.Shared.selectedNoteIds.value.length &&
      !this.touchDragNote && this.pullRefreshState !== 'refreshing' &&
      this.modalContainer?.nativeElement?.style.display !== 'block' &&
      !document.querySelector('[data-is-tooltip-open="true"]') &&
      (this.auth.isLocal || (!!this.auth.currentUser && (!note.ownerUserId || note.ownerUserId === this.auth.currentUser.id)))
  }

  private swipeArchiveThreshold(width: number) { return Math.max(72, Math.min(140, width * 0.3)) }

  private moveNoteArchiveSwipe = (event: TouchEvent) => {
    const swipe = this.noteArchiveSwipe
    if (!swipe) return
    const touch = Array.from(event.touches).find(touch => touch.identifier === swipe.identifier)
    if (!touch || event.touches.length !== 1 || !swipe.card.isConnected || !this.canSwipeArchive(swipe.note)) {
      this.onTouchCancel(); return
    }
    const dx = touch.clientX - swipe.startX, dy = Math.abs(touch.clientY - swipe.startY)
    if (!swipe.horizontal) {
      if (Math.abs(dx) < 8 && dy < 8) return
      this.touchMoved = true
      clearTimeout(this.longPressTimer); this.longPressTimer = null
      if (Math.abs(dx) < 8 || Math.abs(dx) <= dy * 1.5 || !event.cancelable || this.pullRefreshActive) {
        this.cancelNoteArchiveSwipe(); return
      }
      swipe.horizontal = true
      this.resetPullRefresh()
      swipe.card.querySelector<HTMLElement>('.note-main')?.getAnimations().forEach(animation => animation.cancel())
      swipe.card.classList.add('note-swiping')
    }
    if (!event.cancelable || dy > Math.max(40, Math.abs(dx))) { this.onTouchCancel(); return }
    event.preventDefault()
    swipe.offset = dx
    swipe.card.style.setProperty('--note-swipe-offset', `${dx}px`)
    swipe.card.classList.toggle('note-swipe-right', dx > 0)
    swipe.card.classList.toggle('note-swipe-ready', Math.abs(dx) >= this.swipeArchiveThreshold(swipe.width))
  }

  private cancelMultiTouchSwipe = (event: TouchEvent) => {
    if (event.touches.length !== 1) { this.onTouchCancel(); this.resetPullRefresh() }
  }
  private cancelHiddenSwipe = () => { if (document.visibilityState === 'hidden') this.onTouchCancel() }
  private interruptNoteSwipe = () => this.onTouchCancel()

  private detachNoteArchiveSwipe() {
    this.noteArchiveSwipe = undefined
    document.removeEventListener('touchmove', this.moveNoteArchiveSwipe)
    document.removeEventListener('touchstart', this.cancelMultiTouchSwipe, true)
    document.removeEventListener('visibilitychange', this.cancelHiddenSwipe)
    window.removeEventListener('blur', this.interruptNoteSwipe)
    window.removeEventListener('resize', this.interruptNoteSwipe)
  }

  private clearNoteSwipeVisual(swipe: NoteArchiveSwipe) {
    swipe.card.classList.remove('note-swiping', 'note-swipe-right', 'note-swipe-ready', 'note-swipe-leaving')
    swipe.card.style.removeProperty('--note-swipe-offset')
  }

  private cancelNoteArchiveSwipe(swipe = this.noteArchiveSwipe) {
    if (!swipe) return
    if (swipe === this.noteArchiveSwipe) this.detachNoteArchiveSwipe()
    this.clearNoteSwipeVisual(swipe)
    if (swipe.horizontal && swipe.card.isConnected) {
      const surface = swipe.card.querySelector<HTMLElement>('.note-main')
      try {
        surface?.animate([{ transform: `translateX(${swipe.offset}px)` }, { transform: 'translateX(0)' }],
          { duration: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : 140, easing: 'ease-out' })
      } catch { /* A snap back is still functional without Web Animations. */ }
    }
  }

  private registerPullToRefresh() {
    this.pullRefreshStartListener = event => this.onPullRefreshTouchStart(event)
    this.pullRefreshMoveListener = event => this.onPullRefreshTouchMove(event)
    this.pullRefreshEndListener = () => this.onPullRefreshTouchEnd()
    this.pullRefreshCancelListener = () => this.settlePullRefresh()

    document.addEventListener('touchstart', this.pullRefreshStartListener, { passive: true })
    document.addEventListener('touchmove', this.pullRefreshMoveListener, { passive: false })
    document.addEventListener('touchend', this.pullRefreshEndListener, { passive: true })
    document.addEventListener('touchcancel', this.pullRefreshCancelListener, { passive: true })
  }

  private unregisterPullToRefresh() {
    if (this.pullRefreshStartListener) document.removeEventListener('touchstart', this.pullRefreshStartListener)
    if (this.pullRefreshMoveListener) document.removeEventListener('touchmove', this.pullRefreshMoveListener)
    if (this.pullRefreshEndListener) document.removeEventListener('touchend', this.pullRefreshEndListener)
    if (this.pullRefreshCancelListener) document.removeEventListener('touchcancel', this.pullRefreshCancelListener)
    this.pullRefreshStartListener = undefined
    this.pullRefreshMoveListener = undefined
    this.pullRefreshEndListener = undefined
    this.pullRefreshCancelListener = undefined
    this.clearPullRefreshSettleTimer()
  }

  private onPullRefreshTouchStart(event: TouchEvent) {
    if (!this.canStartPullRefresh(event)) return
    const touch = event.touches[0]
    if (!touch) return
    this.clearPullRefreshSettleTimer()
    this.pullRefreshStartX = touch.clientX
    this.pullRefreshStartY = touch.clientY
    this.pullRefreshTracking = true
    this.pullRefreshActive = false
  }

  private onPullRefreshTouchMove(event: TouchEvent) {
    if (!this.pullRefreshTracking || this.pullRefreshState === 'refreshing') return
    const touch = event.touches[0]
    if (!touch) return

    const dx = Math.abs(touch.clientX - this.pullRefreshStartX)
    const dy = touch.clientY - this.pullRefreshStartY
    if (dy <= 0) {
      if (this.pullRefreshActive) {
        this.zone.run(() => {
          this.pullRefreshDistance = 0
          this.pullRefreshState = 'pulling'
        })
      } else {
        this.resetPullRefresh()
      }
      return
    }
    if (!this.pullRefreshActive && window.scrollY > 0) {
      this.resetPullRefresh()
      return
    }
    if (!this.pullRefreshActive && (dy < 18 || dy < dx * 1.4)) return

    this.pullRefreshActive = true
    if (event.cancelable) event.preventDefault()

    const distance = Math.min(this.pullRefreshMaxDistance, Math.round(dy * 0.55))
    const state: PullRefreshState = dy >= this.pullRefreshThreshold ? 'ready' : 'pulling'
    this.zone.run(() => {
      this.pullRefreshDistance = distance
      this.pullRefreshState = state
    })
  }

  private onPullRefreshTouchEnd() {
    if (!this.pullRefreshTracking) return
    const shouldRefresh = this.pullRefreshActive && this.pullRefreshState === 'ready'
    this.pullRefreshTracking = false
    this.pullRefreshActive = false
    if (shouldRefresh) {
      this.refreshFromPullGesture()
    } else if (this.pullRefreshState !== 'refreshing') {
      this.settlePullRefresh()
    }
  }

  private canStartPullRefresh(event: TouchEvent) {
    if (!this.isMobilePullRefreshView()) return false
    if (this.pullRefreshState === 'refreshing') return false
    if (event.touches.length !== 1) return false
    if (window.scrollY > 0) return false
    if (this.modalContainer?.nativeElement?.style.display === 'block') return false
    if (this.Shared.selectedNoteIds.value.length) return false
    if (this.touchDragNote) return false

    const target = event.target as HTMLElement | null
    if (!target) return false
    // Drawer scrolling bubbles to these document-level touch listeners too.
    if (target.closest('app-sidenav, .main-sidebar, .sidebar-backdrop')) return false
    return !target.closest('input, textarea, select, button, a, [contenteditable="true"], .reminder-date-dialog, .modal-container, .profile-menu, .filters-dropdown, .body-code, pre.kept-code')
  }

  private isMobilePullRefreshView() {
    return this.nativePhoneLayout || window.matchMedia('(max-width: 767px)').matches
  }

  private resetPullRefresh() {
    this.clearPullRefreshSettleTimer()
    this.pullRefreshTracking = false
    this.pullRefreshActive = false
    this.zone.run(() => {
      this.pullRefreshDistance = 0
      this.pullRefreshState = 'idle'
    })
  }

  private settlePullRefresh() {
    this.clearPullRefreshSettleTimer()
    this.pullRefreshTracking = false
    this.pullRefreshActive = false
    this.zone.run(() => {
      this.pullRefreshDistance = 0
      if (this.pullRefreshState !== 'idle') this.pullRefreshState = 'pulling'
    })
    this.pullRefreshSettleTimer = window.setTimeout(() => this.resetPullRefresh(), 190)
  }

  private clearPullRefreshSettleTimer() {
    if (!this.pullRefreshSettleTimer) return
    window.clearTimeout(this.pullRefreshSettleTimer)
    this.pullRefreshSettleTimer = undefined
  }

  private async refreshFromPullGesture() {
    this.zone.run(() => {
      this.pullRefreshState = 'refreshing'
      this.pullRefreshDistance = 62
    })
    try {
      await this.Shared.refreshData()
      Snackbar.show({ pos: 'bottom-left', text: uiText('notes.notes_refreshed'), duration: 2200 })
    } catch (error) {
      console.error(error)
      Snackbar.show({ pos: 'bottom-left', text: uiText('notes.could_not_refresh_notes'), duration: 3000 })
    } finally {
      setTimeout(() => this.settlePullRefresh(), 350)
    }
  }

  // ---- Touch drag-and-drop ------------------------------------------

  private touchDragMoveListener?: (e: TouchEvent) => void
  // Position of the card at pickup, in viewport coordinates. The ghost
  // (visual clone) is placed here and follows the finger by an offset
  // computed from this anchor — never from a position masonry can mutate.
  private touchDragPickupRect?: DOMRect
  private touchDragGhost?: HTMLElement

  private beginTouchDrag(note: NoteI, target: HTMLDivElement | null) {
    if (!target || !this.canReorderNote(note)) return
    this.touchDragNote = note
    this.touchDragEl = target
    this.touchDragMovedFromOrigin = false
    this.touchDragNotes = note.pinned ? this.Shared.note.pinned : this.Shared.note.unpinned
    this.draggedNoteId = note.id
    this.noteOrderChanged = false
    this.beginBinderDrop(note)
    this.touchDragLastX = this.longPressStartX
    this.touchDragLastY = this.longPressStartY

    // Snapshot the card's screen rect at pickup. Use this as the anchor for
    // the ghost — masonry's per-card transforms can't move it once it's a
    // position:fixed clone outside the masonry container.
    const rect = target.getBoundingClientRect()
    this.touchDragPickupRect = rect

    // Keep the original card visible but dimmed so the user can still see
    // where the card "lives" while the ghost rides on top. The slot moves
    // with masonry as we reorder, giving a clear visual of the drop target.
    target.style.opacity = '0.35'
    target.style.pointerEvents = 'none'

    // Build a ghost: a clone that's position:fixed at the pickup rect.
    // The .touch-dragging-ghost class hard-disables transitions on the
    // clone so finger-tracking is 1:1 (no bell-curve lag from the cloned
    // .note-container's `transition: all 0.3s`). The pickup "pop"
    // animation is driven by the Web Animations API on a wrapper element
    // around the ghost — that way the pop animates scale + box-shadow
    // independently while the wrapper's children (the actual ghost
    // transform we write per touchmove) stay 1:1.
    const ghost = target.cloneNode(true) as HTMLElement
    ghost.removeAttribute('data-note-id')
    ghost.style.position = 'fixed'
    ghost.style.left = `${rect.left}px`
    ghost.style.top = `${rect.top}px`
    ghost.style.width = `${rect.width}px`
    ghost.style.margin = '0'
    ghost.style.transformOrigin = 'center center'
    ghost.style.boxShadow = '0 8px 24px rgba(0,0,0,0.35)'
    ghost.style.zIndex = '99999'
    ghost.style.pointerEvents = 'none'
    ghost.style.willChange = 'transform'
    ghost.style.transform = 'scale(1.04)'
    ghost.classList.add('touch-dragging-ghost')
    document.body.appendChild(ghost)
    this.touchDragGhost = ghost

    // Pickup pop via Web Animations API on box-shadow only. We can't
    // animate `transform` here — every touchmove writes a new inline
    // transform for finger tracking, and a WAAPI transform animation
    // would override those writes for its 180ms lifetime, freezing the
    // ghost in place at the start of the drag. Animating box-shadow
    // gives us the visual "lift" feel without conflicting; combined with
    // the haptic vibration above, the pickup reads as instantly tactile.
    try {
      ghost.animate(
        [
          { boxShadow: '0 0 0 rgba(0,0,0,0)' },
          { boxShadow: '0 8px 24px rgba(0,0,0,0.35)' }
        ],
        { duration: 180, easing: 'cubic-bezier(0.34, 1.56, 0.64, 1)', fill: 'forwards' }
      )
    } catch { /* WAAPI not available — the inline box-shadow above still applies */ }

    // Tell iOS we own all touch interactions while drag is active — this
    // suppresses pan AND pinch-zoom system gestures inside the dragged
    // region. Without it, a stray second finger triggers iOS's zoom UI.
    document.documentElement.style.setProperty('touch-action', 'none')
    document.body.style.setProperty('touch-action', 'none')

    // Non-passive touchmove so preventDefault() blocks page scrolling and
    // pinch-zoom while a card is being dragged. Fast path: only update the
    // ghost transform here. Reorder hit-testing happens in a rAF loop so
    // we never block the scroll thread or fire 60+ reorders per second.
    this.touchDragMoveListener = (e: TouchEvent) => {
      if (!this.touchDragNote) return
      // Always prevent — even if a second finger is added, this stops iOS
      // from initiating its system pinch-zoom mid-drag.
      if (e.cancelable) e.preventDefault()
      const t = e.touches[0]
      if (!t) return
      this.touchDragLastX = t.clientX
      this.touchDragLastY = t.clientY
      this.fastUpdateGhost(t.clientX, t.clientY)
      const overSidebar = this.binderDrop.update(t.clientX, t.clientY)
      if (this.touchDragNote && !overSidebar) this.scheduleReorderTick()
    }
    document.addEventListener('touchmove', this.touchDragMoveListener, { passive: false })

    try { (navigator as any).vibrate?.(15) } catch {}
  }

  private touchDragLastX = 0
  private touchDragLastY = 0
  private touchDragReorderQueued = false
  // Cooldown after a reorder so masonry's FLIP animation can settle before
  // we test for the next swap. Without this, the just-reordered neighbour
  // sometimes sits under the finger and we oscillate it back.
  private touchDragReorderUntil = 0

  private fastUpdateGhost(x: number, y: number) {
    if (!this.touchDragGhost) return
    const offsetX = x - this.longPressStartX
    const offsetY = y - this.longPressStartY
    if (Math.abs(offsetX) > 6 || Math.abs(offsetY) > 6) {
      this.touchDragMovedFromOrigin = true
    }
    this.touchDragGhost.style.transform = `translate(${offsetX}px, ${offsetY}px) scale(1.04)`
  }

  private scheduleReorderTick() {
    if (this.touchDragReorderQueued) return
    this.touchDragReorderQueued = true
    requestAnimationFrame(() => {
      this.touchDragReorderQueued = false
      if (!this.touchDragNote) return
      if (Date.now() < this.touchDragReorderUntil) return
      this.checkReorder(this.touchDragLastX, this.touchDragLastY)
    })
  }

  private checkReorder(x: number, y: number) {
    if (!this.touchDragNote) return
    if (this.binderDrop.update(x, y)) return
    const pointEl = document.elementFromPoint(x, y) as HTMLElement | null
    const targetCard = pointEl?.closest('[data-note-id]') as HTMLElement | null
    if (!targetCard) return
    const targetId = Number(targetCard.dataset['noteId'])
    if (!targetId || targetId === this.touchDragNote.id) return

    const notes = this.touchDragNotes
    if (!notes) return
    const dragged = notes.find(n => n.id === this.touchDragNote!.id)
    const target = notes.find(n => n.id === targetId)
    if (!dragged || !target) return
    const from = notes.indexOf(dragged)
    const to = notes.indexOf(target)
    if (from < 0 || to < 0 || from === to) return

    notes.splice(from, 1)
    notes.splice(to, 0, dragged)
    if (notes === this.Shared.note.pinned) {
      this.Shared.note.pinned = [...notes]
      this.touchDragNotes = this.Shared.note.pinned
    } else {
      this.Shared.note.unpinned = [...notes]
      this.touchDragNotes = this.Shared.note.unpinned
    }
    this.Shared.note.all = [...this.Shared.note.pinned, ...this.Shared.note.unpinned]
    this.noteOrderChanged = true
    // Skip the FLIP animation during touch drag — Bricks repacks via the
    // signature-gated scheduleBuildMasonry on the next CD cycle, which is
    // cheap and visually clean. Running animateNoteRects every reorder
    // during a finger drag was the main source of jank.
    this.scheduleBuildMasonry(true)
    // Cooldown so we don't immediately re-swap before the layout settles.
    this.touchDragReorderUntil = Date.now() + 120
  }

  private endTouchDrag(committed: boolean) {
    const el = this.touchDragEl
    const note = this.touchDragNote
    const moved = this.touchDragMovedFromOrigin
    const notes = this.touchDragNotes
    const movedToBinder = committed && moved && this.binderDrop.dropAt(this.touchDragLastX, this.touchDragLastY)
    this.binderDrop.end()

    if (this.touchDragMoveListener) {
      document.removeEventListener('touchmove', this.touchDragMoveListener)
      this.touchDragMoveListener = undefined
    }

    // Re-enable normal page scrolling / pinch-zoom (the latter still gated
    // by main.ts's gesturestart handler).
    document.documentElement.style.removeProperty('touch-action')
    document.body.style.removeProperty('touch-action')

    if (this.touchDragGhost) {
      this.touchDragGhost.remove()
      this.touchDragGhost = undefined
    }

    if (el) {
      el.style.opacity = ''
      el.style.pointerEvents = ''
    }
    this.touchDragNote = null
    this.touchDragEl = undefined
    this.touchDragMovedFromOrigin = false
    this.touchDragNotes = undefined
    this.touchDragPickupRect = undefined

    if (!committed || !note) {
      this.draggedNoteId = undefined
      this.noteOrderChanged = false
      return
    }

    if (movedToBinder) {
      this.noteOrderChanged = false
    } else if (moved && notes) {
      this.persistNoteOrder(notes)
    } else {
      this.Shared.toggleNoteSelection(note.id!)
    }
    this.suppressNextOpen = true
    setTimeout(() => { this.suppressNextOpen = false }, 350)
    this.draggedNoteId = undefined
  }

  openModalForImage(clickedNote: HTMLDivElement, noteData: NoteI, event: Event) {
    event.preventDefault()
    event.stopPropagation()
    if (!noteData.id) return
    this.openModal(clickedNote, noteData, true)
  }

  async overviewImageInputChange(event: Event) {
    const input = event.target as HTMLInputElement
    let note = this.overviewImageNote
    this.overviewImageNote = null
    if (!note?.id || !input.files?.length) {
      input.value = ''
      return
    }
    const files = Array.from(input.files).filter(file => isNoteImageFile(file))
    input.value = ''
    if (!files.length) return
    const imageData = await Promise.all(files.map(file => this.fileToNoteImage(file, 'bottom')))
    if (note.isCardPreview) {
      const fullNote = await this.notesService.get(note.id).catch(() => note)
      if (!fullNote) return
      note = fullNote
    }
    note.images = [...(note.images || []), ...imageData]
    this.masonrySignatureToken++
    this.Shared.note.id = note.id!
    // Only the images change: a checklist note stays a checklist.
    await this.Shared.note.db.updateKey({ images: note.images })
    this.cd.detectChanges()
    this.scheduleBuildMasonry(true)
  }

  canReorderNote(note: NoteI) {
    return !!note.id && !note.trashed && !this.Shared.searchQuery
  }

  noteDragStart(note: NoteI, event: DragEvent) {
    if (this.noteArchiveSwipe?.horizontal) { event.preventDefault(); return }
    this.cancelNoteArchiveSwipe()
    if (!this.canReorderNote(note) || !note.id) {
      event.preventDefault()
      return
    }
    this.draggedNoteId = note.id
    this.noteOrderChanged = false
    this.beginBinderDrop(note)
    event.dataTransfer?.setData('text/plain', String(note.id))
    if (event.dataTransfer) event.dataTransfer.effectAllowed = 'move'
  }

  noteDragOver(targetNote: NoteI, notes: NoteI[], event: DragEvent) {
    if (!this.draggedNoteId) return this.dragOverImages(event)
    event.preventDefault()
    event.stopPropagation()
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'move'
    if (!targetNote.id || targetNote.id === this.draggedNoteId) return
    if ((event.currentTarget as HTMLElement).getAnimations().length > 0) return
    const draggedNote = notes.find(note => note.id === this.draggedNoteId)
    if (!draggedNote || draggedNote.pinned !== targetNote.pinned) return
    const from = notes.indexOf(draggedNote)
    const to = notes.indexOf(targetNote)
    if (from < 0 || to < 0 || from === to) return
    // Midpoint guard: only swap when the cursor crosses the half-line of the
    // target. Without this, dragover fires continuously and the array
    // oscillates back and forth between the two positions on every event,
    // which the FLIP animation amplifies into a visible glitch.
    const rect = (event.currentTarget as HTMLElement).getBoundingClientRect()
    const movingForward = from < to
    const crossedMidpoint = movingForward
      ? event.clientX > rect.left + rect.width / 2 || event.clientY > rect.top + rect.height / 2
      : event.clientX < rect.left + rect.width / 2 || event.clientY < rect.top + rect.height / 2
    if (!crossedMidpoint) return
    const previousRects = this.getNoteRects()
    notes.splice(from, 1)
    notes.splice(to, 0, draggedNote)
    if (notes === this.Shared.note.pinned) {
      this.Shared.note.pinned = [...notes]
    } else {
      this.Shared.note.unpinned = [...notes]
    }
    this.Shared.note.all = [...this.Shared.note.pinned, ...this.Shared.note.unpinned]
    this.noteOrderChanged = true
    this.scheduleBuildMasonry(true)
    this.animateNoteRects(previousRects, this.draggedNoteId)
  }

  noteDrop(_targetNote: NoteI, notes: NoteI[], event: DragEvent): void {
    if (!this.draggedNoteId) {
      this.dropImageOnNote(_targetNote, event)
      return
    }
    event.preventDefault()
    event.stopPropagation()
    this.persistNoteOrder(notes)
  }

  noteDragEnd(notes: NoteI[]) {
    if (this.draggedNoteId) {
      this.suppressNextOpen = true
      this.persistNoteOrder(notes)
    }
    this.draggedNoteId = undefined
    this.binderDrop.end()
    setTimeout(() => this.suppressNextOpen = false)
  }

  private persistNoteOrder(_notes: NoteI[]) {
    if (!this.noteOrderChanged) return
    this.noteOrderChanged = false
    this.Shared.note.db.reorder(this.loadedNoteOrderIds(),this.draggedNoteId)
  }

  private beginBinderDrop(note: NoteI) {
    this.binderDrop.end()
    if (note.ownerUserId && note.ownerUserId !== this.auth.currentUser?.id && this.auth.currentUser?.inheritSharedBinders !== false) return
    const originalOrder = new Map(this.loadedNoteOrderIds().map((id, index) => [id, index]))
    const restoreGridOrder = () => {
      const compare = (a: NoteI, b: NoteI) => (originalOrder.get(a.id!) ?? Infinity) - (originalOrder.get(b.id!) ?? Infinity)
      this.Shared.note.pinned = [...this.Shared.note.pinned].sort(compare)
      this.Shared.note.unpinned = [...this.Shared.note.unpinned].sort(compare)
      this.Shared.note.all = [...this.Shared.note.pinned, ...this.Shared.note.unpinned]
      this.scheduleBuildMasonry(true)
    }
    this.binderDrop.begin(name => {
      // A binder drop must not also save a grid reorder on native dragend.
      restoreGridOrder()
      this.noteOrderChanged = false
      this.draggedNoteId = undefined
      if ((note.binder || '') === name || !note.id) return
      void this.notesService.updateKey({ binder: name }, note.id).catch(() => {
        this.showMessage(uiText('notes.could_not_move_this_note_to_the_binder_please_try_again'))
      })
    }, () => {
      restoreGridOrder()
      if (this.touchDragNote) this.endTouchDrag(false)
      this.draggedNoteId = undefined
      this.noteOrderChanged = false
    })
  }

  private loadedNoteOrderIds() {
    return [...this.Shared.note.pinned, ...this.Shared.note.unpinned]
      .map(note => note.id)
      .filter((id): id is number => !!id)
  }

  private getNoteRects() {
    const rects = new Map<number, DOMRect>()
    document.querySelectorAll<HTMLElement>('[data-note-id]').forEach(el => {
      const id = Number(el.dataset['noteId'])
      if (id) rects.set(id, el.getBoundingClientRect())
    })
    return rects
  }

  private animateNoteRects(previousRects: Map<number, DOMRect>, draggedId: number) {
    // With reduced motion, the other cards go straight to their new places.
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return
    // Run after Angular CD + the masonry rAF have repositioned the cards.
    // bricks.js uses inline `transform: translate3d(...)` for layout, so we use
    // `composite: 'add'` to layer our delta on top of its position rather than
    // replace it (which would snap cards to 0,0 mid-animation).
    requestAnimationFrame(() => {
      document.querySelectorAll<HTMLElement>('[data-note-id]').forEach(el => {
        const id = Number(el.dataset['noteId'])
        if (!id || id === draggedId) return
        const previousRect = previousRects.get(id)
        if (!previousRect) return
        const nextRect = el.getBoundingClientRect()
        const deltaX = previousRect.left - nextRect.left
        const deltaY = previousRect.top - nextRect.top
        if (!deltaX && !deltaY) return
        el.animate(
          [
            { transform: `translate(${deltaX}px, ${deltaY}px)` },
            { transform: 'translate(0, 0)' }
          ],
          { duration: 220, easing: 'cubic-bezier(0.2, 0, 0, 1)', composite: 'add' }
        )
      })
    })
  }

  dragOverImages(event: DragEvent) {
    if (!event.dataTransfer) return
    event.preventDefault()
    event.dataTransfer.dropEffect = 'copy'
  }

  async dropImageOnNote(note: NoteI, event: DragEvent) {
    if (!event.dataTransfer?.files?.length || !note.id) return
    event.preventDefault()
    event.stopPropagation()
    const files = Array.from(event.dataTransfer.files).filter(file => isNoteImageFile(file))
    if (!files.length) return
    // A locked note's images are encrypted in the editor; don't upload them in the clear.
    if (this.noteLock.isLocked(note)) return this.showMessage(uiText('note_lock.open_the_note_to_add_images'))
    const imageData = await Promise.all(files.map(file => this.fileToNoteImage(file, 'bottom')))
    if (note.isCardPreview && note.id) note = await this.notesService.get(note.id).catch(() => note)
    note.images = [...(note.images || []), ...imageData]
    this.masonrySignatureToken++
    this.Shared.note.id = note.id!
    // Only the images change: a checklist note stays a checklist.
    await this.Shared.note.db.updateKey({ images: note.images })
    this.cd.detectChanges()
    this.scheduleBuildMasonry(true)
  }

  private fileToNoteImage(file: File, placement: NoteImageI['placement']): Promise<NoteImageI> {
    return this.Shared.note.db.uploadImage(file).then(uploaded => ({
      id: `${Date.now()}-${Math.random().toString(16).slice(2)}`,
      dataUrl: this.auth.authenticatedImageUrl(uploaded.url),
      name: uploaded.name || file.name,
      placement
    }))
  }

  private fileToInlineImageHtml(file: File): Promise<string> {
    return this.Shared.note.db.uploadImage(file).then(uploaded => this.inlineImageHtml(this.auth.authenticatedImageUrl(uploaded.url), uploaded.name || file.name))
  }

  private inlineImageHtml(dataUrl: string, name: string) {
    const safeName = name.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;')
    return `<div class="inline-note-image-wrap" contenteditable="false"><img class="inline-note-image" src="${dataUrl}" alt="${safeName}"></div><div><br></div>`
  }

  //? labels -------------------------------------------------------------

  removeLabel(note: NoteI, label: LabelI) {
    this.Shared.note.id = note.id!
    label.added = !label.added
    this.Shared.note.db.updateKey({ labels: note.labels })
  }
  //? tooltip  -----------------------------------------------------------

  Ttbutton?: HTMLDivElement // used in moreMenu.openLabelMenu
  openTooltip(button: HTMLDivElement, tooltipEl: HTMLDivElement, note: NoteI) {
    this.activeNote = note
    this.Shared.note.id = note.id!
    this.Ttbutton = button
    this.Shared.createTooltip(button, tooltipEl)
  }

  moreMenu(tooltipEl: HTMLDivElement) {
    let actions = {
      trash: (note: NoteI) => {
        if (note.ownerUserId && note.ownerUserId !== this.auth.currentUser?.id && !note.sharedBinder) {
          const ownerName = note.ownerDisplayName || note.ownerUsername || 'the owner'
          const ok = confirm(uiText('input.this_note_belongs_to_value0_so_you_can_t_delete_it_only_the_', { value0: (ownerName) }))
          if (!ok) return
          const userId = this.auth.currentUser?.id
          this.notesService.delete(note.id!)
          this.Shared.snackBar({ action: 'left shared note', opposite: 'rejoined' }, { rejoin: true, userId } as any, note.id!)
        } else {
          this.Shared.note.db.trash()
        }
      },
      clone: () => {
        this.Shared.note.db.clone()
      },
      lock: async () => {
        if (this.canManageActiveNoteLock()) await this.lockNote(this.activeNote!)
      },
      changeLock: async () => {
        if (!this.canManageActiveNoteLock()) return
        const note = this.activeNote!
        const full = await this.fullNoteForLock(note)
        if (!full) return this.showMessage(uiText('note_lock.open_the_note_to_lock_it'))
        const change = await this.runLockChange(() => this.encryptedFiles.changePasscode(full))
        if (!change) return
        Object.assign(note, change.fields)
        this.noteLock.markUnlocked(note)
      },
      removeLock: async () => {
        if (this.canManageActiveNoteLock()) await this.removeNoteLock(this.activeNote!)
      },
      relock: () => {
        if (!this.activeNote?.locked) return
        this.noteLock.clearUnlocked(this.activeNote)
        this.scheduleBuildMasonry(true)
      },
      openLabelMenu: (tooltipEl: HTMLDivElement) => {
        this.labels = this.Shared.label.list.map(label => ({ ...label, added: false }))
        this.labelMenuError = ''
        this.Shared.createTooltip(this.Ttbutton!, tooltipEl)
        this.Shared.note.db.get().then(note => {
          note.labels.forEach(noteLabel => {
            let label = this.labels.find(x => x.name === noteLabel.name)
            if (label) label.added = noteLabel.added === true
          })
        })
      },
      openBinderMenu: (tooltipEl: HTMLDivElement, labelTooltipEl?: HTMLDivElement) => {
        if (labelTooltipEl) this.Shared.closeTooltip(labelTooltipEl)
        this.binderName = this.activeNote?.binder || ''
        this.binderMenuError = ''
        this.Shared.createTooltip(this.Ttbutton!, tooltipEl)
      }
    }
    this.Shared.closeTooltip(tooltipEl)
    return actions
  }

  sharedOrganizationHint(kind: 'labels' | 'binders') {
    const note = this.activeNote;
    if (!note?.ownerUserId || note.ownerUserId === this.auth.currentUser?.id) return '';
    return this.inheritsSharedOrganization(kind) ? (uiText(kind === 'binders' ? 'organization.inherit_binder' : 'organization.inherit_labels')) : (uiText('input.only_changes_your_organization'));
  }

  inheritsSharedOrganization(kind: 'labels' | 'binders') {
    const note = this.activeNote;
    return !!note?.ownerUserId && note.ownerUserId !== this.auth.currentUser?.id &&
      (kind === 'labels' ? this.auth.currentUser?.inheritSharedLabels !== false : this.auth.currentUser?.inheritSharedBinders !== false);
  }

  // Give the editor a decrypted copy; opening a legacy lock never upgrades
  // its storage format. Only explicit lock/passcode changes enable encryption.
  private async openLockedNote(note: NoteI): Promise<NoteI> {
    const owned = this.auth.isLocal || !note.ownerUserId || note.ownerUserId === this.auth.currentUser?.id
    if (this.noteLock.isEncrypted(note)) {
      if (owned) await this.encryptedFiles.finishMigration(note).catch(error => console.warn('Could not finish encrypting this note’s files.', error))
      await this.encryptedFiles.prepare(note)
    }
    return this.noteLock.withPlaintext(note)
  }

  private async runLockChange(change: () => Promise<LockChange | null>): Promise<LockChange | null> {
    try {
      return await change()
    } catch (error) {
      console.warn('Could not change this note’s lock.', error)
      this.showMessage(error instanceof Error && error.message ? error.message : uiText('note_lock.could_not_encrypt_this_note'))
      return null
    }
  }

  // Both return whether the lock changed.
  private async lockNote(note: NoteI, several?: SharedPasscode) {
    const full = await this.fullNoteForLock(note)
    if (!full) { this.showMessage(uiText('note_lock.open_the_note_to_lock_it')); return false }
    const change = await this.runLockChange(() => this.encryptedFiles.lock(full, undefined, several))
    if (!change) return false
    Object.assign(note, change.fields)
    this.noteLock.markUnlocked(note)
    return true
  }

  private async removeNoteLock(note: NoteI, several?: SharedPasscode) {
    const full = await this.fullNoteForLock(note)
    if (!full) { this.showMessage(uiText('note_lock.open_the_note_to_lock_it')); return false }
    const change = await this.runLockChange(() => this.encryptedFiles.removeLock(full, several))
    if (!change) return false
    // The decrypted content belongs in the editor, not on the card object.
    const { noteBody, checkBoxes, images, ...lockFields } = change.fields
    Object.assign(note, lockFields)
    return true
  }

  // The selection menu's lock actions. Stops when a passcode is cancelled or
  // wrong, or a change fails, leaving the notes still to do selected.
  private changingSelectedLocks = false
  private async changeSelectedLocks(change: 'lock' | 'relock' | 'removeLock') {
    if (this.changingSelectedLocks) return
    const notes = this.Shared.note.all.filter(note => this.Shared.isNoteSelected(note.id) &&
      (!note.ownerUserId || note.ownerUserId === this.auth.currentUser?.id) && !!note.locked === (change !== 'lock'))
    this.changingSelectedLocks = true
    try {
      const several: SharedPasscode = {}
      for (const note of notes) {
        if (change === 'relock') this.noteLock.clearUnlocked(note)
        else {
          if (notes.length > 1) several.title = this.htmlPlainText(note.noteTitle)
          if (!await (change === 'lock' ? this.lockNote(note, several) : this.removeNoteLock(note, several))) return
        }
        this.Shared.selectedNoteIds.next(this.Shared.selectedNoteIds.value.filter(id => id !== note.id))
      }
      // Any left are notes this didn't apply to, such as ones already locked.
      this.Shared.clearNoteSelection()
    } finally {
      this.changingSelectedLocks = false
      this.scheduleBuildMasonry(true)
    }
  }

  // Lock changes seal the note's content, so they need the complete note
  // rather than the card's truncated preview.
  private async fullNoteForLock(note: NoteI): Promise<NoteI | null> {
    if (!note.isCardPreview) return note
    return await this.notesService.get(note.id!, { merge: false }).catch(() => null)
  }

  canManageActiveNoteLock() {
    return !!(this.activeNote?.id && (!this.activeNote.ownerUserId || this.activeNote.ownerUserId === this.auth.currentUser?.id))
  }

  get appearanceNote() {
    return (this.notesService.notesList$.value || []).find(note => note.id === this.activeNote?.id) || this.activeNote;
  }
  noteHighlight(note: NoteI) { return noteAppearance(note.bgColor, document.body.classList.contains('light-theme'), this.hasRealBgImage(note.bgImage)).highlight; }
  noteBackground(note: NoteI) { return this.hasRealBgImage(note.bgImage) ? note.bgImage : notePatternImage(note.pattern, note.bgColor, document.body.classList.contains('light-theme')); }
  noteFill(note: NoteI) { return noteIllustrationBase(note.bgImage) || note.bgColor; }

  colorMenu = {
    pattern: (id: string | null) => this.Shared.note.db.updateKey({ pattern: validNotePattern(id), ...(id ? { bgImage: '' } : {}) }),
    bgColor: (data: bgColors) => {
      this.Shared.note.db.updateKey({ bgColor: data })
    },
    bgImage: (data: bgImages) => {
      this.Shared.note.db.updateKey({ bgImage: this.normalizeBgImage(data), ...(data ? { pattern: null } : {}) })
    }
  }

  labelMenu(label: LabelI) {
    if (this.inheritsSharedOrganization('labels')) return
    label.added = !label.added
    this.Shared.note.db.updateKey({ labels: this.selectedLabelsForSave() })
  }

  async addLabelFromMenu(input: HTMLInputElement) {
    if (this.inheritsSharedOrganization('labels')) return
    const name = input.value.trim()
    if (!name) return

    const existing = this.labels.find(label => label.name.toLowerCase() === name.toLowerCase())
    if (existing) {
      existing.added = true
      input.value = ''
      this.labelMenuError = ''
      this.Shared.note.db.updateKey({ labels: this.selectedLabelsForSave() })
      return
    }

    try {
      const id = await this.Shared.label.db.add({ name })
      this.labels = [{ id, name, added: true }, ...this.labels]
      input.value = ''
      this.labelMenuError = ''
      this.Shared.note.db.updateKey({ labels: this.selectedLabelsForSave() })
    } catch (error: any) {
      const matchingLabel = this.Shared.label.list.find(label => label.name.toLowerCase() === name.toLowerCase())
      if (matchingLabel) {
        this.labels = [{ ...matchingLabel, added: true }, ...this.labels]
        input.value = ''
        this.labelMenuError = ''
        this.Shared.note.db.updateKey({ labels: this.selectedLabelsForSave() })
        return
      }
      this.labelMenuError = error?.status === 409 ? (uiText('labels.label_already_exists')) : (uiText('labels.could_not_create_label'))
    }
  }

  private selectedLabelsForSave() {
    return this.labels
      .filter(label => label.added === true)
      .map(label => ({ id: label.id, name: label.name, added: true }))
  }

  async addBinderFromMenu(input: HTMLInputElement) {
    if (this.inheritsSharedOrganization('binders')) return
    const name = input.value.trim()
    if (!name || !this.activeNote?.id) return
    const existing = this.Shared.binder.list.find(binder => binder.name.toLowerCase() === name.toLowerCase())
    try {
      if (!existing) await this.Shared.binder.db.add(name)
      this.binderName = existing?.name || name
      input.value = ''
      this.binderMenuError = ''
      await this.Shared.note.db.updateKey({ binder: this.binderName })
      this.activeNote.binder = this.binderName
    } catch {
      this.binderMenuError = uiText('binders.could_not_create_binder')
    }
  }

  async setSharedBinderFromMenu(binder: {id:number;name:string;ownerUserId?:number;ownerDisplayName?:string;ownerUsername?:string} | null,tooltipEl: HTMLDivElement) {
    if (!this.activeNote?.id) return;
    try {
      await this.notesService.moveBinder(this.activeNote.id,{binderId:binder?.id || null,binder:binder?.name || '',sharedBinder:binder ? {
        id:binder.id,name:binder.name,ownerUserId:binder.ownerUserId!,ownerDisplayName:binder.ownerDisplayName || '',ownerUsername:binder.ownerUsername || ''
      } : undefined});
      this.Shared.closeTooltip(tooltipEl);
    } catch { this.binderMenuError=uiText('binder_sharing.move_failed'); }
  }

  async setBinderFromMenu(name: string, tooltipEl?: HTMLDivElement) {
    if (this.inheritsSharedOrganization('binders')) return
    if (!this.activeNote?.id) return
    this.binderName = String(name || '').trim()
    await this.Shared.note.db.updateKey({ binder: this.binderName })
    this.activeNote.binder = this.binderName
    if (tooltipEl) this.Shared.closeTooltip(tooltipEl)
  }

  async openCollaboratorMenu(button: HTMLDivElement, tooltipEl: HTMLDivElement, note: NoteI) {
    this.Shared.note.id = note.id!
    this.Ttbutton = button
    this.collaboratorNote = note
    this.collaboratorError = ''
    this.accessSheetUserId = null
    this.collaboratorLoading = true
    this.collaboratorUsers = []
    this.setCollaboratorSelection(note.collaborators || [])
    this.Shared.createTooltip(button, tooltipEl)

    try {
      this.collaboratorUsers = await this.Shared.note.db.listShareUsers()
      if (this.canManageCollaborators()) {
        const collaborators = await this.notesService.getCollaborators(note.id!)
        this.setCollaboratorSelection(collaborators)
      }
    } catch (error: any) {
      this.collaboratorError = error?.error?.error || 'Could not load sharing options.'
    } finally { this.collaboratorLoading = false }
  }

  canManageCollaborators() {
    return !!this.collaboratorNote?.id && this.collaboratorNote.ownerUserId === this.auth.currentUser?.id
  }

  isNoteOwner(userId: number) {
    return !!this.collaboratorNote?.ownerUserId && this.collaboratorNote.ownerUserId === userId
  }

  private setCollaboratorSelection(users: ShareUserI[]) {
    this.collaboratorSources = users;
    this.selectedCollaboratorIds = users.filter(user => user.directShare !== false).map(user => user.id);
    this.viewOnlyCollaboratorIds = viewOnlyIdsOf(users);
  }

  // Edit or View for someone the note is shared with (#138); see collaborator-access.ts.
  canSetCollaboratorAccess(userId: number) {
    if (!this.canManageCollaborators() || this.collaboratorLoading || this.isNoteOwner(userId)) return false
    if (this.isBinderViewer(userId)) return true
    return !this.binderForCollaborator(userId) && this.selectedCollaboratorIds.includes(userId)
  }

  collaboratorAccess(userId: number): CollaboratorAccess {
    if (this.isBinderViewer(userId)) return binderViewerAccess(this.selectedCollaboratorIds, this.viewOnlyCollaboratorIds, userId)
    return this.viewOnlyCollaboratorIds.includes(userId) ? 'view' : 'edit'
  }

  // View on the note's binder; this note can still let them edit (see collaborator-access.ts).
  isBinderViewer(userId: number) {
    return isBinderViewerUser(this.collaboratorSources.find(user => user.id === userId))
  }

  accessSheetUser() {
    return this.accessSheetUserId === null ? null : this.collaboratorUsers.find(user => user.id === this.accessSheetUserId) || null
  }

  collaboratorRowClick(userId: number, event: Event) {
    if (!this.usesAccessSheet() || !this.canSetCollaboratorAccess(userId)) return
    event.preventDefault()
    this.accessSheetUserId = userId
  }

  async setCollaboratorAccess(userId: number, access: CollaboratorAccess, event?: Event) {
    event?.preventDefault()
    event?.stopPropagation()
    this.accessSheetUserId = null
    if (!this.canSetCollaboratorAccess(userId) || this.collaboratorAccess(userId) === access) return
    const previousSelected = [...this.selectedCollaboratorIds]
    const previousViewOnly = [...this.viewOnlyCollaboratorIds]
    if (this.isBinderViewer(userId)) {
      const next = withBinderViewerAccess(previousSelected, previousViewOnly, userId, access)
      this.selectedCollaboratorIds = next.selectedIds
      this.viewOnlyCollaboratorIds = next.viewOnlyIds
    } else {
      this.viewOnlyCollaboratorIds = access === 'view' ? [...previousViewOnly, userId] : previousViewOnly.filter(id => id !== userId)
    }
    await this.saveCollaboratorChange(previousSelected, previousViewOnly)
  }

  async stopSharingCollaborator(userId: number) {
    this.accessSheetUserId = null
    if (this.selectedCollaboratorIds.includes(userId)) await this.toggleCollaborator(userId)
  }

  private async saveCollaboratorChange(previousSelectedIds: number[], previousViewOnlyIds: number[]) {
    const noteId = this.collaboratorNote?.id
    if (!noteId) return
    this.isSavingCollaborators = true
    this.collaboratorError = ''
    try {
      const collaborators = await this.notesService.updateCollaborators(noteId, this.selectedCollaboratorIds, this.viewOnlyCollaboratorIds)
      if (this.activeNote) this.activeNote.collaborators = collaborators
      if (this.collaboratorNote) this.collaboratorNote.collaborators = collaborators
      this.setCollaboratorSelection(collaborators)
    } catch (error: any) {
      this.selectedCollaboratorIds = previousSelectedIds
      this.viewOnlyCollaboratorIds = previousViewOnlyIds
      this.collaboratorError = error?.error?.error || 'Could not update collaborators.'
    } finally {
      this.isSavingCollaborators = false
    }
  }
  binderForCollaborator(userId: number) {
    return this.collaboratorSources.find(user => user.id === userId)?.sharedViaBinder;
  }

  isCollaboratorSelected(userId: number) {
    return this.selectedCollaboratorIds.includes(userId) || !!this.binderForCollaborator(userId)
  }

  async toggleCollaborator(userId: number) {
    if (!this.canManageCollaborators() || this.collaboratorLoading || this.isSavingCollaborators || this.binderForCollaborator(userId)) return
    const previousSelectedIds = [...this.selectedCollaboratorIds]
    const previousViewOnlyIds = [...this.viewOnlyCollaboratorIds]
    if (this.isCollaboratorSelected(userId)) {
      this.selectedCollaboratorIds = this.selectedCollaboratorIds.filter(id => id !== userId)
      this.viewOnlyCollaboratorIds = this.viewOnlyCollaboratorIds.filter(id => id !== userId)
    } else {
      // Newly shared people can edit; the owner switches them to View.
      this.selectedCollaboratorIds = [...this.selectedCollaboratorIds, userId]
    }
    await this.saveCollaboratorChange(previousSelectedIds, previousViewOnlyIds)
  }

  async saveCollaborators(tooltipEl: HTMLDivElement) {
    if (!this.canManageCollaborators() || this.collaboratorLoading) return
    this.isSavingCollaborators = true
    this.collaboratorError = ''
    try {
      const noteId = this.collaboratorNote?.id
      if (!noteId) return
      const collaborators = await this.notesService.updateCollaborators(noteId, this.selectedCollaboratorIds, this.viewOnlyCollaboratorIds)
      if (this.activeNote) this.activeNote.collaborators = collaborators
      if (this.collaboratorNote) this.collaboratorNote.collaborators = collaborators
      this.Shared.closeTooltip(tooltipEl)
    } catch (error: any) {
      this.collaboratorError = error?.error?.error || 'Could not save collaborators.'
    } finally {
      this.isSavingCollaborators = false
    }
  }

  // ? archive page

  async toggleArchive(noteId: number, archived: boolean) {
    // The server keeps archive state owner-only and ignores it from
    // collaborators, so say so instead of appearing to succeed.
    const note = this.Shared.note.all.find(item => item.id === noteId)
    if (note?.ownerUserId && this.auth.currentUser?.id && note.ownerUserId !== this.auth.currentUser.id) {
      this.showMessage(uiText('notes.only_the_owner_can_archive_this_note'))
      return false
    }
    this.Shared.note.id = noteId
    archived = !archived
    try {
      await this.notesService.updateKey({ archived, trashed: false }, noteId)
      const obj = archived ? { action: 'archived', opposite: 'unarchived' } : { action: 'unarchived', opposite: 'archived' }
      this.Shared.snackBar(obj, { archived: !archived }, noteId)
      return true
    } catch {
      this.showMessage(archived ? (uiText('notes.could_not_archive_this_note_please_try_again')) : (uiText('notes.could_not_unarchive_this_note_please_try_again')))
      return false
    }
  }

  // ? trash page

  removeSelectedNotes() {
    this.removeNotes(this.Shared.note.all.filter(note =>
      note.trashed && note.id && this.Shared.selectedNoteIds.value.includes(note.id)))
    this.Shared.clearNoteSelection()
  }

  removeNote(note: NoteI) {
    if (note.ownerUserId && note.ownerUserId !== this.auth.currentUser?.id) {
      this.Shared.snackBar({ action: 'Only the owner of this note can delete it forever.', opposite: '' }, {}, 0)
      return
    }
    this.removeNotes([note])
  }

  private removeNotes(notes: NoteI[]) {
    const pendingNotes = notes.filter(note => note.id && !this.pendingPermanentDeletes.has(note.id) &&
      (!note.ownerUserId || note.ownerUserId === this.auth.currentUser?.id)).map(note => ({
        note,
        allIndex: this.Shared.note.all.findIndex(n => n.id === note.id),
        pinnedIndex: this.Shared.note.pinned.findIndex(n => n.id === note.id),
        unpinnedIndex: this.Shared.note.unpinned.findIndex(n => n.id === note.id)
      }))
    if (!pendingNotes.length) return
    for (const pending of pendingNotes) {
      const noteId = pending.note.id!
      const timer = setTimeout(() => {
        this.pendingPermanentDeletes.delete(noteId)
        void this.finishPermanentDelete(noteId)
      }, 5000)
      this.pendingPermanentDeletes.set(noteId, { ...pending, timer })
      this.Shared.deletingNoteIds.add(noteId)
      this.removePendingDeletedNoteFromView(noteId)
    }
    Snackbar.show({
      pos: 'bottom-left',
      text: uiText('notes.note_deleted'),
      actionText: uiText('common.undo'),
      duration: 4200,
      onActionClick: () => {
        if (!pendingNotes.some(pending => this.pendingPermanentDeletes.has(pending.note.id!))) return
        for (const pending of pendingNotes) {
          const noteId = pending.note.id!
          const current = this.pendingPermanentDeletes.get(noteId)
          if (!current) continue
          clearTimeout(current.timer)
          this.pendingPermanentDeletes.delete(noteId)
          this.Shared.deletingNoteIds.delete(noteId)
          this.restorePendingDeletedNoteToView(current)
        }
        Snackbar.show({
          pos: 'bottom-left',
          text: uiText('notes.note_restored'),
          duration: 3000,
        })
      }
    })
  }

  private async finishPermanentDelete(noteId: number) {
    try {
      await this.notesService.delete(noteId)
      this.Shared.deletingNoteIds.delete(noteId)
    } catch (error) {
      // Not deleted after all, so show it again.
      console.error(error)
      this.Shared.deletingNoteIds.delete(noteId)
      await this.notesService.load().catch(console.error)
    }
  }

  private removePendingDeletedNoteFromView(noteId: number) {
    this.Shared.note.all = this.Shared.note.all.filter(n => n.id !== noteId)
    this.Shared.note.pinned = this.Shared.note.pinned.filter(n => n.id !== noteId)
    this.Shared.note.unpinned = this.Shared.note.unpinned.filter(n => n.id !== noteId)
    this.masonrySignatureToken++
    this.cd.detectChanges()
    this.scheduleBuildMasonry(true)
  }

  private restorePendingDeletedNoteToView(pending: { note: NoteI; allIndex: number; pinnedIndex: number; unpinnedIndex: number }) {
    this.Shared.note.all = this.insertNoteAt(this.Shared.note.all, pending.note, pending.allIndex)
    if (pending.note.pinned) {
      this.Shared.note.pinned = this.insertNoteAt(this.Shared.note.pinned, pending.note, pending.pinnedIndex)
    } else {
      this.Shared.note.unpinned = this.insertNoteAt(this.Shared.note.unpinned, pending.note, pending.unpinnedIndex)
    }
    this.masonrySignatureToken++
    this.cd.detectChanges()
    this.scheduleBuildMasonry(true)
  }

  private insertNoteAt(notes: NoteI[], note: NoteI, index: number) {
    const next = notes.filter(n => n.id !== note.id)
    const safeIndex = index >= 0 ? Math.min(index, next.length) : next.length
    next.splice(safeIndex, 0, note)
    return next
  }

  restoreNote(noteId: number) {
    this.Shared.note.id = noteId
    this.Shared.note.db.updateKey({ trashed: false, archived: false })
    this.Shared.snackBar({ action: 'restored', opposite: 'trashed' }, { trashed: true }, noteId)
  }
  // ? reminder picker -----------------------------------------------

  getActiveReminderForNote(noteId: number) {
    const reminders = this.reminderService.reminders$.value
    if (!this.reminderLookupCache || this.reminderLookupCache.reminders !== reminders) {
      const activeByNoteId = new Map<number, any>()
      const firedByNoteId = new Map<number, any>()
      reminders.forEach(reminder => {
        if (!reminder.noteId) return
        if (reminder.status === 'pending') activeByNoteId.set(reminder.noteId, reminder)
        else if (reminder.status === 'fired') firedByNoteId.set(reminder.noteId, reminder)
      })
      this.reminderLookupCache = { reminders, activeByNoteId, firedByNoteId }
    }
    return this.reminderLookupCache.activeByNoteId.get(noteId)
  }

  getPastReminderForNote(noteId: number) {
    if (!this.preferences.value.showPastReminders) return undefined
    this.getActiveReminderForNote(noteId)
    return this.reminderLookupCache?.firedByNoteId.get(noteId)
  }

  getDisplayedReminderForNote(noteId: number) {
    return this.getActiveReminderForNote(noteId) || this.getPastReminderForNote(noteId)
  }

  toggleReminderPicker(note: NoteI, event: Event) {
    event.stopPropagation()

    // iOS Safari requires Notification.requestPermission() to be called
    // synchronously inside a user gesture. Fire it on this tap — same
    // gesture window in which the overlaid <input type="date"> beneath us
    // will trigger the system date picker.
    this.promptForNotificationPermission()

    // If the note already has a reminder, toggle the inline "Remove reminder"
    // panel. When no reminder exists, the transparent date input overlaid
    // on the alarm icon receives the same tap and the OS opens its native
    // date picker — see noteTemplate in notes.component.html.
    if (this.getDisplayedReminderForNote(note.id!)) {
      if (this.activePickerNoteId === note.id) {
        this.closeReminderPicker()
      } else {
        this.reschedulingPastReminderNoteId = null
        this.activePickerNoteId = note.id!
        document.removeEventListener('mousedown', this.pickerOutsideHandler)
        setTimeout(() => document.addEventListener('mousedown', this.pickerOutsideHandler), 0)
      }
    } else {
      this.pendingPickerNote = note
      this.activePickerNoteId = note.id!
      this.customDate = ''
      this.customTime = ''
      this.calendarMonth = this.startOfMonth(new Date())
      this.resetReminderRepeatState()
      this.destroyTimePicker()
      document.removeEventListener('mousedown', this.pickerOutsideHandler)
      setTimeout(() => document.addEventListener('mousedown', this.pickerOutsideHandler), 0)
    }
  }

  // A browser can't choose a place, so it can't change one either.
  canEditReminder(reminder: { locationName?: string | null }) {
    return !reminder.locationName || this.keptPlugins.supportsNativeLocationReminders
  }

  async editReminderForNote(note: NoteI, card: HTMLDivElement, event: Event) {
    const reminder = this.getActiveReminderForNote(note.id!)
    if (!reminder) return
    if (reminder.locationName) {
      // Places are chosen in the note itself.
      event.stopPropagation()
      this.closeReminderPicker()
      this.editReminderOnModal = true
      if (!await this.openModal(card, note)) this.editReminderOnModal = false
      return
    }
    this.reschedulePastReminderForNote(note, event)
    this.editingReminder = true
    const draft = reminderDraft(reminder)
    this.customDate = draft.date < this.todayDateInput() ? '' : draft.date
    this.customTime = draft.time
    this.calendarMonth = this.startOfMonth(this.customDate ? new Date(reminder.dueAtUtc) : new Date())
    this.reminderRepeatType = draft.repeatType
    this.reminderRepeatCustomDays = draft.repeatDays
    this.reminderMoveToTopOnTrigger = draft.moveToTop
  }

  reschedulePastReminderForNote(note: NoteI, event: Event) {
    event.stopPropagation()
    this.reschedulingPastReminderNoteId = note.id!
    this.pendingPickerNote = note
    this.activePickerNoteId = note.id!
    this.customDate = ''
    this.customTime = ''
    this.calendarMonth = this.startOfMonth(new Date())
    this.resetReminderRepeatState()
    this.destroyTimePicker()
  }

  openReminderForSelectedNote() {
    const selectedIds = this.Shared.selectedNoteIds.value
    if (selectedIds.length !== 1) return
    const note = this.Shared.note.all.find(candidate => candidate.id === selectedIds[0])
    if (!note || note.trashed) return
    this.toggleReminderPicker(note, {
      stopPropagation() {}
    } as Event)
  }

  // Per-note pending date confirmation. After the user picks a date on
  // the overlaid date input, we surface an inline pill with the chosen
  // date + a "Pick time" button. The user explicitly confirms — this
  // avoids iOS Safari auto-committing the wheel's default value when the
  // user just dismisses the picker.
  pendingNoteDateConfirm: { note: NoteI; date: string; dateInput: HTMLInputElement } | null = null

  onNoteAlarmDateChange(note: NoteI, event: Event) {
    const input = event.target as HTMLInputElement
    if (!input?.value) {
      if (this.pendingNoteDateConfirm?.note.id === note.id) {
        this.pendingNoteDateConfirm = null
      }
      return
    }
    this.pendingPickerNote = note
    this.activePickerNoteId = note.id!
    this.customDate = input.value
    this.pendingNoteDateConfirm = { note, date: input.value, dateInput: input }
  }

  confirmPendingNoteDate() {
    const p = this.pendingNoteDateConfirm
    if (!p) return
    this.pendingNoteDateConfirm = null
    const timeInput = this.globalReminderTime?.nativeElement
    if (!timeInput) return
    setTimeout(() => this.openGlobalTimePicker(p.note, p.dateInput, timeInput), 50)
  }

  cancelPendingNoteDate() {
    if (this.pendingNoteDateConfirm) {
      this.pendingNoteDateConfirm.dateInput.value = ''
    }
    this.pendingNoteDateConfirm = null
    this.customDate = ''
    this.closeReminderPicker()
  }

  formatPendingDateLabel(iso: string): string {
    if (!iso) return ''
    const [y, m, d] = iso.split('-').map(Number)
    if (!y || !m || !d) return iso
    const date = new Date(y, m - 1, d)
    return date.toLocaleDateString(uiLocale(), { weekday: 'short', month: 'short', day: 'numeric' })
  }

  todayDateInput() {
    const date = new Date()
    date.setHours(0, 0, 0, 0)
    return this.formatLocalDateInput(date)
  }

  private formatLocalDateInput(date: Date) {
    const yyyy = date.getFullYear()
    const mm = String(date.getMonth() + 1).padStart(2, '0')
    const dd = String(date.getDate()).padStart(2, '0')
    return `${yyyy}-${mm}-${dd}`
  }

  calendarMonthLabel() {
    return this.calendarMonth.toLocaleDateString(uiLocale(), { month: 'long', year: 'numeric' })
  }

  calendarDays() {
    const month = this.calendarMonth.getMonth()
    const year = this.calendarMonth.getFullYear()
    const first = new Date(year, month, 1)
    const start = new Date(first)
    start.setDate(1 - first.getDay())
    const today = this.todayDateInput()
    const selected = this.customDate

    return Array.from({ length: 42 }, (_, index) => {
      const date = new Date(start)
      date.setDate(start.getDate() + index)
      const iso = this.formatLocalDateInput(date)
      return {
        date: iso,
        day: date.getDate(),
        currentMonth: date.getMonth() === month,
        disabled: iso < today,
        selected: iso === selected,
        today: iso === today
      }
    })
  }

  shiftCalendarMonth(delta: number) {
    const next = new Date(this.calendarMonth)
    next.setMonth(next.getMonth() + delta)
    this.calendarMonth = this.startOfMonth(next)
  }

  selectCalendarDate(date: string) {
    if (date < this.todayDateInput()) return
    this.customDate = date
  }

  setReminderRepeatType(type: ReminderRepeatType) {
    this.reminderRepeatType = type
    if (type !== 'custom_days') this.reminderRepeatCustomDays = 2
  }

  private selectedReminderRepeatRule(): ReminderRepeatRule | null {
    if (this.reminderRepeatType === 'none') {
      return this.reminderMoveToTopOnTrigger ? { type: 'none', moveToTopOnTrigger: true } : null
    }
    const intervalDays = Math.max(1, Math.floor(Number(this.reminderRepeatCustomDays) || 1))
    return {
      type: this.reminderRepeatType,
      ...(this.reminderRepeatType === 'custom_days' ? { intervalDays } : {}),
      moveToTopOnTrigger: this.reminderMoveToTopOnTrigger
    }
  }

  private resetReminderRepeatState() {
    this.reminderRepeatType = 'none'
    this.reminderRepeatCustomDays = 2
    this.reminderMoveToTopOnTrigger = false
  }

  private startOfMonth(date: Date) {
    return new Date(date.getFullYear(), date.getMonth(), 1)
  }

  confirmNoteDate(note: NoteI) {
    if (!this.customDate) return
    this.pendingPickerNote = note
    const timeInput = this.globalReminderTime?.nativeElement
    if (!timeInput) return
    this.openGlobalTimePicker(note, null, timeInput)
  }

  private openGlobalTimePicker(note: NoteI, dateInput: HTMLInputElement | null, timeInput: HTMLInputElement) {
    this.createTimePicker(note, dateInput, timeInput)
    this.customTimePicker?.open()
  }

  closeReminderPicker() {
    this.editingReminder = false
    this.activePickerNoteId = null
    this.reschedulingPastReminderNoteId = null
    this.pendingPickerNote = null
    this.resetReminderRepeatState()
    this.destroyTimePicker()
    document.removeEventListener('mousedown', this.pickerOutsideHandler)
  }

  // Synchronous-from-gesture permission request. iOS Safari refuses to show
  // the prompt unless Notification.requestPermission() is invoked directly
  // in a user gesture, so this MUST not await anything before the call.
  private promptForNotificationPermission() {
    if (typeof Notification === 'undefined') return
    if (Notification.permission === 'granted') {
      this.reminderService.requestBrowserNotifications()
      return
    }
    if (Notification.permission === 'denied') {
      try {
        (window as any).Snackbar?.show({
          pos: 'bottom-left',
          text: uiText('input.notifications_are_blocked_enable_them_in_settings_notifications_k'),
          duration: 5000
        })
      } catch {}
      return
    }
    if (this.reminderService.isIos() && !this.reminderService.isStandalone()) {
      try {
        (window as any).Snackbar?.show({
          pos: 'bottom-left',
          text: uiText('input.on_ios_open_kept_from_the_home_screen_icon_to_enable_reminders_sa'),
          duration: 6000
        })
      } catch {}
      return
    }
    // Direct, synchronous call into the gesture. The returned promise is
    // intentionally not awaited here so we don't tie the caller's gesture
    // to its resolution. ensureSubscribed runs after the user decides.
    const result = Notification.requestPermission()
    if (result && typeof result.then === 'function') {
      result.then(permission => {
        if (permission === 'granted') {
          this.reminderService.requestBrowserNotifications()
        }
      }).catch(() => {})
    }
  }

  private pickerOutsideHandler = (event: Event) => {
    const target = event.target as HTMLElement
    const picker = document.querySelector('.reminder-picker')
    const isTimePickerClick = target.closest('.tp-ui-modal') || target.closest('.tp-ui-wrapper')
    if (picker && !picker.contains(target) && !isTimePickerClick) {
      this.closeReminderPicker()
    }
  }

  async setReminder(date: Date, note: NoteI) {
    // Permission was already prompted synchronously when the picker opened
    // (toggleReminderPicker → promptForNotificationPermission). Re-prompt
    // here as a backup for users who jumped straight to a custom date input.
    this.promptForNotificationPermission()
    const existing = note.id ? this.getDisplayedReminderForNote(note.id) : undefined
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone
    const repeatRule = this.selectedReminderRepeatRule()
    this.closeReminderPicker()
    let saved
    if (existing) {
      saved = await this.reminderService.update(existing.id, { dueAtUtc: date.toISOString(), status: 'pending', repeatRule, ...(existing.locationName ? NO_REMINDER_PLACE : {}) })
    } else {
      saved = await this.reminderService.create({
        noteId: note.id,
        dueAtUtc: date.toISOString(),
        timezone: tz,
        repeatRule,
        title: this.notePlainText(note.noteTitle) || undefined,
        // A locked note's content stays out of reminders (calendar feeds, push).
        body: note.locked ? undefined : this.notePlainText(note.noteBody) || undefined,
        imageUrl: this.firstNoteImageUrl(note) || undefined
      })
    }
    if (saved) this.reminderService.showArchivedReminderNotice(note)
  }

  confirmCustom(note: NoteI, dateInp: HTMLInputElement | null, timeInp: HTMLInputElement) {
    const d = dateInp?.value || this.customDate
    const t = this.toTwentyFourHourTime(timeInp.value || this.customTime)
    if (!d || !t) return
    this.customPickerOpen = false
    this.setReminder(new Date(`${d}T${t}`), note)
  }

  private createTimePicker(note: NoteI | null, dateInput: HTMLInputElement | null, timeInput: HTMLInputElement) {
    if (this.preferences.value.useTwentyFourHourTime) ensureTimepickerWheelPlugin()
    if (this.customTimePicker && this.customTimePickerInput === timeInput) {
      this.timePickerNote = note || this.timePickerNote
      this.timePickerDateInput = dateInput || this.timePickerDateInput
      return
    }
    this.destroyTimePicker()
    this.timePickerNote = note || undefined
    this.timePickerDateInput = dateInput || undefined
    this.customTimePickerInput = timeInput
    timeInput.value = this.customTime || this.currentTimeValue()
    this.customTimePicker = new TimepickerUI(timeInput, {
      labels: uiTimepickerLabels(),
      clock: {
        type: this.preferences.value.useTwentyFourHourTime ? '24h' : '12h',
        currentTime: { time: this.pickerStartTime(), updateInput: true }
      },
      ui: {
        mode: this.preferences.value.useTwentyFourHourTime ? 'compact-wheel' : 'clock',
        editable: true
      },
      callbacks: {
        onOpen: () => {
          this.bindTimePickerPadding()
        },
        onUpdate: () => setTimeout(() => this.padTimePickerFields(), 0),

        onConfirm: (data: ConfirmEventData) => {
          this.zone.run(() => {
            const hour = String(data.hour || '').padStart(2, '0')
            const minutes = String(data.minutes || '').padStart(2, '0')
            const period = data.type ? ` ${data.type}` : ''
            this.customTime = `${hour}:${minutes}${period}`
            if (this.timePickerNote && (this.timePickerDateInput?.value || this.customDate)) {
              setTimeout(() => this.confirmCustom(this.timePickerNote!, this.timePickerDateInput || null, timeInput), 0)
            }
          })
        }
      }
    })
    this.customTimePicker.create()
  }

  private destroyTimePicker() {
    this.unbindTimePickerPadding()
    this.customTimePicker?.destroy({ keepInputValue: true })
    this.customTimePicker = undefined
    this.customTimePickerInput = undefined
    this.timePickerNote = undefined
    this.timePickerDateInput = undefined
  }

  private toTwentyFourHourTime(value: string) {
    const time = value.trim().toUpperCase()
    const twelveHour = time.match(/^(\d{1,2}):(\d{2})\s*(AM|PM)$/)
    if (twelveHour) {
      let hour = Number(twelveHour[1])
      if (twelveHour[3] === 'PM' && hour < 12) hour += 12
      if (twelveHour[3] === 'AM' && hour === 12) hour = 0
      return `${String(hour).padStart(2, '0')}:${twelveHour[2]}`
    }
    const twentyFourHour = time.match(/^(\d{1,2}):(\d{2})$/)
    if (!twentyFourHour) return ''
    const hour = Number(twentyFourHour[1])
    if (hour > 23 || Number(twentyFourHour[2]) > 59) return ''
    return `${String(hour).padStart(2, '0')}:${twentyFourHour[2]}`
  }

  private notePlainText(value?: string | null) {
    const div = createNoteHtmlContainer()
    div.innerHTML = sanitizeNoteHtml(value || '')
    return (div.textContent || div.innerText || '').replace(/\s+/g, ' ').trim()
  }

  private firstNoteImageUrl(note: NoteI) {
    const attachedImage = note.images?.[0]?.dataUrl
    if (attachedImage) return this.auth.authenticatedImageUrl(attachedImage)

    const match = (note.noteBody || '').match(/<img[^>]+src=["']([^"']+)["']/i)
    return match?.[1] ? this.auth.authenticatedImageUrl(match[1]) : ''
  }

  private timePickerInputHandler = () => {
    setTimeout(() => this.padTimePickerFields(), 0)
  }

  private bindTimePickerPadding() {
    const fields = document.querySelectorAll<HTMLInputElement>('.tp-ui-hour, .tp-ui-minutes')
    fields.forEach(field => {
      field.removeEventListener('input', this.timePickerInputHandler)
      field.addEventListener('input', this.timePickerInputHandler)
    })
    this.padTimePickerFields()
  }

  private unbindTimePickerPadding() {
    const fields = document.querySelectorAll<HTMLInputElement>('.tp-ui-hour, .tp-ui-minutes')
    fields.forEach(field => field.removeEventListener('input', this.timePickerInputHandler))
  }

  private padTimePickerFields() {
    const fields = document.querySelectorAll<HTMLInputElement>('.tp-ui-hour, .tp-ui-minutes')
    fields.forEach(field => {
      if (!field.value) return
      field.value = String(Number(field.value)).padStart(2, '0')
    })
  }

  // A reminder being edited opens at its own time, a new one at the present.
  private pickerStartTime() {
    const time = this.toTwentyFourHourTime(this.customTime)
    return time ? new Date(`${this.todayDateInput()}T${time}`) : new Date()
  }

  private currentTimeValue() {
    return new Date().toLocaleTimeString(uiLocale(), {
      hour: '2-digit',
      minute: '2-digit',
      hour12: this.preferences.value.useTwentyFourHourTime ? false : undefined
    })
  }

  fireDebugReminder(note: NoteI, event: Event) {
    event.stopPropagation()
    this.reminderService.debugFireReminder(
      this.notePlainText(note.noteTitle) || uiText('reminder.debug_reminder'),
      this.notePlainText(note.noteBody) || uiText('notes.manual_reminder_test')
    )
  }

  async clearReminder(note: NoteI, event: Event) {
    event.stopPropagation()
    const existing = note.id ? this.getDisplayedReminderForNote(note.id) : undefined
    if (existing) await this.reminderService.delete(existing.id)
    this.closeReminderPicker()
  }

  inHours(n: number): Date {
    return new Date(Date.now() + n * 60 * 60 * 1000)
  }

  tomorrow(): Date {
    const d = new Date()
    d.setDate(d.getDate() + 1)
    d.setHours(9, 0, 0, 0)
    return d
  }

  nextWeek(): Date {
    const d = new Date()
    const daysUntilMonday = ((8 - d.getDay()) % 7) || 7
    d.setDate(d.getDate() + daysUntilMonday)
    d.setHours(9, 0, 0, 0)
    return d
  }

  formatPickerDate(date: Date): string {
    return date.toLocaleString(uiLocale(), {
      weekday: 'short',
      month: 'short',
      day: 'numeric',
      hour: this.preferences.value.useTwentyFourHourTime ? '2-digit' : 'numeric',
      minute: '2-digit',
      hour12: this.preferences.value.useTwentyFourHourTime ? false : undefined
    })
  }

  formatReminderDate(isoString: string): string {
    const cacheKey = `${uiLocale()}|${isoString}|24:${this.preferences.value.useTwentyFourHourTime ? 1 : 0}`
    const cached = this.reminderDateCache.get(cacheKey)
    if (cached) return cached
    const formatted = new Date(isoString).toLocaleString(uiLocale(), {
      month: 'short',
      day: 'numeric',
      hour: this.preferences.value.useTwentyFourHourTime ? '2-digit' : 'numeric',
      minute: '2-digit',
      hour12: this.preferences.value.useTwentyFourHourTime ? false : undefined
    })
    this.reminderDateCache.set(cacheKey, formatted)
    return formatted
  }

  // ?--------------------------------------------------------------

  ngAfterViewChecked() {
    const renderContext = `${this.currentPageName}:${this.Shared.searchQuery}:${this.Shared.noteViewType.value}`
    if (renderContext !== this.lastRenderContext) {
      this.lastRenderContext = renderContext
      if (this.isSearchActive()) {
        // Keep initial search render bounded; infinite scroll / Load more reveals the rest.
        this.visibleNoteLimit = Math.max(this.initialNoteRenderChunk, Math.min(this.pageNotes().length, this.noteRenderChunk))
        this.didInitialExpand = true
        this.suppressScrollPaginationUntil = Date.now() + 350
        window.scrollTo({ top: 0 })
        this.settleSearchResultsLayout()
      } else {
        // Reset to the small initial chunk so the new context paints fast.
        this.visibleNoteLimit = this.initialNoteRenderChunk
        this.didInitialExpand = false
      }
    }
    // After the small chunk has actually painted (two animation frames so the
    // browser commits paint, then idle / timeout fallback so we don't add
    // another 56 notes to the same render cycle), grow the visible window in
    // staircases. Each step is one CD pass and one paint, so the user sees
    // notes streaming in instead of waiting for a giant single render.
    if (!this.didInitialExpand && this.Shared.note.all.length > this.visibleNoteLimit) {
      this.didInitialExpand = true
      this.scheduleProgressiveExpand()
    }
    this.maybeBackfillFilteredPage()
    this.observeLoadMoreSentinelIfNeeded()
    this.scheduleBuildMasonry()
    this.queueKeptAppReadySignal()
  }

  private queueKeptAppReadySignal() {
    if (this.keptAppReadySent || this.keptAppReadyQueued) return
    if (!this.notesService.hasLoaded || this.notesService.loading) return

    this.keptAppReadyQueued = true
    requestAnimationFrame(() => requestAnimationFrame(() => {
      this.keptAppReadyQueued = false
      if (this.trySignalKeptAppReady('notes-rendered')) return

      if (this.keptAppReadyRetry) clearTimeout(this.keptAppReadyRetry)
      this.keptAppReadyRetry = setTimeout(() => {
        this.keptAppReadyRetry = undefined
        this.trySignalKeptAppReady('notes-rendered-retry')
      }, 80)
    }))
  }

  private trySignalKeptAppReady(reason: string) {
    if (this.keptAppReadySent) return true
    if (!this.notesService.hasLoaded || this.notesService.loading) return false

    const hasRenderableNotesState = !!document.querySelector('.note-container, .no-notes')
    if (!hasRenderableNotesState) return false

    this.keptAppReadySent = true
    const payload = {
      ready: true,
      reason: 'angular-ready'
    }

    try {
      ;(window as any).webkit?.messageHandlers?.keptAppReady?.postMessage(payload)
    } catch (error) {
      console.warn('[Kept] keptAppReady native signal failed', error)
    }

    try {
      window.dispatchEvent(new CustomEvent('kept-app-ready', { detail: payload }))
    } catch {}

    return true
  }

  private scheduleProgressiveExpand() {
    const target = Math.min(this.Shared.note.all.length, this.noteRenderChunk * 2)
    const step = 32
    const tick = () => {
      if (this.visibleNoteLimit >= target) return
      // Two rAFs ensures the previous chunk's layout and paint committed
      // before we add more, so each step is visible.
      requestAnimationFrame(() => requestAnimationFrame(() => {
        this.zone.run(() => {
          this.visibleNoteLimit = Math.min(this.visibleNoteLimit + step, target)
        })
        if (this.visibleNoteLimit < target) tick()
      }))
    }
    tick()
  }

  @HostListener('window:resize')
  onResize() {
    this.scheduleViewportMasonrySettle()
  }

  @HostListener('window:orientationchange')
  onOrientationChange() {
    this.scheduleViewportMasonrySettle()
  }

  private scheduleViewportMasonrySettle() {
    this.viewportMasonryTimers.forEach(timer => clearTimeout(timer))
    this.viewportMasonryTimers = []
    this.scheduleBuildMasonry(true)

    // Native WebViews report rotation before their final layout viewport and
    // safe-area dimensions have settled. Repack after paint and twice more as
    // those measurements stabilize so cards never retain portrait transforms.
    requestAnimationFrame(() => requestAnimationFrame(() => this.scheduleBuildMasonry(true)))
    for (const delay of [80, 220]) {
      this.viewportMasonryTimers.push(setTimeout(() => this.scheduleBuildMasonry(true), delay))
    }
  }

  private observeRenderedNoteCards() {
    if (!this.noteCardResizeObserver || !this.noteCards) return
    const renderedCards = new Set<HTMLElement>(this.noteCards.map(card => card.nativeElement))

    for (const card of this.observedNoteCards) {
      if (renderedCards.has(card)) continue
      this.noteCardResizeObserver.unobserve(card)
      this.observedNoteCards.delete(card)
    }

    for (const card of renderedCards) {
      if (this.observedNoteCards.has(card)) continue
      this.observedNoteCards.add(card)
      this.noteCardResizeObserver.observe(card)
    }
  }

  ngOnInit(): void {
    window.addEventListener('online', this.cardImageRecoveryHandler)
    document.addEventListener('visibilitychange', this.cardImageRecoveryHandler)
    this.syncCurrentPage(this.router.url)
    window.addEventListener('kept-smart-capture-notes-added', this.smartCaptureNotesAddedHandler)
    this.registerPullToRefresh()
    this.registerWidgetOpenHandlers()
    this.subscriptions.push(
      this.Shared.closeSideBar.subscribe(() => { setTimeout(() => { this.scheduleBuildMasonry(true) }, 200) }),
      this.Shared.closeModal.subscribe(x => { if (x) this.closeModal() }),
      this.Shared.drawingNoteRequested.subscribe(async () => {
        if (this.modalContainer.nativeElement.style.display === 'block') await this.closeModal()
        // A desktop composer is revealed next; do not restore the old overview
        // scroll position over its explicit scroll into view.
        if (Capacitor.getPlatform() === 'web' && !shouldUseFullscreenNoteEditor()) this.clearModalScrollRestoreTimers()
        this.Shared.clearNoteSelection()
        this.Shared.widgetCreateRequested.next({ requestId: createUuid(), type: 'drawing' })
      }),
      this.Shared.openSelectedReminder.subscribe(() => this.openReminderForSelectedNote()),
      this.Shared.deleteSelectedForever.subscribe(() => this.removeSelectedNotes()),
      this.Shared.selectAllNotes.subscribe(() => { void this.selectAllNotes() }),
      this.Shared.changeSelectedLocks.subscribe(change => { void this.changeSelectedLocks(change) }),
      this.Shared.noteViewType.subscribe(() => {
        setTimeout(() => this.scheduleBuildMasonry(true), 300);
        this.scheduleIPadMasonrySettle()
      }),
      this.notesService.notesList$.subscribe(notes => {
        this.masonrySignatureToken++
        this.lastBackfillContext = ''
        this.settleSearchResultsLayout()
        this.settleSmartCaptureResultsLayout(notes)
      }),
      this.reminderService.reminders$.subscribe(() => { this.masonrySignatureToken++ }),
      this.preferences.preferences$.subscribe(() => {
        this.noteMetaCache = new WeakMap<NoteI, NoteMeta>()
        this.reminderDateCache.clear()
        this.destroyTimePicker()
        this.scheduleBuildMasonry(true)
      }),
      this.router.events.subscribe(url => {
        if (url instanceof NavigationEnd) {
          const currentUrl = url.urlAfterRedirects || url.url
          this.syncCurrentPage(currentUrl)
          this.Shared.clearNoteSelection()
          void this.syncNoteNavigation().catch(console.error)
        }
        else if (url instanceof ActivationEnd && url.snapshot.params['name']) {
          if (url.snapshot.routeConfig?.path === 'binder/:name') this.currentPage.binder = url.snapshot.params['name']
          else this.currentPage.label = url.snapshot.params['name']
          this.updateCurrentPageName()
        }
      })
    )
  }

  ngAfterViewInit() {
    this.noteNavigationReady = true
    void this.syncNoteNavigation().catch(console.error)
    if ('ResizeObserver' in window) {
      this.noteCardResizeObserver = new ResizeObserver(entries => {
        if (!entries.some(entry => entry.contentRect.height > 0)) return
        // Heights change while card widths animate; that is not new content.
        if (performance.now() < this.cardLayoutAnimationUntil) return
        this.scheduleBuildMasonry(true)
      })
      this.observeRenderedNoteCards()
      this.subscriptions.push(this.noteCards.changes.subscribe(() => this.observeRenderedNoteCards()))
    }

    if ('IntersectionObserver' in window) {
      this.loadMoreObserver = new IntersectionObserver(entries => {
        if (!entries.some(entry => entry.isIntersecting)) return
        this.zone.run(() => {
          if (this.hasMoreServerNotes()) this.loadMoreNotesIfNeeded()
          else this.increaseVisibleNoteLimit()
        })
      }, { root: null, rootMargin: '70% 0px', threshold: 0 })
    }
    setTimeout(() => {
      this.observeLoadMoreSentinelIfNeeded()
    })
  }

  private async registerWidgetOpenHandlers() {
    if (!Capacitor.isNativePlatform()) return
    try {
      this.widgetAppUrlOpenHandle = await CapacitorApp.addListener('appUrlOpen', event => {
        this.zone.run(async () => {
          const noteId = await this.noteIdFromWidgetUrl(event?.url || '');
          if (noteId) await this.openWidgetNote(noteId,false).catch(console.error);
        })
      })
      this.widgetAppStateHandle = await CapacitorApp.addListener('appStateChange', event => {
        if (event?.isActive) this.zone.run(() => this.schedulePendingWidgetNoteCheck())
      })
      this.widgetAppResumeHandle = await CapacitorApp.addListener('resume', () => {
        this.zone.run(() => { this.recoverCardImages(); this.schedulePendingWidgetNoteCheck() })
      })
      this.schedulePendingWidgetNoteCheck()
    } catch (error) {
      console.warn('Kept widget note-open listener unavailable', error)
    }
  }

  private schedulePendingWidgetNoteCheck(delay = 150) {
    if (this.pendingWidgetOpenTimer) clearTimeout(this.pendingWidgetOpenTimer)
    this.pendingWidgetOpenTimer = setTimeout(() => {
      this.pendingWidgetOpenTimer = undefined
      this.openPendingWidgetNote().catch(console.error)
    }, delay)
  }

  private async openPendingWidgetNote() {
    if (!Capacitor.isPluginAvailable('KeptWidgetIntents')) return
    if (this.pendingWidgetOpenInFlight) return
    this.pendingWidgetOpenInFlight = true
    try {
      await this.waitForAuth()
      const createType = await this.getPendingWidgetCreateType()
      if (createType) {
        await this.openWidgetComposer(createType)
        return
      }
      const result = await KeptWidgetIntents.getPendingOpenNoteId()
      if (!await this.matchesNativeWorkspace(result)) return
      const noteId = Number(result?.noteId || 0)
      if (!Number.isFinite(noteId) || noteId <= 0) return
      await this.openWidgetNote(noteId, true)
    } catch (error) {
      console.warn('Could not process pending Kept widget action', error)
    } finally {
      this.pendingWidgetOpenInFlight = false
    }
  }

  private async getPendingWidgetCreateType(): Promise<WidgetCreateType | null> {
    try {
      const result = await KeptWidgetIntents.getPendingCreateType()
      if (!await this.matchesNativeWorkspace(result)) return null
      return result?.type === 'plain' || result?.type === 'checklist' || result?.type === 'drawing'
        ? result.type
        : null
    } catch (error: any) {
      const message = String(error?.message || error || '')
      if (!/not implemented|does not exist|unavailable/i.test(message)) {
        console.warn('Could not read pending widget create type', error)
      }
      return null
    }
  }

  private async openWidgetComposer(type: WidgetCreateType) {
    await this.waitForAuth()
    if (this.modalContainer?.nativeElement?.style.display === 'block') {
      this.Shared.saveNote.next(true)
      await new Promise(resolve => setTimeout(resolve, shouldUseFullscreenNoteEditor() ? 220 : 460))
      if (this.modalContainer?.nativeElement?.style.display === 'block') return
    }

    this.Shared.clearNoteSelection()
    const request: WidgetCreateRequest = {
      requestId: `${Date.now()}-${Math.random().toString(36).slice(2)}`,
      type
    }
    const opened = firstValueFrom(this.Shared.widgetComposerOpened.pipe(
      filter(result => result.requestId === request.requestId),
      first(),
      timeout(5000)
    ))
    this.Shared.widgetCreateRequested.next(request)
    await opened
    await KeptWidgetIntents.acknowledgeCreateType()
  }

  private async openWidgetNote(noteId: number, acknowledge: boolean) {
    if (!Number.isFinite(noteId) || noteId <= 0) return
    await this.waitForAuth()
    if (this.modalContainer?.nativeElement?.style.display === 'block') {
      this.Shared.saveNote.next(true)
      setTimeout(() => this.openWidgetNote(noteId, acknowledge).catch(console.error), shouldUseFullscreenNoteEditor() ? 220 : 460)
      return
    }
    this.Shared.clearNoteSelection()
    const note = await this.notesService.get(noteId, { merge: false })
    await this.openModal(null, note)
    if (acknowledge) {
      try {
        await KeptWidgetIntents.acknowledgeOpenNoteId()
      } catch (error) {
        console.warn('Could not acknowledge Kept widget note open', error)
      }
    }
  }

  private waitForAuth() {
    if (this.auth.isLocal || this.auth.currentUser) return Promise.resolve()
    return firstValueFrom(this.auth.currentUser$.pipe(filter(user => !!user)))
  }

  private async matchesNativeWorkspace(reference: {workspaceId?:string;generation?:string}) {
    if (!reference.workspaceId && !reference.generation) return !this.auth.isLocal && !this.nativeWorkspace.capabilities$.value?.durableActions;
    const workspace = await this.offlineSync.workspace();
    return reference.workspaceId === workspace.id && reference.generation === workspace.generation;
  }

  private async noteIdFromWidgetUrl(url: string) {
    try {
      const parsed = new URL(url);
      if (parsed.protocol !== 'kept:' || parsed.hostname !== 'note') return null;
      const workspaceId = parsed.searchParams.get('workspace');
      const generation = parsed.searchParams.get('generation');
      if (workspaceId || generation) {
        const workspace = await this.offlineSync.workspace();
        if (workspaceId !== workspace.id || generation !== workspace.generation) return null;
      } else if (this.auth.isLocal || this.nativeWorkspace.capabilities$.value?.durableActions) return null;
      const noteId = Number(parsed.pathname.slice(1));
      return Number.isSafeInteger(noteId) && noteId > 0 ? noteId : null;
    } catch {return null;}
  }

  ngOnDestroy(): void {
    this.destroyed = true
    this.marquee.stop()
    window.removeEventListener('online', this.cardImageRecoveryHandler)
    document.removeEventListener('visibilitychange', this.cardImageRecoveryHandler)
    if (this.cardImageRecoveryTimer) clearTimeout(this.cardImageRecoveryTimer)
    if (this.unlockExpiryTimer) clearTimeout(this.unlockExpiryTimer)
    this.onTouchCancel()
    this.binderDrop.end()
    window.removeEventListener('kept-smart-capture-notes-added', this.smartCaptureNotesAddedHandler)
    this.unregisterPullToRefresh()
    this.widgetAppUrlOpenHandle?.remove()
    this.widgetAppStateHandle?.remove()
    this.widgetAppResumeHandle?.remove()
    this.loadMoreObserver?.disconnect()
    this.noteCardResizeObserver?.disconnect()
    clearTimeout(this.cardLayoutAnimationTimer)
    this.observedNoteCards.clear()
    if (this.keptAppReadyRetry) clearTimeout(this.keptAppReadyRetry)
    if (this.pendingWidgetOpenTimer) clearTimeout(this.pendingWidgetOpenTimer)
    this.viewportMasonryTimers.forEach(timer => clearTimeout(timer))
    this.viewportMasonryTimers = []
    this.clearModalScrollRestoreTimers()
    this.closeReminderPicker()
    this.subscriptions.forEach(s => s.unsubscribe())
    this.subscriptions = []
  }

  deleteImage(note: NoteI, image: any, event: Event) {
    event.stopPropagation()
    this.notesService.deleteImage(note, image)
  }

  async downloadAttachment(attachment: NoteAttachmentI, event: Event, note?: NoteI) {
    event.preventDefault()
    event.stopPropagation()
    try {
      // An encrypted note's file is stored encrypted: decrypt it on the way out.
      if (attachment.encrypted && note && this.noteLock.isEncrypted(note)) {
        this.noteLock.rememberRows(note)
        return await this.encryptedFiles.download(note, attachment)
      }
      await this.notesService.downloadAttachment(attachment)
    } catch (error: any) {
      this.showMessage(error?.error?.error || 'Could not download attachment.')
    }
  }

  isAudioAttachment(attachment: NoteAttachmentI) { return !!audioAttachmentType(attachment.originalName) }

  // One loader per attachment: a new function on every check would look like a
  // changed input to the player.
  private readonly audioLoaders = new WeakMap<NoteAttachmentI, () => Promise<Blob>>()
  audioLoader(note: NoteI, attachment: NoteAttachmentI) {
    let load = this.audioLoaders.get(attachment)
    if (!load) this.audioLoaders.set(attachment, load = () => {
      if (!attachment.encrypted || !this.noteLock.isEncrypted(note)) return this.notesService.fetchAttachmentBlob(attachment)
      this.noteLock.rememberRows(note)
      return this.encryptedFiles.decrypted(note, attachment)
    })
    return load
  }

  canOpenAttachment(attachment: NoteAttachmentI) {
    return !!this.notesService.attachmentViewType(attachment)
  }

  // Clicking an attachment opens files a browser can show in a new tab; the
  // download button and other file types still download (#184).
  async openAttachment(attachment: NoteAttachmentI, event: Event, note?: NoteI) {
    const type = this.notesService.attachmentViewType(attachment)
    if (!type) return this.downloadAttachment(attachment, event, note)
    event.preventDefault()
    event.stopPropagation()
    const tab = this.notesService.openAttachmentTab()
    if (!tab) return this.downloadAttachment(attachment, event, note)
    try {
      let blob: Blob
      if (attachment.encrypted && note && this.noteLock.isEncrypted(note)) {
        this.noteLock.rememberRows(note)
        blob = await this.encryptedFiles.decrypted(note, attachment)
      } else blob = await this.notesService.fetchAttachmentBlob(attachment)
      this.notesService.showBlobInTab(tab, blob, type)
    } catch (error: any) {
      tab.close()
      this.showMessage(error?.error?.error || 'Could not open attachment.')
    }
  }

  async downloadImage(src: string, filename: string | undefined, event: Event) {
    if (!this.notesService.canUseNativeDownloads()) return
    event.preventDefault()
    event.stopPropagation()
    try {
      await this.notesService.downloadImage(src, filename)
    } catch (error: any) {
      this.showMessage(error?.error?.error || 'Could not download image.')
    }
  }

  async downloadInlineImage(event: Event) {
    const target = event.target
    if (!(target instanceof HTMLImageElement) || !this.notesService.canUseNativeDownloads()) return
    await this.downloadImage(target.getAttribute('src') || target.src, target.getAttribute('alt') || 'kept-image', event)
  }

  attachmentIcon(attachment: NoteAttachmentI) {
    const ext = attachment.originalName.split('.').pop()?.toLowerCase() || ''
    if (attachment.mimeType.startsWith('image/')) return 'image'
    if (attachment.mimeType.includes('pdf')) return 'picture_as_pdf'
    if (['txt', 'md', 'csv', 'json', 'xml'].includes(ext)) return 'description'
    if (['zip', 'rar', '7z', 'gz', 'tar'].includes(ext)) return 'folder_zip'
    if (['xls', 'xlsx', 'ods'].includes(ext)) return 'table_chart'
    if (['ppt', 'pptx', 'odp'].includes(ext)) return 'slideshow'
    return 'draft'
  }

  formatFileSize(size: number) {
    if (size < 1024) return `${size} B`
    if (size < 1024 * 1024) return `${Math.round(size / 1024)} KB`
    return `${(size / (1024 * 1024)).toFixed(size < 10 * 1024 * 1024 ? 1 : 0)} MB`
  }

  private showMessage(message: string) {
    try {
      Snackbar.show({ pos: 'bottom-left', text: uiText(message), duration: 3600 })
    } catch {}
  }
}
