// Settings in the one Android document (PLAN-android.md, Part 1: "window.openSettings, showMainWindow").
//
// Desktop opens Settings as a second window and the renderer closes it with window.close(). Android has one window,
// so Settings opens as an overlay over the main window (desktop/src/renderer/features/settings/SettingsOverlay.tsx)
// and the same three calls drive it:
//   window.openSettings  opens the overlay (already open: nothing changes, as desktop focuses the open window).
//   window.close         closes the overlay; with none open there is no window to close, so nothing happens.
//   showMainWindow       brings the main window to the front, which here means closing Settings over it. Callers
//                        want the main window seen: a play command from the phone, a fresh copy offered by the
//                        phone, and Settings › Devices › Connect an iPhone, whose pairing code shows in the main window.
import { closeSettingsOverlay, openSettingsOverlay } from '@/features/settings/overlayState'
import type { AndroidHost } from './index'

export function createSettingsHost(): { window: Pick<AndroidHost['window'], 'openSettings' | 'close'>; showMainWindow: AndroidHost['showMainWindow'] } {
  return {
    window: {
      openSettings: () => openSettingsOverlay(),
      close: () => { closeSettingsOverlay() },
    },
    showMainWindow: () => { closeSettingsOverlay() },
  }
}
