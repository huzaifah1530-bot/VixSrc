// What the desktop gets from Electron and Windows and Android gives through the OS (PLAN-android.md, Part 1,
// "Everything else in VelaApi"): vela:// links, the back button, the browser, backup files, the caption style, full
// screen and keeping the screen on. The native half is VelaSystem (native/app/src/main/java/com/vela/app/system).
import { registerPlugin, type PluginListenerHandle } from '@capacitor/core'
import type { SystemCaptionStyle } from '@shared/types'
import type { AndroidHost } from './index'
import { emit, listenerCount, whenListening } from './events'

type DeepLinkEvent = { kind: 'title'; id: string } | { kind: 'party'; link: string }

/** The predictive back gesture, on channel `back-progress`, so the page's pop animation can follow the finger.
 *  `progress` runs 0 to 1. A gesture ends with either `cancel` here or a `back` event (the release). */
export interface BackProgress {
  phase: 'start' | 'progress' | 'cancel'
  progress: number
  edge: 'left' | 'right'
}

/** The payload of channel `back`: call it once with whether the page used the press. */
export type BackAnswer = (handled: boolean) => void

interface VelaSystemPlugin {
  openExternal(o: { url: string }): Promise<void>
  saveFile(o: { name: string; contents: string }): Promise<{ saved: boolean }>
  openFile(): Promise<{ contents: string | null }>
  captionStyle(): Promise<SystemCaptionStyle>
  openCaptionSettings(): Promise<void>
  setFullScreen(o: { on: boolean }): Promise<void>
  setPlaybackActive(o: { on: boolean }): Promise<void>
  minimize(): Promise<void>
  backHandled(o: { seq: number; handled: boolean }): Promise<void>
  addListener(event: 'deepLink', cb: (e: DeepLinkEvent) => void): Promise<PluginListenerHandle>
  addListener(event: 'back', cb: (e: { seq: number }) => void): Promise<PluginListenerHandle>
  addListener(event: 'backProgress', cb: (e: BackProgress) => void): Promise<PluginListenerHandle>
}

const VelaSystem = registerPlugin<VelaSystemPlugin>('VelaSystem')

/** Desktop's ipcRenderer.send never fails where the page can see it; these calls behave the same. */
const quietly = (call: string, p: Promise<unknown>) => { p.catch(e => console.error(`[vela] ${call} failed`, e)) }

type SystemHost = Pick<AndroidHost, 'saveFile' | 'openFile' | 'openExternal' | 'pendingParty' | 'captions'> & {
  window: Pick<AndroidHost['window'], 'minimize' | 'toggleMaximize' | 'isMaximized' | 'popupMenu' | 'setFullScreen' | 'setPlaybackActive'>
}

export function createSystemHost(): SystemHost {
  // ── vela:// links ──
  // Desktop sends a title link once the page has loaded, and keeps a party link for the page to ask for
  // (pendingParty) when its window is still loading. Here "loaded" means a listener is on the channel: App.tsx adds
  // both listeners and calls pendingParty() in one effect. The native side keeps events until this listener is on.
  let pendingId: string | null = null
  let pendingParty: string | null = null
  void VelaSystem.addListener('deepLink', e => {
    if (e.kind === 'title') {
      if (listenerCount('open-tmdb-id') > 0) emit('open-tmdb-id', e.id)
      else pendingId = e.id
    } else if (listenerCount('open-party') > 0) emit('open-party', e.link)
    else pendingParty = e.link
  })
  whenListening('open-tmdb-id', () => {
    if (pendingId === null) return
    const id = pendingId
    pendingId = null
    // After the page's on() call has returned, as desktop's did-finish-load send arrives after its listeners.
    queueMicrotask(() => emit('open-tmdb-id', id))
  })

  // ── Back ──
  // Every listener on `back` gets an answer function. The press counts as handled as soon as one says so, and as
  // not handled once all have said no; no answer in 300 ms counts as no (VelaSystem's BackGate), and Android gets it.
  void VelaSystem.addListener('back', ({ seq }) => {
    const answer = (handled: boolean) => quietly('backHandled', VelaSystem.backHandled({ seq, handled }))
    let waiting = listenerCount('back')
    if (waiting === 0) { answer(false); return }
    let settled = false
    const reply: BackAnswer = handled => {
      if (settled) return
      if (handled) { settled = true; answer(true) } else if (--waiting === 0) { settled = true; answer(false) }
    }
    emit('back', reply)
  })
  void VelaSystem.addListener('backProgress', e => emit('back-progress', e))

  return {
    // https:// only, as desktop's open-external. Opens in a Custom Tab with a black toolbar.
    openExternal: url => { if (/^https:\/\//.test(url)) quietly('openExternal', VelaSystem.openExternal({ url })) },
    // Storage Access Framework pickers. Same answers as desktop's dialogs: false or null when cancelled, and a
    // rejection when the file can't be written or read.
    saveFile: async (name, contents) => (await VelaSystem.saveFile({ name, contents })).saved,
    openFile: async () => (await VelaSystem.openFile()).contents,
    pendingParty: async () => { const l = pendingParty; pendingParty = null; return l },
    captions: {
      systemStyle: () => VelaSystem.captionStyle(),
      openSettings: () => quietly('openCaptionSettings', VelaSystem.openCaptionSettings()),
    },
    window: {
      // There's no window to minimize; the nearest is going to the background with the app still running.
      minimize: () => quietly('minimize', VelaSystem.minimize()),
      // An Android app always fills its window, so it's never "maximized" and has nothing to toggle. Desktop only
      // calls these from its own caption buttons, which the Android toolbar doesn't draw.
      toggleMaximize: () => {},
      isMaximized: async () => false,
      // Electron's native app menu has no Android equivalent (PLAN-android.md: "No-ops, or the app menu as a sheet").
      // Drawing it as a sheet is renderer work; until then the toolbar's More button does nothing here.
      popupMenu: () => {},
      setFullScreen: on => quietly('setFullScreen', VelaSystem.setFullScreen({ on: on === true })),
      setPlaybackActive: on => quietly('setPlaybackActive', VelaSystem.setPlaybackActive({ on: on === true })),
    },
  }
}
