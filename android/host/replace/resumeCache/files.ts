// Replaces desktop/src/main/resumeCache/files.ts on Android (build/nodeShims.ts: a file here stands in for the desktop
// file at the same path). Same exports and signatures.
//
// Quick Resume for Torrentio files comes to Android in Phase 5 (PLAN-android.md). Until then nothing is saved, so
// every call answers the way the desktop file does when there is nothing to keep or find: `beginFileCache` and
// `findSaved` give null, and resolvers/torrentio.ts reads the file through the byte cache alone
// (player → VelaMedia byte cache → Real-Debrid or the tunnel). Other servers' streams go through host/resume.ts.
import type { CacheHandle } from '../media/fileCache'
import type { PlaybackPlan } from '../media/ffmpeg'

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

/** `fileUrl` for a reader that isn't the player (caption sync, the scanner, a subtitle track, a probe). As desktop. */
export const sideUrl = (fileUrl: string, reader: string) =>
  `${fileUrl.split('?')[0]}?for=${reader.replace(/[^\w-]/g, '').slice(0, 24) || 'other'}`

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

/** Nothing is kept yet: the byte cache reads the link itself. */
export async function beginFileCache(_key: string, _file: string, _release: string, _tag = false): Promise<FileCacheHandle | null> {
  return null
}

/** Null means "play directly" to the caller. Other servers' files go through VelaMedia's ResumeService instead. */
export async function beginServerFile(_key: string, _file: string, _headers: Record<string, string>, _position: number, _format: string | null): Promise<{ id: string; url: string } | null> {
  return null
}

/** Nothing saved, so nothing plays at once. */
export async function instantFile(_key: string, _position: number): Promise<{ id: string; url: string; format: string; release: string; savedUntil: number } | null> {
  return null
}

export function takeOverSaved(_key: string, _release: string, _file: string, _tag = false): Playing | null {
  return null
}

/** No saved copy is ever playing. */
export function findSaved(_key: string, _release: string): Playing | null {
  return null
}

/** Only reached with a saved copy from `findSaved`, which never gives one. */
export function attachSaved(p: Playing, _from: string, _tag = false) {
  p.waiting = false
}

export function noteFile(_id: string, _t: number, _e: number, _fw: number | null): boolean {
  return false
}

export function forget(_id: string) {}
