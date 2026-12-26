// Download setup: choose the source (the same Real-Debrid files the player lists) and, if you like, one caption
// track to save with it, for a movie or one episode. The tracks inside the file are always kept, since the whole file is saved.
import { useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { create } from 'zustand'
import type { ExternalSubtitle, MediaItem, OfflineCaptionChoice, OfflineEpisode, OfflineSetup, OfflineTitle, ResolvedStream } from '@shared/types'
import { serverLabel, shownServerIndices, useDebridLink } from '@/stores/debridLink'
import { closestSource } from '@shared/sourceMatch'
import { serverKey } from '@shared/sync'
import { Icon } from '@/components/Icon'
import { cx, sourceName } from '@/lib/format'
import { imageUrl, tmdb, type TvDetails, type TvEpisode } from '@/lib/tmdb'
import { airedEpisodesBy } from '@shared/released'
import { tvSchedule } from '@/lib/schedule'
import { TORRENTIO_BASE, isTorrentio, useSettings } from '@/stores/settings'
import { toast } from '@/stores/ui'
import { downloadProblem, formatBytes, titleKeyOf, useOffline } from '@/stores/offline'
import { seasonsOf } from '../details/actions'
import { SourceRow } from '../player/sourceMenu'
import { Group, Sheet } from './common'
import { Segmented } from '@/components/Chrome'
import { CopyDetailsButton } from '@/components/Media'
import { errorText, itemLine } from '@/lib/errorReport'

interface SetupState {
  item: MediaItem | null
  at: { season: number; episode: number } | null
  open: (item: MediaItem, at?: { season: number; episode: number } | null) => void
  close: () => void
}
const useSetup = create<SetupState>(set => ({
  item: null, at: null,
  open: (item, at) => set({ item, at: at ?? null }),
  close: () => set({ item: null })
}))
export const openDownloadSetup = (item: MediaItem, at?: { season: number; episode: number } | null) => useSetup.getState().open(item, at)

export function DownloadSetupHost() {
  const { item, at, close } = useSetup()
  if (!item) return null
  return createPortal(<SetupDialog key={`${item.type}:${item.tmdbId}`} item={item} start={at} onClose={close} />, document.body)
}

const mbpsOf = (bytes: number | undefined, minutes: number | null | undefined) => (bytes && minutes ? (bytes * 8) / (minutes * 60) / 1e6 : undefined)

/** What stopped the setup, in the viewer's words, with the raw text for the report. */
interface Problem { title: string; message: string; details?: string }
class Shown extends Error { constructor(readonly problem: Problem) { super(problem.details ?? problem.title) } }
const asProblem = (err: unknown): Problem => {
  if (err instanceof Shown) return err.problem
  const raw = errorText(err)
  const p = downloadProblem({ state: 'failed', error: raw })
  return { title: p.title === 'Couldn’t download' ? 'Couldn’t get this ready to download' : p.title, message: p.message, details: raw || 'No details' }
}

function SetupDialog({ item, start, onClose }: { item: MediaItem; start: { season: number; episode: number } | null; onClose: () => void }) {
  const isTV = item.type === 'tv'
  const downloads = useOffline(s => s.list)
  const [details, setDetails] = useState<{ imdbId: string; genres: string; seasons: number[]; runtime: number | null } | null>(null)
  const [season, setSeason] = useState<number | null>(start?.season ?? null)
  const [episodes, setEpisodes] = useState<TvEpisode[]>([])
  const [episode, setEpisode] = useState<number | null>(start?.episode ?? null)
  const [setup, setSetup] = useState<OfflineSetup | null>(null)
  const [source, setSource] = useState<string | null>(null)
  const [captions, setCaptions] = useState<OfflineCaptionChoice[] | null>(null)
  const [caption, setCaption] = useState<string | null>(null)
  const [error, setError] = useState<Problem | null>(null)
  const [starting, setStarting] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const gen = useRef(0)
  // Where it downloads from: Torrentio (a file from Real-Debrid), or a server that only streams (its stream is saved).
  const servers = useSettings(s => s.servers)
  const via = useDebridLink(s => s.via)
  const choices = shownServerIndices(servers, via)
  const [serverIndex, setServerIndex] = useState<number>(() => choices.find(i => isTorrentio(servers[i])) ?? choices[0] ?? 0)
  const server = servers[serverIndex]
  const torrentio = isTorrentio(server)
  const [streams, setStreams] = useState<ResolvedStream[] | null>(null)
  const [pick, setPick] = useState(0)
  const [tracks, setTracks] = useState<ExternalSubtitle[] | null>(null)
  const [track, setTrack] = useState<number | null>(null)
  const pageUrl = server && !torrentio
    ? (isTV ? `${server.base.replace(/\/+$/, '')}/tv/${item.tmdbId}/${season}/${episode}` : `${server.base.replace(/\/+$/, '')}/movie/${item.tmdbId}`)
    : null
  const have = (s: number, e: number) => downloads.some(d => titleKeyOf(d.title) === titleKeyOf(item) && d.episode?.season === s && d.episode?.episode === e && d.state !== 'failed')

  // The title: its IMDb id (Torrentio needs it), genres and, for a show, its seasons.
  useEffect(() => {
    let live = true
    ;(async () => {
      try {
        const ids = await tmdb<{ imdb_id?: string | null }>(`/${item.type}/${item.tmdbId}/external_ids`)
        if (!ids?.imdb_id) throw new Shown({ title: 'This title can’t be downloaded', message: 'There’s no file for it on this server yet.', details: 'TMDB has no IMDb id for this title' })
        if (item.type === 'movie') {
          const movie = await tmdb<{ runtime?: number | null; genres?: { name: string }[] }>(`/movie/${item.tmdbId}`)
          if (live) setDetails({ imdbId: ids.imdb_id, genres: (movie.genres ?? []).slice(0, 3).map(g => g.name).join(', '), seasons: [], runtime: movie.runtime || null })
          return
        }
        const [tv, schedule] = await Promise.all([tmdb<TvDetails>(`/tv/${item.tmdbId}`), tvSchedule(item.tmdbId, ids.imdb_id)])
        const seasons = seasonsOf(tv, schedule).map(s => s.seasonNumber).filter(n => n > 0)
        if (!live) return
        if (!seasons.length) throw new Shown({ title: 'Nothing to download yet', message: 'This show has no episodes out yet.', details: 'No aired seasons' })
        setDetails({ imdbId: ids.imdb_id, genres: (tv.genres ?? []).slice(0, 3).map(g => g.name).join(', '), seasons, runtime: null })
        setSeason(s => (s !== null && seasons.includes(s) ? s : seasons[0]))
      } catch (err) { if (live) setError(asProblem(err)) }
    })()
    return () => { live = false }
  }, [item.tmdbId, item.type, attempt])

  // A season's episodes; the one asked for, else the first that isn't downloaded.
  useEffect(() => {
    if (!isTV || !details || season === null) return
    let live = true
    setEpisodes([])
    ;(async () => {
      try {
        const schedule = await tvSchedule(item.tmdbId, details.imdbId)
        const list = airedEpisodesBy((await tmdb<{ episodes?: TvEpisode[] }>(`/tv/${item.tmdbId}/season/${season}`)).episodes ?? [], schedule)
          .sort((a, b) => a.episode_number - b.episode_number)
        if (!live) return
        if (!list.length) throw new Shown({ title: `No episodes of season ${season} are out yet`, message: 'Choose another season.', details: `No aired episodes in season ${season}` })
        setEpisodes(list)
        setEpisode(e => (e !== null && list.some(x => x.episode_number === e) ? e : (list.find(x => !have(season, x.episode_number)) ?? list[0]).episode_number))
      } catch (err) { if (live) setError(asProblem(err)) }
    })()
    return () => { live = false }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [details, season])

  // A server that only streams: its streams for the movie or episode, and the caption tracks found online.
  useEffect(() => {
    if (torrentio || !server || !pageUrl || !details || (isTV && (season === null || episode === null))) return
    let live = true
    setStreams(null); setPick(0); setTracks(null); setTrack(null); setError(null)
    window.vela.resolveStreams(pageUrl).then(found => {
      if (!live) return
      if (!found.length) { setError({ title: `${server.name} can’t download this`, message: 'It only plays it in its own player. Try another server.', details: `No downloadable streams at ${server.name}` }); return }
      setStreams(found)
    }).catch(err => { if (live) setError(asProblem(err)) })
    window.vela.subtitles.thirdParty(isTV ? { imdbId: details.imdbId, season: season!, episode: episode! } : { imdbId: details.imdbId })
      .then(t => { if (live) setTracks(t) }).catch(() => { if (live) setTracks([]) })
    return () => { live = false }
  }, [torrentio, server, pageUrl, details, season, episode, isTV])

  // The files for the movie or the episode.
  useEffect(() => {
    if (!torrentio || !details || (isTV && (season === null || episode === null))) return
    const g = ++gen.current
    setSetup(null); setSource(null); setCaptions(null); setCaption(null); setError(null)
    const req = isTV ? window.vela.offline.candidates(details.imdbId, season!, episode!) : window.vela.offline.candidates(details.imdbId)
    req.then(found => {
      if (g !== gen.current) return
      if (!found.sources.length) { setError({ title: `No file for this ${isTV ? 'episode' : 'movie'} yet`, message: isTV ? 'Try another episode, or try again later.' : 'Try again later, or choose another server.', details: 'No Real-Debrid files' }); return }
      setSetup(found)
      // First pick: the file closest to the one last watched for this title, else the best-ranked one.
      const pref = useSettings.getState().sourcePrefs?.[`${item.type}:${item.tmdbId}`]
      const near = pref && pref.server === serverKey(TORRENTIO_BASE) ? closestSource(found.sources, pref) : -1
      setSource(found.sources[Math.max(0, near)].id)
    }).catch(err => { if (g === gen.current) setError(asProblem(err)) })
  }, [torrentio, details, season, episode, isTV, item.type, item.tmdbId])

  // The caption tracks for the chosen file (their order depends on how well they match it).
  useEffect(() => {
    if (!setup || source === null) return
    let live = true
    setCaptions(null); setCaption(null)
    window.vela.offline.captions(setup.setup, source).then(c => { if (live) setCaptions(c) }).catch(() => { if (live) setCaptions([]) })
    return () => { live = false }
  }, [setup, source])

  const ep = episodes.find(e => e.episode_number === episode)
  const minutes = isTV ? ep?.runtime ?? null : details?.runtime ?? null
  const chosen = setup?.sources.find(s => s.id === source)
  const tooBig = !!chosen?.sizeBytes && setup?.freeBytes != null && chosen.sizeBytes > setup.freeBytes
  const already = isTV && season !== null && episode !== null && have(season, episode)
  const rows = useMemo(() => setup?.sources ?? [], [setup])

  const begin = async () => {
    if (!details || (torrentio && (!setup || !chosen)) || (!torrentio && !streams?.[pick])) return
    setStarting(true); setError(null)
    const title: OfflineTitle = {
      tmdbId: item.tmdbId, type: item.type, title: item.title, description: item.description, year: item.year, rating: item.rating ?? null,
      posterPath: item.posterPath ?? null, backdropPath: item.backdropPath ?? null, genres: details.genres, imdbId: details.imdbId
    }
    const episodeInfo: OfflineEpisode | undefined = isTV && ep
      ? { season: ep.season_number, episode: ep.episode_number, name: ep.name, overview: ep.overview, runtime: ep.runtime ?? null, stillPath: ep.still_path ?? null }
      : undefined
    if (!torrentio && server && pageUrl && streams?.[pick]) {
      const s = streams[pick]
      const t = track !== null ? tracks?.[track] : undefined
      try {
        await window.vela.offline.startStream({
          title, ...(episodeInfo ? { episode: episodeInfo } : {}), name: s.name,
          recipe: { kind: 'web', server: serverLabel(server, via), pageUrl, name: s.name },
          ...(t ? { caption: { label: t.label, url: t.url } } : {}),
          subtitles: s.subtitles.map(x => ({ label: x.label, url: x.url }))
        })
        toast(`Downloading ${item.title}${episodeInfo ? ` · S${episodeInfo.season} · E${episodeInfo.episode}` : ''}`)
        onClose()
      } catch (err) { setError(asProblem(err)); setStarting(false) }
      return
    }
    if (!setup || !chosen) return
    try {
      await window.vela.offline.start({ setup: setup.setup, sourceId: chosen.id, captionId: caption, title, ...(episodeInfo ? { episode: episodeInfo } : {}), ...(mbpsOf(chosen.sizeBytes, minutes) ? { mbps: mbpsOf(chosen.sizeBytes, minutes) } : {}) })
      // Remembered like a played file, so the next episode starts from the same release.
      const prefs = { ...useSettings.getState().sourcePrefs }
      prefs[`${item.type}:${item.tmdbId}`] = { server: serverKey(TORRENTIO_BASE), name: chosen.name, release: chosen.release.slice(0, 1000) }
      useSettings.getState().set({ sourcePrefs: prefs })
      toast(`Downloading ${item.title}${episodeInfo ? ` · S${episodeInfo.season} · E${episodeInfo.episode}` : ''}`)
      onClose()
    } catch (err) {
      setError(asProblem(err))
      setStarting(false)
    }
  }

  const loading = !error && (!details || (isTV && !episodes.length) || (torrentio ? !setup : !streams))

  return (
    <Sheet title="Download" label={`Download ${item.title}`} art={item.posterPath ? imageUrl(item.posterPath, 'w185') : null} onClose={onClose}
      subtitle={<>{item.title}{isTV && ep ? <span className="muted"> · S{ep.season_number} · E{ep.episode_number}</span> : null}</>}
      footer={<>
        <span className="grow dl-space">
          {chosen?.sizeBytes ? <><Icon name="download" size={12} />{formatBytes(chosen.sizeBytes)}</> : null}
          {setup?.freeBytes != null ? <span className={cx(tooBig && 'dl-bad')}>{tooBig ? `Only ${formatBytes(setup.freeBytes)} free on this computer` : `${formatBytes(setup.freeBytes)} free`}</span> : null}
        </span>
        <button className="btn" onClick={onClose}>Cancel</button>
        <button className="btn btn-primary" disabled={(torrentio ? !chosen || tooBig : !streams?.[pick]) || starting || already} onClick={begin}>
          <Icon name="download" size={14} stroke={2.2} />{starting ? 'Starting…' : already ? 'Already downloaded' : 'Download'}
        </button>
      </>}>
      <p className="dl-intro">Saved on this computer to watch without a connection. Find it in Downloads.</p>

      {choices.length > 1 && (
        <Group title="Server" footer={torrentio ? 'Saves the whole file.' : 'Saves the stream, faster than it plays.'}>
          <div className="dl-servers">
            <Segmented label="Server" value={String(serverIndex)} onChange={v => { setError(null); setServerIndex(Number(v)) }}
              options={choices.map(i => ({ value: String(i), label: serverLabel(servers[i], via) }))} />
          </div>
        </Group>
      )}
      {isTV && details && (
        <Group title="Episode">
          <div className="form-row">
            <div>Season</div>
            <div className="form-control">
              <select className="text-input" aria-label="Season" value={season ?? ''} onChange={e => { setEpisode(null); setSeason(Number(e.target.value)) }}>
                {details.seasons.map(n => <option key={n} value={n}>Season {n}</option>)}
              </select>
            </div>
          </div>
          <div className="form-row">
            <div>Episode</div>
            <div className="form-control">
              <select className="text-input dl-episode-select" aria-label="Episode" value={episode ?? ''} disabled={!episodes.length} onChange={e => setEpisode(Number(e.target.value))}>
                {episodes.map(x => <option key={x.episode_number} value={x.episode_number}>{x.episode_number}. {x.name}{season !== null && have(season, x.episode_number) ? ' · Downloaded' : ''}</option>)}
              </select>
            </div>
          </div>
        </Group>
      )}

      {error ? (
        <Group>
          <div className="form-row is-stacked">
            <div className="form-error">{error.title}</div>
            <div className="form-hint">{error.message}</div>
            <div className="form-control">
              <button className="btn small" onClick={() => { setError(null); setAttempt(a => a + 1) }}>Try again</button>
              <CopyDetailsButton className="small quiet" report={{ title: error.title, where: 'Download', doing: 'Getting a download ready', item: itemLine(item, isTV ? season : null, isTV ? episode : null), server: server ? serverLabel(server, via) : undefined, details: error.details }} />
            </div>
          </div>
        </Group>
      ) : loading ? (
        <Group><div className="form-row dl-wait"><div className="spinner small" />{torrentio ? 'Finding files…' : 'Finding the stream…'}</div></Group>
      ) : !torrentio ? (
        <>
          <Group title="Stream" footer="Saved in the best quality it has, with the captions that come with it.">
            <div className="dl-files" role="radiogroup" aria-label="Stream">
              {(streams ?? []).map((s, i) => (
                <button key={s.id} role="radio" aria-checked={i === pick} className={cx('choice-row dl-file is-compact', i === pick && 'is-selected')} onClick={() => setPick(i)}>
                  <span className="dl-radio" aria-hidden="true" /><span className="dl-caption-name">{sourceName(s.name)}</span>
                </button>
              ))}
            </div>
          </Group>
          <Group title="Captions" footer="With a connection, you can still choose other tracks while it plays.">
            <div className="dl-files" role="radiogroup" aria-label="Caption track">
              <button role="radio" aria-checked={track === null} className={cx('choice-row dl-file is-compact', track === null && 'is-selected')} onClick={() => setTrack(null)}>
                <span className="dl-radio" aria-hidden="true" /><span className="dl-caption-name">None</span>
              </button>
              {tracks === null ? <div className="form-row dl-wait"><div className="spinner small" />Finding caption tracks…</div>
                : tracks.map((t, i) => (
                  <button key={t.url} role="radio" aria-checked={track === i} className={cx('choice-row dl-file is-compact', track === i && 'is-selected')} onClick={() => setTrack(i)}>
                    <span className="dl-radio" aria-hidden="true" /><span className="dl-caption-name">{t.label}</span>
                  </button>
                ))}
            </div>
          </Group>
        </>
      ) : (
        <>
          <Group title="Source" footer="Bigger files look better and take longer to download.">
            <div className="dl-files" role="radiogroup" aria-label="Source">
              {rows.map(s => (
                <button key={s.id} role="radio" aria-checked={s.id === source} className={cx('choice-row dl-file', s.id === source && 'is-selected')} onClick={() => setSource(s.id)}>
                  <span className="dl-radio" aria-hidden="true" />
                  <SourceRow name={s.name} mbps={mbpsOf(s.sizeBytes, minutes)} />
                </button>
              ))}
            </div>
          </Group>
          <Group title="Captions" footer="Captions inside the file are always kept.">
            <div className="dl-files" role="radiogroup" aria-label="Caption track">
              <button role="radio" aria-checked={caption === null} className={cx('choice-row dl-file is-compact', caption === null && 'is-selected')} onClick={() => setCaption(null)}>
                <span className="dl-radio" aria-hidden="true" /><span className="dl-caption-name">None</span>
              </button>
              {captions === null ? (
                <div className="form-row dl-wait"><div className="spinner small" />Finding caption tracks…</div>
              ) : captions.length === 0 ? (
                <div className="form-row quiet">No other caption tracks were found for this file.</div>
              ) : captions.map(c => (
                <button key={c.id} role="radio" aria-checked={caption === c.id} className={cx('choice-row dl-file is-compact', caption === c.id && 'is-selected')} onClick={() => setCaption(c.id)}>
                  <span className="dl-radio" aria-hidden="true" /><span className="dl-caption-name">{c.label}</span>
                </button>
              ))}
            </div>
          </Group>
        </>
      )}
    </Sheet>
  )
}
