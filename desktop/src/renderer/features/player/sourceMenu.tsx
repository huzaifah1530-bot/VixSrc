// The player's source list for Real-Debrid files. Each row is three lines: the resolution (bold), the size (and
// "Several languages" when the file has them), and the indicators (quality and speed, each with a symbol, a word
// and a colour for its strength). An info button at the right opens a page about the file, in plain words, with the
// technical description folded away at the bottom (DESIGN.md: no codecs or bitrates on screen unless asked for).
//
// The list: Recommended on top (picking it keeps the title on whatever is recommended, episode after episode), the
// file the viewer last used or the closest to it, then every file from most to least recommended, then the files a
// capped tunnel password rules out. A file can be in several of these; the row picked decides what is remembered.
// Mirrors the iOS app's source list.
import { useLayoutEffect, useRef, useState, type CSSProperties } from 'react'
import type { ResolvedStream, SourcePreference } from '@shared/types'
import { closestSource, sourceSimilarity } from '@shared/sourceMatch'
import {
  budgetMbps, fitsConnection, parseSourceName, QUALITY_WORDS, rateQuality, rateSpeed, SPEED_WORDS, type Level, type Network
} from '@shared/sourceRating'
import { capMessage } from '@shared/tunnel'
import { Icon } from '@/components/Icon'
import type { Connection } from '@/lib/recommend'
import { currentNetwork, recommendedIndexes } from '@/lib/recommend'
import type { MenuChoice, MenuSection } from './PlayerSettingsMenu'

export const formatMbps = (mbps: number) => (mbps < 10 ? `${mbps.toFixed(1)} Mbps` : `${Math.round(mbps)} Mbps`)

/** Pixels a second the description scrolls at. */
const SCROLL_SPEED = 30

/** The colour of each level: 4 is green, 3 yellow, 2 orange, 1 red. */
export const LEVEL_COLORS: Record<Level, string> = { 1: '#ff453a', 2: '#ff9f0a', 3: '#ffd60a', 4: '#30d158' }

/** One line of text that scrolls slowly to its end and back when it doesn't fit. */
function ScrollText({ text, extra }: { text: string; extra?: unknown }) {
  const box = useRef<HTMLSpanElement>(null)
  const line = useRef<HTMLSpanElement>(null)
  const [shift, setShift] = useState(0)
  useLayoutEffect(() => {
    const room = box.current, inner = line.current
    if (room && inner) setShift(Math.max(0, Math.ceil(inner.offsetWidth - room.clientWidth)))
  }, [text, extra])
  // There and back with a pause at each end.
  const style = { '--shift': `${shift}px`, '--dur': `${(shift / SCROLL_SPEED) * 2 + 3.5}s` } as CSSProperties
  return (
    <span className="source-label-box" ref={box}>
      <span className={shift > 2 ? 'source-label-text is-scrolling' : 'source-label-text'} ref={line} style={style}>{text}</span>
    </span>
  )
}

/** Four bars, the first `level` lit. */
export function QualityGlyph({ level, estimated = false, size = 14 }: { level: Level; estimated?: boolean; size?: number }) {
  const heights = [4, 7, 10, 13]
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" aria-hidden="true" opacity={estimated ? 0.6 : 1}>
      {heights.map((h, i) => (
        <rect key={i} x={1 + i * 4} y={15 - h} width="3" height={h} rx="1"
          fill={i < level ? LEVEL_COLORS[level] : 'currentColor'} opacity={i < level ? 1 : 0.22} />
      ))}
    </svg>
  )
}

/** A gauge whose needle swings further the lighter the file is. */
export function SpeedGlyph({ level, size = 14 }: { level: Level; size?: number }) {
  const angle = -60 + (level - 1) * 40
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" aria-hidden="true" fill="none" strokeLinecap="round">
      <path d="M2 12a6.5 6.5 0 1 1 12 0" stroke="currentColor" strokeWidth="1.6" opacity="0.28" />
      <path d="M2 12a6.5 6.5 0 1 1 12 0" stroke={LEVEL_COLORS[level]} strokeWidth="1.6" strokeDasharray={`${level * 4.2} 40`} />
      <line x1="8" y1="11" x2="8" y2="5.6" stroke={LEVEL_COLORS[level]} strokeWidth="1.8" transform={`rotate(${angle} 8 11)`} />
    </svg>
  )
}

