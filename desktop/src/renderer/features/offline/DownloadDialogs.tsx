// The two dialogs about downloads: one download in detail (speed, time left, sizes, pause, cancel), and Manage, which
// deletes a movie or a show's episodes and, with a connection, downloads more episodes of the show.
import { useEffect, useMemo, useState } from 'react'
import { createPortal } from 'react-dom'
import { create } from 'zustand'
import type { OfflineDownload } from '@shared/types'
import { airedEpisodesBy } from '@shared/released'
import { Icon } from '@/components/Icon'
import { cx } from '@/lib/format'
import { tmdb, type TvDetails, type TvEpisode } from '@/lib/tmdb'
import { tvSchedule } from '@/lib/schedule'
import { toast, useNav } from '@/stores/ui'
import { usePlayer } from '@/stores/player'
import { downloadsOf, formatBytes, formatEta, formatSpeed, fractionOf, isActive, useOffline, useOnline } from '@/stores/offline'
import { confirmAction } from '../party/ConfirmDialog'
import { seasonsOf } from '../details/actions'
import { Group, ProgressBar, Sheet, episodeLine, ipcMessage, posterOf } from './common'

const useDialogs = create<{ progress: string | null; manage: string | null }>(() => ({ progress: null, manage: null }))
/** Opens a download's details (`id`), or Manage for a title (`key`: `movie:603`, `tv:1399`). */
export const openDownloadDetails = (id: string) => useDialogs.setState({ progress: id })
export const openManage = (key: string) => useDialogs.setState({ manage: key })

export function DownloadDialogsHost() {
  const { progress, manage } = useDialogs()
  return createPortal(<>
    {progress && <ProgressSheet id={progress} onClose={() => useDialogs.setState({ progress: null })} />}
    {manage && <ManageDialog keyName={manage} onClose={() => useDialogs.setState({ manage: null })} />}
  </>, document.body)
}

/** Asks first, then deletes a download (and stops it if it's running). */
export async function deleteDownload(d: OfflineDownload): Promise<boolean> {
  const what = d.episode ? `${d.title.title} · S${d.episode.season} E${d.episode.episode}` : d.title.title
  const ok = await confirmAction(d.state === 'done' ? 'Delete download?' : 'Cancel download?',
    d.state === 'done' ? `${what} will be removed from this PC. You can download it again later.` : `${what} stops downloading and what was saved of it is deleted.`,
    d.state === 'done' ? 'Delete' : 'Cancel download')
  if (!ok) return false
  // It can't be deleted while it plays.
  if (usePlayer.getState().offline?.id === d.id) usePlayer.getState().close()
  await window.vela.offline.remove(d.id).catch(err => toast(ipcMessage(err)))
  return true
}

/** Asks first, then deletes every download of a title (stopping the ones running). */
export async function deleteTitleDownloads(items: OfflineDownload[]): Promise<boolean> {
  const first = items[0]
  if (!first) return false
  if (items.length === 1) return deleteDownload(first)
  const ok = await confirmAction('Delete all downloads?', `Every downloaded episode of ${first.title.title} will be removed from this PC, and the ones on their way stop.`, 'Delete all')
  if (!ok) return false
  if (items.some(d => usePlayer.getState().offline?.id === d.id)) usePlayer.getState().close()
  for (const d of items) await window.vela.offline.remove(d.id).catch(() => {})
  return true
}

function Stat({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div className="dl-stat">
      <div className="dl-stat-label">{label}</div>
      <div className="dl-stat-value">{value}</div>
      {hint && <div className="dl-stat-hint">{hint}</div>}
    </div>
  )
}

