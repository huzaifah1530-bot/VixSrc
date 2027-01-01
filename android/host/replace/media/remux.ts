// desktop/src/main/media/remux.ts on Android (build/nodeShims.ts puts this file wherever that one is imported). Same
// exports, same types.
//
// What works now: subtitles main downloads (`remoteSubtitle`, used by subtitles/thirdParty.ts for SubDL tracks and for
// every third-party track of a Torrentio file). Desktop serves them from its own loopback server; here the server is
// VelaMedia's (MediaServer) and the `/sub/` route is SubtitleStore.kt, reached through the VelaSubs plugin
// (host/native/subs.ts). The address has the same shape, `http://127.0.0.1:<port>/<secret>/sub/<id>.vtt`, so the
// renderer treats it as local exactly as on desktop: it adds `?at=&ahead=&behind=[&paused=1]` and asks again every 3 s
// while the text says `NOTE vela-incomplete` (Player.tsx, `const local`).
//
// The text itself is made here, by desktop's code: on every request the server asks this page (a `subRequest` event
// with the query as sent), which runs `RemoteSubtitle.text(view)` as desktop's `handle` does (download once, then
// `retime(raw, view)` for the viewer's position) and answers with the result. So the bytes are the ones desktop would
// send for the same inputs. A track with no `retime` can't change once downloaded; its text is handed to the server
// then, and later requests are served without asking.
//
// Not yet (Phase 4, with FFmpeg's stand-ins on Android): converting files Chromium can't play (`openRemux` rejects) and
// reading a file's own subtitle tracks (`embeddedSubtitles` returns none). Everything else answers as desktop's does
// when nothing has been converted.
import type { PlaybackPlan, ProbeStream } from '../../../../desktop/src/main/media/ffmpeg'
import { velaSubs, type SubRequest } from '../../native/subs'
import { stopSyncExcept, type PlayView } from '../subtitles/sync'

export type { EmbeddedSubtitle } from '../../../../desktop/src/main/media/remux'
import type { EmbeddedSubtitle } from '../../../../desktop/src/main/media/remux'

/** Text subtitle tracks read out of a file (English first). */
const MAX_SUBTITLE_TRACKS = 12

const ENGLISH = (s: ProbeStream) => /^(en|eng)$/i.test(s.tags?.language ?? '')

/** The text subtitle tracks Vela offers for a file, English first. */
export function subtitleTracks(plan: PlaybackPlan): ProbeStream[] {
  return [...plan.subtitles].sort((a, b) => Number(ENGLISH(b)) - Number(ENGLISH(a))).slice(0, MAX_SUBTITLE_TRACKS)
}

const NOT_YET = 'Converting this file to play isn’t on Android yet (Phase 4).'

/**
 * A downloaded subtitle (SubDL, OpenSubtitles), fetched on first request. With
 * `retime` (subtitles/sync.ts) its lines are moved to the playing file's time.
 */
class RemoteSubtitle {
  private loading: Promise<string> | null = null
  disposed = false
  constructor(readonly id: string, readonly file: string, private load: () => Promise<string>, private retime?: (raw: string, view: PlayView) => string) {}
  async text(view: PlayView): Promise<string> {
    this.loading ??= this.load().catch(err => { this.loading = null; throw err })
    const raw = await this.loading
    return this.retime ? this.retime(raw, view) : raw
  }
  /** Without `retime` the text is the download, which doesn't change. */
  get final() { return !this.retime }
  dispose() { this.disposed = true }
}

const subtitles = new Map<string, RemoteSubtitle>()
let ready: Promise<void> | null = null

/** Desktop's ipcRenderer.send-style calls: a failure is logged, never thrown into the caller. */
const quietly = (call: string, p: Promise<unknown>) => { p.catch(e => console.error(`[vela] VelaSubs.${call} failed`, e)) }

