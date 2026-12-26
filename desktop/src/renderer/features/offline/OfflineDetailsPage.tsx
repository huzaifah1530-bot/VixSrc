// A downloaded title's page, built only from what was saved with it, so it works with no connection. Like the details
// page, without servers, sources or cast: the picture (the player docks there), the description, Play, Favourite,
// Movie / Show Settings and Manage download. A show lists only the seasons and episodes that are downloaded.
import { useEffect, useMemo, useState } from 'react'
import type { OfflineDownload } from '@shared/types'
import { showKey } from '@shared/introSkip'
import { Icon } from '@/components/Icon'
import { MenuButton, MenuItem } from '@/components/Media'
import { cx } from '@/lib/format'
import { progressFraction, useIsFavorite, useLibrary } from '@/stores/library'
import { usePlayer } from '@/stores/player'
import { toast, useNav } from '@/stores/ui'
import { isCustomised, titleSettingsOf, useTitleSettings } from '@/stores/titleSettings'
import { formatBytes, mediaItemOf, useTitleDownloads } from '@/stores/offline'
import { guardPartyLeave } from '../party/ConfirmDialog'
import { PlayerSlot, revealPlayer } from '../details/PlayerSlot'
import { openTitleSettings, titleKind } from '../titlesettings/TitleSettingsDialog'
import { ProgressBar, StateText, posterOf } from './common'
import { deleteDownload, openDownloadDetails, openManage } from './DownloadDialogs'
import { showContextMenu } from '@/components/Media'

export function OfflineDetailsPage({ keyName }: { keyName: string }) {
  const items = useTitleDownloads(keyName)
  const first = items[0]
  // Everything deleted: back to the list.
  useEffect(() => { if (!first) useNav.getState().root({ name: 'downloads' }) }, [first])
  return first ? <Page items={items} /> : null
}

