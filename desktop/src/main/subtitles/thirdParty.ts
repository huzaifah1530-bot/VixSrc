// Third-party subtitles: SubDL (needs the user's key) and OpenSubtitles (Stremio's
// addon, no key). Used for every server: Torrentio files rank them by how well their
// release names match the playing file; other servers and anime have no release name,
// so they list them as the sites return them.
import type { ExternalSubtitle, ThirdPartyQuery } from '@shared/types'
import { DESKTOP_UA, getText } from '../http'
import { remoteSubtitle } from '../media/remux'
import { subdlSearch, subdlText, type SubdlCandidate } from './subdl'
import { trackSync, type SyncSource } from './sync'

interface OpenSubtitle {
  url?: string; lang?: string; movieReleaseName?: string; subtitleFileName?: string; releaseGroup?: string
  /** Frame rate of the release it was timed to, in thousandths (23976, 25000). */
  fpsMilli?: number
}

export interface ThirdPartyCandidates { open: OpenSubtitle[]; subdl: SubdlCandidate[] }

const MAX_OPEN_SUBTITLES = 6
const MAX_SUBDL = 6

async function fetchOpenSubtitles(path: string): Promise<OpenSubtitle[]> {
  try {
    const res = await fetch(`https://opensubtitles-v3.strem.io/subtitles/${path}.json`, {
      headers: { 'User-Agent': DESKTOP_UA, Accept: 'application/json' }, signal: AbortSignal.timeout(10_000)
    })
    const json = (await res.json()) as { subtitles?: OpenSubtitle[] }
    return (json.subtitles ?? []).filter(s => s.lang === 'eng' && typeof s.url === 'string' && /^https:\/\//.test(s.url))
  } catch { return [] }
}

/** "Show Name 2nd Season" → { name: "Show Name", season: 2 }: anime entries are one season each. */
export function animeSeason(title: string): { name: string; season: number } {
  const m = /^(.*?)[\s:,-]*(?:season\s*(\d{1,2})|(\d{1,2})(?:st|nd|rd|th)\s+season)\s*$/i.exec(title.trim())
  const season = m ? Number(m[2] ?? m[3]) : 0
  return m && m[1].trim() && season > 0 ? { name: m[1].trim(), season } : { name: title.trim(), season: 1 }
}

/** SubDL (when a key is set) and OpenSubtitles candidates for a title. Empty on any failure. */
export async function findThirdParty(q: ThirdPartyQuery): Promise<ThirdPartyCandidates> {
  if (q.anime) {
    // OpenSubtitles needs an IMDb id, which the anime catalogue doesn't have. The entry's own episode number
    // counts from 1 in its season, which the title says ("… 2nd Season").
    const { name, season } = animeSeason(q.anime.title)
    const target = { title: name, ...(q.anime.year ? { year: q.anime.year } : {}) }
    return { open: [], subdl: q.episode !== undefined ? await subdlSearch(target, season, q.episode) : await subdlSearch(target) }
  }
  const tv = q.season !== undefined && q.episode !== undefined
  if (!q.imdbId) return { open: [], subdl: [] }
  const path = tv ? `series/${q.imdbId}:${q.season}:${q.episode}` : `movie/${q.imdbId}`
  const [open, subdl] = await Promise.all([fetchOpenSubtitles(path), tv ? subdlSearch({ imdbId: q.imdbId }, q.season, q.episode) : subdlSearch({ imdbId: q.imdbId })])
  return { open, subdl }
}

const words = (s: string) => new Set(s.toLowerCase().split(/[^a-z0-9]+/).filter(w => w.length >= 3 && !/^(the|and|mkv|mp4|srt|zip)$/.test(w)))
/** Release group: "…WEB.H264-CAKES[EZTVx.to].mkv" → "cakes". */
const group = (s: string) => /-([a-z0-9]+)(?:\[[^\]]*\])?(?:\.[a-z0-9]{2,4})?\s*$/i.exec(s.trim())?.[1]?.toLowerCase()

/**
 * Orders subtitles by how well their release names match the playing file; same group first. `fps` (the
 * subtitle's release, and the playing file's) moves files timed to another frame rate (25 fps on a 23.976 fps
 * file) down: they run at another speed, which sync.ts can fix but a file made for this speed doesn't need.
 */
function byRelease<T>(release: string, items: T[], names: (t: T) => string[], fps?: { video: number; of: (t: T) => number | null }): { item: T; same: boolean }[] {
  const mine = words(release)
  const myGroup = group(release.split(' ').pop() ?? release)
  return items.map((item, i) => {
    const list = names(item)
    let score = 0
    for (const w of words(list.join(' '))) if (mine.has(w)) score++
    const same = !!myGroup && list.some(n => group(n) === myGroup || n.toLowerCase() === myGroup)
    const theirs = fps?.of(item)
    // Uploaders round (23.98, 24 for 23.976): only a real difference counts.
    const otherSpeed = !!fps && !!theirs && Math.abs(theirs / fps.video - 1) > 0.02
    return { item, i, score: score + (same ? 10 : 0) - (otherSpeed ? 6 : 0), same }
  }).sort((a, b) => b.score - a.score || a.i - b.i)
}

