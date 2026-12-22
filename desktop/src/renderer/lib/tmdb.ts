import type { MediaItem, MediaRow, MediaType } from '@shared/types'
import { useSettings } from '@/stores/settings'
import { isOut } from '@shared/released'
import { FALLBACK_WEIGHT, pickRecommended, seedsFrom, watchedKeys, watchedTitles, type RecCandidate, type RecList, type Seed, type WatchRecord } from '@shared/recommended'

export interface RawTmdbItem {
  id: number
  media_type?: string
  title?: string
  name?: string
  overview?: string
  poster_path?: string | null
  backdrop_path?: string | null
  vote_average?: number
  release_date?: string
  first_air_date?: string
  popularity?: number
  genre_ids?: number[]
  original_language?: string
  origin_country?: string[]
}

export interface TvSeason { season_number: number; name: string; episode_count: number; poster_path?: string | null; air_date?: string | null }
export interface TvDetails { id: number; name: string; seasons: TvSeason[]; number_of_seasons: number; genres?: { id: number; name: string }[]; last_episode_to_air?: { season_number: number; episode_number: number } | null }
export interface TvEpisode { episode_number: number; season_number: number; name: string; overview: string; still_path?: string | null; runtime?: number | null; air_date?: string }
export interface CastMember { id: number; name: string; character?: string; profile_path?: string | null }

export function tmdb<T>(path: string, params: Record<string, string | number | undefined> = {}): Promise<T> {
  const credential = useSettings.getState().credential.trim() || undefined
  return window.vela.tmdb(path, params, credential) as Promise<T>
}

/** A movie's length, an episode's, or the show's usual episode length, in minutes (null when TMDB has none). */
export async function runtimeMinutes(item: Pick<MediaItem, 'type' | 'tmdbId'>, tv: { season: number; episode: number } | null): Promise<number | null> {
  try {
    if (item.type === 'movie') return (await tmdb<{ runtime?: number | null }>(`/movie/${item.tmdbId}`))?.runtime || null
    const episode = tv ? await tmdb<{ runtime?: number | null }>(`/tv/${item.tmdbId}/season/${tv.season}/episode/${tv.episode}`).catch(() => null) : null
    if (episode?.runtime) return episode.runtime
    const show = await tmdb<{ episode_run_time?: number[] }>(`/tv/${item.tmdbId}`)
    return show?.episode_run_time?.find(m => m > 0) ?? null
  } catch { return null }
}

/** TMDB has no anime type: Animation (16) + Japanese language or origin. */
export function isAnimeRaw(raw: RawTmdbItem) {
  return !!raw.genre_ids?.includes(16) && (raw.original_language === 'ja' || !!raw.origin_country?.includes('JP'))
}

export function normalize(raw: RawTmdbItem, forced?: MediaType): MediaItem | null {
  const type = (forced ?? raw.media_type) as MediaType
  if (type !== 'movie' && type !== 'tv') return null
  const title = type === 'movie' ? raw.title : raw.name
  if (!raw.id || !title) return null
  return {
    tmdbId: String(raw.id),
    type,
    title,
    description: raw.overview || 'No overview is available from TMDB for this title.',
    posterPath: raw.poster_path ?? null,
    backdropPath: raw.backdrop_path ?? raw.poster_path ?? null,
    rating: typeof raw.vote_average === 'number' ? raw.vote_average : null,
    year: (raw.release_date || raw.first_air_date || '').slice(0, 4),
    popularity: raw.popularity ?? 0,
    anime: isAnimeRaw(raw)
  }
}

export function imageUrl(path: string | null | undefined, size: 'w185' | 'w300' | 'w342' | 'w500' | 'w780' | 'w1280' | 'original' = 'w500') {
  if (!path) return ''
  if (path.startsWith('http')) return path
  return `https://image.tmdb.org/t/p/${size}${path}`
}

export const itemKey = (i: Pick<MediaItem, 'type' | 'tmdbId'>) => `${i.type}:${i.tmdbId}`
export const isAnimeCatalog = (i: MediaItem) => i.tmdbId.startsWith('kai:')
export const animeSlug = (i: MediaItem) => (isAnimeCatalog(i) ? i.tmdbId.slice(4) : null)

export function dedupe(items: (MediaItem | null)[]): MediaItem[] {
  const seen = new Set<string>()
  return items.filter((i): i is MediaItem => !!i && !seen.has(itemKey(i)) && !!seen.add(itemKey(i)))
}

