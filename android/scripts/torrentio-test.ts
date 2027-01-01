// npm run test:torrentio: runs window.vela.debrid and window.vela.torrentio as the Android app builds them
// (host/torrentio.ts over desktop/src/main/resolvers/torrentio.ts and tunnel.ts, unchanged, with host/replace and the
// shims from build/nodeShims.ts) in Node, against a fake Torrentio, Real-Debrid and Vela Tunnel.
//
// The host is loaded through Vite with the app's own config, so the module graph is the APK's: `fetch` is nativeFetch,
// the byte cache is host/replace/media/fileCache.ts, secrets go through the fs shim to VelaSecure. Capacitor sees an
// Android bridge: the native plugins (VelaHttp, VelaSecure, VelaMedia) are stand-ins here that keep to the Kotlin
// plugins' contracts (VelaHttpPlugin.kt, VelaSecurePlugin.kt, VelaMediaPlugin.kt) and make real HTTP requests to a
// local server that plays every remote host.
import { Buffer } from 'node:buffer'
import { createServer as createHttpServer, request as httpRequest, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { cpSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build, createServer } from 'vite'

const android = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const configFile = resolve(android, 'vite.config.ts')

let failures = 0
let passes = 0
function check(name: string, ok: boolean, detail?: unknown) {
  if (ok) { passes++; return }
  failures++
  console.error(`FAIL ${name}${detail === undefined ? '' : `: ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`}`)
}
const same = (name: string, a: unknown, b: unknown) => check(name, JSON.stringify(a) === JSON.stringify(b), { got: a, want: b })
async function message(p: Promise<unknown>): Promise<string | null> {
  try { await p; return null } catch (e) { return (e as Error).message }
}

// ── Fixtures ──────────────────────────────────────────────────────────

const DESKTOP_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/135.0.0.0 Safari/537.36'
const OPTIONS = 'sort=qualitysize|qualityfilter=brremux,dolbyvision,threed,scr,cam|debridoptions=nodownloadlinks,nocatalog'
const GOOD_TOKEN = 'GoodToken1234567890abcdef'
const REJECTED_TOKEN = 'RejectedToken1234567890'
const NO_PREMIUM_TOKEN = 'NoPremiumToken1234567890'
const TUNNEL_PASSWORD = 'tunnel-pass-1'
const IMDB = 'tt0111161'
const SIZE = 5 * 1024 * 1024 + 12_345
const FILE_BYTES = Buffer.alloc(SIZE)
for (let i = 0; i < SIZE; i++) FILE_BYTES[i] = (i * 7 + 3) & 0xff
const hash = (n: number) => n.toString(16).padStart(2, '0').repeat(20)

interface Fixture { n: number; name: string; title: string; file: string; url?: 'none' | 'elsewhere' }
/** A Torrentio answer as it comes (name "Torrentio\n<quality>", title lines, 👤 seeders 💾 size ⚙️ site, flags). */
const FIXTURES: Fixture[] = [
  { n: 1, name: 'Torrentio\n4k HDR', title: 'The.Movie.1994.2160p.WEB-DL.DDP5.1.HDR.HEVC-GRP\n👤 80 💾 12.3 GB ⚙️ ThePirateBay\n🇬🇧', file: 'The.Movie.1994.2160p.WEB-DL.DDP5.1.HDR.HEVC-GRP.mkv' },
  { n: 2, name: 'Torrentio\n1080p', title: 'The.Movie.1994.1080p.BluRay.x264.AAC-GRP\n👤 52 💾 2.1 GB ⚙️ 1337x', file: 'The.Movie.1994.1080p.BluRay.x264.AAC-GRP.mp4' },
  { n: 3, name: 'Torrentio\n1080p', title: 'The.Movie.1994.1080p.WEB-DL.DDP5.1.x265-GRP\n👤 40 💾 1.5 GB ⚙️ RARBG', file: 'The.Movie.1994.1080p.WEB-DL.DDP5.1.x265-GRP.mkv' },
  { n: 4, name: 'Torrentio\n720p', title: 'The.Movie.1994.720p.WEBRip.x264.AAC-YTS\n👤 300 💾 900 MB ⚙️ YTS', file: 'The.Movie.1994.720p.WEBRip.x264.AAC-YTS.mp4' },
  // The same label as #2 (a re-upload): only the better-ranked one stays.
  { n: 5, name: 'Torrentio\n1080p', title: 'The Movie 1994 1080p BluRay x264 AAC-OTHER\n👤 3 💾 2.1 GB ⚙️ 1337x', file: 'The Movie 1994 1080p BluRay x264 AAC-OTHER.mp4' },
  { n: 6, name: 'Torrentio\n1080p', title: 'The.Movie.1994.1080p.BluRay.REMUX.AVC.TrueHD.7.1-GRP\n👤 20 💾 30 GB ⚙️ RARBG', file: 'The.Movie.1994.1080p.BluRay.REMUX.AVC.TrueHD.7.1-GRP.mkv' },
  { n: 7, name: 'Torrentio\n1080p', title: 'The.Movie.1994.MULTi.1080p.BluRay.x264.AAC-FR\n👤 9 💾 2.4 GB ⚙️ Torrent9\nMulti Audio / 🇫🇷 / 🇬🇧', file: 'The.Movie.1994.MULTi.1080p.BluRay.x264.AAC-FR.mkv' },
  { n: 8, name: 'Torrentio\n1080p', title: 'The.Movie.1994.1080p.BluRay.x264-GRP\n👤 7 💾 1.9 GB ⚙️ 1337x', file: 'The.Movie.1994.1080p.BluRay.x264-GRP.avi' },
  { n: 9, name: 'Torrentio\n1080p', title: 'The.Movie.1994.1080p.WEB.H264-ELSE\n👤 5 💾 3 GB ⚙️ 1337x', file: 'The.Movie.1994.1080p.WEB.H264-ELSE.mkv', url: 'elsewhere' },
  { n: 10, name: 'Torrentio\n1080p', title: 'The.Movie.1994.1080p.WEB.H264-NOURL\n👤 5 💾 3 GB ⚙️ 1337x', file: 'The.Movie.1994.1080p.WEB.H264-NOURL.mkv', url: 'none' },
  { n: 11, name: 'Torrentio\n480p', title: 'The.Movie.1994.480p.HDTV.x264-GRP\n👤 2 💾 400 MB ⚙️ EZTV', file: 'The.Movie.1994.480p.HDTV.x264-GRP.mp4' },
  { n: 12, name: 'Torrentio\n1080p', title: 'The Movie 1994 1080p DTS x264-NOGRP\n👤 11 💾 8 GB ⚙️ 1337x', file: 'The Movie 1994 1080p DTS x264-NOGRP.mkv' },
  { n: 13, name: 'Torrentio\n1080p', title: 'Побег.из.Шоушенка.1994.1080p.BluRay.x264.AAC\n👤 30 💾 2.2 GB ⚙️ Rutor', file: 'Побег.из.Шоушенка.1994.1080p.BluRay.x264.AAC.mkv' },
]
const GiB = 1024 ** 3, MiB = 1024 ** 2
/** What desktop's `describe` + `cachedFiles` make of FIXTURES, by hand from its rules (resolution, then source tier,
 *  then audio Chromium plays as it is and codec, then list order; English only; one per label; playable only). */
const EXPECTED = [
  { n: 2, name: '1080p · BluRay · H.264 · AAC · 2.1 GB', format: 'mp4', sizeBytes: Math.round(2.1 * GiB) },
  { n: 3, name: '1080p · WEB-DL · HEVC · DDP · 1.5 GB', format: 'mkv', sizeBytes: Math.round(1.5 * GiB) },
  { n: 12, name: '1080p · H.264 · DTS · 8 GB', format: 'mkv', sizeBytes: 8 * GiB },
  { n: 4, name: '720p · WEBRip · H.264 · AAC · 900 MB', format: 'mp4', sizeBytes: 900 * MiB },
  { n: 1, name: '4K HDR · WEB-DL · HEVC · DDP · 12.3 GB', format: 'mkv', sizeBytes: Math.round(12.3 * GiB) },
  { n: 11, name: '480p · HDTV · H.264 · 400 MB', format: 'mp4', sizeBytes: 400 * MiB },
]
const fixture = (n: number) => FIXTURES.find(f => f.n === n)!
const release = (f: Fixture) => `${f.title.split('\n')[0]} ${f.file}`

// ── The fake remote hosts (one local server plays them all) ──────────

/** Hosts the test stands in for. The tunnel is the server's own address (`http://127.0.0.1:<port>`). */
const HOSTS = new Set(['torrentio.strem.fun', 'api.real-debrid.com', 'abcd.download.real-debrid.com', 'opensubtitles-v3.strem.io'])
interface Seen { url: string; method: string; headers: Record<string, string>; redirect?: string; via: 'http' | 'media' }
const seen: Seen[] = []
const mode = {
  resolve: 'ok' as string,
  download: 'ok' as string,
  tunnelResolve: 'ok' as string,
  /** Tunnel passwords the tunnel accepts. */
  tunnelPasswords: new Set([TUNNEL_PASSWORD]),
}
let port = 0
const tunnelAddress = () => `http://127.0.0.1:${port}`

function listFor(origin: string, secret: string) {
  return {
    streams: FIXTURES.map(f => ({
      name: f.name,
      title: f.title,
      ...(f.url === 'none' ? {} : {
        url: f.url === 'elsewhere'
          ? `https://elsewhere.example/resolve/realdebrid/${secret}/${hash(f.n)}/null/0/${encodeURIComponent(f.file)}`
          : `${origin}/resolve/realdebrid/${secret}/${hash(f.n)}/null/0/${encodeURIComponent(f.file)}`,
      }),
      behaviorHints: { bingeGroup: `torrentio|${f.n}`, filename: f.file },
    })),
  }
}

function sendJson(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify(body))
}

