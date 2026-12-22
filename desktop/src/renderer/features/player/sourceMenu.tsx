// The player's source list for Torrentio files. Each row is three lines: the resolution (bold), the rest of the
// description in grey with the bitrate after a divider, and the indicators (quality and speed, each with a symbol
// and a colour for its strength). An info button at the right opens a full-screen page about the file.
//
// The list: Recommended on top (picking it keeps the title on whatever is recommended, episode after episode), the
// file the viewer last used or the closest to it, then every file from most to least recommended, then the files a
// capped tunnel password rules out. A file can be in several of these; the row picked decides what is remembered.
// Mirrors the iOS app's source list.
import { useLayoutEffect, useRef, useState, type CSSProperties } from 'react'
import type { ResolvedStream, SourcePreference } from '@shared/types'
import { closestSource, sourceSimilarity } from '@shared/sourceMatch'
import {
  fitsConnection, parseSourceName, PEAK_FACTOR, QUALITY_WORDS, rateQuality, rateSpeed, SPEED_WORDS, type Level, type Network
} from '@shared/sourceRating'
import { capMessage } from '@shared/tunnel'
import { Icon } from '@/components/Icon'
import type { Connection } from '@/lib/recommend'
import { recommendedIndexes } from '@/lib/recommend'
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
  const speed = rateSpeed(s.mbps)
  return (
    <span className="source-badges">
      <span className="source-badge" style={{ color: LEVEL_COLORS[quality.level] }} title={`Quality ${quality.level} of 4${quality.estimated ? ' (a guess: this file\u2019s bitrate isn\u2019t known)' : ''}`}>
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

/** The player's row: resolution, description and bitrate, indicators. */
export function SourceRow({ name, mbps }: { name: string; mbps?: number }) {
  const facts = parseSourceName(name)
  const rest = [facts.release, facts.codec, facts.audio, facts.size, facts.multiLanguage ? 'Multi-language' : null].filter(Boolean).join(' · ')
  return (
    <span className="source-row">
      <span className="source-title">{facts.resolution}</span>
      <span className="source-detail">
        <ScrollText text={rest || 'No other details'} extra={mbps} />
        {mbps ? <><span className="source-sep" aria-hidden="true" /><span className="source-label-rate">{formatMbps(mbps)}</span></> : null}
      </span>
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
      note: `For ${connection.network === 'wifi' ? 'Wi\u2011Fi' : connection.network === 'cellular' ? 'mobile data' : 'Low Data Mode'}${connection.route === 'tunnel' ? ' through your tunnel' : ''}: ${connection.measured ? `about ${formatMbps(connection.measured)} measured` : 'not measured yet'}, so files up to ${formatMbps(connection.budget)} are considered. Pick it and every episode uses what's recommended.`,
      choices: [make('recommended', top, stickyRecommended, true)]
    })
  }
  const closest = !stickyRecommended ? closestSource(sources, remembered) : -1
  if (closest >= 0 && remembered && !sources[closest].capped) {
    const same = sourceSimilarity(sources[closest], remembered) >= 1000
    sections.push({ title: same ? 'Last used' : 'Closest match', choices: [make('last', closest, closest === selected, false)] })
  }
  if (order.length) sections.push({ title: 'All files', choices: order.map(i => make('all-' + sources[i].id, i, !stickyRecommended && i === selected, false)) })
  const capped = sources.map((_, i) => i).filter(i => sources[i].capped)
  if (capped.length) sections.push({ title: 'Unavailable', note: capMbps !== null ? capMessage(capMbps) : null, choices: capped.map(i => make('cap-' + sources[i].id, i, false, false)) })
  return sections
}

const networkName = (n: Network) => (n === 'wifi' ? 'Wi\u2011Fi' : n === 'cellular' ? 'mobile data' : 'Low Data Mode')