export async function loadHomeRows(hideAnime: boolean): Promise<MediaRow[]> {
  type Page = { results: RawTmdbItem[] }
  const [trending, mp, tp, mt, tt] = await Promise.all([
    tmdb<Page>('/trending/all/week'),
    tmdb<Page>('/movie/popular', { page: 1 }),
    tmdb<Page>('/tv/popular', { page: 1 }),
    tmdb<Page>('/movie/top_rated', { page: 1 }),
    tmdb<Page>('/tv/top_rated', { page: 1 })
  ])
  // Titles that aren't out yet are left out: there is nothing to play.
  const map = (p: Page, t?: MediaType) => dedupe(p.results.filter(r => isOut(r)).map(r => normalize(r, t))).filter(i => !hideAnime || !i.anime)
  return [
    { title: 'Trending this week', subtitle: 'Live from TMDB trending', items: map(trending) },
    { title: 'Popular movies', subtitle: 'Current TMDB movie results', items: map(mp, 'movie') },
    { title: 'Popular TV shows', subtitle: 'Current TMDB show results', items: map(tp, 'tv') },
    { title: 'Top rated movies', subtitle: 'Highly rated TMDB films', items: map(mt, 'movie') },
    { title: 'Top rated TV', subtitle: 'Highly rated TMDB series', items: map(tt, 'tv') }
  ].filter(r => r.items.length)
}

export async function searchTmdb(query: string, hideAnime: boolean): Promise<MediaItem[]> {
  const year = /\b(19|20)\d{2}\b/.exec(query)?.[0]
  const q = year ? query.replace(year, '').trim() : query
  const res = await tmdb<{ results: RawTmdbItem[] }>('/search/multi', { query: q || query, include_adult: 'false' })
  let items = dedupe(res.results.filter(r => isOut(r)).map(r => normalize(r))).filter(i => !hideAnime || !i.anime)
  if (year) items = [...items.filter(i => i.year === year), ...items.filter(i => i.year !== year)]
  // Light re-rank: exact / prefix title matches first, then popularity.
  const n = q.toLowerCase()
  const score = (i: MediaItem) => {
    const t = i.title.toLowerCase()
    return (t === n ? 3 : t.startsWith(n) ? 2 : t.includes(n) ? 1 : 0) * 1e6 + i.popularity
  }
  return year ? items : items.sort((a, b) => score(b) - score(a))
}

// ── "Recommended for you" ────────────────────────────────────────────
/** What TMDB recommended for one seed, kept for a while so the home screen doesn't ask again every time it is shown. */
const recommendationCache = new Map<string, { at: number; items: MediaItem[] }>()
const RECOMMENDATION_TTL_MS = 12 * 3600_000

async function recommendationsFor(seed: Seed): Promise<MediaItem[]> {
  const hit = recommendationCache.get(seed.key)
  if (hit && Date.now() - hit.at < RECOMMENDATION_TTL_MS) return hit.items
  const [type, id] = seed.key.split(':') as [MediaType, string]
  try {
    const page = await tmdb<{ results: RawTmdbItem[] }>(`/${type}/${id}/recommendations`, { page: 1 })
    // Not out yet, or with no picture to show, doesn't make the row.
    const items = dedupe(page.results.filter(r => isOut(r)).map(r => normalize(r, type))).filter(i => !!i.posterPath)
    recommendationCache.set(seed.key, { at: Date.now(), items })
    return items
  } catch {
    return [] // not remembered: the next look asks again
  }
}

export interface RecommendedInput {
  /** Titles recently opened: only used to tell which are anime. What was watched comes from progress. */
  recents: MediaItem[]
  favorites: MediaItem[]
  /** Every saved watch position ("movie:1", "tv:2:1:3"). */
  progress: WatchRecord[]
  /** Trending titles, to fill the row if the recommendations come to fewer than ten. */
  fallback: MediaItem[]
  hideAnime: boolean
}

const keyOf = (i: Pick<MediaItem, 'type' | 'tmdbId'>) => `${i.type}:${i.tmdbId}`
const candidate = (i: MediaItem): MediaItem & RecCandidate => Object.assign(i, { key: keyOf(i) })

/** Ten titles, movies and shows mixed, from what was really watched and favourited and not already in either. */
export async function loadRecommended(input: RecommendedInput): Promise<MediaItem[]> {
  const ownable = (i: MediaItem) => !isAnimeCatalog(i) && !i.anime
  const anime = new Set([...input.recents, ...input.favorites].filter(i => !ownable(i)).map(keyOf))
  // What was really watched (not just opened) is what the row is built from.
  const watched = watchedTitles(input.progress, anime).filter(w => !anime.has(w.key))
  const seeds = seedsFrom(watched, input.favorites.filter(ownable).map(keyOf))
  if (!seeds.length) return []
  // Nothing already watched or saved is recommended again. A title only opened, or watched for a minute, can still come up.
  const exclude = new Set<string>([...input.favorites.map(keyOf), ...watchedKeys(input.progress), ...seeds.map(s => s.key)])
  const fetched = await Promise.all(seeds.map(async seed => ({ seed, items: await recommendationsFor(seed) })))
  const shown = (i: MediaItem) => !input.hideAnime || !i.anime
  const lists: RecList<MediaItem & RecCandidate>[] = [
    ...fetched.map(({ seed, items }) => ({ weight: seed.weight, items: items.filter(shown).map(i => candidate({ ...i })) })),
    { weight: FALLBACK_WEIGHT, items: input.fallback.filter(shown).map(i => candidate({ ...i })) },
  ]
  // The row's items are plain titles: the ranking's helper field is dropped.
  return pickRecommended(lists, exclude).map(({ key: _key, ...item }) => item as MediaItem)
}
