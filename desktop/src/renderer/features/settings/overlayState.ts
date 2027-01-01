// Settings inside the main window, for Android (PLAN-android.md, Part 1: "window.openSettings, showMainWindow").
// On desktop Settings is a window of its own and this stays 'closed' for good. Android has one document, so
// window.vela.window.openSettings() (android/host/settings.ts) opens SettingsOverlay over the main window instead.
// Kept free of window.vela and React so the host can import it before the renderer starts.
import { create } from 'zustand'

/** 'closing' while the panel plays its exit, so the main window stays inert until it has gone. */
type Phase = 'closed' | 'open' | 'closing'
export const useSettingsOverlay = create<{ phase: Phase }>(() => ({ phase: 'closed' }))

/** Opens Settings. Already open: nothing changes, as focusing the open window does on desktop. */
export function openSettingsOverlay(): void {
  if (useSettingsOverlay.getState().phase !== 'open') useSettingsOverlay.setState({ phase: 'open' })
}

/** Starts closing Settings. False when it wasn't open, so a caller can let the next thing handle the request. */
export function closeSettingsOverlay(): boolean {
  const { phase } = useSettingsOverlay.getState()
  if (phase === 'closed') return false
  if (phase === 'open') useSettingsOverlay.setState({ phase: 'closing' })
  return true
}

/** The exit has played: take the panel away. */
export function finishClosingSettings(): void {
  if (useSettingsOverlay.getState().phase === 'closing') useSettingsOverlay.setState({ phase: 'closed' })
}