/**
 * The tracks to offer for the playing file, best match first (the source's own order when `release` is empty).
 * `anchor` ties the downloaded subtitles to the playing file or title, so they're dropped when it changes.
 * With `sync` (a Torrentio file main can read), every track is downloaded by main and lined up with the file
 * when the viewer turns it on (sync.ts).
 */
export async function thirdPartyTracks(c: ThirdPartyCandidates, release: string, anchor: string, sync?: SyncSource): Promise<ExternalSubtitle[]> {
  const fps = sync?.plan.fps ?? null
  const subdl = await Promise.all(byRelease(release, c.subdl, x => x.releases).slice(0, MAX_SUBDL).map(async ({ item, same }, i): Promise<ExternalSubtitle> => {
    const label = `English · SubDL ${i + 1}${same ? ' (this release)' : ''}${item.hi ? ' · SDH' : ''}`
    return { label, url: await remoteSubtitle(anchor, () => subdlText(item), sync && trackSync(sync, label)), referer: '', origin: 'third-party' }
  }))
  const seen = new Set<string>()
  const ranked = byRelease(release, c.open, s => [s.movieReleaseName ?? '', s.subtitleFileName ?? '', s.releaseGroup ?? ''],
    fps ? { video: fps, of: s => (s.fpsMilli ? s.fpsMilli / 1000 : null) } : undefined)
    .filter(x => !seen.has(x.item.url!) && !!seen.add(x.item.url!))
    .slice(0, MAX_OPEN_SUBTITLES)
  const open = await Promise.all(ranked.map(async ({ item, same }, i): Promise<ExternalSubtitle> => {
    const label = `English · OpenSubtitles ${i + 1}${same ? ' (this release)' : ''}`
    const url = sync
      ? await remoteSubtitle(anchor, () => getText(item.url!, { 'User-Agent': DESKTOP_UA }, 15_000), trackSync(sync, label))
      : item.url!
    return { label, url, referer: '', origin: 'third-party' }
  }))
  return [...subdl, ...open]
}

/** A track that can be fetched as text: for saving one with a download. */
export interface ThirdPartyChoice { label: string; load: () => Promise<string> }

/** The same tracks as `thirdPartyTracks`, in the same order and with the same names, each with a way to fetch its text. */
export function thirdPartyChoices(c: ThirdPartyCandidates, release: string): ThirdPartyChoice[] {
  const subdl = byRelease(release, c.subdl, x => x.releases).slice(0, MAX_SUBDL).map(({ item, same }, i): ThirdPartyChoice => ({
    label: `English · SubDL ${i + 1}${same ? ' (this release)' : ''}${item.hi ? ' · SDH' : ''}`,
    load: () => subdlText(item)
  }))
  const seen = new Set<string>()
  const open = byRelease(release, c.open, s => [s.movieReleaseName ?? '', s.subtitleFileName ?? '', s.releaseGroup ?? ''])
    .filter(x => !seen.has(x.item.url!) && !!seen.add(x.item.url!))
    .slice(0, MAX_OPEN_SUBTITLES)
    .map(({ item, same }, i): ThirdPartyChoice => ({
      label: `English · OpenSubtitles ${i + 1}${same ? ' (this release)' : ''}`,
      load: async () => {
        const res = await fetch(item.url!, { headers: { 'User-Agent': DESKTOP_UA }, signal: AbortSignal.timeout(15_000) })
        if (!res.ok) throw new Error(`OpenSubtitles returned HTTP ${res.status}.`)
        return res.text()
      }
    }))
  return [...subdl, ...open]
}

/** For the player on a non-Torrentio server or an anime episode (validated: it comes from the renderer). */
export async function thirdPartyFor(raw: unknown): Promise<ExternalSubtitle[]> {
  const q = (raw ?? {}) as Record<string, unknown>
  const int = (v: unknown) => (typeof v === 'number' && Number.isInteger(v) && v >= 0 && v < 100_000 ? v : undefined)
  const season = int(q.season), episode = int(q.episode)
  const query: ThirdPartyQuery = {}
  if (q.anime && typeof q.anime === 'object') {
    const a = q.anime as Record<string, unknown>
    if (typeof a.title !== 'string' || !a.title.trim() || a.title.length > 200) return []
    query.anime = { title: a.title, ...(typeof a.year === 'string' && /^\d{4}$/.test(a.year) ? { year: a.year } : {}) }
    if (episode !== undefined) query.episode = episode
  } else if (typeof q.imdbId === 'string' && /^tt\d{5,10}$/.test(q.imdbId)) {
    if ((season === undefined) !== (episode === undefined)) return []
    query.imdbId = q.imdbId
    if (season !== undefined) { query.season = season; query.episode = episode }
  } else return []
  const found = await findThirdParty(query)
  return thirdPartyTracks(found, '', `third-party:${query.imdbId ?? query.anime?.title}:${season ?? ''}:${episode ?? ''}`)
}
