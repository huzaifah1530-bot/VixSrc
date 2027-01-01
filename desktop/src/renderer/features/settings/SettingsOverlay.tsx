// Android only: the Settings window drawn inside the main window. On desktop Settings is its own 760 × 620 window
// over the main one; here the same SettingsWindow sits in a 760 × 620 panel over the dimmed main window (the whole
// window when it is too small for that). The main window behind is inert while it is open, so nothing behind can be
// focused, clicked or scrolled, and keys don't reach its shortcuts or the player, as they wouldn't with a second
// window in front. Escape, the close button and Back close it, and focus goes back to where it was.
import { useEffect, useRef } from 'react'
import { cx } from '@/lib/format'
import { pushTopLayer } from '@/lib/topLayer'
import { SettingsWindow } from './SettingsWindow'
import { finishClosingSettings, useSettingsOverlay } from './overlayState'

// Its own stylesheet, loaded only where the overlay can open, so Electron's styles stay exactly as they are.
if (window.vela?.platform === 'android') void import('@/styles/android-settings.css')

/** A dialog drawn over Settings (a confirmation) and not under the inert main window. */
const sheetOnTop = () => [...document.querySelectorAll('.sheet-backdrop')].find(el => !el.closest('[inert]')) as HTMLElement | undefined

const focusable = (root: HTMLElement) => [...root.querySelectorAll<HTMLElement>(
  'button:not(:disabled), [href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])'
)].filter(el => el.getClientRects().length > 0)

export function SettingsOverlay() {
  const phase = useSettingsOverlay(s => s.phase)
  if (phase === 'closed') return null
  return <Overlay closing={phase === 'closing'} />
}

function Overlay({ closing }: { closing: boolean }) {
  const panel = useRef<HTMLDivElement>(null)
  // Focus moves into the panel, as it moves to a window that opens, and returns when it closes.
  useEffect(() => {
    const before = document.activeElement instanceof HTMLElement ? document.activeElement : null
    panel.current?.focus({ preventScroll: true })
    // Back closes a confirmation over Settings first (the way Escape does), then Settings.
    const off = pushTopLayer(() => {
      const sheet = sheetOnTop()
      if (sheet) sheet.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
      else window.vela.window.close()
    })
    return () => {
      off()
      if (before?.isConnected) before.focus({ preventScroll: true })
    }
  }, [])
  // With animations off (Reduce animations, or none in the stylesheet) there is no exit to wait for.
  useEffect(() => {
    if (closing && panel.current && getComputedStyle(panel.current).animationName === 'none') finishClosingSettings()
  }, [closing])

  const onKeyDown = (e: React.KeyboardEvent) => {
    // Settings' own controls have had the key; the main window's shortcuts and the player never see it.
    e.stopPropagation()
    if (e.key === 'Tab' && panel.current) {
      // Focus stays inside, wrapping at either end.
      const items = focusable(panel.current)
      if (!items.length) { e.preventDefault(); return }
      const first = items[0], last = items[items.length - 1]
      const at = document.activeElement
      if (e.shiftKey && (at === first || at === panel.current)) { e.preventDefault(); last.focus() }
      else if (!e.shiftKey && at === last) { e.preventDefault(); first.focus() }
      return
    }
    // Escape closes Settings, unless a field or a dialog is taking it (as in the Settings window).
    if (e.defaultPrevented || sheetOnTop()) return
    if (e.key === 'Escape' || (e.ctrlKey && e.key.toLowerCase() === 'w')) { e.preventDefault(); window.vela.window.close() }
  }

  return (
    <div className={cx('settings-overlay', closing && 'is-closing')} onKeyDown={onKeyDown}
      onMouseDown={e => { if (e.target === e.currentTarget && !closing) window.vela.window.close() }}>
      <div ref={panel} className="settings-overlay-panel" role="dialog" aria-modal="true" aria-label="Settings" tabIndex={-1}
        onAnimationEnd={e => { if (e.target === e.currentTarget && e.animationName === 'settings-out') finishClosingSettings() }}>
        <SettingsWindow embedded />
      </div>
    </div>
  )
}
