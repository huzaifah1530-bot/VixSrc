// Settings › Torrentio: what Real-Debrid is fetching, with progress, speed and time left, and what's ready. The
// torrents come from Real-Debrid; which title each one is for comes from the synced download list, so a download
// started on the iPhone shows its poster here too. Desktop counterpart of iOS's DownloadsView.
import { useCallback, useEffect, useState } from 'react'
import type { DebridTorrent, DownloadInfo } from '@shared/types'
import { Icon } from '@/components/Icon'
import { cx } from '@/lib/format'
import { imageUrl } from '@/lib/tmdb'
import { useSettings } from '@/stores/settings'
import { downloadDetail, forgetDownload, isFailed, isFinished, progressLine, statusText } from './downloads'

const ipcMessage = (err: unknown) => (err as Error).message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '')

function Row({ info, torrent, fallback, onRemove, confirming, onCancel }: {
  info?: DownloadInfo; torrent?: DebridTorrent; fallback: string
  onRemove?: () => void; confirming?: boolean; onCancel?: () => void
}) {
  return (
    <div className="form-row dl-row">
      {info?.poster ? <img className="dl-poster" src={imageUrl(info.poster, 'w185')} alt="" /> : <div className="dl-poster"><Icon name={info?.type === 'tv' ? 'tv' : 'film'} size={16} /></div>}
      <div className="grow dl-row-text">
        <div className="dl-row-title clamp-1">{info?.title ?? fallback}</div>
        {info && (downloadDetail(info) ?? torrent?.filename) && <div className="form-hint clamp-1">{downloadDetail(info) ?? torrent?.filename}</div>}
        {torrent ? (
          isFinished(torrent) ? <div className="dl-state is-ok">Ready to play</div>
            : isFailed(torrent) ? <div className="dl-state is-bad">{statusText(torrent)}</div>
              : (
                <>
                  <div className="dl-bar" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.floor(torrent.progress)}>
                    <div style={{ width: `${Math.min(100, Math.max(0, torrent.progress))}%` }} />
                  </div>
                  <div className="dl-state">{torrent.status === 'downloading' ? progressLine(torrent) : statusText(torrent)}</div>
                </>
              )
        ) : <div className="form-hint clamp-1">{fallback}</div>}
      </div>
      {onRemove && (
        <div className="form-control dl-actions">
          {confirming ? (
            <>
              <button className="btn small" onClick={onCancel}>Keep</button>
              <button className="btn small danger" onClick={onRemove}>Remove</button>
            </>
          ) : (
            <button className="tb-btn" aria-label="Remove from Real-Debrid" title="Remove from Real-Debrid" onClick={onRemove}><Icon name="trash" size={14} /></button>
          )}
        </div>
      )}
    </div>
  )
}

export function DownloadsPane() {
  const library = useSettings(s => s.downloads ?? {})
  const [torrents, setTorrents] = useState<DebridTorrent[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [confirm, setConfirm] = useState<string | null>(null)
  const [removeError, setRemoveError] = useState<string | null>(null)

  const refresh = useCallback(async () => {
    try {
      setTorrents(await window.vela.debrid.torrents())
      setError(null)
    } catch (err) {
      setError(`Couldn’t reach Real-Debrid (${ipcMessage(err)})`)
    }
  }, [])

  const active = (torrents ?? []).filter(t => !isFinished(t))
  // Real-Debrid also keeps every file played on Torrentio; only the ones started as downloads are listed here.
  const ready = (torrents ?? []).filter(t => isFinished(t) && library[t.hash])

  // Every few seconds while something is downloading, less often otherwise.
  useEffect(() => {
    let live = true
    let timer: ReturnType<typeof setTimeout>
    const tick = async () => {
      await refresh()
      if (live) timer = setTimeout(tick, document.hidden ? 30_000 : active.length ? 3000 : 15_000)
    }
    tick()
    return () => { live = false; clearTimeout(timer) }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [refresh, active.length > 0])

  const remove = async (t: DebridTorrent) => {
    setConfirm(null)
    try {
      await window.vela.debrid.deleteTorrent(t.id)
      forgetDownload(t.hash)
      setRemoveError(null)
      refresh()
    } catch (err) { setRemoveError(ipcMessage(err)) }
  }

  const row = (t: DebridTorrent) => (
    <Row key={t.id} info={library[t.hash]} torrent={t} fallback={t.filename}
      confirming={confirm === t.id} onCancel={() => setConfirm(null)}
      onRemove={() => (confirm === t.id ? remove(t) : setConfirm(t.id))} />
  )

  const saved = Object.entries(library).sort((a, b) => a[1].title.localeCompare(b[1].title))

  return (
    <>
      {error ? (
        <>
          <section className="form-group"><div className="form-box"><div className="form-row"><div className="dl-error">{error}</div><div className="form-control"><button className="btn small" onClick={refresh}>Try again</button></div></div></div></section>
          {saved.length > 0 && (
            <section className="form-group">
              <h3 className="form-title">Your downloads</h3>
              <div className="form-box">{saved.map(([hash, info]) => <Row key={hash} info={info} fallback={info.name} />)}</div>
              <p className="form-footer">Progress shows again once Real-Debrid answers.</p>
            </section>
          )}
        </>
      ) : torrents === null ? (
        <section className="form-group"><div className="form-box"><div className="form-row dl-wait"><div className="spinner small" />Asking Real-Debrid…</div></div></section>
      ) : !active.length && !ready.length ? (
        <section className="form-group">
          <div className="form-box dl-empty">
            <Icon name="download" size={26} />
            <strong>No downloads</strong>
            <p className="form-hint">Open a movie or show on the Torrentio server and choose Download when Real-Debrid doesn’t have it yet.</p>
          </div>
        </section>
      ) : (
        <>
          {active.length > 0 && (
            <section className="form-group">
              <h3 className="form-title">Downloading</h3>
              <div className="form-box">{active.map(row)}</div>
            </section>
          )}
          {ready.length > 0 && (
            <section className="form-group">
              <h3 className="form-title">Ready</h3>
              <div className="form-box">{ready.map(row)}</div>
              <p className="form-footer">Ready files play from the title’s page on the Torrentio server.</p>
            </section>
          )}
        </>
      )}
      {removeError && <p className={cx('form-footer', 'dl-error')}>{removeError}</p>}
    </>
  )
}
