// The two dialogs about downloads: one download in detail (progress, speed, time left, sizes, pause, cancel), and
// Manage, which deletes a movie or a show's episodes and, with a connection, downloads more episodes of the show.
import { useEffect, useMemo, useState } from 'react'
import { createPortal } from 'react-dom'
import { create } from 'zustand'
import type { OfflineDownload } from '@shared/types'
import { airedEpisodesBy } from '@shared/released'
import { parseSourceName } from '@shared/sourceRating'
import { Icon } from '@/components/Icon'
import { CopyDetailsButton } from '@/components/Media'
import { cx, minutesText } from '@/lib/format'
import { errorText, itemLine } from '@/lib/errorReport'
import { tmdb, type TvDetails, type TvEpisode } from '@/lib/tmdb'
import { tvSchedule } from '@/lib/schedule'
import { toast, toastError, useNav } from '@/stores/ui'
import { usePlayer } from '@/stores/player'
import { downloadsOf, formatBytes, formatEta, formatSpeed, fractionOf, stateLine, stateName, useOffline, useOnline } from '@/stores/offline'
import { confirmAction } from '../party/ConfirmDialog'
import { seasonsOf } from '../details/actions'
import { DownloadProblem, Group, ProgressBar, Sheet, episodeLine, posterOf } from './common'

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

/** "Reacher · S1 · E3", or the movie's name. */
const whatOf = (d: OfflineDownload) => (d.episode ? `${d.title.title} · S${d.episode.season} · E${d.episode.episode}` : d.title.title)

/** Asks first, then deletes a download (and stops it if it's running). */
export async function deleteDownload(d: OfflineDownload): Promise<boolean> {
  const done = d.state === 'done'
  const ok = await confirmAction(
    done ? 'Delete this download?' : 'Cancel this download?',
    done ? `${whatOf(d)} will be deleted from this computer. You can download it again later.` : `${whatOf(d)} stops downloading, and what’s downloaded so far is deleted.`,
    done ? 'Delete download' : 'Cancel download',
    { danger: true, cancelLabel: done ? 'Cancel' : 'Keep downloading' })
  if (!ok) return false
  // It can't be deleted while it plays.
  if (usePlayer.getState().offline?.id === d.id) usePlayer.getState().close()
  await window.vela.offline.remove(d.id).catch(err => toastError({
    title: 'Couldn’t delete the download', where: 'Downloads', doing: 'Deleting a download', item: itemLine(d.title, d.episode?.season, d.episode?.episode), details: errorText(err)
  }))
  return true
}

