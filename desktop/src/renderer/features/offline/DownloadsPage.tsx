// Downloads: what is on its way, one row each, then the library of what is saved on this PC, one poster per title.
// A row opens the download in detail; a poster opens the title's page (a show's lists every episode, downloaded or
// on its way).
import type { OfflineDownload } from '@shared/types'
import { Icon } from '@/components/Icon'
import { cx } from '@/lib/format'
import { useNav } from '@/stores/ui'
import { formatBytes, formatEta, formatSpeed, fractionOf, stateLine, titlesOf, useOffline, useOnline } from '@/stores/offline'
import { ProgressBar, episodeLine, posterOf } from './common'
import { openDownloadDetails } from './DownloadDialogs'

/** The right-hand side of a row's last line: percent, then speed and time left while it runs. */
function figures(d: OfflineDownload): string {
  const parts = [`${Math.round(fractionOf(d) * 100)}%`]
  if (d.state === 'downloading' && d.speed > 0) parts.push(formatSpeed(d.speed))
  if (d.state === 'downloading') { const eta = formatEta(d.eta); if (eta) parts.push(`${eta} left`) }
  return parts.join(' · ')
}

/** The left-hand side: what it's doing, unless it's simply downloading (the figures say that). */
function status(d: OfflineDownload): string {
  if (d.state === 'downloading') return d.total > 0 ? `${formatBytes(d.bytes)} of ${formatBytes(d.total)}` : 'Starting…'
  return stateLine(d)
}

function DownloadingRow({ d }: { d: OfflineDownload }) {
  const art = d.art.still ?? posterOf(d.title, d)
  return (
    <button className={cx('dl-row', `is-${d.state}`)} onClick={() => openDownloadDetails(d.id)} aria-label={`${d.title.title}, ${figures(d)}`}>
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
        <div>
          <span className="eyebrow">{online ? 'On this PC' : 'Offline · on this PC'}</span>
          <h1 className="page-title">Downloads</h1>
        </div>
        {list.length > 0 && (
          <div className="dl-summary">
            <span><b>{library.length}</b> {library.length === 1 ? 'title' : 'titles'}</span>
            <span className="dl-summary-sep" />
            <span><b>{formatBytes(used)}</b> used</span>
          </div>
        )}
      </header>

      {loaded && list.length === 0 && (
        <div className="dl-empty-page">
          <div className="dl-empty-icon"><Icon name="download" size={28} stroke={1.8} /></div>
          <h2>Nothing downloaded yet</h2>
          <p className="muted">Open a movie or show and choose Download. It’s saved on this PC, so it plays without a connection.</p>
        </div>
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
                <button key={key} className="poster dl-card" onClick={() => push({ name: 'offline-details', key, title: title.title })} aria-label={`${title.title}, ${meta}`}>
                  <div className="poster-art dl-card-art">
                    {art ? <img src={art} alt="" className="is-loaded" draggable={false} /> : <div className="poster-fallback">{title.title}</div>}
                    <span className={cx('dl-card-check', going > 0 && 'is-going')} title={going ? `${going} still downloading` : 'Downloaded'}>
                      {going ? <span className="dl-dot is-downloading" /> : <Icon name="check" size={11} stroke={3} />}
                    </span>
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
