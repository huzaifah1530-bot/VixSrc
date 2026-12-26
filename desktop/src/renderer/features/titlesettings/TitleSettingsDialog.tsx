// Show / Movie / Anime Settings: defaults for one title (the desktop version
// of iOS's TitleSettingsView). Every option has its own switch; while it's
// off, the app's normal behaviour applies.
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { create } from 'zustand'
import type { MediaItem } from '@shared/types'
import { Icon } from '@/components/Icon'
import { cx, formatTime, minutesText } from '@/lib/format'
import { CAPTION_LANGUAGES } from '@/lib/captionLanguage'
import { SegmentLibrary } from '@/lib/segmentLibrary'
import { imageUrl } from '@/lib/tmdb'
import { usePlayer } from '@/stores/player'
import { useSegmentStatus } from '@/stores/segmentStatus'
import {
  NEXT_EPISODE_DEFAULT, allSegments, buttonTitle, defaultTitleSettings, effectiveDetection, titleKey, titleSettingsOf, useTitleSettings,
  type RecordedSegment, type TitleCaptionChoice, type TitleSettings
} from '@/stores/titleSettings'
import { toast } from '@/stores/ui'
import { CaptionOffsetControl } from './CaptionOffsetControl'
import { useRecorderRequest } from './recorderRequest'

interface DialogState { item: MediaItem | null; seasons: number[]; open: (item: MediaItem, seasons?: number[]) => void; close: () => void }
export const useTitleSettingsDialog = create<DialogState>(set => ({
  item: null, seasons: [],
  open: (item, seasons = []) => set({ item, seasons }),
  close: () => set({ item: null })
}))
export const openTitleSettings = (item: MediaItem, seasons?: number[]) => useTitleSettingsDialog.getState().open(item, seasons)

export type TitleKind = 'movie' | 'show' | 'anime'
export const titleKind = (item: MediaItem): TitleKind => (item.anime || item.tmdbId.startsWith('kai:') ? 'anime' : item.type === 'movie' ? 'movie' : 'show')
const NOUN: Record<TitleKind, string> = { movie: 'Movie', show: 'Show', anime: 'Anime' }
const SCOPE: Record<TitleKind, string> = { movie: 'this movie', show: 'every episode of this show', anime: 'every episode of this anime' }

function Switch({ on, onChange, label, disabled }: { on: boolean; onChange: (on: boolean) => void; label: string; disabled?: boolean }) {
  return <button role="switch" aria-checked={on} aria-label={label} disabled={disabled} className={cx('switch', on && 'is-on')} onClick={() => onChange(!on)}><span /></button>
}

function Group({ title, footer, children }: { title?: string; footer?: ReactNode; children: ReactNode }) {
  return (
    <section className="form-group">
      {title && <h3 className="form-title">{title}</h3>}
      <div className="form-box">{children}</div>
      {footer && <p className="form-footer">{footer}</p>}
    </section>
  )
}

function Row({ label, hint, children, stack }: { label: ReactNode; hint?: ReactNode; children?: ReactNode; stack?: boolean }) {
  return (
    <div className={cx('form-row', stack && 'is-stacked')}>
      <div><div>{label}</div>{hint && <div className="form-hint">{hint}</div>}</div>
      {children && <div className="form-control">{children}</div>}
    </div>
  )
}

const captionValue = (c: TitleCaptionChoice) =>
  c.kind === 'off' ? 'off' : c.kind === 'generated' ? `gen:${c.language}:${c.translate ? 'tr' : 'plain'}` : `lang:${c.language}`
const captionFromValue = (v: string, previous: TitleCaptionChoice): TitleCaptionChoice => {
  if (v === 'off') return { kind: 'off' }
  if (v.startsWith('gen:')) { const [, language, mode] = v.split(':'); return { kind: 'generated', language: language as 'en' | 'ja', translate: mode === 'tr' } }
  const language = v.slice(5)
  return previous.kind === 'language' && previous.language === language ? previous : { kind: 'language', language }
}

/** "45s", "1m 30s", "5m" (DESIGN.md formats). */
const durationText = (s: number) => {
  const r = Math.round(s)
  if (r < 60) return `${r}s`
  return r % 60 ? `${minutesText(Math.floor(r / 60))} ${r % 60}s` : minutesText(r / 60)
}

