// Downloads: everything saved on this PC, one poster per title. A title still downloading has a bar along the bottom
// of its poster with a rough time left; clicking it shows the download in detail. A finished one opens its page.
import type { OfflineDownload } from '@shared/types'
import { Icon } from '@/components/Icon'
import { cx } from '@/lib/format'
import { useNav } from '@/stores/ui'
import { formatBytes, formatEta, formatSpeed, fractionOf, isActive, titlesOf, useOffline, useOnline } from '@/stores/offline'
import { ProgressBar, StateText, episodeLine, posterOf } from './common'
import { openDownloadDetails } from './DownloadDialogs'

/** What a title's poster says about its downloads as a whole. */
function summary(items: OfflineDownload[]) {
  const active = items.filter(d => isActive(d) || d.state === 'paused' || d.state === 'failed')
  const done = items.filter(d => d.state === 'done')
  const bytes = items.reduce((n, d) => n + (d.state === 'done' ? d.total : d.bytes), 0)
  const total = active.reduce((n, d) => n + (d.total || d.source.sizeBytes || 0), 0)
  const got = active.reduce((n, d) => n + d.bytes, 0)
  // The slowest of the ones running decides when the title is ready.
  const etas = active.map(d => d.eta).filter((e): e is number => e !== null)
  return { active, done, bytes, fraction: total > 0 ? got / total : 0, eta: etas.length ? Math.max(...etas) : null }
}

export function DownloadsPage() {
  const list = useOffline(s => s.list)
  const loaded = useOffline(s => s.loaded)
  const online = useOnline()
  const titles = titlesOf(list)
  const push = useNav(s => s.push)
  const used = list.reduce((n, d) => n + (d.state === 'done' ? d.total : d.bytes), 0)
  const running = list.filter(d => d.state === 'downloading')
  // Every download not finished, oldest first: each one has its own row, whatever title it belongs to.
  const unfinished = list.filter(d => d.state !== 'done').sort((a, b) => a.createdAt - b.createdAt)
  return (
    <div className="page dl-page">
      <header className="page-head dl-page-head">
        <div>
          <span className="eyebrow">{online ? 'On this PC' : 'Offline · on this PC'}</span>
          <h1 className="page-title">Downloads</h1>
        </div>
        {titles.length > 0 && (
          <div className="dl-summary">
            <span><b>{titles.length}</b> {titles.length === 1 ? 'title' : 'titles'}</span>
            <span className="dl-summary-sep" />
            <span><b>{formatBytes(used)}</b> used</span>
            {running.length > 0 && <><span className="dl-summary-sep" /><span className="dl-summary-live"><span className="dl-dot is-downloading" />{running.length} downloading</span></>}
          </div>
        )}
      </header>

      {loaded && titles.length === 0 ? (
        <div className="dl-empty-page">
          <div className="dl-empty-icon"><Icon name="download" size={28} stroke={1.8} /></div>
          <h2>Nothing downloaded yet</h2>
          <p className="muted">Open a movie or show and choose Download. It’s saved on this PC, so it plays without a connection.</p>
        </div>
      ) : (
        <>
        {unfinished.length > 0 && (
          <section className="dl-active" aria-label="Downloading">
            <h2 className="dl-section-title">Downloading <span>{unfinished.length}</span></h2>
            <div className="dl-active-list">
              {unfinished.map(d => (
                <button key={d.id} className={cx('dl-active-row glass', `is-${d.state}`)} onClick={() => openDownloadDetails(d.id)}>
                  <div className="dl-active-art">
                    {(d.art.still ?? posterOf(d.title, d)) ? <img src={(d.art.still ?? posterOf(d.title, d))!} alt="" draggable={false} /> : null}
                  </div>
                  <div className="dl-active-text">
                    <div className="dl-active-title clamp-1">{d.title.title}</div>
                    <div className="dl-active-sub clamp-1">{episodeLine(d) || d.source.name}</div>
                    <ProgressBar d={d} />
                  </div>
                  <div className="dl-active-meta">
                    <span className="dl-active-percent">{Math.round(fractionOf(d) * 100)}%</span>
                    <StateText d={d} />
                    {d.state === 'downloading' && d.speed > 0 ? <span className="dl-active-speed">{formatSpeed(d.speed)}</span> : null}
                  </div>
                </button>
              ))}
            </div>
          </section>
        )}
        <div className="grid dl-grid">
          {titles.map(({ key, title, items }) => {
            const s = summary(items)
            const single = items.length === 1 ? items[0] : null
            const art = posterOf(title, items[0])
            const busy = s.active.length > 0
            const open = () => {
              // A movie with nothing to watch yet: the download itself, in detail. A show: its page, which lists every
              // episode, downloaded or on its way.
              if (title.type === 'movie' && !s.done.length && single) openDownloadDetails(single.id)
              else push({ name: 'offline-details', key, title: title.title })
            }
            const meta = title.type === 'movie'
              ? [title.year, formatBytes(s.bytes)].filter(Boolean).join(' · ')
              : `${s.done.length} episode${s.done.length === 1 ? '' : 's'}${busy ? ` · ${s.active.length} more coming` : ''} · ${formatBytes(s.bytes)}`
            return (
              <button key={key} className={cx('poster dl-card', busy && 'is-busy')} onClick={open} aria-label={`${title.title}, ${meta}`}>
                <div className="poster-art dl-card-art">
                  {art ? <img src={art} alt="" className="is-loaded" draggable={false} /> : <div className="poster-fallback">{title.title}</div>}
                  {!busy && <span className="dl-card-check" title="Downloaded"><Icon name="check" size={11} stroke={3} /></span>}
                  {busy && (
                    <div className="dl-card-overlay">
                      {single ? <StateText d={single} /> : <span className="dl-state-text">{s.eta !== null ? `${formatEta(s.eta)} left` : `${Math.round(s.fraction * 100)}%`}</span>}
                      {single ? <ProgressBar d={single} /> : (
                        <div className={cx('dl-progress', s.active.some(d => d.state === 'downloading') && 'is-moving')}><div style={{ width: `${Math.max(1.5, s.fraction * 100)}%` }} /></div>
                      )}
                    </div>
                  )}
                </div>
                <div className="poster-title clamp-1">{title.title}</div>
                <div className="poster-meta clamp-1">{meta}{single && busy ? ` · ${Math.round(fractionOf(single) * 100)}%` : ''}</div>
              </button>
            )
          })}
        </div>
        </>
      )}
    </div>
  )
}
