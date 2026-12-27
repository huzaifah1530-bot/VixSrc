import { useEffect, useMemo, useState } from 'react'
import type { MediaItem } from '@shared/types'
import { Icon } from '@/components/Icon'
import { ErrorCard, MenuButton, MenuItem, Spinner } from '@/components/Media'
import { imageUrl, tmdb, type CastMember, type TvDetails, type TvEpisode } from '@/lib/tmdb'
import { airedEpisodesBy, type Schedule } from '@shared/released'
import { tvSchedule } from '@/lib/schedule'
import { progressFraction, useIsFavorite, useLibrary } from '@/stores/library'
import { usePlayer } from '@/stores/player'
import { toast } from '@/stores/ui'
import { seasonsOf } from './actions'
import { cx, episodeText, minutesText } from '@/lib/format'

/** "18 July 2008" from TMDB's "2008-07-18". */
const dateText = (iso: string) => {
  const d = new Date(iso + 'T00:00:00')
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleDateString(undefined, { day: 'numeric', month: 'long', year: 'numeric' })
}
import { showKey } from '@shared/introSkip'
import { guardPartyLeave, confirmAction } from '../party/ConfirmDialog'
import { PlayerSlot, revealPlayer } from './PlayerSlot'
import { openTitleSettings, titleKind } from '../titlesettings/TitleSettingsDialog'
import { isCustomised, titleSettingsOf, useTitleSettings } from '@/stores/titleSettings'
import { openDownloadSetup } from '../offline/SetupDialog'
import { openDownloadDetails } from '../offline/DownloadDialogs'
import { finishedDownload, fractionOf, titleKeyOf, useOffline } from '@/stores/offline'
import { useNav } from '@/stores/ui'
import { errorText, itemLine } from '@/lib/errorReport'

