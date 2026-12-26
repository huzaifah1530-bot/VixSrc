// Downloads: what is on its way, one row each, then the library of what is saved on this computer, one poster per title.
// A row opens the download in detail; a poster opens the title's page (a show's lists every episode, downloaded or
// on its way).
import type { OfflineDownload } from '@shared/types'
import { Icon } from '@/components/Icon'
import { EmptyState, PosterFallback, showContextMenu, type MenuAction } from '@/components/Media'
import { cx } from '@/lib/format'
import { toast, useNav } from '@/stores/ui'
import { useLibrary } from '@/stores/library'
import { usePlayer } from '@/stores/player'
import { mediaItemOf, titleKeyOf } from '@/stores/offline'
import { downloadProblem, formatBytes, formatEta, formatSpeed, fractionOf, stateLine, titlesOf, useOffline, useOnline } from '@/stores/offline'
import { ProgressBar, episodeLine, posterOf } from './common'
import { deleteDownload, deleteTitleDownloads, openDownloadDetails, openManage } from './DownloadDialogs'

/** Right-click on a download on its way: details, pause or carry on, its title, cancel. */
function rowActions(d: OfflineDownload): MenuAction[] {
  const key = titleKeyOf(d.title)
  return [
    { label: 'Details', onSelect: () => openDownloadDetails(d.id) },
    d.state === 'paused' ? { label: 'Resume', onSelect: () => window.vela.offline.resume(d.id) }
      : d.state === 'failed' ? { label: 'Try again', onSelect: () => window.vela.offline.resume(d.id) }
        : { label: 'Pause', onSelect: () => window.vela.offline.pause(d.id) },
    ...(d.title.type === 'tv' ? [{ label: 'Open show', onSelect: () => useNav.getState().push({ name: 'offline-details', key, title: d.title.title }) }] : []),
    { label: 'Manage download…', onSelect: () => openManage(key) },
    { label: 'Cancel download', danger: true, separator: true, onSelect: () => void deleteDownload(d) }
  ]
}

/** Plays a title's download from its page: the episode you were on, else the first one saved. */
function playTitle(items: OfflineDownload[]) {
  const first = items[0]
  if (!first) return
  const recent = useLibrary.getState().recents.find(r => r.tmdbId === first.title.tmdbId && r.type === first.title.type)
  const done = items.filter(d => d.state === 'done')
  const pick = done.find(d => d.episode?.season === recent?.resumeSeason && d.episode?.episode === recent?.resumeEpisode) ?? done[0]
  if (!pick) return
  useNav.getState().push({ name: 'offline-details', key: titleKeyOf(first.title), title: first.title.title })
  // Once the page is there, so the player docks in it.
  setTimeout(() => usePlayer.getState().playOffline(pick), 60)
}

/** Right-click on a poster: play, open, manage, favourite, delete. */
function titleActions(items: OfflineDownload[]): MenuAction[] {
  const first = items[0]
  const key = titleKeyOf(first.title)
  const item = mediaItemOf(first.title)
  const favorite = useLibrary.getState().favorites.some(f => f.tmdbId === item.tmdbId && f.type === item.type)
  return [
    { label: 'Play', onSelect: () => playTitle(items) },
    { label: 'Open', onSelect: () => useNav.getState().push({ name: 'offline-details', key, title: first.title.title }) },
    { label: 'Manage download…', onSelect: () => openManage(key) },
    { label: favorite ? 'Remove from favourites' : 'Add to favourites', separator: true, onSelect: () => toast(useLibrary.getState().toggleFavorite(item) ? 'Added to favourites' : 'Removed from favourites') },
    { label: items.length > 1 ? `Delete all ${items.length} downloads` : 'Delete download', danger: true, separator: true, onSelect: () => void deleteTitleDownloads(items) }
  ]
}

/** The right-hand side of a row's last line: percent, then speed and time left while it runs. */
function figures(d: OfflineDownload): string {
  const parts = [`${Math.round(fractionOf(d) * 100)}%`]
  if (d.state === 'downloading' && d.speed > 0) parts.push(formatSpeed(d.speed))
  if (d.state === 'downloading') { const eta = formatEta(d.eta); if (eta) parts.push(eta === 'Under a minute' ? 'under a minute left' : `${eta} left`) }
  return parts.join(' · ')
}

/** The left-hand side: what it's doing, unless it's simply downloading (the figures say that). */
function status(d: OfflineDownload): string {
  if (d.state === 'downloading') return d.total > 0 ? `${formatBytes(d.bytes)} of ${formatBytes(d.total)}` : 'Starting…'
  if (d.state === 'failed') return `${downloadProblem(d).title}. ${downloadProblem(d).message}`
  return stateLine(d)
}

