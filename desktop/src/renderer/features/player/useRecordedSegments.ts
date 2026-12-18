// Finds the viewer's recorded segments (Show Settings → My Segments) in the
// episode that's playing. Remembered positions apply at once; the rest are
// looked for by reading the stream with FFmpeg, in pieces, nearest to where
// each segment was recorded first, in a worker. Playback is never involved:
// the player isn't paused, seeked or fed anything. Desktop counterpart of
// iOS's SegmentDetector.
import { useEffect, useMemo, useRef, useState } from 'react'
import type { SkipSegment } from '@shared/types'
import { MIN_SEGMENT_SECONDS as MIN_SECONDS } from '@/stores/titleSettings'
import { describeClosest, usesAudio, usesVisual, type ScanClosest, type SegmentPrint } from '@shared/segments'
import { usePlayer, sourcePending } from '@/stores/player'
import {
  activeSegments, buttonTitle, effectiveDetection, matchFor, titleKey, titleSettingsOf, useTitleSettings,
  type RecordedSegment
} from '@/stores/titleSettings'
import { SegmentLibrary } from '@/lib/segmentLibrary'
import type { SegmentRequest, SegmentResponse } from './segmentWorker'

const CHUNK = 120
const LEAD = 20
const PAUSE_MS = 600
const MAX_FAILURES = 3

let worker: Worker | null = null
let nextJob = 1
const waiters = new Map<number, (r: SegmentResponse) => void>()
function segmentWorker() {
  if (!worker) {
    worker = new Worker(new URL('./segmentWorker.ts', import.meta.url), { type: 'module' })
    worker.onmessage = (e: MessageEvent<SegmentResponse>) => waiters.get(e.data.job)?.(e.data)
    worker.onerror = () => { for (const w of waiters.values()) w({ type: 'error', job: -1, message: 'The segment matcher stopped.' }) }
  }
  return worker
}
export function segmentCall(req: SegmentRequest, transfer: Transferable[] = []): Promise<SegmentResponse> {
  return new Promise(resolve => {
    waiters.set(req.job, r => { waiters.delete(req.job); resolve(r) })
    segmentWorker().postMessage(req, transfer)
  })
}
export const newSegmentJob = () => nextJob++

export interface RecordedState {
  /** Skippable recorded segments found (or remembered) in this episode. */
  segments: SkipSegment[]
  /** Where each looked-for segment starts in this episode. */
  starts: Record<string, number>
  searching: string[]
  /** Reading the stream failed; nothing more is looked for. */
  failed: string | null
}
const EMPTY: RecordedState = { segments: [], starts: {}, searching: [], failed: null }

/** What changes how detection runs (found positions are left out on purpose). */
function signature(list: RecordedSegment[], extra: string[]) {
  return JSON.stringify([extra, list.map(s => [s.id, s.name, s.isEnabled, s.autoSkip, s.overridesOnline, s.detection, s.matchConfidence, s.duration, s.hasVisual, s.hasAudio])])
}

