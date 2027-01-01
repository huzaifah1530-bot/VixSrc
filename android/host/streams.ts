// resolveStreams, anime and skip for Android: the desktop's own resolvers (desktop/src/main/resolvers/streams.ts,
// resolvers/animekai.ts and skip.ts) and the `resolve-streams`, `anime:*` and `skip:*` handlers in main/index.ts,
// running over nativeFetch through build/nodeShims.ts. The Referer, Origin and User-Agent those modules set reach the
// site because every request they make goes through `fetch`, which is VelaHttp on the device; animekai.ts's
// MegaPlay decryption and CDN signing use host/shims/crypto.ts.
import { mergeSegmentSources, type AnimeIdentity } from '@shared/introSkip'
import { DEFAULT_TMDB_CREDENTIAL } from '../../desktop/src/core/tmdb'
import { resolveStreams } from '../../desktop/src/main/resolvers/streams'
import * as anime from '../../desktop/src/main/resolvers/animekai'
import { aniSkip, movieSkip, skipDb, skipDbAnimeId, tmdbAnimeId, tvSkip } from '../../desktop/src/main/skip'
import type { AndroidHost } from './index'

export function createStreams(): Pick<AndroidHost, 'resolveStreams' | 'anime' | 'skip'> {
  return {
    // main/index.ts: ipcMain.handle('resolve-streams', …)
    resolveStreams: (url) => resolveStreams(url),
    // main/index.ts: ipcMain.handle('anime:list' | 'anime:search' | 'anime:details' | 'anime:find-slug' | 'anime:streams', …)
    anime: {
      list: (base, path) => anime.list(base, path),
      search: (base, q) => anime.search(base, q),
      details: (base, slug) => anime.details(base, slug),
      findSlug: (base, title) => anime.findSlug(base, title),
      streams: (base, ids) => anime.streams(base, ids),
    },
    skip: {
      // main/index.ts: ipcMain.handle('skip:tv', …). The same coercion as the handler, which takes `unknown`.
      tv: (tmdbId: unknown, imdbId: unknown, season: unknown, episode: unknown, duration: unknown, title?: unknown, year?: unknown) =>
        tvSkip(String(tmdbId), String(imdbId), Number(season), Number(episode), Number(duration) || 0, String(title ?? '').slice(0, 200), String(year ?? '').slice(0, 10)),
      // main/index.ts: ipcMain.handle('skip:movie', …)
      movie: (imdbId: unknown, duration: unknown, title?: unknown, year?: unknown) =>
        movieSkip(String(imdbId), Number(duration) || 0, String(title ?? '').slice(0, 200), String(year ?? '').slice(0, 10)),
      // main/index.ts: ipcMain.handle('skip:anime', …). That handler's body is inline there, so it is copied here line
      // for line; change both together.
      anime: async (identity: unknown, episode: unknown, duration: unknown, credential?: unknown) => {
        const i = identity as AnimeIdentity | null
        if (!i || !Array.isArray(i.titles) || typeof i.type !== 'string') return []
        const clean: AnimeIdentity = {
          titles: i.titles.filter((t): t is string => typeof t === 'string').slice(0, 10).map(t => t.slice(0, 200)),
          type: i.type.slice(0, 20), aired: typeof i.aired === 'string' ? i.aired.slice(0, 10) : null,
          episodes: Number.isInteger(i.episodes) ? i.episodes : null
        }
        const length = Number(duration) || 0
        const ep = Number(episode)
        const verifiedId = await skipDbAnimeId(clean) ?? await tmdbAnimeId(clean, typeof credential === 'string' && credential ? credential : DEFAULT_TMDB_CREDENTIAL) ?? ''
        const primary = clean.type === 'movie'
          ? await skipDb(verifiedId, null, null, length)
          : Number.isInteger(ep) && ep > 0 ? await skipDb(verifiedId, 1, ep, length) : []
        if (primary.some(s => s.kind === 'intro') && primary.some(s => s.kind === 'outro')) return primary
        const fallback = await aniSkip(clean, String(episode).slice(0, 10), length)
        return mergeSegmentSources(length, primary, fallback)
      },
    },
  }
}
