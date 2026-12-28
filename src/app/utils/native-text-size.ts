import { Capacitor, registerPlugin } from '@capacitor/core';

// The phone apps' widgets can follow the note text size set in Kept (#260).
// Builds without the plugin keep the size chosen for each widget.
interface KeptDisplayPlugin { setNoteTextSize(options: { size: string }): Promise<void>; }
const KeptDisplay = registerPlugin<KeptDisplayPlugin>('KeptDisplay');

export function shareNoteTextSize(size: string) {
  if (Capacitor.isNativePlatform()) KeptDisplay.setNoteTextSize({ size }).catch(() => {});
}
