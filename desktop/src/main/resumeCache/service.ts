// The local server the resume cache plays through, and the sessions that use it. Pure Node (no Electron imports) so
// it can be tested; `index.ts` wires it to the app.
//   /<secret>/<id>/<name>   an HLS stream's playlists and segments (hlsSession.ts)
//   /<secret>/f/<id>        a file, by byte range (fileCache.ts)
import { randomBytes } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { looksLikeHls, MASTER_NAME } from '../../shared/resumeHls'
import { canStartFileInstantly, FileCacheSession, type FileStatus } from './fileCache'
import { canStartInstantly, HlsCacheSession } from './hlsSession'
import type { ResumeStore } from './store'

export interface StartedSession { id: string; url: string }
export interface StartedFile extends StartedSession { release: string; format: string | null; savedUntil: number }
export type CacheStatus = FileStatus

type Session = HlsCacheSession | FileCacheSession

export class ResumeCacheService {
  private sessions = new Map<string, Session>()
  private server: Server | null = null
  private port = 0
  private readonly secret = randomBytes(18).toString('base64url')
  private fetchImpl?: typeof fetch

  constructor(readonly store: ResumeStore, private userAgent: string, private log: (message: string) => void = () => {}, fetchImpl?: typeof fetch, private allowLocalOrigins = false) {
    this.fetchImpl = fetchImpl
  }

  // MARK: Server

  async ensureServer(): Promise<void> {
    if (this.server) return
    const server = createServer((req, res) => {
      this.handle(req, res).catch(() => { if (!res.headersSent) res.writeHead(500); res.end() })
    })
    await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', () => resolve()) })
    this.server = server
    this.port = (server.address() as AddressInfo).port
  }

