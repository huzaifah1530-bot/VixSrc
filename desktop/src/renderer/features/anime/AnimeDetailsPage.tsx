import { useEffect, useMemo, useState } from 'react'
import type { AnimeDetails, AnimeEpisode, MediaItem } from '@shared/types'
import { Icon } from '@/components/Icon'
import { ErrorCard, Spinner } from '@/components/Media'
import { Segmented } from '@/components/Chrome'
import { animeSlug } from '@/lib/tmdb'
import { progressFraction, useIsFavorite, useLibrary } from '@/stores/library'
import { usePlayer } from '@/stores/player'
import { useSettings } from '@/stores/settings'
import { toast, useNav } from '@/stores/ui'
import { cx } from '@/lib/format'
import { showKey } from '@shared/introSkip'
import { guardPartyLeave } from '../party/ConfirmDialog'
import { PlayerSlot, revealPlayer } from '../details/PlayerSlot'
import { openTitleSettings } from '../titlesettings/TitleSettingsDialog'
import { isCustomised, titleSettingsOf, useTitleSettings } from '@/stores/titleSettings'
import { openAnimeDownload } from '../offline/AnimeSetupDialog'
import { titleKeyOf, useOffline } from '@/stores/offline'
import { errorText } from '@/lib/errorReport'

/** "Episode 3 · Title", without repeating "Episode 3" when that is the whole title. */
const episodeLine = (ep: AnimeEpisode) => `Episode ${ep.number}${ep.title && ep.title !== `Episode ${ep.number}` ? ` · ${ep.title}` : ''}`