/** A file with byte ranges, as Real-Debrid's and the tunnel's download hosts serve it. */
function sendFile(req: IncomingMessage, res: ServerResponse) {
  if (mode.download !== 'ok') { res.writeHead(Number(mode.download)); res.end(); return }
  const m = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? '')
  if (!m) { res.writeHead(200, { 'Content-Length': SIZE, 'Accept-Ranges': 'bytes' }); res.end(FILE_BYTES); return }
  const from = Number(m[1]), to = Math.min(SIZE - 1, m[2] ? Number(m[2]) : SIZE - 1)
  res.writeHead(206, { 'Content-Range': `bytes ${from}-${to}/${SIZE}`, 'Content-Length': to - from + 1 })
  res.end(FILE_BYTES.subarray(from, to + 1))
}

function handle(req: IncomingMessage, res: ServerResponse) {
  const host = String(req.headers['x-test-host'] ?? 'tunnel')
  const path = decodeURIComponent((req.url ?? '/').split('?')[0])
  const auth = req.headers.authorization ?? ''
  if (host === 'torrentio.strem.fun') {
    const list = new RegExp(`^/${OPTIONS.replace(/[|.]/g, '\\$&')}\\|realdebrid=([^/]+)/stream/(movie|series)/(.+)\\.json$`).exec(path)
    if (list) return list[1] === GOOD_TOKEN ? sendJson(res, 200, listFor('https://torrentio.strem.fun', list[1])) : sendJson(res, 200, { streams: [] })
    const resolve = /^\/resolve\/realdebrid\/[^/]+\/[0-9a-f]{40}\/null\/0\/(.+)$/.exec(path)
    if (resolve) {
      const file = encodeURIComponent(resolve[1])
      if (mode.resolve === 'ok') { res.writeHead(302, { Location: `https://abcd.download.real-debrid.com/d/XYZ123/${file}` }); res.end(); return }
      if (mode.resolve === 'insecure') { res.writeHead(302, { Location: `http://abcd.download.real-debrid.com/d/XYZ123/${file}` }); res.end(); return }
      if (mode.resolve.startsWith('placeholder:')) { res.writeHead(302, { Location: `/videos/${mode.resolve.slice(12)}` }); res.end(); return }
      res.writeHead(Number(mode.resolve)); res.end(); return
    }
    res.writeHead(404); res.end(); return
  }
  if (host === 'api.real-debrid.com') {
    if (path !== '/rest/1.0/user') { res.writeHead(404); res.end(); return }
    if (auth === `Bearer ${GOOD_TOKEN}`) return sendJson(res, 200, { username: 'alice', type: 'premium', expiration: '2027-06-01T00:00:00.000Z' })
    if (auth === `Bearer ${NO_PREMIUM_TOKEN}`) return sendJson(res, 403, { error: 'permission_denied' })
    return sendJson(res, 401, { error: 'bad_token' })
  }
  if (host === 'abcd.download.real-debrid.com') return sendFile(req, res)
  if (host === 'opensubtitles-v3.strem.io') {
    return sendJson(res, 200, { subtitles: [
      { id: '1', url: 'https://subs.example/one.srt', lang: 'eng', movieReleaseName: 'The.Movie.1994.1080p.BluRay.x264.AAC-GRP' },
      { id: '2', url: 'https://subs.example/fr.srt', lang: 'fre' },
    ] })
  }
  // The tunnel: Torrentio's and Real-Debrid's calls on its own address, its password in place of the key.
  const password = auth.startsWith('Bearer ') ? auth.slice(7) : ''
  if (path === '/v1/hello') {
    if (!mode.tunnelPasswords.has(password)) return sendJson(res, 401, { error: { code: 'bad_password', message: 'The tunnel doesn’t know this password.' } })
    return sendJson(res, 200, { app: 'vela-tunnel', nickname: 'Home', capMbps: null, allowDownloads: true, offlineDownloads: true, realDebrid: { connected: true, username: 'alice', premium: true, expiration: '2027-06-01T00:00:00.000Z' } })
  }
  const list = new RegExp(`^/${OPTIONS.replace(/[|.]/g, '\\$&')}\\|realdebrid=([^/]+)/stream/(movie|series)/(.+)\\.json$`).exec(path)
  if (list) return mode.tunnelPasswords.has(list[1]) ? sendJson(res, 200, listFor(tunnelAddress(), list[1])) : sendJson(res, 401, { error: { code: 'bad_password', message: 'The tunnel doesn’t know this password.' } })
  const resolve = /^\/resolve\/realdebrid\/[^/]+\/[0-9a-f]{40}\/null\/0\/(.+)$/.exec(path)
  if (resolve) {
    const file = encodeURIComponent(resolve[1])
    if (mode.tunnelResolve === 'ok') { res.writeHead(302, { Location: `${tunnelAddress()}/dl/${file}` }); res.end(); return }
    if (mode.tunnelResolve === 'offsite') { res.writeHead(302, { Location: `https://abcd.download.real-debrid.com/d/XYZ123/${file}` }); res.end(); return }
    return sendJson(res, 403, { error: { code: 'password_off', message: 'This password has been turned off.' } })
  }
  if (path.startsWith('/dl/')) return sendFile(req, res)
  res.writeHead(404); res.end()
}