function Page({ items }: { items: OfflineDownload[] }) {
  const title = items[0].title
  const item = useMemo(() => mediaItemOf(title), [title])
  const tv = title.type === 'tv'
  const done = items.filter(d => d.state === 'done')
  const seasons = useMemo(() => [...new Set(items.map(d => d.episode?.season ?? 0))].sort((a, b) => a - b), [items])
  const recent = useLibrary(s => s.recents.find(r => r.tmdbId === item.tmdbId && r.type === item.type))
  const progress = useLibrary(s => s.watchProgress)
  const favorite = useIsFavorite(item)
  const toggle = useLibrary(s => s.toggleFavorite)
  const customised = useTitleSettings(s => isCustomised(s.byTitle[showKey(item)] ? titleSettingsOf(item) : null))
  const [season, setSeason] = useState<number>(() => (recent?.resumeSeason != null && seasons.includes(recent.resumeSeason) ? recent.resumeSeason : seasons[0]))
  useEffect(() => { if (!seasons.includes(season)) setSeason(seasons[0]) }, [seasons, season])
  const startOffline = usePlayer(s => s.playOffline)
  const play = (d: OfflineDownload) => guardPartyLeave(`Playing ${title.title}`, () => { startOffline(d); revealPlayer() })

  // Play: the episode you were watching, if it's downloaded, else the first one that is.
  const resume = tv ? done.find(d => d.episode?.season === recent?.resumeSeason && d.episode?.episode === recent?.resumeEpisode) ?? done[0] : done[0]
  const progressFor = (d: OfflineDownload) => progress.find(p => p.id === (d.episode ? `tv:${item.tmdbId}:${d.episode.season}:${d.episode.episode}` : `movie:${item.tmdbId}`))
  const resumeProgress = resume ? progressFor(resume) : undefined
  const started = !!resumeProgress && !resumeProgress.completed && resumeProgress.position > 0
  const label = started ? 'Resume' : 'Play'
  const backdrop = items.find(d => d.art.backdrop)?.art.backdrop ?? null
  const poster = posterOf(title, items[0])
  const bytes = items.reduce((n, d) => n + (d.state === 'done' ? d.total : d.bytes), 0)
  const shown = items.filter(d => (d.episode?.season ?? 0) === season)

  return (
    <div className={cx('page details offline-details', tv && 'has-inspector')}>
      <PlayerSlot item={item} image={backdrop ?? poster} label={label}
        detail={resume?.episode ? `S${resume.episode.season} · E${resume.episode.episode}${resume.episode.name ? ` · ${resume.episode.name}` : ''}` : [tv ? 'Series' : 'Movie', title.year, 'Downloaded'].filter(Boolean).join(' · ')}
        progress={started ? resumeProgress : undefined} disabled={!resume} onPlay={() => resume && play(resume)} />
      <div className="details-layout">
        <div className="details-main">
          <section className="details-hero is-compact">
            {backdrop && <img className="details-backdrop" src={backdrop} alt="" />}
            <div className="hero-scrim" />
            <div className="details-hero-body">
              {poster && <img className="details-poster" src={poster} alt="" />}
              <div>
                <span className="eyebrow">{[tv ? 'Series' : 'Movie', title.year, title.genres].filter(Boolean).join(' · ')}</span>
                <h2 className="details-title">{title.title}</h2>
                <div className="offline-badge"><Icon name="download" size={11} stroke={2.4} />Downloaded · {formatBytes(bytes)}{tv ? ` · ${done.length} episode${done.length === 1 ? '' : 's'}` : ''}</div>
                <p className="details-desc">{title.description}</p>
                <div className="hero-actions">
                  <button className="btn btn-primary" disabled={!resume} onClick={() => resume && play(resume)}><Icon name="play" size={14} fill />{resume?.episode && started ? `Resume S${resume.episode.season} · E${resume.episode.episode}` : label}</button>
                  <button className="btn" onClick={() => toast(toggle(item) ? 'Added to favourites' : 'Removed from favourites')}>
                    <Icon name="heart" size={14} fill={favorite} />{favorite ? 'In Favourites' : 'Favourite'}
                  </button>
                  <button className={cx('btn', customised && 'is-active')} onClick={() => openTitleSettings(item, seasons)}>
                    <Icon name="gear" size={14} />{titleKind(item) === 'movie' ? 'Movie' : 'Show'} Settings
                  </button>
                  <button className="btn" onClick={() => openManage(`${title.type}:${title.tmdbId}`)}>
                    <Icon name="download" size={14} />Manage download
                  </button>
                </div>
                {!tv && items[0].state !== 'done' && (
                  <button className="offline-movie-progress" onClick={() => openDownloadDetails(items[0].id)}>
                    <StateText d={items[0]} /><ProgressBar d={items[0]} />
                  </button>
                )}
              </div>
            </div>
          </section>
        </div>
        {tv && (
          <aside className="inspector glass" aria-label="Episodes">
            <div className="inspector-head">
              <MenuButton label={`Season ${season}`} align="left">
                {close => seasons.map(n => (
                  <MenuItem key={n} selected={n === season} onSelect={() => { setSeason(n); close() }}>
                    Season {n} <span className="muted">· {items.filter(d => d.episode?.season === n).length}</span>
                  </MenuItem>
                ))}
              </MenuButton>
            </div>
            <div className="episode-list">
              {shown.map(d => {
                const ep = d.episode!
                const p = progressFraction(progressFor(d))
                const ready = d.state === 'done'
                const current = recent?.resumeSeason === ep.season && recent?.resumeEpisode === ep.episode
                return (
                  <button key={d.id} className={cx('episode', current && 'is-current', !ready && 'is-pending')} onClick={() => (ready ? play(d) : openDownloadDetails(d.id))}
                    onContextMenu={e => showContextMenu(e, [
                      ...(ready ? [{ label: 'Play', onSelect: () => play(d) }] : [
                        { label: 'Details', onSelect: () => openDownloadDetails(d.id) },
                        d.state === 'paused' || d.state === 'failed'
                          ? { label: d.state === 'failed' ? 'Try again' : 'Resume', onSelect: () => window.vela.offline.resume(d.id) }
                          : { label: 'Pause', onSelect: () => window.vela.offline.pause(d.id) }
                      ]),
                      { label: 'Manage download…', onSelect: () => openManage(`${title.type}:${title.tmdbId}`) },
                      { label: ready ? 'Delete episode' : 'Cancel download', danger: true, separator: true, onSelect: () => void deleteDownload(d) }
                    ])}>
                    <div className="episode-still">
                      {d.art.still ? <img src={d.art.still} alt="" loading="lazy" /> : null}
                      <span className="episode-play">{ready ? <Icon name="play" size={14} fill /> : <Icon name="download" size={14} stroke={2.2} />}</span>
                      {ready && p > 0 && <div className="progress"><div style={{ width: `${p * 100}%` }} /></div>}
                      {!ready && <ProgressBar d={d} className="dl-still-bar" />}
                    </div>
                    <div className="episode-text">
                      <div className="episode-num">Episode {ep.episode}{ep.runtime ? ` · ${ep.runtime}m` : ''}{ready ? ` · ${formatBytes(d.total)}` : ''}</div>
                      <div className="episode-name clamp-1">{ep.name || `Episode ${ep.episode}`}</div>
                      {ready ? <div className="episode-desc clamp-2">{ep.overview}</div> : <StateText d={d} />}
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