/** The two indicators, with words so colour isn't the only signal. */
export function SourceBadges({ s, size = 14 }: { s: Pick<ResolvedStream, 'name' | 'mbps'>; size?: number }) {
  const facts = parseSourceName(s.name)
  const quality = rateQuality(facts, s.mbps)
  const speed = rateSpeed(s.mbps, currentNetwork())
  return (
    <span className="source-badges">
      <span className="source-badge" style={{ color: LEVEL_COLORS[quality.level] }} title={`Quality ${quality.level} of 4${quality.estimated ? ' (a guess)' : ''}`}>
        <QualityGlyph level={quality.level} estimated={quality.estimated} size={size} />
        <span>{quality.estimated ? '~' : ''}{QUALITY_WORDS[quality.level - 1]}</span>
      </span>
      {speed && (
        <span className="source-badge" style={{ color: LEVEL_COLORS[speed] }} title={`Speed ${speed} of 4`}>
          <SpeedGlyph level={speed} size={size} />
          <span>{SPEED_WORDS[speed - 1]}</span>
        </span>
      )}
    </span>
  )
}

/** One line: the whole description (scrolling when it doesn't fit) and the bitrate fixed at the right. The Download page lists files this way. */
export function SourceLabel({ name, mbps }: { name: string; mbps?: number }) {
  return (
    <span className="source-label">
      <ScrollText text={name} extra={mbps} />
      {mbps ? <span className="source-label-rate">{formatMbps(mbps)}</span> : null}
    </span>
  )
}

/** The player's row: resolution, size, indicators. */
export function SourceRow({ name, mbps }: { name: string; mbps?: number }) {
  const facts = parseSourceName(name)
  const rest = [facts.size, facts.multiLanguage ? 'Several languages' : null].filter(Boolean).join(' · ')
  return (
    <span className="source-row">
      <span className="source-title">{facts.resolution}</span>
      {rest && <span className="source-detail"><span className="clamp-1">{rest}</span></span>}
      <SourceBadges s={{ name, mbps }} />
    </span>
  )
}

export interface SourceListInput {
  sources: ResolvedStream[]
  /** What was remembered for this title on this server. */
  remembered: SourcePreference | null
  /** The file playing now. */
  selected: number
  rejected: string[]
  connection: Connection
  capMbps: number | null
  /** The viewer picked a row: `recommended` says whether it was the Recommended row. */
  choose: (index: number, recommended: boolean) => void
  /** The info button of a row. */
  info: (index: number) => void
}

/**
 * The list for Torrentio's files. Through a Vela Tunnel whose password is capped, the files above the cap are
 * last under "Unavailable": they can be tapped, which only shows why they can't be played.
 */
export function torrentioSections(input: SourceListInput): MenuSection[] {
  const { sources, remembered, selected, rejected, connection, capMbps, choose, info } = input
  const stickyRecommended = !!remembered?.recommended
  const make = (key: string, i: number, checked: boolean, recommended: boolean): MenuChoice => ({
    key, label: <SourceRow name={sources[i].name} mbps={sources[i].mbps} />, selected: checked,
    disabled: rejected.includes(sources[i].url), muted: !!sources[i].capped, onSelect: () => choose(i, recommended), info: () => info(i)
  })
  const sections: MenuSection[] = []
  const order = recommendedIndexes(sources, connection)
  const top = order[0]
  if (top !== undefined) {
    sections.push({
      title: 'Recommended',
      note: 'The best source for your connection. Pick it to keep getting the best one, episode after episode.',
      choices: [make('recommended', top, stickyRecommended, true)]
    })
  }
  const closest = !stickyRecommended ? closestSource(sources, remembered) : -1
  if (closest >= 0 && remembered && !sources[closest].capped) {
    const same = sourceSimilarity(sources[closest], remembered) >= 1000
    sections.push({ title: same ? 'Last used' : 'Closest match', choices: [make('last', closest, closest === selected, false)] })
  }
  if (order.length) sections.push({ title: 'All sources', choices: order.map(i => make('all-' + sources[i].id, i, !stickyRecommended && i === selected, false)) })
  const capped = sources.map((_, i) => i).filter(i => sources[i].capped)
  if (capped.length) sections.push({ title: 'Unavailable', note: capMbps !== null ? capMessage(capMbps) : null, choices: capped.map(i => make('cap-' + sources[i].id, i, false, false)) })
  return sections
}

/** The connection, as the source page talks about it. Desktops are on Wi-Fi or a cable; a metered one saves data. */
const networkName = (n: Network) => (n === 'wifi' ? 'your connection' : n === 'cellular' ? 'a mobile connection' : 'a metered connection')

