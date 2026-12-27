// window.vela for Android. Typed as the desktop preload's object (VelaApi plus `account`, which the renderer reaches
// through a cast), so a call the desktop adds and Android lacks fails `npm run typecheck`.
//
// Phase 0 (PLAN-android.md): every call exists, and the ones with no Android implementation yet either answer
// "nothing here" in the shape the renderer already handles (no Real-Debrid, no downloads, no link, play directly)
// or reject with an error that names the call, so the renderer shows its normal error state with Copy details.
import type { DebridStatus, SystemCaptionStyle, UpdateCheckResult, VelaApi } from '@shared/types'
import type { AccountApi } from '@shared/account'
import { tmdbRequest } from '../../desktop/src/core/tmdb'
import { on } from './events'

/** Rejects the way a failed IPC call does on desktop. The name goes into the error report's Details. */
function notYet(call: string): Promise<never> {
  return Promise.reject(new Error(`Not available on Android yet (${call})`))
}

const noDebrid: DebridStatus = { connected: false }
const noCaptionStyle: SystemCaptionStyle = {
  textColor: null, textOpacity: null, scale: null, fontFamily: null, smallCaps: false, edge: null,
  backgroundColor: null, backgroundOpacity: null, windowColor: null, windowOpacity: null,
}

/** The same shape as `api` in desktop/src/preload/index.ts. */
export type AndroidHost = VelaApi & { account: AccountApi }

export function createAndroidHost(version: string): AndroidHost {
  return {
    // Signed out, and every call answers as main/account.ts does when the server can't be reached, until account.ts
    // moves to desktop/src/core (Phase 1).
    account: {
      status: async () => ({ username: null, accountKey: null }),
      call: async () => ({ status: 503, data: { error: { code: 'unavailable' } } }),
    },
    platform: 'android',
    version,
    tmdb: (path, params, credential) => tmdbRequest(path, params, credential),
    resolveStreams: () => notYet('resolveStreams'),
    tvmaze: { episodes: async () => null },
    debrid: {
      status: async () => noDebrid,
      setToken: () => notYet('debrid.setToken'),
      clear: async () => {},
      setTunnel: () => notYet('debrid.setTunnel'),
    },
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
    torrentio: {
      streams: async () => [],
      resolve: () => notYet('torrentio.resolve'),
      release: () => {},
    },
    // Null everywhere means "play the stream directly", which stores/player.ts already handles.
    resumeCache: {
      begin: async () => null,
      beginFile: async () => null,
      instant: async () => null,
      status: async () => null,
      attach: () => {},
      note: () => {},
      finish: () => {},
      discard: () => {},
      remove: () => {},
      removePrefix: () => {},
      describe: () => {},
      list: async () => [],
      delete: async () => [],
      clear: async () => [],
    },
    subtitles: { thirdParty: async () => [] },
    subdl: {
      status: async () => ({ connected: false }),
      setKey: () => notYet('subdl.setKey'),
      clear: async () => {},
    },
    anime: {
      list: () => notYet('anime.list'),
      search: () => notYet('anime.search'),
      details: () => notYet('anime.details'),
      findSlug: async () => null,
      streams: async () => [],
    },
    skip: { tv: async () => [], movie: async () => [], anime: async () => [] },
    // No segment reader on Android (see "Later" in the plan): the player hides "Record a segment…".
    segments: {
      available: async () => false,
      read: () => notYet('segments.read'),
      cancel: () => {},
    },
    fetchText: () => notYet('fetchText'),
    checkServer: async () => false,
    setPlaybackHeaders: async () => {},
    captions: { systemStyle: async () => noCaptionStyle, openSettings: () => {} },
    window: {
      minimize: () => {},
      toggleMaximize: () => {},
      close: () => {},
      setFullScreen: (fullScreen) => {
        if (fullScreen) void document.documentElement.requestFullscreen?.().catch(() => {})
        else if (document.fullscreenElement) void document.exitFullscreen().catch(() => {})
      },
      setPlaybackActive: () => {},
      isMaximized: async () => false,
      openSettings: () => {},
      popupMenu: () => {},
    },
    updater: {
      check: async (): Promise<UpdateCheckResult> => ({ updateAvailable: false, currentVersion: version }),
      apply: async () => ({ ok: false, error: 'Not available on Android yet (updater.apply)' }),
    },
    saveFile: async () => false,
    openFile: async () => null,
    openExternal: (url) => { if (/^https:\/\//i.test(url)) window.open(url, '_blank', 'noopener') },
    on: on as VelaApi['on'],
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
    embed: { state: async () => null, control: async () => false },
    showMainWindow: () => {},
    pendingParty: async () => null,
  }
}
