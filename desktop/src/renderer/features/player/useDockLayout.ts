// Keeps the player laid exactly over the details page's picture slot while
// it's docked (and reports how much of the slot is visible, so the player can
// drop into the corner when the slot scrolls away). The player stays one
// element, so playback is never interrupted by the move.
import { useLayoutEffect, useRef, type RefObject } from 'react'

/** The slot's corner radius (--r-lg). */
const RADIUS = 12

export function useDockLayout(root: RefObject<HTMLElement | null>, slot: HTMLElement | null, active: boolean, onVisible: (ratio: number) => void) {
  const report = useRef(onVisible)
  report.current = onVisible

  useLayoutEffect(() => {
    const el = root.current
    if (!active || !el || !slot) return
    const area = slot.closest<HTMLElement>('.content')
    // The toolbar covers the top of the page area by the page's scroll padding.
    const inset = area ? parseFloat(getComputedStyle(area).scrollPaddingTop) || 0 : 0
    let frame = 0
    const apply = () => {
      frame = 0
      const r = slot.getBoundingClientRect()
      const c = area?.getBoundingClientRect()
      el.style.setProperty('--dock-x', `${r.left}px`)
      el.style.setProperty('--dock-y', `${r.top}px`)
      el.style.setProperty('--dock-w', `${r.width}px`)
      el.style.setProperty('--dock-h', `${r.height}px`)
      // The page scrolls under the toolbar; the picture must not draw over it.
      let visible = 1
      let clip = 'none'
      if (c && r.height > 0) {
        const top = Math.max(0, c.top + inset - r.top), bottom = Math.max(0, r.bottom - c.bottom)
        const left = Math.max(0, c.left - r.left), right = Math.max(0, r.right - c.right)
        visible = Math.max(0, r.height - top - bottom) / r.height
        if (top || bottom || left || right) clip = `inset(${top}px ${right}px ${bottom}px ${left}px round ${RADIUS}px)`
      }
      el.style.setProperty('--dock-clip', clip)
      if (r.height > 0) report.current(visible)
    }
    const schedule = () => { if (!frame) frame = requestAnimationFrame(apply) }
    apply()
    const observer = new ResizeObserver(apply)
    observer.observe(slot)
    if (area) observer.observe(area)
    // Synchronous on scroll: the picture follows the page in the same frame.
    area?.addEventListener('scroll', apply, { passive: true })
    window.addEventListener('resize', schedule)
    return () => {
      cancelAnimationFrame(frame)
      observer.disconnect()
      area?.removeEventListener('scroll', apply)
      window.removeEventListener('resize', schedule)
    }
  }, [root, slot, active])
}
