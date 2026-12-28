export interface SelectionBarPlacement {
  selectionTop: number;
  selectionBottom: number;
  barHeight: number;
  /** The part of the window that's visible, above any keyboard. */
  viewTop: number;
  viewBottom: number;
  /** The text was selected by touch or pen. */
  touch: boolean;
}

const GAP = 8;
// Android's and iPadOS's Cut/Copy menu, with the space around it.
const SYSTEM_MENU = 72;
// The handles hang below the selected text.
const HANDLES = 40;

/**
 * Where the formatting bar goes: above the selected text with a mouse. After a
 * touch selection the system's Cut/Copy menu is there, so it goes below (#270).
 */
export function selectionBarTop({ selectionTop, selectionBottom, barHeight, viewTop, viewBottom, touch }: SelectionBarPlacement): number {
  const highest = viewTop + GAP, lowest = Math.max(highest, viewBottom - barHeight - GAP);
  const above = selectionTop - barHeight - GAP;
  let choices = [above, selectionBottom + GAP];
  if (touch) choices = selectionTop - viewTop >= SYSTEM_MENU
    ? [selectionBottom + HANDLES, above - SYSTEM_MENU]
    // Without room above the text, the system's menu is below it.
    : [above, selectionBottom + HANDLES + SYSTEM_MENU];
  const fits = choices.find(choice => choice >= highest && choice <= lowest);
  // A selection that fills the screen leaves no free space: keep the bar in view.
  return fits ?? (touch ? lowest : Math.max(highest, Math.min(lowest, choices[1])));
}
