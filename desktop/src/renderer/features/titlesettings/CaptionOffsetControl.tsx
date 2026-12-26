// Moves captions earlier or later. Type any number of seconds in the box
// (negative = earlier, positive = later), or nudge in tenths and seconds.
import { useEffect, useState } from 'react'
import { clampTiming, describeTiming, TIMING_LIMIT } from '@/stores/titleSettings'
import { signedSeconds } from '@/lib/format'

/** "2.5", "-3", "+0,4", "1.5s" → seconds, or null. */
export function parseSeconds(text: string): number | null {
  const t = text.trim().replace(',', '.').replace(/\s*s(ec(onds?)?)?$/i, '').replace(/^\+/, '').replace('−', '-')
  if (!/^-?\d*\.?\d+$/.test(t) && !/^-?\d+\.$/.test(t)) return null
  const n = Number(t)
  return Number.isFinite(n) ? n : null
}

export function CaptionOffsetControl({ offset, onChange }: { offset: number; onChange: (offset: number) => void }) {
  const [text, setText] = useState(String(offset))
  useEffect(() => { setText(String(offset)) }, [offset])
  const parsed = parseSeconds(text)
  const invalid = parsed === null || Math.abs(parsed) > TIMING_LIMIT
  const commit = () => {
    if (invalid) { setText(String(offset)); return }
    onChange(clampTiming(parsed!))
  }
  const step = (by: number) => onChange(clampTiming(offset + by))
  return (
    <div className="offset-control" onKeyDown={e => e.stopPropagation()}>
      <div className="offset-readout" aria-live="polite">{describeTiming(offset)}</div>
      <div className="offset-input-row">
        <label className="offset-field">
          <input className="text-input" inputMode="decimal" value={text} spellCheck={false} aria-label="Caption timing in seconds" aria-invalid={invalid}
            onChange={e => setText(e.target.value)} onBlur={commit}
            onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); commit(); (e.target as HTMLInputElement).blur() } }} />
          <span className="muted">seconds</span>
        </label>
      </div>
      <div className="offset-steps">
        {[-1, -0.1, 0.1, 1].map(by => (
          <button key={by} className="btn small" aria-label={`${by < 0 ? 'Earlier' : 'Later'} by ${Math.abs(by)} second${Math.abs(by) === 1 ? '' : 's'}`} onClick={() => step(by)}>
            {signedSeconds(by)}
          </button>
        ))}
      </div>
      <div className="form-hint offset-hint">{invalid ? `Enter a number of seconds, up to ${TIMING_LIMIT}.` : 'Negative shows captions earlier, positive later.'}</div>
    </div>
  )
}
