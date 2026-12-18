// Per movie / show / anime settings, the desktop counterpart of the iOS
// "Show Settings" page (Models/TitleSettings.swift). Every option has its own
// switch: an option that is off leaves the app's normal behaviour in charge.
// Keyed like the older per-show intro times (`movie:<tmdbId>`, `tv:<tmdbId>`,
// `tv:kai:<slug>`). Recorded segments' fingerprints are stored apart
// (lib/segmentLibrary.ts); only their descriptions are here. Kept on this
// device.
import { create } from 'zustand'
import { persist } from 'zustand/middleware'
import { showKey } from '@shared/introSkip'
import { usesAudio, usesVisual, type DetectionMethod } from '@shared/segments'
import { uuid } from '@/lib/format'

/** What the viewer wants for captions in every episode. */
export type TitleCaptionChoice =
  | { kind: 'off' }
  /** `label` is the exact track it was picked from; preferred when an episode has it. */
  | { kind: 'language'; language: string; label?: string }
  | { kind: 'generated'; language: 'en' | 'ja'; translate: boolean }

/** `speed`: set when the episode plays at another speed than the recording (PAL), see shared/segments `SPEEDS`. */
export interface SegmentMatch { start: number; videoDuration: number; foundAt: number; speed?: number }

/** A part of a show the viewer marked in one episode ("Skip Opening"). */
export interface RecordedSegment {
  id: string
  /** Shown as "Skip <name>". May be empty, which shows just "Skip". */
  name: string
  isEnabled: boolean
  autoSkip: boolean
  /** With My Segments as a fallback: use this one even where an online skip covers the same part. */
  overridesOnline: boolean
  detection: DetectionMethod
  /** How sure the matcher must be before it calls a match, 0…1. */
  matchConfidence: number
  duration: number
  /** Where it was recorded, e.g. "S1 · E3". */
  sourceLabel: string
  sourceKey: string
  sourceStart: number
  hasVisual: boolean
  hasAudio: boolean
  createdAt: number
  /** Where it was found in each episode (progress key), so the next visit knows straight away. */
  matches: Record<string, SegmentMatch>
}

export type NextEpisodeTrigger = { kind: 'beforeEnd' } | { kind: 'onlineCredits' } | { kind: 'segment'; name: string }

export interface TitleSettings {
  title: string
  caption: { enabled: boolean; choice: TitleCaptionChoice; minimumConfidence: number }
  /** Seconds. Positive shows captions later, negative earlier. */
  captionTiming: { enabled: boolean; offset: number }
  /** Anime only: which version to start on. */
  audio: { enabled: boolean; track: 'Sub' | 'Dub' }
  skipping: {
    enabled: boolean
    /** Timestamps found online, or the viewer's own segments. */
    source: 'online' | 'recorded'
    /** Online skips come first; segments fill gaps (or override where set to). */
    segmentsAsFallback: boolean
    scope: 'show' | 'season'
    segments: RecordedSegment[]
    /** Per-season segments, keyed by season number. */
    seasonSegments: Record<string, RecordedSegment[]>
  }
  nextEpisode: { enabled: boolean; trigger: NextEpisodeTrigger; secondsBeforeEnd: number; autoPlay: boolean; countdown: number }
  updatedAt: number
}

/** Wide enough for any real mismatch; the box accepts whatever fits. */
export const TIMING_LIMIT = 600
export const NEXT_EPISODE_DEFAULT = 300
export const MIN_SEGMENT_SECONDS = 3
export const MAX_SEGMENT_SECONDS = 600

export const defaultTitleSettings = (title: string): TitleSettings => ({
  title,
  caption: { enabled: false, choice: { kind: 'language', language: 'English' }, minimumConfidence: 0.5 },
  captionTiming: { enabled: false, offset: 0 },
  audio: { enabled: false, track: 'Sub' },
  skipping: { enabled: false, source: 'online', segmentsAsFallback: false, scope: 'show', segments: [], seasonSegments: {} },
  nextEpisode: { enabled: false, trigger: { kind: 'beforeEnd' }, secondsBeforeEnd: NEXT_EPISODE_DEFAULT, autoPlay: false, countdown: 5 },
  updatedAt: 0
})

/** Settings saved by an older build, with defaults for anything missing. */
function complete(saved: Partial<TitleSettings> | undefined, title: string): TitleSettings {
  const d = defaultTitleSettings(saved?.title ?? title)
  return {
    ...d, ...saved,
    caption: { ...d.caption, ...saved?.caption },
    captionTiming: { ...d.captionTiming, ...saved?.captionTiming },
    audio: { ...d.audio, ...saved?.audio },
    skipping: { ...d.skipping, ...saved?.skipping },
    nextEpisode: { ...d.nextEpisode, ...saved?.nextEpisode }
  }
}

export const titleKey = (item: { type: string; tmdbId: string }) => showKey(item)

/** "In sync", "2.5 s later", "1 s earlier". */
export function describeTiming(offset: number): string {
  const v = Math.abs(offset)
  if (v < 0.05) return 'In sync'
  const rounded = Math.round(v * 10) / 10
  const amount = Number.isInteger(rounded) ? `${rounded} s` : `${rounded.toFixed(1)} s`
  return offset > 0 ? `${amount} later` : `${amount} earlier`
}

export const clampTiming = (n: number) => Math.round(Math.max(-TIMING_LIMIT, Math.min(TIMING_LIMIT, n)) * 10) / 10

// ── Segments ────────────────────────────────────────────────────────────

export const buttonTitle = (s: Pick<RecordedSegment, 'name'>) => (s.name.trim() ? `Skip ${s.name.trim()}` : 'Skip')