export function TitleSettingsHost() {
  const { item, seasons, close } = useTitleSettingsDialog()
  if (!item) return null
  return createPortal(<TitleSettingsDialog item={item} seasons={seasons} onClose={close} />, document.body)
}

function TitleSettingsDialog({ item, seasons, onClose }: { item: MediaItem; seasons: number[]; onClose: () => void }) {
  const kind = titleKind(item)
  const key = titleKey(item)
  const saved = useTitleSettings(s => s.byTitle[key])
  const s: TitleSettings = saved ? titleSettingsOf(item)! : defaultTitleSettings(item.title)
  const update = (change: (x: TitleSettings) => TitleSettings) => useTitleSettings.getState().update(item, change)
  const status = useSegmentStatus()
  const playingThis = usePlayer(p => p.open && p.item && titleKey(p.item) === key)
  const [confirmReset, setConfirmReset] = useState(false)
  const [editing, setEditing] = useState<string | null>(null)
  const live = status.key === key ? status : null
  const dialog = useRef<HTMLDivElement>(null)
  // Escape closes it wherever focus is; focus starts in the dialog so the keyboard can reach it.
  useEffect(() => {
    const k = (e: KeyboardEvent) => { if (e.key === 'Escape' && !e.defaultPrevented) { e.stopPropagation(); onClose() } }
    window.addEventListener('keydown', k)
    dialog.current?.focus()
    return () => window.removeEventListener('keydown', k)
  }, [onClose])

  const reset = () => {
    const removed = useTitleSettings.getState().reset(item)
    removed.forEach(seg => SegmentLibrary.delete(seg.id))
    setConfirmReset(false)
    toast(`${NOUN[kind]} settings reset`)
  }

  const caption = s.caption
  const captionChoices = [
    { value: 'off', label: 'Off' },
    ...CAPTION_LANGUAGES.map(l => ({ value: `lang:${l.name}`, label: l.name })),
    { value: 'gen:en:plain', label: 'English (auto-generated)' },
    ...(kind === 'anime' ? [{ value: 'gen:ja:plain', label: 'Japanese (auto-generated)' }, { value: 'gen:ja:tr', label: 'Japanese → English (auto-generated)' }] : [])
  ]

  const groups: { title: string | null; list: RecordedSegment[] }[] =
    s.skipping.scope === 'season' && kind === 'show'
      ? [...new Set([...seasons, ...Object.keys(s.skipping.seasonSegments).map(Number)])].sort((a, b) => a - b)
        .map(n => ({ title: `Season ${n}`, list: s.skipping.seasonSegments[String(n)] ?? [] }))
      : [{ title: null, list: s.skipping.segments }]

  const nextNames = [...new Set(allSegments(s).map(x => x.name.trim()))]
  const trigger = s.nextEpisode.trigger
  const triggerValue = trigger.kind === 'segment' ? `segment:${trigger.name}` : trigger.kind

  return (
    <div className="sheet-backdrop" onMouseDown={onClose}>
      <div ref={dialog} tabIndex={-1} className="sheet sheet-wide glass-strong" role="dialog" aria-modal="true" aria-label={`${NOUN[kind]} settings`} onMouseDown={e => e.stopPropagation()}>
        <header className="ts-head">
          {item.posterPath ? <img className="ts-poster" src={imageUrl(item.posterPath, 'w185')} alt="" /> : <div className="ts-poster" />}
          <div className="grow">
            <h2 className="sheet-title ts-title">{NOUN[kind]} settings</h2>
            <div className="ts-subtitle clamp-1">{item.title}</div>
            <p className="form-hint">Applies to {SCOPE[kind]}. Options that are off use your app-wide settings.</p>
          </div>
          <button className="tb-btn" aria-label="Close" onClick={onClose}><Icon name="close" size={14} /></button>
        </header>

        <div className="ts-body">
          <Group title="Captions" footer={caption.enabled ? 'Turned on for every episode, even if you change captions while watching.' : 'Off: captions follow your last choice in the player.'}>
            <Row label="Default captions"><Switch label="Default captions" on={caption.enabled} onChange={on => update(x => ({ ...x, caption: { ...x.caption, enabled: on } }))} /></Row>
            {caption.enabled && (
              <>
                <Row label="Captions">
                  <select className="text-input" aria-label="Default captions" value={captionValue(caption.choice)}
                    onChange={e => update(x => ({ ...x, caption: { ...x.caption, choice: captionFromValue(e.target.value, x.caption.choice) } }))}>
                    {captionChoices.map(c => <option key={c.value} value={c.value}>{c.label}</option>)}
                  </select>
                </Row>
                {caption.choice.kind === 'language' && (
                  <>
                    <Row label="Match strictness" hint={caption.minimumConfidence < 0.45 ? 'Loose: takes any track in the language.' : caption.minimumConfidence < 0.7 ? 'Balanced: skips forced and signs-only tracks.' : 'Strict: only the track you picked, or one named almost the same.'}>
                      <input type="range" min={0.1} max={0.95} step={0.05} value={caption.minimumConfidence} aria-label="Caption match strictness"
                        onChange={e => update(x => ({ ...x, caption: { ...x.caption, minimumConfidence: Number(e.target.value) } }))} />
                    </Row>
                    {playingThis && <Row label="This episode"><span className="muted">{live?.captionMatch ? `${live.captionMatch.label}${live.captionMatch.confidence >= 0.9 ? '' : ' (close match)'}` : 'No track matched'}</span></Row>}
                  </>
                )}
              </>
            )}
          </Group>

          <Group title="Caption timing" footer={s.captionTiming.enabled ? 'Changes apply to the playing video straight away.' : 'For captions that run ahead of or behind the dialogue.'}>
            <Row label="Adjust caption timing"><Switch label="Adjust caption timing" on={s.captionTiming.enabled} onChange={on => update(x => ({ ...x, captionTiming: { ...x.captionTiming, enabled: on } }))} /></Row>
            {s.captionTiming.enabled && <div className="form-row is-stacked"><CaptionOffsetControl offset={s.captionTiming.offset} onChange={offset => update(x => ({ ...x, captionTiming: { ...x.captionTiming, offset } }))} /></div>}
          </Group>

          {kind === 'anime' && (
            <Group title="Sub or Dub" footer="Picks the subtitled or dubbed version whenever an episode has it.">
              <Row label="Default Sub or Dub"><Switch label="Default Sub or Dub" on={s.audio.enabled} onChange={on => update(x => ({ ...x, audio: { ...x.audio, enabled: on } }))} /></Row>
              {s.audio.enabled && (
                <Row label="Version">
                  <div className="segmented small" role="radiogroup" aria-label="Version">
                    {(['Sub', 'Dub'] as const).map(t => (
                      <button key={t} role="radio" aria-checked={s.audio.track === t} className={cx('seg', s.audio.track === t && 'is-active')}
                        onClick={() => update(x => ({ ...x, audio: { ...x.audio, track: t } }))}>{t === 'Sub' ? 'Subtitled' : 'Dubbed'}</button>
                    ))}
                  </div>
                </Row>
              )}
            </Group>
          )}

          <Group title="Skipping" footer={!s.skipping.enabled ? 'Off: Skip buttons use the skips found online.' : undefined}>
            <Row label="Custom skipping"><Switch label="Custom skipping" on={s.skipping.enabled} onChange={on => update(x => ({ ...x, skipping: { ...x.skipping, enabled: on } }))} /></Row>
            {s.skipping.enabled && (['online', 'recorded'] as const).map(src => (
              <button key={src} className="form-row choice-row" role="radio" aria-checked={s.skipping.source === src} onClick={() => update(x => ({ ...x, skipping: { ...x.skipping, source: src } }))}>
                <div>
                  <div>{src === 'online' ? 'Found online' : 'My segments'}</div>
                  <div className="form-hint">{src === 'online' ? 'Intros, recaps and credits other viewers have marked.' : 'Mark a part once; Vela finds it in every episode by picture or sound.'}</div>
                </div>
                {s.skipping.source === src && <Icon name="check" size={14} stroke={2.4} />}
              </button>
            ))}
            {(!s.skipping.enabled || s.skipping.source === 'online') && playingThis && (
              <Row label={kind === 'movie' ? 'Found' : 'This episode'}>
                <span className="muted">{live?.online.length ? live.online.map(o => `${o.kind[0].toUpperCase()}${o.kind.slice(1)} ${formatTime(o.start)}–${formatTime(o.end)}`).join(', ') : 'Nothing found'}</span>
              </Row>
            )}
          </Group>

          {s.skipping.enabled && s.skipping.source === 'recorded' && (
            <>
              <Group footer={s.skipping.segmentsAsFallback
                ? 'Online skips come first. Your segments fill the gaps, and replace them where you’ve set them to.'
                : `Your segments replace online skips for this ${NOUN[kind].toLowerCase()}.`}>
                <Row label="Use my segments as a fallback"><Switch label="Use my segments as a fallback" on={s.skipping.segmentsAsFallback} onChange={on => update(x => ({ ...x, skipping: { ...x.skipping, segmentsAsFallback: on } }))} /></Row>
                {kind === 'show' && (
                  <Row label="Segments apply to" hint={s.skipping.scope === 'show' ? 'The same segments are looked for in every season.' : 'Each season has its own, for shows whose opening changes.'}>
                    <div className="segmented small" role="radiogroup" aria-label="Segments apply to">
                      {([['show', 'Entire show'], ['season', 'Each season']] as const).map(([v, text]) => (
                        <button key={v} role="radio" aria-checked={s.skipping.scope === v} className={cx('seg', s.skipping.scope === v && 'is-active')}
                          onClick={() => update(x => ({ ...x, skipping: { ...x.skipping, scope: v } }))}>{text}</button>
                      ))}
                    </div>
                  </Row>
                )}
              </Group>

              {groups.map(group => (
                <Group key={group.title ?? 'all'} title={group.title ?? 'My segments'}
                  footer={group.title === null ? 'Each segment gets its own Skip button.' : undefined}>
                  {group.list.length === 0 && <div className="form-row"><span className="muted">{group.title ? 'Nothing recorded for this season yet.' : 'No segments yet.'}</span></div>}
                  {group.list.map(seg => (
                    <SegmentRow key={seg.id} seg={seg} open={editing === seg.id} onToggle={() => setEditing(editing === seg.id ? null : seg.id)}
                      status={live} fallback={s.skipping.segmentsAsFallback}
                      change={fn => update(x => ({
                        ...x, skipping: {
                          ...x.skipping,
                          segments: x.skipping.segments.map(y => (y.id === seg.id ? fn(y) : y)),
                          seasonSegments: Object.fromEntries(Object.entries(x.skipping.seasonSegments).map(([k, v]) => [k, v.map(y => (y.id === seg.id ? fn(y) : y))]))
                        }
                      }))}
                      remove={() => {
                        SegmentLibrary.delete(seg.id)
                        update(x => ({
                          ...x, skipping: {
                            ...x.skipping,
                            segments: x.skipping.segments.filter(y => y.id !== seg.id),
                            seasonSegments: Object.fromEntries(Object.entries(x.skipping.seasonSegments).map(([k, v]) => [k, v.filter(y => y.id !== seg.id)]))
                          }
                        }))
                      }} />
                  ))}
                  <div className="form-row">
                    {playingThis
                      ? <button className="btn small btn-primary" onClick={() => { useRecorderRequest.getState().ask(); onClose() }}><Icon name="plus" size={12} stroke={2.4} />Record from the playing episode</button>
                      : <span className="form-hint">{kind === 'movie' ? 'Play the movie, then choose Record a segment in the player’s settings.' : 'Play an episode, then choose Record a segment in the player’s settings.'}</span>}
                  </div>
                </Group>
              ))}
            </>
          )}

          {kind !== 'movie' && (
            <Group title="Next episode" footer={!s.nextEpisode.enabled ? 'Off: Next episode appears five minutes before the end.' : undefined}>
              <Row label="Custom next episode"><Switch label="Custom next episode" on={s.nextEpisode.enabled} onChange={on => update(x => ({ ...x, nextEpisode: { ...x.nextEpisode, enabled: on } }))} /></Row>
              {s.nextEpisode.enabled && (
                <>
                  <Row label="Show button" hint={trigger.kind === 'beforeEnd' ? 'Appears this long before the end.' : trigger.kind === 'onlineCredits' ? 'Uses the credits found online. Episodes without them use the time below.' : `Appears when Vela finds your “${trigger.name || 'Skip'}” segment. Episodes where it isn’t found use the time below.`}>
                    <select className="text-input" aria-label="When to show Next episode" value={triggerValue}
                      onChange={e => update(x => ({ ...x, nextEpisode: { ...x.nextEpisode, trigger: e.target.value.startsWith('segment:') ? { kind: 'segment', name: e.target.value.slice(8) } : { kind: e.target.value as 'beforeEnd' | 'onlineCredits' } } }))}>
                      <option value="beforeEnd">Before the end</option>
                      <option value="onlineCredits">When credits start</option>
                      {nextNames.map(n => <option key={n} value={`segment:${n}`}>When “{n || 'Skip'}” starts</option>)}
                    </select>
                  </Row>
                  <Row label={trigger.kind === 'beforeEnd' ? 'Before the end' : 'Otherwise'}>
                    <Stepper value={s.nextEpisode.secondsBeforeEnd} min={10} max={1200} step={s.nextEpisode.secondsBeforeEnd < 120 ? 10 : 30} format={durationText}
                      onChange={v => update(x => ({ ...x, nextEpisode: { ...x.nextEpisode, secondsBeforeEnd: v } }))} label="Seconds before the end" />
                  </Row>
                  <Row label="Play next automatically" hint={s.nextEpisode.autoPlay ? 'When the button appears, a countdown starts. Cancel it to stay on the episode.' : 'Off: the next episode only starts when you click the button.'}>
                    <Switch label="Play next automatically" on={s.nextEpisode.autoPlay} onChange={on => update(x => ({ ...x, nextEpisode: { ...x.nextEpisode, autoPlay: on } }))} />
                  </Row>
                  {s.nextEpisode.autoPlay && (
                    <Row label="Countdown">
                      <Stepper value={s.nextEpisode.countdown} min={3} max={15} step={1} format={v => `${v}s`} onChange={v => update(x => ({ ...x, nextEpisode: { ...x.nextEpisode, countdown: v } }))} label="Countdown seconds" />
                    </Row>
                  )}
                </>
              )}
            </Group>
          )}

          <Group>
            <div className="form-row">
              {confirmReset ? (
                <>
                  <span className="muted">Turns every option off and deletes this title’s recorded segments.</span>
                  <span className="form-control"><button className="btn small" autoFocus onClick={() => setConfirmReset(false)}>Cancel</button><button className="btn small danger-fill" onClick={reset}>Reset settings</button></span>
                </>
              ) : (
                <button className="btn small danger" disabled={!saved} onClick={() => setConfirmReset(true)}>Reset {NOUN[kind].toLowerCase()} settings</button>
              )}
            </div>
          </Group>
        </div>
      </div>
    </div>
  )
}

