// Playback orchestration (port of the iOS CatalogViewModel / AnimeViewModel
// playback paths). Components only render this state; all source choice,
// fallback and progress keys live here.
import { create } from 'zustand'
import type { AnimeDetails, AnimeEpisode, ExternalSubtitle, MediaItem, OfflineDownload, ResolvedStream, ThirdPartyQuery } from '@shared/types'
import { isTorrentio, useSettings } from './settings'
import { serverLabel, shownServerIndices, useDebridLink } from './debridLink'
import { useLibrary } from './library'
import { toast } from './ui'
import { animeSlug, imageUrl, runtimeMinutes, tmdb } from '@/lib/tmdb'
import { closestSource } from '@shared/sourceMatch'
import { recommendedIndex } from '@/lib/recommend'
import { capDetail, capMessage, exceedsCap } from '@shared/tunnel'
import { MAX_SOURCE_PREFS, serverKey } from '@shared/sync'
import { titleSettingsOf } from './titleSettings'
import { showKey } from '@shared/introSkip'
import { useDock } from './dock'
import { looksLikeHls } from '@shared/resumeHls'
import { mediaItemOf, useOffline } from './offline'

/** A Torrentio source whose Real-Debrid link hasn't been fetched yet. */
export const sourcePending = (s?: ResolvedStream | null) => !!s?.debrid && s.url === s.id
const ipcMessage = (err: unknown) => (err as Error).message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '')

export interface TvContext {
  seasons: { seasonNumber: number; episodeCount: number }[]
  season: number
  episode: number
  episodeTitle?: string | null
}

export interface AnimeContext {
  details: AnimeDetails
  episode: AnimeEpisode
  serverIndex: number
  slugs: Record<number, string>
}

interface PlayerState {
  open: boolean
  /** Playing in the corner while the user browses (the player stays mounted). */
  minimized: boolean
  /** Laid over the details page's picture instead of filling the window. */
  docked: boolean
  kind: 'tmdb' | 'anime'
  item: MediaItem | null
  subtitle: string | null
  tv: TvContext | null
  anime: AnimeContext | null
  serverIndex: number
  sources: ResolvedStream[]
  sourceIndex: number
  /** SubDL / OpenSubtitles tracks for the title, shared by every source of a non-Torrentio server or anime episode (Torrentio's come with each source). */
  thirdParty: ExternalSubtitle[]
  embedUrl: string | null
  resolving: boolean
  status: string | null
  error: string | null
  progressId: string
  resumeAt: number
  rejected: string[]
  /** increments every time a new source should be (re)loaded */
  loadToken: number
  /** Megabits a second this Vela Tunnel password may stream (Torrentio); null when there's no cap. Files above it are unavailable. */
  capMbps: number | null
  /** Resume cache: this episode's saved copy is playing while its stream is being found. */
  instant: { id: string; url: string; key: string; release: string; format: string; source?: string | null } | null
  /** Playing a download from this PC: its id, and the show's downloaded episodes in order (for Next). */
  offline: { id: string; queue: string[] } | null

  playTmdb: (item: MediaItem, tv?: TvContext | null, serverIndex?: number) => void
  /** Plays a finished download, with no connection needed. */
  playOffline: (download: OfflineDownload) => void
  playAnime: (item: MediaItem, details: AnimeDetails, episode: AnimeEpisode, serverIndex?: number, slugs?: Record<number, string>) => void
  selectServer: (index: number) => void
  /** `recommended`: the Recommended row was picked, so the title stays on whatever is recommended. */
  selectSource: (index: number, recommended?: boolean) => void
  rejectCurrent: (reason?: string) => void
  /**
   * The resume cache couldn't play the current source: delete the saved copy and play the stream itself, from where
   * the viewer is. False when the source wasn't going through the cache.
   */
  bypassCache: () => boolean
  adoptSniffed: (url: string, referer?: string) => void
  reload: () => void
  next: () => void
  hasNext: () => boolean
  /** Leave the full player but keep watching in the mini-player. */
  minimize: () => void
  expand: () => void
  /** The page's picture scrolled away or the page was left: carry on in the corner. */
  undockToMini: () => void
  /** The page's picture is back in view: carry on inside the page. */
  redock: () => void
  close: () => void
}

let generation = 0
/** Torrentio files that failed while being read through the quick resume: played directly from then on. */
const cacheBypassed = new Set<string>()
let preferredAudio: 'Sub' | 'Dub' = 'Sub'
let preferredQuality = 'Auto'

const resumeFor = (id: string) => {
  const p = useLibrary.getState().watchProgress.find(x => x.id === id)
  return p && p.position > 0 && p.duration > 0 && p.position / p.duration < 0.95 ? p.position : 0
}

