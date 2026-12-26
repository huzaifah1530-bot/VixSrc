// Serves downloaded files to the player and the Downloads pages: the video (with Range, so it seeks and FFmpeg can
// read it), the caption track saved with it, and its pictures. Like the other local servers it listens on 127.0.0.1
// only, behind a random secret in the path, and answers only requests addressed to itself.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { createReadStream, statSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import { randomBytes } from 'node:crypto'
import { contentTypeFor } from '@shared/resumeHls'
/** What the server can send: the path of a finished file for a download id and kind, or null. */
export type FileFor = (id: string, kind: 'video' | 'caption' | 'poster' | 'backdrop' | 'still' | `hls:${string}` | `sub:${string}`) => string | null

const TYPES: Record<string, string> = {
  mkv: 'video/x-matroska', mp4: 'video/mp4', webm: 'video/webm', m4v: 'video/mp4', mov: 'video/quicktime',
  vtt: 'text/vtt; charset=utf-8', jpg: 'image/jpeg'
}

let server: Server | null = null
let port = 0
const secret = randomBytes(16).toString('hex')
let lookup: FileFor = () => null

function send(req: IncomingMessage, res: ServerResponse, path: string, forced?: string) {
  let size: number
  try { size = statSync(path).size } catch { res.writeHead(404).end(); return }
  const type = forced ?? TYPES[/\.([a-z0-9]+)$/i.exec(path)?.[1]?.toLowerCase() ?? ''] ?? 'application/octet-stream'
  const base = { 'Content-Type': type, 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*' }
  const range = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range ?? ''))
  let start = 0, end = size - 1, status = 200
  if (range) {
    if (range[1] === '' && range[2] === '') { res.writeHead(416, { 'Content-Range': `bytes */${size}` }).end(); return }
    if (range[1] === '') { start = Math.max(0, size - Number(range[2])) } else { start = Number(range[1]); if (range[2] !== '') end = Math.min(end, Number(range[2])) }
    if (start >= size || start > end) { res.writeHead(416, { 'Content-Range': `bytes */${size}` }).end(); return }
    status = 206
  }
  res.writeHead(status, { ...base, 'Content-Length': end - start + 1, ...(status === 206 ? { 'Content-Range': `bytes ${start}-${end}/${size}` } : {}) })
  if (req.method === 'HEAD' || size === 0) { res.end(); return }
  const stream = createReadStream(path, { start, end })
  stream.on('error', () => res.destroy())
  res.on('close', () => stream.destroy())
  stream.pipe(res)
}

function handle(req: IncomingMessage, res: ServerResponse) {
  // Only requests addressed to this server (a page elsewhere can't use a DNS name pointing here).
  if (req.headers.host !== `127.0.0.1:${port}` || (req.method !== 'GET' && req.method !== 'HEAD')) { res.writeHead(403).end(); return }
  // A saved stream's playlists and segments, and an anime episode's own subtitle tracks.
  const h = /^\/([0-9a-f]+)\/(h|s)\/([a-z0-9-]{1,80})\/([A-Za-z0-9_-]{1,40}(?:\.[a-z0-9]{1,5})?)(?:\?.*)?$/.exec(req.url ?? '')
  if (h) {
    const path = h[1] === secret ? lookup(h[3], h[2] === 'h' ? `hls:${h[4]}` : `sub:${h[4]}`) : null
    if (!path) { res.writeHead(404).end(); return }
    send(req, res, path, h[2] === 'h' ? contentTypeFor(h[4]) : 'text/vtt; charset=utf-8')
    return
  }
  const m = /^\/([0-9a-f]+)\/(v|c|a)\/([a-z0-9-]{1,80})(?:\/([a-z]+))?(?:\.[a-z0-9]+)?(?:\?.*)?$/.exec(req.url ?? '')
  if (!m || m[1] !== secret) { res.writeHead(404).end(); return }
  const kind = m[2] === 'v' ? 'video' : m[2] === 'c' ? 'caption' : m[4]
  if (kind !== 'video' && kind !== 'caption' && kind !== 'poster' && kind !== 'backdrop' && kind !== 'still') { res.writeHead(404).end(); return }
  const path = lookup(m[3], kind)
  if (!path) { res.writeHead(404).end(); return }
  send(req, res, path)
}

export async function startOfflineServer(fileFor: FileFor): Promise<void> {
  lookup = fileFor
  if (server) return
  const s = createServer((req, res) => { try { handle(req, res) } catch { if (!res.headersSent) res.writeHead(500); res.end() } })
  await new Promise<void>((resolve, reject) => { s.once('error', reject); s.listen(0, '127.0.0.1', () => resolve()) })
  server = s
  port = (s.address() as AddressInfo).port
}

export function stopOfflineServer() {
  server?.close()
  server = null
}

const base = () => `http://127.0.0.1:${port}/${secret}`
/** The video's local address. The extension tells FFmpeg and Chromium what it is. */
export const videoUrl = (id: string, ext: string) => `${base()}/v/${id}.${ext}`
export const captionUrl = (id: string) => `${base()}/c/${id}.vtt`
/** A saved stream's playlist, which plays the folder as it is. */
export const streamUrl = (id: string) => `${base()}/h/${id}/m.m3u8`
/** One of the subtitle tracks saved with an anime episode (`n.vtt`). */
export const subUrl = (id: string, n: number) => `${base()}/s/${id}/${n}.vtt`
/** A picture's address; `stamp` changes it when the picture is saved again, so nothing shows an old copy. */
export const artUrl = (id: string, kind: 'poster' | 'backdrop' | 'still', stamp: number) => `${base()}/a/${id}/${kind}.jpg?${stamp}`