function Stepper({ value, min, max, step, format, onChange, label }: { value: number; min: number; max: number; step: number; format: (v: number) => string; onChange: (v: number) => void; label: string }) {
  const set = (v: number) => onChange(Math.min(max, Math.max(min, v)))
  return (
    <span className="stepper" role="group" aria-label={label}>
      <button className="btn small btn-icon" aria-label={`Decrease ${label}`} onClick={() => set(value - step)} disabled={value <= min}>−</button>
      <span className="stepper-value">{format(value)}</span>
      <button className="btn small btn-icon" aria-label={`Increase ${label}`} onClick={() => set(value + step)} disabled={value >= max}>+</button>
    </span>
  )
}

function SegmentRow({ seg, open, onToggle, status, fallback, change, remove }: {
  seg: RecordedSegment; open: boolean; onToggle: () => void
  status: { starts: Record<string, number>; searching: string[] } | null
  fallback: boolean
  change: (fn: (s: RecordedSegment) => RecordedSegment) => void
  remove: () => void
}) {
  const [name, setName] = useState(seg.name)
  const [confirm, setConfirm] = useState(false)
  const detection = effectiveDetection(seg)
  const found = status?.starts[seg.id]
  const note = !seg.isEnabled ? { text: 'Off', tone: 'muted' }
    : found !== undefined ? { text: `Found at ${formatTime(found)}`, tone: 'ok' }
      : status?.searching.includes(seg.id) ? { text: 'Looking…', tone: 'warn' }
        : !detection ? { text: 'Record again: nothing could be recognised', tone: 'bad' } : null
  const matches = Object.keys(seg.matches).length
  return (
    <div className={cx('segment-row', open && 'is-open')}>
      <button className="segment-summary" aria-expanded={open} onClick={onToggle}>
        <div className="grow">
          <div className="segment-name">{buttonTitle(seg)}{seg.autoSkip && <span className="tag">Skips automatically</span>}</div>
          <div className="form-hint">{durationText(seg.duration)} · from {seg.sourceLabel || 'an episode'} · {seg.detection === 'both' ? 'Picture and sound' : seg.detection === 'visual' ? 'Picture' : 'Sound'}</div>
          {note && <div className={cx('segment-note', note.tone)}>{note.text}</div>}
        </div>
        <Icon name={open ? 'chevronDown' : 'chevronRight'} size={13} stroke={2.4} />
      </button>
      {open && (
        <div className="segment-detail">
          <Row label="Button">
            <span className="recorder-name"><span className="muted">Skip</span>
              <input className="text-input" value={name} placeholder="Opening" maxLength={40} spellCheck={false}
                onChange={e => setName(e.target.value)} onBlur={() => name.trim() !== seg.name && change(x => ({ ...x, name: name.trim() }))}
                onKeyDown={e => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur() }} /></span>
          </Row>
          <Row label="Enabled"><Switch label="Enabled" on={seg.isEnabled} onChange={v => change(x => ({ ...x, isEnabled: v }))} /></Row>
          <Row label="Skip automatically" hint="The first time it plays in each episode. In a watch party, only the host skips.">
            <Switch label="Skip automatically" on={seg.autoSkip} disabled={!seg.isEnabled} onChange={v => change(x => ({ ...x, autoSkip: v }))} />
          </Row>
          <Row label="Override online skips" hint={fallback ? 'Used even where an online skip covers the same part.' : 'Works when “Use my segments as a fallback” is on.'}>
            <Switch label="Override online skips" on={seg.overridesOnline} disabled={!seg.isEnabled || !fallback} onChange={v => change(x => ({ ...x, overridesOnline: v }))} />
          </Row>
          <Row label="Match confidence" hint={seg.matchConfidence < 0.25 ? 'Loose: finds re-cut versions, may skip something that only looks alike.' : seg.matchConfidence < 0.6 ? 'Balanced.' : 'Strict: only near-identical footage or sound.'}>
            <input type="range" min={0} max={1} step={0.05} value={seg.matchConfidence} disabled={!seg.isEnabled} aria-label="Match confidence"
              onChange={e => change(x => ({ ...x, matchConfidence: Number(e.target.value) }))} />
          </Row>
          <Row label="Find it by">
            <div className="segmented small" role="radiogroup" aria-label="Find it by">
              {([['both', 'Picture and sound'], ['visual', 'Picture'], ['audio', 'Sound']] as const).map(([m, text]) => {
                const ok = (m === 'both' ? seg.hasVisual && seg.hasAudio : m === 'visual' ? seg.hasVisual : seg.hasAudio)
                return <button key={m} role="radio" aria-checked={seg.detection === m} disabled={!ok} title={ok ? undefined : m === 'audio' ? 'No sound was recorded.' : 'The picture was too plain to recognise.'}
                  className={cx('seg', seg.detection === m && 'is-active')} onClick={() => change(x => ({ ...x, detection: m }))}>{text}</button>
              })}
            </div>
          </Row>
          <Row label="Found in">
            <span className="muted">{matches === 1 ? '1 episode' : `${matches} episodes`}</span>
            {matches > 0 && <button className="btn small" title="Look for it again in every episode" onClick={() => change(x => ({ ...x, matches: {} }))}>Look again</button>}
          </Row>
          <div className="form-row">
            {confirm ? (
              <>
                <span className="muted">Delete “{buttonTitle(seg)}”? Its recording is deleted from this computer.</span>
                <span className="form-control"><button className="btn small" autoFocus onClick={() => setConfirm(false)}>Cancel</button><button className="btn small danger-fill" onClick={remove}>Delete segment</button></span>
              </>
            ) : <button className="btn small danger" onClick={() => setConfirm(true)}>Delete segment</button>}
          </div>
        </div>
      )}
    </div>
  )
}

export { NEXT_EPISODE_DEFAULT }
