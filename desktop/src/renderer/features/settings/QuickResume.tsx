// Settings › Playback › Quick Resume: the switch, and the page listing every Quick Resume video.
import { useEffect, useState } from 'react'
import type { SavedCopy } from '@shared/types'
import { Icon } from '@/components/Icon'
import { useSettings } from '@/stores/settings'
import { agoText, cx, sizeText } from '@/lib/format'
import { confirmAction } from '../party/ConfirmDialog'

export const formatBytes = sizeText

/** "S2 · E4" for an episode's watch-progress id, nothing for a movie. */
export function episodeLabel(key: string): string {
  const m = /^tv:[^:]+:(\d+):(\d+)$/.exec(key)
  return m ? `S${m[1]} · E${m[2]}` : ''
}

/** The switch and the way to the list (greyed out while Quick Resume is off). */
export function QuickResumeRows({ toggle, onOpen }: { toggle: (checked: boolean, onChange: (v: boolean) => void) => React.ReactNode; onOpen: () => void }) {
  const enabled = useSettings(s => s.resumeCache !== false)
  const set = useSettings(s => s.set)
  const [total, setTotal] = useState<number | null>(null)
  const [count, setCount] = useState(0)
  useEffect(() => {
    if (!enabled) { setTotal(0); setCount(0); return }
    window.vela.resumeCache.list().then(list => { setTotal(list.reduce((sum, c) => sum + c.bytes, 0)); setCount(list.length) }).catch(() => setTotal(null))
  }, [enabled])
  const change = async (on: boolean) => {
    if (on) { set({ resumeCache: true }); return }
    // Turning it off deletes what's kept, so say so when there's something to lose.
    if (count > 0 && !(await confirmAction('Turn off Quick Resume?', `The ${count === 1 ? 'video' : `${count} videos`} it keeps (${sizeText(total ?? 0)}) will be deleted.`, 'Turn off and delete', { danger: true }))) return
    set({ resumeCache: false })
    void window.vela.resumeCache.clear()
  }
  return (
    <>
      <div className="form-row">
        <div className="form-label"><div>Quick Resume</div></div>
        <div className="form-control">{toggle(enabled, v => void change(v))}</div>
      </div>
      <button className="form-link" disabled={!enabled} onClick={onOpen}>
        <span>Quick Resume videos</span>
        <span className="form-control"><span className="tabular">{total === null || !enabled ? '' : count ? `${count} · ${sizeText(total)}` : 'None'}</span><Icon name="chevronRight" size={12} /></span>
      </button>
    </>
  )
}

export function SavedVideos({ onBack }: { onBack: () => void }) {
  const [copies, setCopies] = useState<SavedCopy[] | null>(null)
  useEffect(() => {
    let live = true
    const load = () => { window.vela.resumeCache.list().then(list => { if (live) setCopies(list) }).catch(() => { if (live) setCopies([]) }) }
    load()
    // Something playing in the main window saves while this is open.
    const timer = window.setInterval(load, 5000)
    return () => { live = false; window.clearInterval(timer) }
  }, [])
  const total = (copies ?? []).reduce((sum, c) => sum + c.bytes, 0)
  const deleteAll = async () => {
    if (!copies?.length) return
    if (!(await confirmAction('Delete all Quick Resume videos?', 'These titles will start from the internet again next time.', 'Delete all', { danger: true }))) return
    window.vela.resumeCache.clear().then(setCopies).catch(() => {})
  }
  return (
    <>
      <div className="saved-head">
        <button className="btn small quiet" onClick={onBack}><Icon name="chevronLeft" size={12} />Playback</button>
      </div>
      <h2 className="prefs-pane-title">Quick Resume videos</h2>
      <div className="form-box saved-total">
        <div>
          <div className="saved-total-size tabular">{sizeText(total)}</div>
          <div className="form-hint">{copies === null ? 'Loading…' : copies.length === 1 ? '1 video' : `${copies.length} videos`}</div>
        </div>
        <div className="form-control">
          <button className="btn small danger" disabled={!copies?.length} onClick={deleteAll}>Delete all…</button>
        </div>
      </div>
      {copies?.length === 0 && <p className="saved-empty">Nothing here yet. Titles you stop part-way through appear here.</p>}
      {!!copies?.length && (
        <div className="form-box">
          {copies.map(c => (
            <div key={c.key} className="form-row saved-row">
              <div className={cx('saved-thumb', !c.art && 'is-empty')}>{c.art ? <img src={c.art} alt="" loading="lazy" /> : <Icon name="film" size={16} />}</div>
              <div className="saved-text">
                <div className="saved-name">{c.title || 'Untitled'}</div>
                <div className="form-hint">{[episodeLabel(c.key), agoText(c.savedAt)].filter(Boolean).join(' · ')}</div>
              </div>
              <div className="form-control">
                <span className="saved-size">{sizeText(c.bytes)}</span>
                <button className="tb-btn danger" aria-label={`Delete ${c.title || 'this video'}`} title="Delete" onClick={() => window.vela.resumeCache.delete(c.key).then(setCopies).catch(() => {})}>
                  <Icon name="trash" size={15} />
                </button>
              </div>
            </div>
          ))}
        </div>
      )}
    </>
  )
}
