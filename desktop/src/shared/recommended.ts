// The home screen's "Recommended for you" row: ten titles, movies and shows mixed, built from what was
// actually watched and what is saved as a favourite, and never including a title that is already in either of those (or that
// has been properly watched). Mirrored in the iOS app (Models/Recommended.swift); ios/ParityTests checks both give the
// same answers (scripts/parity-vectors.ts).
//
//   1. Seeds: what was watched (most recently first) and favourites. A watched title counts up to twice a favourite, by
//      how much of it was really watched: opening a title or a few minutes of it counts for nothing or little, 20
//      minutes (10 for anime) or a finished episode or film counts in full, and further episodes add up to half as
//      much again. Watching something again adds nothing.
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

/** Watching this long (seconds) counts in full. Anime episodes are about half as long as other shows'. */
export const FULL_WATCH_SECONDS = 20 * 60
export const FULL_WATCH_SECONDS_ANIME = 10 * 60
/** Less than this (a click, a look at the first scene) doesn't count as watching at all. */
export const MIN_WATCH_SECONDS = 60
/** What a title with several episodes watched can add up to, at most (one full watch is 1). */
export const MAX_STRENGTH = 1.5
/** What a fully watched title counts for as a seed; a favourite counts 1. */
export const WATCHED_WEIGHT = 2
/** One saved watch position ("movie:1" or "tv:2:1:3"), with when it was last played (milliseconds). */
export interface WatchRecord { id: string; position: number; duration: number; completed: boolean; at: number }
export interface WatchedTitle { key: TitleKey; strength: number; at: number }
/** "movie:123" and "tv:456:2:3" give "movie:123" and "tv:456"; anything else gives null. */
export function titleKey(id: string): TitleKey | null {
  const [type, tmdbId] = id.split(':')
  return (type === 'movie' || type === 'tv') && tmdbId ? `${type}:${tmdbId}` : null
}
/**
 * The titles that were really watched, most recently first, with how much of each: 1 is a full watch (a finished
 * episode or film, or 20 minutes of one, 10 for the titles in `anime`), less for less, 0 (and so left out) for under
 * a minute. Episodes add up, to `MAX_STRENGTH`. An episode counts once, so playing it again adds nothing.
 */
export function watchedTitles(records: WatchRecord[], anime: ReadonlySet<TitleKey> = new Set()): WatchedTitle[] {
  // Each episode counts once, by the most of it that was watched.
  const episodes = new Map<string, { key: TitleKey; strength: number; at: number }>()
  for (const r of records) {
    const key = titleKey(r.id)
    if (!key) continue
    const full = anime.has(key) ? FULL_WATCH_SECONDS_ANIME : FULL_WATCH_SECONDS
    const strength = r.completed ? 1 : r.position >= MIN_WATCH_SECONDS ? Math.min(1, r.position / full) : 0
    if (strength <= 0) continue
    const seen = episodes.get(r.id)
    if (!seen || strength > seen.strength) episodes.set(r.id, { key, strength, at: Math.max(r.at, seen?.at ?? 0) })
  }
  const byTitle = new Map<TitleKey, WatchedTitle>()
  for (const { key, strength, at } of episodes.values()) {
    const entry = byTitle.get(key) ?? { key, strength: 0, at: 0 }
    entry.strength += strength
    entry.at = Math.max(entry.at, Number.isFinite(at) ? at : 0)
    byTitle.set(key, entry)
  }
  return [...byTitle.values()]
    .map(w => ({ ...w, strength: Math.min(w.strength, MAX_STRENGTH) }))
    .sort((a, b) => b.at - a.at || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
}
/** Every title that was really watched (see `watchedTitles`): these are not recommended again. */
export function watchedKeys(records: WatchRecord[]): Set<TitleKey> {
  return new Set(watchedTitles(records).map(w => w.key))
}
/**
 * The titles to ask TMDB about, heaviest first. `watched` comes from `watchedTitles` (most recent first) and
 * `favorites` is title keys, newest first. A title in both counts for both.
 */
export function seedsFrom(watched: WatchedTitle[], favorites: TitleKey[], max: number = MAX_SEEDS): Seed[] {
  const weight = new Map<TitleKey, number>()
  watched.forEach((w, i) => weight.set(w.key, (weight.get(w.key) ?? 0) + (WATCHED_WEIGHT * w.strength) / (1 + SEED_DECAY * i)))
  favorites.forEach((key, i) => weight.set(key, (weight.get(key) ?? 0) + 1 / (1 + SEED_DECAY * i)))
  return [...weight].map(([key, w]) => ({ key, weight: w }))
    .sort((a, b) => b.weight - a.weight || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
    .slice(0, max)
}export interface RecCandidate { key: TitleKey; type: 'movie' | 'tv'; popularity: number }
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
