// The home screen's "Recommended for you" row: ten titles, movies and shows mixed, built from what was recently
// watched and what is saved as a favourite, and never including a title that is already in either of those (or that
// has been watched at all). Mirrored in the iOS app (Models/Recommended.swift); ios/ParityTests checks both give the
// same answers (scripts/parity-vectors.ts).
//
//   1. Seeds: the newest recently watched and favourites, the recently watched counting for more.
//   2. Each seed has a list from TMDB (`/{type}/{id}/recommendations`), best first.
//   3. A title scores for every list it is in: higher for a heavier seed and a better place in its list.
//   4. Movies and shows are ranked on their own and then alternated, so the row is a mix (if one kind runs out, the
//      other fills the rest). Trending titles are the last list, with almost no weight, so they only fill gaps.

export const RECOMMENDED_COUNT = 10
/// How many titles from the viewer's history are asked about.
export const MAX_SEEDS = 8
/// What the filler list (trending) counts for: less than any real recommendation.
export const FALLBACK_WEIGHT = 0.05
const SEED_DECAY = 0.25
const RANK_DECAY = 0.15

/** "movie:123" or "tv:456". */
export type TitleKey = string

export interface Seed { key: TitleKey; weight: number }

/**
 * The titles to ask TMDB about, heaviest first. `recents` and `favorites` are title keys, newest first. A title in
 * both counts for both.
 */
export function seedsFrom(recents: TitleKey[], favorites: TitleKey[], max: number = MAX_SEEDS): Seed[] {
  const weight = new Map<TitleKey, number>()
  recents.forEach((key, i) => weight.set(key, (weight.get(key) ?? 0) + 2 / (1 + SEED_DECAY * i)))
  favorites.forEach((key, i) => weight.set(key, (weight.get(key) ?? 0) + 1 / (1 + SEED_DECAY * i)))
  return [...weight].map(([key, w]) => ({ key, weight: w }))
    .sort((a, b) => b.weight - a.weight || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
    .slice(0, max)
}

/** Every title that has any watch progress: "movie:123" stays, "tv:456:2:3" becomes "tv:456". */
export function watchedKeys(progressIds: string[]): Set<TitleKey> {
  const out = new Set<TitleKey>()
  for (const id of progressIds) {
    const [type, tmdbId] = id.split(':')
    if ((type === 'movie' || type === 'tv') && tmdbId) out.add(`${type}:${tmdbId}`)
  }
  return out
}

export interface RecCandidate { key: TitleKey; type: 'movie' | 'tv'; popularity: number }
export interface RecList<T> { weight: number; items: T[] }

/**
 * The row: up to `limit` titles from `lists` (one per seed, then the filler), none of them in `exclude`, movies and
 * shows alternating. A title in several lists comes first.
 */
export function pickRecommended<T extends RecCandidate>(lists: RecList<T>[], exclude: ReadonlySet<TitleKey>, limit: number = RECOMMENDED_COUNT): T[] {
  const scored = new Map<TitleKey, { item: T; score: number }>()
  for (const list of lists) {
    const inThisList = new Set<TitleKey>()
    list.items.forEach((item, place) => {
      if (exclude.has(item.key) || inThisList.has(item.key)) return
      inThisList.add(item.key)
      const entry = scored.get(item.key) ?? { item, score: 0 }
      entry.score += list.weight / (1 + RANK_DECAY * place)
      scored.set(item.key, entry)
    })
  }
  const ranked = [...scored.values()].sort((a, b) =>
    b.score - a.score || b.item.popularity - a.item.popularity || (a.item.key < b.item.key ? -1 : a.item.key > b.item.key ? 1 : 0))
  const movies = ranked.filter(r => r.item.type === 'movie')
  const shows = ranked.filter(r => r.item.type === 'tv')
  // The kind with the best title goes first (a movie, when they are level), then they take turns.
  let moviesTurn = (shows[0]?.score ?? -1) <= (movies[0]?.score ?? -1)
  const out: T[] = []
  let m = 0, s = 0
  while (out.length < limit && (m < movies.length || s < shows.length)) {
    const takeMovie = moviesTurn ? m < movies.length : s >= shows.length
    out.push(takeMovie ? movies[m++].item : shows[s++].item)
    moviesTurn = !moviesTurn
  }
  return out
}