/** Asks first, then deletes every download of a title (stopping the ones running). */
export async function deleteTitleDownloads(items: OfflineDownload[]): Promise<boolean> {
  const first = items[0]
  if (!first) return false
  if (items.length === 1) return deleteDownload(first)
  const ok = await confirmAction('Delete every download of this show?', `All ${items.length} episodes of ${first.title.title} will be deleted from this computer, and the ones still downloading stop.`, `Delete ${items.length} downloads`, { danger: true })
  if (!ok) return false
  if (items.some(d => usePlayer.getState().offline?.id === d.id)) usePlayer.getState().close()
  const failed: string[] = []
  for (const d of items) await window.vela.offline.remove(d.id).catch(err => { failed.push(`${d.id}: ${errorText(err)}`) })
  if (failed.length) toastError({ title: `Couldn’t delete ${failed.length} of the downloads`, where: 'Downloads', doing: 'Deleting a show’s downloads', item: itemLine(first.title), details: failed })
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

/** "1080p" from the source's description, when it says. */
const qualityOf = (d: OfflineDownload) => { const r = parseSourceName(d.source.name).resolution; return r && r !== 'Unknown quality' ? r : null }

function ProgressSheet({ id, onClose }: { id: string; onClose: () => void }) {
  const d = useOffline(s => s.list.find(x => x.id === id))
  // Deleted, or the list hasn't got it any more.
  useEffect(() => { if (!d) onClose() }, [d, onClose])
  if (!d) return null
  const pct = Math.floor(fractionOf(d) * 100)
  const eta = formatEta(d.eta)
  const quality = qualityOf(d)
  return (
    <Sheet title={d.title.title} label={`Download of ${d.title.title}`} art={posterOf(d.title, d)} onClose={onClose}
      subtitle={d.episode ? episodeLine(d) : [d.title.year, 'Movie'].filter(Boolean).join(' · ')}
      footer={<>
        <button className="btn danger" onClick={async () => { if (await deleteDownload(d)) onClose() }}>
          <Icon name="trash" size={13} />{d.state === 'done' ? 'Delete download' : 'Cancel download'}
        </button>
        <span className="grow" />
        {d.state === 'done' ? null
          : d.state === 'paused' || d.state === 'failed'
            ? <button className="btn btn-primary" onClick={() => window.vela.offline.resume(d.id)}><Icon name={d.state === 'failed' ? 'refresh' : 'play'} size={12} fill={d.state !== 'failed'} />{d.state === 'failed' ? 'Try again' : 'Resume'}</button>
            : <button className="btn" onClick={() => window.vela.offline.pause(d.id)}><Icon name="pause" size={12} fill />Pause</button>}
      </>}>
      <div className={cx('dl-hero', `is-${d.state}`)}>
        <div className="dl-hero-top">
          <div className="dl-percent tabular">{d.state === 'done' ? 100 : pct}<span>%</span></div>
          <div className="dl-hero-state">
            <span className={cx('dl-dot', `is-${d.state}`)} />{stateName(d)}
            {d.state === 'downloading' && eta ? <span className="muted"> · {eta === 'Under a minute' ? 'under a minute' : eta} left</span> : null}
          </div>
        </div>
        <ProgressBar d={d} className="is-large" />
        {(d.state === 'failed' || d.state === 'waiting') && <DownloadProblem d={d} where="Downloads › Download details" />}
      </div>
      <div className="dl-stats">
        <Stat label="Speed" value={d.state === 'downloading' && d.speed > 0 ? formatSpeed(d.speed) : '—'} />
        <Stat label="Time left" value={d.state === 'done' ? 'Done' : d.state === 'downloading' && eta ? eta : '—'} />
        <Stat label="Downloaded" value={formatBytes(d.bytes)} />
        <Stat label="Size" value={d.total > 0 ? formatBytes(d.total) : d.source.sizeBytes ? `About ${formatBytes(d.source.sizeBytes)}` : '—'} />
      </div>
      <Group>
        {quality && <div className="form-row"><div>Quality</div><div className="form-control dl-value">{quality}</div></div>}
        <div className="form-row"><div>Captions</div><div className="form-control dl-value">{d.caption ? `${d.caption.label}${d.caption.saved ? '' : ' (not saved yet)'}` : 'Only those in the file'}</div></div>
        <div className="form-row"><div>Started</div><div className="form-control dl-value">{new Date(d.createdAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}</div></div>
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
  const quality = qualityOf(first)
  const deleteAll = async () => {
    if (!(await deleteTitleDownloads(mine))) return
    onClose()
    if (useNav.getState().route.name === 'offline-details') useNav.getState().root({ name: 'downloads' })
  }
  return (
    <Sheet title="Manage download" label={`Manage ${title.title}`} art={posterOf(title, first)} onClose={onClose}
      subtitle={<>{title.title}<span className="muted"> · {formatBytes(total)} on this computer</span></>}
      footer={<>
        {title.type === 'tv' && mine.length > 1 ? <button className="btn danger" onClick={deleteAll}><Icon name="trash" size={13} />Delete all</button> : null}
        <span className="grow" />
        <button className="btn btn-primary" onClick={onClose}>Done</button>
      </>}>
      {title.type === 'movie' ? (
        <>
          <Group>
            {quality && <div className="form-row"><div>Quality</div><div className="form-control dl-value">{quality}</div></div>}
            <div className="form-row"><div>Size</div><div className="form-control dl-value">{formatBytes(first.total || first.bytes)}</div></div>
            <div className="form-row"><div>Captions</div><div className="form-control dl-value">{first.caption ? first.caption.label : 'Only those in the file'}</div></div>
            {first.completedAt ? <div className="form-row"><div>Downloaded</div><div className="form-control dl-value">{new Date(first.completedAt).toLocaleDateString(undefined, { dateStyle: 'medium' })}</div></div> : null}
          </Group>
          <Group footer={first.state === 'done' ? 'You can download it again later.' : undefined}>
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
                <span className={cx('dl-manage-sub', d.state === 'failed' && 'is-bad')}>
                  {d.state === 'done' ? formatBytes(d.total) : d.state === 'failed' || d.state === 'waiting' ? stateLine(d) : `${stateLine(d)} · ${formatBytes(d.bytes)} of ${d.total ? formatBytes(d.total) : '…'}`}
                </span>
              </span>
              {d.state !== 'done' && <button className="btn small" onClick={() => openDownloadDetails(d.id)}>Details</button>}
              <button className="tb-btn small" aria-label={`Delete episode ${d.episode!.episode}`} title="Delete" onClick={() => void deleteDownload(d)}><Icon name="trash" size={13} /></button>
            </div>
          ))}
        </Group>
      ))}
    </>
  )
}

