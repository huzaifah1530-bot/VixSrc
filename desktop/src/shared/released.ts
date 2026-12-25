// What counts as "out yet". TMDB lists titles, seasons and episodes long before they exist (a movie announced for next
// year, a season with a date on the calendar), and nothing can be played from them. Mirrored in the iOS app
// (Models/Released.swift).
//
// Dates are TMDB's own "YYYY-MM-DD" (TVmaze's too, further down) and are compared with today's date where the viewer is, so something that comes
// out today is shown. Something with no date at all is shown: TMDB leaves the date off plenty of real, older titles,
// and hiding those would be worse than showing the odd placeholder.

/** Today as "YYYY-MM-DD" in the viewer's own time zone. */
export function todayLocal(now: Date = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0')
  return `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}`
}

/** A date that is still to come. Anything that isn't a full date is not "in the future". */
export function isFutureDate(date: string | null | undefined, today: string = todayLocal()): boolean {
  return !!date && /^\d{4}-\d{2}-\d{2}$/.test(date) && date > today
}

/** A movie or show from a TMDB list that is already out (or has no date). */
export function isOut(raw: { release_date?: string | null; first_air_date?: string | null }, today: string = todayLocal()): boolean {
  return !isFutureDate(raw.release_date || raw.first_air_date, today)
}

export interface SeasonLike { season_number: number; episode_count: number; air_date?: string | null }
export interface LastAired { season_number: number; episode_number: number }

/**
 * The seasons of a show that are out, with the episode counts of what has aired. TMDB counts every episode it
 * knows of, including the ones still to come, so the season being broadcast would offer episodes that don't exist yet.
 * `last` is the show's `last_episode_to_air`: seasons after it haven't started, and its own season stops there.
 * Season 0 (specials) is left alone.
 */
export function airedSeasons<S extends SeasonLike>(seasons: S[], last?: LastAired | null, today: string = todayLocal()): S[] {
  const lastSeason = last && last.season_number >= 1 ? last : null
  const out: S[] = []
  for (const s of seasons) {
    if (s.season_number >= 1) {
      if (isFutureDate(s.air_date, today)) continue
      if (lastSeason && s.season_number > lastSeason.season_number) continue
      if (lastSeason && s.season_number === lastSeason.season_number) {
        out.push({ ...s, episode_count: Math.min(s.episode_count, lastSeason.episode_number) })
        continue
      }
    }
    out.push(s)
  }
  return out
}

/** The episodes of a season that have aired. */
export function airedEpisodes<E extends { air_date?: string | null }>(episodes: E[], today: string = todayLocal()): E[] {
  return episodes.filter(e => !isFutureDate(e.air_date, today))
}

// TVmaze release dates. TMDB dates a show's episodes by one broadcast; for a streaming-first show that can be days
// after the episodes were actually released (Dexter: Resurrection is dated for Showtime's Sunday, but arrives on
// Paramount+ on Friday). Once a show is open, TVmaze's date for an episode decides whether it is out. Anything TVmaze
// has no date for falls back to TMDB's rule above, and with no TVmaze data at all nothing changes.
// Lists of titles (home, search) stay on TMDB: they don't need this and shouldn't make a request per title.

/** One episode's release date, as main sends it from TVmaze. */
export interface ScheduleEpisode { season: number; number: number; airdate: string }

/** TVmaze's dates by season number, then episode number. */
export type Schedule = Map<number, Map<number, string>>

/** The dates indexed for lookup, or null when there are none to go by. */
export function indexSchedule(list: ScheduleEpisode[] | null | undefined): Schedule | null {
  if (!Array.isArray(list)) return null
  const schedule: Schedule = new Map()
  for (const e of list) {
    if (!e || !Number.isInteger(e.season) || !Number.isInteger(e.number) || !/^\d{4}-\d{2}-\d{2}$/.test(e.airdate)) continue
    let season = schedule.get(e.season)
    if (!season) schedule.set(e.season, (season = new Map()))
    season.set(e.number, e.airdate)
  }
  return schedule.size ? schedule : null
}

/**
 * `airedSeasons`, with TVmaze's dates deciding which episodes of a season are out. For each season TVmaze knows, the
 * count is the last episode (up to TMDB's own count, since TMDB is what lists them) that TVmaze dates today or
 * earlier; an episode TVmaze has no date for is out when TMDB's rule says so. A season with no episode out is hidden.
 * Seasons TVmaze knows nothing of, and season 0, follow `airedSeasons`.
 */
export function airedSeasonsBy<S extends SeasonLike>(seasons: S[], last: LastAired | null | undefined, schedule: Schedule | null | undefined, today: string = todayLocal()): S[] {
  if (!schedule) return airedSeasons(seasons, last, today)
  const out: S[] = []
  for (const s of seasons) {
    const dates = s.season_number >= 1 ? schedule.get(s.season_number) : undefined
    if (!dates) { out.push(...airedSeasons([s], last, today)); continue }
    const byTmdb = airedSeasons([s], last, today)[0]?.episode_count ?? 0
    let count = 0
    for (let n = 1; n <= s.episode_count; n++) {
      const date = dates.get(n)
      if (date !== undefined ? !isFutureDate(date, today) : n <= byTmdb) count = n
    }
    if (count > 0) out.push({ ...s, episode_count: count })
  }
  return out
}

/** `airedEpisodes`, with TVmaze's date for an episode used in place of TMDB's when it has one. */
export function airedEpisodesBy<E extends { season_number?: number; episode_number: number; air_date?: string | null }>(episodes: E[], schedule: Schedule | null | undefined, today: string = todayLocal()): E[] {
  if (!schedule) return airedEpisodes(episodes, today)
  return episodes.filter(e => !isFutureDate(schedule.get(e.season_number ?? -1)?.get(e.episode_number) ?? e.air_date, today))
}
