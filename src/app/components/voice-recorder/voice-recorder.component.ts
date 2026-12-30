import { ChangeDetectionStrategy, ChangeDetectorRef, Component, EventEmitter, Input, OnDestroy, Output } from '@angular/core';
import { VOICE_NOTE_LIMIT_MS, VOICE_NOTE_WARNING_MS, type VoiceSession } from '../../services/voice-notes.service';
import { playbackTime } from '../../utils/attachments';

// The panel shown in place of the editor's toolbar while recording (#236).
@Component({
  selector: 'app-voice-recorder',
  templateUrl: './voice-recorder.component.html',
  styleUrls: ['./voice-recorder.component.scss'],
  changeDetection: ChangeDetectionStrategy.OnPush,
  standalone: false
})
export class VoiceRecorderComponent implements OnDestroy {
  readonly bars = Array.from({ length: 48 }, (_, index) => index);
  readonly limitLabel = playbackTime(VOICE_NOTE_LIMIT_MS / 1000);
  private _session!: VoiceSession;
  private destroyed = false;

  @Input() set session(session: VoiceSession) {
    this._session = session;
    session.changed = () => { if (!this.destroyed) this.cd.detectChanges(); };
  }
  get session() { return this._session; }
  @Output() stopped = new EventEmitter<void>();
  @Output() discarded = new EventEmitter<void>();
  @Output() pauseToggled = new EventEmitter<void>();

  constructor(private cd: ChangeDetectorRef) {}

  get timeLabel() { return playbackTime(this.session.durationMs / 1000); }
  get minutesLeft() {
    const left = VOICE_NOTE_LIMIT_MS - this.session.durationMs;
    return left <= VOICE_NOTE_WARNING_MS ? Math.max(1, Math.ceil(left / 60_000)) : 0;
  }
  get status() {
    return this.session.state === 'saving' ? 'voice.saving' : this.session.state === 'paused' ? 'voice.paused' : 'voice.recording';
  }
  get transcriptionNote() {
    switch (this.session.transcription) {
      case 'unavailable': return 'voice.transcription_unavailable';
      case 'downloadable': return 'voice.transcription_getting_ready';
      case 'stopped': return 'voice.transcription_stopped';
      default: return '';
    }
  }

  // New levels come in at the end; until there are enough, the rest are flat.
  level(bar: number) { return this.session.levels[this.session.levels.length - this.bars.length + bar] ?? -1; }
  height(bar: number) { return 10 + Math.max(0, this.level(bar)) * 90; }

  ngOnDestroy() { this.destroyed = true; }
}