export function DetailsPage({ item }: { item: MediaItem }) {
  const [tv, setTv] = useState<TvDetails | null>(null)
  // Release dates for this show, loaded with its details; null when there are none (the catalogue's own dates then decide).
  const [schedule, setSchedule] = useState<Schedule | null>(null)
  const [season, setSeason] = useState<number | null>(item.resumeSeason ?? null)
  const [episodes, setEpisodes] = useState<TvEpisode[] | null>(null)
  const [episodesFailed, setEpisodesFailed] = useState<string | null>(null)
  const [cast, setCast] = useState<CastMember[]>([])
  const [crew, setCrew] = useState<string[]>([])
  // A movie's own details (its length, genres, release date); a show's come with its seasons.
  const [movie, setMovie] = useState<{ runtime?: number | null; genres?: { name: string }[]; release_date?: string } | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [attempt, setAttempt] = useState(0)
  const [epQuery, setEpQuery] = useState('')
  const favorite = useIsFavorite(item)
  const toggle = useLibrary(s => s.toggleFavorite)
  const progress = useLibrary(s => s.watchProgress)
  const recent = useLibrary(s => s.recents.find(r => r.tmdbId === item.tmdbId && r.type === item.type))
  const startTmdb = usePlayer(s => s.playTmdb)
  const playTmdb: typeof startTmdb = (...args) => guardPartyLeave(`Playing ${item.title}`, () => { startTmdb(...args); revealPlayer() })
  const customised = useTitleSettings(s => isCustomised(s.byTitle[showKey(item)] ? titleSettingsOf(item) : null))
  const downloads = useOffline(s => s.list)
  const movieDownload = item.type === 'movie' ? downloads.find(d => titleKeyOf(d.title) === titleKeyOf(item)) : undefined
  const hasDownloads = downloads.some(d => titleKeyOf(d.title) === titleKeyOf(item))
  /**
   * With no connection, a movie or episode that is downloaded plays from this computer (after asking); anything
   * else is tried as usual.
   */
  const offlineFirst = async (season: number | null, episode: number | null, stream: () => void) => {
    const saved = !navigator.onLine ? finishedDownload(useOffline.getState().list, item, season, episode) : undefined
    if (!saved) { stream(); return }
    const ok = await confirmAction('You’re offline', `${item.type === 'movie' ? 'This movie' : 'This episode'} is downloaded, so you can still watch it.`, 'Play download')
    if (ok) guardPartyLeave(`Playing ${item.title}`, () => { usePlayer.getState().playOffline(saved); revealPlayer() })
  }
  useEffect(() => {
    let live = true
    setError(null)
    tmdb<{ cast: CastMember[]; crew?: { job?: string; name: string }[] }>(`/${item.type}/${item.tmdbId}/credits`).then(r => {
      if (!live) return
      setCast(r.cast.slice(0, 15))
      setCrew([...new Set((r.crew ?? []).filter(c => c.job === 'Director').map(c => c.name))].slice(0, 2))
    }).catch(() => {})
    if (item.type === 'movie') tmdb<NonNullable<typeof movie>>(`/movie/${item.tmdbId}`).then(m => live && setMovie(m)).catch(() => {})
    if (item.type === 'tv') {
      Promise.all([tmdb<TvDetails>(`/tv/${item.tmdbId}`), tvSchedule(item.tmdbId)]).then(([d, dates]) => {
        if (!live) return
        setSchedule(dates)
        setTv(d)
        const first = seasonsOf(d, dates)[0]?.seasonNumber ?? 1
        setSeason(s => s ?? recent?.resumeSeason ?? first)
      }).catch(e => live && setError(errorText(e) || 'No details'))
    }
    return () => { live = false }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [item.tmdbId, item.type, attempt])
  useEffect(() => {
    // Not before the show's details (and its release dates with them): the list would be cut by the wrong dates, then redone.
    if (item.type !== 'tv' || season == null || !tv) return
    let live = true
    setEpisodes(null)
    setEpisodesFailed(null)
    tmdb<{ episodes: TvEpisode[] }>(`/tv/${item.tmdbId}/season/${season}`)
      .then(r => live && setEpisodes(airedEpisodesBy(r.episodes ?? [], schedule)))
      .catch(e => { if (live) { setEpisodes([]); setEpisodesFailed(errorText(e) || 'No details') } })
    return () => { live = false }
  }, [item.tmdbId, item.type, season, schedule, tv, attempt])
  const seasons = useMemo(() => (tv ? seasonsOf(tv, schedule) : []), [tv, schedule])
  const filtered = useMemo(() => {
    const q = epQuery.trim().toLowerCase()
    return !q || !episodes ? episodes ?? [] : episodes.filter(e => String(e.episode_number) === q || e.name.toLowerCase().includes(q))
  }, [episodes, epQuery])
  const playEpisode = (ep: TvEpisode) => void offlineFirst(ep.season_number, ep.episode_number, () => playTmdb(item, { seasons, season: ep.season_number, episode: ep.episode_number, episodeTitle: ep.name }))
  const play = () => {
    if (item.type === 'movie') { void offlineFirst(null, null, () => playTmdb(item)); return }
    const s = recent?.resumeSeason ?? seasons[0]?.seasonNumber ?? null
    const e = recent?.resumeEpisode ?? 1
    void offlineFirst(s, e, () => { if (seasons.length && s !== null) playTmdb(item, { seasons, season: s, episode: e, episodeTitle: recent?.resumeTitle }) })
  }
  const download = () => {
    if (movieDownload?.state === 'done') { useNav.getState().push({ name: 'offline-details', key: titleKeyOf(item), title: item.title }); return }
    if (movieDownload && movieDownload.state !== 'failed') { openDownloadDetails(movieDownload.id); return }
    openDownloadSetup(item, item.type === 'tv' && season !== null ? { season, episode: recent?.resumeSeason === season ? recent?.resumeEpisode ?? 1 : 1 } : null)
  }
  const resumeWatch = progress.find(p => p.id === (item.type === 'movie' ? `movie:${item.tmdbId}` : `tv:${item.tmdbId}:${recent?.resumeSeason}:${recent?.resumeEpisode}`) && !p.completed)
  const resuming = item.type === 'tv' ? !!recent?.resumeEpisode : !!resumeWatch
  const genres = (tv?.genres ?? movie?.genres)?.map(g => g.name).slice(0, 3).join(', ')
  // The facts beside the description: who made it and who's in it, how long it is, when it came out.
  const show = tv as (TvDetails & { created_by?: { name: string }[]; first_air_date?: string }) | null
  const facts: [string, string][] = [
    ...(cast.length ? [['Starring', cast.slice(0, 3).map(c => c.name).join(', ')] as [string, string]] : []),
    ...(item.type === 'movie'
      ? [crew.length ? [crew.length > 1 ? 'Directors' : 'Director', crew.join(', ')] : null,
         movie?.runtime ? ['Runtime', minutesText(movie.runtime)] : null,
         movie?.release_date ? ['Released', dateText(movie.release_date)] : null]
      : [show?.created_by?.length ? ['Created by', show.created_by.slice(0, 2).map(c => c.name).join(', ')] : null,
         seasons.length ? ['Seasons', String(seasons.length)] : null,
         show?.first_air_date ? ['First aired', dateText(show.first_air_date)] : null]
    ).filter((f): f is [string, string] => !!f)
  ]
  const meta = (
    <>
      <span>{item.type === 'movie' ? 'Movie' : 'TV'}</span>
      {item.year && <span>{item.year}</span>}
      {genres && <span>{genres}</span>}
      {item.rating ? <span className="meta-rating"><Icon name="star" size={11} fill stroke={0} />{item.rating.toFixed(1)}</span> : null}
    </>
  )
  const seasonName = (n: number) => tv?.seasons.find(s => s.season_number === n)?.name ?? `Season ${n}`
  const report = (title: string, doing: string, details: string) => ({ title, message: 'Check your connection, then try again.', where: 'Show page', doing, item: itemLine(item), details })
  return (
    <div className={cx('page details', item.type === 'tv' && 'has-inspector')}>
      <div className="details-layout">
      <PlayerSlot item={item} image={item.backdropPath ? imageUrl(item.backdropPath, 'w1280') : item.posterPath ? imageUrl(item.posterPath, 'w780') : null}
        meta={meta}
        label={resuming ? 'Resume' : 'Play'}
        detail={item.type === 'tv' && recent?.resumeEpisode ? episodeText(recent.resumeSeason, recent.resumeEpisode, recent.resumeTitle) : undefined}
        progress={resumeWatch}
        disabled={item.type === 'tv' && !seasons.length} onPlay={play} />
      <div className="details-main">
        <section className="details-info" aria-label="About">
          {item.description && <p className="details-desc">{item.description}</p>}
          <div className="details-actions">
            <button className={cx('btn', favorite && 'is-active')} aria-pressed={favorite} onClick={() => toast(toggle(item) ? 'Added to favourites' : 'Removed from favourites')}>
              <Icon name="heart" size={14} fill={favorite} />{favorite ? 'In favourites' : 'Add to favourites'}
            </button>
            {/* Every server can download: the file is saved, or the stream is. */}
            <button className={cx('btn', movieDownload?.state === 'done' && 'is-active')} onClick={download}>
              <Icon name={movieDownload?.state === 'done' ? 'check' : 'download'} size={14} />
              {movieDownload?.state === 'done' ? 'Downloaded'
                : movieDownload && movieDownload.state !== 'failed' ? `Downloading · ${Math.round(fractionOf(movieDownload) * 100)}%`
                  : item.type === 'tv' ? 'Download episodes' : 'Download'}
            </button>
            {item.type === 'tv' && hasDownloads && (
              <button className="btn" onClick={() => useNav.getState().push({ name: 'offline-details', key: titleKeyOf(item), title: item.title })}>
                <Icon name="check" size={14} />Downloaded episodes
              </button>
            )}
            <button className={cx('btn', customised && 'is-active')} onClick={() => openTitleSettings(item, seasons.map(s => s.seasonNumber))}>
              <Icon name="gear" size={14} />{titleKind(item) === 'movie' ? 'Movie settings' : 'Show settings'}
            </button>
          </div>
          {facts.length > 0 && (
            <dl className="details-credits">
              {facts.map(([k, v]) => <div key={k}><dt>{k}</dt><dd>{v}</dd></div>)}
            </dl>
          )}
        </section>
        {error && <ErrorCard report={report('Couldn’t load this show’s episodes', 'Loading the show’s seasons', error)} onRetry={() => setAttempt(a => a + 1)} />}
        {cast.length > 0 && (
          <section className="row">
            <div className="row-head"><h2>Cast</h2></div>
            <div className="row-scroller no-scrollbar cast-row">
              {cast.map(c => (
                // Opens the person's TMDB page in the browser, as tapping a cast card does on iOS.
                <button key={c.id} className="cast" onClick={() => window.vela.openExternal(`https://www.themoviedb.org/person/${c.id}`)}
                  aria-label={`${c.name}${c.character ? ' as ' + c.character : ''}, opens on TMDB`}>
                  <div className="cast-photo">{c.profile_path ? <img src={imageUrl(c.profile_path, 'w300')} alt="" loading="lazy" /> : <span>{c.name[0]}</span>}</div>
                  <div className="cast-name clamp-1" title={c.name}>{c.name}</div>
                  <div className="cast-role clamp-1" title={c.character}>{c.character}</div>
                </button>
              ))}
            </div>
          </section>
        )}
      </div>
      {item.type === 'tv' && (
        <aside className="inspector surface" aria-label="Episodes">
          <div className="inspector-head">
            {seasons.length > 1 && season != null
              ? (
                <MenuButton label={seasonName(season)} align="left">
                  {close => seasons.map(s => (
                    <MenuItem key={s.seasonNumber} selected={s.seasonNumber === season} onSelect={() => { setSeason(s.seasonNumber); close() }}>
                      {seasonName(s.seasonNumber)}<span className="quiet">{s.episodeCount} episodes</span>
                    </MenuItem>
                  ))}
                </MenuButton>
              )
              : <h3 className="inspector-title">{season != null ? seasonName(season) : 'Episodes'}</h3>}
            <div className="mini-search"><Icon name="search" size={12} /><input placeholder="Find an episode" aria-label="Find an episode" value={epQuery} onChange={e => setEpQuery(e.target.value)} /></div>
          </div>
          <div className="episode-list">
            {episodesFailed
              ? <ErrorCard className="in-list" report={report('Couldn’t load these episodes', `Loading season ${season}`, episodesFailed)} onRetry={() => setAttempt(a => a + 1)} />
              : episodes === null ? <Spinner label="Loading episodes…" />
                : filtered.length === 0 ? <p className="quiet pad">{epQuery.trim() ? `No episode matches “${epQuery.trim()}”` : 'No episodes yet'}</p>
                  : filtered.map(ep => {
                    const p = progressFraction(progress.find(x => x.id === `tv:${item.tmdbId}:${ep.season_number}:${ep.episode_number}`))
                    const current = recent?.resumeSeason === ep.season_number && recent?.resumeEpisode === ep.episode_number
                    return (
                      <button key={ep.episode_number} className={cx('episode', current && 'is-current')} onClick={() => playEpisode(ep)} aria-label={`Play episode ${ep.episode_number}, ${ep.name}`}>
                        <div className="episode-still">
                          {ep.still_path ? <img src={imageUrl(ep.still_path, 'w300')} alt="" loading="lazy" /> : <Icon name="tv" size={18} />}
                          <span className="episode-play"><Icon name="play" size={14} fill stroke={0} /></span>
                          {p > 0 && <div className="progress"><div style={{ width: `${p * 100}%` }} /></div>}
                        </div>
                        <div className="episode-text">
                          <div className="episode-num">Episode {ep.episode_number}{ep.runtime ? ` · ${minutesText(ep.runtime)}` : ''}</div>
                          <div className="episode-name clamp-1">{ep.name}</div>
                          <div className="episode-desc clamp-2">{ep.overview}</div>
                        </div>
                      </button>
                    )
                  })}
          </div>
        </aside>
      )}
      </div>
    </div>
  )
}