const QUALITY_TEXT: Record<Level, string> = {
  4: 'Plenty of bitrate for this resolution: little compression, so the picture should look clean.',
  3: 'A healthy bitrate for this resolution: good looking, with some compression in fast or dark scenes.',
  2: 'Fairly compressed for this resolution: expect softness or blocking in fast or dark scenes.',
  1: 'Heavily compressed for this resolution: the picture will look soft or blocky.'
}
const SPEED_TEXT: Record<Level, string> = {
  4: 'Light on bandwidth: starts quickly and seeks quickly, even on a slow connection.',
  3: 'Moderate bandwidth: fine on most connections.',
  2: 'Needs a fast connection: slower to start and seek on mobile data.',
  1: 'Very heavy: likely to stall unless the connection is fast and steady.'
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
  const speed = rateSpeed(stream.mbps)
  const peak = stream.mbps ? stream.mbps * PEAK_FACTOR : null
  const fits = fitsConnection(stream.mbps, connection.usable, connection.network)
  const converted = /\b(DDP|DD\+|E-?AC-?3|AC-?3|DTS|TrueHD|Atmos)\b/i.test(stream.name)
  return (
    <div className="source-details glass-strong" role="dialog" aria-modal="true" aria-label={`Details of ${facts.resolution} file`}>
      <div className="source-details-bar">
        <button className="ctl" aria-label="Close" title="Close" onClick={onClose}><Icon name="close" size={18} /></button>
      </div>
      <div className="source-details-body">
        <h2>{facts.resolution}</h2>
        <p className="source-details-sub">
          {[facts.release, facts.codec, facts.audio, facts.size].filter(Boolean).join(' · ')}{stream.mbps ? `  |  ${formatMbps(stream.mbps)}` : ''}
        </p>
        <SourceBadges s={stream} size={16} />

        <h3>Quality</h3>
        <p>
          <strong>{QUALITY_WORDS[quality.level - 1]}</strong> ({quality.level} of 4). {quality.estimated
            ? 'This file\u2019s bitrate isn\u2019t known, so the rating comes from its resolution and release type only.'
            : QUALITY_TEXT[quality.level]}
        </p>
        {quality.ratio !== null && quality.equivalentMbps !== null && (
          <p className="muted">
            {formatMbps(stream.mbps!)} of {facts.codec ?? 'H.264'}{facts.codec && facts.codec !== 'H.264' ? ` (worth about ${formatMbps(quality.equivalentMbps)} of H.264)` : ''} is
            about {Math.round(quality.ratio * 100)}% of what a good {facts.height ? `${facts.height === 2160 ? '4K' : facts.height + 'p'} ` : ''}encode uses.
            {facts.release === 'HDTV' || facts.release === 'DVDRip' ? ` ${facts.release} sources are rated no higher than 2.` : ''}
          </p>
        )}

        <h3>Speed</h3>
        {speed ? (
          <>
            <p><strong>{SPEED_WORDS[speed - 1]}</strong> ({speed} of 4). {SPEED_TEXT[speed]}</p>
            <p className="muted">
              Averages {formatMbps(stream.mbps!)}; busy scenes can reach about {formatMbps(peak!)}. On {networkName(connection.network)}
              {connection.route === 'tunnel' ? ' through your tunnel' : ''}, {connection.measured ? `a test download measured about ${formatMbps(connection.measured)}` : 'nothing has been measured yet, so a typical figure is assumed'},
              which carries files up to about {formatMbps(connection.budget)}{connection.network !== 'wifi' ? ' (mobile data is also kept to files worth the data)' : ''}.
              {' '}{fits ? 'This file is within that.' : 'This file is above that, so it may stall.'}
            </p>
          </>
        ) : <p>The bitrate isn&rsquo;t known for this file (the title&rsquo;s length is needed to work it out), so it can&rsquo;t be rated for speed.</p>}

        <h3>File</h3>
        <p className="muted source-details-release">{stream.release || stream.name}</p>
        <p className="muted">{converted ? `The ${facts.audio} sound isn\u2019t something this player decodes, so it is converted to AAC while it plays.` : 'Sound plays as it is in the file.'}</p>
        {facts.hdr && !connection.hdrDisplay && <p className="muted">HDR looks washed out on a screen that isn&rsquo;t showing HDR, so this file is ranked a resolution step lower than its label says.</p>}
        {facts.codec === 'AV1' && <p className="muted">AV1 needs a lot of work to decode on many devices, so it is only recommended when nothing else is there.</p>}
        {facts.multiLanguage && <p className="muted">Several languages: the first track may not be English.</p>}
        {stream.capped && <p className="source-details-warning">This file is above your tunnel password&rsquo;s streaming limit, so it can&rsquo;t be played.</p>}
      </div>
      <div className="source-details-actions">
        <button className="btn" onClick={onClose}>Close</button>
        <button className="btn primary" disabled={!!stream.capped} onClick={onPlay}>Play this file</button>
      </div>
    </div>
  )
}
