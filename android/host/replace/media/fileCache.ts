// Replaces desktop/src/main/media/fileCache.ts on Android (build/nodeShims.ts: a file here stands in for the desktop
// file at the same path). Same exports and types, so resolvers/torrentio.ts and the other desktop modules that read a
// Torrentio file through the cache run unchanged.
//
// The cache itself is native: FileCache.kt in VelaMedia (native/app/src/main/java/com/vela/app/media/), a port of the
// desktop file with its numbers (256 KiB blocks, 64 MiB packs, bounded upstream runs, one fetch per byte shared by
// every reader) behind the same loopback server shape, `http://127.0.0.1:<port>/<secret>/f/<id>/<name>?for=<purpose>`.
// This file is the page's side of it: it asks VelaMedia to open a file and builds the per-purpose addresses from the
// `base` it returns. Media bytes never cross the bridge.
import { registerPlugin } from '@capacitor/core'
import type { Buffer } from '../../shims/buffer'

/** Unit of fetching, storing and serving (FileCache.kt `BLOCK`). */
export const BLOCK = 256 * 1024

export interface CacheOptions {
  /** Where pack files go. */
  root?: string
  /** Most bytes on disk across every file. */
  capBytes?: number
  /** Disk space always left free: below it, blocks are only kept in memory. */
  minFreeBytes?: number
}

/**
 * Nothing to do here: the folder (the app's cache directory) and the limits are set natively when VelaMedia loads
 * (`CacheSettings` in FileCache.kt), since Android picks the phone's numbers from its own free space.
 */
export function configureCache(_o: CacheOptions) {}

/** An answer from upstream the cache can't use. `status` is the HTTP status, when that was the reason. */
export class UpstreamError extends Error {
  constructor(message: string, readonly status = 0) { super(message) }
  /** The link no longer works (expired, refused): asking again won't help. */
  get final() { return [401, 403, 404, 410].includes(this.status) }
}

export interface CacheStats {
  requests: number
  fetchedBytes: number
  /** Bytes fetched again after they had already been fetched once (should stay 0 under the cap). */
  refetchedBytes: number
  servedBytes: Record<string, number>
  storedBytes: number
}

/** A file in the cache, and its local address for one part of the app. */
export interface CacheHandle {
  key: string
  size: number
  url: (purpose: string) => string
  /** See `CachedFile.videoAt`. */
  videoAt: () => number | null
  /**
   * What is already here that Quick Resume keeps a copy of: the file's two ends (header, index: `index` true) and the
   * stretch around where the video was last read. Empty for a file just opened.
   */
  held: () => AsyncGenerator<{ start: number; data: Buffer; index: boolean }>
}

interface VelaMediaCache {
  open(o: { url: string; key: string; name: string; tag: boolean }): Promise<{ url: string; base: string; size: number }>
  release(o: { keep?: string }): Promise<void>
  stats(o: { key: string }): Promise<{ stats: CacheStats | null }>
}

const VelaMedia = registerPlugin<VelaMediaCache>('VelaMedia')

/** Each open file's address without `?for=`, by identity, so `cacheUrlFor` can answer without asking native code. */
const bases = new Map<string, string>()
/** The last numbers read for each file (see `cacheStats`). */
const lastStats = new Map<string, CacheStats>()

/** VelaMedia rejects an upstream answer it can't use with the code `HTTP_<status>` (or `UPSTREAM` with no status). */
function upstreamError(e: unknown): UpstreamError {
  const err = e as { message?: unknown; code?: unknown } | null
  const message = typeof err?.message === 'string' && err.message ? err.message : 'The file couldn’t be opened.'
  const status = typeof err?.code === 'string' ? Number(/^HTTP_(\d{3})$/.exec(err.code)?.[1] ?? 0) : 0
  return new UpstreamError(message, status)
}

/**
 * Nothing held is copied to Quick Resume yet: saved copies come to Android in Phase 5, and then this reads the held
 * stretches from VelaMedia. Until then there is no session to seed.
 */
async function* noneHeld(): AsyncGenerator<{ start: number; data: Buffer; index: boolean }> {}

/**
 * Opens (or reuses) the cache for a remote file. `key` is the file's
 * identity: the same file behind a new link keeps what was downloaded.
 * Rejects (an UpstreamError, with the status when there was one) when the
 * file can't be reached.
 */
export async function openCached(url: string, key: string, name: string, tag = false): Promise<CacheHandle> {
  let opened: { url: string; base: string; size: number }
  try {
    opened = await VelaMedia.open({ url, key, name, tag })
  } catch (e) {
    bases.delete(key)
    throw upstreamError(e)
  }
  const base = opened.base
  bases.set(key, base)
  return {
    key,
    size: opened.size,
    url: purpose => `${base}?for=${purpose.replace(/[^\w-]/g, '').slice(0, 24) || 'other'}`,
    // How far the video has been read lives in FileCache.kt; only Quick Resume asks, and it comes in Phase 5.
    videoAt: () => null,
    held: noneHeld,
  }
}

/** Whether `url` is a cache address, and if so the same address for another part of the app. */
export function cacheUrlFor(url: string, purpose: string): string | null {
  const path = url.replace(/\?for=[\w-]*$/, '')
  for (const base of bases.values()) if (path === base) return `${path}?for=${purpose}`
  return null
}

/** Drops every cached file except `keep` (another title, or the player closed). */
export function releaseCached(keep?: string) {
  for (const key of [...bases.keys()]) if (key !== keep) { bases.delete(key); lastStats.delete(key) }
  // As on desktop the caller doesn't wait; a failure is logged, not thrown into the page.
  VelaMedia.release(keep === undefined ? {} : { keep }).catch(e => console.error('[vela] VelaMedia.release failed', e))
}

/** The numbers for one cached file, read from VelaMedia. */
export async function readCacheStats(key: string): Promise<CacheStats | null> {
  const { stats } = await VelaMedia.stats({ key })
  if (stats) lastStats.set(key, stats)
  else lastStats.delete(key)
  return stats ?? null
}

/**
 * Numbers for one cached file (tests and the log). Desktop answers at once; here the numbers are native, so this is
 * what was last read and a fresh read starts in the background. `readCacheStats` waits for the current ones.
 */
export function cacheStats(key: string): CacheStats | null {
  if (bases.has(key)) readCacheStats(key).catch(() => {})
  return lastStats.get(key) ?? null
}

/** The local server belongs to VelaMedia and lives as long as the app; this drops every file, as on desktop. */
export function stopCache() {
  releaseCached()
}
