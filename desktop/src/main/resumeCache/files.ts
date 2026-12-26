// Torrentio files and the resume cache. The player (Chromium) or the converter (FFmpeg) reads the file through the
// cache's local server, which keeps what is downloaded. Played again, the saved bytes play at once (directly, or
// through a converter reading them) while the file's link is fetched; then the link is handed to the same session and
// nothing restarts.
import type { CacheHandle } from '../media/fileCache'
import { openRemux, remuxMadeUntil } from '../media/remux'
import { ffmpegDir, type PlaybackPlan } from '../media/ffmpeg'
import { resumeService } from './instance'

/** What a converted file needs to be converted again without reading its header and index. */
interface Converted { plan: PlaybackPlan; keyframes: number[] | null }

interface Playing {
  id: string
  key: string
  release: string
  /** What the player was given: the cache's address (played as it is) or a converter's playlist. */
  url: string
  format: string
  plan?: PlaybackPlan
  /** Started from the saved copy and still waiting for its link. */
  waiting: boolean
}

const playing = new Map<string, Playing>()
/** How far a converter has made the video, for sessions it reads through. */
const madeUntil = new Map<string, (t: number) => number | null>()
/** The byte the video is read up to, for sessions read through the app's download cache (which others read too). */
const videoAt = new Map<string, () => number | null>()

export interface FileCacheHandle {
  id: string
  url: string
  /** The download cache that reads the file through this session: copies in what it already holds. */
  follow(cache: CacheHandle): Promise<void>
  setFormat(format: string): void
  setConverted(playlist: string, plan: PlaybackPlan, keyframes: number[] | null): void
  discard(): void
}

/** Starts keeping a file as it is read. `url` is what the player or converter reads instead of the file. */
export async function beginFileCache(key: string, file: string, release: string): Promise<FileCacheHandle | null> {
  try {
    const service = resumeService()
    for (const [id, p] of playing) if (p.key === key) { service.finish(id, 0, 0); forget(id) }
    const started = await service.beginFile(key, file, {}, 0, release, null)
    const session = service.fileSession(started.id)
    if (!session) return null
    const entry: Playing = { id: started.id, key, release, url: started.url, format: 'mp4', waiting: false }
    playing.set(started.id, entry)
    return {
      id: started.id,
      url: started.url,
      follow: async cache => {
        videoAt.set(started.id, () => cache.videoAt())
        // A file opened before (another source was tried, or a reload) has bytes this session will never be asked for.
        for await (const b of cache.held()) session.seed(cache.size, b.start, b.data, b.index)
      },
      setFormat: format => { session.format = format; entry.format = format },
      setConverted: (playlist, plan, keyframes) => {
        session.format = 'hls'
        session.extra = { plan, keyframes } satisfies Converted
        Object.assign(entry, { url: playlist, format: 'hls', plan })
        madeUntil.set(started.id, t => remuxMadeUntil(playlist, t))
      },
      discard: () => { service.discard(started.id); forget(started.id) }
    }
  } catch {
    return null
  }
}

/** A file from a server (not Torrentio), played as it is: read through the cache. */
export async function beginServerFile(key: string, file: string, headers: Record<string, string>, position: number, format: string | null): Promise<{ id: string; url: string } | null> {
  try {
    const service = resumeService()
    for (const [id, p] of playing) if (p.key === key) { service.finish(id, 0, 0); forget(id) }
    const started = await service.beginFile(key, file, headers, position, '', format)
    playing.set(started.id, { id: started.id, key, release: '', url: started.url, format: format ?? 'mp4', waiting: false })
    return started
  } catch {
    return null
  }
}

/**
 * The saved copy of `key`'s file, playing at once from `position` before its link is known. Null when nothing usable
 * is saved (or a converted file can't be converted here).
 */
export async function instantFile(key: string, position: number): Promise<{ id: string; url: string; format: string; release: string; savedUntil: number } | null> {
  const service = resumeService()
  const started = await service.instantFile(key, position)
  if (!started) return null
  let url = started.url
  const format = started.format ?? 'mp4'
  const session = service.fileSession(started.id)
  const converted = session?.extra as Converted | undefined
  if (format === 'hls') {
    if (!converted?.plan || !ffmpegDir()) { service.discard(started.id); return null }
    try {
      url = await openRemux(`resume:${key}`, started.url, converted.plan, { keyframes: converted.keyframes })
    } catch {
      service.discard(started.id)
      return null
    }
    const playlist = url
    madeUntil.set(started.id, t => remuxMadeUntil(playlist, t))
  }
  playing.set(started.id, { id: started.id, key, release: started.release, url, format, plan: converted?.plan, waiting: true })
  return { id: started.id, url, format, release: started.release, savedUntil: started.savedUntil }
}

/**
 * The link for `key`'s file has been found. When the saved copy of this same file is playing, the link is handed to it
 * and its address is returned (the player keeps playing). Any other saved copy playing is stopped.
 */
export function takeOverSaved(key: string, release: string, file: string): Playing | null {
  const service = resumeService()
  for (const [id, p] of playing) {
    if (p.key !== key || !p.waiting) continue
    if (p.release === release && !service.failure(id)) {
      service.attach(id, file, {})
      p.waiting = false
      return p
    }
    // Another file was picked: the saved copy has nothing to do with it.
    service.finish(id, 0, 0)
    forget(id)
  }
  return null
}

/** Where the viewer is. A converted file's progress comes from its converter (what FFmpeg has read). */
export function noteFile(id: string, t: number, e: number, fw: number | null): boolean {
  const p = playing.get(id)
  if (!p) return false
  const made = madeUntil.get(id)?.(t)
  resumeService().note(id, t, made ?? e, fw, videoAt.get(id)?.() ?? null)
  return true
}

export function forget(id: string) {
  playing.delete(id)
  madeUntil.delete(id)
  videoAt.delete(id)
}