const server = createHttpServer(handle)
await new Promise<void>(ok => server.listen(0, '127.0.0.1', () => ok()))
port = (server.address() as AddressInfo).port

// ── Stand-in native plugins ───────────────────────────────────────────

interface Answer { status: number; statusText: string; headers: [string, string][]; body: Buffer }

/** One HTTP request to the fake host behind `url`, or ENOTFOUND for a host this test doesn't play. */
function send(url: string, method: string, headers: [string, string][]): Promise<Answer> {
  const u = new URL(url)
  const local = u.hostname === '127.0.0.1' && u.port === String(port)
  if (!local && !HOSTS.has(u.hostname)) return Promise.reject(Object.assign(new Error(`Unable to resolve host "${u.hostname}"`), { code: 'ENOTFOUND' }))
  const out: Record<string, string> = {}
  for (const [k, v] of headers) out[k] = v
  if (!Object.keys(out).some(k => k.toLowerCase() === 'user-agent')) out['User-Agent'] = DESKTOP_UA
  if (!local) out['X-Test-Host'] = u.hostname
  return new Promise((ok, fail) => {
    const req = httpRequest({ host: '127.0.0.1', port, method, path: u.pathname + u.search, headers: out }, res => {
      const chunks: Buffer[] = []
      res.on('data', c => chunks.push(c))
      res.on('end', () => {
        const pairs: [string, string][] = []
        for (let i = 0; i < res.rawHeaders.length; i += 2) pairs.push([res.rawHeaders[i], res.rawHeaders[i + 1]])
        ok({ status: res.statusCode ?? 0, statusText: res.statusMessage ?? '', headers: pairs, body: Buffer.concat(chunks) })
      })
    })
    req.on('error', e => fail(Object.assign(new Error(e.message), { code: 'ECONNREFUSED' })))
    req.end()
  })
}