/** With a connection: the show's other episodes, to download in the same quality as the ones already saved. */
function MoreEpisodes({ base, have, online }: { base: OfflineDownload; have: OfflineDownload[]; online: boolean }) {
  const title = base.title
  const [seasons, setSeasons] = useState<number[] | null>(null)
  const [season, setSeason] = useState<number>(base.episode!.season)
  const [episodes, setEpisodes] = useState<TvEpisode[] | null>(null)
  const [picked, setPicked] = useState<Set<number>>(new Set())
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<{ title: string; message: string; details: string } | null>(null)
  const [attempt, setAttempt] = useState(0)
  const saved = (s: number, e: number) => have.some(d => d.episode?.season === s && d.episode?.episode === e && d.state !== 'failed')
  const loadFailed = (err: unknown) => setError({ title: 'Couldn’t load the episode list', message: 'Check your connection, then try again.', details: errorText(err) })

  useEffect(() => {
    if (!online) return
    let live = true
    setError(null)
    Promise.all([tmdb<TvDetails>(`/tv/${title.tmdbId}`), tvSchedule(title.tmdbId, title.imdbId)])
      .then(([tv, schedule]) => { if (live) setSeasons(seasonsOf(tv, schedule).map(s => s.seasonNumber).filter(n => n > 0)) })
      .catch(err => { if (live) loadFailed(err) })
    return () => { live = false }
  }, [online, title.tmdbId, title.imdbId, attempt])

  useEffect(() => {
    if (!online || !seasons) return
    let live = true
    setEpisodes(null); setPicked(new Set())
    Promise.all([tmdb<{ episodes?: TvEpisode[] }>(`/tv/${title.tmdbId}/season/${season}`), tvSchedule(title.tmdbId, title.imdbId)])
      .then(([r, schedule]) => { if (live) setEpisodes(airedEpisodesBy(r.episodes ?? [], schedule).sort((a, b) => a.episode_number - b.episode_number)) })
      .catch(err => { if (live) loadFailed(err) })
    return () => { live = false }
  }, [online, seasons, season, title.tmdbId, title.imdbId, attempt])

  if (!online) {
    return (
      <Group title="More episodes">
        <div className="form-row dl-offline-note"><Icon name="offline" size={14} />Connect to the internet to download more episodes.</div>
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
      if (r.missing.length) setError({ title: `No file found for ${r.missing.join(', ')}`, message: 'Try those again later, or download them one at a time with another source.', details: `Missing: ${r.missing.join(', ')}` })
      setPicked(new Set())
    } catch (err) { setError({ title: 'Couldn’t start those downloads', message: 'Try again.', details: errorText(err) }) }
    setBusy(false)
  }
  return (
    <Group title="More episodes" footer="New episodes download in the same quality as the ones you have.">
      <div className="form-row">
        <div>Season</div>
        <div className="form-control">
          <select aria-label="Season" value={season} disabled={!seasons} onChange={e => setSeason(Number(e.target.value))}>
            {(seasons ?? [season]).map(n => <option key={n} value={n}>Season {n}</option>)}
          </select>
        </div>
      </div>
      {error && (
        <div className="form-row is-stacked">
          <div className="form-error">{error.title}</div>
          <div className="form-hint">{error.message}</div>
          <div className="form-control">
            {!episodes && <button className="btn small" onClick={() => setAttempt(a => a + 1)}>Try again</button>}
            <CopyDetailsButton className="small quiet" report={{ title: error.title, where: 'Downloads › Manage', doing: 'Downloading more episodes', item: itemLine(title, season), details: error.details }} />
          </div>
        </div>
      )}
      {!episodes ? (!error && <div className="form-row dl-wait"><div className="spinner small" />Loading episodes…</div>)
        : !missing.length ? <div className="form-row quiet">Every episode of season {season} is downloaded.</div>
          : (
            <>
              <div className="form-row dl-pick-all">
                <label className="dl-check"><input type="checkbox" checked={picked.size === missing.length} onChange={e => setPicked(e.target.checked ? new Set(missing.map(x => x.episode_number)) : new Set())} />All {missing.length} episodes</label>
              </div>
              {missing.map(e => (
                <label key={e.episode_number} className="form-row dl-check dl-more-row">
                  <input type="checkbox" checked={picked.has(e.episode_number)} onChange={() => setPicked(p => { const n = new Set(p); if (n.has(e.episode_number)) n.delete(e.episode_number); else n.add(e.episode_number); return n })} />
                  <span className="dl-episode-num">E{e.episode_number}</span><span className="grow clamp-1">{e.name}</span>
                  {e.runtime ? <span className="quiet tabular">{minutesText(e.runtime)}</span> : null}
                </label>
              ))}
              <div className="form-row dl-more-actions">
                <span className="grow" />
                <button className="btn btn-primary small" disabled={busy || !picked.size} onClick={start}>
                  <Icon name="download" size={12} />{busy ? 'Starting…' : picked.size ? `Download ${picked.size} episode${picked.size === 1 ? '' : 's'}` : 'Download'}
                </button>
              </div>
            </>
          )}
    </Group>
  )
}
