// Records a segment from the episode that's playing: mark where the part
// starts and ends, name it, and Vela fingerprints its picture and sound so it
// can be found in the show's other episodes (Show settings › My segments).
// Desktop counterpart of iOS's SegmentRecorderView; the episode already
// playing is used, so there's no second player to open.
import { useEffect, useRef, useState } from 'react'
import { printHasAudio, printHasVisual, type DetectionMethod } from '@shared/segments'
import { Icon } from '@/components/Icon'
import { formatTime, signedSeconds } from '@/lib/format'
import { errorText } from '@/lib/errorReport'
import { CopyDetailsButton } from '@/components/Media'
import { SegmentLibrary } from '@/lib/segmentLibrary'
import { usePlayer } from '@/stores/player'
import {
  MAX_SEGMENT_SECONDS, MIN_SEGMENT_SECONDS, allSegments, buttonTitle, newSegment, titleKey, titleSettingsOf, useTitleSettings, type RecordedSegment
} from '@/stores/titleSettings'
import { toast } from '@/stores/ui'
import { newSegmentJob, segmentCall } from './useRecordedSegments'

const clock = (s: number) => {
  const t = Math.max(0, s)
  return `${formatTime(Math.floor(t))}.${String(Math.floor((t % 1) * 10))}`
}