const record = (url: string, method: string, headers: [string, string][], via: Seen['via'], redirect?: string) =>
  seen.push({ url, method, headers: Object.fromEntries(headers.map(([k, v]) => [k.toLowerCase(), v])), via, ...(redirect ? { redirect } : {}) })

/** VelaHttpPlugin.kt's contract: follows redirects unless told 'manual', then hands back the 3xx with its Location. */
async function velaHttpRequest(req: { url: string; method: string; headers: [string, string][]; redirect: 'follow' | 'manual' }) {
  let url = req.url
  let redirected = false
  for (let hop = 0; ; hop++) {
    record(url, req.method, req.headers, 'http', req.redirect)
    const a = await send(url, req.method, req.headers)
    const location = a.headers.find(([k]) => k.toLowerCase() === 'location')?.[1]
    if (req.redirect === 'follow' && [301, 302, 303, 307, 308].includes(a.status) && location && hop < 10) {
      url = new URL(location, url).href
      redirected = true
      continue
    }
    return { status: a.status, statusText: a.statusText, headers: a.headers, url, redirected, bodyBase64: a.body.toString('base64') }
  }
}

/** The VelaMedia calls the byte cache uses, keeping to VelaMediaPlugin.kt: the first ranged request decides. */
const media = {
  opens: [] as { url: string; key: string; name: string; tag: boolean }[],
  releases: [] as { keep?: string }[],
  files: new Map<string, string>(),
}
async function velaMediaOpen(o: { url: string; key: string; name: string; tag: boolean }) {
  media.opens.push(o)
  const headers: [string, string][] = [['Range', 'bytes=0-2097151'], ['User-Agent', DESKTOP_UA], ['Accept-Encoding', 'identity']]
  if (o.tag) headers.push(['X-Vela-Purpose', 'cache blocks=0-7 for=open'])
  record(o.url, 'GET', headers, 'media')
  let a: Answer
  try { a = await send(o.url, 'GET', headers) } catch (e) { throw Object.assign(new Error((e as Error).message)) }
  let size = 0
  if (a.status === 206) size = Number(/\/(\d+)$/.exec(a.headers.find(([k]) => k.toLowerCase() === 'content-range')?.[1] ?? '')?.[1] ?? 0)
  else if (a.status === 200) size = a.body.length
  else throw Object.assign(new Error(`The file answered HTTP ${a.status}.`), { code: `HTTP_${a.status}` })
  const id = media.files.get(o.key) ?? `id${media.files.size + 1}`
  media.files.set(o.key, id)
  const base = `http://127.0.0.1:41000/SECRET/f/${id}/${encodeURIComponent(o.name.replace(/[^\w.\- ]+/g, '_')).replace(/\+/g, '%20')}`
  return { url: `${base}?for=play`, base, size }
}

