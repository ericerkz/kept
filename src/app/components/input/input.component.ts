import { cleanCodeBlocks, codeBlockHtml, codeText, pastedCodeCandidate } from '../../utils/code-blocks';
import { selectionBarTop } from 'src/app/utils/selection-bar';
import { CodeHighlightService } from '../../services/code-highlight.service';
import { uiLocale, uiWeekdays, uiPlural, uiText, uiTimepickerLabels } from 'src/app/i18n/messages';
import { MAX_FILE_BYTES, isNoteImageFile } from '../../utils/note-images';
import { newChecklistItemId } from '../../../../shared/checklist-merge';
import { CollaboratorAccess, binderViewerAccess, isBinderViewer as isBinderViewerUser, usesCollaboratorAccessSheet, viewOnlyCollaboratorIds as viewOnlyIdsOf, withBinderViewerAccess } from '../../utils/collaborator-access';
import { createNoteHtmlContainer, hasJoinedNoteUrls, NO_LINK_PREVIEW_CLASS, safeNoteUrl, sanitizeNoteHtml } from '../../utils/note-html';
import { checklistBodyParts, serializeChecklistBody, checklistId, DEFAULT_CHECKLIST_ID, type ChecklistBodyPart } from '../../utils/checklist-placement';
import { NoteI, CheckboxI, NoteImageI, NoteAttachmentI } from '../../interfaces/notes';
import { Component, OnInit, ViewChild, ElementRef, ChangeDetectorRef, Input, HostBinding, HostListener } from '@angular/core';
import { Router } from '@angular/router';
import { Capacitor, registerPlugin, type PluginListenerHandle } from '@capacitor/core';

import { noteAppearance, noteIllustrationBase, notePatternImage, validNotePattern } from '../../utils/note-appearance';
import { drawingHasTransparency } from '../../utils/drawing-background';
import { bgImages, bgColors } from 'src/app/interfaces/tooltip';
import { SharedService, type WidgetCreateRequest } from 'src/app/services/shared.service';
import { BehaviorSubject, Subscription, Subject } from 'rxjs';
import { debounceTime } from 'rxjs/operators';
import { LabelI } from 'src/app/interfaces/labels';
import { AuthService } from 'src/app/services/auth.service';
import { ShareUserI } from 'src/app/interfaces/users';
import { LinkPreviewData, NotesService } from 'src/app/services/notes.service';
import { LabelsService } from 'src/app/services/labels.service';
import { PushNotificationService } from 'src/app/services/push-notification.service';
import { ReminderService } from 'src/app/services/reminder.service';
import { ReminderRepeatRule, ReminderRepeatType } from 'src/app/interfaces/reminder';
import { KeptPluginsService, type ResolvedLocation } from 'src/app/services/kept-plugins.service';
import { LocationSavedPlacesService, type LocationSavedPlace, type LocationTrigger, type SavedPlaceType } from 'src/app/services/location-saved-places.service';
import { NgZone } from '@angular/core';
import { TimepickerUI, type ConfirmEventData } from 'timepicker-ui';
import { isNativePhonePlatform, shouldUseFullscreenNoteEditor } from 'src/app/utils/platform';
import { NoteLockService } from 'src/app/services/note-lock.service';
import { EncryptedFilesService, type LockChange } from 'src/app/services/encrypted-files.service';
import { UserPreferencesService } from 'src/app/services/user-preferences.service';
import { ensureTimepickerWheelPlugin } from 'src/app/utils/timepicker-wheel';
import { MAX_INDENT_LEVEL, descendantIndexes, displayedIndentLevelAt, reindentChecklistItems, normalizeIndentLevel, normalizeIndentLevels, type IndentOptions } from 'src/app/utils/checkbox-indent';
import { sortChecklistItems } from 'src/app/utils/checklist-sort';
import { checklistItemHtml, parseChecklistLines, type ChecklistPasteItem } from 'src/app/utils/checklist-paste';
import { environment } from 'src/environments/environment';
import { createUuid } from 'src/app/utils/uuid';
import { noteLink } from 'src/app/utils/note-link';
import { beginTouchTap, endedAsTap } from 'src/app/utils/touch-tap';
import { VoiceNotesService, type VoiceNoteOwner, type VoiceRecording, type VoiceSession, type VoiceStopReason } from 'src/app/services/voice-notes.service';
import { audioAttachmentType } from 'src/app/utils/attachments';
import type { LocationPin } from '../location-map-picker/location-map-picker.component';

declare var Snackbar: any;
type InputLengthI = { title?: number, body?: number, cb?: number }
type DrawingTool = 'select' | 'pen' | 'marker' | 'highlighter' | 'eraser'
type DrawingPoint = { x: number, y: number }
type DrawingSelection = { x: number, y: number, w: number, h: number }
type ChecklistModeSnapshot = { titleHtml: string, bodyHtml: string, checkBoxes: CheckboxI[], drafts?: Record<string, string>, isCbox: boolean, isHybridNote: boolean, showTextAfterChecklist: boolean }
type ChecklistModeChange = { before: ChecklistModeSnapshot, after: ChecklistModeSnapshot }
type BodySelection = [Node, number, Node, number] | null
// One Tab/Shift+Tab/Backspace indentation step in a note body. It keeps the
// same nodes, so undoing it leaves the browser's own undo history for typing
// intact: only the line styles change and loose lines are wrapped in a div.
type BodyIndentChange = {
  body: HTMLDivElement
  wrapped: { wrapper: HTMLElement, nodes: Node[] }[]
  styles: { line: HTMLElement, before: string | null, after: string | null }[]
  beforeHtml: string, afterHtml: string
  selectionBefore: BodySelection, selectionAfter: BodySelection
}
type ChecklistTextTouch = {
  id: number, identifier: number, el: HTMLDivElement, x: number, y: number,
  moved: boolean, wasFocused: boolean, disabledEditing: boolean,
  held: boolean, nativeMenu: boolean, hadSelection: boolean
}
type PlaceDialogView = 'choose' | 'manage' | 'add' | 'search'
type PlaceListItem = LocationSavedPlace | { id: 'home-prompt' | 'work-prompt'; name: string; address: string; placeType: SavedPlaceType; prompt: true }
type EditorAppPlugin = {
  addListener(event: 'pause' | 'appStateChange', callback: (state: { isActive?: boolean }) => void): Promise<PluginListenerHandle>
};
// How far one checklist nesting level is, and how far a drag must go to change it.
const CBOX_INDENT_WIDTH = 32

@Component({
    selector: 'app-input',
    templateUrl: './input.component.html',
    styleUrls: ['./input.component.scss'],
    standalone: false
})
export class InputComponent implements OnInit {
  @HostBinding('class.mobile-active') get isMobileActive() {
    return this.mobileComposeMode;
  }
  // Shared with this person as view only (#138): they can read it, pin it and
  // set their own reminders and organization, but not change what it says.
  @HostBinding('class.view-only') get viewOnly() {
    return this.isEditing && !!this.noteToEdit?.viewOnly;
  }
  @HostBinding('class.native-phone-layout') get nativePhoneLayout() {
    return isNativePhonePlatform();
  }
  @HostBinding('class.preview-text-compact') get previewTextCompact() {
    return this.preferences.value.notePreviewTextSize === 'compact';
  }
  @HostBinding('class.preview-text-large') get previewTextLarge() {
    return this.preferences.value.notePreviewTextSize === 'large';
  }
  @HostBinding('class.preview-text-extra-large') get previewTextExtraLarge() {
    return this.preferences.value.notePreviewTextSize === 'extra-large';
  }
  @HostBinding('class.preview-text-huge') get previewTextHuge() {
    return this.preferences.value.notePreviewTextSize === 'huge';
  }

  constructor(private cd: ChangeDetectorRef, public Shared: SharedService, public auth: AuthService, private notesService: NotesService, private push: PushNotificationService, private reminderService: ReminderService, public keptPlugins: KeptPluginsService, private savedPlacesService: LocationSavedPlacesService, private zone: NgZone, private router: Router, public noteLock: NoteLockService, public preferences: UserPreferencesService, private hostElement: ElementRef<HTMLElement>, private codeHighlight: CodeHighlightService, private encryptedFiles: EncryptedFilesService, private labelsService: LabelsService, public voice: VoiceNotesService) { }

  @ViewChild("main") main!: ElementRef<HTMLDivElement>
  //? Placeholder  ----------------------------------------------------
  @ViewChild("notePlaceholder") notePlaceholder!: ElementRef<HTMLDivElement>
  //? note  -----------------------------------------------------
  @ViewChild("noteMain") noteMain!: ElementRef<HTMLDivElement>
  @ViewChild("noteContainer") noteContainer!: ElementRef<HTMLDivElement>
  @ViewChild("noteTitle") noteTitle!: ElementRef<HTMLDivElement>
  @ViewChild("noteBody") noteBody?: ElementRef<HTMLDivElement>
  @ViewChild("notePin") notePin!: ElementRef<HTMLDivElement>
  @ViewChild("imageInput") imageInput!: ElementRef<HTMLInputElement>
  @ViewChild("attachmentInput") attachmentInput!: ElementRef<HTMLInputElement>
  @ViewChild("drawingCanvas") drawingCanvas?: ElementRef<HTMLCanvasElement>
  @ViewChild("drawingWrap") drawingWrap?: ElementRef<HTMLDivElement>
  //? checkbox  -----------------------------------------------------
  @ViewChild("cboxInput") cboxInput!: ElementRef<HTMLDivElement>
  checklistBlocks: { id: string; showText: boolean }[] = []
  private activeChecklistId = DEFAULT_CHECKLIST_ID
  private checklistDrafts() {
    return Array.from(this.noteContainer?.nativeElement.querySelectorAll<HTMLDivElement>('[data-checklist-draft]') || [])
  }
  get cboxPh(): ElementRef<HTMLDivElement> | undefined {
    const drafts = this.checklistDrafts()
    const el = drafts.find(el => el.dataset['checklistDraft'] === this.activeChecklistId) || drafts[0]
    return el ? new ElementRef(el) : undefined
  }
  activateChecklist(id: string) { this.activeChecklistId = id }
  private bodyAfterChecklist(id: string) {
    return this.editorBodies().find(body => body.dataset['bodyAfter'] === id)
  }
  @ViewChild("moreMenuTtBtn") moreMenuTtBtn?: ElementRef<HTMLDivElement> // needed in the html
  //? -----------------------------------------------------
  @Input() isEditing = false
  @Input() noteToEdit: NoteI = {} as NoteI
  @Input() autoOpenImagePicker = false
  //? -----------------------------------------------------
  checkBoxes: CheckboxI[] = []
  images: NoteImageI[] = []
  attachments: NoteAttachmentI[] = []
  pendingAttachmentFiles: File[] = []
  isUploadingAttachment = false
  readonly attachmentAccept = [
    '.pdf', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx',
    '.txt', '.csv', '.md', '.json', '.xml',
    '.zip', '.rar', '.7z', '.gz', '.tar',
    '.odt', '.ods', '.odp',
    '.m4a', '.mp3', '.wav', '.ogg', '.aac', '.flac'
  ].join(',')
  labels: LabelI[] = []
  private labelsDirty = false
  binderName = ''
  binderMenuError = ''
  private selectedSharedBinder?: NoteI['sharedBinder']
  private sharedBinderChoiceMade = false
  isArchived = false
  isTrashed = false
  isCboxCompletedListCollapsed = false
  private completedCollapsedByList: Record<string, boolean> = Object.create(null)
  showTextFormatting = false
  showSelectionFormatting = false
  selectionFormattingStyle: Record<string, string> = {}
  private bodyEditVersion = 0
  private codeEditBefore?: ChecklistModeSnapshot
  private textHistoryTarget?: HTMLElement
  private textSelectionFrame?: number
  private textSelectionPointer?: number
  private textSelectionTouch = false
  private readonly textSelectionChangeHandler = () => {
    this.rememberBodySelection()
    this.scheduleSelectionFormattingUpdate()
  }
  private readonly textSelectionRepositionHandler = () => this.scheduleSelectionFormattingUpdate()
  noteBodyHasContent = false
  private cboxHistory: CheckboxI[][] = []
  private cboxHistoryIndex = -1
  private lastCboxStructuralChangeAt = 0
  private lastCboxTextInputAt = 0
  private cboxTextDirty = false
  private cboxHistoryRedoMode = false
  private cboxSuggestionEligibleIds = new Set<number>()
  private cboxSuggestionDraftValues = new Map<number, string>()
  private dismissedCboxSuggestionIds = new Set<number>()
  activeCboxSuggestionRowId?: number
  private cboxSuggestionBlurTimer?: ReturnType<typeof setTimeout>
  isCbox = new BehaviorSubject<boolean>(false)
  inputLength = new BehaviorSubject<InputLengthI>({ title: 0, body: 0, cb: 0 })
  collaboratorUsers: ShareUserI[] = []
  selectedCollaboratorIds: number[] = []
  viewOnlyCollaboratorIds: number[] = []
  accessSheetUserId: number | null = null
  readonly usesAccessSheet = usesCollaboratorAccessSheet
  collaboratorSources: ShareUserI[] = []
  collaboratorLoading = false
  
  // Reminder State
  showReminderPicker = false
  customPickerOpen = false
  customDate = ''
  customTime = ''
  get calendarWeekdays() { return uiWeekdays(); }
  calendarMonth = this.startOfMonth(new Date())
  customTimePicker: any
  customTimePickerInput?: HTMLInputElement
  pendingReminderDate: Date | null = null
  pendingReminderRepeatRule: ReminderRepeatRule | null = null
  pendingReminderLocation: { locationName: string; latitude: number; longitude: number; radiusMeters: number; timezone: string; locationTrigger: LocationTrigger } | null = null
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
  showReminderTypeDialog = false
  showReminderDateDialog = false
  showReminderLocationDialog = false
  placeDialogView: PlaceDialogView = 'choose'
  locationState: 'idle' | 'resolved' | 'ambiguous' | 'permission' | 'notFound' = 'idle'
  locationPhrase = ''
  resolvedLocation: ResolvedLocation | null = null
  locationMapPreview = ''
  showLocationMap = false
  locationMapCenter: { latitude: number; longitude: number } | null = null
  locationMapError = ''
  mapPinName = ''
  private locationMapRequest = 0
  private locationSearchRequest = 0
  candidates: ResolvedLocation[] = []
  resolving = false
  permissionReason = ''
  showAndroidBackgroundLocationEducation = false
  androidLocationEducationMode: 'foreground' | 'background' = 'background'
  androidBackgroundLocationMessage = ''
  savedPlaces: LocationSavedPlace[] = []
  savedPlacesLoading = false
  savedPlacesError = ''
  savedPlacesSearch = ''
  locationTrigger: LocationTrigger = 'arrive'
  addPlaceName = ''
  addPlaceType: SavedPlaceType = 'other'
  addPlaceRadiusMeters = 100
  addPlaceSaving = false
  editingSavedPlace: LocationSavedPlace | null = null
  private savedPlaceReturnView: 'choose' | 'manage' = 'choose'
  swipingPlaceId: number | null = null
  readonly savedPlaceTypes: SavedPlaceType[] = ['home', 'work', 'gym', 'other']
  readonly placeTypeLabels: Record<SavedPlaceType, string> = { home: 'input.home', work: 'input.work', gym: 'input.gym', other: 'common.other' }
  readonly savedPlaceRadii = [100, 250, 500, 1000]
  currentLocation: { latitude: number; longitude: number } | null = null
  currentLocationLoading = false
  private placeSwipeStartPoint?: { id: number; x: number; y: number }
  private placeSwipeMoved = false
  private pendingAndroidLocationReminder: { location: ResolvedLocation; trigger: LocationTrigger } | null = null
  private pendingAndroidLocationSearch: { view: PlaceDialogView; map?: boolean } | null = null
  private androidBackgroundLocationResumeHandler?: () => void
  private androidBackgroundLocationFocusHandler?: () => void
  private androidBackgroundLocationResumeRunning = false
  collaboratorError = ''
  isSavingCollaborators = false
  labelMenuError = ''
  pattern: string | null = null
  illustrationBackground = ''
  illustrationBase = ''
  hasBackgroundImage = false
  isDrawingNote = false
  isDrawingFullscreen = false
  // Keep the text area visible for a mixed text/checklist note, even when the
  // user momentarily clears its text while editing.
  isHybridNote = false
  showTextAfterChecklist = false
  private checklistModeUndo: ChecklistModeChange[] = []
  private checklistModeRedo: ChecklistModeChange[] = []
  private bodyIndentUndo: BodyIndentChange[] = []
  private bodyIndentRedo: BodyIndentChange[] = []
  // Set by Escape in a note body: the next Tab or Shift+Tab moves focus.
  private tabMovesFocus = false
  drawingTool: DrawingTool = 'pen'
  drawingBackground: 'square' | 'dots' | 'rules' | 'none' = 'rules'
  showDrawingBackgroundMenu = false
  showDrawingMoreMenu = false
  private newDrawingPending = false
  showDrawingEraserMenu = false
  drawingOpenToolMenu?: 'pen' | 'marker' | 'highlighter'
  drawingColors = ['#000000', '#ff4b55', '#ffb52e', '#20bf55', '#26a7df', '#bd10e0', '#8d6e63', '#ffffff', '#b3261e', '#f57c00', '#558b2f', '#0b5c99', '#8e24aa', '#4e342e', '#9eb0b9', '#f5367a', '#ff674d', '#aeea00', '#3454f4', '#6f4df6', '#35d7b7', '#d5e1e5', '#f8b5cf', '#ffc8b8', '#eef4bd', '#a8b7e8', '#d1c4e9', '#b2dfdb']
  drawingSizes = [2, 4, 7, 10, 14, 19, 25]
  drawingEraserSizes = [4, 8, 12, 16, 24, 32, 48]
  drawingEraserSize = 24
  drawingToolOptions = {
    pen: { color: '#202124', size: 4 },
    marker: { color: '#ff4b55', size: 7 },
    highlighter: { color: '#fbbc04', size: 19 }
  }
  drawingSelection?: DrawingSelection
  drawingSelectionStyle: Record<string, string> = {}
  drawingHistory: string[] = []
  drawingHistoryIndex = -1
  private isDrawing = false
  private drawingLastPoint?: DrawingPoint
  private drawingResize?: ResizeObserver
  private drawingSelectionStart?: DrawingPoint
  // `base` is the drawing without the lifted piece. Each step redraws it and
  // places the piece on top, so nothing the piece passes over is erased.
  private movingSelection?: { canvas: HTMLCanvasElement, base: HTMLCanvasElement, offset: DrawingPoint, lastRect: DrawingSelection, handle?: string, aspectRatio?: number, fixedPoint?: DrawingPoint }
  draggedInlineImage?: HTMLElement
  draggedInlineObject?: HTMLElement
  draggedCboxId?: number;
  dragReadyCboxId?: number;
  cboxDragOrderChanged = false;
  cboxDragImage?: HTMLElement;
  cboxDragImageOffset = { x: 0, y: 0 };
  private cboxTouchTimer?: ReturnType<typeof setTimeout>;
  private cboxTouchDragging = false;
  private cboxTouchIsDone = false;
  private cboxTouchStartX = 0;
  private cboxTouchStartY = 0;
  private cboxTouchIndentHandled = false;
  private cboxTouchStartIndent = 0;
  // Sideways drift made while moving a row up or down, which isn't an indent.
  private cboxDragDrift = { left: 0, right: 0 };
  // The rows before this drag started indenting, for when it turns into a move.
  private cboxesBeforeDragIndent?: CheckboxI[];
  private pendingCboxFocusPoint?: { id: number, x: number, y: number };
  private pendingCboxFocusRange?: Range;
  private cboxTextTouch?: ChecklistTextTouch;
  private bodyLinkTouch?: { body: HTMLElement; href: string; identifier: number; x: number; y: number; held: boolean; timer?: ReturnType<typeof setTimeout> };
  private cboxTextHoldTimer?: ReturnType<typeof setTimeout>;
  // Restore editing before native long-press recognition, without focusing.
  private static readonly CBOX_TEXT_HOLD_MS = 300;
  private lastCboxTouchToggleAt = 0;
  activePointers: Map<number, { x: number, y: number }> = new Map();
  drawingTransform = { scale: 1, x: 0, y: 0 };
  private isPanning = false;
  private initialPinchDistance?: number;
  private initialPinchScale?: number;
  private initialPinchMidpoint?: DrawingPoint;
  private initialPinchTranslate?: { x: number, y: number };
  activeEditors: any[] = [];
  autoSaveSubject = new Subject<number>();
  autoSaveSubscription?: Subscription;
  coEditSubscription?: Subscription;
  notesListSubscription?: Subscription;
  mobileComposerSubscription?: Subscription;
  widgetCreateSubscription?: Subscription;
  closeMobileComposerSubscription?: Subscription;
  preferencesSubscription?: Subscription;
  private saveQueue: Promise<boolean | void> = Promise.resolve();
  private lockChangePending = false;
  private editorGeneration = 0;
  private newNoteId?: number;
  private newNoteSyncId?: string;
  private backgroundSaveHandles: PluginListenerHandle[] = [];
  private lastBodyRange?: Range
  private destroyed = false
  private editorPreviewGeneration = 0
  private editorLinkDecorationFrame?: number
  private saveBaselineSnapshot?: string
  private lastExternalUpdateSnapshot?: string
  mobileComposeMode = false
  mobileNewNoteStarterDismissed = false
  lastEditedTime = ''
  showCreatedTime = false

  @HostListener('document:click')
  dismissCreatedTime() { this.showCreatedTime = false; }
  //
  moreMenuEls = {
    delete: {
      disabled: true,
    },
    copy: {
      disabled: true,
    },
  }
  //? placeholder  --------------------------------------------------

  toggleNoteVisibility(condition: boolean) {
    if (condition) {
      if (!this.isEditing && this.noteMain.nativeElement.hidden && !this.currentNoteId()) {
        const color = this.preferences?.value.defaultNoteColor || ''
        this.noteMain.nativeElement.style.backgroundColor = color
        this.noteMain.nativeElement.style.borderColor = color
        this.updateTextColor(color)
      }
      this.notePlaceholder.nativeElement.hidden = true; this.noteMain.nativeElement.hidden = false
    } else {
      this.cancelCboxTextTouch()
      this.notePlaceholder.nativeElement.hidden = false; this.noteMain.nativeElement.hidden = true
    }
  }

  notePhClick() {
    this.toggleNoteVisibility(true)
    if (this.isCbox.value) this.cboxPh?.nativeElement.focus()
    else this.noteBody?.nativeElement.focus()
    if (!this.isEditing) {
      this.mobileNewNoteStarterDismissed = false
      this.inputLength.next({ title: 0, body: 0, cb: 0 })
      document.addEventListener('mousedown', this.mouseDownEvent)
    }
    // Cached/note-derived catalogs can contain another note's selection flags.
    // Start unselected; innerData applies only the opened note's own labels.
    this.labels = this.Shared.label.list.map(label => ({ ...label, added: false }))
    this.labelsDirty = false
    if (!this.isEditing) this.preselectRouteLabel()
    this.binderName = this.isEditing ? (this.noteToEdit.binder || '') : this.currentRouteBinder()
    /*
    the correct way is to use `mousedown` because : 
    https://www.javascripttutorial.net/javascript-dom/javascript-mouse-events/
    click & mouseup, wont get the job done.
    when u try to select a text, and you loose the click btn outside `notesContainer`,
    `closeNote()` will be called
    https://prnt.sc/Wu_19wKRAYig
    */
  }

  mouseDownEvent = async (event: Event) => {
    if (this.isEditing) return
    const el = this.main.nativeElement
    const target = event.target as HTMLElement
    
    // Check for open tooltips or pickers
    const isTooltipOpen = !!document.querySelector('[data-is-tooltip-open="true"]')
    const isPickerClick = !!target.closest('.reminder-picker') || 
                          !!target.closest('.tp-ui-modal') || 
                          !!target.closest('.tp-ui-wrapper')
    const isInsideNote = el.contains(target)
    
    // Special check for elements outside app-root (like TimepickerUI modals)
    const appRoot = document.querySelector('app-root')
    const isOutsideApp = appRoot && !appRoot.contains(target)

    // If clicking inside the note, an open tooltip, our pickers, or outside the app (modals), DO NOT close.
    if (isInsideNote || isTooltipOpen || isPickerClick || isOutsideApp) {
      return
    }

    // Otherwise, save and close once the click is over. Closing here collapsed
    // the composer while the button was still down, so the notes moved under
    // the pointer and the click missed the note it was aimed at (#239).
    document.addEventListener('mouseup', () => setTimeout(() => void this.saveAndCloseComposer(), 0), { once: true })
  }

  private async saveAndCloseComposer() {
    if (this.isEditing || this.noteMain.nativeElement.hidden) return
    const saved = await this.saveNote()
    if (saved === false) return
    this.closeNote()
  }

  closeNote() {
    this.teardownDrawingResize()
    this.toggleNoteVisibility(false)
    this.mobileComposeMode = false
    this.unlockBodyScroll()
    document.removeEventListener('mousedown', this.mouseDownEvent)
    this.reset()
  }

  openMobileComposer() {
    if (this.isEditing) return
    void this.voice.refresh()
    this.mobileComposeMode = true
    this.lockBodyScroll()
    this.notePhClick()
  }

  private async openWidgetComposer(request: WidgetCreateRequest) {
    if (this.isEditing) return
    try {
      if (!this.noteMain.nativeElement.hidden) {
        const saved = await this.saveNote()
        if (saved === false) return
        if (!this.noteMain.nativeElement.hidden) this.closeNote()
      }

      // Desktop New drawing also uses this request path. Do not lock the body
      // or apply a phone-only fullscreen layout to the desktop composer.
      const desktop = Capacitor.getPlatform() === 'web' && !shouldUseFullscreenNoteEditor()
      if (desktop) this.notePhClick()
      else this.openMobileComposer()
      this.mobileNewNoteStarterDismissed = true
      if (request.type === 'checklist') this.startMobileChecklist()
      else if (request.type === 'drawing') this.startMobileDrawing()
      else requestAnimationFrame(() => this.noteBody?.nativeElement.focus())
      if (request.type === 'plain' && request.quickAdd) this.fillQuickAdd(request)

      this.cd.detectChanges()
      await new Promise<void>(resolve => {
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
      })
      if (desktop) {
        const navbar = document.querySelector('app-navbar .navbar')?.getBoundingClientRect()
        const top = this.main.nativeElement.getBoundingClientRect().top + window.scrollY
        window.scrollTo({ top: Math.max(0, top - Math.max(0, navbar?.bottom || 0) - 16) })
      }
      const openedInRequestedMode = (desktop ? !this.mobileComposeMode : this.mobileComposeMode)
        && !this.noteMain.nativeElement.hidden
        && (request.type !== 'checklist' || this.isCbox.value)
        && (request.type !== 'drawing' || this.isDrawingNote)
        && (request.type !== 'plain' || (!this.isCbox.value && !this.isDrawingNote))
      if (openedInRequestedMode) this.Shared.widgetComposerOpened.next(request)
    } catch (error) {
      console.warn('Could not open widget quick-create composer', error)
    }
  }

  // A note filled in from a quick add link, saved as soon as it opens.
  private fillQuickAdd({ title = '', bodyHtml = '', quickAdd }: WidgetCreateRequest) {
    this.noteTitle.nativeElement.textContent = title
    this.setEditorBodyHtml(bodyHtml)
    this.hydrateEditorLinkPreviews()
    this.updateInputLength({ title: this.noteTitle.nativeElement.innerHTML.length, body: this.noteBody?.nativeElement.innerHTML.length || 0 })
    const colour = quickAdd?.color ? (bgColors as Record<string, string>)[quickAdd.color] : ''
    if (colour) {
      this.noteMain.nativeElement.style.backgroundColor = colour
      this.noteMain.nativeElement.style.borderColor = colour
      this.updateTextColor(colour)
    }
    const pattern = validNotePattern(quickAdd?.pattern)
    if (pattern) {
      this.pattern = pattern
      this.applyBackgroundImage('')
    }
    void this.saveQuickAdd(!!quickAdd?.closeWhenSaved, quickAdd?.labels || [])
  }

  // Say it's saved as soon as it's saved in this browser. A window opened just
  // for it (by the browser extension) then closes once the note has also
  // reached the server, which can take longer when Kept first syncs on opening,
  // unless the user moves the mouse in it or types: then it stays open for them
  // to add to the note.
  quickAddSaved = false

  private async saveQuickAdd(closeWindow: boolean, labels: string[]) {
    const generation = this.editorGeneration
    let stay = false
    const keepOpen = (event: Event) => {
      // Ignore the mouse move browsers send when the window opens under the pointer.
      if (!(event instanceof MouseEvent && event.type === 'pointermove' && !event.movementX && !event.movementY)) stay = true
    }
    const events = ['pointermove', 'pointerdown', 'keydown', 'wheel', 'touchstart']
    if (closeWindow) for (const type of events) window.addEventListener(type, keepOpen, { capture: true, passive: true })
    try {
      if (labels.length && !this.inheritsSharedOrganization('labels')) {
        for (const name of labels) await this.addQuickAddLabel(name)
        if (this.destroyed || generation !== this.editorGeneration) return
      }
      const saved = await this.saveNote(false)
      const syncId = this.newNoteSyncId
      if (saved === false || !syncId || this.destroyed || generation !== this.editorGeneration) return
      const sent = this.notesService.waitUntilSent(syncId, 30000)
      this.quickAddSaved = true
      this.cd.detectChanges()
      await new Promise(resolve => setTimeout(resolve, 1950))
      if (this.destroyed) return
      this.quickAddSaved = false
      this.cd.detectChanges()
      if (closeWindow && await sent && !stay && !this.destroyed && generation === this.editorGeneration) window.close()
    } finally {
      for (const type of events) window.removeEventListener(type, keepOpen, { capture: true })
    }
  }

  mobileBack() {
    void this.saveNote()

  }

  // `items`: rows to start the list with (a pasted list). Returns whether a
  // list was inserted.
  insertChecklist(items?: ChecklistPasteItem[]): boolean {
    if (document.activeElement?.matches('.kept-code-input')) return false
    const selected = window.getSelection()?.anchorNode
    if ((selected?.nodeType === 1 ? selected as Element : selected?.parentElement)?.closest('pre, code')) return false
    const focused = this.textHistoryTarget?.closest<HTMLElement>('[data-checklist-id]')
    if (!items && focused?.isConnected && this.noteContainer.nativeElement.contains(focused) && !this.bodyContaining(this.lastBodyRange?.commonAncestorContainer)) {
      this.activeChecklistId = focused.dataset['checklistId'] || DEFAULT_CHECKLIST_ID
      this.cboxPh?.nativeElement.focus()
      return false
    }
    const before = this.checklistModeSnapshot()
    const body = this.activeBody()
    const parts = this.editorBodyParts()
    const bodyIndex = body?.dataset['bodyAfter']
      ? parts.findIndex(part => part.type === 'checklist' && part.id === body.dataset['bodyAfter']) + 1 : 0
    const split = this.splitBodyAtCursor()
    const id = createUuid()
    const taken = new Set(before.checkBoxes.map(row => row.id))
    const rows = (items?.length ? items : [{ text: '', done: false, indentLevel: 0 }]).map(item => ({
      id: this.newChecklistItemId(taken), listId: id, data: checklistItemHtml(item.text), done: item.done, indentLevel: item.indentLevel }))
    parts.splice(bodyIndex, 1, { type: 'text', html: split.before }, { type: 'checklist', id }, { type: 'text', html: split.after })
    this.activeChecklistId = id
    this.applyChecklistModeSnapshot({ ...before, bodyHtml: serializeChecklistBody(parts),
      checkBoxes: [...before.checkBoxes, ...rows],
      isCbox: true, isHybridNote: this.hasMeaningfulBody(parts[0].type === 'text' ? parts[0].html : '') })
    this.recordChecklistModeChange(before)
    const row = this.noteContainer.nativeElement.querySelector<HTMLDivElement>(`[data-cbox-id="${rows[rows.length - 1].id}"]`)
    if (row) {
      const caret = document.createRange(); caret.selectNodeContents(row); caret.collapse(false)
      this.focusCboxAtRange(row, caret)
    }
    return true
  }

  // The checklist the cursor is in, if any. The toolbar's checklist button is
  // then highlighted and removes that list instead of adding one (#173).
  cursorChecklistId(): string | null {
    const target = this.textHistoryTarget
    if (!this.isCbox.value || !target?.isConnected || !this.noteContainer?.nativeElement.contains(target)) return null
    return target.closest<HTMLElement>('[data-checklist-id]')?.dataset['checklistId'] || null
  }

  // How many items removing a list takes with it: its rows with text, plus
  // an item typed in its "List item" row but not yet added.
  checklistItemCount(listId: string | null): number {
    if (!listId) return 0
    const hasText = (html?: string | null) => !!String(html || '').replace(/<[^>]*>/g, '').replace(/&nbsp;| /g, ' ').trim()
    const draft = this.checklistDrafts().find(el => el.dataset['checklistDraft'] === listId)
    return this.checkBoxes.filter(cb => checklistId(cb) === listId && hasText(cb.data)).length + (hasText(draft?.innerHTML) ? 1 : 0)
  }

  // "Remove checklist (3 items)", so the impact is clear before removing.
  removeChecklistLabel(listId: string | null) {
    const count = this.checklistItemCount(listId)
    return count ? uiPlural('input.remove_checklist_count', count) : uiText('input.remove_checklist')
  }

  // Keyboard use of a list's ··· menu: Enter or Space activates the focused
  // item like a click, Escape closes the menu. Focus returns to the ···
  // button when the action leaves nothing focused.
  checklistMenuKey(event: KeyboardEvent, menu: HTMLDivElement, button: HTMLElement) {
    const item = (event.target as HTMLElement | null)?.closest<HTMLElement>('[role="menuitem"]')
    if (event.key === 'Escape') this.Shared.closeTooltip(menu)
    else if ((event.key === 'Enter' || event.key === ' ') && item) item.click()
    else return
    event.preventDefault()
    event.stopPropagation()
    const focused = document.activeElement
    if (button.isConnected && (!focused || focused === document.body || !focused.isConnected || menu.contains(focused))) button.focus()
  }

  checklistToggleLabel() {
    const id = this.cursorChecklistId()
    return id ? this.removeChecklistLabel(id) : uiText('input.insert_checklist')
  }

  toggleChecklist() {
    const id = this.cursorChecklistId()
    if (id) this.removeChecklistWithUndo(id)
    else this.insertChecklist()
  }

  // Removes the list the cursor is in; a snackbar offers Undo (the toolbar's
  // Undo works too). The cursor moves to the text where the list was.
  removeChecklistWithUndo(id: string) {
    const index = this.removeChecklist(id)
    if (index < 0) return
    const listBefore = this.checklistBlocks[index - 1]?.id
    const body = listBefore ? this.bodyAfterChecklist(listBefore) : this.noteBody?.nativeElement
    // An empty text section is hidden: use the nearest list's new-item row.
    const draft = this.checklistDrafts().find(el => el.dataset['checklistDraft'] === (listBefore || this.checklistBlocks[0]?.id))
    const target = body?.getClientRects().length ? body : draft
    if (target) {
      target.focus()
      const caret = document.createRange(); caret.selectNodeContents(target); caret.collapse(false)
      const selection = window.getSelection(); selection?.removeAllRanges(); selection?.addRange(caret)
    }
    try {
      Snackbar.show({ pos: 'bottom-left', text: uiText('input.checklist_removed'), actionText: uiText('common.undo'), duration: 5000,
        onActionClick: () => { this.stepChecklistModeHistory('undo') } })
    } catch {}
  }

  // Backspace or Delete in a list with nothing in it removes the list, like
  // deleting an empty line: from its new-item row when it has no items, or
  // from its only item when that is empty (and nothing is typed below it).
  // The caret goes to where the list was. Undo brings it back.
  private removeEmptyChecklistFrom(field: HTMLDivElement): boolean {
    const draftId = field.dataset['checklistDraft']
    const listId = draftId ?? checklistId(this.checkBoxes.find(row => row.id === Number(field.dataset['cboxId'])))
    if (!listId || this.hasMeaningfulBody(field.innerHTML)) return false
    const rows = this.checkBoxes.filter(row => checklistId(row) === listId)
    if (draftId === undefined) {
      if (rows.length !== 1 || rows[0].id !== Number(field.dataset['cboxId'])) return false
      const draft = this.checklistDrafts().find(el => el.dataset['checklistDraft'] === listId)
      if (this.hasMeaningfulBody(draft?.innerHTML)) return false
    } else if (rows.length) return false

    const parts = this.editorBodyParts()
    const index = parts.findIndex(part => part.type === 'checklist' && part.id === listId)
    const above = parts[index - 1]
    // Joining keeps the text above as the start of the merged text.
    const aboveNodes = above?.type === 'text' && this.hasMeaningfulBody(above.html) ? this.htmlNodeCount(above.html) : 0
    const position = this.removeChecklist(listId)
    if (position < 0) return false
    this.cd.detectChanges()

    const listBefore = this.checklistBlocks[position - 1]?.id
    const body = listBefore ? this.bodyAfterChecklist(listBefore) : this.noteBody?.nativeElement
    // An empty text section is hidden: use the nearest list's new-item row.
    const draft = this.checklistDrafts().find(el => el.dataset['checklistDraft'] === (listBefore || this.checklistBlocks[0]?.id))
    const target = body?.getClientRects().length ? body : draft
    if (!target) return true
    target.focus()
    const caret = document.createRange()
    // The end of the text that was above the list, or the end of the field.
    const last = target === body && aboveNodes <= target.childNodes.length ? target.childNodes[aboveNodes - 1] : undefined
    if (last?.nodeType === 1 && !/^(BR|IMG|HR)$/.test(last.nodeName)) caret.selectNodeContents(last)
    else if (last?.nodeType === 3) caret.setStart(last, last.textContent?.length || 0)
    else if (last) caret.setStartAfter(last)
    else caret.selectNodeContents(target)
    caret.collapse(!last && target === body && aboveNodes === 0)
    const selection = window.getSelection()
    selection?.removeAllRanges()
    selection?.addRange(caret)
    return true
  }

  private htmlNodeCount(html: string) {
    const div = createNoteHtmlContainer()
    div.innerHTML = sanitizeNoteHtml(html)
    return div.childNodes.length
  }

  // Removes a whole checklist (#173): its rows go, the text above and below it
  // joins up, and the note becomes a plain note when no checklist is left.
  // Recorded for Undo. Returns the list's position among the checklists, or -1.
  removeChecklist(id: string): number {
    return this.replaceChecklist(id, () => '')
  }

  // Turns a list into lines of text where it was, one per item in the order
  // shown (checked state and nesting aren't kept). Undo brings it back.
  convertChecklistToText(id: string, tooltipEl?: HTMLDivElement) {
    if (tooltipEl) this.Shared.closeTooltip(tooltipEl)
    this.replaceChecklist(id, before => {
      const rows = before.checkBoxes.filter(row => checklistId(row) === id)
      const shown = this.preferences.value.moveCompletedChecklistItemsToBottom
        ? [...rows.filter(row => !row.done), ...rows.filter(row => row.done)] : rows
      return [...shown.map(row => String(row.data || '')), before.drafts?.[id] || '']
        .filter(html => this.notePlainText(html)).map(html => `<div>${html}</div>`).join('')
    })
  }

  private replaceChecklist(id: string, text: (before: ChecklistModeSnapshot) => string): number {
    const before = this.checklistModeSnapshot()
    const parts = this.editorBodyParts()
    const index = parts.findIndex(part => part.type === 'checklist' && part.id === id)
    if (index < 1) return -1
    const above = parts[index - 1], below = parts[index + 1]
    parts.splice(index - 1, below ? 3 : 2, { type: 'text', html: this.joinBodyHtml(
      this.joinBodyHtml(above.type === 'text' ? above.html : '', text(before)), below?.type === 'text' ? below.html : '') })
    const remaining = parts.filter(part => part.type === 'checklist')
    const { [id]: _removed, ...drafts } = before.drafts || {}
    this.applyChecklistModeSnapshot({ ...before, bodyHtml: serializeChecklistBody(parts),
      checkBoxes: before.checkBoxes.filter(row => checklistId(row) !== id), drafts,
      isCbox: remaining.length > 0,
      isHybridNote: remaining.length > 0 && this.hasMeaningfulBody(parts[0].type === 'text' ? parts[0].html : '') })
    if (this.activeChecklistId === id) this.activeChecklistId = remaining[0]?.type === 'checklist' ? remaining[0].id : DEFAULT_CHECKLIST_ID
    this.recordChecklistModeChange(before)
    return (index - 1) / 2
  }

  // What a list's ··· menu can do with it right now.
  canSortChecklist(listId: string) {
    return this.checkBoxes.filter(cb => checklistId(cb) === listId).length > 1
  }

  hasCheckedChecklistItems(listId: string) {
    return this.checkBoxes.some(cb => cb.done && checklistId(cb) === listId)
  }

  // The text that was above and below a removed checklist, as one body: on
  // separate lines, without adding a blank line between blocks.
  private joinBodyHtml(above: string, below: string) {
    if (!this.hasMeaningfulBody(below)) return above
    if (!this.hasMeaningfulBody(above)) return below
    const endsBlock = /(<\/(div|p|pre|ul|ol|li|h[1-6]|blockquote|table)>|<hr[^>]*>|<br\s*\/?>)\s*$/i.test(above)
    const startsBlock = /^\s*<(div|p|pre|ul|ol|h[1-6]|blockquote|table|hr)\b/i.test(below)
    return endsBlock || startsBlock ? above + below : `${above}<br>${below}`
  }

  private recordChecklistModeChange(before: ChecklistModeSnapshot) {
    this.checklistModeUndo.push({ before, after: this.checklistModeSnapshot() })
    if (this.checklistModeUndo.length > 30) this.checklistModeUndo.shift()
    this.checklistModeRedo = []
  }

  addChecklistText(after = false, id = this.checklistBlocks[this.checklistBlocks.length - 1]?.id) {
    if (after) {
      const block = this.checklistBlocks.find(block => block.id === id)
      if (block) block.showText = true
      this.showTextAfterChecklist = true
    } else this.isHybridNote = true
    this.cd.detectChanges()
    ;(after ? this.bodyAfterChecklist(id) : this.noteBody?.nativeElement)?.focus()
  }

  noteContainerClicked(event: MouseEvent) {
    if (!this.isCbox.value || event.target !== this.noteContainer.nativeElement) return
    const lists = Array.from(this.noteContainer.nativeElement.querySelectorAll<HTMLElement>('[data-checklist-id]'))
    const previous = lists.filter(list => list.getBoundingClientRect().top <= event.clientY).pop()
    const id = previous?.dataset['checklistId']
    this.addChecklistText(!!previous, id)
    const body = previous ? this.bodyAfterChecklist(id!) : this.noteBody?.nativeElement
    if (!body) return
    const caret = document.createRange(); caret.selectNodeContents(body); caret.collapse(false)
    const selection = window.getSelection(); selection?.removeAllRanges(); selection?.addRange(caret)
  }

  private editorBodies(): HTMLDivElement[] {
    return Array.from(this.noteContainer?.nativeElement.querySelectorAll<HTMLDivElement>('.note-body[contenteditable="true"]') || [])
  }

  private bodyContaining(node?: Node | null) {
    return node ? this.editorBodies().find(body => body.contains(node)) : undefined
  }

  private activeBody() {
    const selection = window.getSelection()
    return this.bodyContaining(selection?.rangeCount ? selection.getRangeAt(0).commonAncestorContainer : undefined)
      || this.bodyContaining(this.lastBodyRange?.commonAncestorContainer)
      || this.noteBody?.nativeElement
  }

  private editorBodyParts(): ChecklistBodyPart[] {
    const parts: ChecklistBodyPart[] = [{ type: 'text', html: this.cleanEditorBodyForSave(this.noteBody?.nativeElement.innerHTML || '') }]
    if (this.isCbox.value) for (const block of this.checklistBlocks) {
      parts.push({ type: 'checklist', id: block.id }, { type: 'text', html: this.cleanEditorBodyForSave(this.bodyAfterChecklist(block.id)?.innerHTML || '') })
    }
    return parts
  }

  private editorBodyHtml() {
    return serializeChecklistBody(this.editorBodyParts())
  }

  private setEditorBodyHtml(html: string, preserveCursor = false) {
    const parts = checklistBodyParts(html, this.checkBoxes, !!this.isCbox.value)
    let leading = ''
    const blocks: { id: string; html: string; showText: boolean }[] = []
    for (const part of parts) {
      if (part.type === 'checklist') blocks.push({ id: part.id, html: '', showText: false })
      else if (blocks.length) blocks[blocks.length - 1].html += part.html
      else leading += part.html
    }
    this.isHybridNote = this.hasMeaningfulBody(leading) || (preserveCursor && this.isHybridNote)
    this.checklistBlocks = blocks.map(block => ({ id: block.id,
      showText: !!block.html || !!(preserveCursor && this.checklistBlocks.find(old => old.id === block.id)?.showText) }))
    this.showTextAfterChecklist = this.checklistBlocks.some(block => block.showText)
    // Flat rows stay contiguous by list, with globally unique IDs for widget ticks.
    if (blocks.length) this.checkBoxes = blocks.flatMap(block => this.checkBoxes.filter(row => checklistId(row) === block.id))
    this.cd.detectChanges()
    const values: [HTMLDivElement | undefined, string][] = [[this.noteBody?.nativeElement, leading],
      ...blocks.map(block => [this.bodyAfterChecklist(block.id), block.html] as [HTMLDivElement | undefined, string])]
    for (const [body, content] of values) {
      if (!body) continue
      if (preserveCursor && this.cleanEditorBodyForSave(body.innerHTML) === this.auth.canonicalImageHtml(content)) continue
      const decorated = sanitizeNoteHtml(this.decorateLinksForEditor(content))
      if (preserveCursor) this.updateHtmlWithCursorPreservation(body, decorated)
      else body.innerHTML = decorated
    }
    this.noteBodyHasContent = this.hasVisibleNoteBodyContent(this.noteBody?.nativeElement)
  }

  private splitBodyAtCursor() {
    const body = this.activeBody()
    if (!body) return { before: this.editorBodyHtml(), after: '' }
    const selection = window.getSelection()
    const selected = selection?.rangeCount ? selection.getRangeAt(0) : undefined
    const saved = selected && body.contains(selected.commonAncestorContainer) ? selected
      : this.lastBodyRange && body.contains(this.lastBodyRange.commonAncestorContainer) ? this.lastBodyRange : undefined
    const caret = saved?.cloneRange() || document.createRange()
    if (!saved) caret.selectNodeContents(body)
    caret.collapse(saved ? true : false)
    const prefix = document.createRange()
    prefix.selectNodeContents(body)
    prefix.setEnd(caret.startContainer, caret.startOffset)
    const suffix = document.createRange()
    suffix.selectNodeContents(body)
    suffix.setStart(caret.startContainer, caret.startOffset)
    const serialize = (range: Range) => {
      const div = createNoteHtmlContainer()
      div.append(range.cloneContents())
      // A range at the edge of rich text can clone empty ancestor wrappers.
      if (!div.textContent && !div.querySelector('br, img, hr, table, .editor-link-preview-slot')) return ''
      return this.cleanEditorBodyForSave(div.innerHTML)
    }
    return { before: serialize(prefix), after: serialize(suffix) }
  }

  private checklistModeSnapshot(): ChecklistModeSnapshot {
    return {
      titleHtml: this.noteTitle?.nativeElement.innerHTML || '',
      bodyHtml: this.editorBodyHtml(),
      checkBoxes: this.currentCheckBoxesForSave(false),
      drafts: Object.fromEntries(this.checklistDrafts().map(el => [el.dataset['checklistDraft']!, el.innerHTML])),
      isCbox: this.isCbox.value, isHybridNote: this.isHybridNote, showTextAfterChecklist: this.showTextAfterChecklist
    }
  }

  private applyChecklistModeSnapshot(snapshot: ChecklistModeSnapshot) {
    if (this.noteTitle) this.noteTitle.nativeElement.innerHTML = sanitizeNoteHtml(snapshot.titleHtml)
    this.checkBoxes = this.cloneCheckBoxes(snapshot.checkBoxes)
    this.isHybridNote = snapshot.isHybridNote
    this.showTextAfterChecklist = snapshot.showTextAfterChecklist
    this.isCbox.next(snapshot.isCbox)
    this.resetCboxHistory()
    this.cd.detectChanges()
    this.setEditorBodyHtml(snapshot.bodyHtml)
    for (const el of this.checklistDrafts()) el.innerHTML = sanitizeNoteHtml(snapshot.drafts?.[el.dataset['checklistDraft']!] || '')
    this.hydrateEditorLinkPreviews()
    this.hydrateInlineImageButtons()
    this.updateInputLength({ body: snapshot.bodyHtml.length, cb: this.checkBoxes.length })
    this.queueAutosave()
  }

  private stepChecklistModeHistory(command: 'undo' | 'redo') {
    const from = command === 'undo' ? this.checklistModeUndo : this.checklistModeRedo
    const change = from[from.length - 1]
    if (!change) return false
    // Never replace edits made since the mode change (including remote edits).
    const expected = command === 'undo' ? change.after : change.before
    if (JSON.stringify(this.checklistModeSnapshot()) !== JSON.stringify(expected)) return false
    from.pop()
    this.applyChecklistModeSnapshot(command === 'undo' ? change.before : change.after)
    const to = command === 'undo' ? this.checklistModeRedo : this.checklistModeUndo
    to.push(change)
    return true
  }

  showMobileNewNoteStarters() {
    const length = this.inputLength.value
    return this.mobileComposeMode
      && !this.isEditing
      && !this.mobileNewNoteStarterDismissed
      && !this.isCbox.value
      && !this.isDrawingNote
      && !this.voiceSession
      && !(length.title || length.body || length.cb)
      && !this.images.length
      && !this.attachments.length
      && !this.pendingAttachmentFiles.length
  }

  startMobileChecklist() {
    this.mobileNewNoteStarterDismissed = true
    this.insertChecklist()
  }

  startMobileDrawing(event?: Event) {
    this.mobileNewNoteStarterDismissed = true
    this.openDrawingNote(event)
  }

  private dismissMobileNewNoteStarters() {
    if (this.mobileComposeMode && !this.isEditing) this.mobileNewNoteStarterDismissed = true
  }

  hasHybridBody(): boolean {
    return this.isHybridNote;
  }

  canFormatText(): boolean {
    return !this.isDrawingNote
  }

  private hasMeaningfulBody(value?: string | null, alreadySanitized = false) {
    if (!value) return false
    const div = createNoteHtmlContainer()
    div.innerHTML = alreadySanitized ? value : sanitizeNoteHtml(value)
    return (div.textContent || div.innerText || '').replace(/[\u200b-\u200d\ufeff]/g, '').trim().length > 0
      || !!div.querySelector('img, hr, table, .editor-link-preview-slot')

  }

  private hasVisibleNoteBodyContent(el?: HTMLDivElement | null) {
    if (!el || !el.firstChild) return false
    return (el.textContent || '').length > 0 || el.firstElementChild !== null
  }

  private elementHasMeaningfulContent(el: HTMLDivElement) {
    if ((el.textContent || '').replace(/[\u200b-\u200d\ufeff]/g, '').trim().length > 0) return true
    return !!el.querySelector('img, hr, table, .editor-link-preview-slot')
  }

  //? note  -----------------------------------------------------

  get canSaveNote(): boolean {
    return this.isEditing || !!this.currentNoteId() || this.isDrawingNote || !!(
      this.hasMeaningfulBody(this.noteTitle?.nativeElement.innerHTML)
      || this.editorBodies().some(body => this.hasMeaningfulBody(body.innerHTML))
      || this.checklistDrafts().some(draft => this.hasMeaningfulBody(draft.innerHTML))
      || this.pendingReminderDate || this.pendingReminderLocation

      || this.checkBoxes.length || this.images.length
      || this.attachments.length || this.pendingAttachmentFiles.length
    )
  }

  saveNote(closeAfterSave = true): Promise<boolean | void> {
    const generation = this.editorGeneration
    // Close, background events and typing can all request a save together.
    // Serialize them so a new note is created once and later saves update it.
    const save = this.saveQueue.then(() => {
      if (this.destroyed || generation !== this.editorGeneration) return
      return this.persistNote(closeAfterSave)
    }).catch(error => {
      if (!this.auth.isAuthExpiredError(error)) {
        console.error('Could not save note', error)
        this.showNoteSaveError()
      }
      return false
    })
    this.saveQueue = save
    return save
  }

  async toggleArchived() {
    if (this.isEditing && this.isSharedNoteForCurrentUser()) {
      Snackbar.show({ pos: 'bottom-left', text: uiText('notes.only_the_owner_can_archive_this_note'), duration: 4200 })
      return
    }
    const id = this.isEditing ? this.noteToEdit.id : undefined
    const archived = this.isArchived = !this.isArchived
    if (await this.saveNote() === false) {
      this.isArchived = !archived
      return
    }
    // Saving closes the note, so offer Undo as archiving from the list does.
    // A new note's message comes from persistNote.
    if (id) this.Shared.snackBar(archived ? { action: 'archived', opposite: 'unarchived' }
      : { action: 'unarchived', opposite: 'archived' }, { archived: !archived }, id)
  }

  private currentNoteId(): number | undefined {
    if (this.isEditing) return this.noteToEdit.id
    // Offline sync replaces temporary negative IDs with server IDs.
    return (this.newNoteSyncId && this.notesService.notesList$.value?.find(note => note.syncId === this.newNoteSyncId)?.id)
      || this.newNoteId
  }

  private async persistNote(closeAfterSave: boolean): Promise<boolean | void> {
    if (this.lockChangePending) return false
    if (closeAfterSave) this.cboxInput?.nativeElement.blur()
    // Closing the note while recording keeps the recording.
    if (closeAfterSave && this.voiceSession) await this.finishVoiceNote()
    const labelsForSave = await this.labelsForSave()
    if (this.isDrawingNote) this.syncDrawingImage()
    if (closeAfterSave && this.isCbox.value) for (const draft of this.checklistDrafts()) {
      if (!this.hasMeaningfulBody(draft.innerHTML)) continue
      this.activeChecklistId = draft.dataset['checklistDraft']!
      this.addCheckBoxFromPlaceholder()
    }
    let checkBoxesForSave: CheckboxI[] = this.currentCheckBoxesForSave(closeAfterSave)
    if (!closeAfterSave && this.isCbox.value) for (const draft of this.checklistDrafts()) {
      if (this.hasMeaningfulBody(draft.innerHTML)) checkBoxesForSave.push({
        id: this.newChecklistItemId(checkBoxesForSave.map(cb => cb.id)), listId: draft.dataset['checklistDraft'],
        data: draft.innerHTML, done: false, indentLevel: 0 })

    }
    const sharedTarget = !this.isEditing ? (this.sharedBinderChoiceMade ? this.selectedSharedBinder : this.sharedBinderFromRoute()) : undefined;
    // The drawing template has no body editor, but the note can still have text.
    let bodyHtml = this.isDrawingNote
      ? this.cleanEditorBodyForSave(this.noteToEdit.noteBody || '')
      : this.editorBodyHtml()
    let isCbox = this.isCbox.value
    if (closeAfterSave && isCbox && !this.isDrawingNote) {
      ({ bodyHtml, rows: checkBoxesForSave, isCbox } = this.withoutEmptyChecklistRows(this.editorBodyParts(), checkBoxesForSave))
      this.checkBoxes = checkBoxesForSave
    }
    const noteObj: NoteI = {
      noteTitle: this.noteTitle.nativeElement.innerHTML,
      noteBody: bodyHtml,
      pinned: this.notePin.nativeElement.dataset['pinned'] === "true", // converting string to bool,
      bgColor: this.noteMain.nativeElement.style.backgroundColor,
      bgImage: this.illustrationBackground,
      pattern: this.pattern,
      checkBoxes: checkBoxesForSave,
      images: this.images.map(image => ({ ...image, dataUrl: this.auth.canonicalImageUrl(image.dataUrl) })),
      isCbox,
      labels: labelsForSave,
      binder: sharedTarget?.name || this.binderName,
      ...(!this.currentNoteId() && sharedTarget ? {binderTargetId:sharedTarget.id,sharedBinder:sharedTarget} : {}),
      archived: this.isArchived,
      trashed: this.isTrashed
    }
    // On a view-only note only the viewer's pin and organization change. Keep
    // its content exactly as stored: what's read back from the screen can
    // differ slightly, and the server would refuse that as an edit.
    if (this.viewOnly) Object.assign(noteObj, {
      noteTitle: this.noteToEdit.noteTitle, noteBody: this.noteToEdit.noteBody, bgColor: this.noteToEdit.bgColor,
      bgImage: this.noteToEdit.bgImage, pattern: this.noteToEdit.pattern, checkBoxes: this.noteToEdit.checkBoxes,
      images: this.noteToEdit.images, isCbox: this.noteToEdit.isCbox, archived: this.noteToEdit.archived, trashed: this.noteToEdit.trashed
    })
    let id = this.currentNoteId()
    const hasContent = !!(
      this.hasMeaningfulBody(noteObj.noteTitle) || this.hasMeaningfulBody(noteObj.noteBody, !this.viewOnly)
      || checkBoxesForSave.length || this.images.length || this.attachments.length
      || this.pendingAttachmentFiles.length || this.isDrawingNote
      || this.pendingReminderDate || this.pendingReminderLocation
      || (id && this.reminderService.reminders$.value.some(reminder => reminder.noteId === id))
    )
    const pendingCollaboratorIds = [...this.selectedCollaboratorIds]
    const pendingViewOnlyIds = [...this.viewOnlyCollaboratorIds]

    if (!this.isEditing && !hasContent) {
      if (id && this.newNoteSyncId) {
        // Delete by stable identity: sync may replace a draft's temporary ID.
        await this.notesService.discardDraft(this.newNoteSyncId)
        this.clearComposerDraft()
        this.newNoteId = undefined
        this.newNoteSyncId = undefined
        this.saveBaselineSnapshot = undefined
        // Re-read the editor in case the user typed while deletion was pending.
        return this.persistNote(closeAfterSave)
      }
      if (closeAfterSave) this.closeNote()
      return
    }
    if (id) {
      const currentSnapshot = this.noteSaveSnapshot(noteObj, !this.viewOnly)
      const noteChanged = this.noteChangedForSave(noteObj, currentSnapshot)
      if (noteChanged) {
        const baselineBeforeSave = this.saveBaselineSnapshot
        await this.notesService.update(noteObj, id)
        // A collaborator update received during this request is already the
        // editor's baseline; completing an older save must not replace it.
        if (this.saveBaselineSnapshot === baselineBeforeSave) {
          this.saveBaselineSnapshot = currentSnapshot
        }
        this.labelsDirty = false
      }
    } else if (hasContent && this.canSaveNote) {
      this.newNoteSyncId ||= `note-${createUuid()}`
      noteObj.syncId = this.newNoteSyncId
      if (!this.mobileComposeMode && Capacitor.getPlatform() === 'web') {
        // Set this before add() publishes the saved note to the overview.
        this.Shared.composerDraftSyncId = this.newNoteSyncId
      }
      id = await this.Shared.note.db.add(noteObj)
      if (!id || id === -1) {
        this.showNoteSaveError()
        return false
      }
      this.newNoteId = id
      this.saveBaselineSnapshot = this.noteSaveSnapshot(noteObj, !this.viewOnly)
      this.labelsDirty = false
    }

    if (id) {
      if (!this.isEditing) {
        await this.applyPendingCollaborators(id, pendingCollaboratorIds, pendingViewOnlyIds)
      }
      await this.uploadPendingAttachments(id)
      this.flushPendingReminderSaves(id, noteObj)
      if (closeAfterSave) {
        if (!this.isEditing && this.isArchived) {
          this.Shared.snackBar({ action: 'archived', opposite: 'unarchived' }, { archived: false }, id)
        }
        if (!this.isEditing && this.isTrashed) {
          this.Shared.snackBar({ action: 'trashed', opposite: 'untrashed' }, { trashed: false }, id)
        }
        if (this.isEditing) {
          this.updateLastEditedTime()
          this.Shared.closeModal.next(true)
        } else this.closeNote()
      }
    }
  }

  // When a note is closed, a list with nothing typed in any of its rows (an
  // "Insert checklist" never used) is not saved: it showed as a bare checkbox
  // on the card and kept the note a checklist note. The list is removed, the
  // text around it joined, and the note is plain when no list remains. Empty
  // rows in a list that has items are kept.
  private withoutEmptyChecklistRows(bodyParts: ChecklistBodyPart[], rows: CheckboxI[]) {
    const listsWithRows = new Set(rows.filter(row => this.hasMeaningfulBody(row.data)).map(row => checklistId(row)))
    const kept = rows.filter(row => listsWithRows.has(checklistId(row)))
    const parts: ChecklistBodyPart[] = []
    for (const part of bodyParts) {
      if (part.type === 'checklist' && !listsWithRows.has(part.id)) continue
      const previous = parts[parts.length - 1]
      if (part.type === 'text' && previous?.type === 'text') previous.html = this.joinBodyHtml(previous.html, part.html)
      else parts.push({ ...part })
    }
    const isCbox = parts.some(part => part.type === 'checklist')
    return { bodyHtml: isCbox ? serializeChecklistBody(parts) : parts.map(part => part.type === 'text' ? part.html : '').join(''), rows: kept, isCbox }
  }

  private currentCheckBoxesForSave(updateModel: boolean) {
    const next = this.normalizeCheckBoxes(this.checkBoxes)
    const byId = new Map(next.map(cb => [cb.id, cb]))
    const allCboxElements = this.noteContainer.nativeElement.querySelectorAll('[data-cbox-id]')
    allCboxElements.forEach((el: Element) => {
      const cboxEl = el as HTMLDivElement
      const idAttr = cboxEl.getAttribute('data-cbox-id')
      if (!idAttr) return
      const id = Number(idAttr)
      const cb = byId.get(id)
      if (cb) cb.data = cboxEl.innerHTML
    })
    if (updateModel) this.checkBoxes = next
    return next
  }

  private noteChangedForSave(noteObj: NoteI, currentSnapshot?: string) {
    if (!this.currentNoteId()) return true
    if (this.pendingAttachmentFiles.length) return true
    const baseline = this.saveBaselineSnapshot ?? this.noteSaveSnapshot(this.noteToEdit)
    return (currentSnapshot ?? this.noteSaveSnapshot(noteObj)) !== baseline
  }

  private flushPendingReminderSaves(noteId: number, noteObj: NoteI) {
    if (!noteId || noteId === -1) return
    const title = this.notePlainText(noteObj.noteTitle)
    // A locked note's content stays out of reminders (calendar feeds, push).
    const body = this.noteToEdit?.locked ? '' : this.notePlainText(noteObj.noteBody)

    // Reminder saves are fire-and-forget and only run after the note itself
    // has been persisted, so native clients see a real noteId in the request.
    if (this.pendingReminderDate) {
      const reminderDate = this.pendingReminderDate
      const repeatRule = this.pendingReminderRepeatRule
      this.pendingReminderDate = null
      this.pendingReminderRepeatRule = null
      this.reminderService.create({
        noteId,
        dueAtUtc: reminderDate.toISOString(),
        timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        repeatRule,
        title,
        body
      }).then(result => {
        if (!result) this.showReminderSaveError()
        else this.reminderService.showArchivedReminderNotice(noteObj)
      }).catch(() => this.showReminderSaveError())
    }

    if (this.pendingReminderLocation) {
      const location = this.pendingReminderLocation
      this.pendingReminderLocation = null
      this.reminderService.create({
        noteId,
        locationName: location.locationName,
        latitude: location.latitude,
        longitude: location.longitude,
        radiusMeters: location.radiusMeters,
        locationTrigger: location.locationTrigger,
        timezone: location.timezone,
        title,
        body
      }).then(result => {
        if (!result) this.showReminderSaveError()
        else this.reminderService.showArchivedReminderNotice(noteObj)
      }).catch(() => this.showReminderSaveError())
    }
  }

  private noteSaveSnapshot(note: NoteI, bodyAlreadyCanonical = false) {
    return JSON.stringify({
      noteTitle: note.noteTitle || '',
      noteBody: bodyAlreadyCanonical ? (note.noteBody || '') : this.auth.canonicalImageHtml(note.noteBody || ''),
      pinned: !!note.pinned,
      bgColor: note.bgColor || '',
      bgImage: note.bgImage || '',
      pattern: validNotePattern(note.pattern),
      checkBoxes: this.normalizeCheckBoxes(note.checkBoxes || []),
      images: this.normalizeImages(note.images || []),
      isCbox: !!note.isCbox,
      labels: this.normalizeLabels(note.labels || []),
      binder: note.binder || '',
      archived: !!note.archived,
      trashed: !!note.trashed
    })
  }

  private normalizeImages(images: any[] = []) {
    return images.map(image => ({
      id: image.id,
      dataUrl: this.auth.canonicalImageUrl(image.dataUrl || ''),
      name: image.name || '',
      placement: image.placement || 'bottom'
    }))
  }

  private normalizeLabels(labels: any[] = []) {
    return labels
      .filter(label => label.added === true)
      .map(label => ({ id: label.id, name: label.name, added: true }))
  }

  private async labelsForSave() {
    const selectedLabels = this.labels.filter(label => label.added)
    if (!this.isEditing || !this.noteToEdit?.id || this.labelsDirty || !this.isSharedEditingNote()) return selectedLabels

    try {
      const fresh = await this.notesService.get(this.noteToEdit.id, { merge: false })
      return this.normalizeLabels(fresh?.labels || [])
    } catch {
      return this.normalizeLabels(this.noteToEdit.labels || selectedLabels)
    }
  }

  // New checklist items get a random ID rather than "highest + 1", so items
  // added on two devices at once never share one (#208). A Set of taken IDs
  // also records the new one, for adding several rows in a row.
  private newChecklistItemId(taken: Iterable<number>) {
    const id = newChecklistItemId(taken)
    if (taken instanceof Set) taken.add(id)
    return id
  }

  private normalizeCheckBoxes(checkBoxes: CheckboxI[] = []) {
    const numericIds = checkBoxes
      .map(item => Number((item as any)?.id))
      .filter(id => Number.isSafeInteger(id) && id >= 0)
    const usedIds = new Set<number>()
    const nextAvailableId = () => {
      const id = newChecklistItemId([...usedIds, ...numericIds])
      usedIds.add(id)
      return id
    }

    return checkBoxes.map(item => ({
      id: (() => {
        const numericId = Number((item as any)?.id)
        if (Number.isSafeInteger(numericId) && numericId >= 0 && !usedIds.has(numericId)) {
          usedIds.add(numericId)
          return numericId
        }
        const id = nextAvailableId()
        usedIds.add(id)
        return id
      })(),
      ...(checklistId(item) !== DEFAULT_CHECKLIST_ID ? { listId: checklistId(item) } : {}),
      done: !!item.done,
      data: item.data || '',
      indentLevel: this.normalizedCboxIndentLevel(item.indentLevel)
    }))
  }

  checkboxIndentLevel(cb?: CheckboxI) {
    return this.normalizedCboxIndentLevel(cb?.indentLevel)
  }

  checkboxIndentPx(cb?: CheckboxI) {
    return this.checkboxIndentLevel(cb) * 32
  }

  checklistRowsForSection(isDone: boolean, listId = this.activeChecklistId) {
    const items = this.checkBoxes.filter(cb => checklistId(cb) === listId)
    const rows = this.preferences.value.moveCompletedChecklistItemsToBottom
      ? items.filter(cb => cb.done === isDone)
      : (isDone ? [] : items)
    return normalizeIndentLevels(rows)
  }

  completedChecklistCount(listId = this.activeChecklistId) {
    return this.checkBoxes.filter(cb => cb.done && checklistId(cb) === listId).length
  }

  isChecklistCollapsed(listId: string) {
    return this.completedCollapsedByList[listId] ?? this.isCboxCompletedListCollapsed
  }

  toggleCompletedChecklistCollapse(listId = DEFAULT_CHECKLIST_ID) {
    if (this.checklistBlocks.length > 1) {
      this.completedCollapsedByList[listId] = !this.isChecklistCollapsed(listId)
      const key = this.completedChecklistCollapseStorageKey()
      if (key) try { localStorage.setItem(key + ':lists', JSON.stringify(this.completedCollapsedByList)) } catch {}
      return
    }
    const collapsed = !this.isChecklistCollapsed(listId)
    delete this.completedCollapsedByList[listId]
    const key = this.completedChecklistCollapseStorageKey()
    if (key) try { localStorage.setItem(key + ':lists', JSON.stringify(this.completedCollapsedByList)) } catch {}
    this.isCboxCompletedListCollapsed = collapsed
    this.saveCompletedChecklistCollapseState()
    if (this.isEditing && this.noteToEdit.id) {
      this.noteToEdit.completedChecklistCollapsed = this.isCboxCompletedListCollapsed
      this.notesService.updateViewState(this.noteToEdit.id, {
        completedChecklistCollapsed: this.isCboxCompletedListCollapsed
      }).catch(console.error)
    }
  }

  private completedChecklistCollapseStorageKey(note: NoteI = this.noteToEdit) {
    const userId = this.auth.isLocal ? this.auth.workspace.local!.id : this.auth.currentUser?.id || 'anon'
    const server = environment.apiUrl || location.origin
    const noteKey = note?.syncId || note?.id
    return noteKey ? `kept_completed_checklist_collapsed:${server}:${userId}:${noteKey}` : ''
  }

  private loadCompletedChecklistCollapseState(note: NoteI) {
    this.completedCollapsedByList = Object.create(null)
    try {
      const stored = JSON.parse(localStorage.getItem(this.completedChecklistCollapseStorageKey(note) + ':lists') || '{}')
      for (const [id, value] of Object.entries(stored || {})) if (typeof value === 'boolean') this.completedCollapsedByList[id] = value
    } catch {}
    if (typeof note.completedChecklistCollapsed === 'boolean') {
      this.isCboxCompletedListCollapsed = note.completedChecklistCollapsed
      this.saveCompletedChecklistCollapseState()
      return
    }
    const key = this.completedChecklistCollapseStorageKey(note)
    if (!key) {
      this.isCboxCompletedListCollapsed = false
      return
    }
    try {
      const saved = localStorage.getItem(key)
      this.isCboxCompletedListCollapsed = saved === null ? false : saved === '1'
    } catch {
      this.isCboxCompletedListCollapsed = false
    }
  }

  private saveCompletedChecklistCollapseState() {
    const key = this.completedChecklistCollapseStorageKey()
    if (!key) return
    try {
      localStorage.setItem(key, this.isCboxCompletedListCollapsed ? '1' : '0')
    } catch {}
  }

  private cboxSectionMatches(cb: CheckboxI, isDone: boolean) {
    return !this.preferences.value.moveCompletedChecklistItemsToBottom || cb.done === isDone
  }

  private normalizedCboxIndentLevel(value: unknown) {
    return normalizeIndentLevel(value)
  }

  private adjustCboxIndentLevel(id: number, step: number, options: { commit?: boolean } = {}) {
    this.syncCboxDomIntoModel()
    const index = this.checkBoxes.findIndex(item => item.id === id)
    if (index < 0) return false
    return this.applyCboxIndentLevel(index, displayedIndentLevelAt(this.checkBoxes, index, this.indentOptions()) + step, options)
  }

  private setCboxIndentLevel(id: number, indentLevel: number, options: { commit?: boolean } = {}) {
    this.syncCboxDomIntoModel()
    const index = this.checkBoxes.findIndex(cb => cb.id === id)
    if (index < 0) return false
    return this.applyCboxIndentLevel(index, indentLevel, options)
  }

  private applyCboxIndentLevel(index: number, indentLevel: number, options: { commit?: boolean }) {
    const next = reindentChecklistItems(this.checkBoxes, index, indentLevel, this.indentOptions())
    if (next === this.checkBoxes) return false
    // Callers have just read the rows from the page (syncCboxDomIntoModel),
    // so record them as they are rather than reading every row again.
    if (options.commit !== false) this.pushCboxHistorySnapshot(this.checkBoxes)
    this.checkBoxes = next
    this.noteToEdit.checkBoxes = this.checkBoxes
    this.cd.detectChanges()

    if (options.commit !== false) {
      this.pushCboxHistorySnapshot()
      this.queueAutosave()
    }
    return true
  }

  private childIndexesForParent(index: number) {
    return descendantIndexes(this.checkBoxes, index)
  }

  // Explicit nesting follows the visible section; completion follows the stored tree.
  private indentOptions(): IndentOptions {
    return { separateDone: !!this.preferences?.value?.moveCompletedChecklistItemsToBottom }
  }

  private toggleCboxDoneWithChildren(id: number) {
    this.syncCboxDomIntoModel()
    const index = this.checkBoxes.findIndex(x => x.id === id)
    if (index < 0) return false

    // Find the children before the row changes section.
    const children = this.childIndexesForParent(index)
    const done = !this.checkBoxes[index].done
    this.checkBoxes[index].done = done
    for (const childIndex of children) {
      this.checkBoxes[childIndex].done = done
    }
    this.checkBoxes = [...this.checkBoxes]
    return true
  }

  private applyCboxIndentFromDrag(clientX: number, clientY: number) {
    if (this.draggedCboxId === undefined) return false
    const { left, right } = this.cboxDragDrift
    const rawDx = clientX > right ? clientX - right : Math.min(0, clientX - left)
    const absDx = Math.abs(rawDx)
    const absDy = Math.abs(clientY - this.cboxTouchStartY)
    const activationDistance = 24

    if (!this.cboxTouchIndentHandled) {
      if (absDx < activationDistance || absDx < absDy * 1.15) return false
      this.cboxTouchIndentHandled = true
      this.cboxesBeforeDragIndent = this.checkBoxes
    }

    const levelDelta = absDx < activationDistance
      ? 0
      : Math.min(Math.round(absDx / CBOX_INDENT_WIDTH), MAX_INDENT_LEVEL)
    const targetIndent = this.cboxTouchStartIndent + (rawDx < 0 ? -levelDelta : levelDelta)
    const changed = this.setCboxIndentLevel(this.draggedCboxId, targetIndent, { commit: false })
    if (changed) {
      this.cboxDragOrderChanged = true
      try { (navigator as any).vibrate?.(8) } catch {}
    }
    return true
  }

  // One drag can do both: sideways indents, up or down moves. People rarely
  // drag straight, so passing another row while indenting moves the row there
  // at its own level, and a new sideways drag indents it in its new place.
  private moveDraggedCbox(id: number | undefined, isDone: boolean, clientX: number, clientY: number) {
    if (this.cboxTouchIndentHandled && id !== undefined && Math.abs(clientY - this.cboxTouchStartY) >= CBOX_INDENT_WIDTH &&
        this.cboxDropIndex(id, isDone, clientY) >= 0) {
      this.checkBoxes = [...this.cboxesBeforeDragIndent!]
      this.cd.detectChanges()
      this.restartCboxIndentDrag(clientX, clientY)
      id = this.cboxRowIdAt(clientX, clientY)
    }
    if (this.applyCboxIndentFromDrag(clientX, clientY) || id === undefined) return
    if (this.reorderCboxAround(id, isDone, clientY)) this.restartCboxIndentDrag(clientX, clientY)
  }

  private restartCboxIndentDrag(clientX: number, clientY: number) {
    this.cboxTouchIndentHandled = false
    this.cboxesBeforeDragIndent = undefined
    this.cboxTouchStartY = clientY
    this.cboxDragDrift = { left: Math.min(this.cboxTouchStartX, clientX), right: Math.max(this.cboxTouchStartX, clientX) }
    this.cboxTouchStartIndent = displayedIndentLevelAt(this.checkBoxes, this.checkBoxes.findIndex(cb => cb.id === this.draggedCboxId), this.indentOptions())
  }

  private cboxRowIdAt(clientX: number, clientY: number) {
    const row = document.elementFromPoint(clientX, clientY)?.closest<HTMLElement>('[data-cbox-row-id]')
    const id = Number(row?.dataset['cboxRowId'])
    return Number.isNaN(id) ? undefined : id
  }

  private cloneCheckBoxes(checkBoxes: CheckboxI[] = []) {
    return this.normalizeCheckBoxes(checkBoxes)
  }

  private resetCboxHistory() {
    this.cboxHistory = [this.cloneCheckBoxes(this.checkBoxes)]
    this.cboxHistoryIndex = 0
    this.lastCboxStructuralChangeAt = 0
    this.lastCboxTextInputAt = 0
    this.cboxTextDirty = false
    this.cboxHistoryRedoMode = false
  }

  private syncCboxDomIntoModel() {
    // Text typed into rows has no Undo step of its own: history snapshots are
    // taken after checklist changes. Record the typed text before the next
    // change, or undoing that change (deleting, checking, indenting a row...)
    // would also throw away everything typed since the previous change.
    // Use edit state rather than clock precision. Intermediate changes inside
    // a join or drag must not create their own Undo steps.
    if (this.cboxTextDirty) this.pushCboxHistorySnapshot()
    this.checkBoxes = this.currentCheckBoxesForSave(false)
  }

  private pushCboxHistorySnapshot(rows: CheckboxI[] = this.currentCheckBoxesForSave(false)) {
    const snapshot = this.cloneCheckBoxes(rows)
    this.cboxTextDirty = false
    const previous = this.cboxHistory[this.cboxHistoryIndex]
    if (previous && JSON.stringify(previous) === JSON.stringify(snapshot)) return
    this.cboxHistory = this.cboxHistory.slice(0, this.cboxHistoryIndex + 1)
    this.cboxHistory.push(snapshot)
    if (this.cboxHistory.length > 80) this.cboxHistory.shift()
    this.cboxHistoryIndex = this.cboxHistory.length - 1
    this.lastCboxStructuralChangeAt = Date.now()
    this.cboxHistoryRedoMode = true
  }

  private canStepCboxHistory(command: 'undo' | 'redo') {
    return command === 'undo'
      ? this.cboxHistoryIndex > 0
      : this.cboxHistoryIndex >= 0 && this.cboxHistoryIndex < this.cboxHistory.length - 1
  }

  private shouldUseCboxHistory(command: 'undo' | 'redo') {
    if (!this.isCbox.value) return false
    if (!this.canStepCboxHistory(command)) return false
    if (command === 'redo') return this.cboxHistoryRedoMode
    return !this.cboxTextDirty && this.lastCboxStructuralChangeAt >= this.lastCboxTextInputAt
  }

  private stepCboxHistory(command: 'undo' | 'redo') {
    if (!this.canStepCboxHistory(command)) return
    this.cboxHistoryIndex += command === 'undo' ? -1 : 1
    this.checkBoxes = this.cloneCheckBoxes(this.cboxHistory[this.cboxHistoryIndex])
    this.noteToEdit.checkBoxes = this.checkBoxes
    this.inputLength.next({ ...this.inputLength.value, cb: this.checkBoxes.length })
    this.cboxHistoryRedoMode = this.canStepCboxHistory('redo')
    this.cd.detectChanges()
    this.queueAutosave()
  }

  uncheckAllCboxItems(tooltipEl?: HTMLDivElement, listId?: string) {
    this.syncCboxDomIntoModel()
    if (!this.checkBoxes.some(cb => cb.done)) {
      if (tooltipEl) this.Shared.closeTooltip(tooltipEl)
      return
    }
    this.checkBoxes = this.checkBoxes.map(cb => cb.done && (!listId || checklistId(cb) === listId) ? { ...cb, done: false } : cb)
    this.noteToEdit.checkBoxes = this.checkBoxes
    this.pushCboxHistorySnapshot()
    this.cd.detectChanges()
    this.queueAutosave()
    if (tooltipEl) this.Shared.closeTooltip(tooltipEl)
  }

  // Sorts one list (from its ··· menu), or every list when none is given.
  sortCboxItems(tooltipEl?: HTMLDivElement, listId?: string) {
    this.syncCboxDomIntoModel()
    if (tooltipEl) this.Shared.closeTooltip(tooltipEl)
    const inList = (cb: CheckboxI) => !listId || checklistId(cb) === listId
    const sortedList = sortChecklistItems(this.checkBoxes.filter(inList), {
      text: cb => this.notePlainText(String(cb.data || '')),
      separateCompleted: this.preferences.value.moveCompletedChecklistItemsToBottom,
      locale: uiLocale()
    })
    let next = 0
    const sorted = this.checkBoxes.map(cb => inList(cb) ? sortedList[next++] : cb)
    if (sorted.every((cb, index) => cb === this.checkBoxes[index])) return

    // Snapshot the current rows first so Undo restores any text typed since the last change.
    this.pushCboxHistorySnapshot()
    this.checkBoxes = normalizeIndentLevels(sorted)
    this.noteToEdit.checkBoxes = this.checkBoxes
    this.pushCboxHistorySnapshot()
    this.cd.detectChanges()
    this.queueAutosave()
  }

  deleteAllCompletedCboxItems(tooltipEl?: HTMLDivElement, listId?: string) {
    this.syncCboxDomIntoModel()
    const completedCount = this.checkBoxes.filter(cb => cb.done && (!listId || checklistId(cb) === listId)).length
    if (tooltipEl) this.Shared.closeTooltip(tooltipEl)
    if (!completedCount) return

    if (!confirm(uiPlural('checklist.delete_completed', completedCount))) return

    this.checkBoxes = normalizeIndentLevels(this.checkBoxes.filter(cb => !cb.done || (!!listId && checklistId(cb) !== listId)))
    this.noteToEdit.checkBoxes = this.checkBoxes
    this.inputLength.next({ ...this.inputLength.value, cb: this.checkBoxes.length })
    this.pushCboxHistorySnapshot()
    this.cd.detectChanges()
    this.queueAutosave()
  }

  private notePlainText(value?: string | null) {
    const div = createNoteHtmlContainer()
    div.innerHTML = sanitizeNoteHtml(value || '')
    return (div.textContent || div.innerText || '').replace(/\s+/g, ' ').trim()
  }

  reset() {
    this.cancelCboxTextTouch()
    this.releaseVoiceNote()
    this.editorGeneration++
    this.checklistModeUndo = []
    this.checklistModeRedo = []
    this.bodyIndentUndo = []
    this.bodyIndentRedo = []
    this.clearComposerDraft()
    this.newNoteId = undefined
    this.newNoteSyncId = undefined
    this.saveBaselineSnapshot = undefined
    this.sharedBinderChoiceMade = false
    this.selectedSharedBinder = undefined
    this.lastExternalUpdateSnapshot = undefined
    this.noteTitle.nativeElement.innerHTML = ''
    this.editorBodies().forEach(body => body.innerHTML = '')
    this.notePin.nativeElement.dataset['pinned'] = 'false'
    this.noteContainer.nativeElement.style.backgroundImage = ''
    this.noteMain.nativeElement.style.backgroundImage = ''
    this.noteMain.nativeElement.style.backgroundColor = ''
    this.noteMain.nativeElement.style.borderColor = ''
    this.noteMain.nativeElement.style.color = ''
    this.hasBackgroundImage = false
    this.pattern = null
    this.illustrationBackground = ''
    this.illustrationBase = ''
    this.updateTextColor('')
    //
    this.checkBoxes = []
    this.pendingCboxFocusRange = undefined
    this.cboxSuggestionEligibleIds.clear()
    this.cboxSuggestionDraftValues.clear()
    this.dismissedCboxSuggestionIds.clear()
    this.activeCboxSuggestionRowId = undefined
    this.resetCboxHistory()
    this.images = []
    this.attachments = []
    this.pendingAttachmentFiles = []
    this.isUploadingAttachment = false
    this.isDrawingNote = false
    this.mobileNewNoteStarterDismissed = false
    this.isDrawingFullscreen = false
    this.isHybridNote = false
    this.checklistBlocks = []
    this.activeChecklistId = DEFAULT_CHECKLIST_ID
    this.showTextAfterChecklist = false
    this.showTextFormatting = false
    this.showDrawingBackgroundMenu = false
    this.showDrawingMoreMenu = false
    this.showDrawingEraserMenu = false
    this.drawingOpenToolMenu = undefined
    this.clearDrawingSelection()
    this.drawingHistory = []
    this.drawingHistoryIndex = -1
    this.isCbox.next(false)
    this.isArchived = false
    this.isTrashed = false
    this.isCboxCompletedListCollapsed = false
    this.completedCollapsedByList = Object.create(null)
    this.isPanning = false
    this.drawingTransform = { scale: 1, x: 0, y: 0 }
    this.activePointers.clear()
    this.noteBodyHasContent = false
    this.inputLength.next({ title: 0, body: 0, cb: 0 })
    this.collaboratorUsers = []
    this.selectedCollaboratorIds = []
    this.viewOnlyCollaboratorIds = []
    this.accessSheetUserId = null
    this.collaboratorError = ''
    this.isSavingCollaborators = false
  }


  private clearComposerDraft() {
    if (this.newNoteSyncId && this.Shared.composerDraftSyncId === this.newNoteSyncId) {
      this.Shared.composerDraftSyncId = undefined
    }
  }

  async pasteEvent(event: ClipboardEvent) {
    const imageFiles = this.clipboardImageFiles(event)
    if (imageFiles.length) {
      event.preventDefault()
      if (this.noteMain.nativeElement.hidden) this.notePhClick()
      this.rememberBodySelection()
      await this.addImageFiles(imageFiles)
      return
    }

    event.preventDefault()
    const target = event.currentTarget as HTMLDivElement
    const isTitle = this.noteTitle?.nativeElement === target
    const pasted = event.clipboardData?.getData('text/plain') || ''
    // A title is one line.
    const text = isTitle ? pasted.replace(/\s+/g, ' ').trim() : pasted
    // A pasted list (most lines start with -, *, 1., [ ], ☐ ...) becomes a
    // checklist at the caret, one item per line. Prose is pasted as text.
    if (!isTitle && this.editorBodies().includes(target)) {
      const list = parseChecklistLines(pasted)
      if (list.isList && this.insertChecklist(list.items)) {
        this.dismissMobileNewNoteStarters()
        this.offerPastedListAsText(this.activeChecklistId, pasted)
        return
      }
    }
    const emptyNote = !this.isCbox.value && target === this.noteBody?.nativeElement
      && !this.hasMeaningfulBody(target.innerHTML) && !this.images.length && !this.attachments.length && !this.pendingAttachmentFiles.length
    // Paste immediately. Worker startup/detection must never delay entering text.
    this.insertPlainTextAtCursor(target, text)
    if (text) this.dismissMobileNewNoteStarters()
    if (this.editorBodies().includes(target)) {
      this.onNoteBodyInput(target)
      const candidate = emptyNote ? pastedCodeCandidate(text) : null
      if (candidate) void this.detectPastedCode(target, candidate)
      else this.decoratePastedLinks(target)
    } else if (isTitle) {
      this.onNoteTitleInput()
    }
  }

  // A list pasted into text became a checklist. Undo puts back the text
  // exactly as it was pasted, in the same place (pasting again would just
  // make a checklist again).
  private offerPastedListAsText(listId: string, pasted: string) {
    const lines = pasted.replace(/\r\n?/g, '\n').replace(/\n+$/, '').split('\n')
    const html = lines.map(line => `<div>${checklistItemHtml(line) || '<br>'}</div>`).join('')
    const generation = this.editorGeneration
    const expected = JSON.stringify(this.checklistModeSnapshot())
    try {
      Snackbar.show({ pos: 'bottom-left', text: uiText('input.list_pasted_as_checklist'), actionText: uiText('common.undo'), duration: 6000,
        onActionClick: () => {
          // Like structural Undo, never overwrite later typing or remote edits,
          // or act on a different editor session after the note is closed.
          if (this.destroyed || generation !== this.editorGeneration ||
              JSON.stringify(this.checklistModeSnapshot()) !== expected) return
          this.replaceChecklist(listId, () => html)
        } })
    } catch {}
  }

  // Pasting into a checklist row (`id`) or a list's "List item" row: each
  // pasted line becomes its own item, with list markers removed, [x] / ☑
  // checked and indentation kept. Plain text only. Without this the browser
  // pasted everything, web page formatting included, into a single item.
  cboxPaste(event: ClipboardEvent, id?: number) {
    if (this.clipboardImageFiles(event).length) {
      void this.pasteEvent(event)
      return
    }
    event.preventDefault()
    const target = event.currentTarget as HTMLDivElement
    const items = parseChecklistLines(event.clipboardData?.getData('text/plain') || '').items
    if (items.length < 2) {
      // One line: insert it like typing.
      if (!items.length) return
      this.insertPlainTextAtCursor(target, items[0].text)
      if (id === undefined) this.cboxPhInput()
      else this.onCboxInput(id, target)
      return
    }

    this.syncCboxDomIntoModel()
    const current = id === undefined ? undefined : this.checkBoxes.find(cb => cb.id === id)
    if (id !== undefined && !current) return
    // Undo goes back to before the paste in one step.
    this.pushCboxHistorySnapshot()
    const { before, after } = this.cboxHtmlAroundSelection(target)
    const listId = current ? checklistId(current) : (target.dataset['checklistDraft'] || this.activeChecklistId)
    const baseIndent = current ? this.checkboxIndentLevel(current) : 0
    const taken = new Set(this.checkBoxes.map(cb => Number(cb.id)))
    const rows: CheckboxI[] = items.map(item => ({
      ...(listId !== DEFAULT_CHECKLIST_ID ? { listId } : {}),
      id: this.newChecklistItemId(taken), data: checklistItemHtml(item.text), done: item.done, indentLevel: baseIndent + item.indentLevel
    }))
    rows[0].data = before + rows[0].data
    const last = rows[rows.length - 1]
    last.data += after

    if (current) {
      // The row pasted into keeps its place and takes the first line; a row
      // that was empty also takes that line's checked state.
      if (!this.hasMeaningfulBody(before)) current.done = rows[0].done
      current.data = rows[0].data
      target.innerHTML = current.data
      rows[0] = current
      this.checkBoxes.splice(this.checkBoxes.indexOf(current) + 1, 0, ...rows.slice(1))
    } else {
      target.replaceChildren()
      const lastInList = this.checkBoxes.map(cb => checklistId(cb)).lastIndexOf(listId)
      this.checkBoxes.splice(lastInList < 0 ? this.checkBoxes.length : lastInList + 1, 0, ...rows)
    }
    for (const row of rows) this.cboxSuggestionDraftValues.set(row.id, row.data)
    this.checkBoxes = normalizeIndentLevels(this.checkBoxes)
    this.noteToEdit.checkBoxes = this.checkBoxes
    this.inputLength.next({ ...this.inputLength.value, cb: this.checkBoxes.length })
    this.pushCboxHistorySnapshot()
    this.cd.detectChanges()
    this.queueAutosave()
    // Caret after the last pasted line, before any text that followed the caret.
    const lastEl = this.visibleCboxInputs(listId).find(el => Number(el.dataset['cboxId']) === rows[rows.length - 1].id)
    if (lastEl) this.focusCboxAtRange(lastEl, this.rangeAtTextOffset(lastEl, items[items.length - 1].text.length))
  }

  // The row's HTML before and after the selection (the selection itself is
  // replaced). Without a selection in the row, everything is "before".
  private cboxHtmlAroundSelection(target: HTMLDivElement) {
    const selection = window.getSelection()
    let range = selection?.rangeCount ? selection.getRangeAt(0) : undefined
    if (!range || !target.contains(range.startContainer) || !target.contains(range.endContainer)) {
      range = document.createRange()
      range.selectNodeContents(target)
      range.collapse(false)
    }
    const before = document.createRange()
    before.selectNodeContents(target)
    before.setEnd(range.startContainer, range.startOffset)
    const after = document.createRange()
    after.selectNodeContents(target)
    after.setStart(range.endContainer, range.endOffset)
    const html = (part: Range) => {
      const container = document.createElement('div')
      container.append(part.cloneContents())
      return container.textContent || container.querySelector('img') ? container.innerHTML : ''
    }
    return { before: html(before), after: html(after) }
  }

  // A collapsed range `offset` characters into the element's text.
  private rangeAtTextOffset(el: HTMLElement, offset: number) {
    const range = document.createRange()
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT)
    let remaining = offset
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const length = node.textContent?.length || 0
      if (remaining <= length) {
        range.setStart(node, remaining)
        range.collapse(true)
        return range
      }
      remaining -= length
    }
    range.selectNodeContents(el)
    range.collapse(false)
    return range
  }

  private async detectPastedCode(target: HTMLDivElement, candidate: NonNullable<ReturnType<typeof pastedCodeCandidate>>) {
    const generation = this.editorGeneration
    const version = this.bodyEditVersion
    const html = target.innerHTML
    const selection = window.getSelection()
    const anchor = selection?.anchorNode, anchorOffset = selection?.anchorOffset
    const focus = selection?.focusNode, focusOffset = selection?.focusOffset
    let converted = false
    try {
      const direct = candidate.explicit || candidate.definite
      const result = direct ? undefined : await this.codeHighlight.highlight(candidate.text, 'auto')
      if (!direct && !result?.isCode) return
      // A slow result must not replace subsequent typing, another paste, a moved
      // caret, a closed composer or a different note/workspace.
      const current = window.getSelection()
      if (this.destroyed || generation !== this.editorGeneration || version !== this.bodyEditVersion || !target.isConnected ||
        this.noteMain.nativeElement.hidden || target.innerHTML !== html || document.activeElement !== target ||
        current?.anchorNode !== anchor || current?.anchorOffset !== anchorOffset || current?.focusNode !== focus || current?.focusOffset !== focusOffset) return
      const before = this.checklistModeSnapshot()
      target.innerHTML = codeBlockHtml(candidate.text, candidate.language)
      const pre = target.firstElementChild!
      pre.setAttribute('data-code-focus', '')
      const after = document.createElement('div'); after.append(document.createElement('br')); target.append(after)
      this.recordChecklistModeChange(before)
      this.onNoteBodyInput(target)
      converted = true
    } catch {
      // Unsupported/unavailable workers leave the already-pasted text intact.
    } finally {
      if (!converted && !this.destroyed && generation === this.editorGeneration && target.isConnected) this.queueEditorLinkDecoration()
    }
  }

  private insertPlainTextAtCursor(target: HTMLElement, text: string) {
    target.focus()
    const selection = window.getSelection()
    let range: Range
    if (selection?.rangeCount && target.contains(selection.getRangeAt(0).commonAncestorContainer)) {
      range = selection.getRangeAt(0)
      const common = range.commonAncestorContainer
      const commonEl = common.nodeType === Node.ELEMENT_NODE ? common as Element : common.parentElement
      const previewSlot = commonEl?.closest('.editor-link-preview-slot')
      if (previewSlot) {
        range = document.createRange()
        range.setStartAfter(previewSlot)
        range.collapse(true)
      } else {
        range.deleteContents()
      }
    } else {
      range = document.createRange()
      range.selectNodeContents(target)
      range.collapse(false)
    }

    const fragment = document.createDocumentFragment()
    const lines = text.replace(/\r\n?/g, '\n').split('\n')
    let lastNode: Node | null = null
    lines.forEach((line, index) => {
      if (index > 0) {
        lastNode = document.createElement('br')
        fragment.append(lastNode)
      }
      if (line) {
        lastNode = document.createTextNode(line)
        fragment.append(lastNode)
      }
    })
    range.insertNode(fragment)
    if (!lastNode) return
    range = document.createRange()
    range.setStartAfter(lastNode)
    range.collapse(true)
    selection?.removeAllRanges()
    selection?.addRange(range)
  }

  private clipboardImageFiles(event: ClipboardEvent): File[] {
    const items = Array.from(event.clipboardData?.items || [])
    const files = items
      .filter(item => item.kind === 'file' && item.type.startsWith('image/'))
      .map(item => item.getAsFile())
      .filter((file): file is File => !!file)
    if (files.length) return files
    return Array.from(event.clipboardData?.files || []).filter(file => isNoteImageFile(file))
  }

  rememberBodySelection() {
    const selection = window.getSelection()
    if (!selection?.rangeCount) return
    const range = selection.getRangeAt(0)
    if (this.bodyContaining(range.commonAncestorContainer)) {
      this.lastBodyRange = range.cloneRange()
    }
  }

  openImagePicker(event?: Event) {
    if (this.viewOnly) return
    event?.preventDefault()
    event?.stopPropagation()
    if (this.noteMain.nativeElement.hidden) this.notePhClick()
    this.rememberBodySelection()
    this.imageInput.nativeElement.click()
  }

  async imageInputChange(event: Event) {
    const input = event.target as HTMLInputElement
    await this.addImageFiles(input.files)
    input.value = ''
  }

  async dropImages(event: DragEvent) {
    if (this.viewOnly) return
    if (this.draggedInlineObject) {
      event.preventDefault()
      event.stopPropagation()
      this.moveInlineObjectToDrop(event)
      return
    }
    if (!event.dataTransfer?.files?.length) return
    event.preventDefault()
    event.stopPropagation()
    if (this.noteMain.nativeElement.hidden) this.notePhClick()
    await this.addImageFiles(event.dataTransfer.files, event)
  }

  dragOverImages(event: DragEvent) {
    event.preventDefault()
    if (event.dataTransfer) event.dataTransfer.dropEffect = this.draggedInlineObject ? 'move' : 'copy'
  }

  dragInlineImage(event: DragEvent) {
    const target = event.target as HTMLElement
    const inlineObject = target.closest('.inline-note-image-wrap, .editor-link-preview-slot') as HTMLElement | null
    if (!inlineObject) return
    this.draggedInlineImage = inlineObject.classList.contains('inline-note-image-wrap') ? inlineObject : undefined
    this.draggedInlineObject = inlineObject
    if (event.dataTransfer) {
      event.dataTransfer.effectAllowed = 'move'
      event.dataTransfer.setData('text/plain', inlineObject.classList.contains('editor-link-preview-slot') ? 'move-note-link-preview' : 'move-note-image')
    }
  }

  dragEndInlineImage() {
    this.draggedInlineImage = undefined
    this.draggedInlineObject = undefined
  }

  async addImageFiles(fileList: FileList | File[] | null, event?: DragEvent) {
    if (!fileList?.length) return
    const files = Array.from(fileList).filter(file => isNoteImageFile(file))
    if (!files.length) return
    if (this.isCbox.value && !this.isHybridNote && !this.showTextAfterChecklist) {
      // An inline image needs a text body, but must not hide the checklist.
      this.isHybridNote = true
      this.cd.detectChanges()
    }
    if (event) this.placeCaretFromDrop(event)
    const imageData = await Promise.all(files.map(file => this.fileToImage(file, 'bottom')))
    imageData.forEach(image => this.insertInlineImage(image))
    this.updateInputLength({ body: this.editorBodyHtml().length })
    if (this.isEditing) await this.saveNote(false)
    this.queueAutosave()
  }

  fileToImage(file: File, placement: NoteImageI['placement']): Promise<NoteImageI> {
    // An encrypted note's images are encrypted before upload (issue #27).
    const upload = this.noteLock.isEncrypted(this.noteToEdit)
      ? this.encryptedFiles.uploadImage(this.noteToEdit, file)
      : this.Shared.note.db.uploadImage(file)
    return upload.then(uploaded => ({
      id: `${Date.now()}-${Math.random().toString(16).slice(2)}`,
      dataUrl: this.auth.authenticatedImageUrl(uploaded.url),
      name: uploaded.name || file.name,
      placement
    }))
  }

  openAttachmentPicker(event?: Event) {
    if (this.viewOnly) return
    event?.preventDefault()
    event?.stopPropagation()
    if (this.noteMain.nativeElement.hidden) this.notePhClick()
    this.attachmentInput.nativeElement.click()
  }

  async attachmentInputChange(event: Event) {
    const input = event.target as HTMLInputElement
    await this.addAttachmentFiles(input.files)
    input.value = ''
  }

  async addAttachmentFiles(fileList: FileList | null) {
    if (!fileList?.length) return
    const files = Array.from(fileList).filter(file => this.isAllowedAttachment(file))
    if (!files.length) {
      this.showAttachmentMessage('That file type is not supported.')
      return
    }
    const oversized = files.find(file => file.size > MAX_FILE_BYTES)
    if (oversized) {
      this.showAttachmentMessage('Attachments must be 100 MiB or smaller.')
      return
    }
    await this.attachFiles(files)
  }

  private async attachFiles(files: File[]) {
    if (!this.isEditing || !this.noteToEdit.id) {
      const existingKeys = new Set(this.pendingAttachmentFiles.map(file => `${file.name}:${file.size}:${file.lastModified}`))
      this.pendingAttachmentFiles = [
        ...this.pendingAttachmentFiles,
        ...files.filter(file => !existingKeys.has(`${file.name}:${file.size}:${file.lastModified}`))
      ]
      this.queueAutosave()
      return
    }

    this.isUploadingAttachment = true
    try {
      const encrypted = this.noteLock.isEncrypted(this.noteToEdit)
      for (const file of files) {
        const attachment = encrypted
          ? await this.encryptedFiles.uploadAttachment(this.noteToEdit, file)
          : await this.Shared.note.db.uploadAttachment(this.noteToEdit.id, file)
        this.attachments = [attachment, ...this.attachments]
        await this.voice.stored(file)
      }
      await this.notesService.load()
    } catch (error: any) {
      this.showAttachmentMessage(error?.error?.error || 'Could not attach that file.')
    } finally {
      this.isUploadingAttachment = false
    }
  }

  private async uploadPendingAttachments(noteId: number) {
    if (!this.pendingAttachmentFiles.length || !noteId || noteId === -1) return
    this.isUploadingAttachment = true
    try {
      for (const file of this.pendingAttachmentFiles) {
        const attachment = await this.Shared.note.db.uploadAttachment(noteId, file)
        this.attachments = [attachment, ...this.attachments]
        this.pendingAttachmentFiles = this.pendingAttachmentFiles.filter(item => item !== file)
        await this.voice.stored(file)
      }
      await this.notesService.load()
    } catch (error: any) {
      this.showAttachmentMessage(error?.error?.error || 'The note was saved, but an attachment could not be uploaded.')
    } finally {
      this.isUploadingAttachment = false
    }
  }

  isAudioAttachment(attachment: NoteAttachmentI) { return !!audioAttachmentType(attachment.originalName) }

  // One loader per attachment: a new function on every check would look like a
  // changed input to the player.
  private readonly audioLoaders = new WeakMap<NoteAttachmentI, () => Promise<Blob>>()
  audioLoader(attachment: NoteAttachmentI) {
    let load = this.audioLoaders.get(attachment)
    if (!load) this.audioLoaders.set(attachment, load = () => attachment.encrypted
      ? this.encryptedFiles.decrypted(this.noteToEdit, attachment) : this.notesService.fetchAttachmentBlob(attachment))
    return load
  }

  //? voice notes (#236) ----------------------------------------------

  voiceSession?: VoiceSession | null
  voiceNotice = ''
  private voiceStarting = false
  private voiceRecoveredSubscription?: Subscription
  private voiceFinishing?: Promise<void>
  // The words of the current recording, a paragraph at a time, and the ones
  // still being worked out at the end of the last paragraph.
  private voiceParagraphs: { element: HTMLElement, text: string, gap?: HTMLElement }[] = []
  private voicePartial?: HTMLElement
  private readonly voiceOwner: VoiceNoteOwner = {
    transcript: (text, isFinal) => this.addTranscript(text, isFinal),
    ended: (recording, reason) => void this.voiceNoteEnded(recording, reason)
  }

  openAttachmentMenu(button: HTMLElement, menu: HTMLDivElement, event?: Event) {
    if (!this.voice.available || this.viewOnly) return this.openAttachmentPicker(event)
    this.openTooltip(button, menu)
  }

  async startVoiceNote(event?: Event) {
    event?.preventDefault()
    if (this.viewOnly || this.voiceSession || this.voiceStarting) return
    this.voiceStarting = true
    const generation = this.editorGeneration
    try {
      if (this.noteMain.nativeElement.hidden) this.notePhClick()
      this.voiceNotice = ''
      ;(document.activeElement as HTMLElement | null)?.blur?.()
      // A new note may have nothing to save yet, but the recording has to know
      // which note it belongs to.
      if (!this.isEditing) this.newNoteSyncId ||= `note-${createUuid()}`
      const syncId = this.isEditing ? this.noteToEdit.syncId : this.newNoteSyncId
      const session = await this.voice.start(syncId || '', this.voiceOwner)
      if (!session) { this.showAttachmentMessage('voice.microphone_needed'); return }
      this.voiceParagraphs = []
      this.voicePartial = undefined
      this.voiceSession = session
      // The note was closed while the phone asked about the microphone.
      if (this.destroyed || generation !== this.editorGeneration) await this.dropVoiceNote()
    } catch (error) {
      console.error('Could not start recording', error)
      this.showAttachmentMessage('voice.could_not_start')
    } finally {
      this.voiceStarting = false
      if (!this.destroyed) this.cd.detectChanges()
    }
  }

  async pauseVoiceNote() {
    try { await this.voice.togglePause() }
    catch (error) { console.error('Could not pause recording', error); this.showAttachmentMessage('voice.could_not_pause') }
  }

  async stopVoiceNote() {
    await this.finishVoiceNote()
    if (!this.isEditing) await this.saveNote(false)
    if (!this.destroyed) this.cd.detectChanges()
  }

  async discardVoiceNote() {
    if (!this.voiceSession || !confirm(uiText('voice.discard_confirm'))) return
    await this.dropVoiceNote()
  }

  private async dropVoiceNote() {
    // It may have reached its limit and been kept while the question was open.
    if (!this.voiceSession) return
    this.voiceSession = null
    this.voicePartial?.remove()
    // Remove its words too, but never a paragraph that has been edited since.
    for (const { element, text, gap } of this.voiceParagraphs) {
      if (element.textContent !== text) continue
      element.remove()
      if (!gap?.textContent) gap?.remove()
    }
    this.voiceParagraphs = []
    const body = this.editorBodies()[0]
    if (body) this.onNoteBodyInput(body)
    // Offer the ways to start a note again if it's still empty.
    this.mobileNewNoteStarterDismissed = false
    try { await this.voice.discard() } catch (error) { console.warn('Could not discard the recording', error) }
  }

  // Stops recording and attaches the file. If anything goes wrong the phone
  // still has the recording, and VoiceNotesService.recover() tries again.
  private async finishVoiceNote() {
    if (!this.voiceSession) return
    await this.keepVoiceNote(() => this.voice.stop())
  }

  // Closing the note while a recording is being stored waits for that, rather
  // than storing it a second time.
  private keepVoiceNote(recording: () => Promise<VoiceRecording | undefined>): Promise<void> {
    return this.voiceFinishing ||= (async () => {
      try {
        const kept = await recording()
        if (!kept) throw new Error('No recording was returned.')
        await this.attachFiles([await this.voice.file(kept)])
      } catch (error) {
        console.error('Could not keep the recording', error)
        this.showAttachmentMessage('voice.kept_for_later')
      } finally {
        this.voiceFinishing = undefined
        this.endVoiceNote()
      }
    })()
  }

  private async voiceNoteEnded(recording: VoiceRecording | undefined, reason: VoiceStopReason) {
    this.voiceNotice = !recording ? 'voice.kept_for_later' : reason === 'limit' ? 'voice.ended_limit'
      : reason === 'background' ? 'voice.ended_background' : 'voice.ended_interrupted'
    if (recording) await this.keepVoiceNote(async () => recording)
    else this.endVoiceNote()
    if (!this.isEditing) await this.saveNote(false)
    if (!this.destroyed) this.cd.detectChanges()
  }

  private endVoiceNote() {
    this.voiceSession = null
    // Words the phone hadn't settled on are still the best it had.
    if (this.voicePartial?.isConnected) this.addTranscript(this.voicePartial.textContent || '', true)
    this.voicePartial = undefined
    this.voiceParagraphs = []
  }

  // Adds what was said to the end of the note, leaving the cursor and anything
  // typed meanwhile alone.
  private addTranscript(text: string, isFinal: boolean) {
    text = text.replace(/\s+/g, ' ').trim()
    this.voicePartial?.remove()
    this.voicePartial = undefined
    if (!text) return
    const body = this.transcriptBody()
    if (!body) return
    // Keep the newest words in view, unless the person has scrolled away.
    const before = body.lastElementChild?.getBoundingClientRect().bottom ?? 0
    const following = before <= this.voicePanelTop() + 24
    let paragraph = this.voiceParagraphs[this.voiceParagraphs.length - 1]
    // A long recording would otherwise be one unreadable block of text.
    if (!paragraph?.element.isConnected || !body.contains(paragraph.element) || (paragraph.element.textContent || '').length > 400) {
      const element = document.createElement('div')
      let gap: HTMLElement | undefined
      if (this.hasMeaningfulBody(body.innerHTML)) {
        gap = document.createElement('div')
        gap.append(document.createElement('br'))
        body.append(gap)
      } else body.replaceChildren()
      body.append(element)
      this.voiceParagraphs.push(paragraph = { element, text: '', gap })
    }
    const words = (paragraph.element.textContent ? ' ' : '') + text
    if (isFinal) {
      paragraph.element.append(words)
      paragraph.element.normalize()
      paragraph.text += words
      this.onNoteBodyInput(body)
    } else {
      this.voicePartial = document.createElement('span')
      this.voicePartial.dataset['voicePartial'] = ''
      this.voicePartial.textContent = words
      paragraph.element.append(this.voicePartial)
      this.updateInputLength({ body: body.innerHTML.length })
    }
    const hidden = paragraph.element.getBoundingClientRect().bottom + 16 - this.voicePanelTop()
    if (following && hidden > 0) this.noteMain.nativeElement.scrollTop += hidden
  }

  private voicePanelTop() {
    return this.noteMain.nativeElement.querySelector('app-voice-recorder')?.getBoundingClientRect().top ?? window.innerHeight
  }

  private releaseVoiceNote() {
    this.voiceSession = null
    this.voiceNotice = ''
    this.voiceParagraphs = []
    this.voicePartial = undefined
    this.voice.release(this.voiceOwner)
  }

  private transcriptBody() {
    const last = this.checklistBlocks[this.checklistBlocks.length - 1]
    if (!this.isCbox.value || !last) return this.noteBody?.nativeElement
    if (!last.showText) {
      last.showText = true
      this.showTextAfterChecklist = true
      this.cd.detectChanges()
    }
    return this.bodyAfterChecklist(last.id)
  }

  removePendingAttachment(file: File, event?: Event) {
    event?.preventDefault()
    event?.stopPropagation()
    this.pendingAttachmentFiles = this.pendingAttachmentFiles.filter(item => item !== file)
  }

  async deleteAttachment(attachment: NoteAttachmentI, event?: Event) {
    event?.preventDefault()
    event?.stopPropagation()
    const noteId = this.currentNoteId()
    if (!noteId) return
    try {
      if (attachment.encrypted) await this.encryptedFiles.deleteAttachment(this.noteToEdit, attachment)
      else await this.Shared.note.db.deleteAttachment(noteId, attachment.id)
      this.attachments = this.attachments.filter(item => attachment.encrypted ? item.syncId !== attachment.syncId : item.id !== attachment.id)
      await this.notesService.load()
    } catch (error: any) {
      this.showAttachmentMessage(error?.error?.error || 'Could not delete attachment.')
    }
  }

  async downloadAttachment(attachment: NoteAttachmentI, event?: Event) {
    event?.preventDefault()
    event?.stopPropagation()
    try {
      if (attachment.encrypted) await this.encryptedFiles.download(this.noteToEdit, attachment)
      else await this.notesService.downloadAttachment(attachment)
    } catch (error: any) {
      this.showAttachmentMessage(error?.error?.error || 'Could not download attachment.')
    }
  }

  canOpenAttachment(attachment: NoteAttachmentI) {
    return !!this.notesService.attachmentViewType(attachment)
  }

  // Clicking an attachment opens files a browser can show in a new tab; the
  // download button and other file types still download (#184).
  async openAttachment(attachment: NoteAttachmentI, event?: Event) {
    const type = this.notesService.attachmentViewType(attachment)
    if (!type) return this.downloadAttachment(attachment, event)
    event?.preventDefault()
    event?.stopPropagation()
    const tab = this.notesService.openAttachmentTab()
    if (!tab) return this.downloadAttachment(attachment)
    try {
      const blob = attachment.encrypted
        ? await this.encryptedFiles.decrypted(this.noteToEdit, attachment)
        : await this.notesService.fetchAttachmentBlob(attachment)
      this.notesService.showBlobInTab(tab, blob, type)
    } catch (error: any) {
      tab.close()
      this.showAttachmentMessage(error?.error?.error || 'Could not open attachment.')
    }
  }

  async downloadImage(src: string, filename: string | undefined, event: Event) {
    if (!this.notesService.canUseNativeDownloads()) return
    event.preventDefault()
    event.stopPropagation()
    try {
      await this.notesService.downloadImage(src, filename)
    } catch (error: any) {
      this.showAttachmentMessage(error?.error?.error || 'Could not download image.')
    }
  }

  async downloadInlineImage(event: Event) {
    const target = event.target
    if (!(target instanceof HTMLImageElement) || !this.notesService.canUseNativeDownloads()) return
    await this.downloadImage(target.getAttribute('src') || target.src, target.getAttribute('alt') || 'kept-image', event)
  }

  attachmentIcon(attachment: Pick<NoteAttachmentI, 'mimeType' | 'originalName'> | File) {
    const name = 'name' in attachment ? attachment.name : attachment.originalName
    const mime = 'type' in attachment ? attachment.type : attachment.mimeType
    const ext = name.split('.').pop()?.toLowerCase() || ''
    if (audioAttachmentType(name)) return 'graphic_eq'
    if (mime.startsWith('image/')) return 'image'
    if (mime.includes('pdf')) return 'picture_as_pdf'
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

  private isAllowedAttachment(file: File) {
    const ext = `.${file.name.split('.').pop()?.toLowerCase() || ''}`
    return this.attachmentAccept.split(',').includes(ext)
  }

  private showAttachmentMessage(message: string) {
    try {
      Snackbar.show({ pos: 'bottom-left', text: uiText(message), duration: 3600 })
    } catch {}
  }

  moveImage(image: NoteImageI) {
    image.placement = image.placement === 'top' ? 'bottom' : 'top'
    this.queueAutosave()
  }

  removeImage(imageId: string) {
    this.images = this.images.filter(image => image.id !== imageId)
    this.inputLength.next({ ...this.inputLength.value, body: this.editorBodyHtml().length + this.images.length })
    this.queueAutosave()
  }

  private insertInlineImage(image: NoteImageI) {
    const body = this.activeBody()
    if (!body) return
    body.focus()

    const wrapper = this.buildInlineImageWrapper(image.dataUrl, image.name)

    const range = this.currentBodyRange(body)
    range.deleteContents()
    range.insertNode(wrapper)
    const spacer = document.createElement('div')
    spacer.innerHTML = '<br>'
    wrapper.after(spacer)
    range.setStartAfter(spacer)
    range.collapse(true)
    const selection = window.getSelection()
    selection?.removeAllRanges()
    selection?.addRange(range)
    this.lastBodyRange = range.cloneRange()
    this.onNoteBodyInput(body)
  }

  private buildInlineImageWrapper(src: string, alt: string) {
    const wrapper = document.createElement('div')
    wrapper.className = 'inline-note-image-wrap'
    wrapper.contentEditable = 'false'

    const img = document.createElement('img')
    img.className = 'inline-note-image'
    img.src = this.auth.authenticatedImageUrl(src)
    img.alt = alt || ''
    wrapper.appendChild(img)

    const del = document.createElement('button')
    del.type = 'button'
    del.className = 'inline-image-delete-btn H'
    del.setAttribute('aria-label', uiText('input.delete_image'))
    del.dataset['inlineImageTool'] = 'delete'
    del.innerHTML = '<span class="material-symbols-outlined">close</span>'
    wrapper.appendChild(del)

    return wrapper
  }

  // Adds delete buttons to inline images that came in via saved noteBody HTML
  // (which doesn't include the button markup since it's stripped on save).
  private hydrateInlineImageButtons() {
    for (const body of this.editorBodies()) {
      body.querySelectorAll<HTMLElement>('.inline-note-image-wrap').forEach(wrap => {
        if (wrap.querySelector('.inline-image-delete-btn')) return
        wrap.contentEditable = 'false'
        const del = document.createElement('button')
        del.type = 'button'
        del.className = 'inline-image-delete-btn H'
        del.setAttribute('aria-label', uiText('input.delete_image'))
        del.dataset['inlineImageTool'] = 'delete'
        del.innerHTML = '<span class="material-symbols-outlined">close</span>'
        wrap.appendChild(del)
      })
    }
  }

  onNoteBodyClick(event: Event) {
    const target = event.target as HTMLElement
    // A click edits the text, links included; Ctrl/Cmd+click opens a link,
    // as in checklist rows and other editors.
    const clicked = event.currentTarget as HTMLElement
    if (event instanceof MouseEvent && (event.ctrlKey || event.metaKey) && clicked.isContentEditable) {
      const link = this.linkAt(target, clicked)
      if (link) {
        event.preventDefault()
        this.openLink(link)
        return
      }
    }
    const deleteBtn = target.closest('[data-inline-image-tool="delete"]') as HTMLElement | null
    if (!deleteBtn) return
    event.preventDefault()
    event.stopPropagation()
    const wrap = deleteBtn.closest('.inline-note-image-wrap') as HTMLElement | null
    if (!wrap) return
    // Also remove the trailing <br> spacer that was inserted alongside the wrapper.
    const next = wrap.nextElementSibling
    wrap.remove()
    if (next && next.tagName === 'DIV' && next.innerHTML.trim().toLowerCase() === '<br>') next.remove()
    const body = this.bodyContaining(event.currentTarget as Node)
    if (body) this.onNoteBodyInput(body)
    this.queueAutosave()
  }

  // A tap on a link in text that isn't being edited opens it, as in checklist
  // rows. While editing, a tap places the caret so the link's text can change.
  bodyTouchStart(event: TouchEvent) {
    this.cancelBodyLinkTouch()
    const body = event.currentTarget as HTMLElement
    if (event.touches.length !== 1 || !body.isContentEditable || document.activeElement === body) return
    const href = this.linkAt(event.target, body)
    if (!href) return
    const touch = event.touches[0]
    const start = { body, href, identifier: touch.identifier, x: touch.clientX, y: touch.clientY, held: false,
      timer: undefined as ReturnType<typeof setTimeout> | undefined }
    // Without editing, the tap can't focus the text and open the keyboard.
    body.contentEditable = 'false'
    // A long press belongs to the system's text menu, so editing comes back first.
    start.timer = setTimeout(() => {
      start.held = true
      if (this.bodyLinkTouch === start) body.contentEditable = 'true'
    }, InputComponent.CBOX_TEXT_HOLD_MS)
    this.bodyLinkTouch = start
  }

  bodyTouchMove(event: TouchEvent) {
    const start = this.bodyLinkTouch
    const touch = start && Array.from(event.changedTouches).find(touch => touch.identifier === start.identifier)
    if (touch && (Math.abs(touch.clientX - start.x) > 10 || Math.abs(touch.clientY - start.y) > 10)) this.cancelBodyLinkTouch()
  }

  bodyTouchEnd(event: TouchEvent) {
    const start = this.bodyLinkTouch
    if (!start || !Array.from(event.changedTouches).some(touch => touch.identifier === start.identifier)) return
    this.cancelBodyLinkTouch()
    if (start.held) return
    event.preventDefault()
    this.openLink(start.href)
  }

  cancelBodyLinkTouch() {
    const start = this.bodyLinkTouch
    if (!start) return
    clearTimeout(start.timer)
    start.body.contentEditable = 'true'
    this.bodyLinkTouch = undefined
  }

  private moveInlineObjectToDrop(event: DragEvent) {
    const body = this.bodyContaining(event.target as Node) || this.activeBody()
    const inlineObject = this.draggedInlineObject
    if (!body || !inlineObject) return

    this.placeCaretFromDrop(event)
    const range = this.currentBodyRange(body)
    if (inlineObject.contains(range.commonAncestorContainer)) {
      this.dragEndInlineImage()
      return
    }

    range.deleteContents()
    range.insertNode(inlineObject)
    const spacer = document.createElement('div')
    spacer.innerHTML = '<br>'
    inlineObject.after(spacer)
    range.setStartAfter(spacer)
    range.collapse(true)
    const selection = window.getSelection()
    selection?.removeAllRanges()
    selection?.addRange(range)
    this.onNoteBodyInput(body)
    this.dragEndInlineImage()
  }

  private currentBodyRange(body: HTMLDivElement) {
    const selection = window.getSelection()
    if (selection?.rangeCount) {
      const range = selection.getRangeAt(0)
      if (body.contains(range.commonAncestorContainer)) return range
    }
    if (this.lastBodyRange && body.contains(this.lastBodyRange.commonAncestorContainer)) {
      return this.lastBodyRange.cloneRange()
    }
    const range = document.createRange()
    range.selectNodeContents(body)
    range.collapse(false)
    return range
  }

  private placeCaretFromDrop(event: DragEvent) {
    const body = this.bodyContaining(event.target as Node) || this.activeBody()
    if (!body) return
    const documentWithCaret = document as Document & {
      caretRangeFromPoint?: (x: number, y: number) => Range | null
      caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node, offset: number } | null
    }
    const range = documentWithCaret.caretRangeFromPoint?.(event.clientX, event.clientY)
    const position = documentWithCaret.caretPositionFromPoint?.(event.clientX, event.clientY)
      const nextRange = range || document.createRange()
    if (!range && position) nextRange.setStart(position.offsetNode, position.offset)
    const inlineObject = this.draggedInlineObject
    if (inlineObject && inlineObject.contains(nextRange.commonAncestorContainer)) return
    if (body.contains(nextRange.commonAncestorContainer)) {
      nextRange.collapse(true)
      this.lastBodyRange = nextRange.cloneRange()
      const selection = window.getSelection()
      selection?.removeAllRanges()
      selection?.addRange(nextRange)
    }
  }


  //? checkboxes  --------------------------------------------------

  cboxPhKeyDown($event: KeyboardEvent) {
    if ($event.isComposing || $event.keyCode === 229) return
    if ($event.ctrlKey || $event.metaKey || $event.altKey) return
    if ($event.key === 'Enter') {
      $event.preventDefault()
      this.enterFromChecklistPlaceholder()
      return
    }
    if (($event.key === 'Backspace' || $event.key === 'Delete') && !$event.shiftKey) {
      if (this.removeEmptyChecklistFrom($event.currentTarget as HTMLDivElement)) $event.preventDefault()
      return
    }
    const isLetter = /^[a-zA-Z0-9!@#$%^&*()_+\-=\[\]{};':"²^\\|,.<>\/?éèçµ]$/i.test($event.key)
    // ex : if he clicked the f1 btn for example, nothing would happen, otherwise : 
    if (!isLetter) return
    $event.preventDefault()
    let enteredValue = $event.key
    const row = this.addCheckBox(enteredValue) // a new checkbox will appear in the html
    this.cd.detectChanges()
    this.focusCboxInputEnd(row.id)
  }

  cboxPhBeforeInput(event: InputEvent) {
    // Mobile keyboards may send beforeinput without a usable keydown.
    if (!event.isComposing && ['deleteContentBackward', 'deleteContentForward'].includes(event.inputType)) {
      if (this.removeEmptyChecklistFrom(event.currentTarget as HTMLDivElement)) event.preventDefault()
      return
    }
    if (event.isComposing || !['insertParagraph', 'insertLineBreak'].includes(event.inputType)) return
    event.preventDefault()
    this.enterFromChecklistPlaceholder()
  }

  private enterFromChecklistPlaceholder() {
    if (this.hasMeaningfulBody(this.cboxPh?.nativeElement.innerHTML)) {
      this.addCheckBoxFromPlaceholder()
      const row = this.addCheckBox('')
      this.cd.detectChanges()
      this.focusCboxInputEnd(row.id)
    } else this.leaveChecklistForText()
  }

  private leaveChecklistForText(id?: number, target?: HTMLDivElement) {
    if (id !== undefined) {
      const current = this.checkBoxes.find(cb => cb.id === id)
      if (!current || this.hasMeaningfulBody(target?.innerHTML || current.data)) return false
      const section = this.checklistRowsForSection(this.preferences.value.moveCompletedChecklistItemsToBottom ? current.done : false, checklistId(current))
      if (section[section.length - 1]?.id !== id) return false
    }
    const before = this.checklistModeSnapshot()
    const listId = id === undefined ? this.activeChecklistId : checklistId(this.checkBoxes.find(row => row.id === id))
    const remaining = before.checkBoxes.filter(cb => cb.id !== id)
    const keepList = remaining.some(row => checklistId(row) === listId)
    const parts = this.editorBodyParts()
    const index = parts.findIndex(part => part.type === 'checklist' && part.id === listId)
    if (index < 0) return false
    const exitLineHtml = '<div class="editor-checklist-exit-line"><br></div>'
    const following = parts[index + 1]
    if (following?.type === 'text') following.html = exitLineHtml + following.html
    if (!keepList) {
      parts.splice(index, 1)
      const previous = parts[index - 1], next = parts[index]
      if (previous?.type === 'text' && next?.type === 'text') {
        previous.html += next.html; parts.splice(index, 1)
      }
    }
    const previousList = [...parts.slice(0, index)].reverse().find(part => part.type === 'checklist')
    this.applyChecklistModeSnapshot({ ...before, checkBoxes: remaining,
      drafts: { ...before.drafts, [listId]: '' }, isCbox: parts.some(part => part.type === 'checklist'),
      bodyHtml: serializeChecklistBody(parts) })
    const body = keepList ? this.bodyAfterChecklist(listId)
      : previousList?.type === 'checklist' ? this.bodyAfterChecklist(previousList.id) : this.noteBody?.nativeElement
    if (!body) return true
    const exitLine = body.querySelector<HTMLElement>('.editor-checklist-exit-line')
    exitLine?.removeAttribute('class')
    this.recordChecklistModeChange(before)
    body.focus()
    const caret = document.createRange()
    caret.selectNodeContents(exitLine || body)
    caret.collapse(true)
    const selection = window.getSelection()
    selection?.removeAllRanges()
    selection?.addRange(caret)
    return true
  }

  cboxPhInput() {
    const value = this.cboxPh?.nativeElement.innerHTML || ''
    if (!value.trim()) return
    this.cboxPh?.nativeElement.replaceChildren()
    const row = this.addCheckBox(value)
    this.cd.detectChanges()
    this.focusCboxInputEnd(row.id)
  }

  cboxPhClick() {
    this.cboxPh?.nativeElement.focus()
  }

  // Focus the row that was just added. Not the last visible row: with
  // completed items shown below, that is a checked item, and the rest of
  // the word being typed would land in it.
  private focusCboxInputEnd(id: number) {
    const el = this.visibleCboxInputs(this.activeChecklistId).find(row => Number(row.dataset['cboxId']) === id)
    if (!el) return
    el.focus()
    const sel = window.getSelection()
    sel?.selectAllChildren(el)
    sel?.collapseToEnd()
  }

  addCheckBox(data: string, insertAfterId?: number, options: { done?: boolean } = {}) {
    this.syncCboxDomIntoModel()
    const listId = insertAfterId === undefined ? this.activeChecklistId : checklistId(this.checkBoxes.find(row => row.id === insertAfterId))
    const cb: CheckboxI = {
      ...(listId !== DEFAULT_CHECKLIST_ID ? { listId } : {}),
      done: options.done ?? false,
      data: data,
      id: this.newChecklistItemId(this.checkBoxes.map(c => Number(c.id))),
      indentLevel: 0
    }
    if (insertAfterId !== undefined) {
      const idx = this.checkBoxes.findIndex(item => item.id === insertAfterId)
      if (idx >= 0) {
        cb.indentLevel = this.checkboxIndentLevel(this.checkBoxes[idx])
        this.checkBoxes.splice(idx + 1, 0, cb)
      } else {
        this.checkBoxes.push(cb)
      }
    } else {
      const last = this.checkBoxes.map(row => checklistId(row)).lastIndexOf(listId)
      this.checkBoxes.splice(last < 0 ? this.checkBoxes.length : last + 1, 0, cb)
    }
    this.cboxSuggestionEligibleIds.add(cb.id)
    this.inputLength.next({ ...this.inputLength.value, cb: this.checkBoxes.length })
    this.pushCboxHistorySnapshot()
    this.queueAutosave()
    return cb
  }

  addCheckBoxFromPlaceholder() {
    const value = this.cboxPh?.nativeElement.innerHTML || ''
    this.cboxPh?.nativeElement.replaceChildren()
    if (value.trim()) this.addCheckBox(value)
  }

  cboxInputFocus(event: FocusEvent) {
    const el = event.target as HTMLDivElement
    if (this.cboxSuggestionBlurTimer) clearTimeout(this.cboxSuggestionBlurTimer)
    this.activeChecklistId = el.closest<HTMLElement>('[data-checklist-id]')?.dataset['checklistId'] || DEFAULT_CHECKLIST_ID
    const focusedId = Number(el.dataset['cboxId'])
    this.activeCboxSuggestionRowId = Number.isFinite(focusedId) ? focusedId : undefined
    const focusRange = this.pendingCboxFocusRange
    this.pendingCboxFocusRange = undefined
    this.rememberTextHistoryTarget(el)
    setTimeout(() => {
      if (document.activeElement !== el) return
      const id = Number(el.dataset['cboxId'])
      const pending = this.pendingCboxFocusPoint
      if (pending && pending.id === id) {
        this.pendingCboxFocusPoint = undefined
        this.placeCboxCaretAtPoint(el, pending.x, pending.y)
        return
      }
      const sel = window.getSelection()
      if (focusRange && el.contains(focusRange.commonAncestorContainer)) {
        sel?.removeAllRanges()
        sel?.addRange(focusRange)
        return
      }
      // Native long-press selection owns the caret; don't collapse it to the
      // end of the row when the browser focuses an editable during the hold.
      if ((this.cboxTextTouch?.id === focusedId && this.cboxTextTouch.held) || this.hasCboxTextSelection(el)) return
      const range = document.createRange()
      range.selectNodeContents(el)
      range.collapse(false)
      sel?.removeAllRanges()
      sel?.addRange(range)
    }, 0)
  }

  cboxInputBlur(id: number) {
    if (this.cboxSuggestionBlurTimer) clearTimeout(this.cboxSuggestionBlurTimer)
    this.cboxSuggestionBlurTimer = setTimeout(() => {
      const focused = document.activeElement as HTMLElement | null
      if (focused?.closest(`[data-cbox-suggestion-draft-id="${id}"]`)) return
      if (this.activeCboxSuggestionRowId === id) {
        this.activeCboxSuggestionRowId = undefined
        this.cd.detectChanges()
      }
    }, 150)
  }

  cboxTextTouchStart(event: TouchEvent, id: number, el: HTMLDivElement) {
    this.cancelCboxTextTouch()
    this.pendingCboxFocusPoint = undefined
    if (event.touches.length !== 1) return
    const touch = event.touches[0]
    const wasFocused = document.activeElement === el
    const start: ChecklistTextTouch = {
      id, identifier: touch.identifier, el,
      x: touch.clientX, y: touch.clientY,
      moved: false, wasFocused, disabledEditing: !wasFocused,
      held: false, nativeMenu: false, hadSelection: this.hasCboxTextSelection(el)
    }
    this.cboxTextTouch = start
    if (start.disabledEditing) el.contentEditable = 'false'
    // Restore editability before native long-press recognition, without
    // focusing the field or moving its selection (which would open a keyboard).
    this.cboxTextHoldTimer = setTimeout(() => {
      this.cboxTextHoldTimer = undefined
      if (this.cboxTextTouch !== start || start.moved) return
      if (this.destroyed || !el.isConnected) { this.cancelCboxTextTouch(); return }
      start.held = true
      el.contentEditable = 'true'
      start.disabledEditing = false
    }, InputComponent.CBOX_TEXT_HOLD_MS)
  }

  private clearCboxTextHold() {
    if (this.cboxTextHoldTimer !== undefined) clearTimeout(this.cboxTextHoldTimer)
    this.cboxTextHoldTimer = undefined
  }

  private cancelCboxTextTouch() {
    this.clearCboxTextHold()
    if (this.cboxTextTouch?.disabledEditing) this.cboxTextTouch.el.contentEditable = 'true'
    this.cboxTextTouch = undefined
  }

  private hasCboxTextSelection(el: HTMLDivElement) {
    const selection = window.getSelection()
    return !!(selection && !selection.isCollapsed && selection.anchorNode && selection.focusNode
      && el.contains(selection.anchorNode) && el.contains(selection.focusNode))
  }

  cboxTextContextMenu(id: number, el: HTMLDivElement) {
    const start = this.cboxTextTouch
    if (!start || start.id !== id || start.moved) return
    this.clearCboxTextHold()
    start.nativeMenu = true
    this.pendingCboxFocusPoint = undefined
    el.contentEditable = 'true'
    start.disabledEditing = false
  }

  cboxTextTouchMove(event: TouchEvent, id: number, el: HTMLDivElement) {
    const start = this.cboxTextTouch
    if (!start || start.id !== id) return
    if (event.touches.length !== 1) { this.cancelCboxTextTouch(); return }
    const touch = event.touches[0]
    if (touch.identifier !== start.identifier) return
    if (Math.abs(touch.clientX - start.x) <= 10 && Math.abs(touch.clientY - start.y) <= 10) return

    this.clearCboxTextHold()
    this.pendingCboxFocusPoint = undefined
    // Movement may be adjusting the OS selection, rather than scrolling.
    if (!start.moved && (start.nativeMenu || this.hasCboxTextSelection(el))) return
    start.moved = true
    if (!start.wasFocused) {
      // This also covers a scroll that starts after the 300ms hold expired.
      el.contentEditable = 'false'
      start.disabledEditing = true
      if (document.activeElement === el) el.blur()
    }
  }

  cboxTextTouchCancel(id: number, el: HTMLDivElement) {
    if (this.cboxTextTouch?.id === id) this.cancelCboxTextTouch()
  }

  focusCboxFromTouch(event: TouchEvent, id: number, el: HTMLDivElement) {
    const start = this.cboxTextTouch
    if (!start || start.id !== id) return
    const touch = Array.from(event.changedTouches).find(touch => touch.identifier === start.identifier)
    if (!touch) return
    this.cancelCboxTextTouch()
    const moved = start.moved || Math.abs(touch.clientX - start.x) > 10 || Math.abs(touch.clientY - start.y) > 10
    if (moved && !start.wasFocused && !start.nativeMenu && !this.hasCboxTextSelection(el) && document.activeElement === el) el.blur()
    if (start.held || start.nativeMenu || moved || (!start.hadSelection && this.hasCboxTextSelection(el))) {
      // A long press belongs to the system menu/selection. Never turn its
      // release into our ordinary tap-to-place-caret operation.
      this.pendingCboxFocusPoint = undefined
      return
    }
    // A tap on a link in a row that isn't being edited opens it, as links do
    // elsewhere. While editing the row, a tap still places the caret.
    const link = !start.wasFocused && this.linkAt(event.target, el)
    if (link) {
      event.preventDefault()
      this.pendingCboxFocusPoint = undefined
      this.openLink(link)
      return
    }

    this.pendingCboxFocusPoint = { id, x: touch.clientX, y: touch.clientY }
    if (document.activeElement !== el) el.focus({ preventScroll: true })
    requestAnimationFrame(() => {
      const pending = this.pendingCboxFocusPoint
      if (pending && pending.id === id && document.activeElement === el) {
        this.pendingCboxFocusPoint = undefined
        this.placeCboxCaretAtPoint(el, pending.x, pending.y)
      }
    })
  }

  // With a mouse, a row is edited by clicking into it, so Ctrl/Cmd+click opens
  // a link instead, like other editors.
  cboxLinkClick(event: MouseEvent, el: HTMLDivElement) {
    if (!(event.ctrlKey || event.metaKey)) return
    const link = this.linkAt(event.target, el)
    if (!link) return
    event.preventDefault()
    this.openLink(link)
  }

  // The link under a click or tap in a note's text or a checklist row: the
  // nearest http(s), mailto or tel link, never one in code.
  private linkAt(target: EventTarget | null, el: HTMLElement) {
    const node = target as (Node & Partial<Element>) | null
    const element = typeof node?.closest === 'function' ? node as Element : node?.parentElement
    const anchor = element?.closest<HTMLAnchorElement>('a[href]')
    if (!anchor || !el.contains(anchor) || anchor.closest('pre, code')) return ''
    const href = anchor.href || anchor.getAttribute('href') || ''
    return /^(https?:|mailto:|tel:)/i.test(href) ? href : ''
  }

  private openLink(href: string) {
    // The native apps hand this to the system browser or the matching app.
    window.open(href, '_blank', 'noopener,noreferrer')
  }

  private cboxCaretRangeAtPoint(el: HTMLDivElement, x: number, y: number) {
    const doc = document as Document & {
      caretRangeFromPoint?: (x: number, y: number) => Range | null,
      caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node, offset: number } | null
    }
    let range = doc.caretRangeFromPoint?.(x, y) || null
    if (!range) {
      const position = doc.caretPositionFromPoint?.(x, y)
      if (position) {
        range = document.createRange()
        range.setStart(position.offsetNode, position.offset)
      }
    }
    if (!range || !el.contains(range.commonAncestorContainer)) {
      range = document.createRange()
      range.selectNodeContents(el)
      range.collapse(false)
    } else {
      range.collapse(true)
    }
    return range
  }

  private placeCboxCaretAtPoint(el: HTMLDivElement, x: number, y: number) {
    const range = this.cboxCaretRangeAtPoint(el, x, y)
    const sel = window.getSelection()
    sel?.removeAllRanges()
    sel?.addRange(range)
  }

  onCboxInput(id: number, el?: HTMLDivElement) {
    if (!this.checkBoxes.some(candidate => candidate.id === id)) return
    if (el && this.activeCboxSuggestionRowId === id && this.cboxSuggestionEligibleIds.has(id)) {
      this.cboxSuggestionDraftValues.set(id, el.innerHTML)
    }
    this.dismissedCboxSuggestionIds.delete(id)
    this.lastCboxTextInputAt = Date.now()
    this.cboxTextDirty = true
    this.cboxHistoryRedoMode = false
    this.queueAutosave()
  }

  completedCboxSuggestions(id: number) {
    if (this.activeCboxSuggestionRowId !== id || !this.cboxSuggestionEligibleIds.has(id) || this.dismissedCboxSuggestionIds.has(id)) return []
    const draft = this.checkBoxes.find(item => item.id === id)
    if (!draft || draft.done) return []
    const query = this.normalizedCboxSuggestionText(this.cboxSuggestionDraftValues.get(id) ?? draft.data)
    if (!query) return []

    return this.checkBoxes
      .filter(item => item.done && checklistId(item) === checklistId(draft) && this.normalizedCboxSuggestionText(item.data).startsWith(query))
      .slice(0, 5)
  }

  cboxSuggestionLabel(item: CheckboxI) {
    return this.notePlainText(String(item.data || ''))
  }

  cboxSuggestionKeyDown(event: KeyboardEvent, draftId: number, completedId: number, index: number) {
    if (event.key === 'Enter') {
      event.preventDefault()
      event.stopPropagation()
      this.restoreCompletedCboxSuggestion(draftId, completedId, event)
      return
    }
    if (event.key === 'Escape') {
      this.dismissCboxSuggestions(draftId, event, true)
      return
    }
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return

    event.preventDefault()
    event.stopPropagation()
    const buttons = this.cboxSuggestionButtons(draftId)
    if (!buttons.length) return
    const step = event.key === 'ArrowDown' ? 1 : -1
    buttons[(index + step + buttons.length) % buttons.length]?.focus()
  }

  private focusFirstCboxSuggestion(draftId: number) {
    requestAnimationFrame(() => this.cboxSuggestionButtons(draftId)[0]?.focus())
  }

  private cboxSuggestionButtons(draftId: number) {
    return Array.from(document.querySelectorAll<HTMLButtonElement>(
      `[data-cbox-suggestion-draft-id="${draftId}"] .cbox-restore-suggestion`
    ))
  }

  private dismissCboxSuggestions(draftId: number, event: KeyboardEvent, restoreDraftFocus = false) {
    event.preventDefault()
    event.stopPropagation()
    this.dismissedCboxSuggestionIds.add(draftId)
    this.cd.detectChanges()

    if (restoreDraftFocus) {
      requestAnimationFrame(() => {
        const draft = document.querySelector(`[data-cbox-id="${draftId}"]`) as HTMLDivElement | null
        draft?.focus({ preventScroll: true })
      })
    }
  }

  restoreCompletedCboxSuggestion(draftId: number, completedId: number, event?: Event) {
    event?.preventDefault()
    event?.stopPropagation()
    this.syncCboxDomIntoModel()

    const draftIndex = this.checkBoxes.findIndex(item => item.id === draftId)
    const completedIndex = this.checkBoxes.findIndex(item => item.id === completedId && item.done)
    if (draftIndex < 0 || completedIndex < 0 || draftId === completedId
      || checklistId(this.checkBoxes[draftIndex]) !== checklistId(this.checkBoxes[completedIndex])) return

    const draftIndent = this.checkboxIndentLevel(this.checkBoxes[draftIndex])
    const subtreeIndexes = [completedIndex, ...this.childIndexesForParent(completedIndex)]
    const subtreeIds = new Set(subtreeIndexes.map(index => this.checkBoxes[index].id))
    const baseIndent = this.checkboxIndentLevel(this.checkBoxes[completedIndex])
    const indentDelta = draftIndent - baseIndent
    const restored = subtreeIndexes.map(index => ({
      ...this.checkBoxes[index],
      done: false,
      indentLevel: normalizeIndentLevel(this.checkboxIndentLevel(this.checkBoxes[index]) + indentDelta)
    }))
    const removedBeforeDraft = subtreeIndexes.filter(index => index < draftIndex).length
    const remaining = this.checkBoxes.filter(item => item.id !== draftId && !subtreeIds.has(item.id))
    const insertAt = Math.max(0, Math.min(draftIndex - removedBeforeDraft, remaining.length))
    remaining.splice(insertAt, 0, ...restored)

    this.checkBoxes = normalizeIndentLevels(remaining)
    this.noteToEdit.checkBoxes = this.checkBoxes
    this.cboxSuggestionEligibleIds.delete(draftId)
    this.cboxSuggestionDraftValues.delete(draftId)
    this.dismissedCboxSuggestionIds.delete(draftId)
    this.activeCboxSuggestionRowId = undefined
    this.inputLength.next({ ...this.inputLength.value, cb: this.checkBoxes.length })
    this.pushCboxHistorySnapshot()
    this.cd.detectChanges()
    this.queueAutosave()

    requestAnimationFrame(() => {
      const restoredEl = document.querySelector(`[data-cbox-id="${completedId}"]`) as HTMLDivElement | null
      restoredEl?.focus({ preventScroll: true })
    })
  }

  private normalizedCboxSuggestionText(value: unknown) {
    return this.notePlainText(String(value || '')).toLocaleLowerCase().trim()
  }

  cBoxKeyDown($event: KeyboardEvent, id: number) {
    if ($event.isComposing || $event.keyCode === 229) return
    let target = $event.target as HTMLDivElement
    const suggestions = this.completedCboxSuggestions(id)
    if ($event.key === 'Escape' && suggestions.length) {
      this.dismissCboxSuggestions(id, $event)
      return
    }
    if ($event.key === 'Tab') {
      if (!$event.shiftKey && suggestions.length) {
        $event.preventDefault()
        $event.stopPropagation()
        this.focusFirstCboxSuggestion(id)
        return
      }
      $event.preventDefault()
      this.adjustCboxIndentLevel(id, $event.shiftKey ? -1 : 1)
      return
    }
    if ($event.key === 'Enter') {
      $event.preventDefault()
      this.splitCboxAtSelection(id, target)
      return
    }
    if (($event.key === 'ArrowUp' || $event.key === 'ArrowDown') &&
      !$event.shiftKey && !$event.ctrlKey && !$event.metaKey && !$event.altKey) {
      if (this.moveCboxCaretVertically(target, $event.key === 'ArrowDown' ? 1 : -1)) $event.preventDefault()
      return
    }
    if (($event.key === 'Backspace' || $event.key === 'Delete') && !($event.shiftKey || $event.ctrlKey || $event.metaKey || $event.altKey)
      && this.removeEmptyChecklistFrom(target)) {
      $event.preventDefault()
      return
    }
    if ($event.key === 'Backspace') {
      if (this.joinCboxAtStart(id, target)) $event.preventDefault()
    }
  }

  cboxBeforeInput(event: InputEvent, id: number, targetEl?: HTMLDivElement) {
    // Mobile keyboards may send beforeinput without a usable keydown.
    if (event.isComposing) return
    const target = targetEl || (event.currentTarget as HTMLDivElement)
    if (['deleteContentBackward', 'deleteContentForward'].includes(event.inputType)
      && this.removeEmptyChecklistFrom(target)) {
      event.preventDefault()
      return
    }
    if (event.inputType === 'deleteContentBackward') {
      if (this.joinCboxAtStart(id, target)) event.preventDefault()
      return
    }
    if (!['insertParagraph', 'insertLineBreak'].includes(event.inputType)) return
    event.preventDefault()
    this.splitCboxAtSelection(id, target)
  }

  private visibleCboxInputs(listId?: string) {
    return Array.from(this.noteContainer.nativeElement.querySelectorAll<HTMLDivElement>('[data-cbox-id]'))
      .filter(el => el.getClientRects().length > 0 && (!listId || el.closest<HTMLElement>('[data-checklist-id]')?.dataset['checklistId'] === listId))
  }

  private focusCboxAtRange(el: HTMLDivElement, range: Range) {
    this.pendingCboxFocusRange = range.cloneRange()
    el.focus()
    const selection = window.getSelection()
    selection?.removeAllRanges()
    selection?.addRange(range)
    this.pendingCboxFocusRange = undefined
  }

  private joinCboxAtStart(id: number, target: HTMLDivElement) {
    const selection = window.getSelection()
    if (!selection?.isCollapsed || !selection.rangeCount) return false
    const caret = selection.getRangeAt(0)
    if (!target.contains(caret.startContainer)) return false
    const prefix = document.createRange()
    prefix.selectNodeContents(target)
    prefix.setEnd(caret.startContainer, caret.startOffset)
    const content = prefix.cloneContents()
    if (content.textContent || content.querySelector('br, img')) return false

    const inputs = this.visibleCboxInputs(checklistId(this.checkBoxes.find(cb => cb.id === Number(target.dataset['cboxId']))))
    const previous = inputs[inputs.indexOf(target) - 1]
    // There is no row to join into above the first visible item.
    if (!previous) return true
    this.syncCboxDomIntoModel()
    this.pushCboxHistorySnapshot()
    const previousId = Number(previous.dataset['cboxId'])
    const previousRow = this.checkBoxes.find(cb => cb.id === previousId)
    if (!previousRow) return true
    const offset = previous.textContent?.length || 0
    if (!previous.textContent && !previous.querySelector('img')) previous.replaceChildren()
    if (target.textContent || target.querySelector('img')) {
      previous.append(...Array.from(target.cloneNode(true).childNodes))
    }
    previousRow.data = previous.innerHTML
    this.cboxSuggestionDraftValues.set(previousId, previousRow.data)
    this.cboxTools(id).remove()
    this.noteToEdit.checkBoxes = this.checkBoxes
    this.cd.detectChanges()

    // The binding may have rebuilt the rich text, so find the join in the new DOM.
    const range = document.createRange()
    range.selectNodeContents(previous)
    range.collapse(false)
    const walker = document.createTreeWalker(previous, NodeFilter.SHOW_TEXT)
    let remaining = offset
    let text: Node | null
    while ((text = walker.nextNode())) {
      if (remaining <= (text.textContent?.length || 0)) {
        range.setStart(text, remaining)
        range.collapse(true)
        break
      }
      remaining -= text.textContent?.length || 0
    }
    this.focusCboxAtRange(previous, range)
    return true
  }

  private moveCboxCaretVertically(target: HTMLDivElement, direction: number) {
    const selection = window.getSelection()
    if (!selection?.isCollapsed || !selection.rangeCount) return false
    const caret = selection.getRangeAt(0)
    if (!target.contains(caret.startContainer)) return false
    const contents = document.createRange()
    contents.selectNodeContents(target)
    const lines = Array.from(contents.getClientRects()).filter(rect => rect.height > 0)
    const caretRect = caret.getClientRects()[0] || target.getBoundingClientRect()
    if (lines.length) {
      const firstTop = Math.min(...lines.map(rect => rect.top))
      const lastBottom = Math.max(...lines.map(rect => rect.bottom))
      // Let the browser navigate within a row that wraps onto several lines.
      if (direction < 0 && caretRect.top > firstTop + caretRect.height / 2) return false
      if (direction > 0 && caretRect.bottom < lastBottom - caretRect.height / 2) return false
    }
    const inputs = this.visibleCboxInputs(checklistId(this.checkBoxes.find(cb => cb.id === Number(target.dataset['cboxId']))))
    const next = inputs[inputs.indexOf(target) + direction]
    if (!next) return false
    contents.selectNodeContents(next)
    const nextLines = Array.from(contents.getClientRects()).filter(rect => rect.height > 0)
    const line = direction > 0 ? nextLines[0] : nextLines[nextLines.length - 1]
    const bounds = next.getBoundingClientRect()
    const x = Math.max(bounds.left + 1, Math.min(caretRect.left, bounds.right - 1))
    const y = line ? (line.top + line.bottom) / 2 : bounds.top + bounds.height / 2
    this.focusCboxAtRange(next, this.cboxCaretRangeAtPoint(next, x, y))
    return true
  }

  private splitCboxAtSelection(id: number, target: HTMLDivElement) {
    this.syncCboxDomIntoModel()
    const current = this.checkBoxes.find(cb => cb.id === id)
    if (!current) return
    if (this.leaveChecklistForText(id, target)) return
    this.pushCboxHistorySnapshot()

    const selection = window.getSelection()
    let range = selection?.rangeCount ? selection.getRangeAt(0) : undefined
    if (!range || !target.contains(range.startContainer) || !target.contains(range.endContainer)) {
      range = document.createRange()
      range.selectNodeContents(target)
      range.collapse(false)
    }
    const before = document.createRange()
    before.selectNodeContents(target)
    before.setEnd(range.startContainer, range.startOffset)
    const after = document.createRange()
    after.selectNodeContents(target)
    after.setStart(range.endContainer, range.endOffset)
    const html = (part: Range) => {
      const container = document.createElement('div')
      container.append(part.cloneContents())
      return container.textContent || container.querySelector('br, img') ? container.innerHTML : ''
    }
    const beforeHtml = html(before)
    const afterHtml = html(after)
    target.innerHTML = beforeHtml
    current.data = beforeHtml
    this.cboxSuggestionDraftValues.set(id, beforeHtml)
    const next = this.addCheckBox(afterHtml, id, { done: current.done })
    this.cd.detectChanges()
    const nextEl = this.noteContainer.nativeElement.querySelector<HTMLDivElement>(`[data-cbox-id="${next.id}"]`)
    if (!nextEl) return
    const caret = document.createRange()
    caret.selectNodeContents(nextEl)
    caret.collapse(true)
    this.focusCboxAtRange(nextEl, caret)
  }


  cboxPrepareDrag(id: number) {
    this.dragReadyCboxId = id
  }

  cboxCancelDrag() {
    this.dragReadyCboxId = undefined
  }

  cboxDragStart(id: number, event: DragEvent) {
    this.syncCboxDomIntoModel()
    this.draggedCboxId = id
    this.cboxDragOrderChanged = false
    this.cboxTouchIndentHandled = false
    this.cboxTouchStartX = event.clientX
    this.cboxTouchStartY = event.clientY
    this.cboxDragDrift = { left: event.clientX, right: event.clientX }
    this.cboxTouchStartIndent = displayedIndentLevelAt(this.checkBoxes, this.checkBoxes.findIndex(cb => cb.id === id), this.indentOptions())
    if (event.dataTransfer) {
      event.dataTransfer.effectAllowed = 'move'
      const row = event.currentTarget as HTMLElement
      this.createCboxDragImage(row, event.clientX, event.clientY)
      this.moveCboxDragImage(event)
      event.dataTransfer.setDragImage(this.getTransparentDragImage(), 0, 0)
    }
  }

  beginCodeEdit() { this.codeEditBefore = this.checklistModeSnapshot() }

  finishCodeEdit(body: HTMLDivElement) {
    if (this.codeEditBefore) {
      this.recordChecklistModeChange(this.codeEditBefore)
      this.codeEditBefore = undefined
    }
    this.onNoteBodyInput(body)
  }

  // ── Indentation and bullets in the note body ────────────────────────────
  // Tab/Shift+Tab indents the selected lines from their start: margin-left, or
  // margin-right in right-to-left text (both allowed by the sanitiser). Enter
  // keeps the indentation and continues "- ", "* ", "• " or "1. " / "1) "
  // (counting up), and Enter on an empty marker line ends the list. Backspace
  // at the start of an indented line removes one level.
  // Undo: indentation steps keep their own history (bodyIndentUndo), and the
  // rest goes through the browser's editing commands.
  // Keyboard users can always leave the body: Shift+Tab on lines that aren't
  // indented moves focus as usual, and after Escape the next Tab or Shift+Tab
  // moves focus instead of indenting.
  private static readonly BODY_INDENT_PX = 24
  private static readonly BODY_MAX_INDENT = 8
  private static readonly INDENTABLE_BLOCKS = new Set(['DIV', 'P', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'BLOCKQUOTE'])
  private static readonly OTHER_BLOCKS = new Set(['UL', 'OL', 'PRE', 'TABLE', 'HR'])
  private static readonly BULLET_PATTERN = /^[\s\u00a0]*(?:([-*•])|(\d{1,9})([.)]))[\s\u00a0]/

  private isLineBlock(node: Node): node is HTMLElement {
    return node.nodeType === 1 && InputComponent.INDENTABLE_BLOCKS.has((node as Element).nodeName)
  }

  private isOtherBlock(node: Node): boolean {
    return node.nodeType === 1 && InputComponent.OTHER_BLOCKS.has((node as Element).nodeName)
  }

  private topLevelChild(body: HTMLElement, node: Node): Node | undefined {
    let current: Node | null = node
    while (current && current.parentNode !== body) current = current.parentNode
    return current || undefined
  }

  /** The body's top-level node at a selection point, including points on the body itself. */
  private topLevelAt(body: HTMLElement, container: Node, offset: number): Node | undefined {
    if (container !== body) return this.topLevelChild(body, container)
    return body.childNodes[offset] || body.childNodes[offset - 1] || undefined
  }

  /** Consecutive text nodes/inline elements without a block element that `top` belongs to. */
  private inlineRun(body: HTMLElement, top: Node): Node[] {
    const isBlock = (node: Node) => this.isLineBlock(node) || this.isOtherBlock(node)
    let first: Node = top
    while (first.previousSibling && !isBlock(first.previousSibling)) first = first.previousSibling
    const run: Node[] = []
    for (let node: Node | null = first; node && !isBlock(node); node = node.nextSibling) run.push(node)
    return run
  }

  /** Wraps loose lines directly in the note body in a div so they can carry an indentation. */
  private wrapBareLines(body: HTMLElement, selection: Selection): BodyIndentChange['wrapped'] {
    const anchor = [selection.anchorNode, selection.anchorOffset, selection.focusNode, selection.focusOffset] as const
    const wrapped: BodyIndentChange['wrapped'] = []
    let run: Node[] = []
    const flush = () => {
      // Whitespace-only text between blocks would become a visible empty line.
      if (run.some(node => node.nodeType !== 3 || /\S/.test(node.textContent || ''))) {
        const wrapper = document.createElement('div')
        body.insertBefore(wrapper, run[0])
        run.forEach(node => wrapper.append(node))
        wrapped.push({ wrapper, nodes: run })
      }
      run = []
    }
    for (const node of Array.from(body.childNodes)) {
      if (this.isLineBlock(node) || this.isOtherBlock(node)) flush()
      else run.push(node)
    }
    flush()
    if (anchor[0] && anchor[2]) selection.setBaseAndExtent(anchor[0], anchor[1], anchor[2], anchor[3])
    return wrapped
  }

  /** The indentable lines the range touches, in order. */
  private selectedBodyLines(body: HTMLElement, range: Range): HTMLElement[] {
    const first = this.topLevelAt(body, range.startContainer, range.startOffset)
    const last = this.topLevelAt(body, range.endContainer, range.endOffset)
    if (!first || !last) return []
    const lines: HTMLElement[] = []
    let inRange = false
    for (const child of Array.from(body.childNodes)) {
      if (child === first) inRange = true
      if (inRange && this.isLineBlock(child)) lines.push(child)
      if (child === last) break
    }
    return lines
  }

  // Indent from the start of the line: the right side for right-to-left text.
  private indentSide(line: HTMLElement): 'margin-left' | 'margin-right' {
    return getComputedStyle(line).direction === 'rtl' ? 'margin-right' : 'margin-left'
  }

  private bodyIndentLevel(line: HTMLElement): number {
    const px = parseFloat(line.style.getPropertyValue(this.indentSide(line)) || '0')
    return Number.isFinite(px) && px > 0 ? Math.round(px / InputComponent.BODY_INDENT_PX) : 0
  }

  private setBodyIndentLevel(line: HTMLElement, level: number) {
    const side = this.indentSide(line)
    const clamped = Math.max(0, Math.min(InputComponent.BODY_MAX_INDENT, level))
    if (clamped) line.style.setProperty(side, `${clamped * InputComponent.BODY_INDENT_PX}px`)
    else line.style.removeProperty(side)
    if (!line.getAttribute('style')) line.removeAttribute('style')
  }

  private bodySelection(): BodySelection {
    const selection = window.getSelection()
    return selection?.anchorNode && selection.focusNode
      ? [selection.anchorNode, selection.anchorOffset, selection.focusNode, selection.focusOffset] : null
  }

  /** Indents or outdents the selected lines by one level, as one undoable step. */
  private changeBodyIndent(body: HTMLDivElement, selection: Selection, step: 1 | -1, lines?: HTMLElement[]) {
    const beforeHtml = body.innerHTML
    const selectionBefore = this.bodySelection()
    const wrapped = lines ? [] : this.wrapBareLines(body, selection)
    const styles: BodyIndentChange['styles'] = []
    for (const line of lines || this.selectedBodyLines(body, selection.getRangeAt(0))) {
      const before = line.getAttribute('style')
      this.setBodyIndentLevel(line, this.bodyIndentLevel(line) + step)
      const after = line.getAttribute('style')
      if (before !== after) styles.push({ line, before, after })
    }
    if (!wrapped.length && !styles.length) return
    this.bodyIndentUndo.push({ body, wrapped, styles, beforeHtml, afterHtml: body.innerHTML, selectionBefore, selectionAfter: this.bodySelection() })
    if (this.bodyIndentUndo.length > 50) this.bodyIndentUndo.shift()
    this.bodyIndentRedo = []
    this.onNoteBodyInput(body)
  }

  // Undo/redo of an indentation step, only while the body is exactly as that
  // step left it; otherwise the browser's undo handles the edit made since.
  private stepBodyIndentHistory(command: 'undo' | 'redo') {
    const from = command === 'undo' ? this.bodyIndentUndo : this.bodyIndentRedo
    const change = from[from.length - 1]
    if (!change?.body.isConnected) return false
    if (change.body.innerHTML !== (command === 'undo' ? change.afterHtml : change.beforeHtml)) return false
    from.pop()
    const setStyle = (line: HTMLElement, style: string | null) => style === null ? line.removeAttribute('style') : line.setAttribute('style', style)
    if (command === 'undo') {
      for (const { line, before } of change.styles) setStyle(line, before)
      for (const { wrapper } of [...change.wrapped].reverse()) {
        while (wrapper.firstChild) wrapper.parentNode?.insertBefore(wrapper.firstChild, wrapper)
        wrapper.remove()
      }
    } else {
      for (const { wrapper, nodes } of change.wrapped) {
        change.body.insertBefore(wrapper, nodes[0])
        wrapper.append(...nodes)
      }
      for (const { line, after } of change.styles) setStyle(line, after)
    }
    const point = command === 'undo' ? change.selectionBefore : change.selectionAfter
    if (point && change.body.contains(point[0]) && change.body.contains(point[2])) {
      change.body.focus({ preventScroll: true })
      window.getSelection()?.setBaseAndExtent(...point)
    }
    ;(command === 'undo' ? this.bodyIndentRedo : this.bodyIndentUndo).push(change)
    this.onNoteBodyInput(change.body)
    return true
  }

  private bodyEditShortcut(event: KeyboardEvent): boolean {
    const { key } = event
    if (key === 'Escape') {
      this.tabMovesFocus = true
      return false
    }
    if (key !== 'Tab' && !['Shift', 'Control', 'Alt', 'Meta'].includes(key)) this.tabMovesFocus = false
    if (event.isComposing || event.altKey || event.metaKey || event.ctrlKey) return false
    if (key !== 'Tab' && key !== 'Enter' && key !== 'Backspace') return false
    if (event.shiftKey && key !== 'Tab') return false
    const selection = window.getSelection()
    if (!selection?.rangeCount) return false
    const range = selection.getRangeAt(0)
    const element = range.startContainer.nodeType === 1 ? range.startContainer as HTMLElement : range.startContainer.parentElement
    if (!element || element.closest('pre, code, table, ul, ol, .kept-code-input')) return false
    const body = this.bodyContaining(element)
    if (!body || !(event.target instanceof Node) || !body.contains(event.target as Node)) return false

    if (key === 'Tab') {
      if (this.tabMovesFocus) {
        this.tabMovesFocus = false
        return false
      }
      // Nothing to outdent: let Shift+Tab move focus back, as it does elsewhere.
      if (event.shiftKey && !this.selectedBodyLines(body, range).some(line => this.bodyIndentLevel(line))) return false
      event.preventDefault()
      this.changeBodyIndent(body, selection, event.shiftKey ? -1 : 1)
      return true
    }

    if (!selection.isCollapsed) return false
    const top = this.topLevelAt(body, range.startContainer, range.startOffset)
    if (!top) return false

    if (key === 'Backspace') {
      if (!this.isLineBlock(top) || !this.bodyIndentLevel(top)) return false
      const before = document.createRange()
      before.selectNodeContents(top)
      before.setEnd(range.startContainer, range.startOffset)
      if (before.toString().length || before.cloneContents().querySelector('img')) return false
      event.preventDefault()
      this.changeBodyIndent(body, selection, -1, [top])
      return true
    }

    // Enter: continue the bullet or number (an empty marker line ends the list).
    const lineNodes = this.isLineBlock(top) ? [top] : this.inlineRun(body, top)
    if (lineNodes.some(node => node.nodeType === 1 && (node as Element).querySelector?.('img, pre, .editor-link-preview-slot'))) return false
    const text = lineNodes.map(node => node.textContent || '').join('')
    const marker = InputComponent.BULLET_PATTERN.exec(text)
    if (!marker) return false
    const before = document.createRange()
    before.setStartBefore(lineNodes[0])
    before.setEnd(range.startContainer, range.startOffset)
    if (before.toString().length < marker[0].length) return false
    event.preventDefault()
    if (!text.slice(marker[0].length).trim()) {
      // Empty marker line: delete the marker with the browser's own command,
      // so Undo brings it back. The line and its indentation stay.
      const marked = document.createRange()
      if (this.isLineBlock(top)) marked.selectNodeContents(top)
      else {
        const nodes = lineNodes.filter(node => node.nodeName !== 'BR')
        marked.setStartBefore(nodes[0] || lineNodes[0])
        marked.setEndAfter(nodes[nodes.length - 1] || lineNodes[0])
      }
      selection.removeAllRanges()
      selection.addRange(marked)
      document.execCommand('delete')
      return true
    }
    document.execCommand('insertParagraph')
    document.execCommand('insertText', false, `${marker[1] ?? `${Number(marker[2]) + 1}${marker[3]}`} `)
    return true
  }

  codeShortcut(event: KeyboardEvent) {
    if (this.bodyEditShortcut(event)) return
    if (event.defaultPrevented || (event.target instanceof HTMLElement && event.target.closest('pre.kept-code')) || event.key !== 'Enter' || event.isComposing || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return
    const selection = window.getSelection()
    if (!selection?.rangeCount || !selection.isCollapsed) return
    const range = selection.getRangeAt(0)
    const element = range.startContainer.nodeType === 1 ? range.startContainer as HTMLElement : range.startContainer.parentElement
    if (!element || element.closest('pre, code')) return
    const body = this.bodyContaining(element)
    if (!body) return
    const line = element.closest('div, p') as HTMLElement
    if (!line || !body.contains(line) || line.querySelector('img, pre, .editor-link-preview-slot')) return
    // Convert only a complete empty-line fence; a literal run inside prose stays literal.
    if ((line.textContent || '') !== '```') return
    const prefix = document.createRange(); prefix.selectNodeContents(line); prefix.setEnd(range.startContainer, range.startOffset)
    if (prefix.toString() !== '```') return
    event.preventDefault()
    this.insertCodeBlock(event, line === body ? undefined : line, line === body)
  }

  insertCodeBlock(event: Event, fenceLine?: HTMLElement, replaceBodyFence = false) {
    if (document.activeElement?.matches('.kept-code-input')) return
    event.preventDefault(); event.stopPropagation()
    if (this.isDrawingNote) return
    const selected = window.getSelection()
    const source = selected?.anchorNode
    if ((source?.nodeType === 1 ? source as Element : source?.parentElement)?.closest('pre, code')) return
    const before = this.checklistModeSnapshot()
    let body = this.activeBody()
    if (!body && this.isCbox.value && this.checklistBlocks.length) {
      const id = this.checklistBlocks[this.checklistBlocks.length - 1].id
      this.addChecklistText(true, id)
      body = this.bodyAfterChecklist(id)
    }
    if (!body) return
    body.focus()
    let range = selected?.rangeCount && body.contains(selected.getRangeAt(0).commonAncestorContainer) ? selected.getRangeAt(0) : this.lastBodyRange?.cloneRange()
    if (!range || !body.contains(range.commonAncestorContainer)) { range = document.createRange(); range.selectNodeContents(body); range.collapse(false) }
    if (range.cloneContents().querySelector('img, pre, .editor-link-preview-slot')) range.collapse(false)
    const snippet = fenceLine || replaceBodyFence ? '' : codeText(range.cloneContents())
    const temp = document.createElement('div'); temp.innerHTML = codeBlockHtml(snippet)
    const pre = temp.firstElementChild as HTMLElement
    const after = document.createElement('div'); after.append(document.createElement('br'))
    if (fenceLine) { fenceLine.replaceWith(pre, after) }
    else if (replaceBodyFence) body.replaceChildren(pre, after)
    else {
      // Split the containing text block, never nest PRE inside P/H1/list markup.
      range.deleteContents()
      const tail = document.createRange(); tail.selectNodeContents(body); tail.setStart(range.startContainer, range.startOffset)
      const remaining = tail.extractContents()
      body.append(pre, after, remaining)
    }
    this.showTextFormatting = false; this.showSelectionFormatting = false
    this.dismissMobileNewNoteStarters()
    this.recordChecklistModeChange(before)
    this.onNoteBodyInput(body)
    pre.setAttribute('data-code-focus', '')
  }

  onNoteBodyInput(body: HTMLDivElement) {
    this.bodyEditVersion++
    this.dismissMobileNewNoteStarters()
    if (body === this.noteBody?.nativeElement) {
      this.noteBodyHasContent = this.hasVisibleNoteBodyContent(body)
    }
    // Avoid running DOMPurify and serializing the full editor HTML on every
    // keystroke; inputLength is only used as a non-empty indicator.
    const hasBody = this.editorBodies().some(editor => this.elementHasMeaningfulContent(editor))
    this.updateInputLength({ body: hasBody ? 1 : 0 })
    this.queueAutosave()
  }

  onNoteTitleInput() {
    this.dismissMobileNewNoteStarters()
    this.updateInputLength({ title: this.noteTitle.nativeElement.innerHTML.length })
    this.queueAutosave()
  }

  private queueAutosave() {
    if (this.destroyed || this.noteMain?.nativeElement.hidden) return
    this.autoSaveSubject.next(this.editorGeneration)
  }

  private flushAutosave = () => {
    if (this.destroyed || !this.noteMain || this.noteMain.nativeElement.hidden) return
    if (this.currentNoteId() || this.canSaveNote) void this.saveNote(false)
  }

  private visibilitySave = () => {
    if (document.visibilityState === 'hidden') this.flushAutosave()
  }

  private async bindBackgroundSave() {
    if (!Capacitor.isNativePlatform()) return
    const app = ((window as any).Capacitor?.Plugins?.App || registerPlugin<EditorAppPlugin>('App')) as EditorAppPlugin
    for (const event of ['pause', 'appStateChange'] as const) {
      try {
        const handle = await app.addListener(event, state => {
          if (event === 'pause' || state.isActive === false) this.zone.run(this.flushAutosave)
        })
        if (this.destroyed) await handle.remove()
        else this.backgroundSaveHandles.push(handle)
      } catch (error) {
        console.warn('Could not register note background save', error)
      }
    }
  }

  private isSharedEditingNote() {
    const me = this.auth.currentUser?.id
    return !!(
      this.activeEditors.length ||
      (this.noteToEdit.ownerUserId && me && this.noteToEdit.ownerUserId !== me) ||
      this.noteToEdit.collaborators?.length
    )
  }

  private extractUrlsFromHtml(html: string) {
    const urls = new Set<string>()
    const div = createNoteHtmlContainer()
    div.innerHTML = sanitizeNoteHtml(html || '')

    div.querySelectorAll<HTMLAnchorElement>('a[href]').forEach(anchor => {
      const href = anchor.href || anchor.getAttribute('href') || ''
      if (!anchor.closest('pre, code') && /^https?:\/\//i.test(href)) urls.add(href)
    })

    div.querySelectorAll('pre, code').forEach(node => node.remove())
    const text = div.textContent || ''
    const matches = text.match(/https?:\/\/[^\s"'<>]+/g) || []
    matches.forEach(url => urls.add(url.replace(/[),.;:!?]+$/, '')))

    return [...urls].slice(0, 3)
  }

  private decorateLinksForEditor(html: string) {
    if (!this.preferences.value.richLinkPreviews || this.noteToEdit?.linkPreviews === false) return this.auth.authenticatedImageHtml(html || '')
    const div = createNoteHtmlContainer()
    div.innerHTML = sanitizeNoteHtml(this.auth.authenticatedImageHtml(html || ''))
    this.removePreviewMarkup(div)
    this.decorateEditorLinks(div)
    return div.innerHTML
  }

  private decorateEditorLinks(div: HTMLElement) {
    div.querySelectorAll<HTMLAnchorElement>('a[href]').forEach(anchor => {
      if (anchor.closest(`.editor-link-preview-slot, pre, code, .${NO_LINK_PREVIEW_CLASS}`)) return
      const href = anchor.href || anchor.getAttribute('href') || ''
      if (!/^https?:\/\//i.test(href)) return
      if (hasJoinedNoteUrls(href)) return
      const marker = document.createElement('span')
      marker.className = 'editor-link-preview-slot'
      marker.contentEditable = 'false'
      marker.dataset['url'] = href
      marker.dataset['originalHtml'] = anchor.outerHTML
      this.replaceEditorLink(anchor, marker)
    })

    const walker = document.createTreeWalker(div, NodeFilter.SHOW_TEXT, {
      acceptNode: node => {
        const parent = node.parentElement
        if (!parent || parent.closest(`.editor-hidden-link, .editor-link-preview-slot, pre, code, .${NO_LINK_PREVIEW_CLASS}`)) return NodeFilter.FILTER_REJECT
        return /https?:\/\/[^\s"'<>]+/.test(node.textContent || '') ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT
      }
    })
    const textNodes: Text[] = []
    while (walker.nextNode()) textNodes.push(walker.currentNode as Text)

    textNodes.forEach(node => {
      const text = node.textContent || ''
      // Split from the end so existing ranges in surrounding text remain live.
      for (const match of [...text.matchAll(/https?:\/\/[^\s"'<>]+/g)].reverse()) {
        const rawUrl = match[0]
        const start = match.index || 0
        const visibleUrl = rawUrl.replace(/[),.;:!?]+$/, '')
        if (!visibleUrl) continue
        if (hasJoinedNoteUrls(visibleUrl)) continue
        const linkText = node.splitText(start)
        linkText.splitText(visibleUrl.length)
        const marker = document.createElement('span')
        marker.className = 'editor-link-preview-slot'
        marker.contentEditable = 'false'
        marker.dataset['url'] = visibleUrl
        marker.dataset['originalHtml'] = visibleUrl
        this.replaceEditorLink(linkText, marker)
      }
    })
  }

  private replaceEditorLink(node: Node, marker: HTMLElement) {
    const body = this.bodyContaining(node)
    const selection = window.getSelection()
    const range = selection?.rangeCount && body?.contains(node) ? selection.getRangeAt(0) : undefined
    const parent = node.parentNode!
    const index = Array.prototype.indexOf.call(parent.childNodes, node)
    const edge = (container: Node, offset: number): 'before' | 'after' | undefined => {
      if (container === parent && offset === index) return 'before'
      if (container === parent && offset === index + 1) return 'after'
      if (!node.contains(container)) return undefined
      const prefix = document.createRange()
      prefix.selectNodeContents(node)
      prefix.setEnd(container, offset)
      return prefix.toString().length ? 'after' : 'before'
    }
    const start = range && edge(range.startContainer, range.startOffset)
    const end = range && edge(range.endContainer, range.endOffset)
    parent.replaceChild(marker, node)
    if (!range || (!start && !end)) return
    const startPoint = start ? [parent, index + (start === 'after' ? 1 : 0)] as const : [range.startContainer, range.startOffset] as const
    const endPoint = end ? [parent, index + (end === 'after' ? 1 : 0)] as const : [range.endContainer, range.endOffset] as const
    range.setStart(...startPoint)
    range.setEnd(...endPoint)
    selection!.removeAllRanges()
    selection!.addRange(range)
  }

  private ensureEditorLinkCaretLines(body: HTMLElement) {
    const selection = window.getSelection()
    const range = selection?.rangeCount ? selection.getRangeAt(0) : undefined
    for (const slot of body.querySelectorAll<HTMLElement>('.editor-link-preview-slot')) {
      for (const before of [true, false]) {
        let edge: Node = slot
        let neighbor = before ? edge.previousSibling : edge.nextSibling
        // Put lines outside a paragraph/formatting wrapper when the preview
        // occupies its edge, rather than nesting a div inside a paragraph.
        while (!neighbor && edge.parentElement !== body && edge.parentElement &&
          /^(P|SPAN|A|B|STRONG|I|EM|U|S|FONT|H[1-6])$/.test(edge.parentElement.tagName)) {
          edge = edge.parentElement
          neighbor = before ? edge.previousSibling : edge.nextSibling
        }
        while (neighbor?.nodeType === Node.TEXT_NODE && !neighbor.textContent) {
          neighbor = before ? neighbor.previousSibling : neighbor.nextSibling
        }
        const parent = edge.parentElement!
        const index = Array.prototype.indexOf.call(parent.childNodes, edge) + (before ? 0 : 1)
        // splitText can leave empty text nodes between the caret and card.
        // They are the same visible boundary and must enter the new line too.
        const caretOffset = range?.startContainer === parent ? range.startOffset
          : range?.startContainer.parentNode === parent && range.startContainer.nodeType === Node.TEXT_NODE && !range.startContainer.textContent
            ? Array.prototype.indexOf.call(parent.childNodes, range.startContainer) : -1
        const moveCaret = range?.collapsed && caretOffset >= 0 &&
          (before ? caretOffset <= index : caretOffset >= index) &&
          Array.from(parent.childNodes).slice(Math.min(index, caretOffset), Math.max(index, caretOffset))
            .every(node => node.nodeType === Node.TEXT_NODE && !node.textContent)
        // Pasting a link leaves the line's own <br> right after the new card,
        // with the caret between them. Chrome won't type there: the text lands
        // on the line above the card instead (#198). Give the caret a line here.
        const caretBeforeBreak = !before && moveCaret && neighbor?.nodeName === 'BR'
        if (neighbor && !caretBeforeBreak && !(neighbor instanceof HTMLElement && neighbor.contentEditable === 'false')) continue
        if (caretBeforeBreak) {
          let rest = neighbor!.nextSibling
          while (rest?.nodeType === Node.TEXT_NODE && !rest.textContent) rest = rest.nextSibling
          // The new line ends the line itself; a trailing <br> would add a blank one.
          if (!rest) neighbor!.remove()
        }
        const line = document.createElement(/^(P|SPAN|A|B|STRONG|I|EM|U|S|FONT|H[1-6])$/.test(parent.tagName) ? 'span' : 'div')
        line.className = 'editor-link-caret-line'
        line.append(document.createElement('br'))
        parent.insertBefore(line, before ? edge : edge.nextSibling)
        if (moveCaret) {
          range!.setStart(line, 0)
          range!.collapse(true)
          selection!.removeAllRanges()
          selection!.addRange(range!)
        }
      }
    }
    this.rememberBodySelection()
  }

  private cleanEditorBodyForSave(html: string) {
    const div = createNoteHtmlContainer()
    // The end of a transcript the phone hasn't settled on yet isn't part of the
    // note. Remove it first: sanitizing drops the attribute that marks it.
    if (html?.includes('data-voice-partial')) {
      div.innerHTML = html
      div.querySelectorAll('[data-voice-partial]').forEach(el => el.remove())
      html = div.innerHTML
    }
    div.innerHTML = sanitizeNoteHtml(html || '')
    div.querySelectorAll<HTMLImageElement>('img[src]').forEach(img => {
      const canonical = safeNoteUrl(this.auth.canonicalImageUrl(img.getAttribute('src') || img.src), true)
      if (canonical) img.setAttribute('src', canonical)
      else img.removeAttribute('src')
    })
    cleanCodeBlocks(div)
    this.removePreviewMarkup(div)
    // Strip editor-only chrome (e.g. the inline image delete button) that lives
    // inside the editable body but has no business being persisted.
    div.querySelectorAll('[data-inline-image-tool]').forEach(el => el.remove())
    div.querySelectorAll<HTMLElement>('.editor-link-caret-line').forEach(line => {
      if (!line.textContent && !line.querySelector('img, hr, .editor-link-preview-slot')) {
        line.remove()
        return
      }
      // Keep text entered on a generated line, with real line breaks, but
      // don't persist empty cursor targets or editor-only layout classes.
      if (line.previousSibling && line.previousSibling.nodeName !== 'BR' && line.firstChild?.nodeName !== 'BR') line.before(document.createElement('br'))
      if (line.nextSibling && line.nextSibling.nodeName !== 'BR' && line.lastChild?.nodeName !== 'BR') line.after(document.createElement('br'))
      line.replaceWith(...Array.from(line.childNodes))
    })
    const markers = div.querySelectorAll<HTMLElement>('.editor-link-preview-slot')
    // Cards are blocks on screen, but restoring adjacent slots as plain text
    // otherwise produces URL1URL2. Establish boundaries before replacing any
    // slots, while their identity is still available.
    markers.forEach(marker => {
      let next = marker.nextSibling
      while (next?.nodeType === Node.TEXT_NODE && !next.textContent) next = next.nextSibling
      const restoresPlainUrl = (slot: HTMLElement) => /^https?:\/\//i.test(slot.dataset['originalHtml'] || slot.dataset['url'] || '')
      if (!restoresPlainUrl(marker)) return
      if (next instanceof HTMLElement && next.classList.contains('editor-link-preview-slot') && restoresPlainUrl(next)) {
        marker.after(document.createElement('br'))
        return
      }
      // Text typed straight after a card shows below it, but restored as plain
      // text it would join the URL and become part of the link (#198).
      const inline = next && next.nodeName !== 'BR' && !(next instanceof HTMLElement &&
        /^(DIV|P|UL|OL|LI|H[1-6]|PRE|BLOCKQUOTE|TABLE|HR)$/.test(next.tagName))
      if (inline && /^\S/.test(next!.textContent || '')) marker.after(document.createElement('br'))
    })
    markers.forEach(marker => {
      const template = document.createElement('template')
      template.innerHTML = sanitizeNoteHtml(marker.dataset['originalHtml'] || marker.dataset['url'] || '')
      marker.replaceWith(template.content)
    })
    return div.innerHTML
  }

  private removePreviewMarkup(root: HTMLElement) {
    root.querySelectorAll<HTMLElement>('.editor-link-preview-slot').forEach(marker => {
      marker.querySelectorAll('.editor-link-preview-card').forEach(el => el.remove())
    })
    root.querySelectorAll<HTMLElement>('app-link-preview, .editor-link-previews, .lp-card, .editor-link-preview-card').forEach(el => el.remove())
  }

  private decorateCurrentBodyLinks() {
    if (this.destroyed) return
    for (const body of this.editorBodies()) {
      if (!this.preferences.value.richLinkPreviews || this.noteToEdit?.linkPreviews === false) {
        if (body.querySelector('.editor-link-preview-slot')) {
          this.editorPreviewGeneration++
          body.innerHTML = sanitizeNoteHtml(this.auth.authenticatedImageHtml(this.cleanEditorBodyForSave(body.innerHTML)))
        }
        continue
      }
      this.decorateEditorLinks(body)
    }
    this.hydrateEditorLinkPreviews()
  }

  private queueEditorLinkDecoration() {
    if (this.editorLinkDecorationFrame) cancelAnimationFrame(this.editorLinkDecorationFrame)
    this.editorLinkDecorationFrame = requestAnimationFrame(() => {
      this.editorLinkDecorationFrame = undefined
      if (this.destroyed) return
      const body = this.activeBody()
      if (!body) return
      this.decorateCurrentBodyLinks()
      this.onNoteBodyInput(body)
    })
  }

  // Turn a pasted link into its card straight away. Waiting for the next frame
  // let a keystroke typed in between join the URL the card was made from (#198).
  private decoratePastedLinks(body: HTMLDivElement) {
    if (this.editorLinkDecorationFrame) cancelAnimationFrame(this.editorLinkDecorationFrame)
    this.editorLinkDecorationFrame = undefined
    if (this.destroyed) return
    this.decorateCurrentBodyLinks()
    this.onNoteBodyInput(body)
  }

  private hydrateEditorLinkPreviews() {
    if (!this.preferences.value.richLinkPreviews || this.noteToEdit?.linkPreviews === false) return
    if (this.destroyed) return
    for (const body of this.editorBodies()) {
      this.ensureEditorLinkCaretLines(body)
      const generation = this.editorPreviewGeneration
      body.querySelectorAll<HTMLElement>('.editor-link-preview-slot:not([data-hydrated])').forEach(slot => {
        const url = slot.dataset['url']
        if (!url) return
        slot.dataset['hydrated'] = 'true'
        slot.replaceChildren(this.editorPreviewShell(url))
        this.editorLinkPreview(url)
          .then(preview => {
            if (!this.isLiveEditorPreviewSlot(slot, generation)) return
            slot.replaceChildren(this.editorPreviewCard(url, preview))
          })
          .catch(() => {
            if (!this.isLiveEditorPreviewSlot(slot, generation)) return
            slot.replaceChildren(this.editorPreviewCard(url))
          })
      })
    }
  }

  // An encrypted note's links are never sent to the server for a preview (it
  // fetches the page, so it would learn them). Their cards show the preview
  // kept from before the note was locked, or just the link's domain.
  private editorLinkPreview(url: string): Promise<LinkPreviewData | undefined> {
    if (this.noteLock.isEncrypted(this.noteToEdit)) return Promise.resolve(this.noteLock.storedLinkPreview(this.noteToEdit, url) || undefined)
    return this.notesService.getLinkPreview(url)
  }

  private isLiveEditorPreviewSlot(slot: HTMLElement, generation: number) {
    return !this.destroyed
      && generation === this.editorPreviewGeneration
      && slot.isConnected
      && !!this.bodyContaining(slot)
  }

  private editorPreviewShell(url: string) {
    const card = document.createElement('span')
    card.className = 'editor-link-preview-card loading'
    card.contentEditable = 'false'
    card.textContent = this.linkDomain(url)
    card.prepend(this.editorPreviewRemoveButton())
    return card
  }

  private editorPreviewCard(url: string, preview?: LinkPreviewData) {
    const card = document.createElement('span')
    card.className = 'editor-link-preview-card'
    card.contentEditable = 'false'
    card.draggable = true
    card.title = preview?.url || url
    card.addEventListener('click', event => {
      event.stopPropagation()
      window.open(preview?.url || url, '_blank', 'noopener,noreferrer')
    })
    card.append(this.editorPreviewRemoveButton())

    if (preview?.image) {
      const img = document.createElement('img')
      img.className = 'editor-link-preview-thumb'
      img.src = preview.image
      img.alt = preview.title || ''
      img.addEventListener('error', () => img.remove())
      card.append(img)
    }

    const text = document.createElement('span')
    text.className = 'editor-link-preview-text'
    const title = document.createElement('span')
    title.className = 'editor-link-preview-title'
    title.textContent = preview?.title || this.linkDomain(url) || url
    const domain = document.createElement('span')
    domain.className = 'editor-link-preview-domain'
    domain.textContent = preview?.domain || this.linkDomain(url)
    text.append(title, domain)
    card.append(text)

    const copy = document.createElement('button')
    copy.type = 'button'
    copy.className = 'editor-link-preview-action'
    copy.title = uiText('link_preview.copy_link')
    copy.innerHTML = '<span class="material-symbols-outlined">link</span>'
    copy.addEventListener('click', event => {
      event.stopPropagation()
      this.copyLink(url)
      copy.title = uiText('common.copied')
      setTimeout(() => copy.title = uiText('link_preview.copy_link'), 1200)
    })

    const open = document.createElement('button')
    open.type = 'button'
    open.className = 'editor-link-preview-action'
    open.title = uiText('link_preview.open_link')
    open.innerHTML = '<span class="material-symbols-outlined">open_in_new</span>'
    open.addEventListener('click', event => {
      event.stopPropagation()
      window.open(preview?.url || url, '_blank', 'noopener,noreferrer')
    })
    card.append(copy, open)
    return card
  }

  private editorPreviewRemoveButton() {
    const remove = document.createElement('button')
    remove.type = 'button'
    remove.className = 'editor-link-preview-remove'
    remove.title = uiText('input.remove_link_preview')
    remove.setAttribute('aria-label', uiText('input.remove_link_preview'))
    remove.innerHTML = '<span class="material-symbols-outlined">close</span>'
    remove.addEventListener('mousedown', event => event.stopPropagation())
    remove.addEventListener('click', event => {
      event.preventDefault()
      event.stopPropagation()
      const slot = remove.closest<HTMLElement>('.editor-link-preview-slot')
      const body = this.bodyContaining(slot)
      // Removing the card keeps the link, as an ordinary link in the text.
      if (slot) slot.replaceWith(this.linkWithoutPreview(slot))
      if (body) this.onNoteBodyInput(body)
    })
    return remove
  }

  private linkWithoutPreview(slot: HTMLElement) {
    const url = slot.dataset['url'] || ''
    const template = document.createElement('template')
    template.innerHTML = sanitizeNoteHtml(slot.dataset['originalHtml'] || '')
    // A link written with its own text keeps that text; a typed URL shows the URL.
    const original = template.content.firstElementChild
    const anchor = original instanceof HTMLAnchorElement && template.content.childNodes.length === 1 ? original : document.createElement('a')
    if (anchor !== original) {
      anchor.href = url
      anchor.textContent = url
    }
    anchor.classList.add(NO_LINK_PREVIEW_CLASS)
    return anchor
  }

  // A shortcut for people working with notes by ID (an agent, a bug report):
  // clicking the note's timestamp copies a link to it.
  async copyNoteLink() {
    const id = this.currentNoteId() ?? this.noteToEdit.id
    // Unsynced notes only have a temporary ID, and a local workspace has no server.
    if (!id || id <= 0 || this.auth.isLocal) return
    await this.copyLink(noteLink(id))
    Snackbar.show({ pos: 'bottom-left', text: uiText('common.copied'), duration: 2000 })
  }

  private async copyLink(url: string) {
    try {
      await navigator.clipboard.writeText(url)
    } catch {
      const textarea = document.createElement('textarea')
      textarea.value = url
      textarea.style.position = 'fixed'
      textarea.style.opacity = '0'
      document.body.appendChild(textarea)
      textarea.select()
      document.execCommand('copy')
      textarea.remove()
    }
  }

  private linkDomain(url: string) {
    try {
      return new URL(url).hostname.replace(/^www\./, '')
    } catch {
      return ''
    }
  }

  toggleTextFormatting(event: Event) {
    event.stopPropagation()
    this.showTextFormatting = !this.showTextFormatting
    if (this.showTextFormatting) this.showSelectionFormatting = false
  }

  @HostListener('document:pointerdown', ['$event'])
  onTextSelectionPointerDown(event: PointerEvent) {
    const target = event.target instanceof Element ? event.target : null
    if (!target || !this.noteMain?.nativeElement.contains(target) ||
      !target.closest('[contenteditable="true"]') || target.closest('pre, code')) return
    this.textSelectionPointer = event.pointerId
    this.textSelectionTouch = event.pointerType !== 'mouse'
    // A floating bar must never intercept the pointer as the selection grows.
    this.showSelectionFormatting = false
  }

  @HostListener('document:pointerup', ['$event'])
  @HostListener('document:pointercancel', ['$event'])
  onTextSelectionPointerUp(event: PointerEvent) {
    if (this.textSelectionPointer !== event.pointerId) return
    this.textSelectionPointer = undefined
    this.scheduleSelectionFormattingUpdate()
  }

  @HostListener('window:blur')
  onTextSelectionWindowBlur() {
    this.textSelectionPointer = undefined
    this.showSelectionFormatting = false
  }

  private scheduleSelectionFormattingUpdate() {
    if (this.textSelectionFrame) return
    this.textSelectionFrame = requestAnimationFrame(() => {
      this.textSelectionFrame = undefined
      if (!this.shouldShowSelectionFormattingCandidate()) {
        if (this.showSelectionFormatting) {
          this.zone.run(() => { this.showSelectionFormatting = false })
        }
        return
      }
      this.zone.run(() => this.updateSelectionFormatting())
    })
  }

  private shouldShowSelectionFormattingCandidate(): boolean {
    if (this.destroyed || this.textSelectionPointer !== undefined || this.showTextFormatting || this.isDrawingNote || !this.canFormatText() || this.shouldUseMobileFormattingBar()) {
      return false
    }
    const selection = window.getSelection()
    if (!selection || selection.rangeCount === 0 || selection.isCollapsed) return false
    const range = selection.getRangeAt(0)
    if (!this.selectionBelongsToTextEditor(range)) return false
    const rect = range.getBoundingClientRect()
    return !!(rect.width || rect.height)
  }

  private updateSelectionFormatting() {
    if (this.destroyed || this.textSelectionPointer !== undefined || this.showTextFormatting || this.isDrawingNote || !this.canFormatText() || this.shouldUseMobileFormattingBar()) {
      this.showSelectionFormatting = false
      return
    }
    const selection = window.getSelection()
    if (!selection || selection.rangeCount === 0 || selection.isCollapsed) {
      this.showSelectionFormatting = false
      return
    }
    const range = selection.getRangeAt(0)
    if (!this.selectionBelongsToTextEditor(range)) {
      this.showSelectionFormatting = false
      return
    }
    const rect = range.getBoundingClientRect()
    const noteRect = this.noteMain?.nativeElement.getBoundingClientRect()
    if ((!rect.width && !rect.height) || !noteRect) {
      this.showSelectionFormatting = false
      return
    }
    this.showSelectionFormatting = true
    this.selectionFormattingStyle = {
      maxWidth: `${Math.max(0, Math.min(noteRect.width, window.innerWidth) - 16)}px`,
      visibility: 'hidden'
    }
    // Measure the actual translated controls, rather than assuming the old bar's width/height.
    this.cd.detectChanges()
    const toolbar = this.noteMain.nativeElement.querySelector<HTMLElement>('.selection-format-toolbar')
    if (!toolbar) return
    const { width, height } = toolbar.getBoundingClientRect()
    const minLeft = Math.max(8, noteRect.left + 8)
    const maxLeft = Math.max(minLeft, Math.min(window.innerWidth - 8, noteRect.right - 8) - width)
    const left = Math.min(maxLeft, Math.max(minLeft, rect.left + (rect.width - width) / 2))
    const view = window.visualViewport
    const viewTop = view?.offsetTop || 0
    const top = selectionBarTop({
      selectionTop: rect.top, selectionBottom: rect.bottom, barHeight: height, touch: this.textSelectionTouch,
      viewTop, viewBottom: Math.min(window.innerHeight, viewTop + (view?.height || window.innerHeight))
    })
    this.selectionFormattingStyle = {
      maxWidth: this.selectionFormattingStyle['maxWidth'],
      // The bar sits in the note's scrolled content and moves with the text.
      left: `${left - noteRect.left + this.noteMain.nativeElement.scrollLeft}px`,
      top: `${top - noteRect.top + this.noteMain.nativeElement.scrollTop}px`
    }
  }

  private selectionBelongsToTextEditor(range: Range) {
    const container = range.commonAncestorContainer
    const element = container.nodeType === Node.ELEMENT_NODE
      ? container as Element
      : container.parentElement
    if (!element || element.closest('pre, code')) return false
    const title = this.noteTitle?.nativeElement
    return !!(title?.contains(element) || this.bodyContaining(element) || element.closest('.cbox-note[contenteditable="true"]'))
  }

  private shouldUseMobileFormattingBar() {
    return window.matchMedia('(max-width: 599px), (max-height: 500px) and (orientation: landscape)').matches
  }

  rememberTextHistoryTarget(target?: HTMLElement | null) {
    if (!target?.isContentEditable) return
    this.textHistoryTarget = target
    if (!this.editorBodies().includes(target as HTMLDivElement)) this.lastBodyRange = undefined
  }

  runTextHistory(command: 'undo' | 'redo', event: Event) {
    event.preventDefault()
    event.stopPropagation()

    if (this.stepBodyIndentHistory(command)) return
    if (this.stepChecklistModeHistory(command)) return

    if (this.shouldUseCboxHistory(command)) {
      this.stepCboxHistory(command)
      return
    }

    const target = this.activeTextHistoryTarget()
    target?.focus({ preventScroll: true })
    document.execCommand(command)
    this.scheduleTextHistoryRefresh()
  }

  // Ctrl+Enter (⌘+Enter on Mac) saves the open note and starts another one,
  // for rapid entry. Code blocks use the same keys to leave the block and mark
  // the event handled, so a handled event is left alone. These must not be a
  // plain 'keydown' listener: Angular keeps one host listener per event name,
  // so a second one would replace checklistModeHistoryKeyDown.
  saveAndStartNextNoteKeyDown(keyEvent: Event) {
    const event = keyEvent as KeyboardEvent
    if (event.defaultPrevented || event.isComposing || event.key !== 'Enter') return
    if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey) return
    if (this.noteMain?.nativeElement.hidden || this.isTrashed) return
    event.preventDefault()
    event.stopPropagation()
    void this.saveAndStartNextNote()
  }

  async saveAndStartNextNote() {
    if (this.isTrashed) return
    const saved = await this.saveNote()
    if (saved === false) return
    // The "Take a note" composer listens for this; an editing modal has just
    // closed itself after saving, and the composer opens the next note.
    this.Shared.widgetCreateRequested.next({ requestId: createUuid(), type: 'plain' })
  }

  checklistModeHistoryKeyDown(event: KeyboardEvent) {
    if (!(event.ctrlKey || event.metaKey) || event.altKey || event.key.toLowerCase() !== 'z') return
    if (!(event.target instanceof HTMLElement) || !(event.target.isContentEditable || event.target.matches('.kept-code-input'))) return
    const codeIndex = event.target.matches('.kept-code-input') ? Array.from(this.noteContainer.nativeElement.querySelectorAll('pre.kept-code')).indexOf(event.target.closest('pre')!) : -1
    const command = event.shiftKey ? 'redo' : 'undo'
    if (!this.stepBodyIndentHistory(command) && !this.stepChecklistModeHistory(command)) return
    event.preventDefault()
    event.stopPropagation()
    if (codeIndex >= 0) requestAnimationFrame(() => requestAnimationFrame(() => this.noteContainer.nativeElement.querySelectorAll<HTMLElement>('pre.kept-code code')[codeIndex]?.focus()))
  }

  private activeTextHistoryTarget() {
    const active = document.activeElement as HTMLElement | null
    if (active?.isContentEditable) {
      this.textHistoryTarget = active
      return active
    }
    if (this.textHistoryTarget?.isConnected) return this.textHistoryTarget
    return this.activeBody() || this.noteTitle?.nativeElement
  }

  private scheduleTextHistoryRefresh() {
    setTimeout(() => {
      this.updateInputLength({
        title: this.noteTitle?.nativeElement.innerHTML.length || 0,
        body: this.editorBodyHtml().length
      })
      this.queueAutosave()
    }, 0)
  }

  private highlightSelection() {
    if (document.activeElement?.matches('.kept-code-input')) return
    const selection = window.getSelection()
    if (!selection?.rangeCount || selection.isCollapsed) return
    const range = selection.getRangeAt(0)
    const editableFor = (node: Node) => (node.nodeType === Node.ELEMENT_NODE ? node as Element : node.parentElement)
      ?.closest<HTMLElement>('[contenteditable="true"]')
    if ((range.commonAncestorContainer.nodeType === 1 ? range.commonAncestorContainer as Element : range.commonAncestorContainer.parentElement)?.closest('pre, code')) return
    const root = editableFor(range.startContainer)
    if (!root || root !== editableFor(range.endContainer) || !this.noteMain.nativeElement.contains(root)) return
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
    const nodes: { node: Text; start: number; end: number; highlighted: boolean }[] = []
    let node: Node | null
    while ((node = walker.nextNode())) {
      const text = node as Text
      if (text.parentElement?.closest('[contenteditable="false"], button, .editor-link-preview-slot')) continue
      const intersects = range.intersectsNode(text)
      const start = intersects ? (range.startContainer === text ? range.startOffset : 0) : 0
      const end = intersects ? (range.endContainer === text ? range.endOffset : text.length) : 0
      nodes.push({ node: text, start, end, highlighted: !!text.parentElement?.closest('mark.hl') })
    }
    if (!nodes.some(item => item.end > item.start)) return
    const backward = selection.anchorNode === range.endContainer && selection.anchorOffset === range.endOffset
    return { root, nodes, backward }
  }

  selectionIsHighlighted() {
    const selection = this.highlightSelection()
    return !!selection && selection.nodes.filter(item => item.end > item.start).every(item => item.highlighted)
  }

  toggleTextHighlight(event: Event) {
    event.preventDefault()
    event.stopPropagation()
    const selection = this.highlightSelection()
    if (!selection) return
    const before = this.checklistModeSnapshot()
    const highlight = !selection.nodes.filter(item => item.end > item.start).every(item => item.highlighted)
    // Rebuild only text runs, keeping rich formatting, images and preview DOM
    // intact. A semantic mark carries no stored colour or executable styles.
    selection.root.querySelectorAll('mark.hl').forEach(mark => mark.replaceWith(...Array.from(mark.childNodes)))
    let first: Text | undefined, last: Text | undefined
    for (const item of selection.nodes) {
      const value = item.node.data
      const fragment = document.createDocumentFragment()
      const append = (text: string, marked: boolean, selected = false) => {
        if (!text) return
        const node = document.createTextNode(text)
        if (marked) { const mark = document.createElement('mark'); mark.className = 'hl'; mark.append(node); fragment.append(mark) }
        else fragment.append(node)
        if (selected) { first ??= node; last = node }
      }
      if (item.end > item.start) {
        append(value.slice(0, item.start), item.highlighted)
        append(value.slice(item.start, item.end), highlight, true)
        append(value.slice(item.end), item.highlighted)
      } else append(value, item.highlighted)
      item.node.replaceWith(fragment)
    }
    if (first && last) {
      selection.root.focus({ preventScroll: true })
      const active = window.getSelection()
      if (selection.backward) active?.setBaseAndExtent(last, last.length, first, 0)
      else active?.setBaseAndExtent(first, 0, last, last.length)
    }
    this.syncCboxDomIntoModel()
    this.recordChecklistModeChange(before)
    this.scheduleSelectionFormattingUpdate()
    this.queueAutosave()
  }

  applyTextFormat(command: 'h1' | 'h2' | 'body' | 'bold' | 'italic' | 'underline' | 'clear', event: Event) {
    event.preventDefault()
    event.stopPropagation()
    if (document.activeElement?.matches('.kept-code-input')) return
    const selected = window.getSelection()?.anchorNode
    if ((selected?.nodeType === 1 ? selected as Element : selected?.parentElement)?.closest('pre, code')) return
    if (command === 'h1') document.execCommand('formatBlock', false, 'H1')
    if (command === 'h2') document.execCommand('formatBlock', false, 'H2')
    if (command === 'body') document.execCommand('formatBlock', false, 'DIV')
    if (command === 'bold') document.execCommand('bold')
    if (command === 'italic') document.execCommand('italic')
    if (command === 'underline') document.execCommand('underline')
    if (command === 'clear') document.execCommand('removeFormat')
    this.scheduleSelectionFormattingUpdate()
    this.updateInputLength({
      title: this.noteTitle?.nativeElement.innerHTML.length || 0,
      body: this.editorBodyHtml().length
    })
    this.queueAutosave()
  }

  togglePinned() {
    const pinned = this.notePin.nativeElement.dataset['pinned'] === 'true'
    this.notePin.nativeElement.dataset['pinned'] = pinned ? 'false' : 'true'
    this.queueAutosave()
  }

  openDrawingNote(event?: Event) {
    event?.stopPropagation()
    this.toggleNoteVisibility(true)
    this.isDrawingNote = true
    this.isCbox.next(false)
    this.setupDrawingCanvas()
    if (!this.isEditing) document.addEventListener('mousedown', this.mouseDownEvent)
  }

  private setupDrawingCanvas(loadImage = true) {
    setTimeout(() => {
      const canvas = this.drawingCanvas?.nativeElement
      const wrap = this.drawingWrap?.nativeElement
      if (!canvas || !wrap) return
      const existingDrawing = this.images.find(image => image.id === 'drawing')
      this.drawingBackground = this.drawingBackgroundFromImage(existingDrawing)
      const rect = wrap.getBoundingClientRect()
      if (loadImage && existingDrawing?.dataUrl) {
        const image = new Image()
        image.onload = () => {
          const size = this.drawingCanvasSize(rect, image.naturalWidth, image.naturalHeight)
          canvas.width = size.width
          canvas.height = size.height
          const ctx = canvas.getContext('2d')
          if (!ctx) return
          ctx.clearRect(0, 0, canvas.width, canvas.height)
          ctx.imageSmoothingEnabled = false
          this.drawStoredDrawingImage(ctx, image)
          this.pushDrawingHistory()
        }
        image.src = existingDrawing.dataUrl
      } else {
        const size = this.drawingCanvasSize(rect)
        canvas.width = size.width
        canvas.height = size.height
        const ctx = canvas.getContext('2d')
        if (!ctx) return
        ctx.clearRect(0, 0, canvas.width, canvas.height)
        this.pushDrawingHistory()
      }
      this.teardownDrawingResize()
      this.drawingResize = new ResizeObserver(() => this.resizeDrawingCanvas())
      this.drawingResize.observe(wrap)
    })
  }

  private resizeDrawingCanvas() {
    const canvas = this.drawingCanvas?.nativeElement
    const wrap = this.drawingWrap?.nativeElement
    if (!canvas || !wrap) return
    const dataUrl = canvas.toDataURL('image/png')
    const rect = wrap.getBoundingClientRect()
    const width = Math.max(canvas.width, Math.floor(rect.width), 640)
    const height = Math.max(canvas.height, Math.floor(rect.height), this.isDrawingFullscreen ? 520 : 360)
    if (canvas.width === width && canvas.height === height) return
    canvas.width = width
    canvas.height = height
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    ctx.clearRect(0, 0, canvas.width, canvas.height)
    const image = new Image()
    image.onload = () => {
      ctx.imageSmoothingEnabled = false
      ctx.drawImage(image, 0, 0)
      this.updateDrawingSelectionStyle()
    }
    image.src = dataUrl
  }

  private drawingCanvasSize(rect: DOMRect, imageWidth = 0, imageHeight = 0) {
    return {
      width: Math.max(640, Math.floor(rect.width), imageWidth),
      height: Math.max(this.isDrawingFullscreen ? 520 : 360, Math.floor(rect.height), imageHeight)
    }
  }

  private teardownDrawingResize() {
    this.drawingResize?.disconnect()
    this.drawingResize = undefined
  }

  drawingPointerDown(event: PointerEvent) {
    this.activePointers.set(event.pointerId, { x: event.clientX, y: event.clientY })

    if (this.activePointers.size > 1) {
      if (this.isDrawing) {
        this.isDrawing = false
        this.restoreDrawingHistory()
      }
      this.isPanning = true
      this.setupPinchState()
      return
    }

    if (this.isPanning) return

    // If a resize handle already captured this pointer, don't steal it.
    if (this.movingSelection?.handle) return
    this.drawingOpenToolMenu = undefined;
    this.showDrawingBackgroundMenu = false;
    this.showDrawingEraserMenu = false;
    this.showDrawingMoreMenu = false;
    const canvas = this.drawingCanvas?.nativeElement
    if (!canvas) return
    event.preventDefault()
    try { canvas.setPointerCapture(event.pointerId) } catch {}
    const point = this.drawingPoint(event)
    if (this.drawingTool === 'select') {
      this.startDrawingSelection(point)
      return
    }
    this.isDrawing = true
    this.drawingLastPoint = point
  }

  private setupPinchState() {
    const pointers = Array.from(this.activePointers.values())
    this.initialPinchDistance = this.getDistance(pointers[0], pointers[1])
    this.initialPinchScale = this.drawingTransform.scale
    this.initialPinchMidpoint = this.getMidpoint(pointers[0], pointers[1])
    this.initialPinchTranslate = { x: this.drawingTransform.x, y: this.drawingTransform.y }
  }

  private handlePinchMove() {
    const pointers = Array.from(this.activePointers.values())
    const currentDistance = this.getDistance(pointers[0], pointers[1])
    const currentMidpoint = this.getMidpoint(pointers[0], pointers[1])

    if (this.initialPinchDistance && this.initialPinchScale !== undefined && this.initialPinchMidpoint) {
      const deltaScale = currentDistance / this.initialPinchDistance
      let newScale = this.initialPinchScale * deltaScale
      newScale = Math.max(0.5, Math.min(newScale, 5))

      // Calculate how much we actually scaled relative to the initial pinch start
      const actualDeltaScale = newScale / this.initialPinchScale

      // Zoom toward the midpoint:
      // The new position is the current finger midpoint minus the scaled distance from the initial midpoint to the original top-left
      const newX = currentMidpoint.x - (this.initialPinchMidpoint.x - this.initialPinchTranslate!.x) * actualDeltaScale
      const newY = currentMidpoint.y - (this.initialPinchMidpoint.y - this.initialPinchTranslate!.y) * actualDeltaScale

      this.drawingTransform = {
        scale: newScale,
        x: newX,
        y: newY
      }
    }
  }

  private getDistance(p1: { x: number, y: number }, p2: { x: number, y: number }) {
    return Math.sqrt(Math.pow(p2.x - p1.x, 2) + Math.pow(p2.y - p1.y, 2))
  }

  private getMidpoint(p1: { x: number, y: number }, p2: { x: number, y: number }) {
    return { x: (p1.x + p2.x) / 2, y: (p1.y + p2.y) / 2 }
  }

  drawingPointerMove(event: PointerEvent) {
    this.activePointers.set(event.pointerId, { x: event.clientX, y: event.clientY })

    if (this.activePointers.size === 2) {
      this.handlePinchMove()
      return
    }

    if (this.isPanning) return

    if (this.drawingTool === 'select') {
      this.updateDrawingSelection(this.drawingPoint(event))
      return
    }
    if (!this.isDrawing || !this.drawingLastPoint) return
    const point = this.drawingPoint(event)
    const ctx = this.drawingCanvas?.nativeElement.getContext('2d')
    if (!ctx) return
    const tool = this.drawingTool
    const options = tool === 'marker' ? this.drawingToolOptions.marker : tool === 'highlighter' ? this.drawingToolOptions.highlighter : this.drawingToolOptions.pen
    ctx.save()
    ctx.lineCap = 'round'
    ctx.lineJoin = 'round'
    ctx.globalCompositeOperation = tool === 'eraser' ? 'destination-out' : 'source-over'
    ctx.globalAlpha = tool === 'highlighter' ? 0.35 : 1
    ctx.strokeStyle = options.color
    ctx.lineWidth = tool === 'eraser' ? this.drawingEraserSize : options.size
    ctx.beginPath()
    ctx.moveTo(this.drawingLastPoint.x, this.drawingLastPoint.y)
    ctx.lineTo(point.x, point.y)
    ctx.stroke()
    ctx.restore()
    this.drawingLastPoint = point
  }

  drawingPointerUp(event: PointerEvent) {
    this.activePointers.delete(event.pointerId)
    if (this.activePointers.size === 0) {
      this.isPanning = false
    }

    if (this.drawingTool === 'select') {
      this.finishDrawingSelection()
      if (event.target && (event.target as HTMLElement).releasePointerCapture) { (event.target as HTMLElement).releasePointerCapture(event.pointerId) } else { this.drawingCanvas?.nativeElement.releasePointerCapture(event.pointerId) }
      return
    }
    if (!this.isDrawing) return
    this.isDrawing = false
    this.drawingLastPoint = undefined
    this.drawingCanvas?.nativeElement.releasePointerCapture(event.pointerId)
    this.pushDrawingHistory()
    this.syncDrawingImage()
    this.queueAutosave()
  }

  startDrawingResize(handle: string, event: PointerEvent) {
    try {
      event.stopPropagation();
      event.preventDefault();
      const ctx = this.drawingCanvas?.nativeElement.getContext('2d');
      if (!ctx || !this.drawingSelection) return;
      const rect = this.normalizeSelection(this.drawingSelection);
      if (rect.w < 1 || rect.h < 1) return;

      const { piece, base } = this.liftDrawingSelection(ctx, rect);

      const point = this.drawingPoint(event);
      this.movingSelection = {
        canvas: piece,
        base,
        offset: { x: point.x - rect.x, y: point.y - rect.y },
        lastRect: rect,
        handle,
        aspectRatio: rect.w / rect.h,
        fixedPoint: {
          x: handle.includes('e') ? rect.x : rect.x + rect.w,
          y: handle.includes('s') ? rect.y : rect.y + rect.h
        }
      };
      this.isDrawing = true;
      if (event.target && (event.target as HTMLElement).setPointerCapture) {
        (event.target as HTMLElement).setPointerCapture(event.pointerId);
      }
    } catch (e) {
      console.error(e);
    }
  }

  // Takes the selected pixels off the canvas: the piece to move, and a copy of
  // the drawing without it.
  private liftDrawingSelection(ctx: CanvasRenderingContext2D, rect: DrawingSelection) {
    const image = ctx.getImageData(rect.x, rect.y, rect.w, rect.h)
    ctx.clearRect(rect.x, rect.y, rect.w, rect.h)
    const piece = document.createElement('canvas')
    piece.width = rect.w
    piece.height = rect.h
    piece.getContext('2d')?.putImageData(image, 0, 0)
    const base = document.createElement('canvas')
    base.width = ctx.canvas.width
    base.height = ctx.canvas.height
    base.getContext('2d')?.drawImage(ctx.canvas, 0, 0)
    return { piece, base }
  }

  private startDrawingSelection(point: DrawingPoint) {
    try {
      const existing = this.drawingSelection
      if (existing && this.pointInSelection(point, existing)) {
        const ctx = this.drawingCanvas?.nativeElement.getContext('2d')
        if (!ctx) return
        const rect = this.normalizeSelection(existing)
        if (rect.w < 1 || rect.h < 1) return;
        const { piece, base } = this.liftDrawingSelection(ctx, rect)

        this.movingSelection = {
          canvas: piece,
          base,
          offset: { x: point.x - rect.x, y: point.y - rect.y },
          lastRect: rect
        }
        this.isDrawing = true
        return
      }
      this.clearDrawingSelection()
      this.drawingSelectionStart = point
      this.drawingSelection = { x: point.x, y: point.y, w: 0, h: 0 }
      this.updateDrawingSelectionStyle()
      this.isDrawing = true
    } catch (e) {
      console.error(e);
    }
  }

  private updateDrawingSelection(point: DrawingPoint) {
    try {
      if (!this.isDrawing) return
      if (this.movingSelection) {
        const ctx = this.drawingCanvas?.nativeElement.getContext('2d')
        if (!ctx) return
        
        let next = { ...this.movingSelection.lastRect };

        if (this.movingSelection.handle) {
          const handle = this.movingSelection.handle;
          const ar = this.movingSelection.aspectRatio || 1;
          const fixedX = this.movingSelection.fixedPoint!.x;
          const fixedY = this.movingSelection.fixedPoint!.y;

          let rawW = Math.abs(point.x - fixedX);
          let rawH = Math.abs(point.y - fixedY);

          let newW, newH;
          if (rawW / ar > rawH) {
            newW = rawW; newH = rawW / ar;
          } else {
            newH = rawH; newW = rawH * ar;
          }

          if (newW < 4 || newH < 4) { newW = 4; newH = 4 / ar; }

          next.w = newW; next.h = newH;
          next.x = handle.includes('e') ? fixedX : fixedX - newW;
          next.y = handle.includes('s') ? fixedY : fixedY - newH;
        } else {
          next.x = Math.round(point.x - this.movingSelection.offset.x);
          next.y = Math.round(point.y - this.movingSelection.offset.y);
        }

        // Put back what was under the piece, then draw it at its new place.
        ctx.save()
        ctx.setTransform(1, 0, 0, 1, 0, 0)
        ctx.globalCompositeOperation = 'copy'
        ctx.drawImage(this.movingSelection.base, 0, 0)
        ctx.restore()
        if (next.w > 0 && next.h > 0) {
          ctx.imageSmoothingEnabled = true
          ctx.imageSmoothingQuality = 'high'
          ctx.drawImage(this.movingSelection.canvas, next.x, next.y, next.w, next.h)
        }
        this.movingSelection.lastRect = next
        this.drawingSelection = next
        this.updateDrawingSelectionStyle()
        return
      }
      if (!this.drawingSelectionStart) return
      this.drawingSelection = {
        x: this.drawingSelectionStart.x,
        y: this.drawingSelectionStart.y,
        w: point.x - this.drawingSelectionStart.x,
        h: point.y - this.drawingSelectionStart.y
      }
      this.updateDrawingSelectionStyle()
    } catch (e) {
      console.error(e);
    }
  }

  private finishDrawingSelection() {
    if (!this.isDrawing) return
    this.isDrawing = false
    this.drawingSelectionStart = undefined
    if (this.movingSelection) {
      this.movingSelection = undefined
      this.pushDrawingHistory()
      this.syncDrawingImage()
      this.queueAutosave()
      return
    }
    if (!this.drawingSelection || Math.abs(this.drawingSelection.w) < 4 || Math.abs(this.drawingSelection.h) < 4) {
      this.clearDrawingSelection()
      return
    }
    this.drawingSelection = this.normalizeSelection(this.drawingSelection)
    this.updateDrawingSelectionStyle()
  }

  private normalizeSelection(selection: DrawingSelection): DrawingSelection {
    return {
      x: Math.round(selection.w < 0 ? selection.x + selection.w : selection.x),
      y: Math.round(selection.h < 0 ? selection.y + selection.h : selection.y),
      w: Math.round(Math.abs(selection.w)),
      h: Math.round(Math.abs(selection.h))
    }
  }

  private pointInSelection(point: DrawingPoint, selection: DrawingSelection) {
    const rect = this.normalizeSelection(selection)
    return point.x >= rect.x && point.x <= rect.x + rect.w && point.y >= rect.y && point.y <= rect.y + rect.h
  }

  private updateDrawingSelectionStyle() {
    const canvas = this.drawingCanvas?.nativeElement
    if (!canvas || !this.drawingSelection) {
      this.drawingSelectionStyle = {}
      return
    }
    const rect = this.normalizeSelection(this.drawingSelection)
    this.drawingSelectionStyle = {
      left: `${rect.x / canvas.width * 100}%`,
      top: `${rect.y / canvas.height * 100}%`,
      width: `${rect.w / canvas.width * 100}%`,
      height: `${rect.h / canvas.height * 100}%`
    }
  }

  clearDrawingSelection() {
    this.drawingSelection = undefined
    this.drawingSelectionStyle = {}
    this.drawingSelectionStart = undefined
    this.movingSelection = undefined
  }

  private drawingPoint(event: PointerEvent) {
    const canvas = this.drawingCanvas!.nativeElement
    const rect = canvas.getBoundingClientRect()
    return {
      x: (event.clientX - rect.left) * (canvas.width / rect.width),
      y: (event.clientY - rect.top) * (canvas.height / rect.height)
    }
  }

  private pushDrawingHistory() {
    const canvas = this.drawingCanvas?.nativeElement
    if (!canvas) return
    this.drawingHistory = this.drawingHistory.slice(0, this.drawingHistoryIndex + 1)
    this.drawingHistory.push(canvas.toDataURL('image/png'))
    this.drawingHistoryIndex = this.drawingHistory.length - 1
  }

  undoDrawing() {
    if (this.drawingHistoryIndex <= 0) return
    this.drawingHistoryIndex--
    this.restoreDrawingHistory()
    this.syncDrawingImage()
    this.queueAutosave()
  }

  redoDrawing() {
    if (this.drawingHistoryIndex >= this.drawingHistory.length - 1) return
    this.drawingHistoryIndex++
    this.restoreDrawingHistory()
    this.syncDrawingImage()
    this.queueAutosave()
  }

  private restoreDrawingHistory() {
    const canvas = this.drawingCanvas?.nativeElement
    const ctx = canvas?.getContext('2d')
    const dataUrl = this.drawingHistory[this.drawingHistoryIndex]
    if (!canvas || !ctx || !dataUrl) return
    const image = new Image()
    image.onload = () => {
      ctx.clearRect(0, 0, canvas.width, canvas.height)
      ctx.imageSmoothingEnabled = false
      ctx.drawImage(image, 0, 0)
    }
    image.src = dataUrl
  }

  toggleDrawingFullscreen() {
    this.syncDrawingImage()
    this.isDrawingFullscreen = !this.isDrawingFullscreen
    this.setupDrawingCanvas()
  }

  toggleDrawingMoreMenu(event: Event) {
    event.stopPropagation()
    this.showDrawingMoreMenu = !this.showDrawingMoreMenu
    this.showDrawingBackgroundMenu = false
    this.showDrawingEraserMenu = false
    this.drawingOpenToolMenu = undefined
    if (this.showDrawingMoreMenu) {
      this.cd.detectChanges()
      this.positionDrawingMenus()
    }
  }

  @HostListener('window:resize')
  positionDrawingMenus() {
    if (!this.showDrawingMoreMenu && !this.showDrawingEraserMenu && !this.showDrawingBackgroundMenu && !this.drawingOpenToolMenu) return
    const viewport = window.visualViewport
    const left = (viewport?.offsetLeft || 0) + 8
    const width = viewport?.width || window.innerWidth
    const right = left + width - 16
    const bottom = (viewport?.offsetTop || 0) + (viewport?.height || window.innerHeight) - 8
    for (const menu of this.hostElement.nativeElement.querySelectorAll<HTMLElement>('.drawing-popover')) {
      // Preserve the background picker's centred anchor before measuring.
      const anchor = menu.classList.contains('background-picker') ? 'translateX(-50%) ' : ''
      menu.style.transform = anchor
      menu.style.maxWidth = `${Math.max(0, width - 16)}px`
      menu.style.maxHeight = ''
      const rect = menu.getBoundingClientRect()
      const toolbar = menu.closest('.drawing-toolbar')?.getBoundingClientRect()
      // Wrapped toolbars need the palette below both rows, not over the tools.
      const top = Math.max(rect.top, (toolbar?.bottom || rect.top) + 4)
      const shift = Math.max(left - rect.left, Math.min(0, right - rect.right))
      menu.style.transform = `${anchor}translate(${shift}px, ${top - rect.top}px)`
      menu.style.maxHeight = `${Math.max(0, bottom - top)}px`
    }
  }

  async newDrawing() {
    if (this.newDrawingPending) return
    this.newDrawingPending = true
    this.showDrawingMoreMenu = false
    try {
      if (await this.saveNote() === false) return
      this.Shared.drawingNoteRequested.next()
    } finally {
      this.newDrawingPending = false
    }
  }

  deleteCurrentDrawing() {
    this.clearDrawingCanvas()
    this.images = this.images.filter(image => image.id !== 'drawing')
    this.showDrawingMoreMenu = false
    this.queueAutosave()
  }

  private clearDrawingCanvas() {
    const canvas = this.drawingCanvas?.nativeElement
    const ctx = canvas?.getContext('2d')
    if (!canvas || !ctx) return
    ctx.clearRect(0, 0, canvas.width, canvas.height)
    this.clearDrawingSelection()
    this.pushDrawingHistory()
    this.syncDrawingImage()
  }

  clearDrawingPage() {
    this.clearDrawingCanvas()
    this.showDrawingEraserMenu = false
  }

  exportDrawing() {
    const canvas = this.drawingCanvas?.nativeElement
    if (!canvas) return
    const dataUrl = this.drawingDataUrl(true)
    const link = document.createElement('a')
    link.download = 'kept-drawing.png'
    link.href = dataUrl
    link.click()
    this.showDrawingMoreMenu = false
  }

  private syncDrawingImage() {
    const canvas = this.drawingCanvas?.nativeElement
    if (!canvas) return
    const dataUrl = this.drawingDataUrl()
    const drawing = { id: 'drawing', dataUrl, name: `Drawing|bg:${this.drawingBackground}`, placement: 'top' as const }
    const index = this.images.findIndex(image => image.id === 'drawing')
    if (index >= 0) this.images[index] = drawing
    else this.images = [drawing, ...this.images]
  }

  selectDrawingTool(tool: DrawingTool) {
    if (tool !== 'select') this.clearDrawingSelection()
    this.drawingTool = tool
    this.showDrawingEraserMenu = false
    if (tool === 'eraser') {
      this.drawingOpenToolMenu = undefined
      return
    }
    if (tool === 'select') this.drawingOpenToolMenu = undefined
  }

  toggleDrawingToolMenu(tool: 'pen' | 'marker' | 'highlighter', event: Event) {
    event.stopPropagation()
    this.selectDrawingTool(tool)
    this.drawingOpenToolMenu = this.drawingOpenToolMenu === tool ? undefined : tool
    this.showDrawingBackgroundMenu = false
    this.showDrawingMoreMenu = false
    this.showDrawingEraserMenu = false
    this.cd.detectChanges()
    this.positionDrawingMenus()
  }

  setDrawingToolColor(tool: 'pen' | 'marker' | 'highlighter', color: string) {
    this.drawingToolOptions[tool].color = color
    this.drawingTool = tool
    this.drawingOpenToolMenu = undefined
  }

  setDrawingToolSize(tool: 'pen' | 'marker' | 'highlighter', size: number) {
    this.drawingToolOptions[tool].size = size
    this.drawingTool = tool
    this.drawingOpenToolMenu = undefined
  }

  drawingToolColor(tool: 'pen' | 'marker' | 'highlighter') {
    return this.drawingToolOptions[tool].color
  }

  drawingToolSize(tool: 'pen' | 'marker' | 'highlighter') {
    return this.drawingToolOptions[tool].size
  }

  toggleEraserMenu(event: Event) {
    event.stopPropagation()
    const open = !this.showDrawingEraserMenu
    this.selectDrawingTool('eraser')
    this.showDrawingEraserMenu = open
    this.drawingOpenToolMenu = undefined
    this.showDrawingBackgroundMenu = false
    this.showDrawingMoreMenu = false
    this.cd.detectChanges()
    this.positionDrawingMenus()
  }

  setDrawingEraserSize(size: number) {
    if (!this.drawingEraserSizes.includes(size)) return
    this.drawingEraserSize = size
    this.drawingTool = 'eraser'
    this.showDrawingEraserMenu = false
  }

  toggleDrawingBackgroundMenu(event: Event) {
    event.stopPropagation()
    this.showDrawingBackgroundMenu = !this.showDrawingBackgroundMenu
    this.showDrawingMoreMenu = false
    this.showDrawingEraserMenu = false
    this.drawingOpenToolMenu = undefined
    this.cd.detectChanges()
    this.positionDrawingMenus()
  }

  setDrawingBackground(background: 'square' | 'dots' | 'rules' | 'none') {
    this.drawingBackground = background
    this.showDrawingBackgroundMenu = false
    this.syncDrawingImage()
    this.queueAutosave()
  }

  private drawingBackgroundFromImage(image?: NoteImageI) {
    const match = image?.name?.match(/\|bg:(square|dots|rules|none)$/)
    return (match?.[1] as 'square' | 'dots' | 'rules' | 'none' | undefined) || this.drawingBackground || 'none'
  }

  private drawStoredDrawingImage(ctx: CanvasRenderingContext2D, image: HTMLImageElement) {
    const canvas = ctx.canvas
    const temp = document.createElement('canvas')
    temp.width = image.naturalWidth
    temp.height = image.naturalHeight
    const tempCtx = temp.getContext('2d')!
    tempCtx.drawImage(image, 0, 0)
    const imageData = tempCtx.getImageData(0, 0, temp.width, temp.height)
    const data = imageData.data
    if (!drawingHasTransparency(data)) {
      // An old export flattened onto a white page: make the page transparent.
      // Current drawings are saved transparent, and there white is a pen
      // colour, so their white strokes must be kept.
      for (let i = 0; i < data.length; i += 4) {
        if (data[i] > 248 && data[i + 1] > 248 && data[i + 2] > 248) data[i + 3] = 0
      }
      tempCtx.putImageData(imageData, 0, 0)
    }
    ctx.clearRect(0, 0, canvas.width, canvas.height)
    ctx.drawImage(temp, 0, 0)
  }

  private drawingDataUrl(withWhiteBackground = false) {
    const canvas = this.drawingCanvas!.nativeElement
    if (!withWhiteBackground) return canvas.toDataURL('image/png')
    const output = document.createElement('canvas')
    output.width = canvas.width
    output.height = canvas.height
    const ctx = output.getContext('2d')!
    ctx.fillStyle = '#fff'
    ctx.fillRect(0, 0, output.width, output.height)
    ctx.drawImage(canvas, 0, 0)
    return output.toDataURL('image/png')
  }

  cboxDrag(event: DragEvent) {
    this.moveCboxDragImage(event)
    // Outdenting can take the pointer left of the row's drop target.
    if (event.clientX !== 0 || event.clientY !== 0) {
      this.applyCboxIndentFromDrag(event.clientX, event.clientY)
    }
  }

  cboxDragOver(id: number, isDone: boolean, event: DragEvent) {
    if (this.draggedCboxId === undefined) return
    const draggedCb = this.checkBoxes.find(cb => cb.id === this.draggedCboxId)
    if (!draggedCb || !this.cboxSectionMatches(draggedCb, isDone) || checklistId(draggedCb) !== checklistId(this.checkBoxes.find(cb => cb.id === id))) return
    event.preventDefault()
    event.stopPropagation()
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'move'
    this.moveCboxDragImage(event)
    this.moveDraggedCbox(id, isDone, event.clientX, event.clientY)
  }

  cboxTouchStart(id: number, isDone: boolean, event: TouchEvent) {
    if (event.cancelable) event.preventDefault()
    event.stopPropagation()
    const touch = event.touches[0]
    if (!touch) return
    this.cboxTouchStartX = touch.clientX
    this.cboxTouchStartY = touch.clientY
    this.cboxDragDrift = { left: touch.clientX, right: touch.clientX }
    this.cboxTouchIsDone = isDone
    this.cboxTouchDragging = false
    this.cboxTouchIndentHandled = false
    this.cboxDragOrderChanged = false
    if (this.cboxTouchTimer) clearTimeout(this.cboxTouchTimer)
    this.cboxTouchTimer = setTimeout(() => {
      this.syncCboxDomIntoModel()
      this.draggedCboxId = id
      this.dragReadyCboxId = id
      this.cboxTouchDragging = true
      this.cboxTouchStartIndent = displayedIndentLevelAt(this.checkBoxes, this.checkBoxes.findIndex(cb => cb.id === id), this.indentOptions())
      const row = document.querySelector<HTMLElement>(`[data-cbox-row-id="${id}"]`)
      if (row) {
        this.createCboxDragImage(row, this.cboxTouchStartX, this.cboxTouchStartY)
        this.moveCboxDragImageToPoint(this.cboxTouchStartX, this.cboxTouchStartY)
      }
      try { (navigator as any).vibrate?.(10) } catch {}
    }, 240)
  }

  cboxTouchMove(event: TouchEvent) {
    const touch = event.touches[0]
    if (!touch) return
    const dx = Math.abs(touch.clientX - this.cboxTouchStartX)
    const dy = Math.abs(touch.clientY - this.cboxTouchStartY)

    if (!this.cboxTouchDragging) {
      if ((dx > 14 || dy > 14) && this.cboxTouchTimer) {
        clearTimeout(this.cboxTouchTimer)
        this.cboxTouchTimer = undefined
      }
      return
    }

    event.preventDefault()
    event.stopPropagation()
    this.moveCboxDragImageToPoint(touch.clientX, touch.clientY)
    this.moveDraggedCbox(this.cboxRowIdAt(touch.clientX, touch.clientY), this.cboxTouchIsDone, touch.clientX, touch.clientY)
  }

  cboxTouchEnd() {
    if (this.cboxTouchTimer) {
      clearTimeout(this.cboxTouchTimer)
      this.cboxTouchTimer = undefined
    }
    if (this.cboxTouchDragging) this.persistCboxDragOrder()
    this.clearCboxDragState()
    this.cboxTouchDragging = false
  }

  /** Where the dragged row would go if dropped around this one, or -1 if it would stay put. */
  private cboxDropIndex(id: number, isDone: boolean, clientY: number) {
    if (this.draggedCboxId === undefined || id === this.draggedCboxId) return -1
    const draggedCb = this.checkBoxes.find(cb => cb.id === this.draggedCboxId)
    if (!draggedCb || !this.cboxSectionMatches(draggedCb, isDone) || checklistId(draggedCb) !== checklistId(this.checkBoxes.find(cb => cb.id === id))) return -1

    const row = document.querySelector<HTMLElement>(`[data-cbox-row-id="${id}"]`)
    if (!row) return -1
    const rect = row.getBoundingClientRect()
    const placement: 'before' | 'after' = clientY < rect.top + rect.height / 2 ? 'before' : 'after'

    const fromIdx = this.checkBoxes.indexOf(draggedCb)
    const targetIdx = this.checkBoxes.findIndex(cb => cb.id === id)
    if (fromIdx < 0 || targetIdx < 0) return -1
    const insertBeforeIdx = placement === 'after' ? targetIdx + 1 : targetIdx
    const adjustedInsertIdx = insertBeforeIdx > fromIdx ? insertBeforeIdx - 1 : insertBeforeIdx
    return adjustedInsertIdx === fromIdx ? -1 : adjustedInsertIdx
  }

  private reorderCboxAround(id: number, isDone: boolean, clientY: number) {
    // Cheap early-out: figure out the destination index without touching the
    // array, and bail if it'd be a no-op. dragover fires dozens of times per
    // second even when the cursor hasn't crossed a row midpoint, so doing
    // the splice + Angular change detection + FLIP-style row animations on
    // every event is what was causing the lag.
    const toIdx = this.cboxDropIndex(id, isDone, clientY)
    if (toIdx < 0) return false
    const fromIdx = this.checkBoxes.findIndex(cb => cb.id === this.draggedCboxId)

    const previousRects = this.getCboxRowRects(isDone)
    const [moved] = this.checkBoxes.splice(fromIdx, 1)
    this.checkBoxes.splice(toIdx, 0, moved)
    this.checkBoxes = normalizeIndentLevels(this.checkBoxes)
    this.checkBoxes = [...this.checkBoxes]
    this.animateCboxRows(previousRects, moved.id)
    this.cboxDragOrderChanged = true
    return true
  }

  cboxDrop(id: number, isDone: boolean, event: DragEvent) {
    event.preventDefault()
    event.stopPropagation()
    if (this.draggedCboxId === undefined) return
    const draggedCb = this.checkBoxes.find(cb => cb.id === this.draggedCboxId)
    if (!draggedCb || !this.cboxSectionMatches(draggedCb, isDone) || checklistId(draggedCb) !== checklistId(this.checkBoxes.find(cb => cb.id === id))) return
    this.persistCboxDragOrder()
    this.clearCboxDragState()
  }

  cboxDragEnd() {
    this.persistCboxDragOrder()
    this.clearCboxDragState()
  }

  private persistCboxDragOrder() {
    if (!this.cboxDragOrderChanged) return
    this.pushCboxHistorySnapshot()
    this.noteToEdit.checkBoxes = this.checkBoxes
    this.queueAutosave()
  }

  private clearCboxDragState() {
    if (this.cboxTouchTimer) {
      clearTimeout(this.cboxTouchTimer)
      this.cboxTouchTimer = undefined
    }
    this.draggedCboxId = undefined
    this.dragReadyCboxId = undefined
    this.cboxDragOrderChanged = false
    this.cboxTouchIndentHandled = false
    this.cboxTouchStartIndent = 0
    this.cboxesBeforeDragIndent = undefined
    this.cboxDragImage?.remove()
    this.cboxDragImage = undefined
  }

  private createCboxDragImage(row: HTMLElement, clientX: number, clientY: number) {
    this.cboxDragImage?.remove()
    const rect = row.getBoundingClientRect()
    const dragImage = row.cloneNode(true) as HTMLElement
    dragImage.classList.add('cbox-drag-image')
    dragImage.removeAttribute('data-cbox-row-id')
    dragImage.style.width = `${rect.width}px`
    dragImage.style.transform = `translate(${rect.left}px, ${rect.top}px)`
    document.body.appendChild(dragImage)
    this.cboxDragImage = dragImage
    this.cboxDragImageOffset = { x: clientX - rect.left, y: clientY - rect.top }
  }

  private moveCboxDragImage(event: DragEvent) {
    if (!this.cboxDragImage || (event.clientX === 0 && event.clientY === 0)) return
    this.moveCboxDragImageToPoint(event.clientX, event.clientY)
  }

  private moveCboxDragImageToPoint(clientX: number, clientY: number) {
    if (!this.cboxDragImage) return
    this.cboxDragImage.style.transform = `translate(${clientX - this.cboxDragImageOffset.x}px, ${clientY - this.cboxDragImageOffset.y}px)`
  }

  private getTransparentDragImage() {
    const canvas = document.createElement('canvas')
    canvas.width = 1
    canvas.height = 1
    return canvas
  }

  private getCboxRowRects(isDone: boolean) {
    const rects = new Map<number, DOMRect>()
    document.querySelectorAll<HTMLElement>('[data-cbox-row-id]').forEach(row => {
      const id = Number(row.dataset['cboxRowId'])
      const cb = this.checkBoxes.find(item => item.id === id)
      if (cb && this.cboxSectionMatches(cb, isDone)) rects.set(id, row.getBoundingClientRect())
    })
    return rects
  }

  private animateCboxRows(previousRects: Map<number, DOMRect>, draggedId: number) {
    this.cd.detectChanges()
    requestAnimationFrame(() => {
      document.querySelectorAll<HTMLElement>('[data-cbox-row-id]').forEach(row => {
        const id = Number(row.dataset['cboxRowId'])
        if (id === draggedId) return

        const previousRect = previousRects.get(id)
        if (!previousRect) return

        const nextRect = row.getBoundingClientRect()
        const deltaY = previousRect.top - nextRect.top
        if (!deltaY) return

        // Cancel any in-flight FLIP animation on this row so successive
        // reorders during a fast drag don't queue overlapping animations
        // (which is what made the drag feel laggy).
        for (const anim of row.getAnimations()) {
          if ((anim as any).id === 'cbox-flip') anim.cancel()
        }
        const animation = row.animate(
          [
            { transform: `translateY(${deltaY}px)` },
            { transform: 'translateY(0)' }
          ],
          {
            duration: 140,
            easing: 'cubic-bezier(0.2, 0, 0, 1)'
          }
        )
        ;(animation as any).id = 'cbox-flip'
      })
    })
  }

  cboxTools(id: number) {
    let actions = {
      remove: () => {
        this.syncCboxDomIntoModel()
        const i = this.checkBoxes.findIndex(x => x.id === id)
        if (i < 0) return
        this.checkBoxes.splice(i, 1)
        this.cboxSuggestionEligibleIds.delete(id)
        this.cboxSuggestionDraftValues.delete(id)
        this.dismissedCboxSuggestionIds.delete(id)
        if (this.activeCboxSuggestionRowId === id) this.activeCboxSuggestionRowId = undefined
        this.inputLength.next({ ...this.inputLength.value, cb: this.checkBoxes.length })
        this.pushCboxHistorySnapshot()
        this.queueAutosave()
      },
      check: () => {
        if (!this.toggleCboxDoneWithChildren(id)) return
        this.pushCboxHistorySnapshot()
        this.queueAutosave()
      },
      update: (el: HTMLDivElement) => {
        const i = this.checkBoxes.findIndex(x => x.id === id)
        if (i < 0) return
        let elValue = el?.innerHTML
        this.checkBoxes[i].data = elValue
        this.queueAutosave()
      }
    }
    return actions
  }

  cboxTouchTapStart(event: TouchEvent) {
    beginTouchTap(event)
  }

  toggleCboxDone(id: number, event?: Event) {
    event?.preventDefault()
    event?.stopPropagation()
    if (this.viewOnly) return
    if (event?.type === 'touchend') {
      this.lastCboxTouchToggleAt = Date.now()
      // A scroll that started on the checkbox leaves it as it was.
      if (!endedAsTap(event as TouchEvent)) return
    } else if (Date.now() - this.lastCboxTouchToggleAt < 700) {
      return
    }
    if (!this.checkBoxes.some(cb => cb.id === id)) return
    this.cboxTools(id).check()
    this.noteToEdit.checkBoxes = this.checkBoxes
    this.cd.detectChanges()
  }

  //? isEditing  -----------------------------------------------------------

  innerData(note: NoteI) {
    this.cancelCboxTextTouch()
    this.checklistModeUndo = []
    this.checklistModeRedo = []
    this.notePhClick()
    this.images = (note.images || []).map(image => ({ ...image, dataUrl: this.auth.authenticatedImageUrl(image.dataUrl) }))
    this.attachments = note.attachments || []
    this.isDrawingNote = this.images.some(image => image.id === 'drawing')
    this.notePin.nativeElement.dataset['pinned'] = String(note.pinned)
    this.pattern = validNotePattern(note.pattern)
    this.applyBackgroundImage(note.bgImage)
    // applyBackgroundImage already sets this.hasBackgroundImage with the
    // correct logic (treats empty `url("")` as "no image"); do not override it.
    this.noteMain.nativeElement.style.backgroundColor = note.bgColor
    this.noteMain.nativeElement.style.borderColor = note.bgColor
    this.updateTextColor(note.bgColor)
    this.cboxSuggestionEligibleIds.clear()
    this.cboxSuggestionDraftValues.clear()
    this.dismissedCboxSuggestionIds.clear()
    this.activeCboxSuggestionRowId = undefined
    this.checkBoxes = this.normalizeCheckBoxes(note.checkBoxes || [])
    this.loadCompletedChecklistCollapseState(note)
    this.resetCboxHistory()
    this.isCbox.next(note.isCbox)
    this.isArchived = note.archived
    this.isTrashed = note.trashed
    this.binderName = note.binder || ''
    this.saveBaselineSnapshot = this.noteSaveSnapshot(note)
    this.lastExternalUpdateSnapshot = JSON.stringify([note.updatedAt, this.noteSaveSnapshot(note)])
    //
    this.inputLength.next({ title: note.noteTitle.length, body: (note.noteBody ? note.noteBody?.length : 0) + this.images.length + this.attachments.length, cb: note.checkBoxes?.length! })
    note.labels.forEach(noteLabel => {
      let label = this.labels.find(x => x.name === noteLabel.name)
      if (label) label.added = noteLabel.added
      // A note URL can open before the shared Label catalog has loaded.
      // Keep the note's own Labels rather than saving an empty selection.
      else this.labels.push({ ...noteLabel })
    })
    this.labelsDirty = false
    // Force the templates to materialize before we touch the title or body.
    this.cd.detectChanges()
    this.noteTitle.nativeElement.innerHTML = sanitizeNoteHtml(note.noteTitle)
    this.setEditorBodyHtml(note.noteBody || '')
    this.hydrateEditorLinkPreviews()
    this.hydrateInlineImageButtons()
    const body = this.noteBody?.nativeElement
    if (body && document.activeElement === body) {
      // Firefox keeps the pre-hydration caret outside the first saved block.
      let start: Node = body
      while (start.firstChild && (start.firstChild.nodeType === Node.TEXT_NODE ||
        (start.firstChild.hasChildNodes() && (start.firstChild as HTMLElement).contentEditable !== 'false'))) {
        start = start.firstChild
      }
      window.getSelection()?.collapse(start, 0)
    }
    if (this.isDrawingNote) this.setupDrawingCanvas()
  }

  //? tooltip  -----------------------------------------------------------

  openTooltip(button: HTMLElement, tooltipEl: HTMLDivElement) {
    this.Shared.createTooltip(button, tooltipEl)
  }

  async openCollaboratorMenu(button: HTMLDivElement, tooltipEl: HTMLDivElement) {
    this.collaboratorError = ''
    this.accessSheetUserId = null
    this.collaboratorLoading = true
    if (this.isEditing && this.noteToEdit.id) {
      this.Shared.note.id = this.noteToEdit.id
      this.collaboratorUsers = []
      this.setCollaboratorSelection(this.noteToEdit.collaborators || [])
    } else if (!navigator.onLine) {
      this.collaboratorUsers = []
      this.collaboratorError = uiText('input.connect_to_the_server_before_choosing_collaborators_for_a_new_not')
    }
    this.Shared.createTooltip(button, tooltipEl)

    try {
      if (navigator.onLine) this.collaboratorUsers = await this.Shared.note.db.listShareUsers()
      if (this.isEditing && this.canManageCollaborators()) {
        const collaborators = await this.notesService.getCollaborators(this.noteToEdit.id!)
        this.setCollaboratorSelection(collaborators)
      }
    } catch (error: any) {
      this.collaboratorError = error?.error?.error || 'Could not load sharing options.'
    } finally { this.collaboratorLoading = false }
  }

  canManageCollaborators() {
    return !!this.noteToEdit.id && this.noteToEdit.ownerUserId === this.auth.currentUser?.id
  }

  canSelectDraftCollaborators() {
    return !this.isEditing
  }

  canSelectCollaborator(userId: number) {
    if (this.isNoteOwner(userId) || this.collaboratorLoading || this.binderForCollaborator(userId)) return false
    return this.canSelectDraftCollaborators() || this.canManageCollaborators()
  }

  isNoteOwner(userId: number) {
    return !!this.noteToEdit.ownerUserId && this.noteToEdit.ownerUserId === userId
  }

  private setCollaboratorSelection(users: ShareUserI[]) {
    this.collaboratorSources = users;
    this.selectedCollaboratorIds = users.filter(user => user.directShare !== false).map(user => user.id);
    this.viewOnlyCollaboratorIds = viewOnlyIdsOf(users);
  }

  // Edit or View for someone the note is shared with (#138); see collaborator-access.ts.
  canSetCollaboratorAccess(userId: number) {
    if (this.isBinderViewer(userId)) return this.canManageCollaborators() && !this.collaboratorLoading && !this.isNoteOwner(userId)
    return this.canSelectCollaborator(userId) && this.selectedCollaboratorIds.includes(userId)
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

  // On touch screens, tapping someone already shared with opens their choices
  // instead of unsharing them; tapping anyone else shares the note with them.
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
    if (this.canSelectDraftCollaborators()) return
    await this.saveCollaboratorChange(previousSelected, previousViewOnly)
  }

  async stopSharingCollaborator(userId: number) {
    this.accessSheetUserId = null
    if (this.selectedCollaboratorIds.includes(userId)) await this.toggleCollaborator(userId)
  }

  private async saveCollaboratorChange(previousSelectedIds: number[], previousViewOnlyIds: number[]) {
    this.isSavingCollaborators = true
    this.collaboratorError = ''
    try {
      const collaborators = await this.notesService.updateCollaborators(this.noteToEdit.id!, this.selectedCollaboratorIds, this.viewOnlyCollaboratorIds)
      this.noteToEdit.collaborators = collaborators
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
    if (!this.canSelectCollaborator(userId)) return
    const previousSelectedIds = [...this.selectedCollaboratorIds]
    const previousViewOnlyIds = [...this.viewOnlyCollaboratorIds]
    if (this.isCollaboratorSelected(userId)) {
      this.selectedCollaboratorIds = this.selectedCollaboratorIds.filter(id => id !== userId)
      this.viewOnlyCollaboratorIds = this.viewOnlyCollaboratorIds.filter(id => id !== userId)
    } else {
      // Newly shared people can edit; the owner switches them to View.
      this.selectedCollaboratorIds = [...this.selectedCollaboratorIds, userId]
    }

    if (this.canSelectDraftCollaborators()) return
    await this.saveCollaboratorChange(previousSelectedIds, previousViewOnlyIds)
  }

  async saveCollaborators(tooltipEl: HTMLDivElement) {
    if (this.canSelectDraftCollaborators()) {
      this.Shared.closeTooltip(tooltipEl)
      return
    }
    if (!this.canManageCollaborators() || this.collaboratorLoading) return
    this.isSavingCollaborators = true
    this.collaboratorError = ''
    try {
      const collaborators = await this.notesService.updateCollaborators(this.noteToEdit.id!, this.selectedCollaboratorIds, this.viewOnlyCollaboratorIds)
      this.noteToEdit.collaborators = collaborators
      this.Shared.closeTooltip(tooltipEl)
    } catch (error: any) {
      this.collaboratorError = error?.error?.error || 'Could not save collaborators.'
    } finally {
      this.isSavingCollaborators = false
    }
  }

  private async applyPendingCollaborators(noteId: number, userIds: number[], viewOnlyIds: number[] = []) {
    const ids = [...new Set(userIds.filter(id => Number.isFinite(id) && id > 0))]
    if (!ids.length) return
    if (noteId <= 0) {
      this.collaboratorError = uiText('input.note_saved_locally_but_collaborators_will_need_to_be_added_after_')
      this.showCollaboratorSaveWarning()
      return
    }
    if (!navigator.onLine) {
      this.collaboratorError = uiText('input.note_saved_but_collaborators_could_not_be_added_while_offline')
      this.showCollaboratorSaveWarning()
      return
    }
    this.isSavingCollaborators = true
    this.collaboratorError = ''
    try {
      await this.notesService.updateCollaborators(noteId, ids, viewOnlyIds)
      this.selectedCollaboratorIds = []
      this.viewOnlyCollaboratorIds = []
    } catch (error: any) {
      this.collaboratorError = error?.error?.error || 'Note saved, but collaborators could not be added.'
      this.showCollaboratorSaveWarning()
    } finally {
      this.isSavingCollaborators = false
    }
  }

  private showCollaboratorSaveWarning() {
    try {
      Snackbar?.show({
        pos: 'bottom-left',
        text: this.collaboratorError || 'Note saved, but collaborators could not be added.',
        duration: 5000
      })
    } catch {}
  }

  async addLabelFromMenu(input: HTMLInputElement) {
    if (this.inheritsSharedOrganization('labels')) return
    const name = input.value.trim()
    if (!name) return
    const error = await this.addLabelByName(name)
    if (!error) input.value = ''
    this.labelMenuError = error
  }

  // A label named in a quick add link: matched to the user's labels by the
  // server, as this browser may not have loaded them yet. A label that can't
  // be added is left off; the note is saved anyway.
  private async addQuickAddLabel(name: string) {
    try {
      const label = await this.labelsService.findOrCreate(name)
      const key = label.name.toLowerCase()
      this.labels = [{ ...label, added: true }, ...this.labels.filter(item => item.id !== label.id && item.name.toLowerCase() !== key)]
      this.labelsDirty = true
    } catch (error) {
      console.warn('Could not add a label to the quick add note', error)
    }
  }

  // Adds a label to this note by name, creating it if there's none. Returns an
  // error message, or '' once it's added.
  private async addLabelByName(name: string): Promise<string> {
    const existing = this.labels.find(label => label.name.toLowerCase() === name.toLowerCase())
    if (existing) {
      existing.added = true
      this.labelsDirty = true
      return ''
    }
    try {
      const id = await this.Shared.label.db.add({ name })
      this.labels = [{ id, name, added: true }, ...this.labels]
      this.labelsDirty = true
      return ''
    } catch (error: any) {
      const matchingLabel = this.Shared.label.list.find(label => label.name.toLowerCase() === name.toLowerCase())
      if (matchingLabel) {
        this.labels = [{ ...matchingLabel, added: true }, ...this.labels]
        this.labelsDirty = true
        return ''
      }
      return error?.status === 409 ? (uiText('labels.label_already_exists')) : (uiText('labels.could_not_create_label'))
    }
  }

  toggleLabel(label: LabelI) {
    if (this.inheritsSharedOrganization('labels')) return
    label.added = !label.added
    this.labelsDirty = true
    this.queueAutosave()
  }

  async addBinderFromMenu(input: HTMLInputElement) {
    if (this.inheritsSharedOrganization('binders')) return
    const name = input.value.trim()
    if (!name) return
    const existing = this.Shared.binder.list.find(binder => binder.name.toLowerCase() === name.toLowerCase())
    if (existing) {
      this.binderName = existing.name
      input.value = ''
      this.binderMenuError = ''
      await this.selectBinder(this.binderName)
      return
    }
    try {
      await this.Shared.binder.db.add(name)
      this.binderName = name
      input.value = ''
      this.binderMenuError = ''
      await this.selectBinder(this.binderName)
    } catch {
      this.binderMenuError = uiText('binders.could_not_create_binder')
    }
  }

  async selectBinder(name: string, tooltipEl?: HTMLDivElement) {
    if (this.inheritsSharedOrganization('binders')) return
    if (this.currentNoteId() && !this.auth.isLocal && !this.isSharedNoteForCurrentUser()) {
      await this.saveNote(false);
      await this.notesService.moveBinder(this.currentNoteId()!,{binderName:name,binder:name});
      this.noteToEdit.sharedBinder=undefined;
    }
    this.sharedBinderChoiceMade=true;this.selectedSharedBinder=undefined;
    this.binderName = String(name || '').trim()
    this.queueAutosave()
    if (tooltipEl) this.Shared.closeTooltip(tooltipEl)
  }

  isSelectedBinder(name: string) {
    return (this.binderName || '') === (name || '')
  }

  sharedOrganizationHint(kind: 'labels' | 'binders') {
    const note = this.noteToEdit;
    if (!note?.ownerUserId || note.ownerUserId === this.auth.currentUser?.id) return '';
    return this.inheritsSharedOrganization(kind) ? (uiText(kind === 'binders' ? 'organization.inherit_binder' : 'organization.inherit_labels')) : (uiText('input.only_changes_your_organization'));
  }

  inheritsSharedOrganization(kind: 'labels' | 'binders') {
    const note = this.noteToEdit;
    return !!note?.ownerUserId && note.ownerUserId !== this.auth.currentUser?.id &&
      (kind === 'labels' ? this.auth.currentUser?.inheritSharedLabels !== false : this.auth.currentUser?.inheritSharedBinders !== false);
  }

  isSharedNoteForCurrentUser() {
    const ownerId = this.noteToEdit?.ownerUserId
    const me = this.auth.currentUser?.id
    return !!(ownerId && me && ownerId !== me)
  }

  moreMenu(tooltipEl: HTMLDivElement) {
    let actions = {
      trash: () => {
        if (this.isEditing) {
          // Shared note: the viewer is not the owner. They can't delete it,
          // only unshare themselves from it. Mirrors notes.component's
          // moreMenu.trash so behaviour is consistent across views.
          if (this.isSharedNoteForCurrentUser() && !this.noteToEdit.sharedBinder) {
            const ownerName = this.noteToEdit.ownerDisplayName || this.noteToEdit.ownerUsername || 'the owner'
            const ok = confirm(uiText('input.this_note_belongs_to_value0_so_you_can_t_delete_it_only_the_', { value0: (ownerName) }))
            if (!ok) return
            const userId = this.auth.currentUser?.id
            this.notesService.delete(this.noteToEdit.id!)
            this.Shared.snackBar({ action: 'left shared note', opposite: 'rejoined' }, { rejoin: true, userId } as any, this.noteToEdit.id!)
            this.Shared.closeModal.next(true)
            return
          }
          this.Shared.note.db.trash()
          this.Shared.closeModal.next(true)
        } else {
          this.isTrashed = true
          this.saveNote()
        }
      },
      clone: async () => {
        if (this.isEditing && this.noteToEdit.id) {
          const saved = await this.saveNote()
          if (saved === false) return
          await this.notesService.clone(this.noteToEdit.id)
          return
        }
        await this.saveNote()
      },
    }
    this.Shared.closeTooltip(tooltipEl)
    return actions
  }

  async lockCurrentNote(tooltipEl?: HTMLDivElement) {
    tooltipEl && this.Shared.closeTooltip(tooltipEl)
    if (!this.isEditing || !this.noteToEdit?.id || this.isSharedNoteForCurrentUser()) return
    // Seal what's in the editor now, including unsaved edits.
    const content = {
      noteBody: this.isDrawingNote ? this.cleanEditorBodyForSave(this.noteToEdit.noteBody || '') : this.editorBodyHtml(),
      checkBoxes: this.currentCheckBoxesForSave(false),
      images: this.images.map(image => ({ ...image, dataUrl: this.auth.canonicalImageUrl(image.dataUrl) })),
      files: {}
    }
    await this.applyLockChange(() => this.encryptedFiles.lock(this.noteToEdit, content))
  }

  // Lock changes can replace the note's image and attachment files
  // (encrypted copies when locking, clear ones when unlocking). Point the
  // open editor at the new files so its next save doesn't refer to old ones.
  private async applyLockChange(run: () => Promise<LockChange | null>) {
    if (this.lockChangePending) return
    let change: LockChange | null
    // Finish pending editor saves before taking a snapshot for the transition.
    if (await this.saveNote(false) === false) return
    const current = await this.notesService.get(this.noteToEdit.id!, { merge: false })
    this.noteToEdit = { ...this.noteToEdit, encryptedContent: current.encryptedContent,
      locked: current.locked, lockSalt: current.lockSalt, lockHash: current.lockHash }
    this.lockChangePending = true
    this.hostElement.nativeElement.inert = true
    try {
      change = await run()
    } catch (error: any) {
      this.showAttachmentMessage(error?.message || 'note_lock.could_not_encrypt_this_note')
      return
    } finally {
      this.lockChangePending = false
      this.hostElement.nativeElement.inert = false
    }
    if (!change) return
    Object.assign(this.noteToEdit, change.fields)
    const remap = (url: string) => {
      const next = change!.mapping.get(this.auth.canonicalImageUrl(url))
      return next ? this.auth.authenticatedImageUrl(next) : url
    }
    for (const body of this.editorBodies()) body.querySelectorAll<HTMLImageElement>('img[src]').forEach(img => {
      const src = img.getAttribute('src') || ''
      const next = remap(src)
      if (next !== src) img.setAttribute('src', next)
    })
    this.images = this.images.map(image => ({ ...image, dataUrl: remap(image.dataUrl) }))
    if (this.noteLock.isEncrypted(this.noteToEdit)) {
      this.noteLock.markUnlocked(this.noteToEdit)
      this.attachments = this.noteLock.attachmentViews(this.noteToEdit)
    } else {
      const fresh = await this.notesService.get(this.noteToEdit.id!, { merge: false }).catch(() => null)
      this.attachments = fresh?.attachments || []
    }
    this.noteToEdit.attachments = this.attachments
    this.saveBaselineSnapshot = this.noteSaveSnapshot(this.noteToEdit)
    this.cd.detectChanges()
  }

  async changeCurrentNoteLock(tooltipEl?: HTMLDivElement) {
    tooltipEl && this.Shared.closeTooltip(tooltipEl)
    if (!this.isEditing || !this.noteToEdit?.id || this.isSharedNoteForCurrentUser()) return
    await this.applyLockChange(() => this.encryptedFiles.changePasscode(this.noteToEdit))
  }

  async removeCurrentNoteLock(tooltipEl?: HTMLDivElement) {
    tooltipEl && this.Shared.closeTooltip(tooltipEl)
    if (!this.isEditing || !this.noteToEdit?.id || this.isSharedNoteForCurrentUser()) return
    await this.applyLockChange(() => this.encryptedFiles.removeLock(this.noteToEdit))
  }

  relockCurrentNote(tooltipEl?: HTMLDivElement) {
    tooltipEl && this.Shared.closeTooltip(tooltipEl)
    if (!this.isEditing || !this.noteToEdit?.id || !this.noteToEdit.locked) return
    this.noteLock.clearUnlocked(this.noteToEdit)
    this.Shared.closeModal.next(true)
  }

  private currentRouteLabel() {
    const path = this.router.url.split('?')[0].split('#')[0]
    const match = path.match(/\/label\/([^/]+)/)
    if (!match) return ''
    try {
      return decodeURIComponent(match[1])
    } catch {
      return match[1]
    }
  }

  /**
   * Ticks the label of the page the note is being written on, the way binders
   * are already prefilled from the route just below. Without it a note created
   * from a label page is saved with no label at all, so it leaves the view the
   * moment it is saved.
   *
   * Names are compared exactly, because that is how the notes pipe decides
   * which notes a label page shows; a looser match here could tick a label
   * that still leaves the note filtered out.
   */
  private preselectRouteLabel() {
    const name = this.currentRouteLabel()
    if (!name) return
    const label = this.labels.find(candidate => candidate.name === name)
    if (label) label.added = true
  }

  private sharedBinderFromRoute(): NoteI['sharedBinder'] {
    const id=Number(this.router.url.match(/\/shared-binder\/(\d+)/)?.[1]);
    const binder=this.Shared.sharedBinders.find(item=>item.id===id && !item.viewOnly);
    return binder ? {id:binder.id,name:binder.name,ownerUserId:binder.ownerUserId!,ownerDisplayName:binder.ownerDisplayName || '',ownerUsername:binder.ownerUsername || ''} : undefined;
  }

  async selectSharedBinder(binder: {id:number;name:string;ownerUserId?:number;ownerDisplayName?:string;ownerUsername?:string} | null, tooltipEl?: HTMLDivElement) {
    const sharedBinder=binder ? {id:binder.id,name:binder.name,ownerUserId:binder.ownerUserId!,ownerDisplayName:binder.ownerDisplayName || '',ownerUsername:binder.ownerUsername || ''} : undefined;
    this.sharedBinderChoiceMade=true;this.selectedSharedBinder=sharedBinder;
    try {
      let id=this.currentNoteId();
      if (id) {
        if (await this.saveNote(false)===false) return;
        id=this.currentNoteId();
        await this.notesService.moveBinder(id!,{binderId:binder?.id || null,binder:binder?.name || '',sharedBinder});
        if (this.isEditing && this.isSharedNoteForCurrentUser() && !binder) this.Shared.closeModal.next(true);
        this.noteToEdit.sharedBinder=sharedBinder;
      }
      this.binderName=binder?.name || '';
      if (tooltipEl) this.Shared.closeTooltip(tooltipEl);
    } catch { this.binderMenuError=uiText('binder_sharing.move_failed'); }
  }

  private currentRouteBinder() {
    const path = this.router.url.split('?')[0].split('#')[0]
    const match = path.match(/\/binder\/([^/]+)/)
    if (!match) return ''
    try {
      return decodeURIComponent(match[1])
    } catch {
      return match[1]
    }
  }

  colorMenu = {
    bgColor: (data: bgColors) => {
      this.noteMain.nativeElement.style.backgroundColor = data
      this.noteMain.nativeElement.style.borderColor = data
      this.updateTextColor(data)
      this.queueAutosave()
    },
    pattern: (id: string | null) => {
      this.pattern = validNotePattern(id)
      if (this.pattern) this.applyBackgroundImage('')
      this.queueAutosave()
    },
    bgImage: (data: bgImages) => {
      if (data) this.pattern = null
      this.applyBackgroundImage(data)
      this.queueAutosave()
    }
  }

  private applyBackgroundImage(data: string) {
    const value = String(data || '').trim()
    const bgImage = ['', 'none', 'url()', 'url("")', "url('')"].includes(value) ? '' : (value.startsWith('url(') ? value : `url(${value})`)
    this.illustrationBackground = bgImage
    this.illustrationBase = noteIllustrationBase(bgImage)
    this.noteContainer.nativeElement.style.backgroundImage = bgImage
    this.noteMain.nativeElement.style.backgroundImage = bgImage
    this.hasBackgroundImage = !!bgImage
    if (this.hasBackgroundImage) this.pattern = null
    this.updateTextColor(this.noteMain.nativeElement.style.backgroundColor)
  }

  noteHighlight() {
    return noteAppearance(this.noteMain?.nativeElement.style.backgroundColor, document.body.classList.contains('light-theme'), this.hasBackgroundImage).highlight
  }

  // The phone editor's top bar stays put while the note scrolls under it.
  // Shift the pattern it inherits so it lines up with the pattern scrolling
  // beneath, and the note reads as one surface.
  private topBarPatternObserver?: ResizeObserver
  private alignTopBarPattern = () => {
    const bar = this.noteMain?.nativeElement.querySelector<HTMLElement>(':scope > .note-container > .mobile-top-bar')
    const container = bar?.parentElement
    if (!bar || !container || !bar.offsetHeight) return
    const barBox = bar.getBoundingClientRect()
    const box = container.getBoundingClientRect()
    bar.style.setProperty('--top-bar-pattern-x', `${box.left - barBox.left}px`)
    bar.style.setProperty('--top-bar-pattern-y', `${box.top - barBox.top}px`)
  }

  editorBackgroundImage() {
    return notePatternImage(this.pattern, this.noteMain?.nativeElement.style.backgroundColor, document.body.classList.contains('light-theme')) || this.illustrationBackground
  }

  private updateTextColor(color: string) {
    const surface = this.noteMain.nativeElement
    // Match the card foreground, including the existing image-background policy.
    const ink = this.hasBackgroundImage || this.isLightColor(color) ? '#202124' : '#e8eaed'
    if (color || this.hasBackgroundImage) {
      surface.setAttribute('data-note-ink', ink)
      surface.style.setProperty('--note-ink', ink)
    } else {
      surface.removeAttribute('data-note-ink')
      surface.style.removeProperty('--note-ink')
    }
    if (this.hasBackgroundImage || this.isLightColor(color)) {
      this.noteMain.nativeElement.style.color = '#202124'
    } else if (color) {
      this.noteMain.nativeElement.style.color = '#e8eaed'
    } else {
      this.noteMain.nativeElement.style.color = ''
    }
  }

  isLightColor(color: string) {
    const rgb = this.parseColor(color)
    if (!rgb) return false
    return ((rgb.r * 299) + (rgb.g * 587) + (rgb.b * 114)) / 1000 > 160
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

  //?  -----------------------------------------------------------
  // cuz we don't have the spread operator in the template, we need to do this : 
  private readonly editorInputHandler = (event: Event) => {
    const target = event.target as HTMLElement | null
    if (!target) return
    if (target === this.noteTitle?.nativeElement) {
      const prevStarter = this.mobileNewNoteStarterDismissed
      const prevLen = !!this.inputLength.value.title
      this.onNoteTitleInput()
      const nextLen = !!this.inputLength.value.title
      // Only re-enter Angular when placeholder visibility or starter state flips.
      if (prevStarter !== this.mobileNewNoteStarterDismissed || prevLen !== nextLen || !nextLen || (this.noteTitle.nativeElement.textContent?.length || 0) <= 2) {
        this.zone.run(() => this.cd.markForCheck())
      }
      return
    }
    const body = target.closest<HTMLDivElement>('.note-body[contenteditable="true"]')
    if (body && this.noteMain?.nativeElement.contains(body)) {
      const prevHas = this.noteBodyHasContent
      const prevStarter = this.mobileNewNoteStarterDismissed
      const prevLen = !!this.inputLength.value.body
      this.onNoteBodyInput(body)
      if (prevHas !== this.noteBodyHasContent || prevStarter !== this.mobileNewNoteStarterDismissed || prevLen !== !!this.inputLength.value.body) {
        this.zone.run(() => this.cd.markForCheck())
      }
      return
    }
    const cbox = target.closest<HTMLDivElement>('.cbox-note[data-cbox-id]')
    if (cbox && this.noteMain?.nativeElement.contains(cbox)) {
      const id = Number(cbox.dataset['cboxId'])
      if (!Number.isFinite(id)) return
      const showSuggestions = this.activeCboxSuggestionRowId === id && this.cboxSuggestionEligibleIds.has(id)
      this.onCboxInput(id, cbox)
      if (showSuggestions) this.zone.run(() => this.cd.markForCheck())
    }
  }

  private readonly editorKeydownHandler = (event: KeyboardEvent) => {
    if ((event.ctrlKey || event.metaKey) && !event.altKey) {
      const key = event.key.toLowerCase()
      if (key === 'enter' && !event.shiftKey && !event.defaultPrevented && !event.isComposing) {
        this.zone.run(() => this.saveAndStartNextNoteKeyDown(event))
        return
      }
      if (key === 'z') {
        this.zone.run(() => this.checklistModeHistoryKeyDown(event))
        return
      }
    }
    const target = event.target as HTMLElement | null
    if (!target || target.matches('.kept-code-input')) return
    const key = event.key
    if (key === 'Tab' || key === 'Enter' || key === 'Backspace' || key === 'Escape') {
      const body = target.closest<HTMLDivElement>('.note-body[contenteditable="true"]')
      if (body && this.noteMain?.nativeElement.contains(body)) {
        this.zone.run(() => this.codeShortcut(event))
        return
      }
    }
    if (key === 'Escape' || key === 'Tab' || key === 'Enter' || key === 'ArrowUp' || key === 'ArrowDown' || key === 'Backspace' || key === 'Delete') {
      const cbox = target.closest<HTMLDivElement>('.cbox-note[data-cbox-id]')
      if (cbox && this.noteMain?.nativeElement.contains(cbox)) {
        const id = Number(cbox.dataset['cboxId'])
        if (Number.isFinite(id)) this.zone.run(() => this.cBoxKeyDown(event, id))
      }
    }
  }

  private readonly editorBeforeInputHandler = (event: Event) => {
    const inputEvent = event as InputEvent
    if (inputEvent.isComposing) return
    if (!['deleteContentBackward', 'deleteContentForward', 'insertParagraph', 'insertLineBreak'].includes(inputEvent.inputType)) return
    const target = inputEvent.target as HTMLElement | null
    const cbox = target?.closest<HTMLDivElement>('.cbox-note[data-cbox-id]')
    if (!cbox || !this.noteMain?.nativeElement.contains(cbox)) return
    const id = Number(cbox.dataset['cboxId'])
    if (Number.isFinite(id)) this.zone.run(() => this.cboxBeforeInput(inputEvent, id, cbox))
  }

  updateInputLength(type: InputLengthI) {
    const cur = this.inputLength.value
    const nextTitle = type.title != undefined ? type.title : cur.title
    const nextBody = type.body != undefined ? type.body : cur.body
    if (nextTitle === cur.title && nextBody === cur.body) return
    this.inputLength.next({ ...cur, title: nextTitle, body: nextBody })
  }


  //? -----------------------------------------------------------

  saveNoteSubscription?: Subscription
  ngAfterViewInit() {
    this.autoSaveSubscription = this.autoSaveSubject.pipe(debounceTime(550)).subscribe(generation => {
      // A closed draft's timer must not save the next, still-blank composer.
      if (generation === this.editorGeneration) this.zone.run(() => this.flushAutosave())
    })
    document.addEventListener('visibilitychange', this.visibilitySave)
    window.addEventListener('pagehide', this.flushAutosave)
    void this.bindBackgroundSave()
    this.zone.runOutsideAngular(() => {
      this.noteMain.nativeElement.addEventListener('input', this.editorInputHandler)
      this.noteMain.nativeElement.addEventListener('keydown', this.editorKeydownHandler)
      this.noteMain.nativeElement.addEventListener('beforeinput', this.editorBeforeInputHandler)
      document.addEventListener('selectionchange', this.textSelectionChangeHandler)
      window.addEventListener('resize', this.textSelectionRepositionHandler)
      document.addEventListener('scroll', this.textSelectionRepositionHandler, { capture: true, passive: true })
      this.noteMain.nativeElement.addEventListener('scroll', this.alignTopBarPattern, { passive: true })
      this.topBarPatternObserver = new ResizeObserver(this.alignTopBarPattern)
      this.topBarPatternObserver.observe(this.noteMain.nativeElement)
    })
    this.mobileComposerSubscription = this.Shared.openMobileComposer.subscribe(open => {
      if (open) this.openMobileComposer()
    })
    this.widgetCreateSubscription = this.Shared.widgetCreateRequested.subscribe(request => {
      this.openWidgetComposer(request)
    })
    this.closeMobileComposerSubscription = this.Shared.closeMobileComposer.subscribe(close => {
      if (close && this.mobileComposeMode && !this.isEditing) this.mobileBack()
    })
    if (this.isEditing) { this.saveNoteSubscription = this.Shared.saveNote.subscribe(x => { if (x) this.saveNote() }) }
    if (this.isEditing && this.noteToEdit.id) {
      this.notesService.joinNote(this.noteToEdit.id);
      this.coEditSubscription = this.notesService.activeEditors$.subscribe(data => {
        if (data && data.noteId === this.noteToEdit.id) {
          this.activeEditors = (data.editors || []).filter((e: any) => e.id !== this.auth.currentUser?.id);
        }
      });
      // notesList$ replays the current list on subscribe, before innerData()
      // below records the opened note. That copy is the note being opened,
      // not an edit from elsewhere, so don't apply it as one.
      this.lastExternalUpdateSnapshot = JSON.stringify([this.noteToEdit.updatedAt, this.noteSaveSnapshot(this.noteToEdit)]);
      this.notesListSubscription = this.notesService.notesList$.subscribe(notes => {
        if (!notes) return;
        const updatedNote = notes.find(n => n.id === this.noteToEdit.id);
        if (updatedNote && !this.notesService.isOwnSave(updatedNote)) {
          // Never apply an encrypted note's empty stored body over the
          // decrypted text being edited; decrypt the update first.
          if (this.noteLock.isEncrypted(updatedNote) || this.noteLock.isEncrypted(this.noteToEdit)) void this.applyEncryptedExternalUpdate(updatedNote);
          else this.applyExternalUpdate(updatedNote);
        }
      });
    }
    //? ----------------------------------------------------------------
    //? ----------------------------------------------------------------
    this.inputLength.subscribe(x => {
      if ((x.title) || (x.body) || (x.cb)) {
        this.moreMenuEls.delete.disabled = false
        this.moreMenuEls.copy.disabled = false
      } else {
        this.moreMenuEls.delete.disabled = true
        this.moreMenuEls.copy.disabled = true
      }
    })
    if (this.isEditing) {
      // A locked note's interrupted recording waits until the note is opened.
      void this.voice.refresh()
      void this.voice.recover()
      this.voiceRecoveredSubscription = this.voice.recovered$.subscribe(({ noteId, attachment }) => {
        if (noteId !== this.noteToEdit.id || this.attachments.some(item => item.syncId === attachment.syncId)) return
        this.attachments = [attachment, ...this.attachments]
        this.cd.detectChanges()
      })
      this.innerData(this.noteToEdit)
    }
    if (this.autoOpenImagePicker) {
      setTimeout(() => this.openImagePicker(), 0)
    }
  }

  ngOnInit(): void {
    if (this.isEditing && this.noteToEdit) {
      this.updateLastEditedTime();
      if (shouldUseFullscreenNoteEditor()) {
        this.mobileComposeMode = true;
        this.lockBodyScroll();
      }
    }
    this.bindKeyboardOffset();
    this.preferencesSubscription = this.preferences.preferences$.subscribe(() => {
      this.updateLastEditedTime();
      this.destroyTimePicker();
      this.decorateCurrentBodyLinks();
      this.cd.detectChanges();
    });
  }

  // Prevent the document body from rubber-banding/scrolling underneath the
  // mobile fullscreen compose modal — without this, scrolling the editor
  // content can hand touch events off to the body and cause the underlying
  // notes grid to peek-and-bounce behind the open editor.
  private bodyScrollLocked = false;
  private lockedBodyScrollY = 0;
  private lockBodyScroll() {
    if (this.bodyScrollLocked) return;
    this.bodyScrollLocked = true;
    this.lockedBodyScrollY = window.scrollY || window.pageYOffset || 0;
    document.body.style.top = `-${this.lockedBodyScrollY}px`;
    document.body.classList.add('kept-mobile-compose-open');
  }
  private unlockBodyScroll() {
    if (!this.bodyScrollLocked) return;
    const scrollY = this.lockedBodyScrollY;
    this.bodyScrollLocked = false;
    document.body.classList.remove('kept-mobile-compose-open');
    document.body.style.top = '';
    window.scrollTo(0, scrollY);
    this.lockedBodyScrollY = 0;
  }

  // Keep the toolbar above the keyboard and dialogs within the visible area.
  private viewportListener?: () => void;
  private bindKeyboardOffset() {
    const vv = (window as any).visualViewport as VisualViewport | undefined;
    if (!vv) return;
    let lastOffset = -1;
    let lastHeight = -1;
    let lastTop = -1;
    const update = () => {
      const offset = Math.round(Math.max(0, window.innerHeight - vv.height - vv.offsetTop));
      const height = Math.round(vv.height);
      const top = Math.round(vv.offsetTop);
      if (offset === lastOffset && height === lastHeight && top === lastTop) return;
      lastOffset = offset; lastHeight = height; lastTop = top;
      document.documentElement.style.setProperty('--keyboard-offset', `${offset}px`);
      this.hostElement.nativeElement.style.setProperty('--kept-viewport-height', `${height}px`);
      this.hostElement.nativeElement.style.setProperty('--kept-viewport-offset-top', `${top}px`);
    };
    this.viewportListener = update;
    this.zone.runOutsideAngular(() => {
      vv.addEventListener('resize', update);
      vv.addEventListener('scroll', update);
    });
    update();
  }

  private unbindKeyboardOffset() {
    const vv = (window as any).visualViewport as VisualViewport | undefined;
    if (!vv || !this.viewportListener) return;
    vv.removeEventListener('resize', this.viewportListener);
    vv.removeEventListener('scroll', this.viewportListener);
    document.documentElement.style.removeProperty('--keyboard-offset');
    this.hostElement.nativeElement.style.removeProperty('--kept-viewport-height');
    this.hostElement.nativeElement.style.removeProperty('--kept-viewport-offset-top');
    this.viewportListener = undefined;
  }

  private noteTimestampCache?: { key: string; value: { edited: string; editedIso: string; created: string; createdIso: string } };

  get noteTimestamps() {
    // currentNoteId() can scan the whole list for a new note, so resolve it once
    // instead of per element; otherwise this getter is O(n²) on every render.
    const currentId = this.currentNoteId();
    const current = this.notesService.notesList$.value?.find(note => note.id === currentId);
    const updatedAt = current?.updatedAt || this.noteToEdit.updatedAt;
    const createdAt = current?.createdAt || this.noteToEdit.createdAt;
    const locale = uiLocale();
    const twentyFourHour = this.preferences.value.useTwentyFourHourTime;
    const key = JSON.stringify([updatedAt, createdAt, locale, twentyFourHour]);
    if (this.noteTimestampCache?.key === key) return this.noteTimestampCache.value;
    const edited = new Date(updatedAt || '');
    if (!Number.isFinite(edited.getTime())) return null;
    const created = new Date(createdAt || '');
    const format = new Intl.DateTimeFormat(locale, {
      year: 'numeric', month: 'short', day: 'numeric',
      hour: twentyFourHour ? '2-digit' : 'numeric', minute: '2-digit',
      hour12: twentyFourHour ? false : undefined
    });
    const validCreated = Number.isFinite(created.getTime());
    const value = { edited: format.format(edited), editedIso: edited.toISOString(),
      created: validCreated ? format.format(created) : '', createdIso: validCreated ? created.toISOString() : '' };
    this.noteTimestampCache = { key, value };
    return value;
  }

  private updateLastEditedTime() {
    if (!this.noteToEdit.updatedAt) {
      this.lastEditedTime = uiText('input.just_now');
      return;
    }
    const date = new Date(this.noteToEdit.updatedAt);
    const now = new Date();
    const isToday = date.toDateString() === now.toDateString();
    
    let timeStr = '';
    if (isToday) {
      timeStr = date.toLocaleTimeString(uiLocale(), {
        hour: this.preferences.value.useTwentyFourHourTime ? '2-digit' : 'numeric',
        minute: '2-digit',
        hour12: this.preferences.value.useTwentyFourHourTime ? false : undefined
      });
    } else {
      timeStr = date.toLocaleDateString(uiLocale(), { month: 'short', day: 'numeric' });
    }

    if (this.noteToEdit.lastEditorUserId && this.noteToEdit.lastEditorUserId !== this.auth.currentUser?.id) {
      this.lastEditedTime = uiText('input.edited_value0_by_value1', { value0: (timeStr), value1: (this.noteToEdit.lastEditorDisplayName) });
    } else {
      this.lastEditedTime = uiText('input.edited_value0', { value0: (timeStr) });
    }
  }

  ngOnDestroy() {
    this.destroyed = true;
    this.releaseVoiceNote();
    this.voiceRecoveredSubscription?.unsubscribe();
    this.clearComposerDraft();
    this.cancelCboxTextTouch();
    this.cancelBodyLinkTouch();
    document.removeEventListener('visibilitychange', this.visibilitySave)
    window.removeEventListener('pagehide', this.flushAutosave)
    for (const handle of this.backgroundSaveHandles) void handle.remove()
    this.backgroundSaveHandles = []
    this.editorPreviewGeneration++;
    if (this.editorLinkDecorationFrame) {
      cancelAnimationFrame(this.editorLinkDecorationFrame);
      this.editorLinkDecorationFrame = undefined;
    }
    this.saveNoteSubscription?.unsubscribe();
    if (this.isEditing && this.noteToEdit.id) {
      this.notesService.leaveNote(this.noteToEdit.id);
    }
    this.coEditSubscription?.unsubscribe();
    this.notesListSubscription?.unsubscribe();
    this.autoSaveSubscription?.unsubscribe();
    this.mobileComposerSubscription?.unsubscribe();
    this.widgetCreateSubscription?.unsubscribe();
    this.closeMobileComposerSubscription?.unsubscribe();
    this.preferencesSubscription?.unsubscribe();
    this.noteMain?.nativeElement.removeEventListener('input', this.editorInputHandler);
    this.noteMain?.nativeElement.removeEventListener('keydown', this.editorKeydownHandler);
    this.noteMain?.nativeElement.removeEventListener('beforeinput', this.editorBeforeInputHandler);
    document.removeEventListener('selectionchange', this.textSelectionChangeHandler);
    window.removeEventListener('resize', this.textSelectionRepositionHandler);
    document.removeEventListener('scroll', this.textSelectionRepositionHandler, true);
    this.noteMain?.nativeElement.removeEventListener('scroll', this.alignTopBarPattern);
    this.topBarPatternObserver?.disconnect();
    if (this.textSelectionFrame) cancelAnimationFrame(this.textSelectionFrame);
    this.unbindKeyboardOffset();
    this.unbindAndroidBackgroundLocationResume();
    this.unlockBodyScroll();
  }

  private passcodeChangeNotified = false

  private async applyEncryptedExternalUpdate(note: NoteI) {
    const plain = await this.noteLock.openExternal(note)
    // Not decryptable here (a card preview without its envelope, or the note
    // was locked again elsewhere): keep what the editor shows. If its
    // passcode was changed, saves from here are refused, so say why now.
    if (!plain || (this.noteLock.isEncrypted(note) && plain === note)) {
      if (!this.passcodeChangeNotified && this.noteLock.keyChanged(note)) {
        this.passcodeChangeNotified = true
        this.showAttachmentMessage('note_lock.passcode_changed_elsewhere')
      }
      return
    }
    if (this.noteLock.isEncrypted(note)) await this.encryptedFiles.prepare(note)
    if (this.destroyed || note.id !== this.noteToEdit?.id) return
    this.applyExternalUpdate(plain)
  }

  applyExternalUpdate(note: NoteI) {
    const externalSnapshot = JSON.stringify([note.updatedAt, this.noteSaveSnapshot(note)]);
    // List/cache refreshes can publish the same saved note more than once.
    // Reapplying it would replace text typed since we first received it.
    if (externalSnapshot === this.lastExternalUpdateSnapshot) return;
    this.lastExternalUpdateSnapshot = externalSnapshot;
    const baseline: NoteI = JSON.parse(this.saveBaselineSnapshot ?? this.noteSaveSnapshot(this.noteToEdit));
    if (this.noteTitle?.nativeElement && this.noteTitle.nativeElement.innerHTML !== note.noteTitle) {
      this.updateHtmlWithCursorPreservation(this.noteTitle.nativeElement, note.noteTitle);
    }
    const nextBody = note.noteBody;
    if (this.noteMain?.nativeElement) {
      this.noteMain.nativeElement.style.backgroundColor = note.bgColor || "";
      this.pattern = validNotePattern(note.pattern);
      this.applyBackgroundImage(note.bgImage || '');
    }
    if (!this.cboxDragImage) {
      this.checkBoxes = this.normalizeCheckBoxes(note.checkBoxes || []);
      this.resetCboxHistory();
    }
    const oldDrawing = this.images.find(i => i.id === 'drawing');
    this.images = (note.images || []).map(image => ({ ...image, dataUrl: this.auth.authenticatedImageUrl(image.dataUrl) }));
    this.attachments = note.attachments || [];
    const newDrawing = this.images.find(i => i.id === 'drawing');
    if (this.isDrawingNote && newDrawing && newDrawing.dataUrl !== oldDrawing?.dataUrl) {
      this.drawingHistory = [newDrawing.dataUrl];
      this.drawingHistoryIndex = 0;
      this.restoreDrawingHistory();
    }
    this.isCbox.next(note.isCbox);
    this.cd.detectChanges();
    if (nextBody !== undefined) this.setEditorBodyHtml(nextBody, true);
    this.hydrateEditorLinkPreviews();
    this.hydrateInlineImageButtons();
    // Received content is already saved. Advance only the fields applied above,
    // keeping pending local metadata changes distinguishable from the baseline.
    this.saveBaselineSnapshot = this.noteSaveSnapshot({
      ...baseline,
      noteTitle: this.noteTitle.nativeElement.innerHTML,
      noteBody: nextBody === undefined ? baseline.noteBody : this.editorBodyHtml(),
      bgColor: this.noteMain.nativeElement.style.backgroundColor,
      bgImage: this.illustrationBackground,
      pattern: this.pattern,
      checkBoxes: this.cboxDragImage ? baseline.checkBoxes : this.currentCheckBoxesForSave(false),
      images: this.images,
      isCbox: this.isCbox.value,
      labels: this.labelsDirty ? baseline.labels : note.labels
    });
  }

  updateHtmlWithCursorPreservation(element: HTMLElement, newHtml: string) {
    const selection = window.getSelection();
    let savedOffset = 0;
    let hasFocus = document.activeElement === element;
    
    if (hasFocus && selection && selection.rangeCount > 0) {
      const range = selection.getRangeAt(0);
      const preSelectionRange = range.cloneRange();
      preSelectionRange.selectNodeContents(element);
      preSelectionRange.setEnd(range.startContainer, range.startOffset);
      savedOffset = preSelectionRange.toString().length;
    }
    
    element.innerHTML = sanitizeNoteHtml(newHtml);
    
    if (hasFocus && selection) {
      let charIndex = 0;
      const range = document.createRange();
      range.setStart(element, 0);
      range.collapse(true);
      
      const nodeStack: Node[] = [element];
      let node;
      let foundStart = false;
      
      while (!foundStart && (node = nodeStack.pop())) {
        if (node.nodeType === 3) {
          const nextCharIndex = charIndex + (node.textContent?.length || 0);
          if (!foundStart && savedOffset >= charIndex && savedOffset <= nextCharIndex) {
            range.setStart(node, savedOffset - charIndex);
            range.setEnd(node, savedOffset - charIndex);
            foundStart = true;
          }
          charIndex = nextCharIndex;
        } else {
          let i = node.childNodes.length;
          while (i--) {
            nodeStack.push(node.childNodes[i]);
          }
        }
      }
      selection.removeAllRanges();
      selection.addRange(range);
    }
  }

  deleteImage(image: any) {
    this.images = this.images.filter(img => img.id !== image.id)
    this.queueAutosave()
  }

  getActiveReminder() {
    if (this.pendingReminderDate) {
      return { dueAtUtc: this.pendingReminderDate.toISOString(), status: 'pending' as const }
    }
    if (this.pendingReminderLocation) {
      return { locationName: this.pendingReminderLocation.locationName, status: 'pending' as const }
    }
    if (!this.isEditing || !this.noteToEdit.id) return null
    return this.reminderService.reminders$.value.find(r => r.noteId === this.noteToEdit.id && r.status === 'pending')
  }

  getPastReminder() {
    if (!this.preferences.value.showPastReminders || !this.isEditing || !this.noteToEdit.id) return null
    return this.reminderService.getFiredForNote(this.noteToEdit.id) || null
  }

  getDisplayedReminder() {
    return this.getActiveReminder() || this.getPastReminder()
  }

  reminderChipTapped(event: Event, status?: string) {
    if (status !== 'fired') {
      this.alarmIconTapped(event)
      return
    }
    event.stopPropagation()
    this.showReminderPicker = !this.showReminderPicker
    document.removeEventListener('mousedown', this.pickerOutsideHandler)
    if (this.showReminderPicker) {
      setTimeout(() => document.addEventListener('mousedown', this.pickerOutsideHandler), 0)
    }
  }

  reschedulePastReminder(event: Event) {
    event.stopPropagation()
    this.closeReminderPicker()
    if (this.keptPlugins.supportsNativeLocationReminders) {
      this.openReminderTypeDialog()
      return
    }
    this.customDate = ''
    this.customTime = ''
    this.calendarMonth = this.startOfMonth(new Date())
    this.destroyTimePicker()
    this.showReminderDateDialog = true
  }

  @ViewChild('alarmDateInp') customDateInp?: ElementRef<HTMLInputElement>
  @ViewChild('customTimeInp') customTimeInp?: ElementRef<HTMLInputElement>

  alarmIconTapped(event: Event) {
    event.stopPropagation()

    // iOS Safari requires Notification.requestPermission() to be invoked
    // synchronously inside a user gesture. Fire it on this tap so the
    // gesture token is still alive when iOS asks.
    this.promptForNotificationPermission()

    // If a reminder already exists, toggle the inline "Remove reminder"
    // panel — there's no overlaid date input in that case.
    if (this.getActiveReminder()) {
      if (this.showReminderPicker) {
        this.closeReminderPicker()
      } else {
        this.showReminderPicker = true
        document.removeEventListener('mousedown', this.pickerOutsideHandler)
        setTimeout(() => document.addEventListener('mousedown', this.pickerOutsideHandler), 0)
      }
      return
    }

    if (this.keptPlugins.supportsNativeLocationReminders) {
      this.openReminderTypeDialog()
      return
    }

    this.customDate = ''
    this.customTime = ''
    this.calendarMonth = this.startOfMonth(new Date())
    this.destroyTimePicker()
    this.showReminderDateDialog = true
  }

  openReminderTypeDialog() {
    this.showReminderPicker = false
    this.showReminderTypeDialog = true
    this.showReminderDateDialog = false
    this.showReminderLocationDialog = false
    this.customDate = ''
    this.customTime = ''
    this.calendarMonth = this.startOfMonth(new Date())
    this.destroyTimePicker()
    this.resetLocationState()
    document.removeEventListener('mousedown', this.pickerOutsideHandler)
    setTimeout(() => document.addEventListener('mousedown', this.pickerOutsideHandler), 0)
  }

  chooseReminderDateTime() {
    this.showReminderTypeDialog = false
    this.showReminderDateDialog = true
  }

  chooseReminderPlace() {
    this.showReminderTypeDialog = false
    this.showReminderLocationDialog = true
    this.openPlaceChooser()
  }

  cancelReminderType() {
    this.closeReminderPicker()
  }

  private openDateThenTimeFlow(trigger?: HTMLElement | null) {
    this.customDate = ''
    this.customTime = ''
    this.destroyTimePicker()

    const dateInput = this.customDateInp?.nativeElement
    if (!dateInput) return

    dateInput.value = ''
    const minDate = new Date()
    minDate.setHours(0, 0, 0, 0)
    dateInput.min = this.formatLocalDateInput(minDate)

    // Anchor the system picker next to the alarm icon that triggered it,
    // not at the input's CSS position. Without this, Chrome/Firefox render
    // the calendar at the off-screen input location (top-left of the modal
    // in our case), and iOS sometimes refuses to open it at all.
    this.positionPickerInput(dateInput, trigger || null)

    try {
      if (typeof (dateInput as any).showPicker === 'function') {
        (dateInput as any).showPicker()
      } else {
        dateInput.focus()
        dateInput.click()
      }
    } catch {
      dateInput.focus()
    }
  }

  // Two-stage confirmation flow: tapping the alarm icon opens the system
  // date picker. When the user picks a date the input's `change` event
  // fires — but instead of auto-progressing to the time picker (which on
  // iOS happens too eagerly when the user just dismisses the wheel), we
  // surface a small "Pick time" button. The user explicitly confirms by
  // tapping it, which then opens the time picker. This avoids the iOS
  // Safari behaviour of committing the wheel's default value on dismiss.
  pendingDateConfirm: { dateInput: HTMLInputElement; timeInput: HTMLInputElement; date: string } | null = null

  onAlarmDateFocus(_input: HTMLInputElement) {}
  onAlarmDateBlur(_input: HTMLInputElement, _timeInput: HTMLInputElement) {}

  onAlarmDateInputChange(input: HTMLInputElement, timeInput: HTMLInputElement) {
    if (!input.value) {
      this.pendingDateConfirm = null
      return
    }
    this.customDate = input.value
    this.pendingDateConfirm = { dateInput: input, timeInput, date: input.value }
  }

  confirmPendingDate() {
    const p = this.pendingDateConfirm
    if (!p) return
    this.pendingDateConfirm = null
    this.createTimePicker(p.dateInput, p.timeInput)
    this.customTimePicker?.open()
  }

  cancelPendingDate() {
    if (this.pendingDateConfirm) {
      this.pendingDateConfirm.dateInput.value = ''
    }
    this.pendingDateConfirm = null
    this.customDate = ''
  }

  formatPendingDateLabel(iso: string): string {
    if (!iso) return ''
    const [y, m, d] = iso.split('-').map(Number)
    if (!y || !m || !d) return iso
    const date = new Date(y, m - 1, d)
    return date.toLocaleDateString(uiLocale(), { weekday: 'short', month: 'short', day: 'numeric' })
  }

  // Legacy passthrough for any callers still wired to onGlobalDateChange.
  onGlobalDateChange(dateInput: HTMLInputElement, timeInput: HTMLInputElement) {
    this.onAlarmDateInputChange(dateInput, timeInput)
  }

  private formatLocalDateInput(date: Date) {
    const yyyy = date.getFullYear()
    const mm = String(date.getMonth() + 1).padStart(2, '0')
    const dd = String(date.getDate()).padStart(2, '0')
    return `${yyyy}-${mm}-${dd}`
  }

  todayDateInput() {
    const minDate = new Date()
    minDate.setHours(0, 0, 0, 0)
    return this.formatLocalDateInput(minDate)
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

  private startOfMonth(date: Date) {
    return new Date(date.getFullYear(), date.getMonth(), 1)
  }

  confirmReminderDate(timeInput: HTMLInputElement) {
    if (!this.customDate) return
    this.showReminderDateDialog = false
    this.createTimePicker(null, timeInput)
    this.customTimePicker?.open()
  }

  cancelReminderDate() {
    this.customDate = ''
    this.showReminderDateDialog = false
  }

  private positionPickerInput(input: HTMLInputElement, trigger: HTMLElement | null) {
    if (!trigger) {
      input.style.left = '50%'
      input.style.top = '50%'
      return
    }
    const rect = trigger.getBoundingClientRect()
    input.style.left = `${Math.max(0, rect.left)}px`
    input.style.top = `${Math.max(0, rect.bottom)}px`
  }

  closeReminderPicker() {
    this.showReminderPicker = false
    this.showReminderTypeDialog = false
    this.showReminderDateDialog = false
    this.showReminderLocationDialog = false
    this.resetReminderRepeatState()
    this.resetLocationState()
    this.destroyTimePicker()
    document.removeEventListener('mousedown', this.pickerOutsideHandler)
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
    const picker = document.querySelector('.reminder-picker, .reminder-date-dialog')
    const isTimePickerClick = target.closest('.tp-ui-modal') || target.closest('.tp-ui-wrapper')
    if (picker && !picker.contains(target) && !isTimePickerClick) {
      this.closeReminderPicker()
    }
  }

  setReminder(date: Date) {
    // Backup prompt for users who skipped the picker open (e.g. via custom
    // date input). Permission was already requested when the picker opened.
    this.promptForNotificationPermission()
    const repeatRule = this.selectedReminderRepeatRule()
    if (this.isEditing && this.noteToEdit.id) {
      const note = this.noteToEdit
      const existing = this.getDisplayedReminder()
      const tz = Intl.DateTimeFormat().resolvedOptions().timeZone
      if (existing && (existing as any).id) {
        this.reminderService.update((existing as any).id, { dueAtUtc: date.toISOString(), status: 'pending', repeatRule })
          .then(result => {
            if (!result) this.showReminderSaveError()
            else this.reminderService.showArchivedReminderNotice(note)
          })
          .catch(() => this.showReminderSaveError())
      } else {
        this.reminderService.create({
          noteId: this.noteToEdit.id,
          dueAtUtc: date.toISOString(),
          timezone: tz,
          repeatRule,
          title: this.notePlainText(this.noteToEdit.noteTitle),
          // A locked note's content stays out of reminders (calendar feeds, push).
          body: this.noteToEdit.locked ? '' : this.notePlainText(this.noteToEdit.noteBody)
        }).then(result => {
          if (!result) this.showReminderSaveError()
          else this.reminderService.showArchivedReminderNotice(note)
        })
          .catch(() => this.showReminderSaveError())
      }
    } else {
      // For new notes, store locally until save
      this.pendingReminderDate = date
      this.pendingReminderRepeatRule = repeatRule
    }
    this.closeReminderPicker()
    this.resetReminderRepeatState()
    this.cd.detectChanges()
  }

  confirmCustom(dateInp: HTMLInputElement | null, timeInp: HTMLInputElement) {
    // Prefer our stored state over the raw input value to avoid race conditions
    const d = dateInp?.value || this.customDate
    const t = this.toTwentyFourHourTime(this.customTime || timeInp.value)
    
    if (!d || !t) return
    this.customPickerOpen = false
    this.setReminder(new Date(`${d}T${t}`))
  }

  async clearReminder(event: Event) {
    event.stopPropagation()
    if (this.pendingReminderDate || this.pendingReminderLocation) {
      this.pendingReminderDate = null
      this.pendingReminderRepeatRule = null
      this.pendingReminderLocation = null
      this.pendingAndroidLocationReminder = null
      this.showAndroidBackgroundLocationEducation = false
      this.androidBackgroundLocationMessage = ''
      this.unbindAndroidBackgroundLocationResume()
      this.closeReminderPicker()
      this.cd.detectChanges()
      return
    }
    if (this.isEditing && this.noteToEdit.id) {
      const existing = this.getDisplayedReminder()
      if (existing && (existing as any).id) await this.reminderService.delete((existing as any).id)
    } else {
      this.pendingReminderDate = null
      this.pendingReminderRepeatRule = null
      this.pendingReminderLocation = null
    }
    this.closeReminderPicker()
    this.cd.detectChanges()
  }

  private createTimePicker(dateInput: HTMLInputElement | null, timeInput: HTMLInputElement) {
    if (this.preferences.value.useTwentyFourHourTime) ensureTimepickerWheelPlugin()
    if (this.customTimePicker && this.customTimePickerInput === timeInput) {
      this.timePickerDateInput = dateInput || this.timePickerDateInput
      return
    }
    this.destroyTimePicker()
    this.timePickerDateInput = dateInput || undefined
    this.customTimePickerInput = timeInput
    timeInput.value = this.customTime || this.currentTimeValue()
    this.customTimePicker = new TimepickerUI(timeInput, {
      labels: uiTimepickerLabels(),
      clock: {
        type: this.preferences.value.useTwentyFourHourTime ? '24h' : '12h',
        currentTime: { time: new Date(), updateInput: true }
      },
      ui: {
        mode: this.preferences.value.useTwentyFourHourTime ? 'compact-wheel' : 'clock',
        editable: false
      },
      callbacks: {
        onOpen: () => {
        },
        onConfirm: (data: ConfirmEventData) => {
          this.zone.run(() => {
            const hour = String(data.hour || '00').padStart(2, '0')
            const minutes = String(data.minutes || '00').padStart(2, '0')
            const period = data.type ? ` ${data.type}` : ''
            this.customTime = `${hour}:${minutes}${period}`
            const dInp = this.timePickerDateInput
            if (dInp?.value || this.customDate) {
              setTimeout(() => this.confirmCustom(dInp || null, timeInput), 0)
            }
          })
        }
      }
    })
    this.customTimePicker.create()
  }

  private timePickerDateInput?: HTMLInputElement

  private destroyTimePicker() {
    this.customTimePicker?.destroy({ keepInputValue: true })
    this.customTimePicker = undefined
    this.customTimePickerInput = undefined
  }

  private toTwentyFourHourTime(value: string) {
    if (!value) return ''
    const time = value.trim().toUpperCase().replace(/\./g, '') // handle p.m. -> PM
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

  private currentTimeValue() {
    return new Date().toLocaleTimeString(uiLocale(), {
      hour: '2-digit',
      minute: '2-digit',
      hour12: this.preferences.value.useTwentyFourHourTime ? false : undefined
    })
  }

  inHours(n: number): Date { return new Date(Date.now() + n * 60 * 60 * 1000) }
  tomorrow(): Date { const d = new Date(); d.setDate(d.getDate() + 1); d.setHours(9, 0, 0, 0); return d }
  nextWeek(): Date { const d = new Date(); const daysUntilMonday = ((8 - d.getDay()) % 7) || 7; d.setDate(d.getDate() + daysUntilMonday); d.setHours(9, 0, 0, 0); return d }
  formatReminderDate(isoString: string): string {
    return new Date(isoString).toLocaleString(uiLocale(), {
      month: 'short',
      day: 'numeric',
      hour: this.preferences.value.useTwentyFourHourTime ? '2-digit' : 'numeric',
      minute: '2-digit',
      hour12: this.preferences.value.useTwentyFourHourTime ? false : undefined
    })
  }

  // ─── Location reminders ───────────────────────────────────────────────

  async openPlaceChooser() {
    this.placeDialogView = 'choose'
    this.editingSavedPlace = null
    this.resetLocationState()
    this.savedPlacesSearch = ''
    this.locationTrigger = 'arrive'
    await Promise.all([this.loadSavedPlaces(), this.loadCurrentLocation()])
  }

  backFromPlaceDialog() {
    if (this.addPlaceSaving) return
    if (this.showLocationMap) { this.closeLocationMap(); return }
    if (this.placeDialogView === 'add' && this.savedPlaceReturnView === 'manage') {
      this.cancelSavedPlace()
      return
    }
    if (this.placeDialogView !== 'choose') {
      this.openPlaceChooser()
      return
    }
    this.showReminderLocationDialog = false
    this.showReminderTypeDialog = true
  }

  async loadSavedPlaces() {
    this.savedPlacesLoading = true
    this.savedPlacesError = ''
    try {
      this.savedPlaces = await this.savedPlacesService.list()
    } catch {
      this.savedPlacesError = uiText('input.saved_places_could_not_load')
    } finally {
      this.savedPlacesLoading = false
      this.cd.detectChanges()
    }
  }

  visiblePlaceItems(): PlaceListItem[] {
    const q = this.savedPlacesSearch.trim().toLowerCase()
    const items: PlaceListItem[] = [...this.savedPlaces]
    if (!this.savedPlaces.some(place => place.placeType === 'home')) {
      items.push({ id: 'home-prompt', name: 'Home', address: 'Add your home address', placeType: 'home', prompt: true })
    }
    if (!this.savedPlaces.some(place => place.placeType === 'work')) {
      items.push({ id: 'work-prompt', name: 'Work', address: 'Add your work address', placeType: 'work', prompt: true })
    }
    if (!q) return items
    return items.filter(place =>
      ('prompt' in place ? uiText(place.name) : place.name).toLowerCase().includes(q) ||
      ('prompt' in place ? uiText(place.address || '') : (place.address || '')).toLowerCase().includes(q)
    )
  }

  visibleSavedPlaces() {
    const q = this.savedPlacesSearch.trim().toLowerCase()
    if (!q) return this.savedPlaces
    return this.savedPlaces.filter(place =>
      place.name.toLowerCase().includes(q) ||
      (place.address || '').toLowerCase().includes(q)
    )
  }

  placeIcon(placeType: SavedPlaceType) {
    switch (placeType) {
      case 'home': return 'home'
      case 'work': return 'business_center'
      case 'gym': return 'fitness_center'
      default: return 'location_on'
    }
  }

  placeDistanceLabel(place: PlaceListItem | ResolvedLocation) {
    if ('prompt' in place) return ''
    if (this.currentLocationLoading && !this.currentLocation) return '...'
    if (!this.currentLocation) return ''
    if (![this.currentLocation.latitude, this.currentLocation.longitude, place.latitude, place.longitude].every(Number.isFinite)) return ''
    const meters = this.distanceMeters(
      this.currentLocation.latitude,
      this.currentLocation.longitude,
      place.latitude,
      place.longitude
    )
    return this.formatDistance(meters)
  }

  openManagePlaces() {
    this.placeDialogView = 'manage'
    this.savedPlacesSearch = ''
    this.swipingPlaceId = null
  }

  openAddSavedPlace(seedType: SavedPlaceType = 'other') {
    this.savedPlaceReturnView = this.placeDialogView === 'manage' ? 'manage' : 'choose'
    this.editingSavedPlace = null
    this.savedPlacesError = ''
    this.placeDialogView = 'add'
    this.resetLocationState()
    this.locationTrigger = 'arrive'
    this.addPlaceType = seedType
    this.addPlaceName = seedType === 'other' ? '' : this.titleCase(seedType)
    this.addPlaceRadiusMeters = 100
  }

  openEditSavedPlace(place: LocationSavedPlace) {
    if (this.placeSwipeMoved) { this.placeSwipeMoved = false; return }
    if (this.swipingPlaceId === place.id) { this.swipingPlaceId = null; return }
    this.swipingPlaceId = null
    this.resetLocationState()
    this.editingSavedPlace = place
    this.savedPlaceReturnView = 'manage'
    this.savedPlacesError = ''
    this.placeDialogView = 'add'
    this.addPlaceName = place.name
    this.addPlaceType = place.placeType
    this.addPlaceRadiusMeters = place.radiusMeters
    this.locationTrigger = place.locationTrigger
    this.locationPhrase = place.address || ''
    this.resolvedLocation = {
      displayName: place.address,
      latitude: place.latitude,
      longitude: place.longitude,
      radiusMeters: place.radiusMeters,
      confidence: 'high',
      source: 'savedLocation'
    }
    this.locationState = 'resolved'
    this.locationMapPreview = place.mapPreviewUrl || ''
  }

  cancelSavedPlace() {
    if (this.addPlaceSaving) return
    this.editingSavedPlace = null
    this.savedPlacesError = ''
    this.resetLocationState()
    if (this.savedPlaceReturnView === 'manage') this.placeDialogView = 'manage'
    else this.clearLocation()
  }

  openSearchPlace(keepPhrase = false) {
    const phrase = this.locationPhrase
    this.placeDialogView = 'search'
    this.resetLocationState()
    if (keepPhrase) this.locationPhrase = phrase
    this.locationTrigger = 'arrive'
  }

  openLocationMap() {
    if (this.placeDialogView === 'choose') this.openSearchPlace()
    this.locationMapCenter = this.resolvedLocation || this.currentLocation || this.savedPlaces[0] || null
    this.locationMapError = ''
    this.locationMapRequest++
    this.showLocationMap = true
  }

  closeLocationMap() {
    this.locationMapRequest++
    this.showLocationMap = false
  }

  selectMapLocation(pin: LocationPin) {
    if (!Number.isFinite(pin.latitude) || Math.abs(pin.latitude) > 90 || !Number.isFinite(pin.longitude) || Math.abs(pin.longitude) > 180) return
    this.locationSearchRequest++
    this.resolving = false
    this.mapPinName = this.resolvedLocation?.source === 'mapPin' ? this.mapPinName : ''
    this.resolvedLocation = { ...pin, displayName: this.mapPinName.trim() || uiText('input.map_pin'), confidence: 'high', source: 'mapPin' }
    this.locationState = 'resolved'
    this.locationPhrase = ''
    this.addPlaceRadiusMeters = pin.radiusMeters
    this.closeLocationMap()
    void this.hydrateLocationMapPreview(this.resolvedLocation)
  }

  async locateLocationMap() {
    if (!this.showLocationMap || this.currentLocationLoading) return
    const request = this.locationMapRequest
    this.locationMapError = ''
    if (!await this.ensureAndroidForegroundLocationDisclosureForSearch(this.placeDialogView, true)) return
    if (!navigator.geolocation) { this.locationMapError = uiText('input.current_location_is_unavailable_you_can_still_choose_a_spot_on_th'); return }
    const found = await this.readCurrentLocation(true)
    if (!this.showLocationMap || request !== this.locationMapRequest) return
    if (found) this.locationMapCenter = this.currentLocation
    else this.locationMapError = uiText('input.could_not_get_your_location_check_location_access_or_choose_a_spo')
    this.cd.detectChanges()
  }

  async resolveLocation(view: PlaceDialogView = this.placeDialogView) {
    const phrase = this.locationPhrase.trim()
    if (!phrase) return
    const request = ++this.locationSearchRequest
    this.resolving = true
    this.locationState = 'idle'
    try {
      if (!await this.ensureAndroidForegroundLocationDisclosureForSearch(view)) return
      await this.loadCurrentLocation()
      const result = await this.keptPlugins.resolveLocation(phrase, this.savedPlaces, this.currentLocation)
      if (request !== this.locationSearchRequest || !this.showReminderLocationDialog) return
      if (!result) {
        this.permissionReason = 'Location search is not available in this version of the app.'
        this.locationState = 'permission'
        return
      }
      switch (result.status) {
        case 'resolved':
          this.resolvedLocation = result.location
          this.locationPhrase = result.location.displayName
          this.locationState = 'resolved'
          if (view === 'add' && !this.addPlaceName.trim()) {
            this.addPlaceName = this.suggestPlaceName(result.location.displayName)
          }
          this.hydrateLocationMapPreview(result.location)
          break
        case 'ambiguous':
          this.candidates = result.candidates
          this.locationState = 'ambiguous'
          break
        case 'notFound':
          this.locationState = 'notFound'
          break
        case 'needsLocationPermission':
          this.permissionReason = result.reason
          this.locationState = 'permission'
          break
      }
    } catch {
      if (request !== this.locationSearchRequest) return
      this.permissionReason = 'Place search could not complete. Try again or choose a spot on the map.'
      this.locationState = 'permission'
    } finally {
      if (request === this.locationSearchRequest) this.resolving = false
    }
  }

  selectCandidate(candidate: ResolvedLocation) {
    this.resolvedLocation = candidate
    this.locationPhrase = candidate.displayName
    this.locationState = 'resolved'
    if (this.placeDialogView === 'add' && !this.addPlaceName.trim()) {
      this.addPlaceName = this.suggestPlaceName(candidate.displayName)
    }
    this.hydrateLocationMapPreview(candidate)
  }

  resetLocationState() {
    this.locationSearchRequest++
    this.closeLocationMap()
    this.mapPinName = ''
    this.locationState = 'idle'
    this.locationPhrase = ''
    this.resolvedLocation = null
    this.locationMapPreview = ''
    this.candidates = []
    this.resolving = false
    this.permissionReason = ''
  }

  clearLocation() {
    this.editingSavedPlace = null
    this.resetLocationState()
    this.showReminderLocationDialog = false
  }

  async confirmSavedPlaceReminder(place: LocationSavedPlace) {
    await this.prepareLocationReminder({
      displayName: place.name || place.address || uiText('input.saved_place'),
      latitude: place.latitude,
      longitude: place.longitude,
      radiusMeters: place.radiusMeters,
      confidence: 'high',
      source: 'savedLocation'
    }, place.locationTrigger)
  }

  choosePlaceItem(place: PlaceListItem) {
    if ('prompt' in place) {
      this.openAddSavedPlace(place.placeType)
      return
    }
    this.confirmSavedPlaceReminder(place)
  }

  async confirmLocationReminder(location = this.resolvedLocation, trigger = this.locationTrigger) {
    if (!location) return
    if (location.source === 'mapPin') location = { ...location, displayName: this.mapPinName.trim() || uiText('input.map_pin') }
    await this.prepareLocationReminder(location, trigger)
  }

  private async prepareLocationReminder(location: ResolvedLocation, trigger: LocationTrigger) {
    const permissionReady = await this.ensureLocationReminderPermissionsOrEducate(location, trigger)
    if (!permissionReady) return
    this.setPendingLocationReminder(location, trigger)
  }

  private async ensureLocationReminderPermissionsOrEducate(location: ResolvedLocation, trigger: LocationTrigger) {
    const status = await this.reminderService.getAndroidLocationPermissionStatus()
    if (!status) return true

    let locationStatus = status
    if (!locationStatus.foregroundGranted) {
      this.pendingAndroidLocationReminder = { location, trigger }
      this.androidLocationEducationMode = 'foreground'
      this.androidBackgroundLocationMessage = ''
      this.showAndroidBackgroundLocationEducation = true
      this.cd.detectChanges()
      return false
    }

    if (!locationStatus.backgroundGranted) {
      this.pendingAndroidLocationReminder = { location, trigger }
      this.androidLocationEducationMode = 'background'
      this.androidBackgroundLocationMessage = ''
      this.showAndroidBackgroundLocationEducation = true
      this.bindAndroidBackgroundLocationResume()
      this.cd.detectChanges()
      return false
    }

    const notificationsOk = await this.reminderService.ensureAndroidGeofenceNotificationPermission()
    if (!notificationsOk) {
      this.permissionReason = 'Notification permission is needed so Kept can show location reminder alerts.'
      this.locationState = 'permission'
      return false
    }
    return true
  }

  private async ensureAndroidForegroundLocationDisclosureForSearch(view: PlaceDialogView, map = false) {
    const status = await this.reminderService.getAndroidLocationPermissionStatus()
    if (!status || status.foregroundGranted) return true
    this.pendingAndroidLocationSearch = { view, map }
    this.pendingAndroidLocationReminder = null
    this.androidLocationEducationMode = 'foreground'
    this.androidBackgroundLocationMessage = ''
    this.showAndroidBackgroundLocationEducation = true
    this.cd.detectChanges()
    return false
  }

  async continueAndroidLocationDisclosure() {
    if (this.androidLocationEducationMode === 'background') {
      await this.openAndroidBackgroundLocationSettings()
      return
    }

    const pendingReminder = this.pendingAndroidLocationReminder
    const pendingSearch = this.pendingAndroidLocationSearch
    if (!pendingReminder && !pendingSearch) return
    this.androidBackgroundLocationMessage = ''

    const status = await this.reminderService.requestAndroidForegroundLocationPermission()
    if (!status?.foregroundGranted) {
      this.androidBackgroundLocationMessage = uiText('input.location_permission_is_needed_to_create_location_reminders')
      this.cd.detectChanges()
      return
    }

    if (pendingSearch) {
      this.pendingAndroidLocationSearch = null
      this.showAndroidBackgroundLocationEducation = false
      this.androidBackgroundLocationMessage = ''
      if (pendingSearch.map) void this.locateLocationMap()
      else this.resolveLocation(pendingSearch.view)
      return
    }

    const pending = pendingReminder!
    if (!status.backgroundGranted) {
      this.androidLocationEducationMode = 'background'
      this.androidBackgroundLocationMessage = ''
      this.bindAndroidBackgroundLocationResume()
      this.cd.detectChanges()
      return
    }

    const notificationsOk = await this.reminderService.ensureAndroidGeofenceNotificationPermission()
    if (!notificationsOk) {
      this.androidBackgroundLocationMessage = uiText('input.notification_permission_is_needed_so_kept_can_show_this_reminder')
      this.cd.detectChanges()
      return
    }

    this.pendingAndroidLocationReminder = null
    this.showAndroidBackgroundLocationEducation = false
    this.androidBackgroundLocationMessage = ''
    this.unbindAndroidBackgroundLocationResume()
    this.setPendingLocationReminder(pending.location, pending.trigger)
  }

  async openAndroidBackgroundLocationSettings() {
    this.androidBackgroundLocationMessage = ''
    await this.reminderService.openAndroidBackgroundLocationSettings()
  }

  cancelAndroidBackgroundLocationEducation() {
    this.showAndroidBackgroundLocationEducation = false
    this.androidLocationEducationMode = 'background'
    this.androidBackgroundLocationMessage = ''
    this.pendingAndroidLocationReminder = null
    this.pendingAndroidLocationSearch = null
    this.unbindAndroidBackgroundLocationResume()
  }

  private bindAndroidBackgroundLocationResume() {
    if (this.androidBackgroundLocationResumeHandler || typeof document === 'undefined') return
    this.androidBackgroundLocationResumeHandler = () => {
      if (document.visibilityState === 'visible') this.resumePendingAndroidLocationReminder()
    }
    this.androidBackgroundLocationFocusHandler = () => this.resumePendingAndroidLocationReminder()
    document.addEventListener('visibilitychange', this.androidBackgroundLocationResumeHandler)
    window.addEventListener('focus', this.androidBackgroundLocationFocusHandler)
  }

  private unbindAndroidBackgroundLocationResume() {
    if (this.androidBackgroundLocationResumeHandler) {
      document.removeEventListener('visibilitychange', this.androidBackgroundLocationResumeHandler)
      this.androidBackgroundLocationResumeHandler = undefined
    }
    if (this.androidBackgroundLocationFocusHandler) {
      window.removeEventListener('focus', this.androidBackgroundLocationFocusHandler)
      this.androidBackgroundLocationFocusHandler = undefined
    }
  }

  private async resumePendingAndroidLocationReminder() {
    const pending = this.pendingAndroidLocationReminder
    if (!pending || this.androidBackgroundLocationResumeRunning) return
    this.androidBackgroundLocationResumeRunning = true
    try {
      const status = await this.reminderService.getAndroidLocationPermissionStatus()
      if (!status?.backgroundGranted) {
        this.androidBackgroundLocationMessage = uiText('input.permission_still_needed_choose_allow_all_the_time_to_enable_this_')
        this.showAndroidBackgroundLocationEducation = true
        this.cd.detectChanges()
        return
      }
      const notificationsOk = await this.reminderService.ensureAndroidGeofenceNotificationPermission()
      if (!notificationsOk) {
        this.androidBackgroundLocationMessage = uiText('input.notification_permission_is_needed_so_kept_can_show_this_reminder')
        this.showAndroidBackgroundLocationEducation = true
        this.cd.detectChanges()
        return
      }
      this.pendingAndroidLocationReminder = null
      this.showAndroidBackgroundLocationEducation = false
      this.androidBackgroundLocationMessage = ''
      this.unbindAndroidBackgroundLocationResume()
      this.setPendingLocationReminder(pending.location, pending.trigger)
    } finally {
      this.androidBackgroundLocationResumeRunning = false
    }
  }

  private setPendingLocationReminder(location: ResolvedLocation, trigger: LocationTrigger) {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone
    const pendingLocation = {
      locationName: location.displayName,
      latitude: location.latitude,
      longitude: location.longitude,
      radiusMeters: location.radiusMeters,
      locationTrigger: trigger,
      timezone: tz
    }

    this.pendingReminderDate = null
    this.pendingReminderLocation = pendingLocation
    this.clearLocation()
    this.showReminderLocationDialog = false
    this.cd.detectChanges()

    if (this.isEditing && this.noteToEdit.id) {
      const note = this.noteToEdit
      const noteId = this.noteToEdit.id
      const title = this.notePlainText(this.noteTitle?.nativeElement?.innerHTML || this.noteToEdit.noteTitle || '')
      const body = this.notePlainText(this.editorBodyHtml() || this.noteToEdit.noteBody || '')
      this.reminderService.create({
        noteId,
        locationName: pendingLocation.locationName,
        latitude: pendingLocation.latitude,
        longitude: pendingLocation.longitude,
        radiusMeters: pendingLocation.radiusMeters,
        locationTrigger: pendingLocation.locationTrigger,
        timezone: pendingLocation.timezone,
        title,
        body
      }).then(result => {
        if (result) {
          this.pendingReminderLocation = null
          this.reminderService.showArchivedReminderNotice(note)
          this.cd.detectChanges()
        } else {
          this.showReminderSaveError()
        }
      }).catch(() => this.showReminderSaveError())
    }
  }

  async saveSavedPlace() {
    const location = this.resolvedLocation
    if (!location || !this.addPlaceName.trim() || this.addPlaceSaving || this.resolving) return
    this.addPlaceSaving = true
    this.savedPlacesError = ''
    try {
      const payload = {
        name: this.addPlaceName.trim(),
        address: location.source === 'mapPin' ? `${location.latitude.toFixed(5)}, ${location.longitude.toFixed(5)}` : location.displayName,
        placeType: this.addPlaceType,
        latitude: location.latitude,
        longitude: location.longitude,
        radiusMeters: this.addPlaceRadiusMeters,
        locationTrigger: this.locationTrigger,
        mapPreviewUrl: this.locationMapPreview || null
      }
      if (this.editingSavedPlace) await this.savedPlacesService.update(this.editingSavedPlace.id, payload, this.editingSavedPlace.syncId)
      else await this.savedPlacesService.create(payload)
      await this.loadSavedPlaces()
      this.placeDialogView = this.savedPlaceReturnView
      this.editingSavedPlace = null
      this.resetLocationState()
    } catch {
      this.savedPlacesError = uiText('input.saved_place_could_not_be_saved')
    } finally {
      this.addPlaceSaving = false
      this.cd.detectChanges()
    }
  }

  placeSwipeStart(event: PointerEvent, place: LocationSavedPlace) {
    this.placeSwipeMoved = false
    this.placeSwipeStartPoint = { id: place.id, x: event.clientX, y: event.clientY }
  }

  placeSwipeMove(event: PointerEvent, place: LocationSavedPlace) {
    if (!this.placeSwipeStartPoint || this.placeSwipeStartPoint.id !== place.id) return
    const dx = event.clientX - this.placeSwipeStartPoint.x
    const dy = event.clientY - this.placeSwipeStartPoint.y
    if (Math.abs(dx) > 10 || Math.abs(dy) > 10) this.placeSwipeMoved = true
    if (Math.abs(dx) > 42 && Math.abs(dx) > Math.abs(dy) * 1.4) {
      this.swipingPlaceId = place.id
    }
  }

  async placeSwipeEnd(place: LocationSavedPlace) {
    if (!this.placeSwipeStartPoint || this.placeSwipeStartPoint.id !== place.id) return
    this.placeSwipeStartPoint = undefined
    if (this.swipingPlaceId !== place.id) this.swipingPlaceId = null
  }

  cancelPlaceSwipe() {
    this.placeSwipeStartPoint = undefined
    this.placeSwipeMoved = true
    this.swipingPlaceId = null
  }

  async deleteSavedPlace(place: LocationSavedPlace) {
    this.swipingPlaceId = null
    this.savedPlaces = this.savedPlaces.filter(item => item.id !== place.id)
    this.cd.detectChanges()
    try {
      await this.savedPlacesService.delete(place.id)
    } catch {
      this.savedPlacesError = uiText('input.saved_place_could_not_be_deleted')
      await this.loadSavedPlaces()
    }
  }

  toggleLocationTrigger() {
    this.locationTrigger = this.locationTrigger === 'arrive' ? 'leave' : 'arrive'
  }

  setAddPlaceType(type: SavedPlaceType) {
    this.addPlaceType = type
    if (!this.addPlaceName.trim() && type !== 'other') {
      this.addPlaceName = this.titleCase(type)
    }
  }

  private suggestPlaceName(displayName: string) {
    return displayName.split(/[,\u2022]/)[0]?.trim().slice(0, 80) || ''
  }

  private titleCase(value: string) {
    return value.charAt(0).toUpperCase() + value.slice(1)
  }

  private loadCurrentLocation() {
    if (this.currentLocation || typeof navigator === 'undefined' || !navigator.geolocation) {
      return Promise.resolve()
    }
    if (this.keptPlugins.isAndroid) {
      return this.reminderService.getAndroidLocationPermissionStatus().then(status => {
        if (!status?.foregroundGranted) return
        return this.readCurrentLocation()
      })
    }
    return this.readCurrentLocation()
  }

  private readCurrentLocation(precise = false) {
    this.currentLocationLoading = true
    return new Promise<boolean>(resolve => {
      navigator.geolocation.getCurrentPosition(
        position => {
          this.currentLocation = {
            latitude: position.coords.latitude,
            longitude: position.coords.longitude
          }
          this.currentLocationLoading = false
          this.cd.detectChanges()
          resolve(true)
        },
        () => {
          this.currentLocationLoading = false
          this.cd.detectChanges()
          resolve(false)
        },
        { enableHighAccuracy: precise, maximumAge: precise ? 0 : 5 * 60 * 1000, timeout: precise ? 10000 : 4000 }
      )
    })
  }

  private distanceMeters(fromLat: number, fromLng: number, toLat: number, toLng: number) {
    const toRad = (value: number) => value * Math.PI / 180
    const earthRadiusMeters = 6371000
    const dLat = toRad(toLat - fromLat)
    const dLng = toRad(toLng - fromLng)
    const lat1 = toRad(fromLat)
    const lat2 = toRad(toLat)
    const a = Math.sin(dLat / 2) ** 2 +
      Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLng / 2) ** 2
    return earthRadiusMeters * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a))
  }

  private formatDistance(meters: number) {
    if (meters < 1000) return `${Math.max(1, Math.round(meters))} m`
    const km = meters / 1000
    return `${km < 10 ? Number(km.toFixed(1)) : Math.round(km)} km`
  }

  private async hydrateLocationMapPreview(location: ResolvedLocation) {
    if (this.showLocationMap) { this.locationMapCenter = location; return }
    try {
      const preview = await this.keptPlugins.locationMapPreview(location) || ''
      if (this.resolvedLocation === location) this.locationMapPreview = preview
    } catch {
      this.locationMapPreview = ''
    } finally {
      this.cd.detectChanges()
    }
  }

  private showReminderSaveError() {
    try {
      Snackbar.show({ pos: 'bottom-left', text: uiText('input.reminder_couldn_t_be_saved'), duration: 3500 })
    } catch {}
  }

  private showNoteSaveError() {
    try {
      Snackbar.show({ pos: 'bottom-left', text: uiText('input.note_couldn_t_be_saved'), duration: 3500 })
    } catch {}
  }
}
