import type { MediaItem } from '@shared/types'
import { tmdb, type TvDetails } from '@/lib/tmdb'
import { airedSeasonsBy, type Schedule } from '@shared/released'
import { tvSchedule } from '@/lib/schedule'
import { usePlayer, type TvContext } from '@/stores/player'
import { toast, toastError } from '@/stores/ui'
import { itemLine } from '@/lib/errorReport'

/** The seasons that are out, with the episodes that have aired (not the ones listed for later). The release dates, when there are any, decide that. */
export const seasonsOf = (d: TvDetails, schedule?: Schedule | null) =>
  airedSeasonsBy(d.seasons, d.last_episode_to_air, schedule).filter(s => s.season_number > 0 && s.episode_count > 0).map(s => ({ seasonNumber: s.season_number, episodeCount: s.episode_count }))

/** Play straight from a card or the hero: movies start, shows resume. */
export async function quickPlay(item: MediaItem) {
  // Loaded lazily: lib/party imports this module, and the dialog imports lib/party.
  const { guardPartyLeave } = await import('../party/ConfirmDialog')
  return guardPartyLeave(`Playing ${item.title}`, () => { void startQuickPlay(item) })
}

async function startQuickPlay(item: MediaItem) {
  if (item.type === 'movie') { usePlayer.getState().playTmdb(item); return }
  try {
    const [d, schedule] = await Promise.all([tmdb<TvDetails>(`/tv/${item.tmdbId}`), tvSchedule(item.tmdbId)])
    const seasons = seasonsOf(d, schedule)
    if (!seasons.length) { toast('This show has no episodes out yet'); return }
    const ctx: TvContext = {
      seasons,
      season: item.resumeSeason ?? seasons[0].seasonNumber,
      episode: item.resumeEpisode ?? 1,
      episodeTitle: item.resumeTitle ?? null
    }
    usePlayer.getState().playTmdb(item, ctx)
  } catch (err) {
    toastError({ title: `Couldn’t start ${item.title}`, where: 'Quick play', doing: 'Loading the show’s seasons', item: itemLine(item), details: err })
  }
}