function DownloadingRow({ d }: { d: OfflineDownload }) {
  const art = d.art.still ?? posterOf(d.title, d)
  return (
    <button className={cx('dl-row', `is-${d.state}`)} onClick={() => openDownloadDetails(d.id)} onContextMenu={e => showContextMenu(e, rowActions(d))} aria-label={`${d.title.title}, ${figures(d)}`}>
      <div className={cx('dl-row-art', !d.art.still && 'is-poster')}>
        {art ? <img src={art} alt="" draggable={false} /> : null}
      </div>
      <div className="dl-row-body">
        <div className="dl-row-head">
          <span className="dl-row-title clamp-1">{d.title.title}</span>
          {d.episode && <span className="dl-row-episode clamp-1">{episodeLine(d)}</span>}
        </div>
        <ProgressBar d={d} />
        <div className="dl-row-foot">
          <span className={cx('dl-row-status clamp-1', d.state === 'failed' && 'is-bad', d.state === 'waiting' && 'is-warn')}>{status(d)}</span>
          <span className="dl-row-figures">{figures(d)}</span>
        </div>
      </div>
    </button>
  )
}

export function DownloadsPage() {
  const list = useOffline(s => s.list)
  const loaded = useOffline(s => s.loaded)
  const online = useOnline()
  const push = useNav(s => s.push)
  const used = list.reduce((n, d) => n + (d.state === 'done' ? d.total : d.bytes), 0)
  // Every download not finished, oldest first: each one has its own row, whatever title it belongs to.
  const unfinished = list.filter(d => d.state !== 'done').sort((a, b) => a.createdAt - b.createdAt)
  // The library: titles with something to watch.
  const library = titlesOf(list).filter(t => t.items.some(d => d.state === 'done'))

  return (
    <div className="page dl-page">
      <header className="page-head dl-page-head">
        <h2 className="page-title">Downloads</h2>
        {list.length > 0 && (
          <div className="dl-summary tabular">
            {library.length} {library.length === 1 ? 'title' : 'titles'} · {formatBytes(used)} on this computer
          </div>
        )}
      </header>
      {!online && list.length > 0 && (
        <p className="dl-offline-banner"><Icon name="offline" size={14} />You’re offline. Everything downloaded still plays.</p>
      )}

      {loaded && list.length === 0 && (
        <EmptyState icon="download" title="Nothing downloaded yet" message="Open a movie or show and choose Download to watch it without a connection." />
      )}

      {unfinished.length > 0 && (
        <section className="dl-section" aria-label="Downloading">
          <h2 className="dl-section-title">Downloading <span>{unfinished.length}</span></h2>
          <div className="dl-rows">
            {unfinished.map(d => <DownloadingRow key={d.id} d={d} />)}
          </div>
        </section>
      )}

      {library.length > 0 && (
        <section className="dl-section" aria-label="Downloaded">
          {unfinished.length > 0 && <h2 className="dl-section-title">Downloaded <span>{library.length}</span></h2>}
          <div className="grid dl-grid">
            {library.map(({ key, title, items }) => {
              const done = items.filter(d => d.state === 'done')
              const going = items.length - done.length
              const bytes = done.reduce((n, d) => n + d.total, 0)
              const meta = title.type === 'movie'
                ? [title.year, formatBytes(bytes)].filter(Boolean).join(' · ')
                : [`${done.length} episode${done.length === 1 ? '' : 's'}`, formatBytes(bytes), going ? `${going} downloading` : ''].filter(Boolean).join(' · ')
              const art = posterOf(title, items[0])
              return (
                <button key={key} className="poster dl-card" onClick={() => push({ name: 'offline-details', key, title: title.title })}
                  onContextMenu={e => showContextMenu(e, titleActions(items))} aria-label={`${title.title}, ${meta}`}>
                  <div className="poster-art dl-card-art">
                    {art ? <img src={art} alt="" className="is-loaded" draggable={false} /> : <PosterFallback title={title.title} type={title.type} />}
                    {going > 0 && <span className="poster-badge dl-card-going" title={`${going} still downloading`}><span className="dl-dot is-downloading" /></span>}
                  </div>
                  <div className="poster-title clamp-1">{title.title}</div>
                  <div className="poster-meta clamp-1">{meta}</div>
                </button>
              )
            })}
          </div>
        </section>
      )}
    </div>
  )
}
