// Desktop drag-to-select: press on empty space and drag a box across notes to
// select every note it touches. Shift, Cmd or Ctrl adds to the selection;
// Escape during the drag puts the previous selection back. Callers decide
// where a drag may start (never on a note, which drags to reorder).
export interface NoteMarqueeHost {
  canStart(target: Element): boolean
  selected(): number[]
  select(ids: number[]): void
  // A press and release on empty space without dragging.
  clicked(): void
}

const START_DISTANCE = 5
const EDGE = 48
const MAX_SCROLL_SPEED = 20

export class NoteMarquee {
  private origin?: { x: number, y: number } // page coordinates
  private pointer = { x: 0, y: 0 } // client coordinates
  private before: number[] = []
  private additive = false
  private active = false
  private box?: HTMLDivElement
  private cards: { id: number, el: Element }[] = []
  private scrollFrame?: number
  private userSelect = ''

  constructor(private host: NoteMarqueeHost) {}

  begin(event: MouseEvent) {
    if (this.origin || event.button !== 0 || !(event.target instanceof Element) || !this.host.canStart(event.target)) return
    this.origin = { x: event.clientX + window.scrollX, y: event.clientY + window.scrollY }
    this.pointer = { x: event.clientX, y: event.clientY }
    this.additive = event.shiftKey || event.metaKey || event.ctrlKey
    this.before = this.host.selected()
    this.active = false
    window.addEventListener('mousemove', this.move, true)
    window.addEventListener('mouseup', this.end, true)
    window.addEventListener('keydown', this.key, true)
  }

  stop() {
    this.finish()
  }

  private move = (event: MouseEvent) => {
    if (!this.origin) return
    this.pointer = { x: event.clientX, y: event.clientY }
    if (!this.active) {
      const dx = event.clientX + window.scrollX - this.origin.x
      const dy = event.clientY + window.scrollY - this.origin.y
      if (Math.hypot(dx, dy) < START_DISTANCE) return
      this.activate()
    }
    event.preventDefault()
    this.update()
    this.autoScroll()
  }

  private activate() {
    this.active = true
    this.cards = Array.from(document.querySelectorAll('app-notes [data-note-id]'))
      .map(el => ({ id: Number(el.getAttribute('data-note-id')), el }))
      .filter(card => Number.isFinite(card.id))
    this.userSelect = document.body.style.userSelect
    document.body.style.userSelect = 'none'
    window.getSelection()?.removeAllRanges()
    const box = document.createElement('div')
    box.className = 'note-marquee'
    box.setAttribute('aria-hidden', 'true')
    Object.assign(box.style, {
      position: 'absolute', zIndex: '1000', pointerEvents: 'none', borderRadius: '2px',
      // Kept's accent yellow, as on its buttons and links.
      border: '1px solid #fbbc04', background: 'rgba(251, 188, 4, 0.14)'
    })
    document.body.append(box)
    this.box = box
  }

  private update() {
    if (!this.origin || !this.box) return
    const x = this.pointer.x + window.scrollX
    const y = this.pointer.y + window.scrollY
    const left = Math.min(x, this.origin.x)
    const top = Math.min(y, this.origin.y)
    const width = Math.abs(x - this.origin.x)
    const height = Math.abs(y - this.origin.y)
    Object.assign(this.box.style, { left: `${left}px`, top: `${top}px`, width: `${width}px`, height: `${height}px` })
    const area = { left: left - window.scrollX, top: top - window.scrollY, right: left - window.scrollX + width, bottom: top - window.scrollY + height }
    const touched = this.cards.filter(({ el }) => {
      const rect = el.getBoundingClientRect()
      return rect.width > 0 && rect.left < area.right && rect.right > area.left && rect.top < area.bottom && rect.bottom > area.top
    }).map(card => card.id)
    const ids = this.additive ? [...new Set([...this.before, ...touched])] : touched
    const current = this.host.selected()
    if (ids.length !== current.length || ids.some(id => !current.includes(id))) this.host.select(ids)
  }

  // Dragging near the top or bottom of the window scrolls it, so long lists work.
  private autoScroll() {
    if (this.scrollFrame !== undefined) return
    const step = () => {
      this.scrollFrame = undefined
      if (!this.active) return
      const y = this.pointer.y
      const speed = y < EDGE ? -Math.ceil((EDGE - y) / EDGE * MAX_SCROLL_SPEED)
        : y > window.innerHeight - EDGE ? Math.ceil((y - (window.innerHeight - EDGE)) / EDGE * MAX_SCROLL_SPEED) : 0
      if (!speed) return
      window.scrollBy(0, speed)
      this.update()
      this.scrollFrame = requestAnimationFrame(step)
    }
    this.scrollFrame = requestAnimationFrame(step)
  }

  private end = () => {
    const clickedWithoutDrag = !!this.origin && !this.active && !this.additive
    this.finish()
    if (clickedWithoutDrag) this.host.clicked()
  }

  private key = (event: KeyboardEvent) => {
    if (event.key !== 'Escape' || !this.origin) return
    // Escape cancels the drag only; it must not also clear the selection.
    event.preventDefault()
    event.stopImmediatePropagation()
    if (this.active) this.host.select(this.before)
    this.finish()
  }

  private finish() {
    window.removeEventListener('mousemove', this.move, true)
    window.removeEventListener('mouseup', this.end, true)
    window.removeEventListener('keydown', this.key, true)
    if (this.scrollFrame !== undefined) cancelAnimationFrame(this.scrollFrame)
    this.scrollFrame = undefined
    if (this.active) document.body.style.userSelect = this.userSelect
    this.box?.remove()
    this.box = undefined
    this.origin = undefined
    this.active = false
    this.cards = []
  }
}
