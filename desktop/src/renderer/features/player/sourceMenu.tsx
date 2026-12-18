// The player's source list for Torrentio files: each row shows the file's description, which scrolls slowly
// when it doesn't fit, and its bitrate fixed at the right. The file the viewer last used (or, for another
// episode, the closest to it) is listed first, on its own. Mirrors the iOS app's source list.
import { useLayoutEffect, useRef, useState, type CSSProperties } from 'react'
import type { ResolvedStream, SourcePreference } from '@shared/types'
import { closestSource, sourceSimilarity } from '@shared/sourceMatch'
import type { MenuChoice, MenuSection } from './PlayerSettingsMenu'

export const formatMbps = (mbps: number) => (mbps < 10 ? `${mbps.toFixed(1)} Mbps` : `${Math.round(mbps)} Mbps`)

/** Pixels a second the description scrolls at. */
const SCROLL_SPEED = 30

export function SourceLabel({ name, mbps }: { name: string; mbps?: number }) {
  const box = useRef<HTMLSpanElement>(null)
  const text = useRef<HTMLSpanElement>(null)
  const [shift, setShift] = useState(0)
  useLayoutEffect(() => {
    const room = box.current, line = text.current
    if (room && line) setShift(Math.max(0, Math.ceil(line.offsetWidth - room.clientWidth)))
  }, [name, mbps])
  // There and back with a pause at each end.
  const style = { '--shift': `${shift}px`, '--dur': `${(shift / SCROLL_SPEED) * 2 + 3.5}s` } as CSSProperties
  return (
    <span className="source-label">
      <span className="source-label-box" ref={box}>
        <span className={shift > 2 ? 'source-label-text is-scrolling' : 'source-label-text'} ref={text} style={style}>{name}</span>
      </span>
      {mbps ? <span className="source-label-rate">{formatMbps(mbps)}</span> : null}
    </span>
  )
}

/**
 * The list for Torrentio's files. With a remembered choice for this title (on this server), the closest file to
 * it comes first under "Last used" (the same release) or "Closest match" (another episode's file); everything
 * else follows. Without one there's a single plain list.
 */
export function torrentioSections(
  sources: ResolvedStream[], remembered: SourcePreference | null, selected: number, rejected: string[], choose: (index: number) => void
): MenuSection[] {
  const choice = (s: ResolvedStream, i: number): MenuChoice => ({
    key: s.id, label: <SourceLabel name={s.name} mbps={s.mbps} />, selected: i === selected, disabled: rejected.includes(s.url), onSelect: () => choose(i)
  })
  const featured = closestSource(sources, remembered)
  if (featured < 0 || !remembered) return [{ choices: sources.map(choice) }]
  const same = sourceSimilarity(sources[featured], remembered) >= 1000
  return [
    { title: same ? 'Last used' : 'Closest match', choices: [choice(sources[featured], featured)] },
    { title: 'Other files', choices: sources.flatMap((s, i) => (i === featured ? [] : [choice(s, i)])) }
  ]
}