function ProgressSheet({ id, onClose }: { id: string; onClose: () => void }) {
  const d = useOffline(s => s.list.find(x => x.id === id))
  // Deleted, or the list hasn't got it any more.
  useEffect(() => { if (!d) onClose() }, [d, onClose])
  if (!d) return null
  const pct = Math.floor(fractionOf(d) * 1000) / 10
  const eta = formatEta(d.eta, false)
  const status = d.state === 'downloading' ? 'Downloading' : d.state === 'queued' ? 'Waiting its turn' : d.state === 'paused' ? 'Paused'
    : d.state === 'waiting' ? 'Waiting' : d.state === 'failed' ? 'Stopped' : 'Downloaded'
  return (
    <Sheet title={d.title.title} label={`Download of ${d.title.title}`} art={posterOf(d.title, d)} onClose={onClose}
      subtitle={d.episode ? episodeLine(d) : [d.title.year, 'Movie'].filter(Boolean).join(' · ')}
      footer={<>
        <button className="btn danger" onClick={async () => { if (await deleteDownload(d)) onClose() }}>
          <Icon name="trash" size={13} />{d.state === 'done' ? 'Delete' : 'Cancel download'}
        </button>
        <span className="grow" />
        {d.state === 'done' ? null
          : d.state === 'paused' || d.state === 'failed'
            ? <button className="btn btn-primary" onClick={() => window.vela.offline.resume(d.id)}><Icon name="play" size={12} fill />{d.state === 'failed' ? 'Try again' : 'Resume'}</button>
            : <button className="btn" onClick={() => window.vela.offline.pause(d.id)}><Icon name="pause" size={12} fill />Pause</button>}
      </>}>
      <div className={cx('dl-hero', `is-${d.state}`)}>
        <div className="dl-hero-top">
          <div className="dl-percent">{d.state === 'done' ? 100 : pct.toFixed(pct < 10 ? 1 : 0)}<span>%</span></div>
          <div className="dl-hero-state">
            <span className={cx('dl-dot', `is-${d.state}`)} />{status}
            {d.state === 'downloading' && eta ? <span className="muted"> · {eta} left</span> : null}
          </div>
        </div>
        <ProgressBar d={d} className="is-large" />
        {(d.state === 'failed' || d.state === 'waiting') && d.error ? <p className={cx('dl-hero-error', d.state === 'waiting' && 'is-warn')}>{d.error}</p> : null}
      </div>
      <div className="dl-stats">
        <Stat label="Speed" value={d.state === 'downloading' && d.speed > 0 ? formatSpeed(d.speed) : '—'} hint={d.state === 'downloading' && d.speed > 0 ? `${((d.speed * 8) / 1e6).toFixed(d.speed * 8 / 1e6 < 10 ? 1 : 0)} Mbps` : undefined} />
        <Stat label="Time left" value={d.state === 'done' ? 'Done' : d.state === 'downloading' && eta ? eta : '—'} />
        <Stat label="Downloaded" value={formatBytes(d.bytes)} />
        <Stat label="Size" value={d.total > 0 ? formatBytes(d.total) : d.source.sizeBytes ? `About ${formatBytes(d.source.sizeBytes)}` : '—'} />
      </div>
      <Group>
        <div className="form-row"><div>File</div><div className="form-control dl-value clamp-1" title={d.source.release}>{d.source.name}</div></div>
        <div className="form-row"><div>Captions</div><div className="form-control dl-value">{d.caption ? `${d.caption.label}${d.caption.saved ? '' : ' (not saved yet)'}` : 'Only the ones in the file'}</div></div>
        <div className="form-row"><div>Started</div><div className="form-control dl-value">{new Date(d.createdAt).toLocaleString()}</div></div>
      </Group>
    </Sheet>
  )
}

