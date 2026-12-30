import { ChangeDetectionStrategy, ChangeDetectorRef, Component, EventEmitter, HostListener, ElementRef, Input, NgZone, OnDestroy, Output } from '@angular/core';
import { audioAttachmentType, playbackTime, voiceNoteSeconds } from '../../utils/attachments';
import { uiText } from '../../i18n/messages';

declare var Snackbar: any;

// Plays an audio attachment in a note or on its card (#236). The file is only
// read when it's first played: it may have to be downloaded, or decrypted.
@Component({
  selector: 'app-audio-player',
  templateUrl: './audio-player.component.html',
  styleUrls: ['./audio-player.component.scss'],
  changeDetection: ChangeDetectionStrategy.OnPush,
  standalone: false
})
export class AudioPlayerComponent implements OnDestroy {
  // Starting one recording pauses the one that was playing.
  private static current?: AudioPlayerComponent;

  @Input() filename = '';
  @Input() sizeLabel = '';
  @Input() load!: () => Promise<Blob>;
  @Input() compact = false;
  @Input() removable = false;
  @Output() download = new EventEmitter<Event>();
  @Output() remove = new EventEmitter<Event>();

  playing = false;
  loading = false;
  menuOpen = false;
  position = 0;
  private measured = 0;
  private audio?: HTMLAudioElement;
  private url = '';
  private destroyed = false;

  constructor(private cd: ChangeDetectorRef, private zone: NgZone, private host: ElementRef<HTMLElement>) {}

  // Recordings made in Kept show their length; other files show their name.
  get isRecording() { return voiceNoteSeconds(this.filename) > 0; }
  get duration() { return this.measured || voiceNoteSeconds(this.filename); }
  get progress() { return this.duration ? Math.min(100, this.position / this.duration * 100) : 0; }
  // The handle moves a second at a time, and so does the line behind it.
  get seekProgress() { return this.duration ? Math.min(1, Math.round(this.position) / this.duration) : 0; }
  get elapsedLabel() { return playbackTime(this.position); }
  get durationLabel() { return this.duration ? playbackTime(this.duration) : this.sizeLabel; }
  get timeLabel() {
    if (!this.duration) return this.sizeLabel;
    if (this.compact) return this.playing || this.position ? this.elapsedLabel : this.durationLabel;
    return `${this.elapsedLabel} / ${this.durationLabel}`;
  }

  async toggle(event: Event) {
    event.preventDefault();
    event.stopPropagation();
    if (this.loading) return;
    if (this.playing) { this.audio?.pause(); return; }
    const audio = this.audio ||= this.createAudio();
    // iOS only lets a tap start sound, and reading the file can outlast the
    // tap. Loading the element now keeps the permission for later.
    if (!this.url) audio.load();
    try {
      if (!this.url) {
        this.loading = true;
        const blob = await this.load();
        if (this.destroyed) return;
        this.url = URL.createObjectURL(blob.slice(0, blob.size, audioAttachmentType(this.filename)));
        audio.src = this.url;
        if (this.position) audio.currentTime = this.position;
      }
      if (AudioPlayerComponent.current !== this) AudioPlayerComponent.current?.audio?.pause();
      AudioPlayerComponent.current = this;
      await audio.play();
    } catch (error: any) {
      // Paused or closed before it started, or iOS wants a second tap.
      if (this.destroyed || error?.name === 'AbortError' || error?.name === 'NotAllowedError') return;
      console.warn('Could not play the recording', error);
      const unsupported = error?.name === 'NotSupportedError';
      this.message(unsupported ? 'voice.format_not_playable' : 'voice.could_not_play');
      this.reset();
    } finally {
      this.loading = false;
      if (!this.destroyed) this.cd.detectChanges();
    }
  }

  seek(event: Event) {
    this.position = Number((event.target as HTMLInputElement).value);
    if (this.audio && this.url) this.audio.currentTime = this.position;
  }

  toggleMenu(event: Event) {
    event.stopPropagation();
    this.menuOpen = !this.menuOpen;
  }

  choose(action: EventEmitter<Event>, event: Event) {
    this.menuOpen = false;
    action.emit(event);
  }

  @HostListener('document:pointerdown', ['$event'])
  @HostListener('document:keydown.escape', ['$event'])
  closeMenu(event: Event) {
    if (!this.menuOpen || (event.type !== 'keydown' && this.host.nativeElement.contains(event.target as Node))) return;
    this.menuOpen = false;
    this.cd.markForCheck();
  }

  ngOnDestroy() {
    this.destroyed = true;
    this.reset();
  }

  private createAudio() {
    const audio = new Audio();
    // Playback reports its position several times a second. Update only this
    // player for it, not the whole notes list.
    this.zone.runOutsideAngular(() => {
      const update = () => {
        if (this.destroyed) return;
        this.playing = !audio.paused && !audio.ended;
        if (Number.isFinite(audio.duration) && audio.duration > 0) this.measured = audio.duration;
        this.position = audio.ended ? 0 : audio.currentTime;
        this.cd.detectChanges();
      };
      for (const type of ['play', 'pause', 'ended', 'timeupdate', 'loadedmetadata', 'durationchange'] as const) audio.addEventListener(type, update);
    });
    return audio;
  }

  private reset() {
    if (AudioPlayerComponent.current === this) AudioPlayerComponent.current = undefined;
    const audio = this.audio;
    this.audio = undefined;
    this.playing = false;
    audio?.pause();
    audio?.removeAttribute('src');
    if (this.url) URL.revokeObjectURL(this.url);
    this.url = '';
  }

  private message(key: string) {
    try { Snackbar.show({ pos: 'bottom-left', text: uiText(key), duration: 3600 }); } catch {}
  }
}
