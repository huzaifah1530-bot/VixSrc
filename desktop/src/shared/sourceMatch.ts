// Remembered sources. A movie or show keeps the source the viewer last
// chose (one per show, not per episode). Each episode has its own list of
// files, so the player picks the one closest to that choice: the same
// release group first (same encoder, same settings), then the same
// resolution, source (BluRay, WEB-DL…), codec and audio. Mirrored in the
// iOS app (Services/SourcePreferences.swift).
import type { SourcePreference } from './types'

/** Release group: "…WEB.H264-CAKES[EZTVx.to].mkv" → "cakes". */
export function releaseGroup(release: string): string | undefined {
  const last = release.trim().split(/\s+/).pop() ?? ''
  return /-([a-z0-9]+)(?:\[[^\]]*\])?(?:\.[a-z0-9]{2,4})?$/i.exec(last)?.[1]?.toLowerCase()
}

/** Label parts that describe the encode ("1080p", "WEB-DL", "H.264", "DDP"), not the size. */
function traits(name: string): string[] {
  return name.split(' · ').map(p => p.trim().toLowerCase()).filter(p => p && !/^[\d.]+\s*[kmgt]b$/i.test(p))
}

/** How much `source` resembles `pref`; 0 means not at all. */
export function sourceSimilarity(source: { name: string; release?: string }, pref: SourcePreference): number {
  if (pref.release && source.release && pref.release === source.release) return 1000
  let score = 0
  const group = pref.release ? releaseGroup(pref.release) : undefined
  if (group && source.release && releaseGroup(source.release) === group) score += 100
  const mine = traits(pref.name), theirs = traits(source.name)
  if (mine[0] && mine[0] === theirs[0]) score += 30 // resolution
  for (const t of theirs.slice(1)) if (mine.slice(1).includes(t)) score += 5
  if (pref.name === source.name) score += 10
  return score
}

/** Index of the source closest to `pref` (the better-ranked one on a tie), or -1 if none resembles it. */
export function closestSource(sources: { name: string; release?: string }[], pref: SourcePreference | null | undefined): number {
  if (!pref) return -1
  let best = -1, bestScore = 0
  sources.forEach((s, i) => {
    const score = sourceSimilarity(s, pref)
    if (score > bestScore) { best = i; bestScore = score }
  })
  return best
}
