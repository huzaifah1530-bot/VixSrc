// The error report behind every "Copy details" button (DESIGN.md, section 5).
// On screen an error is a short title and one sentence of advice; the report
// keeps everything technical, in a fixed plain-text layout that the developer
// or an AI can read at once.

export interface ErrorReport {
  /** What happened, as shown on screen: "Couldn't play this episode". */
  title: string
  /** The sentence shown under it, if any. Not copied (the title says it). */
  message?: string
  /** Which part of the app: "Player", "Home", "Downloads", "Settings › Servers". */
  where?: string
  /** What Vela was doing: "Starting playback", "Loading the catalogue". */
  doing?: string
  /** The title involved: "Reacher (tv 108978) · S1 · E2". */
  item?: string
  /** The server involved, under the name the viewer sees. */
  server?: string
  /** Raw technical text: error messages, codes, the service's own words. */
  details?: unknown
}

/** Error text as it arrives from the main process, without Electron's "Error invoking remote method …" wrapper. */
export function errorText(err: unknown): string {
  if (err == null) return ''
  const raw = err instanceof Error ? err.message : typeof err === 'string' ? err : (() => { try { return JSON.stringify(err) } catch { return String(err) } })()
  return raw.replace(/^Error invoking remote method '[^']+': (Error: )?/, '').trim()
}

const SECRET_PARAM = /([?&](?:api_key|apikey|key|token|access_token|auth|password|pass|pin|sig|signature)=)[^&#\s]+/gi

/** Keeps keys, tokens and passwords out of a report: URLs keep scheme, host and path; Bearer tokens are hidden. */
export function redact(text: string): string {
  return text
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/g, 'Bearer [hidden]')
    .replace(/\beyJ[A-Za-z0-9._-]{20,}/g, '[hidden token]')
    // Torrentio keeps the Real-Debrid token in the path: …%7Crealdebrid=TOKEN/… and /resolve/realdebrid/TOKEN/….
    .replace(/(realdebrid(?:=|%3D|\/))[A-Za-z0-9]+/gi, '$1[hidden]')
    .replace(SECRET_PARAM, '$1[hidden]')
    .replace(/(https?:\/\/)([^/\s:@]+):([^/\s@]+)@/g, '$1[hidden]@')
    .replace(/(https?:\/\/[^\s?#"']+)\?[^\s#"']*/g, '$1?…')
}

function detailLines(details: unknown): string[] {
  const parts: string[] = []
  const add = (v: unknown) => {
    if (v == null || v === '') return
    if (Array.isArray(v)) { v.forEach(add); return }
    if (v instanceof Error) {
      parts.push(errorText(v))
      const cause = (v as Error & { cause?: unknown }).cause
      if (cause) add(cause)
      return
    }
    parts.push(typeof v === 'string' ? errorText(v) : errorText(v))
  }
  add(details)
  return parts.flatMap(p => redact(p).split(/\r?\n/)).map(l => l.trimEnd()).filter(Boolean).slice(0, 40)
}

function osLine(): string {
  const ua = navigator.userAgent
  const win = /Windows NT ([\d.]+)/.exec(ua)
  const arch = /\b(x64|Win64|WOW64|arm64|aarch64)\b/i.test(ua) ? (/arm64|aarch64/i.test(ua) ? 'arm64' : 'x64') : ''
  // Android's WebView always reports "Android 10" in its user agent; the Android host gives the real one ("Android 15 · arm64").
  const android = (window.vela as { platformDetail?: string } | undefined)?.platformDetail
  if (android) return [`Vela ${window.vela?.version || 'dev'}`, android].join(' · ')
  const os = win ? `Windows ${win[1]}` : /Mac OS X ([\d_]+)/.exec(ua)?.[1] ? `macOS ${/Mac OS X ([\d_]+)/.exec(ua)![1].replace(/_/g, '.')}` : window.vela?.platform ?? 'unknown'
  const electron = /Electron\/([\d.]+)/.exec(ua)?.[1]
  return [`Vela ${window.vela?.version || 'dev'}`, os, arch, electron ? `Electron ${electron}` : ''].filter(Boolean).join(' · ')
}

function whenLine(d = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0')
  const off = -d.getTimezoneOffset()
  const sign = off >= 0 ? '+' : '-'
  const tz = `UTC${sign}${pad(Math.floor(Math.abs(off) / 60))}:${pad(Math.abs(off) % 60)}`
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())} (${tz})`
}

/** The report as text: a fenced block, one field per line, empty fields left out. */
export function formatReport(r: ErrorReport): string {
  const lines = ['Vela error report', `What happened: ${r.title}`]
  if (r.where) lines.push(`Where: ${r.where}`)
  if (r.doing) lines.push(`Doing: ${r.doing}`)
  if (r.item) lines.push(`Title: ${r.item}`)
  if (r.server) lines.push(`Server: ${r.server}`)
  lines.push(`App: ${osLine()}`)
  lines.push(`When: ${whenLine()}`)
  const details = detailLines(r.details)
  if (details.length) lines.push('Details:', ...details.map(l => `  ${l}`))
  return '```\n' + lines.join('\n') + '\n```'
}

/** Puts the report on the clipboard. Resolves false if the clipboard refused. */
export async function copyReport(r: ErrorReport): Promise<boolean> {
  const text = formatReport(r)
  try { await navigator.clipboard.writeText(text); return true } catch { /* fall back below */ }
  try {
    const area = document.createElement('textarea')
    area.value = text
    area.style.position = 'fixed'; area.style.opacity = '0'
    document.body.appendChild(area); area.select()
    const ok = document.execCommand('copy')
    area.remove()
    return ok
  } catch { return false }
}

/** "Reacher (tv 108978) · S1 · E2" for a report. */
export function itemLine(item: { title: string; type: string; tmdbId: string } | null | undefined, season?: number | null, episode?: number | null): string | undefined {
  if (!item) return undefined
  const ep = season != null && episode != null ? ` · S${season} · E${episode}` : episode != null ? ` · Episode ${episode}` : ''
  return `${item.title} (${item.type} ${item.tmdbId})${ep}`
}
