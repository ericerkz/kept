// Checklist controls act as the finger lifts, so a tap answers at once. A
// scroll that starts on one of them also ends with the finger lifting there,
// so a touch only counts as a tap if it stayed close to where it began.
const TAP_SLOP_PX = 10;
let touchStart: { id: number; x: number; y: number } | null = null;

type TouchPoint = Pick<Touch, 'identifier' | 'clientX' | 'clientY'>;
type TouchLike = { touches?: ArrayLike<TouchPoint>; changedTouches?: ArrayLike<TouchPoint> };

export function beginTouchTap(event: TouchLike) {
  const touch = event.changedTouches?.[0];
  touchStart = touch && (event.touches?.length ?? 1) === 1 ? { id: touch.identifier, x: touch.clientX, y: touch.clientY } : null;
}

export function endedAsTap(event: TouchLike) {
  const start = touchStart;
  touchStart = null;
  const touch = start && Array.from(event.changedTouches || []).find(point => point.identifier === start.id);
  return !!touch && Math.hypot(touch.clientX - start.x, touch.clientY - start.y) <= TAP_SLOP_PX;
}