/** VelaSecure: files by path, base64 (SecureStore.kt encrypts them; not needed to check the page's side). */
const secure = new Map<string, string>()
const secureCalls: string[] = []

const PLUGINS: Record<string, Record<string, (o: any) => Promise<unknown>>> = {
  VelaHttp: {
    request: velaHttpRequest,
    abort: async () => {},
    deviceInfo: async () => ({
      model: 'Pixel 8', manufacturer: 'Google', release: '16', sdk: 36, abi: 'arm64-v8a', cpu: 'Tensor G3', cores: 9,
      totalMemBytes: 8 * GiB, diskBytes: 128 * GiB, diskFreeBytes: 60 * GiB, screen: { w: 1080, h: 2400, density: 2.625 }, deviceName: 'Pixel 8',
    }),
  },
  VelaSecure: {
    readAll: async () => ({ files: Object.fromEntries(secure) }),
    write: async ({ path, base64 }) => { secureCalls.push(`write ${path}`); secure.set(path, base64) },
    delete: async ({ path }) => { secureCalls.push(`delete ${path}`); secure.delete(path) },
  },
  VelaMedia: {
    open: velaMediaOpen,
    release: async o => { media.releases.push(o) },
    stats: async () => ({ stats: null }),
  },
}

// Capacitor reads these when @capacitor/core first loads: an Android bridge, and a header per native plugin, so every
// registerPlugin() call goes to nativePromise, as in the app.
const g = globalThis as Record<string, unknown>
g.androidBridge = { postMessage: () => {} }
g.Capacitor = {
  PluginHeaders: Object.entries(PLUGINS).map(([name, methods]) => ({ name, methods: Object.keys(methods).map(m => ({ name: m, rtype: 'promise' })) })),
  nativePromise: (plugin: string, method: string, options: unknown) => {
    const fn = PLUGINS[plugin]?.[method]
    return fn ? fn(options ?? {}) : Promise.reject(Object.assign(new Error(`${plugin}.${method} is not implemented`), { code: 'UNIMPLEMENTED' }))
  },
}

// ── Running the host ──────────────────────────────────────────────────

// The host is built as the APK builds it (Vite dev's SSR would hand `node:fs` and `electron` to Node itself instead
// of the shims), with the entries the test needs kept as they are, then run from the output.
const work = mkdtempSync(join(tmpdir(), 'vela-torrentio-'))
const out = join(work, 'out')
await build({
  configFile,
  logLevel: 'error',
  build: {
    outDir: out, emptyOutDir: true, minify: false,
    rolldownOptions: {
      input: {
        torrentio: resolve(android, 'host/torrentio.ts'),
        fs: resolve(android, 'host/shims/fs.ts'),
        device: resolve(android, 'host/native/device.ts'),
        fileCache: resolve(android, 'host/replace/media/fileCache.ts'),
      },
      preserveEntrySignatures: 'strict',
      output: { entryFileNames: '[name].js', chunkFileNames: 'chunks/[name]-[hash].js' },
    },
  },
})
let runs = 0

/** A fresh copy of the built code, as a fresh start of the app: everything in memory is gone, VelaSecure's files remain. */
async function boot() {
  const dir = join(work, `run${++runs}`)
  cpSync(out, dir, { recursive: true })
  const load = (name: string) => import(pathToFileURL(join(dir, `${name}.js`)).href)
  const device = await load('device')
  await device.loadDeviceInfo()
  const fs = await load('fs')
  await fs.initFs()
  const { createTorrentio } = await load('torrentio')
  const fc = await load('fileCache')
  return { fs, fc, host: createTorrentio() as any }
}

const decoded = (b64: string) => Buffer.from(b64, 'base64').toString('utf8')
const lastSeen = (pred: (s: Seen) => boolean) => [...seen].reverse().find(pred)