  private async handle(req: IncomingMessage, res: ServerResponse) {
    res.setHeader('Access-Control-Allow-Origin', '*')
    res.setHeader('Access-Control-Allow-Headers', '*')
    res.setHeader('Cache-Control', 'no-store')
    // Only this app's own requests: right host (no DNS rebinding) and the secret path.
    if (req.headers.host !== `127.0.0.1:${this.port}`) { res.writeHead(403).end(); return }
    if (req.method === 'OPTIONS') { res.writeHead(204).end(); return }
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405).end(); return }
    const [path, query = ''] = (req.url ?? '').split('?', 2)
    const file = /^\/([\w-]+)\/f\/([\w-]+)(?:\/[^/]*)?$/.exec(path)
    if (file) {
      const session = file[1] === this.secret ? this.sessions.get(file[2]) : undefined
      if (!(session instanceof FileCacheSession)) { res.writeHead(404).end(); return }
      // `?for=` marks a reader that isn't the player (see `sideUrl`); the player's own address has none.
      const reader = new URLSearchParams(query).get('for')
      const header = req.headers['x-vela-purpose']
      await session.serve(req.method, req.headers.range, res, {
        side: !!reader && reader !== 'play',
        purpose: typeof header === 'string' ? header : reader ? `quick resume for=${reader.slice(0, 24)}` : undefined
      })
      return
    }
    const m = /^\/([\w-]+)\/([\w-]+)\/([\w.-]+)$/.exec(path)
    const session = m && m[1] === this.secret ? this.sessions.get(m[2]) : undefined
    if (!m || !(session instanceof HlsCacheSession)) { res.writeHead(404).end(); return }
    const fetched = await session.resource(m[3])
    if (res.destroyed) return
    if (!fetched) { res.writeHead(502).end(); return }
    res.writeHead(200, { 'Content-Type': fetched.type, 'Content-Length': fetched.data.length })
    res.end(req.method === 'HEAD' ? undefined : fetched.data)
  }

  private hlsUrl(session: HlsCacheSession) { return `http://127.0.0.1:${this.port}/${this.secret}/${session.id}/${MASTER_NAME}` }
  /**
   * A file session's address for a reader that isn't the player (caption sync, the segment scanner, a subtitle track,
   * a probe): what it reads is never taken for the viewer's position, so it doesn't change what is kept.
   */
  static sideUrl(fileUrl: string, reader: string): string {
    return `${fileUrl.split('?')[0]}?for=${reader.replace(/[^\w-]/g, '').slice(0, 24) || 'other'}`
  }
  /** The file's own name at the end, so a player that guesses the container from the address still can. */
  private fileUrl(session: FileCacheSession) { return `http://127.0.0.1:${this.port}/${this.secret}/f/${session.id}/video.${session.format ?? 'bin'}` }

  // MARK: HLS

  /** Starts keeping `url` as it plays. Null (play it directly) when the stream isn't HLS. */
  async begin(key: string, url: string, headers: Record<string, string>, position: number, source?: string): Promise<StartedSession | null> {
    if (!looksLikeHls(url, this.allowLocalOrigins)) return null
    await this.ensureServer()
    this.end(key)
    const session = new HlsCacheSession({ store: this.store, key, instant: false, position, origin: url, headers, userAgent: this.userAgent, log: this.log, fetchImpl: this.fetchImpl, source })
    this.sessions.set(session.id, session)
    return { id: session.id, url: this.hlsUrl(session) }
  }

  /** The saved copy of `key`, playing at once when it holds the segment at `position`; the stream is found later. */
  async instant(key: string, position: number): Promise<(StartedSession & { source: string | null }) | null> {
    if (!canStartInstantly(this.store, key, position)) return null
    await this.ensureServer()
    this.end(key)
    const session = new HlsCacheSession({ store: this.store, key, instant: true, position, userAgent: this.userAgent, log: this.log, fetchImpl: this.fetchImpl })
    this.sessions.set(session.id, session)
    this.log(`quick resume: starting ${key} from the saved copy at ${Math.round(position)} s`)
    return { id: session.id, url: this.hlsUrl(session), source: session.savedSource }
  }

  // MARK: Files

  /** Starts keeping a file as the player reads it. The player is given the returned address instead of `url`. */
  async beginFile(key: string, url: string, headers: Record<string, string>, position: number, release: string, format: string | null, tag = false): Promise<StartedSession> {
    await this.ensureServer()
    this.end(key)
    const session = new FileCacheSession({ store: this.store, key, instant: false, position, origin: url, headers, release, format, userAgent: this.userAgent, log: this.log, fetchImpl: this.fetchImpl, tag })
    this.sessions.set(session.id, session)
    return { id: session.id, url: this.fileUrl(session) }
  }

  /** The saved bytes of `key`'s file, playing at once from `position`; the file is found later (`attach`). */
  async instantFile(key: string, position: number): Promise<StartedFile | null> {
    if (!canStartFileInstantly(this.store, key, position)) return null
    await this.ensureServer()
    this.end(key)
    const session = new FileCacheSession({ store: this.store, key, instant: true, position, userAgent: this.userAgent, log: this.log, fetchImpl: this.fetchImpl })
    const meta = session.savedMeta
    if (!meta) { session.discard(); return null }
    this.sessions.set(session.id, session)
    this.log(`quick resume: starting ${key} from the saved file at ${Math.round(position)} s (saved to ${Math.round(meta.savedUntil)} s)`)
    return { id: session.id, url: this.fileUrl(session), release: meta.release, format: meta.format, savedUntil: meta.savedUntil }
  }

  // MARK: Either kind

  /** The stream's or file's real address, for a session that started from the saved copy. */
  attach(id: string, url: string, headers: Record<string, string>, tag = false, source?: string) {
    const s = this.sessions.get(id)
    if (s instanceof HlsCacheSession) s.attachOrigin(url, headers, source)
    else if (s instanceof FileCacheSession) { s.tag = tag; s.attachOrigin(url, headers) }
  }

  /** Where the viewer is (`t`), how far the player has the video (`e`), and bytes it holds ahead when it can say (`fw`). */
  note(id: string, t: number, e = t, fw: number | null = null, front: number | null = null) {
    const s = this.sessions.get(id)
    if (s instanceof HlsCacheSession) {
      s.noteTime(t)
      if (t > 1) s.checkpoint(t)
    } else if (s instanceof FileCacheSession) {
      s.note(t, e, fw, front)
    }
  }

  /** What the speed warning needs: how far the saved part reaches, and how the real stream is keeping up. */
  status(id: string): CacheStatus | null {
    const s = this.sessions.get(id)
    return s ? s.status() : null
  }

  /**
   * The viewer deleted a copy (match its key), or all of them, or turned Quick Resume off. Anything playing carries
   * on, but nothing more of it is saved.
   */
  forget(match: (key: string) => boolean) {
    for (const s of this.sessions.values()) if (match(s.key)) s.forget()
  }

  /** A file session, to record what it was played as. */
  fileSession(id: string): FileCacheSession | null {
    const s = this.sessions.get(id)
    return s instanceof FileCacheSession ? s : null
  }

  failure(id: string): string | null {
    return this.sessions.get(id)?.failureReason ?? null
  }

  /** The viewer left (or the stream was replaced): keep what is buffered ahead. */
  finish(id: string, position: number, duration: number) {
    const session = this.sessions.get(id)
    if (!session) return
    this.sessions.delete(id)
    session.finish(position, duration)
  }

  /** The cache couldn't play the stream: forget the saved copy. */
  discard(id: string) {
    const session = this.sessions.get(id)
    if (!session) return
    this.sessions.delete(id)
    session.discard()
  }

  /** Ends any session still open for `key` (a new one replaces it). */
  private end(key: string) {
    for (const [id, s] of this.sessions) if (s.key === key) this.finish(id, s.lastPosition, 0)
  }

  /** The app is quitting: keep every session's buffer where the viewer last was. */
  finishAll() {
    for (const [id, s] of [...this.sessions]) this.finish(id, s.lastPosition, 0)
  }

  close() {
    this.finishAll()
    this.server?.close()
    this.server = null
  }
}
