// How a Torrentio file is rated and ranked in the source list. Mirrored in the iOS app
// (Services/SourceRating.swift); ios/ParityTests checks both give the same answers (scripts/parity-vectors.ts).
//
//   Quality  1-4  how much picture the file keeps for its resolution (resolution and bitrate, so how hard it was compressed)
//   Speed    1-4  how light the file is to stream: the lower its bitrate, the higher the rating
//   Usable   Mbps the viewer can count on, from the network type and what playback has measured
//   Recommended  the file that fits the usable speed and looks best

/** What the device is on. `lowdata` is Low Data Mode or a constrained network. */
export type Network = 'wifi' | 'cellular' | 'lowdata'

export type Level = 1 | 2 | 3 | 4

export interface SourceFacts {
  /** "1080p", "4K HDR", "Unknown quality" … exactly as the label starts. */
  resolution: string
  /** 480, 720, 1080, 2160, or 0 when unknown. */
  height: number
  hdr: boolean
  /** "BluRay", "WEB-DL" … or null when the name has none. */
  release: string | null
  codec: 'H.264' | 'HEVC' | 'AV1' | null
  audio: string | null
  size: string | null
  multiLanguage: boolean
}

const RELEASES = new Set(['BluRay', 'BRRip', 'WEB-DL', 'WEBRip', 'WEB', 'HDTV', 'DVDRip'])
const CODECS = new Set(['H.264', 'HEVC', 'AV1'])
const SIZE = /^[\d.]+\s*[KMGT]B$/i

/** Reads a source label ("1080p · BluRay · HEVC · DDP · 3.67 GB · Multi-language") back into its parts. */
export function parseSourceName(name: string): SourceFacts {
  const parts = name.split(' · ').map(p => p.trim()).filter(Boolean)
  const resolution = parts[0] ?? 'Unknown quality'
  const facts: SourceFacts = {
    resolution,
    height: /4K|2160/i.test(resolution) ? 2160 : /1080/.test(resolution) ? 1080 : /720/.test(resolution) ? 720 : /480/.test(resolution) ? 480 : 0,
    hdr: /HDR|\bDV\b/i.test(resolution),
    release: null, codec: null, audio: null, size: null, multiLanguage: false
  }
  for (const part of parts.slice(1)) {
    if (RELEASES.has(part)) facts.release ??= part
    else if (CODECS.has(part)) facts.codec ??= part as SourceFacts['codec']
    else if (SIZE.test(part)) facts.size ??= part
    else if (part === 'Multi-language') facts.multiLanguage = true
    else facts.audio ??= part
  }
  return facts
}

/** Words shown beside each level, worst first (index 0 is level 1). */
export const QUALITY_WORDS = ['Low', 'Fair', 'Good', 'Excellent'] as const
export const SPEED_WORDS = ['Heavy', 'Moderate', 'Fast', 'Very fast'] as const

/** What a good encode of each resolution takes, in Mbps of H.264. */
const REFERENCE_MBPS: Record<number, number> = { 480: 2, 720: 4, 1080: 8, 2160: 25 }
/** HEVC and AV1 keep the same picture at a lower bitrate, so their bitrate counts for more. */
const CODEC_FACTOR: Record<string, number> = { 'H.264': 1, HEVC: 1.4, AV1: 1.7 }

export interface QualityRating {
  level: Level
  /** No bitrate to go on: rated from the resolution and release alone. */
  estimated: boolean
  /** The bitrate as H.264 would need it, or null when unknown. */
  equivalentMbps: number | null
  /** Bitrate over what a good encode of this resolution takes. */
  ratio: number | null
}

export function rateQuality(facts: SourceFacts, mbps: number | null | undefined): QualityRating {
  const ceiling: Level = facts.height === 480 ? 2 : facts.height === 720 ? 3 : 4
  const lowRelease = facts.release === 'HDTV' || facts.release === 'DVDRip'
  const cap = (level: number): Level => Math.max(1, Math.min(level, ceiling, lowRelease ? 2 : 4)) as Level
  if (mbps === null || mbps === undefined || !Number.isFinite(mbps) || mbps <= 0) {
    return { level: cap(3), estimated: true, equivalentMbps: null, ratio: null }
  }
  const equivalent = mbps * (facts.codec ? CODEC_FACTOR[facts.codec] : 1)
  const ratio = equivalent / (REFERENCE_MBPS[facts.height] ?? REFERENCE_MBPS[720])
  const level = ratio >= 1 ? 4 : ratio >= 0.6 ? 3 : ratio >= 0.35 ? 2 : 1
  return { level: cap(level), estimated: false, equivalentMbps: equivalent, ratio }
}

/** 4 = light (4 Mbps or less), 3 = up to 8, 2 = up to 15, 1 = heavier. Null when the bitrate isn't known. */
export function rateSpeed(mbps: number | null | undefined): Level | null {
  if (mbps === null || mbps === undefined || !Number.isFinite(mbps) || mbps <= 0) return null
  return mbps <= 4 ? 4 : mbps <= 8 ? 3 : mbps <= 15 ? 2 : 1
}

