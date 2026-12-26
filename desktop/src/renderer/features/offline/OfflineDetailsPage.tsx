// A downloaded title's page, built only from what was saved with it, so it works with no connection. Like the details
// page, without servers, sources or cast: the picture (the player docks there) with Play, the description,
// Favourites, Movie or Show settings and Manage download. A show lists only the seasons and episodes that are downloaded.
import { useEffect, useMemo, useState } from 'react'
import type { OfflineDownload } from '@shared/types'
import { showKey } from '@shared/introSkip'
import { Icon } from '@/components/Icon'
import { MenuButton, MenuItem } from '@/components/Media'
import { cx, episodeText, minutesText } from '@/lib/format'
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
      <div className="details-layout">
      <PlayerSlot item={item} image={backdrop ?? poster} label={label}
        meta={<>
          <span>{tv ? 'TV' : 'Movie'}</span>
          {title.year && <span>{title.year}</span>}
          {title.genres && <span>{title.genres}</span>}
        </>}
        detail={resume?.episode ? episodeText(resume.episode.season, resume.episode.episode, resume.episode.name) : undefined}
        progress={started ? resumeProgress : undefined} disabled={!resume} onPlay={() => resume && play(resume)} />
        <div className="details-main">
          <section className="details-info" aria-label="About">
            <p className="offline-line"><Icon name="check" size={13} />Downloaded · {formatBytes(bytes)}{tv ? ` · ${done.length} episode${done.length === 1 ? '' : 's'}` : ''}</p>
            {title.description && <p className="details-desc">{title.description}</p>}
            <div className="details-actions">
              <button className={cx('btn', favorite && 'is-active')} aria-pressed={favorite} onClick={() => toast(toggle(item) ? 'Added to favourites' : 'Removed from favourites')}>
                <Icon name="heart" size={14} fill={favorite} />{favorite ? 'In favourites' : 'Add to favourites'}
              </button>
              <button className={cx('btn', customised && 'is-active')} onClick={() => openTitleSettings(item, seasons)}>
                <Icon name="gear" size={14} />{titleKind(item) === 'movie' ? 'Movie settings' : 'Show settings'}
              </button>
              <button className="btn" onClick={() => openManage(`${title.type}:${title.tmdbId}`)}>
                <Icon name="download" size={14} />Manage download
              </button>
            </div>
            {!tv && items[0].state !== 'done' && (
              <button className="offline-movie-progress surface" onClick={() => openDownloadDetails(items[0].id)}>
                <StateText d={items[0]} /><ProgressBar d={items[0]} />
              </button>
            )}
          </section>
        </div>
        {tv && (
          <aside className="inspector surface" aria-label="Episodes">
            <div className="inspector-head">
              <MenuButton label={`Season ${season}`} align="left">
                {close => seasons.map(n => (
                  <MenuItem key={n} selected={n === season} onSelect={() => { setSeason(n); close() }}>
                    Season {n}<span className="quiet">{items.filter(d => d.episode?.season === n).length} downloaded</span>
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
                      <span className="episode-play">{ready ? <Icon name="play" size={14} fill stroke={0} /> : <Icon name="download" size={14} />}</span>
                      {ready && p > 0 && <div className="progress"><div style={{ width: `${p * 100}%` }} /></div>}
                      {!ready && <ProgressBar d={d} className="dl-still-bar" />}
                    </div>
                    <div className="episode-text">
                      <div className="episode-num">Episode {ep.episode}{ep.runtime ? ` · ${minutesText(ep.runtime)}` : ''}{ready ? ` · ${formatBytes(d.total)}` : ''}</div>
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