/** The detection actually usable with what was recorded. */
export function effectiveDetection(s: RecordedSegment): DetectionMethod | null {
  switch (s.detection) {
    case 'visual': return s.hasVisual ? 'visual' : s.hasAudio ? 'audio' : null
    case 'audio': return s.hasAudio ? 'audio' : s.hasVisual ? 'visual' : null
    case 'both': return s.hasVisual && s.hasAudio ? 'both' : s.hasVisual ? 'visual' : s.hasAudio ? 'audio' : null
  }
}
export const detectionUsesAudio = (m: DetectionMethod | null) => !!m && usesAudio(m)
export const detectionUsesVisual = (m: DetectionMethod | null) => !!m && usesVisual(m)

export const allSegments = (s: TitleSettings): RecordedSegment[] => [...s.skipping.segments, ...Object.values(s.skipping.seasonSegments).flat()]

/** Segments that apply to an episode of `season`. */
export function activeSegments(s: TitleSettings, season: number | null): RecordedSegment[] {
  if (s.skipping.scope === 'season') return season == null ? [] : s.skipping.seasonSegments[String(season)] ?? []
  return s.skipping.segments
}

/** A remembered position, if it was found in a video of the same length. */
export function matchFor(s: RecordedSegment, episodeKey: string, videoDuration: number): SegmentMatch | null {
  const m = s.matches[episodeKey]
  if (!m) return null
  if (!(videoDuration > 0) || !(m.videoDuration > 0)) return m
  return Math.abs(m.videoDuration - videoDuration) <= 3 ? m : null
}

const MAX_REMEMBERED_MATCHES = 150

export function newSegment(init: Pick<RecordedSegment, 'name' | 'detection' | 'duration' | 'sourceLabel' | 'sourceKey' | 'sourceStart' | 'hasVisual' | 'hasAudio'> & Partial<RecordedSegment>): RecordedSegment {
  return { id: uuid(), isEnabled: true, autoSkip: false, overridesOnline: false, matchConfidence: 0.5, createdAt: Date.now(), matches: {}, ...init }
}

// ── Store ───────────────────────────────────────────────────────────────

interface State {
  byTitle: Record<string, TitleSettings>
  /** Edits one title's settings, creating them if needed. */
  update: (item: { type: string; tmdbId: string; title: string }, change: (s: TitleSettings) => TitleSettings) => void
  reset: (item: { type: string; tmdbId: string }) => RecordedSegment[]
  /** Remembers where a segment was found in an episode. */
  rememberMatch: (key: string, segmentId: string, episodeKey: string, match: SegmentMatch) => void
}

export const useTitleSettings = create<State>()(
  persist(
    (set, get) => ({
      byTitle: {},
      update: (item, change) => {
        const key = titleKey(item)
        const current = complete(get().byTitle[key], item.title)
        set({ byTitle: { ...get().byTitle, [key]: { ...change(current), title: item.title, updatedAt: Date.now() } } })
      },
      reset: item => {
        const key = titleKey(item)
        const old = get().byTitle[key]
        const next = { ...get().byTitle }
        delete next[key]
        set({ byTitle: next })
        return old ? allSegments(complete(old, old.title)) : []
      },
      rememberMatch: (key, segmentId, episodeKey, match) => {
        const saved = get().byTitle[key]
        if (!saved) return
        const patch = (list: RecordedSegment[]) => list.map(s => {
          if (s.id !== segmentId) return s
          const matches = { ...s.matches }
          delete matches[episodeKey]
          matches[episodeKey] = match
          const keys = Object.keys(matches)
          for (const k of keys.slice(0, Math.max(0, keys.length - MAX_REMEMBERED_MATCHES))) delete matches[k]
          return { ...s, matches }
        })
        const skipping = saved.skipping
        set({
          byTitle: {
            ...get().byTitle,
            [key]: {
              ...saved,
              skipping: {
                ...skipping,
                segments: patch(skipping.segments ?? []),
                seasonSegments: Object.fromEntries(Object.entries(skipping.seasonSegments ?? {}).map(([k, v]) => [k, patch(v)]))
              }
            }
          }
        })
      }
    }),
    {
      name: 'vela_title_settings',
      version: 1,
      migrate: persisted => persisted as State
    }
  )
)

// Keep the main and Settings windows in sync.
window.addEventListener('storage', e => { if (e.key === 'vela_title_settings') useTitleSettings.persist.rehydrate() })

/** The settings for `item`, with every field present. */
export const titleSettingsOf = (item: { type: string; tmdbId: string; title?: string } | null | undefined): TitleSettings | null => {
  if (!item) return null
  const saved = useTitleSettings.getState().byTitle[titleKey(item)]
  return saved ? complete(saved, item.title ?? '') : null
}

/** Anything switched on, or any recorded segment. */
export const isCustomised = (s?: TitleSettings | null) =>
  !!s && (s.caption.enabled || s.captionTiming.enabled || s.audio.enabled || s.skipping.enabled || s.nextEpisode.enabled)

export const titleSummary = (s?: TitleSettings | null): string[] => {
  if (!s) return []
  const parts: string[] = []
  if (s.caption.enabled) parts.push('Captions')
  if (s.captionTiming.enabled) parts.push('Timing')
  if (s.audio.enabled) parts.push('Sub/Dub')
  if (s.skipping.enabled) parts.push(s.skipping.source === 'recorded' ? 'My segments' : 'Skipping')
  if (s.nextEpisode.enabled) parts.push('Next episode')
  return parts
}
