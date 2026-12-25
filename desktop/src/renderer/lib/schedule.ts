import { indexSchedule, type Schedule } from '@shared/released'
import { tmdb } from './tmdb'

// TVmaze's release dates for a show (shared/released.ts says why). Asked for when a show is opened, played or
// downloaded from, never for the lists of titles.

const TTL = 5 * 60_000
const known = new Map<string, { at: number; schedule: Promise<Schedule | null> }>()

async function fetchSchedule(tmdbId: string, imdbId?: string | null): Promise<Schedule | null> {
  try {
    const imdb = imdbId ?? (await tmdb<{ imdb_id?: string | null }>(`/tv/${tmdbId}/external_ids`))?.imdb_id
    if (!imdb) return null
    return indexSchedule(await window.vela.tvmaze.episodes(imdb))
  } catch { return null }
}

/**
 * The show's TVmaze dates, or null when there are none to use (no IMDb id, not on TVmaze, offline). Never rejects,
 * so a caller can always fall back to TMDB's dates. Remembered briefly: a show's page, its Download dialog and
 * Play all ask for the same thing.
 */
export function tvSchedule(tmdbId: string, imdbId?: string | null): Promise<Schedule | null> {
  if (!/^\d+$/.test(tmdbId)) return Promise.resolve(null)
  const hit = known.get(tmdbId)
  if (hit && Date.now() - hit.at < TTL) return hit.schedule
  const schedule = fetchSchedule(tmdbId, imdbId)
  known.set(tmdbId, { at: Date.now(), schedule })
  // A failure isn't remembered: the next look tries again.
  void schedule.then(s => { if (!s && known.get(tmdbId)?.schedule === schedule) known.delete(tmdbId) })
  return schedule
}
