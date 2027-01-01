// The desktop renderer's pointer handling on a touch screen (DESIGN.md, Android; PLAN-android.md Part 3).
//
// Chromium on Android follows every tap with compatibility mouse events (mouseover, mousemove, mousedown, mouseup,
// click), and a long press with a mousemove and a contextmenu event at the finger. Two of those mean something else
// on a touch screen than they do with a mouse:
//
// - Hover. mouseover from a finger isn't a pointer resting on something. Left alone, a tap starts a poster's 0.6 s
//   preview timer, a long press opens the preview on top of the context menu, and a tap on the banner or a toast
//   "holds" it until the next tap somewhere else (there is no mouseout to let go). mouseover and mouseout that come
//   from touch are stopped before React sees them, so onMouseEnter/onMouseLeave only ever mean a mouse. A mouse or
//   trackpad on the tablet still hovers.
// - The context menu. A long press already arrives as `contextmenu`, which the posters, download rows and offline
//   episodes answer with the same menu as a right-click (showContextMenu). Anywhere else, Electron shows no menu;
//   here the WebView would offer its own (save image, select), so the event is cancelled there as well, except on
//   fields and text the viewer can select, where Android's own selection and paste are what a finger expects.
//   Chromium gives the long-press haptic itself only when it shows a native menu or starts a selection, so a menu
//   from the page doesn't buzz twice.

/** A mouse event Chromium made from a touch, not from a mouse. */
let lastTouch = 0
const fromTouch = (e: MouseEvent) =>
  (e as MouseEvent & { sourceCapabilities?: { firesTouchEvents?: boolean } }).sourceCapabilities?.firesTouchEvents === true
  || performance.now() - lastTouch < 800

/** Text a long press may select: fields, and anything the stylesheets mark selectable (descriptions, codes). */
function selectable(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false
  if (target.closest('input, textarea, [contenteditable]:not([contenteditable="false"])')) return true
  return getComputedStyle(target).userSelect === 'text'
}

export function installTouch(): void {
  window.addEventListener('pointerdown', e => { if (e.pointerType === 'touch') lastTouch = performance.now() }, { capture: true, passive: true })
  window.addEventListener('pointerup', e => { if (e.pointerType === 'touch') lastTouch = performance.now() }, { capture: true, passive: true })
  for (const type of ['mouseover', 'mouseout'] as const) {
    window.addEventListener(type, e => { if (fromTouch(e)) e.stopImmediatePropagation() }, { capture: true })
  }
  // Bubble phase, after React's root listener: a component that showed its own menu has cancelled it already.
  window.addEventListener('contextmenu', e => {
    if (!e.defaultPrevented && !selectable(e.target)) e.preventDefault()
  })
}