export function AnimeDetailsPage({ item }: { item: MediaItem }) {
  const [details, setDetails] = useState<AnimeDetails | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [query, setQuery] = useState('')
  const [audio, setAudio] = useState<'all' | 'sub' | 'dub'>('all')
  const server = useSettings(s => s.animeServers[0])
  const progress = useLibrary(s => s.watchProgress)
  const recent = useLibrary(s => s.recents.find(r => r.tmdbId === item.tmdbId))
  const favorite = useIsFavorite(item)
  const toggle = useLibrary(s => s.toggleFavorite)
  const playAnime = usePlayer(s => s.playAnime)
  const playing = usePlayer(s => (s.item?.tmdbId === item.tmdbId ? s.anime?.episode.number : null))
  const hasDownloads = useOffline(s => s.list.some(d => titleKeyOf(d.title) === titleKeyOf(item)))
  const load = () => {
    const slug = animeSlug(item)
    if (!slug || !server) { setError('No anime server is set'); return }
    setError(null); setDetails(null)
    window.vela.anime.details(server.base, slug)
      .then(setDetails)
      .catch(e => setError(errorText(e) || 'No details'))
  }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(load, [item.tmdbId, server?.base])

  const full: MediaItem = useMemo(() => details ? {
    ...item,
    description: details.description || item.description,
    posterPath: item.posterPath || details.show.posterURL,
    backdropPath: item.backdropPath || details.show.posterURL
  } : item, [details, item])

  const hasDub = !!details?.episodes.some(e => e.hasDub)
  const episodes = useMemo(() => {
    const q = query.trim().toLowerCase()
    return (details?.episodes ?? []).filter(e =>
      (audio === 'all' || (audio === 'sub' ? e.hasSub : e.hasDub)) &&
      (!q || e.number === q || e.title.toLowerCase().includes(q)))
  }, [details, query, audio])

  const play = (ep: AnimeEpisode) => details && guardPartyLeave(`Playing ${item.title}, episode ${ep.number}`, () => { playAnime(full, details, ep, 0); revealPlayer() })
  const customised = useTitleSettings(s => isCustomised(s.byTitle[showKey(item)] ? titleSettingsOf(item) : null))
  const resumeEp = details?.episodes.find(e => Math.floor(Number(e.number)) === recent?.resumeEpisode) ?? details?.episodes[0]
  // The description from the card is only its Japanese title until the page loads: don't show it as a synopsis.
  const description = details?.description || (item.description !== item.title && item.description !== details?.show.japaneseTitle ? item.description : '')
  const meta = (
    <>
      {details?.show.kind && <span>{details.show.kind}</span>}
      {full.year && <span>{full.year}</span>}
    </>
  )
  return (
    <div className="page details has-inspector">
      <div className="details-layout">
      <PlayerSlot item={item} image={full.posterPath || null} meta={meta}
        label={recent?.resumeEpisode ? 'Resume' : 'Play'}
        detail={resumeEp && (recent?.resumeEpisode || resumeEp.number !== '1') ? episodeLine(resumeEp) : undefined}
        progress={recent?.resumeEpisode ? progress.find(p => p.id === `tv:${item.tmdbId}:1:${recent.resumeEpisode}` && !p.completed) : undefined}
        disabled={!resumeEp} onPlay={() => resumeEp && play(resumeEp)} />
      <div className="details-main">
        <section className="details-info" aria-label="About">
          {details?.show.japaneseTitle && details.show.japaneseTitle !== item.title && <p className="details-facts"><span>{details.show.japaneseTitle}</span></p>}
          {description && <p className="details-desc">{description}</p>}
          <div className="details-actions">
            <button className={cx('btn', favorite && 'is-active')} aria-pressed={favorite} onClick={() => toast(toggle(full) ? 'Added to favourites' : 'Removed from favourites')}>
              <Icon name="heart" size={14} fill={favorite} />{favorite ? 'In favourites' : 'Add to favourites'}
            </button>
            <button className="btn" disabled={!details || !server || !resumeEp}
              onClick={() => details && server && resumeEp && openAnimeDownload(full, details, server, resumeEp)}>
              <Icon name="download" size={14} />Download episodes
            </button>
            {hasDownloads && (
              <button className="btn" onClick={() => useNav.getState().push({ name: 'offline-details', key: titleKeyOf(item), title: item.title })}>
                <Icon name="check" size={14} />Downloaded episodes
              </button>
            )}
            <button className={cx('btn', customised && 'is-active')} onClick={() => openTitleSettings(full)}>
              <Icon name="gear" size={14} />Anime settings
            </button>
          </div>
        </section>
        {error && (
          <ErrorCard report={{ title: 'Couldn’t load this anime', message: 'Try again, or choose another anime server in Settings.', where: 'Anime page', doing: 'Loading the episode list', item: `${item.title} (${item.tmdbId})`, server: server?.name, details: error }}
            onRetry={load} />
        )}
      </div>

      <aside className="inspector surface" aria-label="Episodes">
        <div className="inspector-head">
          {hasDub
            ? <Segmented label="Audio" small value={audio} onChange={setAudio} options={[{ value: 'all', label: 'All' }, { value: 'sub', label: 'Sub' }, { value: 'dub', label: 'Dub' }]} />
            : <h3 className="inspector-title">Episodes</h3>}
          <div className="mini-search"><Icon name="search" size={12} /><input placeholder="Find an episode" aria-label="Find an episode" value={query} onChange={e => setQuery(e.target.value)} /></div>
        </div>
        <div className="episode-list compact">
          {!details && !error ? <Spinner label="Loading episodes…" />
            : episodes.length === 0 ? <p className="quiet pad">{query.trim() ? `No episode matches “${query.trim()}”` : audio === 'dub' ? 'No dubbed episodes yet' : 'No episodes yet'}</p>
              : episodes.map(ep => {
                const n = Math.floor(Number(ep.number))
                const p = progressFraction(progress.find(x => x.id === `tv:${item.tmdbId}:1:${n}`))
                return (
                  <button key={ep.number} className={cx('episode anime-ep', (playing === ep.number || (!playing && recent?.resumeEpisode === n)) && 'is-current')} onClick={() => play(ep)} aria-label={`Play ${episodeLine(ep)}`}>
                    <span className="ep-number">{ep.number}</span>
                    <div className="episode-text">
                      <div className="episode-name clamp-1">{ep.title || `Episode ${ep.number}`}</div>
                      {hasDub && (
                        <div className="ep-tags">
                          {ep.hasSub && <span className="tag">Sub</span>}
                          {ep.hasDub && <span className="tag">Dub</span>}
                        </div>
                      )}
                      {p > 0 && <div className="progress inline"><div style={{ width: `${p * 100}%` }} /></div>}
                    </div>
                  </button>
                )
              })}
        </div>
      </aside>
      </div>
    </div>
  )
}
