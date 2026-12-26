export function formatTime(s: number) {
  if (!Number.isFinite(s) || s < 0) s = 0
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = Math.floor(s % 60)
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}` : `${m}:${String(sec).padStart(2, '0')}`
}
export const uuid = () => crypto.randomUUID().toUpperCase()
export const cx = (...c: (string | false | null | undefined)[]) => c.filter(Boolean).join(' ')

// ── Display formats (DESIGN.md, section 2) ───────────────────────────

/** Minutes as "1h 20m" or "45m". */
export function minutesText(min: number): string {
  const m = Math.max(0, Math.round(min))
  if (m < 60) return `${m}m`
  return m % 60 ? `${Math.floor(m / 60)}h ${m % 60}m` : `${Math.floor(m / 60)}h`
}

/** Seconds still to watch as "1h 20m left" / "12m left" (at least a minute). */
export const timeLeftText = (seconds: number) => `${minutesText(Math.max(1, Math.round(seconds / 60)))} left`

/** "S1 · E2" (and " · Title" when given). */
export function episodeText(season: number | null | undefined, episode: number | null | undefined, title?: string | null): string {
  if (episode == null) return title ?? ''
  const base = season != null ? `S${season} · E${episode}` : `Episode ${episode}`
  return title ? `${base} · ${title}` : base
}

/** Bytes as "4.2 GB" / "850 MB" / "12 KB". */
export function sizeText(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 MB'
  const gb = bytes / 1e9
  if (gb >= 1) return `${gb >= 10 ? Math.round(gb) : gb.toFixed(1).replace(/\.0$/, '')} GB`
  const mb = bytes / 1e6
  if (mb >= 1) return `${Math.round(mb)} MB`
  return `${Math.max(1, Math.round(bytes / 1e3))} KB`
}

/** Signed seconds for controls: "+1s", "−0.5s", "0s". */
export function signedSeconds(s: number): string {
  const r = Math.round(s * 10) / 10
  if (r === 0) return '0s'
  return `${r > 0 ? '+' : '−'}${Math.abs(r)}s`
}

/** For the middle of a sentence: "just now", "3m ago", "yesterday", "on 12 Mar". */
export function agoPhrase(at: number | string | Date, now = Date.now()): string {
  const a = agoText(at, now)
  return a === 'Just now' || a === 'Yesterday' || /^\d/.test(a) && a.endsWith('ago') ? a.toLowerCase() : a ? `on ${a}` : ''
}

/** "Just now", "3m ago", "2h ago", "Yesterday", then a date. */
export function agoText(at: number | string | Date, now = Date.now()): string {
  const t = typeof at === 'number' ? at : new Date(at).getTime()
  if (!Number.isFinite(t)) return ''
  const s = Math.max(0, (now - t) / 1000)
  if (s < 60) return 'Just now'
  if (s < 3600) return `${Math.floor(s / 60)}m ago`
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`
  if (s < 172800) return 'Yesterday'
  return new Date(t).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: new Date(t).getFullYear() === new Date(now).getFullYear() ? undefined : 'numeric' })
}

/** Sites name their alternative streams "Server1", "Server2"; beside the Server setting that reads as a second server list. */
export const sourceName = (name: string) => name.replace(/^server\s*(\d+)$/i, 'Stream $1')
