// The resume cache on disk (port of iOS Services/Cache/ResumeCacheStore.swift): what the player had buffered when the
// viewer left, so the same episode starts at once next time. One entry per episode or movie; playing it again
// replaces it. An entry nobody has watched for three days is deleted, and so is one whose title is removed from the
// watch history. Kept out of Electron imports so it can be tested in plain Node.
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { INFO_FILE, TitleInfoStore, type TitleInfo } from './info'

/** hls: segments of an HLS stream. file: byte ranges of a file (any container, any player). */
export type EntryKind = 'hls' | 'file'

export interface CacheEntry {
  /** The watch-progress id: "movie:<tmdb>" or "tv:<tmdb>:<season>:<episode>" (anime uses season 1). */
  key: string
  /** Folder name under the cache root. */
  dir: string
  kind: EntryKind
  created: number
  /** When it was saved or last played. Entries unused for three days are deleted. */
  lastUsed: number
  /** Where the viewer left, in seconds. */
  position: number
  bytes: number
  /** When what is in it was last written down (the time Settings shows). */
  savedAt?: number
}

/** One saved copy, as Settings lists it. */
export interface SavedCopy {
  key: string
  /** Empty when the title isn't known (saved by an older version). */
  title: string
  art: string
  savedAt: number
  bytes: number
}

export const MAX_AGE_MS = 3 * 24 * 3600 * 1000
/** Over this much, the least recently used entries go. */
export const MAX_TOTAL_BYTES = 600 * 1024 * 1024

export function folderSize(folder: string): number {
  let total = 0
  let names: string[]
  try { names = readdirSync(folder) } catch { return 0 }
  for (const name of names) {
    try {
      const path = join(folder, name)
      const stat = statSync(path)
      total += stat.isDirectory() ? folderSize(path) : stat.size
    } catch { /* gone meanwhile */ }
  }
  return total
}

export class ResumeStore {
  private index = new Map<string, CacheEntry>()
  private info: TitleInfoStore

  constructor(readonly root: string, private now: () => number = Date.now) {
    mkdirSync(root, { recursive: true })
    this.info = new TitleInfoStore(root, now)
    try {
      const list = JSON.parse(readFileSync(this.indexPath, 'utf8')) as CacheEntry[]
      for (const e of list) if (e && typeof e.key === 'string' && typeof e.dir === 'string') this.index.set(e.key, { ...e, kind: e.kind ?? 'hls' })
    } catch { /* no index yet */ }
  }

  private get indexPath() { return join(this.root, 'index.json') }

  private save() {
    try {
      const temp = this.indexPath + '.tmp'
      writeFileSync(temp, JSON.stringify([...this.index.values()]))
      renameSync(temp, this.indexPath)
    } catch { /* a cache that can't be recorded is just lost on restart */ }
  }

  folder(entry: CacheEntry): string { return join(this.root, entry.dir) }

  /** The entry for `key`, unless it has expired or its files are gone. */
  entry(key: string): CacheEntry | null {
    const entry = this.index.get(key)
    if (!entry) return null
    if (this.now() - entry.lastUsed > MAX_AGE_MS || !existsSync(this.folder(entry))) { this.remove(key); return null }
    return entry
  }

  /** The entry for `key`, made (with an empty folder) when there is none. Marks it as used now. */
  open(key: string, kind: EntryKind, position: number): CacheEntry {
    const existing = this.index.get(key)
    // An entry of the other kind (the same episode through a different server) is replaced, not mixed.
    if (existing && existing.kind !== kind) { rmSync(this.folder(existing), { recursive: true, force: true }); this.index.delete(key) }
    const entry = this.index.get(key) ?? { key, dir: folderName(key), kind, created: this.now(), lastUsed: this.now(), position, bytes: 0 }
    entry.lastUsed = this.now()
    entry.position = position
    mkdirSync(this.folder(entry), { recursive: true })
    this.index.set(key, entry)
    this.save()
    return entry
  }

  update(entry: CacheEntry) {
    if (!this.index.has(entry.key)) return
    this.index.set(entry.key, { ...entry, savedAt: this.now() })
    this.save()
  }

  /** Names a title for the list in Settings. */
  describe(key: string, info: TitleInfo) { this.info.set(key, info) }

  /** The viewer deleted this one: the copy and its name. */
  delete(key: string) {
    this.remove(key)
    this.info.delete(key)
  }

  /** Every copy that can be played from, newest first. */
  list(): SavedCopy[] {
    const out: SavedCopy[] = []
    for (const entry of this.index.values()) {
      const folder = this.folder(entry)
      if (entry.kind === 'file' ? !existsSync(join(folder, 'file.json')) : !hasPlayed(folder)) continue
      const info = this.info.get(entry.key)
      out.push({ key: entry.key, title: info?.title ?? '', art: info?.art ?? '', savedAt: entry.savedAt ?? entry.lastUsed, bytes: folderSize(folder) })
    }
    return out.sort((a, b) => b.savedAt - a.savedAt)
  }

  remove(key: string) {
    const entry = this.index.get(key)
    if (!entry) return
    this.index.delete(key)
    rmSync(this.folder(entry), { recursive: true, force: true })
    this.save()
  }

  /** Everything under a show ("tv:<tmdb>:"), for when it is taken out of the watch history. */
  removePrefix(prefix: string) {
    for (const key of [...this.index.keys()]) if (key.startsWith(prefix)) this.remove(key)
  }

  removeAll() {
    for (const key of [...this.index.keys()]) this.remove(key)
    // Anything in the folder the index doesn't know about (a crash while it was being made).
    for (const name of safeList(this.root)) if (name !== 'index.json') rmSync(join(this.root, name), { recursive: true, force: true })
    this.info.clear()
  }

  /** Entries not used for three days, folders no entry owns, and the oldest entries once over the size limit. */
  purge() {
    for (const [key, entry] of [...this.index]) if (this.now() - entry.lastUsed > MAX_AGE_MS) this.remove(key)
    const owned = new Set([...this.index.values()].map(e => e.dir))
    for (const name of safeList(this.root)) {
      if (name !== 'index.json' && name !== 'index.json.tmp' && name !== INFO_FILE && !owned.has(name)) rmSync(join(this.root, name), { recursive: true, force: true })
    }
    this.info.purge(key => this.index.has(key), MAX_AGE_MS)
    this.trimToSize(null)
  }

  /** After an entry was saved: the least recently used go until the total fits. */
  trimToSize(keeping: string | null) {
    const sizes = new Map([...this.index.values()].map(e => [e.key, folderSize(this.folder(e))] as const))
    let total = [...sizes.values()].reduce((a, b) => a + b, 0)
    if (total <= MAX_TOTAL_BYTES) return
    for (const entry of [...this.index.values()].sort((a, b) => a.lastUsed - b.lastUsed)) {
      if (total <= MAX_TOTAL_BYTES) break
      if (entry.key === keeping) continue
      total -= sizes.get(entry.key) ?? 0
      this.remove(entry.key)
    }
  }

  get totalBytes(): number { return [...this.index.values()].reduce((sum, e) => sum + folderSize(this.folder(e)), 0) }
  get size(): number { return this.index.size }
}

/** An HLS entry the player has taken segments into. */
function hasPlayed(folder: string): boolean {
  try { return !!(JSON.parse(readFileSync(join(folder, 'manifest.json'), 'utf8')) as { played?: string | null }).played } catch { return false }
}

function safeList(folder: string): string[] {
  try { return readdirSync(folder) } catch { return [] }
}

function folderName(key: string): string {
  return createHash('sha256').update(key).digest('hex').slice(0, 20)
}
