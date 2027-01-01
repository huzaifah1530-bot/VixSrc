// The Vela account on Android: desktop/src/main/account.ts itself, unchanged, behind window.vela.account.
//
// What that module needs and gets here:
// - The session file. account.ts keeps it in userData/cloud-account.bin through safeStorage and node:fs. The electron
//   shim's safeStorage passes the bytes through and the fs shim keeps /vela/userData in VelaSecure, encrypted with an
//   Android Keystore key (host/shims/fs.ts), so the file is encrypted once, at rest, and survives restarts. Signing
//   out, or a 401 on a signed-in call, deletes it there too.
// - fetch. build/nodeShims.ts gives account.ts host/native/http.ts's nativeFetch, so requests go through VelaHttp with
//   the JSON body and headers as written, and `AbortSignal.timeout(15_000)` cancels the native call. A request that
//   never gets an answer rejects, and account.ts turns that into its usual 503 "unavailable".
//
// Two things differ from desktop, both here rather than in shared code:
// - The device name. The Account pane sends "Vela on Windows" when signing in (SettingsWindow.tsx). The account server
//   shows that name in every signed-in device list, so on a phone it would be wrong. Signing in from here replaces it
//   with "Vela on <the phone's name>" (what the owner called it in Settings, else the model), in desktop's style. The
//   iPhone app sends UIDevice.current.name for the same field.
// - Coming back to the front. The renderer's cloud sync (lib/cloudSync.ts) syncs on window focus and polls every
//   minute only while the page is visible and focused, so polling already stops when Android puts the app in the
//   background (the WebView's page turns hidden). What Android doesn't promise is a window focus event on return.
//   The iPhone app syncs as soon as it is active again and shows the status pill while it does
//   (VixScrApp.swift, scenePhase .active: `syncNow(visible: true)`), so this asks for the same sync, the way the
//   Refresh command does, each time the page turns visible after being hidden.
import { accountCall, accountStatus } from '../../desktop/src/main/account'
import { requestSync } from '@/lib/syncStatus'
import { deviceInfoSync } from './native/device'
import type { AndroidHost } from './index'
/** The account server keeps a device name only up to this length, and calls the device "Vela device" otherwise. */
const NAME_LIMIT = 64
/** The calls that make a session and take a `deviceName` (desktop's routes: register, login, recover). */
const SIGN_IN = new Set(['register', 'login', 'recover'])
/** "Vela on Pixel 8": the phone's name in the style of desktop's "Vela on Windows", cut to fit the server's limit. */
export function androidDeviceName(phone = deviceInfoSync().deviceName): string {
  const name = phone.replace(/\s+/g, ' ').trim() || 'Android device'
  const full = `Vela on ${name}`
  if (full.length <= NAME_LIMIT) return full
  // Cut by whole characters, so an emoji or accented name never ends in half a character.
  const chars = [...full]
  while (chars.join('').length > NAME_LIMIT - 1) chars.pop()
  return chars.join('').trimEnd() + '…'
}
/** The visibility half of `document`, so the tests can drive it. */
export interface VisibilitySource {
  readonly visibilityState: DocumentVisibilityState
  addEventListener(type: 'visibilitychange', listener: () => void): void
}
/** Calls `onFront` each time the page turns visible after being hidden. Not on the first load: cloudSync syncs then. */
export function onReturnToFront(onFront: () => void, doc: VisibilitySource = document): void {
  let away = doc.visibilityState === 'hidden'
  doc.addEventListener('visibilitychange', () => {
    if (doc.visibilityState === 'hidden') { away = true; return }
    if (!away) return
    away = false
    onFront()
  })
}
export function createAccount(): Pick<AndroidHost, 'account'> {
  if (typeof document !== 'undefined') onReturnToFront(requestSync)
  return {
    account: {
      // Desktop's preload answers these through IPC, so both are promises there too.
      status: async () => accountStatus(),
      call: (action, body) => accountCall(action, SIGN_IN.has(action) && body && 'deviceName' in body ? { ...body, deviceName: androidDeviceName() } : body),
    },
  }
}