export type Route = 'direct' | 'tunnel'

/** What a connection is assumed to give, in Mbps, before it has been measured. */
export const DEFAULT_MBPS: Record<Network, number> = { wifi: 50, cellular: 10, lowdata: 4 }
/** Through a Vela Tunnel the limit is the upload speed at home, which is often modest: assume less until it is measured. */
export const TUNNEL_DEFAULT_MBPS = 20
/** The share of the connection one stream may count on: mobile data and Low Data Mode swing more than Wi-Fi. */
export const SHARE: Record<Network, number> = { wifi: 0.8, cellular: 0.6, lowdata: 0.6 }
/** A file's average bitrate understates its busy scenes. */
export const PEAK_FACTOR = 1.5
/** The most average bitrate worth recommending where data costs something: a 25 Mbps file is over 11 GB an hour. */
export const DATA_CAP_MBPS: Record<Network, number> = { wifi: Infinity, cellular: 6, lowdata: 3 }

export function defaultMbps(network: Network, route: Route = 'direct'): number {
  return route === 'tunnel' ? Math.min(DEFAULT_MBPS[network], TUNNEL_DEFAULT_MBPS) : DEFAULT_MBPS[network]
}

/** Mbps of file bitrate (busy scenes included) the connection can carry. `measured` is what a test download saw, if anything. */
export function usableMbps(network: Network, measured?: number | null, route: Route = 'direct'): number {
  const base = measured && Number.isFinite(measured) && measured > 0 ? measured : defaultMbps(network, route)
  return base * SHARE[network]
}

/** The biggest average bitrate that is recommended: what the connection carries smoothly, and no more than data is worth spending on. */
export function budgetMbps(network: Network, usable: number): number {
  return Math.min(usable / PEAK_FACTOR, DATA_CAP_MBPS[network])
}

/** Whether a file with this average bitrate is within the budget. Unknown bitrates are given the benefit of the doubt. */
export function fitsConnection(mbps: number | null | undefined, usable: number, network: Network = 'wifi'): boolean {
  if (mbps === null || mbps === undefined || !Number.isFinite(mbps) || mbps <= 0) return true
  return mbps <= budgetMbps(network, usable)
}

export interface RankInput {
  name: string
  mbps?: number | null
  /** Above a Vela Tunnel password's cap: never recommended. */
  capped?: boolean
  /** Plays in the player the viewer uses and has its segments found: wins ties. */
  preferred?: boolean
}

/** What the choice depends on besides the files. */
export interface RankContext {
  network: Network
  /** The screen can show HDR properly. On one that can't, HDR looks washed out. */
  hdrDisplay: boolean
}

const HEIGHT_STEPS = [480, 720, 1080, 2160]

/** The resolution a file counts as: HDR on a screen that can't show it looks washed out, so it counts one step lower. */
export function effectiveHeight(facts: SourceFacts, hdrDisplay: boolean): number {
  if (!facts.hdr || hdrDisplay) return facts.height
  const step = HEIGHT_STEPS.indexOf(facts.height)
  return step > 0 ? HEIGHT_STEPS[step - 1] : facts.height
}

/**
 * Indexes of `items`, most recommended first (capped files left out): the best picture that stays within the
 * connection's budget. Files that are within it come first, the biggest picture first (4K above 1080p and so on, with
 * HDR on a screen without HDR counted a step lower), then the better rated, then the one that suits the player, then
 * the lighter file. AV1 goes last: many devices decode it in software. Files over the budget follow, the lightest first.
 */
export function recommendedOrder(items: RankInput[], usable: number, ctx: RankContext = { network: 'wifi', hdrDisplay: true }): number[] {
  const rows = items.map((item, index) => {
    const facts = parseSourceName(item.name)
    return {
      index, item, facts,
      quality: rateQuality(facts, item.mbps).level,
      fits: fitsConnection(item.mbps, usable, ctx.network),
      height: effectiveHeight(facts, ctx.hdrDisplay),
      washedOut: facts.hdr && !ctx.hdrDisplay,
      avoid: facts.codec === 'AV1',
      mbps: item.mbps && item.mbps > 0 && Number.isFinite(item.mbps) ? item.mbps : Infinity,
    }
  }).filter(r => !r.item.capped)
  rows.sort((a, b) => {
    if (a.avoid !== b.avoid) return a.avoid ? 1 : -1
    if (a.fits !== b.fits) return a.fits ? -1 : 1
    if (!a.fits) return a.mbps - b.mbps || a.index - b.index
    return b.height - a.height
      || b.quality - a.quality
      || Number(a.washedOut) - Number(b.washedOut)
      || Number(!!b.item.preferred) - Number(!!a.item.preferred)
      || a.mbps - b.mbps
      || a.index - b.index
  })
  return rows.map(r => r.index)
}