/** One request from the server, answered as desktop's `handle` answers a `/sub/` request. */
async function answer(r: SubRequest): Promise<void> {
  const plugin = velaSubs()
  const source = subtitles.get(r.id)
  if (!source || source.disposed) { await plugin.answer({ request: r.request, missing: true }); return }
  const query = new URLSearchParams(r.query ?? '')
  const at = Math.max(0, Number(query.get('at')) || 0)
  let body: string
  try {
    body = await source.text({ at, ahead: Math.max(0, Number(query.get('ahead')) || 0), behind: Math.max(0, Number(query.get('behind')) || 0) })
  } catch {
    await plugin.answer({ request: r.request })
    return
  }
  await plugin.answer({ request: r.request, text: body })
  if (source.final && !source.disposed) quietly('put', plugin.put({ id: source.id, text: body }))
}

/**
 * Listens for the server's requests, once. Tracks the server still has from an earlier page (the WebView reloaded)
 * have no text here any more: they are dropped, as desktop's are when main starts again.
 */
function ensureServer(): Promise<void> {
  ready ??= (async () => {
    const plugin = velaSubs()
    await plugin.addListener('subRequest', r => {
      answer(r).catch(e => console.error('[vela] subtitle request failed', e))
    })
    await plugin.clear()
  })().catch(err => { ready = null; throw err })
  return ready
}

function dropWhere(match: (s: RemoteSubtitle) => boolean) {
  const ids: string[] = []
  for (const [id, x] of subtitles) if (match(x)) { x.dispose(); subtitles.delete(id); ids.push(id) }
  if (ids.length) quietly('drop', velaSubs().drop({ ids }))
}

export function stopRemux() {
  closeRemux()
}

/** Desktop converts the file with FFmpeg here. Not on Android until Phase 4. */
export async function openRemux(_file: string, _url: string, _plan: PlaybackPlan, _opts: { keyframes?: number[] | null } = {}): Promise<string> {
  throw new Error(NOT_YET)
}

/** The keyframes a converter cuts on. Nothing is converted on Android yet. */
export function remuxKeyframes(_playlist: string): number[] | null | undefined {
  return undefined
}

/** How far (seconds) the converter has made the video. Nothing is converted on Android yet. */
export function remuxMadeUntil(_playlist: string, _t: number): number | null {
  return null
}

/** The file a converter is for has a new identity. Nothing is converted on Android yet. */
export function retagRemux(_playlist: string, _file: string) {}

/** Drops every subtitle track of `file` (it is being opened again; the new opening lists its own). */
export function forgetSubtitles(file: string) {
  dropWhere(x => x.file === file)
}

/** The lines the remux runs have read of one of `file`'s own tracks. Nothing is converted on Android yet. */
export function remuxedLines(_file: string, _stream: number): { text: string; covered: [number, number][] } | null {
  return null
}

/** Stops streams and subtitle reads for every file except `file`. */
export function focusFile(file: string) {
  dropWhere(x => x.file !== file)
  stopSyncExcept(file)
}

/**
 * Local WebVTT URLs for a file's text subtitle tracks. Desktop reads them with FFmpeg; until Phase 4 Android offers
 * none, as desktop does when FFmpeg is missing (before touching anything else).
 */
export async function embeddedSubtitles(_file: string, _url: string, _plan: PlaybackPlan): Promise<EmbeddedSubtitle[]> {
  return []
}

/**
 * Local URL for a subtitle that main downloads on first request (`load`
 * returns SRT or WebVTT text). Tied to the playing file `file`. `retime`
 * gets the downloaded text and the viewer's position on every request.
 */
export async function remoteSubtitle(file: string, load: () => Promise<string>, retime?: (raw: string, view: PlayView) => string): Promise<string> {
  await ensureServer()
  const { id, url } = await velaSubs().open()
  subtitles.set(id, new RemoteSubtitle(id, file, load, retime))
  return url
}

/** Stops every local stream and subtitle read (the player closed or left Torrentio). */
export function closeRemux() {
  for (const x of subtitles.values()) x.dispose()
  subtitles.clear()
  if (ready) quietly('clear', velaSubs().clear())
  stopSyncExcept()
}
