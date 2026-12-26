// Torrentio files and the resume cache. The player (Chromium) or the converter (FFmpeg) reads the file through the
// cache's local server, which keeps what is downloaded. Played again, the saved bytes play at once (directly, or
// through a converter reading them) while the file's link is fetched; then the link is handed to the same session and
// nothing restarts.
import type { CacheHandle } from '../media/fileCache'
import { openRemux, remuxMadeUntil } from '../media/remux'
import { ffmpegDir, type PlaybackPlan } from '../media/ffmpeg'
import { resumeService } from './instance'
import { ResumeCacheService } from './service'

/**
 * What a file needs to be played again without reading its header and index: its tracks, and (converted files) the
 * converter's cuts. Saved for files played as they are too, so their own subtitle tracks and caption sync work on a
 * quick resume.
 */
interface Converted { plan: PlaybackPlan; keyframes: number[] | null }

interface Playing {
  id: string
  key: string
  release: string
  /** What the player was given: the cache's address (played as it is) or a converter's playlist. */
  url: string
  /** The session's own address for the file itself (a converted file's `url` is its playlist). */
  fileUrl: string
  format: string
  plan?: PlaybackPlan
  /** Started from the saved copy and still waiting for its link. */
  waiting: boolean
}

/** `fileUrl` for a reader that isn't the player (caption sync, the scanner, a subtitle track, a probe). */
export const sideUrl = (fileUrl: string, reader: string) => ResumeCacheService.sideUrl(fileUrl, reader)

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
  /** A file played as it is: its tracks, for its subtitles and caption sync next time. */
  setPlan(plan: PlaybackPlan): void
  setConverted(playlist: string, plan: PlaybackPlan, keyframes: number[] | null): void
  discard(): void
}

/**
 * Starts keeping a file as it is read. `url` is what the player or converter reads instead of the file. `tag`: the
 * file is on the user's own tunnel, which is told what each request is for.
 */
export async function beginFileCache(key: string, file: string, release: string, tag = false): Promise<FileCacheHandle | null> {
  try {
    const service = resumeService()
    for (const [id, p] of playing) if (p.key === key) { service.finish(id, 0, 0); forget(id) }
    const started = await service.beginFile(key, file, {}, 0, release, null, tag)
    const session = service.fileSession(started.id)
    if (!session) return null
    const entry: Playing = { id: started.id, key, release, url: started.url, fileUrl: started.url, format: 'mp4', waiting: false }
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
      setPlan: plan => {
        session.extra = { plan, keyframes: null } satisfies Converted
        entry.plan = plan
      },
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
    playing.set(started.id, { id: started.id, key, release: '', url: started.url, fileUrl: started.url, format: format ?? 'mp4', waiting: false })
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
  playing.set(started.id, { id: started.id, key, release: started.release, url, fileUrl: started.url, format, plan: converted?.plan, waiting: true })
  return { id: started.id, url, format, release: started.release, savedUntil: started.savedUntil }
}

/**
 * The link for `key`'s file has been found. When the saved copy of this same file is playing, the link is handed to it
 * and its address is returned (the player keeps playing). Any other saved copy playing is stopped.
 */
export function takeOverSaved(key: string, release: string, file: string, tag = false): Playing | null {
  const p = findSaved(key, release)
  if (p) attachSaved(p, file, tag)
  return p
}

/**
 * The saved copy of this same file playing for `key`, still waiting for its link, or null. Any other saved copy
 * playing for `key` (another file was picked) is stopped.
 */
export function findSaved(key: string, release: string): Playing | null {
  const service = resumeService()
  for (const [id, p] of playing) {
    if (p.key !== key || !p.waiting) continue
    if (p.release === release && !service.failure(id)) return p
    // Another file was picked: the saved copy has nothing to do with it.
    service.finish(id, 0, 0)
    forget(id)
  }
  return null
}

/**
 * Hands the saved copy where it carries on reading from: the app's download cache for the file (so the tunnel only
 * ever gets its bounded requests), or the link itself when the cache can't be used. `tag`: tell the tunnel what each
 * request is for (only when reading the link itself; the cache tags its own).
 */
export function attachSaved(p: Playing, from: string, tag = false) {
  resumeService().attach(p.id, from, {}, tag)
  p.waiting = false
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