function ManageDialog({ keyName, onClose }: { keyName: string; onClose: () => void }) {
  const list = useOffline(s => s.list)
  const mine = useMemo(() => downloadsOf(list, keyName), [list, keyName])
  const online = useOnline()
  const first = mine[0]
  useEffect(() => { if (!first) onClose() }, [first, onClose])
  if (!first) return null
  const title = first.title
  const total = mine.reduce((n, d) => n + (d.state === 'done' ? d.total : d.bytes), 0)
  const deleteAll = async () => {
    const ok = await confirmAction('Delete all downloads?', `Every downloaded episode of ${title.title} will be removed from this PC.`, 'Delete all')
    if (!ok) return
    if (mine.some(d => usePlayer.getState().offline?.id === d.id)) usePlayer.getState().close()
    for (const d of mine) await window.vela.offline.remove(d.id).catch(() => {})
    onClose()
    if (useNav.getState().route.name === 'offline-details') useNav.getState().root({ name: 'downloads' })
  }
  return (
    <Sheet title="Manage download" label={`Manage ${title.title}`} art={posterOf(title, first)} onClose={onClose}
      subtitle={<>{title.title}<span className="muted"> · {formatBytes(total)} on this PC</span></>}
      footer={<>
        {title.type === 'tv' && mine.length > 1 ? <button className="btn danger" onClick={deleteAll}><Icon name="trash" size={13} />Delete all</button> : null}
        <span className="grow" />
        <button className="btn btn-primary" onClick={onClose}>Done</button>
      </>}>
      {title.type === 'movie' ? (
        <>
          <Group>
            <div className="form-row"><div>File</div><div className="form-control dl-value clamp-1" title={first.source.release}>{first.source.name}</div></div>
            <div className="form-row"><div>Size</div><div className="form-control dl-value">{formatBytes(first.total || first.bytes)}</div></div>
            <div className="form-row"><div>Captions</div><div className="form-control dl-value">{first.caption ? first.caption.label : 'Only the ones in the file'}</div></div>
            {first.completedAt ? <div className="form-row"><div>Downloaded</div><div className="form-control dl-value">{new Date(first.completedAt).toLocaleDateString()}</div></div> : null}
          </Group>
          <Group footer="You can download it again later.">
            <button className="form-row form-link dl-delete-row" onClick={async () => { if (await deleteDownload(first)) onClose() }}>
              <span><Icon name="trash" size={13} /> {first.state === 'done' ? 'Delete download' : 'Cancel download'}</span>
            </button>
          </Group>
        </>
      ) : (
        <>
          <EpisodeList items={mine} />
          <MoreEpisodes base={mine.find(d => d.state === 'done') ?? first} have={mine} online={online} />
        </>
      )}
    </Sheet>
  )
}

/** A show's downloads, season by season, each with its size and a button to delete it. */
function EpisodeList({ items }: { items: OfflineDownload[] }) {
  const seasons = [...new Set(items.map(d => d.episode!.season))]
  return (
    <>
      {seasons.map(s => (
        <Group key={s} title={`Season ${s}`}>
          {items.filter(d => d.episode!.season === s).map(d => (
            <div key={d.id} className="form-row dl-manage-row">
              <span className="dl-episode-num">E{d.episode!.episode}</span>
              <span className="grow dl-manage-text">
                <span className="clamp-1">{d.episode!.name || `Episode ${d.episode!.episode}`}</span>
                <span className="dl-manage-sub">{d.state === 'done' ? formatBytes(d.total) : isActive(d) || d.state === 'paused' ? `${Math.round(fractionOf(d) * 100)}% · ${formatBytes(d.bytes)} of ${d.total ? formatBytes(d.total) : '…'}` : d.error ?? 'Stopped'}</span>
              </span>
              {d.state !== 'done' && <button className="btn small" onClick={() => openDownloadDetails(d.id)}>Details</button>}
              <button className="btn-icon small tb-btn" aria-label={`Delete episode ${d.episode!.episode}`} title="Delete" onClick={() => void deleteDownload(d)}><Icon name="trash" size={13} /></button>
            </div>
          ))}
        </Group>
      ))}
    </>
  )
}