const QUALITY_TEXT: Record<Level, string> = {
  4: 'The picture should look clean, even in fast or dark scenes.',
  3: 'Looks good, with a little softness in fast or dark scenes.',
  2: 'Expect some softness or blockiness in fast or dark scenes.',
  1: 'The picture will look soft or blocky.'
}
const SPEED_TEXT: Record<Level, string> = {
  4: 'Starts and skips quickly, even on a weak connection.',
  3: 'Starts and skips quickly on most connections.',
  2: 'Fine on a good connection; slower to start and skip on a weak one.',
  1: 'Likely to pause to load unless the connection is fast and steady.'
}
/** The full-screen page about one file. */
export function SourceDetails({ stream, connection, onPlay, onClose }: {
  stream: ResolvedStream
  connection: Connection
  onPlay: () => void
  onClose: () => void
}) {
  const facts = parseSourceName(stream.name)
  const quality = rateQuality(facts, stream.mbps)
  const speed = rateSpeed(stream.mbps, connection.network)
  const fits = fitsConnection(stream.mbps, connection.network)
  const converted = /\b(DDP|DD\+|E-?AC-?3|AC-?3|DTS|TrueHD|Atmos)\b/i.test(stream.name)
  return (
    <div className="source-details glass-strong" role="dialog" aria-modal="true" aria-label={`About this ${facts.resolution} source`}>
      <div className="source-details-bar">
        <button className="ctl" aria-label="Close" title="Close" onClick={onClose}><Icon name="close" size={18} /></button>
      </div>
      <div className="source-details-body">
        <h2>{facts.resolution}</h2>
        {(facts.size || facts.multiLanguage) && <p className="source-details-sub">{[facts.size, facts.multiLanguage ? 'Several languages' : null].filter(Boolean).join(' · ')}</p>}
        <SourceBadges s={stream} size={16} />

        <h3>Quality</h3>
        <p>
          <strong>{QUALITY_WORDS[quality.level - 1]}</strong>. {quality.estimated ? 'A guess from its resolution: how much it was compressed isn’t known.' : QUALITY_TEXT[quality.level]}
        </p>

        <h3>Speed</h3>
        {speed
          ? <p><strong>{SPEED_WORDS[speed - 1]}</strong>. {SPEED_TEXT[speed]}{fits ? '' : ` It’s heavier than Vela recommends for ${networkName(connection.network)}.`}</p>
          : <p>Not known for this source.</p>}

        {(converted || (facts.hdr && !connection.hdrDisplay) || facts.multiLanguage || stream.capped) && <h3>Good to know</h3>}
        {converted && <p className="muted">Its sound is converted while it plays, so it takes a moment longer to start.</p>}
        {facts.hdr && !connection.hdrDisplay && <p className="muted">It’s HDR, which looks washed out on a screen that isn’t showing HDR, so it’s ranked a step lower.</p>}
        {facts.multiLanguage && <p className="muted">It has several languages. The first one may not be English.</p>}
        {stream.capped && <p className="source-details-warning">It’s above your Vela Tunnel password’s streaming limit, so it can’t play.</p>}

        <details className="source-details-tech">
          <summary>Technical details</summary>
          <p className="muted">{[facts.release, facts.codec, facts.audio].filter(Boolean).join(' · ')}{stream.mbps ? ` · ${formatMbps(stream.mbps)}` : ''}</p>
          {quality.ratio !== null && quality.equivalentMbps !== null && (
            <p className="muted">
              {formatMbps(stream.mbps!)} of {facts.codec ?? 'H.264'}{facts.codec && facts.codec !== 'H.264' ? ` (about ${formatMbps(quality.equivalentMbps)} of H.264)` : ''} is
              about {Math.round(quality.ratio * 100)}% of what a good {facts.height ? `${facts.height === 2160 ? '4K' : facts.height + 'p'} ` : ''}encode uses.
              {facts.release === 'HDTV' || facts.release === 'DVDRip' ? ` ${facts.release} sources are rated no higher than Fair.` : ''}
            </p>
          )}
          {speed && <p className="muted">Recommended for {networkName(connection.network)}: up to about {formatMbps(budgetMbps(connection.network))}.</p>}
          {converted && <p className="muted">{facts.audio} sound is converted to AAC.</p>}
          {facts.codec === 'AV1' && <p className="muted">AV1 is hard to decode on many computers, so it’s only recommended when nothing else is there.</p>}
          <p className="muted source-details-release">{stream.release || stream.name}</p>
        </details>
      </div>
      <div className="source-details-actions">
        <button className="btn" onClick={onClose}>Close</button>
        <button className="btn btn-primary" disabled={!!stream.capped} onClick={onPlay}>Play this source</button>
      </div>
    </div>
  )
}
