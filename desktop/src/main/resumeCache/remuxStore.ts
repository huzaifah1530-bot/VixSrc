// What a Torrentio file's FFmpeg conversion keeps for next time (port of iOS RemuxResumeCache.swift): the segments
// already made (the one the viewer was in, and what was made after it), with the plan that says where every segment
// starts. Played again, those segments go to the player at once, before the file has been looked up; the file is
// opened in the background and the conversion carries on from where the saved segments end.
// Pure Node, no Electron imports, so it can be tested.
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { copyFile, mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { folderSize, type ResumeStore } from './store'

export interface SavedCut { start: number; end: number }

/** The parts of the converter's plan needed to carry on making segments the same way. */
export interface SavedPlan {
  container: string
  duration: number
  video: { index: number; codec_name?: string; width?: number; height?: number }
  audio: { index: number; codec_name?: string; channels?: number } | null
  convertAudio: boolean
}

export interface RemuxSnapshot {
  /** The file's release name, to pick the same file out of the source list. */
  release: string
  position: number
  plan: SavedPlan
  cuts: SavedCut[]
  /** Segment numbers saved (an unbroken run, from the one the viewer was in). */
  segments: number[]
}

/** Saved per episode: a minute or two of picture (the segment being watched and what was made after it). */
export const MAX_BYTES = 70 * 1024 * 1024
export const MAX_SEGMENTS = 24

export const segmentAt = (cuts: SavedCut[], seconds: number) => {
  let found = 0
  for (let i = 0; i < cuts.length; i++) if (cuts[i].start <= seconds) found = i
  return found
}

/**
 * The run of segments to keep: from the one holding `position`, unbroken, within the size limit. Empty when that
 * segment isn't there (it was already deleted behind the viewer), since a copy that can't start where they are is no use.
 */
export function chooseRun(cuts: SavedCut[], position: number, ready: Map<number, string>): number[] {
  const first = segmentAt(cuts, position)
  const run: number[] = []
  let total = 0
  for (let n = first; n < cuts.length && run.length < MAX_SEGMENTS; n++) {
    const file = ready.get(n)
    let size = 0
    try { size = file ? statSync(file).size : 0 } catch { size = 0 }
    if (!file || size === 0 || total + size > MAX_BYTES) break
    run.push(n)
    total += size
  }
  return run
}

function snapshotOf(release: string, position: number, plan: SavedPlan, cuts: SavedCut[], run: number[]): RemuxSnapshot {
  return { release, position, plan, cuts, segments: run }
}

function finishEntry(store: ResumeStore, key: string, position: number) {
  const entry = store.entry(key)
  if (!entry) return
  store.update({ ...entry, position, lastUsed: Date.now(), bytes: folderSize(store.folder(entry)) })
  store.trimToSize(key)
}

/** Keeps the segments from `position` on. Synchronous, for when the app is quitting. */
export function saveRemuxSync(store: ResumeStore, key: string, release: string, plan: SavedPlan, cuts: SavedCut[], position: number, ready: Map<number, string>): boolean {
  if (plan.duration > 0 && position >= plan.duration * 0.95) { store.remove(key); return false }
  const run = chooseRun(cuts, position, ready)
  if (run.length === 0) return false
  const entry = store.open(key, 'remux', position)
  const folder = store.folder(entry)
  try {
    for (const f of readdirSync(folder)) rmSync(join(folder, f), { force: true })
    for (const n of run) copyFileSync(ready.get(n)!, join(folder, `s${n}.ts`))
    writeFileSync(join(folder, 'remux.json'), JSON.stringify(snapshotOf(release, position, plan, cuts, run)))
  } catch { store.remove(key); return false }
  finishEntry(store, key, position)
  return true
}

/** Keeps the segments from `position` on, without holding up the app. */
export async function saveRemux(store: ResumeStore, key: string, release: string, plan: SavedPlan, cuts: SavedCut[], position: number, ready: Map<number, string>): Promise<boolean> {
  if (plan.duration > 0 && position >= plan.duration * 0.95) { store.remove(key); return false }
  const run = chooseRun(cuts, position, ready)
  if (run.length === 0) return false
  const entry = store.open(key, 'remux', position)
  const folder = store.folder(entry)
  try {
    await mkdir(folder, { recursive: true })
    for (const f of readdirSync(folder)) await rm(join(folder, f), { force: true })
    await Promise.all(run.map(n => copyFile(ready.get(n)!, join(folder, `s${n}.ts`))))
    await writeFile(join(folder, 'remux.json'), JSON.stringify(snapshotOf(release, position, plan, cuts, run)))
  } catch { store.remove(key); return false }
  finishEntry(store, key, position)
  return true
}

export interface LoadedRemux { snapshot: RemuxSnapshot; folder: string }

/** The saved segments for `key`, when they hold the segment at `position`. */
export function loadRemux(store: ResumeStore, key: string, position: number): LoadedRemux | null {
  const entry = store.entry(key)
  if (!entry || entry.kind !== 'remux') return null
  const folder = store.folder(entry)
  let snapshot: RemuxSnapshot
  try { snapshot = JSON.parse(readFileSync(join(folder, 'remux.json'), 'utf8')) as RemuxSnapshot } catch { return null }
  if (!snapshot.cuts?.length || !snapshot.segments?.length) return null
  const first = segmentAt(snapshot.cuts, position)
  if (!snapshot.segments.includes(first)) return null
  for (const n of snapshot.segments) if (!existsSync(join(folder, `s${n}.ts`))) return null
  return { snapshot, folder }
}

/** Copies the saved segments into `into` (a session's own folder, where the converter deletes what the viewer has passed). */
export async function restoreRemuxFiles(saved: LoadedRemux, into: string): Promise<Map<number, string>> {
  await mkdir(into, { recursive: true })
  const ready = new Map<number, string>()
  await Promise.all(saved.snapshot.segments.map(async n => {
    const target = join(into, `r_${String(n).padStart(6, '0')}.ts`)
    await copyFile(join(saved.folder, `s${n}.ts`), target)
    ready.set(n, target)
  }))
  return ready
}

/** Whether what the file now says matches the saved plan (same file, cut the same way). */
export function sameCut(a: SavedCut[], b: SavedCut[]): boolean {
  if (a.length !== b.length) return false
  const step = Math.max(1, Math.floor(a.length / 16))
  for (let i = 0; i < a.length; i += step) if (Math.abs(a[i].start - b[i].start) > 0.05) return false
  return Math.abs(a[a.length - 1].end - b[b.length - 1].end) < 2
}

export const ensureDir = (dir: string) => mkdirSync(dir, { recursive: true })
