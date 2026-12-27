import { useEffect, useRef, useState } from 'react'
import { Icon } from '@/components/Icon'
import { describeTiming } from '@/stores/titleSettings'
import { cx } from '@/lib/format'
import type { SubtitleSync } from '@/lib/vtt'

type State = SubtitleSync | 'pending' | 'unsure' | null

/** "A few seconds", "About 20 s", "About 2 min" (as on iOS). */
export function etaText(seconds: number): string {
  if (seconds < 6) return 'A few seconds'
  if (seconds < 90) return `About ${Math.round(seconds / 5) * 5} s`
  return `About ${Math.round(seconds / 60)} min`
}

/**
 * The notice at the top of the player while captions from the web are being synced with the playing file, with about
 * how long it will take, and for a moment once they are (or couldn't be). One pill throughout: what it says changes in
 * place, so it never pops out and back in between "syncing" and "synced". A seek that only checks the timing again
 * keeps the captions synced, so it shows nothing. Same as iOS.
 */
export function SyncNotice({ state, eta, playing, lower }: {
  state: State
  eta: { seconds: number; waits: boolean } | null
  playing: boolean
  lower: boolean
}) {
  const [outcome, setOutcome] = useState<'synced' | 'unsure' | null>(null)
  const [leaving, setLeaving] = useState(false)
  /** The first estimate, so the ring shows how much of the wait is behind. */
  const first = useRef<number | null>(null)
  const last = useRef<string>('none')
  // Each poll hands over a new object for the same timing: only a change of kind counts.
  const kind = state === 'pending' ? 'pending' : state === 'unsure' ? 'unsure' : state ? 'synced' : 'none'

  useEffect(() => {
    const was = last.current
    last.current = kind
    if (kind === 'pending') { setOutcome(null); setLeaving(false); return }
    // The wait is over: the next one starts its ring from empty.
    first.current = null
    if (was !== 'pending') { if (kind === 'none') setOutcome(null); return }
    const result = kind === 'unsure' ? 'unsure' : kind === 'synced' ? 'synced' : null
    if (!result) { setOutcome(null); return }
    setOutcome(result)
    setLeaving(false)
    const stay = result === 'synced' ? 2600 : 4000
    const leave = window.setTimeout(() => setLeaving(true), stay)
    const gone = window.setTimeout(() => { setOutcome(null); setLeaving(false) }, stay + 360)
    return () => { window.clearTimeout(leave); window.clearTimeout(gone) }
  }, [kind])

  // A paused player can't say how long, when the minutes still to hear need playback.
  const seconds = eta && !(eta.waits && !playing) ? eta.seconds : null
  if (state === 'pending' && seconds !== null && first.current === null && seconds > 0) first.current = seconds
  if (state !== 'pending' && !outcome) return null

  const title = outcome === 'synced' ? 'Captions synced' : outcome === 'unsure' ? 'Couldn’t sync captions' : 'Syncing captions'
  const detail = outcome === 'synced'
    ? (state && typeof state === 'object' && Math.abs(state.shift) >= 0.05 ? `Moved ${describeTiming(state.shift).toLowerCase()}` : 'Already in time')
    : outcome === 'unsure' ? 'Playing them as downloaded'
      : seconds !== null ? etaText(seconds) : 'As it plays'
  const done = seconds !== null && first.current ? Math.min(0.95, Math.max(0.06, 1 - seconds / first.current)) : null

  return (
    <div className={cx('sync-notice glass-strong', lower && 'is-lower', leaving && 'is-leaving')} role="status" aria-live="polite">
      <span className={cx('sync-notice-mark', outcome && `is-${outcome}`)} aria-hidden="true">
        {outcome === 'synced' ? <svg viewBox="0 0 20 20" className="tick"><path d="M5.8 10.4l2.9 2.9 5.6-6.2" /></svg>
          : outcome === 'unsure' ? <Icon name="info" size={15} />
            : done !== null
              ? <svg viewBox="0 0 20 20"><circle className="track" cx="10" cy="10" r="8" /><circle className="fill" cx="10" cy="10" r="8" pathLength={1} style={{ strokeDasharray: `${done} 1` }} /></svg>
              : <span className="sync-notice-spin" />}
      </span>
      <span className="sync-notice-text">
        <span className="sync-notice-title">{title}</span>
        <span className="sync-notice-detail" key={detail}>{detail}</span>
      </span>
    </div>
  )
}