try {
  // ── The replacements are the ones the build uses ──────────────────
  const vite = await createServer({ configFile, logLevel: 'error', appType: 'custom', server: { middlewareMode: true, hmr: false, ws: false } })
  try {
    const main = resolve(android, '../desktop/src/main')
    for (const [spec, from, want] of [
      ['../media/fileCache', 'resolvers/torrentio.ts', 'host/replace/media/fileCache.ts'],
      ['../media/ffmpeg', 'resolvers/torrentio.ts', 'host/replace/media/ffmpeg.ts'],
      ['../resumeCache/files', 'resolvers/torrentio.ts', 'host/replace/resumeCache/files.ts'],
      ['./ffmpeg', 'media/remux.ts', 'host/replace/media/ffmpeg.ts'],
      ['../media/ffmpeg', 'subtitles/sync.ts', 'host/replace/media/ffmpeg.ts'],
    ]) {
      const r = await vite.pluginContainer.resolveId(spec, resolve(main, from))
      check(`${spec} from ${from} is ${want}`, !!r?.id.replace(/\\/g, '/').endsWith(`android/${want}`), r?.id)
    }
  } finally {
    await vite.close()
  }

  let { fs, fc, host } = await boot()
  {

    // ── Not connected ───────────────────────────────────────────────
    same('status with nothing saved', await host.debrid.status(), { connected: false })
    same('streams with nothing saved', await message(host.torrentio.streams(IMDB)), 'Connect Real-Debrid or a Vela Tunnel in Settings › Servers to use Torrentio.')

    // ── Real-Debrid token ───────────────────────────────────────────
    same('token shape', await message(host.debrid.setToken('short')), 'That doesn’t look like a Real-Debrid API token.')
    same('token 401', await message(host.debrid.setToken(REJECTED_TOKEN)), 'Real-Debrid rejected this token.')
    same('token 403', await message(host.debrid.setToken(NO_PREMIUM_TOKEN)), 'Real-Debrid refused this request. Check that your account has premium time.')
    await fs.flushFs()
    check('a refused token is not kept', !secure.has('userData/realdebrid.bin'), [...secure.keys()])
    const status = await host.debrid.setToken(`  ${GOOD_TOKEN}\n`)
    same('token accepted', status, { connected: true, username: 'alice', premium: true, expiration: '2027-06-01T00:00:00.000Z', via: 'key' })
    const userCall = lastSeen(s => s.url === 'https://api.real-debrid.com/rest/1.0/user')
    same('user call headers', [userCall?.headers.authorization, userCall?.headers['user-agent'], 'x-vela-device' in (userCall?.headers ?? {})], [`Bearer ${GOOD_TOKEN}`, DESKTOP_UA, false])
    await fs.flushFs()
    same('token written through to VelaSecure', secure.has('userData/realdebrid.bin') ? decoded(secure.get('userData/realdebrid.bin')!) : null, GOOD_TOKEN)

    // ── The list ────────────────────────────────────────────────────
    const streams = await host.torrentio.streams(IMDB)
    const listCall = lastSeen(s => s.url.startsWith('https://torrentio.strem.fun/sort='))
    same('list address', listCall ? decodeURIComponent(new URL(listCall.url).pathname) : null, `/${OPTIONS}|realdebrid=${GOOD_TOKEN}/stream/movie/${IMDB}.json`)
    same('list headers', [listCall?.headers['user-agent'], listCall?.headers.accept, 'x-vela-device' in (listCall?.headers ?? {})], [DESKTOP_UA, 'application/json', false])
    same('list labels, ranked', streams.map((s: any) => s.name), EXPECTED.map(e => e.name))
    same('list entries', streams.map((s: any) => ({ url: s.url === s.id && /^torrentio:\d+$/.test(s.id), debrid: s.debrid, format: s.format, release: s.release, sizeBytes: s.sizeBytes, subtitles: s.subtitles, requestHeaders: s.requestHeaders })),
      EXPECTED.map(e => ({ url: true, debrid: true, format: e.format, release: release(fixture(e.n)), sizeBytes: e.sizeBytes, subtitles: [], requestHeaders: {} })))
    check('ids are opaque (no key in them)', !JSON.stringify(streams).includes(GOOD_TOKEN))
    same('series path', await message(host.torrentio.streams(IMDB, 1, 0)), 'Invalid episode.')
    same('no IMDb id', await message(host.torrentio.streams('12345')), 'This title has no IMDb id, which Torrentio needs.')
    const episode = await host.torrentio.streams(IMDB, 1, 2)
    check('series list asked for series/<id>:1:2', !!lastSeen(s => s.url.includes(`/stream/series/${IMDB}:1:2.json`)) && episode.length === EXPECTED.length)
    const list = await host.torrentio.streams(IMDB)
    const best = list[0], second = list[1]

    // ── Resolve: the /resolve/ redirect, read with redirect: 'manual' ──
    mode.resolve = 'ok'; mode.download = 'ok'
    const opensBefore = media.opens.length
    const played = await host.torrentio.resolve(best.id, 'movie:278')
    const resolveCall = lastSeen(s => s.url.includes('/resolve/realdebrid/'))
    same('resolve sent with redirect manual', [resolveCall?.redirect, resolveCall?.headers['user-agent'], 'x-vela-device' in (resolveCall?.headers ?? {})], ['manual', DESKTOP_UA, false])
    check('the redirect was not followed by fetch', !seen.some(s => s.via === 'http' && s.url.startsWith('https://abcd.download.real-debrid.com/')))
    const f2 = fixture(2)
    const target = `https://abcd.download.real-debrid.com/d/XYZ123/${encodeURIComponent(f2.file)}`
    same('the cache opens the target by identity', media.opens.slice(opensBefore), [{ url: target, key: `${hash(2)}|${f2.file}`, name: f2.file, tag: false }])
    const base = `http://127.0.0.1:41000/SECRET/f/${media.files.get(`${hash(2)}|${f2.file}`)}/${encodeURIComponent(f2.file)}`
    same('played through the cache (no FFmpeg: as it is)', { url: played.url, format: played.format, resumeId: played.resumeId }, { url: `${base}?for=play`, format: 'mp4', resumeId: undefined })
    same('third-party subtitles untimed (raw OpenSubtitles link)', played.subtitles, [{ label: 'English · OpenSubtitles 1 (this release)', url: 'https://subs.example/one.srt', referer: '', origin: 'third-party' }])
    same('cacheUrlFor another part', fc.cacheUrlFor(played.url, 'scan'), `${base}?for=scan`)
    same('cacheUrlFor elsewhere', fc.cacheUrlFor('https://example.com/x?for=play', 'scan'), null)

    // Errors, as desktop words them.
    const fails = async (what: string, m: Partial<typeof mode>, want: string, id = second.id) => {
      Object.assign(mode, { resolve: 'ok', download: 'ok' }, m)
      same(what, await message(host.torrentio.resolve(id)), want)
    }
    await fails('open 404', { download: '404' }, 'Real-Debrid no longer has this link. Try again.')
    await fails('open 410', { download: '410' }, 'Real-Debrid no longer has this link. Try again.')
    await fails('open 401', { download: '401' }, 'Real-Debrid refused this file.')
    await fails('open 403', { download: '403' }, 'Real-Debrid refused this file.')
    await fails('resolve 404', { resolve: '404' }, 'Real-Debrid couldn’t prepare this file (HTTP 404).')
    await fails('resolve 200', { resolve: '200' }, 'Real-Debrid couldn’t prepare this file (HTTP 200).')
    await fails('placeholder: downloading', { resolve: 'placeholder:downloading_v2.mp4' }, 'Real-Debrid is still downloading this file.')
    await fails('placeholder: infringement', { resolve: 'placeholder:failed_infringement_v2.mp4' }, 'Real-Debrid has blocked this file.')
    await fails('placeholder: limit', { resolve: 'placeholder:limits_exceeded_v2.mp4' }, 'Your Real-Debrid download limit has been reached.')
    await fails('placeholder: access', { resolve: 'placeholder:failed_access_v2.mp4' }, 'Real-Debrid refused access. Check that your account has premium time.')
    await fails('placeholder: other', { resolve: 'placeholder:failed_unexpected_v2.mp4' }, 'Real-Debrid couldn’t prepare this file.')
    await fails('insecure link', { resolve: 'insecure' }, 'Real-Debrid returned an insecure link.')
    same('unknown id', await message(host.torrentio.resolve('torrentio:999999')), 'This stream has expired. Reload to try again.')
    // Anything else (a 5xx, the host unreachable): the player gets the link itself, as on desktop.
    Object.assign(mode, { resolve: 'ok', download: '500' })
    const raw = await host.torrentio.resolve(second.id)
    same('open 500 plays the link itself', [raw.url, raw.format], [`https://abcd.download.real-debrid.com/d/XYZ123/${encodeURIComponent(fixture(3).file)}`, 'mkv'])
    mode.download = 'ok'

    // Release: the byte cache drops its files unless the same episode is reloading.
    const releases = media.releases.length
    host.torrentio.release(true)
    host.torrentio.release(false)
    await new Promise(r => setTimeout(r, 20))
    same('release(true) keeps, release(false) drops', media.releases.slice(releases), [{}])
    same('cacheUrlFor after release', fc.cacheUrlFor(played.url, 'scan'), null)

    // ── Restart: the token is read back from VelaSecure ────────────
    ;({ fs, fc, host } = await boot())
    same('status after restart (token read through the fs shim)', await host.debrid.status(), { connected: true, username: 'alice', premium: true, expiration: '2027-06-01T00:00:00.000Z', via: 'key' })

    // ── Vela Tunnel ─────────────────────────────────────────────────
    same('tunnel bad address', await message(host.debrid.setTunnel('not an address at all', 'x')), 'That doesn’t look like an address. Try something like home.duckdns.org.')
    same('tunnel no password', await message(host.debrid.setTunnel(tunnelAddress(), '  ')), 'Enter the password for this tunnel.')
    same('tunnel wrong password', await message(host.debrid.setTunnel(tunnelAddress(), 'wrong')), 'The tunnel doesn’t know this password.')
    await fs.flushFs()
    check('a refused tunnel is not kept, the token stays', !secure.has('userData/tunnel.bin') && secure.has('userData/realdebrid.bin'), [...secure.keys()])
    const tStatus = await host.debrid.setTunnel(tunnelAddress(), TUNNEL_PASSWORD)
    same('tunnel accepted', tStatus, {
      connected: true, via: 'tunnel', username: 'alice', premium: true, expiration: '2027-06-01T00:00:00.000Z',
      tunnel: { address: tunnelAddress(), nickname: 'Home', capMbps: null, allowDownloads: true, offlineDownloads: true },
    })
    await fs.flushFs()
    same('tunnel written through, token deleted', [secure.has('userData/realdebrid.bin'), secure.has('userData/tunnel.bin') ? JSON.parse(decoded(secure.get('userData/tunnel.bin')!)) : null],
      [false, { address: tunnelAddress(), password: TUNNEL_PASSWORD }])
    const hello = lastSeen(s => s.url === `${tunnelAddress()}/v1/hello`)
    const device = hello?.headers['x-vela-device'] ? JSON.parse(Buffer.from(hello.headers['x-vela-device'], 'base64url').toString('utf8')) : null
    same('hello carries X-Vela-Device (this phone)', [hello?.headers.authorization, device?.platform, device?.model, device?.os], [`Bearer ${TUNNEL_PASSWORD}`, 'android', 'Google Pixel 8', 'Android 16 (API 36)'])

    const tList = await host.torrentio.streams(IMDB)
    const tListCall = lastSeen(s => s.url.startsWith(`${tunnelAddress()}/sort=`))
    same('tunnel list on its own address, password for the key', tListCall ? decodeURIComponent(new URL(tListCall.url).pathname) : null, `/${OPTIONS}|realdebrid=${TUNNEL_PASSWORD}/stream/movie/${IMDB}.json`)
    check('tunnel list carries X-Vela-Device', tListCall?.headers['x-vela-device'] === hello?.headers['x-vela-device'])
    same('tunnel list ranked the same', tList.map((s: any) => s.name), EXPECTED.map(e => e.name))

    mode.tunnelResolve = 'ok'
    const tOpens = media.opens.length
    const tPlayed = await host.torrentio.resolve(tList[0].id)
    const tResolve = lastSeen(s => s.url.startsWith(`${tunnelAddress()}/resolve/`))
    same('tunnel resolve: manual redirect, device header', [tResolve?.redirect, tResolve?.headers['x-vela-device'] === hello?.headers['x-vela-device']], ['manual', true])
    same('tunnel file opened tagged, on the tunnel', media.opens.slice(tOpens), [{ url: `${tunnelAddress()}/dl/${encodeURIComponent(f2.file)}`, key: `${hash(2)}|${f2.file}`, name: f2.file, tag: true }])
    check('tunnel play url is the cache', /^http:\/\/127\.0\.0\.1:41000\/SECRET\/f\/.+\?for=play$/.test(tPlayed.url), tPlayed.url)
    mode.tunnelResolve = 'refuse'
    same('tunnel refuses the resolve: its own words', await message(host.torrentio.resolve(tList[1].id)), 'This password has been turned off.')
    mode.tunnelResolve = 'offsite'
    same('tunnel link off its origin', await message(host.torrentio.resolve(tList[1].id)), 'The tunnel sent a link that isn’t its own.')
    mode.tunnelResolve = 'ok'
    Object.assign(mode, { download: '403' })
    same('tunnel file 403', await message(host.torrentio.resolve(tList[1].id)), 'The tunnel refused this file. Its password may have been turned off.')
    Object.assign(mode, { download: '404' })
    same('tunnel file 404', await message(host.torrentio.resolve(tList[1].id)), 'Real-Debrid no longer has this link. Try again.')
    mode.download = 'ok'
    check('Torrentio and Real-Debrid never get X-Vela-Device', seen.filter(s => !s.url.startsWith(tunnelAddress())).every(s => !('x-vela-device' in s.headers)))

    // The tunnel turned the password off: status still says connected, with the tunnel's reason.
    mode.tunnelPasswords.clear()
    ;({ fs, fc, host } = await boot())
    same('tunnel status after restart, password off', await host.debrid.status(), { connected: true, via: 'tunnel', error: 'The tunnel doesn’t know this password.', tunnel: { address: tunnelAddress() } })
    mode.tunnelPasswords.add(TUNNEL_PASSWORD)

    // ── Clear ───────────────────────────────────────────────────────
    const cleared = host.debrid.clear()
    check('clear answers a promise', cleared instanceof Promise)
    await cleared
    await fs.flushFs()
    same('clear removes both', [secure.has('userData/realdebrid.bin'), secure.has('userData/tunnel.bin')], [false, false])
    same('status after clear', await host.debrid.status(), { connected: false })
    ;({ fs, fc, host } = await boot())
    same('status after clear and restart', await host.debrid.status(), { connected: false })
    check('VelaSecure saw only these files', secureCalls.every(c => /^(write|delete) userData\/(realdebrid\.bin|tunnel\.bin|device-id\.txt)$/.test(c)), secureCalls)
  }
} finally {
  server.close()
  rmSync(work, { recursive: true, force: true })
}

console.log(`${passes} passed, ${failures} failed`)
if (failures) process.exit(1)
