// `electron` for desktop/src/main on Android.
//
// - `app.getPath(name)` returns a stable folder under /vela (`/vela/userData`, `/vela/temp`, …) in the shim file
//   system (fs.ts). Files under /vela are kept across launches, encrypted by VelaSecure, except /vela/temp.
// - `app.getVersion()` is the APK's version (desktop/package.json), `app.getLocale()` the WebView's language.
// - `safeStorage` reports encryption as available, and `encryptString` / `decryptString` pass the bytes through
//   unchanged: the fs shim stores every file encrypted with the Android Keystore (VelaSecure), so the desktop's
//   "encrypt, then write the file" ends up encrypted exactly once, at rest.
// - Everything else (BrowserWindow, shell, session, screen, ipcMain, dialog, Menu, net, webContents, …) can be imported
//   and throws NotOnAndroidError only when used. An Android feature replaces the desktop module that uses them
//   (host/replace/), rather than this file growing fake windows.
import { Buffer } from './buffer'
import { mkdirSync, ROOT } from './fs'
import { notOnAndroid } from './unavailable'

const PATHS: Record<string, string> = {
  home: ROOT,
  appData: `${ROOT}/appData`,
  userData: `${ROOT}/userData`,
  sessionData: `${ROOT}/userData`,
  temp: `${ROOT}/temp`,
  exe: `${ROOT}/app`,
  module: `${ROOT}/app`,
  desktop: `${ROOT}/desktop`,
  documents: `${ROOT}/documents`,
  downloads: `${ROOT}/downloads`,
  music: `${ROOT}/music`,
  pictures: `${ROOT}/pictures`,
  videos: `${ROOT}/videos`,
  logs: `${ROOT}/logs`,
  crashDumps: `${ROOT}/crashDumps`,
  recent: `${ROOT}/recent`,
}

function ensure(path: string): string {
  try { mkdirSync(path, { recursive: true }) } catch { /* a file is in the way; the caller's own write will say so */ }
  return path
}

const version = typeof __VELA_VERSION__ === 'string' ? __VELA_VERSION__ : '0.0.0'
let name = 'Vela'

export const app = {
  getPath(which: string): string {
    const path = PATHS[which]
    if (!path) throw new Error(`Failed to get '${which}' path`)
    return ensure(path)
  },
  /** Moves a folder for the rest of this run, as Electron's does. */
  setPath(which: string, path: string): void { PATHS[which] = path; ensure(path) },
  getAppPath: () => PATHS.module,
  getVersion: () => version,
  getName: () => name,
  setName: (n: string) => { name = n },
  getLocale: () => (typeof navigator !== 'undefined' ? navigator.language : 'en-US'),
  getSystemLocale: () => (typeof navigator !== 'undefined' ? navigator.language : 'en-US'),
  getPreferredSystemLanguages: () => (typeof navigator !== 'undefined' ? [...navigator.languages] : ['en-US']),
  isPackaged: true,
  isReady: () => true,
  whenReady: () => Promise.resolve(),
  // Lifecycle belongs to Android (VelaSystem); listeners are accepted and never called.
  on(_event: string, _fn: (...args: unknown[]) => void) { return app },
  once(_event: string, _fn: (...args: unknown[]) => void) { return app },
  off(_event: string, _fn: (...args: unknown[]) => void) { return app },
  removeListener(_event: string, _fn: (...args: unknown[]) => void) { return app },
  quit: notOnAndroid('app.quit'),
  exit: notOnAndroid('app.exit'),
  relaunch: notOnAndroid('app.relaunch'),
  focus: notOnAndroid('app.focus'),
  requestSingleInstanceLock: notOnAndroid('app.requestSingleInstanceLock'),
  setAsDefaultProtocolClient: notOnAndroid('app.setAsDefaultProtocolClient'),
  commandLine: notOnAndroid('app.commandLine'),
}

export const safeStorage = {
  isEncryptionAvailable: () => true,
  /** Bytes as they are: VelaSecure encrypts the file this ends up in (see the top of this file). */
  encryptString: (plain: string): Buffer => Buffer.from(plain, 'utf8'),
  decryptString: (data: Uint8Array): string => Buffer.from(data).toString('utf8'),
  getSelectedStorageBackend: () => 'android_keystore',
  setUsePlainTextEncryption: (_use: boolean) => {},
}

export const shell = notOnAndroid('electron.shell')
export const BrowserWindow = notOnAndroid('electron.BrowserWindow')
export const BrowserView = notOnAndroid('electron.BrowserView')
export const WebContentsView = notOnAndroid('electron.WebContentsView')
export const session = notOnAndroid('electron.session')
export const screen = notOnAndroid('electron.screen')
export const ipcMain = notOnAndroid('electron.ipcMain')
export const ipcRenderer = notOnAndroid('electron.ipcRenderer')
export const contextBridge = notOnAndroid('electron.contextBridge')
export const dialog = notOnAndroid('electron.dialog')
export const Menu = notOnAndroid('electron.Menu')
export const MenuItem = notOnAndroid('electron.MenuItem')
export const net = notOnAndroid('electron.net')
export const webContents = notOnAndroid('electron.webContents')
export const webFrame = notOnAndroid('electron.webFrame')
export const nativeTheme = notOnAndroid('electron.nativeTheme')
export const nativeImage = notOnAndroid('electron.nativeImage')
export const clipboard = notOnAndroid('electron.clipboard')
export const powerMonitor = notOnAndroid('electron.powerMonitor')
export const powerSaveBlocker = notOnAndroid('electron.powerSaveBlocker')
export const protocol = notOnAndroid('electron.protocol')
export const Notification = notOnAndroid('electron.Notification')
export const Tray = notOnAndroid('electron.Tray')
export const globalShortcut = notOnAndroid('electron.globalShortcut')
export const systemPreferences = notOnAndroid('electron.systemPreferences')
export const autoUpdater = notOnAndroid('electron.autoUpdater')
export const crashReporter = notOnAndroid('electron.crashReporter')
export const desktopCapturer = notOnAndroid('electron.desktopCapturer')
export const utilityProcess = notOnAndroid('electron.utilityProcess')
export const MessageChannelMain = notOnAndroid('electron.MessageChannelMain')

// Types the desktop imports from electron (type-only imports, erased from the build).
export type BrowserWindow = any
export type BrowserWindowConstructorOptions = any
export type Session = any
export type WebContents = any
export type Menu = any
export type MenuItem = any
export type MenuItemConstructorOptions = any
export type IpcMainEvent = any
export type IpcMainInvokeEvent = any
export type Display = any

export default {
  app, safeStorage, shell, BrowserWindow, BrowserView, WebContentsView, session, screen, ipcMain, ipcRenderer,
  contextBridge, dialog, Menu, MenuItem, net, webContents, webFrame, nativeTheme, nativeImage, clipboard, powerMonitor,
  powerSaveBlocker, protocol, Notification, Tray, globalShortcut, systemPreferences, autoUpdater, crashReporter,
  desktopCapturer, utilityProcess, MessageChannelMain,
}