export function useRecordedSegments(native: boolean, duration: number): RecordedState {
  const item = usePlayer(s => s.item)
  const episodeKey = usePlayer(s => s.progressId)
  const season = usePlayer(s => s.tv?.season ?? null)
  const source = usePlayer(s => s.sources[s.sourceIndex])
  const settings = useTitleSettings(s => (item ? s.byTitle[titleKey(item)] : undefined))
  const [state, setState] = useState<RecordedState>(EMPTY)
  const durationRef = useRef(duration)
  durationRef.current = duration
  const known = duration > 0 && Number.isFinite(duration)

  const plan = useMemo(() => {
    const s = item ? titleSettingsOf(item) : null
    if (!s) return null
    const usable = s.skipping.enabled && s.skipping.source === 'recorded'
    const available = activeSegments(s, season).filter(x => x.isEnabled)
    const skippable = usable ? available : []
    // The Next Episode button can wait for one of the viewer's segments.
    const trigger = s.nextEpisode.enabled && s.nextEpisode.trigger.kind === 'segment' ? s.nextEpisode.trigger.name.trim().toLowerCase() : null
    const forNext = trigger === null ? [] : available.filter(x => x.name.trim().toLowerCase() === trigger)
    const targets = [...skippable, ...forNext.filter(x => !skippable.some(y => y.id === x.id))]
    if (!targets.length) return null
    return { targets, skippable: new Set(skippable.map(x => x.id)), sig: signature(targets, [String(season), String(usable), trigger ?? '']) }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [settings, item?.tmdbId, season])

  const sig = plan?.sig ?? ''
  const sourceUrl = source && !sourcePending(source) ? source.url : ''

  useEffect(() => {
    setState(EMPTY)
    if (!native || !item || !plan || !episodeKey || !known || !sourceUrl || !source) return
    const key = titleKey(item)
    const total = durationRef.current
    let cancelled = false
    const job = newSegmentJob()
    const readId = `seg:${job}`

    // `speed`: a PAL copy plays the segment 4 % faster, so it's 4 % shorter here.
    const skippable = (seg: RecordedSegment, start: number, speed: number): SkipSegment => ({
      kind: 'custom', start: Math.max(0, start), end: start + seg.duration * speed, source: 'recorded',
      label: buttonTitle(seg), autoSkip: seg.autoSkip, overridesOnline: seg.overridesOnline
    })
    const apply = (seg: RecordedSegment, start: number, speed: number, remember: boolean) => {
      // Must fit this video; a "match" past the end is noise.
      if (!(start > -seg.duration && start < total - MIN_SECONDS)) return
      setState(s => ({
        ...s,
        segments: plan.skippable.has(seg.id) ? [...s.segments.filter(x => x.label !== buttonTitle(seg) || Math.abs(x.start - Math.max(0, start)) >= 1), skippable(seg, start, speed)] : s.segments,
        starts: { ...s.starts, [seg.id]: start },
        searching: s.searching.filter(id => id !== seg.id)
      }))
      if (remember) useTitleSettings.getState().rememberMatch(key, seg.id, episodeKey, { start, videoDuration: total, foundAt: Date.now(), ...(speed !== 1 ? { speed } : {}) })
    }

    ;(async () => {
      const targets: { seg: RecordedSegment; print: SegmentPrint }[] = []
      const remembered: RecordedSegment[] = []
      for (const seg of plan.targets) {
        const match = matchFor(seg, episodeKey, total)
        if (match) { apply(seg, match.start, match.speed ?? 1, false); remembered.push(seg); continue }
        if (!effectiveDetection(seg)) continue
        const print = await SegmentLibrary.load(seg.id)
        if (print) targets.push({ seg, print })
      }
      if (cancelled || !targets.length) return
      if (!(await window.vela.segments.available().catch(() => false))) return
      if (cancelled) return

      setState(s => ({ ...s, searching: targets.map(t => t.seg.id) }))
      const methods = targets.map(t => effectiveDetection(t.seg)!)
      const wantAudio = methods.some(usesAudio), wantVisual = methods.some(usesVisual)
      segmentWorker().postMessage({
        type: 'scan-start', job,
        targets: targets.map(t => ({ id: t.seg.id, print: t.print, method: effectiveDetection(t.seg)!, confidence: t.seg.matchConfidence }))
      } satisfies SegmentRequest)

      // Chunks nearest to where each segment was recorded come first:
      // openings and recaps sit in about the same place every episode.
      const hints = targets.map(t => t.seg.sourceStart + t.seg.duration / 2)
      const count = Math.max(1, Math.ceil(total / CHUNK))
      const order = Array.from({ length: count }, (_, i) => i)
        .sort((a, b) => Math.min(...hints.map(h => Math.abs(a * CHUNK + CHUNK / 2 - h))) - Math.min(...hints.map(h => Math.abs(b * CHUNK + CHUNK / 2 - h))))

      let failures = 0
      let remaining = new Set(targets.map(t => t.seg.id))
      let closest: ScanClosest[] = []
      for (const index of order) {
        if (cancelled || !remaining.size) break
        const from = Math.max(0, index * CHUNK - LEAD)
        const to = Math.min(total, (index + 1) * CHUNK)
        if (to - from < 2) continue
        try {
          const footage = await window.vela.segments.read({
            id: readId, url: sourceUrl, headers: source.requestHeaders, from, to, audio: wantAudio, visual: wantVisual
          })
          if (cancelled) break
          const answer = await segmentCall({ type: 'scan-chunk', job, from: footage.from, pcm: footage.pcm, frames: footage.frames, fps: footage.fps }, [
            ...(footage.pcm ? [footage.pcm.buffer as ArrayBuffer] : []), ...(footage.frames ? [footage.frames.buffer as ArrayBuffer] : [])
          ])
          if (cancelled) break
          failures = 0
          if (answer.type === 'chunk-done') {
            remaining = new Set(answer.remaining)
            closest = answer.closest
            for (const f of answer.found) {
              const seg = targets.find(t => t.seg.id === f.id)?.seg
              if (seg) {
                if (f.speed !== 1) console.info(`[segments] "${seg.name}" found at ${f.start.toFixed(1)} s, playing ${f.speed > 1 ? 'slower' : 'faster'} than the recording (PAL)`)
                apply(seg, f.start, f.speed, true)
              }
            }
          }
        } catch (err) {
          if (cancelled) break
          if (++failures >= MAX_FAILURES) {
            setState(s => ({ ...s, searching: [], failed: (err as Error).message }))
            return
          }
        }
        await new Promise(r => setTimeout(r, PAUSE_MS))
      }
      if (!cancelled) {
        // Searched the whole episode and didn't find some: say how close it got, so a miss can be explained.
        for (const c of closest.filter(x => remaining.has(x.id))) {
          const seg = targets.find(t => t.seg.id === c.id)?.seg
          if (seg) console.info(`[segments] "${seg.name}" not found in this episode: ${describeClosest(c)}`)
        }
        setState(s => ({ ...s, searching: [] }))
      }
    })()

    return () => {
      cancelled = true
      window.vela.segments.cancel(readId)
      waiters.delete(job)
    }
    // Found positions are remembered in the store; they must not restart the search.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [native, item?.tmdbId, item?.type, episodeKey, known, sourceUrl, sig])

  return state
}