function embedFor(item: MediaItem, tv: TvContext | null, index: number): string | null {
  const s = useSettings.getState().servers[index]
  if (!s) return null
  const base = s.base.replace(/\/+$/, '')
  return item.type === 'movie' ? `${base}/movie/${item.tmdbId}` : tv ? `${base}/tv/${item.tmdbId}/${tv.season}/${tv.episode}` : null
}

/** Torrentio found nothing Real-Debrid already has (same text as iOS). */
export const NOT_CACHED = 'Real-Debrid doesn’t have this yet. Try another server.'

/** One remembered source per movie / show (not per episode). */
const sourcePrefKey = (item: MediaItem) => `${item.type}:${item.tmdbId}`

export const usePlayer = create<PlayerState>((set, get) => {
  /**
   * Torrentio files: what's recommended for this connection when the title is set to that (or nothing was chosen
   * yet), else the file closest to the one last chosen for this title on this server. Other lists start on the top one.
   */
  const preferredIndex = (sources: ResolvedStream[]) => {
    const { item, kind, serverIndex } = get()
    const server = useSettings.getState().servers[serverIndex]
    const pref = item ? useSettings.getState().sourcePrefs?.[sourcePrefKey(item)] : undefined
    const mine = !!pref && !!server && pref.server === serverKey(server.base) ? pref : undefined
    const recommended = kind === 'tmdb' && sources.some(s => s.debrid) && (!mine || mine.recommended) ? recommendedIndex(sources) : -1
    const wanted = recommended >= 0 ? recommended
      : !item || kind !== 'tmdb' || !server || !mine ? 0 : Math.max(0, closestSource(sources, mine))
    // A file the tunnel password's cap rules out is never picked for the viewer.
    return sources[wanted]?.capped ? Math.max(0, sources.findIndex(s => !s.capped)) : wanted
  }

  /** The viewer chose `source`: remember it for this movie / show (`recommended`: they chose the Recommended row). */
  const rememberSource = (source: ResolvedStream, recommended = false) => {
    const { item, kind, serverIndex } = get()
    const server = useSettings.getState().servers[serverIndex]
    if (!item || kind !== 'tmdb' || !server) return
    const key = sourcePrefKey(item)
    const prefs = { ...useSettings.getState().sourcePrefs }
    delete prefs[key]
    // The server's address, not its id: ids differ between devices before they first sync.
    prefs[key] = { server: serverKey(server.base), name: source.name, ...(source.release ? { release: source.release.slice(0, 1000) } : {}), ...(recommended ? { recommended: true } : {}) }
    // Oldest first in insertion order: keep the most recent ones.
    const keys = Object.keys(prefs)
    for (const k of keys.slice(0, Math.max(0, keys.length - MAX_SOURCE_PREFS))) delete prefs[k]
    useSettings.getState().set({ sourcePrefs: prefs })
  }

  /** Inline on the details page when it's open for this title; a viewer already in the full window stays there. */
  /** A new title starts on a server the viewer can see: not the Torrentio server while nothing is linked. */
  const shownStart = (index: number) => {
    const shown = shownServerIndices(useSettings.getState().servers, useDebridLink.getState().via)
    return shown.includes(index) ? index : (shown[0] ?? 0)
  }

  const dockFor = (item: MediaItem) => {
    const s = get()
    if (s.open && !s.minimized && !s.docked) return false
    return useDock.getState().key === showKey(item)
  }

  const resetPlayback = (keepFiles = false) => {
    generation++
    window.vela.setPlaybackHeaders(null)
    window.vela.torrentio.release(keepFiles)
    return { sources: [], sourceIndex: 0, thirdParty: [], embedUrl: null, resolving: false, status: null, error: null, rejected: [], instant: null }
  }

  /** Looks up third-party subtitles in the background: playback never waits for them, and a failed lookup just leaves the list empty. */
  const loadThirdParty = async (gen: number, query: () => Promise<ThirdPartyQuery | null>) => {
    try {
      const q = await query()
      if (!q || gen !== generation) return
      const thirdParty = await window.vela.subtitles.thirdParty(q)
      if (gen === generation) set({ thirdParty })
    } catch { /* none */ }
  }

  const resumeOn = () => useSettings.getState().resumeCache !== false

  /**
   * Android's WebView can't send a stream's Referer / Origin / User-Agent, and the player, the auto-captions player
   * and the segment reader must share one download, so there every server stream plays through VelaMedia's local
   * session, Quick Resume on or off (with it off, nothing is kept when the video closes).
   */
  const viaLocalSession = () => window.vela.platform === 'android'

  /** A stream or file from a server or anime: plays through the resume cache. (Torrentio files go through it in main.) */
  const cacheable = (src: ResolvedStream) => (resumeOn() || viaLocalSession()) && !src.debrid && !src.offline && !src.resumeId && !!get().progressId && /^https?:/i.test(src.url)

  /** Which source a stream is, the same on every resolve (not its address: tokens change). See the resume cache. */
  const sourceIdentity = (src: ResolvedStream) => {
    const { kind, serverIndex, anime } = get()
    const server = kind === 'anime' ? useSettings.getState().animeServers[anime?.serverIndex ?? 0] : useSettings.getState().servers[serverIndex]
    return [kind, server?.id ?? '', src.name, src.audio ?? '', src.quality ?? ''].join('|')
  }

  /** The listed source the saved copy playing came from, or -1. */
  const savedSourceIndex = (sources: ResolvedStream[]) => {
    const saved = get().instant
    return saved?.source ? sources.findIndex(s => sourceIdentity(s) === saved.source) : -1
  }

  /** What a file plays as, from its address when the server didn't say. */
  const fileFormat = (src: ResolvedStream) => src.format ?? (/\.webm(\?|$)/i.test(src.url) ? 'webm' : /\.mkv(\?|$)/i.test(src.url) ? 'mkv' : 'mp4')

  /**
   * Plays a stream or file through the resume cache, which keeps what is downloaded. When this episode's saved copy is
   * already playing (see `startInstant`), the stream is handed to it and nothing restarts. If the cache can't be used
   * the stream plays directly.
   */
  const loadCached = async (index: number, src: ResolvedStream) => {
    const gen = generation
    const { progressId: key, resumeAt, instant } = get()
    const hls = src.format === 'hls' || looksLikeHls(src.url)
    const source = sourceIdentity(src)
    if (instant && instant.key === key) {
      // A saved copy of the same kind carries on into the stream; another kind can't, and stops. Nor can another
      // source's segments (another server, Sub instead of Dub, another quality): they'd play as this one's.
      if ((instant.format === 'hls') === hls && (!hls || !instant.source || instant.source === source)) {
        window.vela.resumeCache.attach(instant.id, src.url, src.requestHeaders, hls ? source : undefined)
        // The player keeps the local address, so it doesn't reload.
        set(s => ({
          sourceIndex: index, error: null, instant: null,
          sources: s.sources.map((x, i) => (i === index ? { ...x, url: instant.url, format: instant.format as ResolvedStream['format'], resumeId: instant.id, saved: true, origin: { url: src.url, headers: src.requestHeaders } } : x))
        }))
        return
      }
      dropInstant()
    }
    set({ sourceIndex: index, error: null })
    const format = hls ? 'hls' as const : fileFormat(src)
    const started = hls
      ? await window.vela.resumeCache.begin(key, src.url, src.requestHeaders, resumeAt, source).catch(() => null)
      : await window.vela.resumeCache.beginFile(key, src.url, src.requestHeaders, resumeAt, format).catch(() => null)
    // Another source or title was chosen while this was starting.
    if (gen !== generation || get().sourceIndex !== index || get().sources[index]?.id !== src.id) {
      if (started) window.vela.resumeCache.finish(started.id, resumeAt, 0)
      return
    }
    set(s => ({
      loadToken: s.loadToken + 1,
      sources: started ? s.sources.map((x, i) => (i === index ? { ...x, url: started.url, format, resumeId: started.id, origin: { url: src.url, headers: src.requestHeaders } } : x)) : s.sources
    }))
  }

  /** Plays this episode's saved copy at once (any server, any kind of stream), while its stream is being found. */
  const startInstant = async (gen: number) => {
    if (!resumeOn() || get().offline) return
    const { progressId: key, resumeAt, kind, serverIndex } = get()
    if (!key) return
    const saved = await window.vela.resumeCache.instant(key, resumeAt).catch(() => null)
    if (!saved) return
    // A Torrentio server's copy is a particular file (it has a release name); any other server's isn't.
    const torrentio = kind === 'tmdb' && isTorrentio(useSettings.getState().servers[serverIndex])
    const fits = torrentio === !!saved.release
    // The stream was found first, or something else was chosen: the saved copy is not wanted now.
    if (!fits || gen !== generation || get().sources.length > 0 || get().embedUrl || get().error) { window.vela.resumeCache.finish(saved.id, resumeAt, 0); return }
    set(s => ({
      instant: { id: saved.id, url: saved.url, key, release: saved.release, format: saved.format, source: saved.source ?? null },
      sources: [{
        id: 'resume-cache', name: 'Saved copy', url: saved.url, requestHeaders: {}, subtitles: [], format: saved.format as ResolvedStream['format'],
        resumeId: saved.id, saved: true, ...(torrentio ? { debrid: true, release: saved.release } : {})
      }],
      sourceIndex: 0, error: null, loadToken: s.loadToken + 1
    }))
  }

  /** The stream couldn't be found while its saved copy played (or it's another kind): stop the copy, which would only play out and stall. */
  const dropInstant = () => {
    const inst = get().instant
    if (!inst) return
    window.vela.resumeCache.finish(inst.id, get().resumeAt, 0)
    set(s => ({ instant: null, sources: s.sources.filter(x => x.resumeId !== inst.id), loadToken: s.loadToken + 1 }))
  }

  /**
   * A source that isn't playing goes back to how it was listed. The local address it was given ends with its playback
   * (the cache session is finished, the converter stopped), so choosing it again sets it up afresh.
   */
  const asListed = (x: ResolvedStream): ResolvedStream => {
    if (x.id === 'resume-cache') return x
    if (x.origin) return { ...x, url: x.origin.url, requestHeaders: x.origin.headers, resumeId: undefined, saved: undefined, origin: undefined }
    if (x.debrid && !sourcePending(x)) return { ...x, url: x.id, resumeId: undefined, saved: undefined }
    return x
  }

  const loadSource = (index: number) => {
    if (get().sources.some((x, i) => i !== index && asListed(x) !== x)) set(s => ({ sources: s.sources.map((x, i) => (i === index ? x : asListed(x))) }))
    const src = get().sources[index]
    if (!src) return
    // Main injects these on every media/xhr request from the UI while playing.
    window.vela.setPlaybackHeaders(Object.keys(src.requestHeaders).length ? src.requestHeaders : null)
    if (cacheable(src)) { void loadCached(index, src); return }
    // The saved segments of this very file are playing: find the file without stopping them.
    const saved = get().instant
    if (saved && src.debrid && !!saved.release && src.release === saved.release && sourcePending(src)) {
      set({ sourceIndex: index, error: null })
      prepareDebrid(index, src.id)
      return
    }
    // Bumping loadToken also stops whatever was playing while the link is fetched.
    set(s => ({ sourceIndex: index, error: null, loadToken: s.loadToken + 1 }))
    if (sourcePending(src)) prepareDebrid(index, src.id)
  }

  /** Asks Real-Debrid (through Torrentio, in main) for this file's link, then plays it. */
  const prepareDebrid = async (index: number, id: string) => {
    const gen = generation
    const still = () => gen === generation && get().sourceIndex === index && get().sources[index]?.id === id
    set({ resolving: true, status: 'Getting the video ready…' })
    try {
      const { url, format, subtitles, resumeId } = await window.vela.torrentio.resolve(id, resumeOn() && !cacheBypassed.has(id) ? get().progressId : undefined)
      if (!still()) return
      // The file took over the saved segments that were already playing (same local address): nothing to reload.
      const saved = get().instant
      const tookOver = !!saved && saved.url === url
      set(s => ({
        resolving: false, status: null, instant: null,
        loadToken: tookOver ? s.loadToken : s.loadToken + 1,
        // Another file than the saved one: carry on from where the viewer got to, not where the title was opened.
        ...(saved && !tookOver ? { resumeAt: resumeFor(s.progressId) } : {}),
        sources: s.sources.map((x, i) => (i === index ? { ...x, url, format, subtitles, resumeId, saved: tookOver } : x))
      }))
    } catch (err) {
      if (!still()) return
      set({ resolving: false, status: null })
      get().rejectCurrent(ipcMessage(err))
    }
  }

  const resolveTorrentio = async (gen: number, item: MediaItem, tv: TvContext | null, name: string) => {
    set({ resolving: true, status: 'Finding sources…', embedUrl: null, sources: [] })
    try {
      if (item.type === 'tv' && !tv) throw new Error('Choose an episode first.')
      const ids = await tmdb<{ imdb_id?: string | null }>(`/${item.type}/${item.tmdbId}/external_ids`)
      if (gen !== generation) return
      if (!ids?.imdb_id) throw new Error('TMDB has no IMDb id for this title, which Torrentio needs.')
      // The title's length turns each file's size into a bitrate for the list.
      const [listed, minutes, account] = await Promise.all([
        item.type === 'tv' && tv
          ? window.vela.torrentio.streams(ids.imdb_id, tv.season, tv.episode)
          : window.vela.torrentio.streams(ids.imdb_id),
        runtimeMinutes(item, tv),
        window.vela.debrid.status().catch(() => null)
      ])
      if (gen !== generation) return
      // Through a Vela Tunnel a password can be capped: files that need more than that are unavailable.
      const cap = account?.tunnel?.capMbps ?? null
      const sources = listed.map(s => {
        const withRate = s.sizeBytes && minutes ? { ...s, mbps: (s.sizeBytes * 8) / (minutes * 60) / 1e6 } : s
        return exceedsCap(withRate.mbps, cap) ? { ...withRate, capped: true } : withRate
      })
      if (!sources.length) throw new Error(NOT_CACHED)
      set({ capMbps: cap })
      if (cap !== null && sources.every(s => s.capped)) throw new Error(`${capDetail(cap)}. Every file for this title is above that, so none can play.`)
      set({ resolving: false, status: null, sources })
      // Saved segments are playing: carry on with the file they came from, if it is still listed.
      const saved = get().instant
      const same = saved?.release ? sources.findIndex(s => s.release === saved.release && !s.capped) : -1
      if (saved && same < 0) dropInstant()
      loadSource(same >= 0 ? same : preferredIndex(sources))
    } catch (err) {
      if (gen === generation) { dropInstant(); set({ resolving: false, status: null, error: `${name}: ${ipcMessage(err)}` }) }
    }
  }

  const resolveTmdb = async () => {
    const { item, tv, serverIndex } = get()
    if (!item) return
    const gen = ++generation
    const server = useSettings.getState().servers[serverIndex]
    if (isTorrentio(server)) { await resolveTorrentio(gen, item, tv, serverLabel(server, useDebridLink.getState().via)); return }
    const url = embedFor(item, tv, serverIndex)
    if (!url) { set({ error: 'No servers configured. Add one in Settings.' }); return }
    loadThirdParty(gen, async () => {
      const ids = await tmdb<{ imdb_id?: string | null }>(`/${item.type}/${item.tmdbId}/external_ids`)
      if (!ids?.imdb_id) return null
      return item.type === 'tv' && tv ? { imdbId: ids.imdb_id, season: tv.season, episode: tv.episode } : { imdbId: ids.imdb_id }
    })
    set({ resolving: true, status: `Finding a stream on ${serverLabel(useSettings.getState().servers[serverIndex], useDebridLink.getState().via)}…`, embedUrl: null, sources: [] })
    let sources: ResolvedStream[] = []
    try { sources = await window.vela.resolveStreams(url) } catch { /* fall back to embed */ }
    if (gen !== generation) return
    if (sources.length) {
      set({ resolving: false, status: null, sources })
      const saved = savedSourceIndex(sources)
      loadSource(saved >= 0 ? saved : preferredIndex(sources))
    } else {
      dropInstant()
      set({ resolving: false, status: null, embedUrl: url })
    }
  }

  const resolveAnime = async () => {
    const { anime } = get()
    if (!anime) return
    const gen = ++generation
    const server = useSettings.getState().animeServers[anime.serverIndex]
    if (!server) { set({ error: 'No anime servers configured.' }); return }
    set({ resolving: true, status: `Loading episode ${anime.episode.number}…` })
    const number = Math.floor(Number(anime.episode.number) || 0)
    loadThirdParty(gen, async () => {
      const { identity } = anime.details
      return {
        anime: { title: anime.details.show.title, ...(identity?.aired && /^\d{4}/.test(identity.aired) ? { year: identity.aired.slice(0, 4) } : {}) },
        ...(identity?.type !== 'movie' && number > 0 ? { episode: number } : {})
      }
    })
    try {
      const sources = await window.vela.anime.streams(server.base, anime.episode.ids)
      if (gen !== generation) return
      // The show's own Sub / Dub choice (Show Settings) wins over the last one picked in the player.
      const titleSettings = titleSettingsOf(get().item)
      const audio = titleSettings?.audio.enabled ? titleSettings.audio.track : preferredAudio
      const idx = Math.max(0,
        sources.findIndex(s => s.audio === audio && s.quality === preferredQuality) >= 0
          ? sources.findIndex(s => s.audio === audio && s.quality === preferredQuality)
          : sources.findIndex(s => s.audio === audio))
      set({ resolving: false, status: null, sources })
      // The saved copy playing came from one of these (its Sub / Dub and quality): carry on with that one.
      const saved = savedSourceIndex(sources)
      loadSource(saved >= 0 ? saved : idx)
    } catch (err) {
      if (gen !== generation) return
      dropInstant()
      set({ resolving: false, status: null, error: `${server.name}: ${(err as Error).message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '')}` })
    }
  }

  return {
    open: false, minimized: false, docked: false, kind: 'tmdb', item: null, subtitle: null, tv: null, anime: null,
    serverIndex: 0, sources: [], sourceIndex: 0, thirdParty: [], embedUrl: null, resolving: false,
    status: null, error: null, progressId: '', resumeAt: 0, rejected: [], loadToken: 0, capMbps: null, instant: null, offline: null,

    playTmdb: (item, tv = null, serverIndex) => {
      const progressId = item.type === 'movie' || !tv ? `movie:${item.tmdbId}` : `tv:${item.tmdbId}:${tv.season}:${tv.episode}`
      const subtitle = tv ? `S${tv.season} · E${tv.episode}${tv.episodeTitle ? ' · ' + tv.episodeTitle : ''}` : item.year || null
      useLibrary.getState().addRecent(item, tv?.season, tv?.episode, tv?.episodeTitle)
      // Another episode of the same show keeps its server; a new title starts
      // on the first server in Settings (the user's order).
      const sameTitle = get().kind === 'tmdb' && get().item?.tmdbId === item.tmdbId && get().item?.type === item.type
      // The same episode again (Reload, Try again): what was downloaded of it is kept.
      const again = get().open && get().progressId === progressId
      set({
        docked: dockFor(item), ...resetPlayback(again), open: true, minimized: false, kind: 'tmdb', item, tv, anime: null, subtitle,
        serverIndex: shownStart(serverIndex ?? (sameTitle && !get().offline ? get().serverIndex : 0)),
        progressId, resumeAt: resumeFor(progressId), offline: null
      })
      if (get().serverIndex >= useSettings.getState().servers.length) set({ serverIndex: 0 })
      window.vela.resumeCache.describe(progressId, item.title, imageUrl(item.posterPath, 'w185'))
      resolveTmdb()
      void startInstant(generation)
    },

    playOffline: download => {
      const item = mediaItemOf(download.title)
      const ep = download.episode
      const progressId = ep ? `tv:${item.tmdbId}:${ep.season}:${ep.episode}` : `movie:${item.tmdbId}`
      const tv: TvContext | null = ep ? { seasons: [], season: ep.season, episode: ep.episode, episodeTitle: ep.name || null } : null
      useLibrary.getState().addRecent(item, ep?.season, ep?.episode, ep?.name || null)
      const again = get().open && get().progressId === progressId
      // Next goes through the show's other finished downloads, in order.
      const queue = ep ? useOffline.getState().list
        .filter(d => d.state === 'done' && d.episode && d.title.type === 'tv' && d.title.tmdbId === item.tmdbId)
        .sort((a, b) => a.episode!.season - b.episode!.season || a.episode!.episode - b.episode!.episode)
        .map(d => d.id) : []
      set({
        docked: dockFor(item), ...resetPlayback(again), open: true, minimized: false, kind: 'tmdb', item, tv, anime: null,
        subtitle: ep ? `S${ep.season} · E${ep.episode}${ep.name ? ' · ' + ep.name : ''}` : item.year || null,
        progressId, resumeAt: resumeFor(progressId), offline: { id: download.id, queue }, capMbps: null,
        resolving: true, status: 'Opening the download…'
      })
      const gen = generation
      window.vela.offline.play(download.id).then(r => {
        if (gen !== generation) return
        set(s => ({
          resolving: false, status: null, sourceIndex: 0, loadToken: s.loadToken + 1,
          sources: [{ id: `offline:${download.id}`, name: download.source.name, url: r.url, format: r.format, subtitles: r.subtitles, requestHeaders: {}, offline: true, release: download.source.release }]
        }))
      }).catch(err => {
        if (gen === generation) set({ resolving: false, status: null, error: `Downloads: ${ipcMessage(err)}` })
      })
    },

    playAnime: (item, details, episode, serverIndex = 0, slugs) => {
      const n = Math.floor(Number(episode.number) || 0)
      const progressId = `tv:${item.tmdbId}:1:${n}`
      const generic = episode.title === `Episode ${episode.number}`
      useLibrary.getState().addRecent(item, 1, n, generic ? null : episode.title)
      set({
        docked: dockFor(item), ...resetPlayback(), open: true, minimized: false, kind: 'anime', item, tv: null,
        anime: { details, episode, serverIndex, slugs: slugs ?? { [serverIndex]: animeSlug(item) ?? details.show.slug } },
        serverIndex,
        subtitle: generic ? `Episode ${episode.number}` : `E${episode.number} · ${episode.title}`,
        progressId, resumeAt: resumeFor(progressId), offline: null
      })
      window.vela.resumeCache.describe(progressId, item.title, imageUrl(item.posterPath, 'w185'))
      resolveAnime()
      void startInstant(generation)
    },

    selectServer: async index => {
      const { kind, item, tv, anime } = get()
      if (!item || get().offline) return
      if (kind === 'tmdb') { get().playTmdb(item, tv, index); return }
      if (!anime || index === anime.serverIndex) return
      const server = useSettings.getState().animeServers[index]
      if (!server) return
      toast(`Switched to ${server.name}`)
      const gen = ++generation
      set({ ...resetPlayback(), serverIndex: index, resolving: true, status: `Finding it on ${server.name}…` })
      try {
        const slug = anime.slugs[index] ?? (await window.vela.anime.findSlug(server.base, item.title))
        if (gen !== generation) return
        if (!slug) throw new Error(`Couldn't find this title on ${server.name}`)
        const details = await window.vela.anime.details(server.base, slug)
        if (gen !== generation) return
        const ep = details.episodes.find(e => e.number === anime.episode.number) ?? details.episodes[0]
        if (!ep) throw new Error('This episode isn’t available on this server')
        get().playAnime(item, details, ep, index, { ...anime.slugs, [index]: slug })
      } catch (err) {
        if (gen === generation) set({ resolving: false, status: null, error: (err as Error).message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '') })
      }
    },

    selectSource: (index, recommended = false) => {
      const s = get().sources[index]
      if (!s) return
      const cap = get().capMbps
      if (s.capped && cap !== null) { toast(capMessage(cap)); return }
      if (s.audio) preferredAudio = s.audio
      if (s.quality) preferredQuality = s.quality
      rememberSource(s, recommended)
      set({ resumeAt: resumeFor(get().progressId) })
      loadSource(index)
    },

    /** Current native source failed: same audio first, then any, then embed / error. */
    rejectCurrent: reason => {
      const { sources, sourceIndex, rejected, kind, item, tv, serverIndex } = get()
      const cur = sources[sourceIndex]
      if (!cur) return
      if (cur.offline) { set({ sources: [], error: `This download wouldn’t play${reason ? ` (${reason})` : ''}. Delete it and download another file.` }); return }
      // Also the address it goes back to when it is set up again (see `asListed`): a Torrentio file's is its id.
      const nextRejected = [...rejected, cur.url, ...(cur.debrid ? [cur.id] : []), ...(cur.origin ? [cur.origin.url] : [])]
      // The next source carries on from where this one got to (the player
      // saves progress before rejecting), not from where the title was opened.
      set({ rejected: nextRejected, resumeAt: resumeFor(get().progressId) })
      const untried = sources.map((s, i) => ({ s, i })).filter(x => !nextRejected.includes(x.s.url) && !x.s.capped)
      const next = untried.find(x => x.s.audio === cur.audio) ?? untried[0]
      if (next) { loadSource(next.i); return }
      window.vela.setPlaybackHeaders(null)
      if (kind === 'tmdb' && isTorrentio(useSettings.getState().servers[serverIndex])) {
        // No web player to fall back to.
        set({ sources: [], error: `None of the Real-Debrid files would play${reason ? ` (last: ${reason})` : ''}. Try another server.` })
      } else if (kind === 'tmdb' && item) {
        const url = embedFor(item, tv, serverIndex)
        set({ sources: [], embedUrl: url, error: url ? null : reason ?? 'Stream failed to play' })
      } else {
        set({ sources: [], error: 'None of the streams would play. Try another server.' })
      }
    },

    bypassCache: () => {
      const { sources, sourceIndex, progressId } = get()
      const cur = sources[sourceIndex]
      if (!cur?.resumeId) return false
      window.vela.resumeCache.discard(cur.resumeId)
      // A Torrentio file: ask for its link again; it plays without the saved copy.
      if (cur.debrid && cur.id !== 'resume-cache') {
        cacheBypassed.add(cur.id)
        set(s => ({ resumeAt: resumeFor(progressId), instant: null, error: null, sources: s.sources.map((x, i) => (i === sourceIndex ? { ...x, url: x.id, resumeId: undefined, saved: undefined, origin: undefined } : x)) }))
        loadSource(sourceIndex)
        return true
      }
      if (!cur.origin) {
        // A saved copy that never had its stream: drop it, and the stream plays normally when it is found.
        set(s => ({ instant: null, sources: s.sources.filter(x => x.resumeId !== cur.resumeId), loadToken: s.loadToken + 1 }))
        return true
      }
      if (viaLocalSession()) {
        // Playing the host directly would lose the stream's headers. A fresh session that failed is the stream
        // failing: the player moves on. A saved copy that failed gives way to a fresh session for the stream.
        if (!cur.saved) return false
        set(s => ({ resumeAt: resumeFor(progressId), instant: null, error: null, sources: s.sources.map((x, i) => (i === sourceIndex ? asListed(x) : x)) }))
        loadSource(sourceIndex)
        return true
      }
      const direct: ResolvedStream = { ...cur, url: cur.origin.url, requestHeaders: cur.origin.headers, resumeId: undefined, saved: undefined, origin: undefined }
      // From where the viewer is (the player saves its position before it asks), not where the title was opened.
      set(s => ({ resumeAt: resumeFor(progressId), instant: null, error: null, sources: s.sources.map((x, i) => (i === sourceIndex ? direct : x)), loadToken: s.loadToken + 1 }))
      return true
    },

    /** The embed played an HLS stream — take it over with the native player. */
    adoptSniffed: (url, referer) => {
      const { embedUrl, rejected, sources } = get()
      if (!embedUrl || rejected.includes(url) || sources.length) return
      const headers: Record<string, string> = {}
      if (referer) { headers.Referer = referer; try { headers.Origin = new URL(referer).origin } catch { /* ignore */ } }
      set({ sources: [{ id: url, name: 'Native stream', url, requestHeaders: headers, subtitles: [] }], embedUrl: null, resumeAt: resumeFor(get().progressId) })
      loadSource(0)
    },

    reload: () => {
      const { kind, item, tv, anime, serverIndex, offline } = get()
      if (!item) return
      const saved = offline ? useOffline.getState().list.find(d => d.id === offline.id) : undefined
      if (saved) { get().playOffline(saved); return }
      if (kind === 'tmdb') get().playTmdb(item, tv, serverIndex)
      else if (anime) get().playAnime(item, anime.details, anime.episode, anime.serverIndex, anime.slugs)
    },

    hasNext: () => {
      const { kind, tv, anime, item, offline } = get()
      if (offline) { const i = offline.queue.indexOf(offline.id); return i >= 0 && i + 1 < offline.queue.length }
      if (kind === 'anime' && anime) {
        const i = anime.details.episodes.findIndex(e => e.number === anime.episode.number)
        return i >= 0 && i + 1 < anime.details.episodes.length
      }
      if (!tv || item?.type !== 'tv') return false
      const season = tv.seasons.find(s => s.seasonNumber === tv.season)
      if (season && tv.episode < season.episodeCount) return true
      return tv.seasons.some(s => s.seasonNumber > tv.season && s.episodeCount > 0)
    },

    next: () => {
      const { kind, tv, anime, item, serverIndex, offline } = get()
      if (!item || !get().hasNext()) return
      if (offline) {
        const nextId = offline.queue[offline.queue.indexOf(offline.id) + 1]
        const saved = useOffline.getState().list.find(d => d.id === nextId && d.state === 'done')
        if (saved) get().playOffline(saved)
        return
      }
      if (kind === 'anime' && anime) {
        const i = anime.details.episodes.findIndex(e => e.number === anime.episode.number)
        get().playAnime(item, anime.details, anime.details.episodes[i + 1], anime.serverIndex, anime.slugs)
        return
      }
      if (!tv) return
      const season = tv.seasons.find(s => s.seasonNumber === tv.season)
      const nextTv = season && tv.episode < season.episodeCount
        ? { ...tv, episode: tv.episode + 1, episodeTitle: null }
        : { ...tv, season: tv.seasons.filter(s => s.seasonNumber > tv.season && s.episodeCount > 0).sort((a, b) => a.seasonNumber - b.seasonNumber)[0].seasonNumber, episode: 1, episodeTitle: null }
      get().playTmdb(item, nextTv, serverIndex)
    },

    // Leaving the full window goes back into the page when it's the one for this title, else to the corner.
    minimize: () => {
      const { open, item } = get()
      if (!open) return
      if (item && useDock.getState().key === showKey(item)) set({ docked: true, minimized: false })
      else set({ minimized: true, docked: false })
    },
    expand: () => { if (get().open) set({ minimized: false, docked: false }) },
    undockToMini: () => { if (get().open && get().docked) set({ docked: false, minimized: true }) },
    redock: () => {
      const { open, item, minimized } = get()
      if (open && minimized && item && useDock.getState().key === showKey(item)) set({ docked: true, minimized: false })
    },
    close: () => set({ ...resetPlayback(), open: false, minimized: false, docked: false, offline: null })
  }
})

window.vela?.on('embed-sniffed', s => usePlayer.getState().adoptSniffed(s.url, s.referer))

export function recordProgress(id: string, position: number, duration: number) {
  if (!id || !Number.isFinite(position) || !Number.isFinite(duration) || duration <= 0 || position < 0) return
  useLibrary.getState().saveProgress({ id, position, duration, lastWatchedAt: new Date().toISOString(), completed: position / duration >= 0.95 })
}