export function SegmentRecorder({ video, seekTo, onClose }: {
  video: () => HTMLVideoElement | null
  seekTo: (t: number) => boolean
  onClose: () => void
}) {
  const item = usePlayer(s => s.item)!
  const episodeKey = usePlayer(s => s.progressId)
  const season = usePlayer(s => s.tv?.season ?? null)
  const subtitle = usePlayer(s => s.subtitle)
  const source = usePlayer(s => s.sources[s.sourceIndex])
  const saved = useTitleSettings(s => s.byTitle[titleKey(item)])
  const settings = saved ? titleSettingsOf(item) : null
  const [start, setStart] = useState<number | null>(null)
  const [end, setEnd] = useState<number | null>(null)
  const [name, setName] = useState('')
  const [method, setMethod] = useState<DetectionMethod>('both')
  const [replacing, setReplacing] = useState('')
  const [now, setNow] = useState(0)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<{ text: string; details?: string } | null>(null)
  const readId = useRef('')
  const previewEnd = useRef<number | null>(null)

  // The playhead, for the live readout and "preview".
  useEffect(() => {
    const t = setInterval(() => {
      const v = video()
      if (!v) return
      setNow(v.currentTime)
      if (previewEnd.current !== null && v.currentTime >= previewEnd.current) { previewEnd.current = null; v.pause() }
    }, 100)
    return () => clearInterval(t)
  }, [video])
  useEffect(() => () => { if (readId.current) window.vela.segments.cancel(readId.current) }, [])

  // The episode code from the subtitle ("S1 · E1", "E5" or "Episode 5"), without the episode's name.
  const label = /^(S\d+ · E\d+|E\d+|Episode \d+)/.exec(subtitle ?? '')?.[1] ?? 'This episode'
  const length = start !== null && end !== null ? end - start : null
  const problem = start === null ? 'Set where the part starts.'
    : end === null ? 'Set where the part ends.'
      : length! < MIN_SEGMENT_SECONDS ? `Make it at least ${MIN_SEGMENT_SECONDS} seconds long.`
        : length! > MAX_SEGMENT_SECONDS ? `Keep it under ${MAX_SEGMENT_SECONDS / 60} minutes.`
          : null
  const duration = video()?.duration ?? 0
  const all = settings ? allSegments(settings) : []

  const mark = (which: 'start' | 'end') => {
    const t = video()?.currentTime ?? 0
    if (which === 'start') { setStart(t); if (end !== null && end <= t + MIN_SEGMENT_SECONDS) setEnd(null) }
    else { setEnd(t); if (start !== null && start >= t - MIN_SEGMENT_SECONDS) setStart(null) }
  }
  const nudge = (which: 'start' | 'end', by: number) => {
    const clamp = (v: number) => Math.max(0, duration > 0 ? Math.min(v, duration) : v)
    if (which === 'start' && start !== null) { const v = clamp(start + by); setStart(v); seekTo(v) }
    if (which === 'end' && end !== null) { const v = clamp(end + by); setEnd(v); seekTo(v) }
  }
  const preview = () => {
    const v = video()
    if (!v || start === null || end === null) return
    seekTo(Math.max(0, start - 1))
    previewEnd.current = end
    v.play().catch(() => {})
  }

  const save = async () => {
    if (problem || start === null || end === null || !source) return
    setBusy(true); setError(null)
    const id = `rec:${newSegmentJob()}`
    readId.current = id
    try {
      // The marked part plus a run-up, read straight from the stream.
      const from = Math.max(0, start - 3)
      const footage = await window.vela.segments.read({ id, url: source.url, headers: source.requestHeaders, from, to: end + 1, audio: true, visual: true })
      const job = newSegmentJob()
      const answer = await segmentCall({ type: 'fingerprint', job, start, end, from: footage.from, pcm: footage.pcm, frames: footage.frames, fps: footage.fps },
        [...(footage.pcm ? [footage.pcm.buffer as ArrayBuffer] : []), ...(footage.frames ? [footage.frames.buffer as ArrayBuffer] : [])])
      if (answer.type === 'error') throw new Error(answer.message)
      if (answer.type !== 'print') throw new Error('Nothing was captured.')
      const hasVisual = printHasVisual(answer.print), hasAudio = printHasAudio(answer.print)
      if (!hasVisual && !hasAudio) { setError({ text: 'This part is too plain and too quiet to recognise. Try a longer or busier stretch.' }); return }
      // Keep the chosen way of finding it when it's possible, else what is.
      const detection: DetectionMethod = method === 'both' ? (hasVisual && hasAudio ? 'both' : hasVisual ? 'visual' : 'audio')
        : method === 'visual' ? (hasVisual ? 'visual' : 'audio') : (hasAudio ? 'audio' : 'visual')

      const segmentId = replacing || undefined
      const base = segmentId ? all.find(s => s.id === segmentId) : undefined
      const seg: RecordedSegment = {
        ...(base ?? newSegment({ name: '', detection, duration: 0, sourceLabel: '', sourceKey: '', sourceStart: 0, hasVisual, hasAudio })),
        name: name.trim() || base?.name || '',
        detection, duration: end - start, sourceLabel: label, sourceKey: episodeKey, sourceStart: start, hasVisual, hasAudio,
        matches: { [episodeKey]: { start, videoDuration: duration, foundAt: Date.now() } }
      }
      await SegmentLibrary.save(seg.id, answer.print)

      useTitleSettings.getState().update(item, s => {
        const seasons = { ...s.skipping.seasonSegments }
        const put = (list: RecordedSegment[]) => (list.some(x => x.id === seg.id) ? list.map(x => (x.id === seg.id ? seg : x)) : [...list, seg])
        const seasonKey = Object.keys(seasons).find(k => seasons[k].some(x => x.id === seg.id))
        const bySeason = s.skipping.scope === 'season' && item.type === 'tv' && !item.anime && season !== null
        let shared = s.skipping.segments
        // A re-recorded segment stays where it was; a new one goes where the show keeps them.
        if (shared.some(x => x.id === seg.id)) shared = put(shared)
        else if (seasonKey) seasons[seasonKey] = put(seasons[seasonKey])
        else if (bySeason) seasons[String(season)] = put(seasons[String(season)] ?? [])
        else shared = put(shared)
        return { ...s, skipping: { ...s.skipping, enabled: true, source: 'recorded', segments: shared, seasonSegments: seasons } }
      })
      toast(`${buttonTitle(seg)} saved. Vela will look for it in other episodes.`, 3500)
      onClose()
    } catch (err) {
      setError({ text: 'Couldn’t read this part of the video. Try again.', details: errorText(err) })
    } finally {
      setBusy(false)
      readId.current = ''
    }
  }

  return (
    <aside className="recorder glass-strong" role="dialog" aria-label="Record a segment" onMouseDown={e => e.stopPropagation()} onClick={e => e.stopPropagation()}>
      <header className="recorder-head">
        <div>
          <div className="recorder-title">Record a segment</div>
          <div className="form-hint">From {label}. Vela finds the same part in this show’s other episodes.</div>
        </div>
        <button className="tb-btn" aria-label="Close" onClick={() => { if (!busy) onClose() }}><Icon name="close" size={14} /></button>
      </header>

      <div className="recorder-now" aria-live="off">Now at <strong>{clock(now)}</strong></div>

      {(['start', 'end'] as const).map(which => {
        const value = which === 'start' ? start : end
        return (
          <div key={which} className="recorder-mark">
            <button className={`btn small ${value === null ? 'btn-primary' : ''}`} disabled={busy} onClick={() => mark(which)}>
              Set {which} here
            </button>
            <span className="recorder-time">{value === null ? '—' : clock(value)}</span>
            <span className="recorder-nudge">
              {[-1, -0.1, 0.1, 1].map(by => (
                <button key={by} className="btn small" disabled={value === null || busy} aria-label={`${which === 'start' ? 'Start' : 'End'} ${by < 0 ? 'earlier' : 'later'} by ${Math.abs(by)} second${Math.abs(by) === 1 ? '' : 's'}`}
                  onClick={() => nudge(which, by)}>{signedSeconds(by)}</button>
              ))}
            </span>
          </div>
        )
      })}

      <div className="recorder-row">
        <button className="btn small" disabled={!!problem || busy} onClick={preview}><Icon name="play" size={11} fill />Preview</button>
        <span className={problem ? 'form-hint' : 'recorder-length'}>{problem ?? `${Math.round(length!)}s long`}</span>
      </div>

      <label className="recorder-field">
        <span>Button</span>
        <span className="recorder-name"><span className="muted">Skip</span>
          <input className="text-input grow" placeholder="Opening" value={name} maxLength={40} disabled={busy} onChange={e => setName(e.target.value)} spellCheck={false} />
        </span>
      </label>

      <div className="recorder-field">
        <span>Find it by</span>
        <div className="segmented small" role="radiogroup" aria-label="Find it by">
          {([['both', 'Picture and sound'], ['visual', 'Picture'], ['audio', 'Sound']] as const).map(([m, text]) => (
            <button key={m} role="radio" aria-checked={method === m} className={`seg ${method === m ? 'is-active' : ''}`} disabled={busy} onClick={() => setMethod(m)}>{text}</button>
          ))}
        </div>
      </div>

      {all.length > 0 && (
        <label className="recorder-field">
          <span>Replace</span>
          <select className="text-input" value={replacing} disabled={busy} onChange={e => setReplacing(e.target.value)}>
            <option value="">Nothing, add a new one</option>
            {all.map(s => <option key={s.id} value={s.id}>{buttonTitle(s)}</option>)}
          </select>
        </label>
      )}

      {error && (
        <div className="recorder-error" role="alert">
          <span>{error.text}</span>
          {error.details && <CopyDetailsButton className="small quiet" report={{ title: 'Couldn’t record the segment', where: 'Player › Record a segment', doing: 'Reading the marked part of the video', item: `${item.title} (${item.type} ${item.tmdbId})${subtitle ? ` · ${subtitle}` : ''}`, details: error.details }} />}
        </div>
      )}
      <div className="recorder-actions">
        <button className="btn" disabled={busy} onClick={onClose}>Cancel</button>
        <button className="btn btn-primary" disabled={!!problem || busy} onClick={save}>
          {busy ? <><span className="spinner small" />Reading the video…</> : 'Save segment'}
        </button>
      </div>
    </aside>
  )
}
