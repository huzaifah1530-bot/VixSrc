// Other servers' streams (VixSrc, anime and the rest) and Quick Resume: the `resumeCache` and `setPlaybackHeaders`
// parts of window.vela. The native half is ResumeService in VelaMedia
// (native/app/src/main/java/com/vela/app/media/ResumeService.kt).
//
// Desktop plays these streams through Quick Resume's local server when it is on and straight from the host when it is
// off. The WebView can't send the stream's Referer, Origin and User-Agent, so on Android every such stream plays through
// VelaMedia, setting on or off (stores/player.ts asks for a session either way on Android); then the player, the hidden
// auto-captions player and a segment reader share one download. Nothing is saved yet (Quick Resume is Phase 5): a
// session keeps nothing when it ends, `instant` finds nothing and Settings lists nothing.
import { registerPlugin } from '@capacitor/core'
import type { ResumeSession, ResumeStatus } from '@shared/types'
import type { AndroidHost } from './index'

type Headers = Record<string, string>

interface VelaMediaResume {
  resumeBegin(o: { key: string; url: string; headers: Headers; position: number; source?: string }): Promise<{ session: ResumeSession | null }>
  resumeBeginFile(o: { key: string; url: string; headers: Headers; position: number; format?: string }): Promise<{ session: ResumeSession | null }>
  resumeStatus(o: { id: string }): Promise<{ status: ResumeStatus | null }>
  resumeAttach(o: { id: string; url: string; headers: Headers; source?: string }): Promise<void>
  resumeNote(o: { id: string; position: number; bufferedTo?: number }): Promise<void>
  resumeFinish(o: { id: string; position: number; duration: number }): Promise<void>
  resumeDiscard(o: { id: string }): Promise<void>
  setPlaybackHeaders(o: { headers: Headers | null }): Promise<void>
}

const VelaMedia = registerPlugin<VelaMediaResume>('VelaMedia')

/** Desktop's ipcRenderer.send never fails where the page can see it; these calls behave the same. */
const quietly = (call: string, p: Promise<unknown>) => { p.catch(e => console.error(`[vela] ${call} failed`, e)) }

/** As desktop's main/resumeCache/index.ts: only plain string headers, short names, cross the bridge. */
const headersOf = (h: unknown): Headers => {
  const out: Headers = {}
  if (h && typeof h === 'object') for (const [k, v] of Object.entries(h as Record<string, unknown>)) if (typeof v === 'string' && k.length < 100) out[k] = v
  return out
}
const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0)
const str = (v: unknown, max = 4000): string | null => (typeof v === 'string' && v.length > 0 && v.length <= max ? v : null)

export function createResume(): Pick<AndroidHost, 'resumeCache' | 'setPlaybackHeaders'> {
  return {
    resumeCache: {
      begin: async (key, url, headers, position, source) => {
        const k = str(key, 200), u = str(url)
        if (!k || !u) return null
        const r = await VelaMedia.resumeBegin({ key: k, url: u, headers: headersOf(headers), position: num(position), ...(str(source, 300) ? { source } : {}) })
        return r.session
      },
      beginFile: async (key, url, headers, position, format) => {
        const k = str(key, 200), u = str(url)
        if (!k || !u || !/^https?:/i.test(u)) return null
        const f = str(format, 10)
        const r = await VelaMedia.resumeBeginFile({ key: k, url: u, headers: headersOf(headers), position: num(position), ...(f ? { format: f } : {}) })
        return r.session
      },
      // Nothing is saved until Quick Resume comes to Android.
      instant: async () => null,
      status: async (id) => {
        const i = str(id, 100)
        if (!i) return null
        return (await VelaMedia.resumeStatus({ id: i })).status
      },
      attach: (id, url, headers, source) => {
        const i = str(id, 100), u = str(url)
        if (i && u) quietly('resumeCache.attach', VelaMedia.resumeAttach({ id: i, url: u, headers: headersOf(headers), ...(str(source, 300) ? { source } : {}) }))
      },
      note: (id, position, bufferedTo) => {
        const i = str(id, 100)
        if (i) quietly('resumeCache.note', VelaMedia.resumeNote({ id: i, position: num(position), ...(typeof bufferedTo === 'number' && Number.isFinite(bufferedTo) && bufferedTo >= 0 ? { bufferedTo } : {}) }))
      },
      finish: (id, position, duration) => {
        const i = str(id, 100)
        if (i) quietly('resumeCache.finish', VelaMedia.resumeFinish({ id: i, position: num(position), duration: num(duration) }))
      },
      discard: (id) => {
        const i = str(id, 100)
        if (i) quietly('resumeCache.discard', VelaMedia.resumeDiscard({ id: i }))
      },
      // Nothing saved, so nothing to delete or name.
      remove: () => {},
      removePrefix: () => {},
      describe: () => {},
      list: async () => [],
      delete: async () => [],
      clear: async () => [],
    },
    // See PlaybackHeaders in ResumeService.kt for where these matter on Android.
    setPlaybackHeaders: async (headers) => {
      // The renderer never awaits this: a failure is logged, not thrown into the page.
      await VelaMedia.setPlaybackHeaders({ headers: headers ? headersOf(headers) : null }).catch(e => console.error('[vela] setPlaybackHeaders failed', e))
    },
  }
}
