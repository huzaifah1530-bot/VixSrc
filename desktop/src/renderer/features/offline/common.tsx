// Pieces the Downloads screens share: whether this computer can download, the poster and progress of a download,
// what went wrong with one, and the dialogs' frame.
import { useEffect, useState, type ReactNode } from 'react'
import type { OfflineDownload, OfflineTitle } from '@shared/types'
import { Icon } from '@/components/Icon'
import { cx } from '@/lib/format'
import { imageUrl } from '@/lib/tmdb'
import { isTorrentio, useSettings } from '@/stores/settings'
import { downloadProblem, fractionOf, isActive, stateLine } from '@/stores/offline'
import { CopyDetailsButton } from '@/components/Media'
import { itemLine, type ErrorReport } from '@/lib/errorReport'

let debridCheck: { at: number; allowed: Promise<boolean> } | null = null

/**
 * Whether Download is offered: the Torrentio server is in the list and Real-Debrid is connected, with a key or a Vela
 * Tunnel password that may download. (A tunnel too old to hand out download links still shows it: the setup page says
 * the tunnel needs an update.)
 */
export function useCanDownload(): boolean {
  const hasTorrentio = useSettings(s => s.servers.some(isTorrentio))
  const [allowed, setAllowed] = useState(false)
  useEffect(() => {
    if (!hasTorrentio) { setAllowed(false); return }
    if (!debridCheck || Date.now() - debridCheck.at > 30_000) {
      debridCheck = { at: Date.now(), allowed: window.vela.debrid.status().then(s => s.connected && (s.via !== 'tunnel' || s.tunnel?.allowDownloads === true)).catch(() => false) }
    }
    let live = true
    void debridCheck.allowed.then(v => { if (live) setAllowed(v) })
    return () => { live = false }
  }, [hasTorrentio])
  return hasTorrentio && allowed
}

/** The picture a download shows: what was saved with it, else TMDB's (with a connection). */
export function posterOf(title: OfflineTitle, d?: OfflineDownload): string | null {
  return d?.art.poster ?? (title.posterPath ? imageUrl(title.posterPath, 'w342') : null)
}

/** The error report for a download that stopped or is waiting. */
export function downloadReport(d: OfflineDownload, where = 'Downloads'): ErrorReport {
  const p = downloadProblem(d)
  return {
    title: p.title, message: p.message, where, doing: d.state === 'waiting' ? 'Waiting to carry on downloading' : 'Downloading',
    item: itemLine(d.title, d.episode?.season, d.episode?.episode), server: d.source.hash ? 'Real-Debrid' : undefined,
    details: [p.details, `State: ${d.state}`, `Progress: ${d.bytes} of ${d.total || '?'} bytes`, `File: ${d.source.release || d.source.name}`]
  }
}

/** What went wrong with a download, what to do, and Copy details. */
export function DownloadProblem({ d, where }: { d: OfflineDownload; where?: string }) {
  const p = downloadProblem(d)
  return (
    <div className={cx('dl-problem', d.state === 'waiting' && 'is-waiting')} role={d.state === 'failed' ? 'alert' : 'status'}>
      <Icon name={d.state === 'waiting' ? 'offline' : 'alert'} size={16} className="dl-problem-icon" />
      <div className="dl-problem-text">
        <div className="dl-problem-title">{p.title}</div>
        <div className="dl-problem-message">{p.message}</div>
      </div>
      {d.state === 'failed' && <CopyDetailsButton report={downloadReport(d, where)} className="small quiet" />}
    </div>
  )
}

/** A thin bar, filled to how much is downloaded; a sheen moves along it while bytes come in. */
export function ProgressBar({ d, className }: { d: OfflineDownload; className?: string }) {
  const f = fractionOf(d)
  return (
    <div className={cx('dl-progress', d.state === 'downloading' && 'is-moving', d.state === 'paused' && 'is-paused', d.state === 'failed' && 'is-failed', className)}
      role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(f * 100)}>
      <div style={{ width: `${Math.max(f * 100, d.state === 'downloading' ? 1.5 : 0)}%` }} />
    </div>
  )
}

/** Where a download is at: time left, paused, waiting, couldn't download. */
export function StateText({ d }: { d: OfflineDownload }) {
  return <span className={cx('dl-state-text', d.state === 'failed' && 'is-bad', d.state === 'waiting' && 'is-warn')}>{stateLine(d)}</span>
}

/** A dialog laid out like Show / Movie Settings: the title at the top, then the content, then the buttons. */
export function Sheet({ title, subtitle, art, label, wide = true, onClose, children, footer }: {
  title: string
  subtitle?: ReactNode
  art?: string | null
  label: string
  wide?: boolean
  onClose: () => void
  children: ReactNode
  footer?: ReactNode
}) {
  useEffect(() => {
    const k = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose() }
    window.addEventListener('keydown', k)
    return () => window.removeEventListener('keydown', k)
  }, [onClose])
  return (
    <div className="sheet-backdrop" onMouseDown={onClose}>
      <div className={cx('sheet glass-strong dl-sheet', wide && 'sheet-wide')} role="dialog" aria-modal="true" aria-label={label} onMouseDown={e => e.stopPropagation()}>
        <header className="ts-head">
          {art ? <img className="ts-poster" src={art} alt="" /> : <div className="ts-poster" />}
          <div className="grow">
            <h2 className="sheet-title ts-title">{title}</h2>
            {subtitle && <div className="ts-subtitle clamp-1">{subtitle}</div>}
          </div>
          <button className="tb-btn" aria-label="Close" onClick={onClose}><Icon name="close" size={14} /></button>
        </header>
        <div className="ts-body">{children}</div>
        {footer && <footer className="dl-foot">{footer}</footer>}
      </div>
    </div>
  )
}

export function Group({ title, footer, children }: { title?: ReactNode; footer?: ReactNode; children: ReactNode }) {
  return (
    <section className="form-group">
      {title && <h3 className="form-title">{title}</h3>}
      <div className="form-box">{children}</div>
      {footer && <p className="form-footer">{footer}</p>}
    </section>
  )
}

export const ipcMessage = (err: unknown) => (err as Error).message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '')

/** "S1 · E3 · Pilot" */
export const episodeLine = (d: OfflineDownload) => (d.episode ? `S${d.episode.season} · E${d.episode.episode}${d.episode.name ? ` · ${d.episode.name}` : ''}` : '')

export { isActive }
