// Settings › Playback › Quick Resume: the switch, and the page listing every saved copy.
import { useEffect, useState } from 'react'
import type { SavedCopy } from '@shared/types'
import { Icon } from '@/components/Icon'
import { useSettings } from '@/stores/settings'
import { cx } from '@/lib/format'

export function formatBytes(bytes: number): string {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)} GB`
  if (bytes >= 1024 ** 2) return `${Math.round(bytes / 1024 ** 2)} MB`
  return `${Math.max(bytes ? 1 : 0, Math.round(bytes / 1024))} KB`
}

/** "S2 · E4" for an episode's watch-progress id, nothing for a movie. */
export function episodeLabel(key: string): string {
  const m = /^tv:[^:]+:(\d+):(\d+)$/.exec(key)
  return m ? `S${m[1]} · E${m[2]}` : ''
}

const when = (at: number) => new Date(at).toLocaleString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })

/** The switch and the way to the list (greyed out while Quick Resume is off). */
export function QuickResumeRows({ toggle, onOpen }: { toggle: (checked: boolean, onChange: (v: boolean) => void) => React.ReactNode; onOpen: () => void }) {
  const enabled = useSettings(s => s.resumeCache !== false)
  const set = useSettings(s => s.set)
  const [total, setTotal] = useState<number | null>(null)
  useEffect(() => {
    if (!enabled) { setTotal(0); return }
    window.vela.resumeCache.list().then(list => setTotal(list.reduce((sum, c) => sum + c.bytes, 0))).catch(() => setTotal(null))
  }, [enabled])
  return (
    <>
      <div className="form-row">
        <div><div>Quick Resume</div><div className="form-hint">On by default</div></div>
        <div className="form-control">{toggle(enabled, v => { set({ resumeCache: v }); if (!v) void window.vela.resumeCache.clear() })}</div>
      </div>
      <button className="form-row form-link" disabled={!enabled} onClick={onOpen}>
        <div>Saved videos</div>
        <div className="form-control"><span className="form-hint">{total === null ? '' : formatBytes(total)}</span><Icon name="chevronRight" size={12} /></div>
      </button>
    </>
  )
}

export function SavedVideos({ onBack }: { onBack: () => void }) {
  const [copies, setCopies] = useState<SavedCopy[] | null>(null)
  const [confirming, setConfirming] = useState(false)
  useEffect(() => {
    let live = true
    const load = () => { window.vela.resumeCache.list().then(list => { if (live) setCopies(list) }).catch(() => { if (live) setCopies([]) }) }
    load()
    // Something playing in the main window saves while this is open.
    const timer = window.setInterval(load, 5000)
    return () => { live = false; window.clearInterval(timer) }
  }, [])

  const total = (copies ?? []).reduce((sum, c) => sum + c.bytes, 0)
  return (
    <>
      <div className="saved-head">
        <button className="btn small" onClick={onBack}><Icon name="chevronLeft" size={12} /> Playback</button>
      </div>
      <div className="form-box saved-total">
        <div>
          <div className="saved-total-size">{formatBytes(total)}</div>
          <div className="form-hint">{copies === null ? 'Loading…' : copies.length === 1 ? '1 saved video' : `${copies.length} saved videos`}</div>
        </div>
        <div className="form-control">
          {confirming
            ? <>
                <button className="btn small danger" onClick={() => { setConfirming(false); window.vela.resumeCache.clear().then(setCopies).catch(() => {}) }}>Delete all</button>
                <button className="btn small" onClick={() => setConfirming(false)}>Cancel</button>
              </>
            : <button className="btn small danger" disabled={!copies?.length} onClick={() => setConfirming(true)}>Delete all…</button>}
        </div>
      </div>
      {copies?.length === 0 && <p className="saved-empty">Nothing saved yet. What you leave part-way through shows up here.</p>}
      {!!copies?.length && (
        <div className="form-box">
          {copies.map(c => (
            <div key={c.key} className="form-row saved-row">
              <div className={cx('saved-thumb', !c.art && 'is-empty')}>{c.art ? <img src={c.art} alt="" loading="lazy" /> : <Icon name="film" size={16} />}</div>
              <div className="saved-text">
                <div className="saved-name">{c.title || 'Unknown title'}</div>
                <div className="form-hint">{[episodeLabel(c.key), when(c.savedAt)].filter(Boolean).join(' · ')}</div>
              </div>
              <div className="form-control">
                <span className="saved-size">{formatBytes(c.bytes)}</span>
                <button className="btn small" aria-label={`Delete ${c.title || 'saved video'}`} title="Delete" onClick={() => window.vela.resumeCache.delete(c.key).then(setCopies).catch(() => {})}>
                  <Icon name="trash" size={13} />
                </button>
              </div>
            </div>
          ))}
        </div>
      )}
    </>
  )
}
