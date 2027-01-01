// window.vela for Android. Typed as the desktop preload's object (VelaApi plus `account`, which the renderer reaches
// through a cast), so a call the desktop adds and Android lacks fails `npm run typecheck`.
//
// Each area lives in its own file and, where it can, runs desktop/src/main's own code unchanged over the Node shims
// (build/nodeShims.ts). What isn't built yet answers "nothing here" in the shape the renderer already handles, or
// rejects with an error naming the call, so the renderer shows its normal error state with Copy details.
import type { UpdateCheckResult, VelaApi } from '@shared/types'
import type { AccountApi } from '@shared/account'
import { tmdbRequest } from '../../desktop/src/core/tmdb'
import { on } from './events'
import { createBasics } from './basics'
import { createSystemHost } from './system'
import { createSettingsHost } from './settings'
import { createResume } from './resume'
import { createTorrentio } from './torrentio'
import { createStreams } from './streams'
import { createSubtitles } from './subtitles'
import { createAccount } from './account'
import { createMenu } from './menu'
import { deviceInfoSync, nodeArch } from './native/device'

/** Rejects the way a failed IPC call does on desktop. The name goes into the error report's Details. */
function notYet(call: string): Promise<never> {
  return Promise.reject(new Error(`Not available on Android yet (${call})`))
}

/** The same shape as `api` in desktop/src/preload/index.ts. */
export type AndroidHost = VelaApi & {
  account: AccountApi
  /** For error reports: "Android 15 · arm64" (the WebView's user agent always says Android 10). */
  platformDetail: string
}

export function createAndroidHost(version: string): AndroidHost {
  const sys = createSystemHost()
  const settings = createSettingsHost()
  return {
    ...createBasics(),
    ...createResume(),
    ...createTorrentio(),
    ...createStreams(),
    ...createSubtitles(),
    ...createAccount(),
    platform: 'android',
    platformDetail: [`Android ${deviceInfoSync().release}`, nodeArch()].filter(Boolean).join(' · '),
    version,
    tmdb: (path, params, credential) => tmdbRequest(path, params, credential),
    // Phase 5.
    offline: {
      list: async () => [],
      candidates: () => notYet('offline.candidates'),
      captions: async () => [],
      start: () => notYet('offline.start'),
      startStream: () => notYet('offline.startStream'),
      more: () => notYet('offline.more'),
      remove: async () => [],
      pause: () => {},
      resume: () => {},
      play: () => notYet('offline.play'),
    },
    // Phase 4: until then the player hides "Record a segment…", as on a desktop without FFmpeg.
    segments: {
      available: async () => false,
      read: () => notYet('segments.read'),
      cancel: () => {},
    },
    captions: sys.captions,
    window: { ...sys.window, ...settings.window, ...createMenu() },
    // Phase 7.
    updater: {
      check: async (): Promise<UpdateCheckResult> => ({ updateAvailable: false, currentVersion: version }),
      apply: async () => ({ ok: false, error: 'Not available on Android yet (updater.apply)' }),
    },
    saveFile: sys.saveFile,
    openFile: sys.openFile,
    openExternal: sys.openExternal,
    on: on as VelaApi['on'],
    // Phase 6.
    link: {
      status: async () => null,
      startPairing: async () => null,
      cancelPairing: () => {},
      disconnect: () => {},
      forget: () => {},
      update: () => {},
      send: () => {},
      action: () => {},
    },
    // Phase 4 (VelaEmbed).
    embed: { state: async () => null, control: async () => false },
    showMainWindow: settings.showMainWindow,
    pendingParty: sys.pendingParty,
  }
}
