// The local server the resume cache plays through, and the sessions that use it. Pure Node (no Electron imports) so
// it can be tested; `index.ts` wires it to the app.
import { randomBytes } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { looksLikeHls, MASTER_NAME } from '../../shared/resumeHls'
import { canStartInstantly, HlsCacheSession } from './hlsSession'
import type { ResumeStore } from './store'

export interface StartedSession { id: string; url: string }

export class ResumeCacheService {
  private sessions = new Map<string, HlsCacheSession>()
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
    const m = /^\/([\w-]+)\/([\w-]+)\/([\w.-]+)(?:\?.*)?$/.exec(req.url ?? '')
    const session = m && m[1] === this.secret ? this.sessions.get(m[2]) : undefined
    if (!m || !session) { res.writeHead(404).end(); return }
    const fetched = await session.resource(m[3])
    if (res.destroyed) return
    if (!fetched) { res.writeHead(502).end(); return }
    res.writeHead(200, { 'Content-Type': fetched.type, 'Content-Length': fetched.data.length })
    res.end(req.method === 'HEAD' ? undefined : fetched.data)
  }

  private urlFor(session: HlsCacheSession) {
    return `http://127.0.0.1:${this.port}/${this.secret}/${session.id}/${MASTER_NAME}`
  }

  // MARK: Sessions

  /** Starts keeping `url` as it plays. Null (play it directly) when the stream isn't HLS. */
  async begin(key: string, url: string, headers: Record<string, string>, position: number): Promise<StartedSession | null> {
    if (!looksLikeHls(url, this.allowLocalOrigins)) return null
    await this.ensureServer()
    this.end(key)
    const session = new HlsCacheSession({ store: this.store, key, instant: false, position, origin: url, headers, userAgent: this.userAgent, log: this.log, fetchImpl: this.fetchImpl })
    this.sessions.set(session.id, session)
    return { id: session.id, url: this.urlFor(session) }
  }

  /** The saved copy of `key`, playing at once when it holds the segment at `position`; the stream is found later. */
  async instant(key: string, position: number): Promise<StartedSession | null> {
    if (!canStartInstantly(this.store, key, position)) return null
    await this.ensureServer()
    this.end(key)
    const session = new HlsCacheSession({ store: this.store, key, instant: true, position, userAgent: this.userAgent, log: this.log, fetchImpl: this.fetchImpl })
    this.sessions.set(session.id, session)
    this.log(`resume cache: starting ${key} from the saved copy at ${Math.round(position)} s`)
    return { id: session.id, url: this.urlFor(session) }
  }

  /** The stream's real address, for a session that started from the saved copy. */
  attach(id: string, url: string, headers: Record<string, string>) {
    this.sessions.get(id)?.attachOrigin(url, headers)
  }

  /** Where the viewer is, as the video plays. */
  note(id: string, position: number) {
    const session = this.sessions.get(id)
    if (!session) return
    session.noteTime(position)
    if (position > 1) session.checkpoint(position)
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
