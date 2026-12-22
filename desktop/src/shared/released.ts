// What counts as "out yet". TMDB lists titles, seasons and episodes long before they exist (a movie announced for next
// year, a season with a date on the calendar), and nothing can be played from them. Mirrored in the iOS app
// (Models/Released.swift).
//
// Dates are TMDB's own "YYYY-MM-DD" and are compared with today's date where the viewer is, so something that comes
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