/** With a connection: the show's other episodes, to download with the file closest to the ones already saved. */
function MoreEpisodes({ base, have, online }: { base: OfflineDownload; have: OfflineDownload[]; online: boolean }) {
  const title = base.title
  const [seasons, setSeasons] = useState<number[] | null>(null)
  const [season, setSeason] = useState<number>(base.episode!.season)
  const [episodes, setEpisodes] = useState<TvEpisode[] | null>(null)
  const [picked, setPicked] = useState<Set<number>>(new Set())
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const saved = (s: number, e: number) => have.some(d => d.episode?.season === s && d.episode?.episode === e && d.state !== 'failed')

  useEffect(() => {
    if (!online) return
    let live = true
    Promise.all([tmdb<TvDetails>(`/tv/${title.tmdbId}`), tvSchedule(title.tmdbId, title.imdbId)])
      .then(([tv, schedule]) => { if (live) setSeasons(seasonsOf(tv, schedule).map(s => s.seasonNumber).filter(n => n > 0)) })
      .catch(err => { if (live) setError(ipcMessage(err)) })
    return () => { live = false }
  }, [online, title.tmdbId, title.imdbId])

  useEffect(() => {
    if (!online || !seasons) return
    let live = true
    setEpisodes(null); setPicked(new Set())
    Promise.all([tmdb<{ episodes?: TvEpisode[] }>(`/tv/${title.tmdbId}/season/${season}`), tvSchedule(title.tmdbId, title.imdbId)])
      .then(([r, schedule]) => { if (live) setEpisodes(airedEpisodesBy(r.episodes ?? [], schedule).sort((a, b) => a.episode_number - b.episode_number)) })
      .catch(err => { if (live) setError(ipcMessage(err)) })
    return () => { live = false }
  }, [online, seasons, season, title.tmdbId, title.imdbId])

  if (!online) {
    return (
      <Group title="More episodes">
        <div className="form-row dl-offline-note"><Icon name="sync" size={14} />Connect to Wi‑Fi or mobile data to download more episodes.</div>
      </Group>
    )
  }
  const missing = (episodes ?? []).filter(e => !saved(season, e.episode_number))
  const start = async () => {
    const chosen = missing.filter(e => picked.has(e.episode_number))
    if (!chosen.length) return
    setBusy(true); setError(null)
    try {
      const r = await window.vela.offline.more(base.id, chosen.map(e => ({ season: e.season_number, episode: e.episode_number, name: e.name, overview: e.overview, runtime: e.runtime ?? null, stillPath: e.still_path ?? null })))
      toast(r.started ? `Downloading ${r.started} episode${r.started === 1 ? '' : 's'}` : 'Nothing new to download')
      if (r.missing.length) setError(`Real-Debrid has no file for ${r.missing.join(', ')}.`)
      setPicked(new Set())
    } catch (err) { setError(ipcMessage(err)) }
    setBusy(false)
  }
  return (
    <Group title="More episodes" footer="Each one gets the file closest to the episodes you already have, and the same kind of caption track.">
      <div className="form-row">
        <div>Season</div>
        <div className="form-control">
          <select className="text-input" aria-label="Season" value={season} disabled={!seasons} onChange={e => setSeason(Number(e.target.value))}>
            {(seasons ?? [season]).map(n => <option key={n} value={n}>Season {n}</option>)}
          </select>
        </div>
      </div>
      {error && <div className="form-row"><span className="dl-error">{error}</span></div>}
      {!episodes ? <div className="form-row dl-wait"><div className="spinner small" />Loading episodes…</div>
        : !missing.length ? <div className="form-row muted small">Every episode of season {season} is downloaded.</div>
          : (
            <>
              <div className="form-row dl-pick-all">
                <label className="dl-check"><input type="checkbox" checked={picked.size === missing.length} onChange={e => setPicked(e.target.checked ? new Set(missing.map(x => x.episode_number)) : new Set())} />All {missing.length} episodes</label>
              </div>
              {missing.map(e => (
                <label key={e.episode_number} className="form-row dl-check dl-more-row">
                  <input type="checkbox" checked={picked.has(e.episode_number)} onChange={() => setPicked(p => { const n = new Set(p); if (n.has(e.episode_number)) n.delete(e.episode_number); else n.add(e.episode_number); return n })} />
                  <span className="dl-episode-num">E{e.episode_number}</span><span className="grow clamp-1">{e.name}</span>
                  {e.runtime ? <span className="muted small">{e.runtime}m</span> : null}
                </label>
              ))}
              <div className="form-row dl-more-actions">
                <span className="grow" />
                <button className="btn btn-primary small" disabled={busy || !picked.size} onClick={start}>
                  <Icon name="download" size={12} stroke={2.2} />{busy ? 'Starting…' : `Download ${picked.size || ''} episode${picked.size === 1 ? '' : 's'}`.replace('  ', ' ')}
                </button>
              </div>
            </>
          )}
    </Group>
  )
}
