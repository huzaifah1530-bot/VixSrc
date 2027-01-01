// npm run test:subtitles: third-party subtitles and the SubDL key on Android, through the desktop's own
// subtitles/thirdParty.ts and subdl.ts with host/replace/media/remux.ts and host/replace/subtitles/sync.ts in place
// of the desktop's (build/nodeShims.ts), and a stand-in for the VelaSubs plugin.
//
// - Live: OpenSubtitles (Stremio's addon, no key) for a known title. SubDL too when SUBDL_API_KEY is set (it needs the
//   user's own key). VELA_OFFLINE=1 skips both.
// - SubDL's API and downloads faked (globalThis.fetch, which nativeFetch is outside the app): the key checked and
//   stored through the safeStorage and fs shims, a deflated zip unpacked through the zlib shim, a Windows-1252 file,
//   a season pack, a failed download answered as a 502 and fetched again on the next request.
// - remoteSubtitle: a `http://127.0.0.1:` address from the plugin, each server request answered with desktop's text
//   for the query as sent, a track with no timing handed over as final, tracks dropped with their file.
// - sync.ts: the text equals what desktop's own trackSync gives when it can't hear the file.
// - A production build of host/subtitles.ts holds nothing Node-only.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { deflateRawSync } from 'node:zlib'
import { build, createServer } from 'vite'

const android = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const desktopMain = resolve(android, '../desktop/src/main')
const configFile = resolve(android, 'vite.config.ts')
const offline = process.env.VELA_OFFLINE === '1'
const liveKey = process.env.SUBDL_API_KEY ?? ''

let failures = 0
let passes = 0
function check(name: string, ok: boolean, detail?: unknown) {
  if (ok) { passes++; return }
  failures++
  console.error(`FAIL ${name}${detail === undefined ? '' : `: ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`}`)
}
const same = (name: string, a: unknown, b: unknown) => check(name, JSON.stringify(a) === JSON.stringify(b), { got: a, want: b })
async function rejection(p: Promise<unknown>): Promise<string | null> {
  try { await p; return null } catch (e) { return (e as Error).message }
}

// ── A zip as SubDL sends them (built here with node:zlib) ─────────────
function zip(entries: { name: string; data: Buffer; store?: boolean }[]): Buffer {
  const locals: Buffer[] = []
  const centrals: Buffer[] = []
  let offset = 0
  for (const e of entries) {
    const body = e.store ? e.data : deflateRawSync(e.data)
    const name = Buffer.from(e.name, 'utf8')
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(e.store ? 0 : 8, 8)
    local.writeUInt32LE(body.length, 18); local.writeUInt32LE(e.data.length, 22); local.writeUInt16LE(name.length, 26)
    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6); central.writeUInt16LE(e.store ? 0 : 8, 10)
    central.writeUInt32LE(body.length, 20); central.writeUInt32LE(e.data.length, 24); central.writeUInt16LE(name.length, 28)
    central.writeUInt32LE(offset, 42)
    locals.push(local, name, body)
    centrals.push(central, name)
    offset += 30 + name.length + body.length
  }
  const dir = Buffer.concat(centrals)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(entries.length, 8); eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(dir.length, 12); eocd.writeUInt32LE(offset, 16)
  return Buffer.concat([...locals, dir, eocd])
}

const srt = (lines: string[]) => lines.map((l, i) => `${i + 1}\r\n00:0${Math.floor(i / 6)}:${String((i * 10) % 60).padStart(2, '0')},500 --> 00:0${Math.floor(i / 6)}:${String((i * 10) % 60 + 4).padStart(2, '0')},250\r\n${l}\r\n`).join('\r\n')
const MOVIE_SRT = srt(['Say my name.', 'Heisenberg.', 'You’re goddamn right.', 'Line four', 'Line five', 'Line six', 'Line seven'])
const EPISODE_SRT = srt(['Episode two, line one.', 'Line two', 'Line three'])
const OTHER_EPISODE_SRT = srt(['Wrong episode, and much longer than the right one so size order would pick it. '.repeat(20)])
// Windows-1252: "Café" with é as 0xE9, which isn't UTF-8.
const LATIN1 = Buffer.concat([Buffer.from('1\r\n00:00:01,000 --> 00:00:02,000\r\nCaf'), Buffer.from([0xe9]), Buffer.from('\r\n')])

// ── fetch: SubDL faked unless live; everything else real ──────────────
const realFetch = globalThis.fetch
let fakeSubdl = true
let dlStatus = 200
const subdlHits: string[] = []
const GOOD_KEY = 'FakeSubdlKey_0123456789'
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
  if (fakeSubdl && url.host === 'api.subdl.com') {
    subdlHits.push(url.pathname + url.search)
    const key = url.searchParams.get('api_key')
    if (key !== GOOD_KEY) return new Response(JSON.stringify({ status: false, error: 'Invalid api key' }), { status: 401 })
    if (url.pathname.endsWith('/me')) return Response.json({ status: true })
    const tv = url.searchParams.get('type') === 'tv'
    return Response.json({
      status: true,
      subtitles: tv ? [
        { url: '/subtitle/pack.zip', release_name: 'Breaking.Bad.S01.1080p.BluRay-GRP', full_season: true, season: 1, hi: false, unpack_files: [] },
        { url: '/subtitle/ep.zip', release_name: 'Breaking.Bad.S01E02.720p.WEB-OTHER', episode: 2, hi: true },
        { url: '/subtitle/wrong.zip', release_name: 'Breaking.Bad.S01E03', episode: 3 },
      ] : [
        { url: '/subtitle/movie.zip', release_name: 'Movie.2008.1080p-GRP', hi: false },
        { url: '/subtitle/latin1.srt', release_name: 'Movie.2008.720p-OLD', hi: false },
        { url: 'https://elsewhere.test/x.zip', release_name: 'not a subdl path' },
      ],
    })
  }
  if (fakeSubdl && url.host === 'dl.subdl.com') {
    subdlHits.push(url.pathname)
    if (dlStatus !== 200) return new Response('', { status: dlStatus })
    const body = url.pathname === '/subtitle/movie.zip' ? zip([{ name: 'readme.txt', data: Buffer.from('hello') }, { name: 'Movie.2008.srt', data: Buffer.from(MOVIE_SRT) }])
      : url.pathname === '/subtitle/pack.zip' ? zip([
        { name: 'Breaking.Bad.S01E01.srt', data: Buffer.from(OTHER_EPISODE_SRT) },
        { name: 'Breaking.Bad.S01E02.srt', data: Buffer.from(EPISODE_SRT), store: true },
        { name: 'Breaking.Bad.S01E12.srt', data: Buffer.from(OTHER_EPISODE_SRT) },
      ])
      : url.pathname === '/subtitle/latin1.srt' ? LATIN1
      : zip([{ name: 'x.srt', data: Buffer.from(EPISODE_SRT) }])
    return new Response(new Uint8Array(body), { status: 200 })
  }
  return realFetch(input, init)
}) as typeof fetch

// ── A stand-in for VelaSubs ───────────────────────────────────────────
interface SubRequest { request: string; id: string; query: string }
interface Answer { request: string; text?: string; missing?: boolean }
const plugin = {
  opened: [] as string[],
  puts: new Map<string, string>(),
  dropped: [] as string[],
  clears: 0,
  listener: null as ((r: SubRequest) => void) | null,
  waiting: new Map<string, (a: Answer) => void>(),
  n: 0,
  async open() { const id = `t${++this.n}xxxxxxxxxx`; this.opened.push(id); return { id, url: `http://127.0.0.1:41234/secretsecret/sub/${id}.vtt` } },
  async answer(a: Answer) { this.waiting.get(a.request)?.(a); this.waiting.delete(a.request) },
  async put(o: { id: string; text: string }) { this.puts.set(o.id, o.text) },
  async drop(o: { ids: string[] }) { this.dropped.push(...o.ids) },
  async clear() { this.clears++ },
  async addListener(_e: 'subRequest', fn: (r: SubRequest) => void) { this.listener = fn; return { remove: async () => { this.listener = null } } },
  /** What SubtitleStore.kt does for a request it must ask about: fire the event, wait for the page's answer. */
  ask(url: string, query = ''): Promise<Answer> {
    const id = /\/sub\/([\w-]+)\.vtt$/.exec(url)?.[1] ?? 'none'
    const request = `r${++this.n}`
    return new Promise(res => { this.waiting.set(request, res); this.listener!({ request, id, query }) })
  },
}

// Vite's SSR loader hands Node built-ins and bare imports such as 'electron' straight to Node. Here they must go through
// build/nodeShims.ts to host/shims, as in the app's build (else subdl.ts would write its key with the real node:fs).
const server = await createServer({
  configFile, logLevel: 'error', appType: 'custom',
  environments: { ssr: { resolve: { builtins: [], noExternal: ['electron'] } } },
  server: { middlewareMode: true, hmr: false, ws: false },
})
try {
  const load = (p: string) => server.ssrLoadModule(p)
  const subs = await load(resolve(android, 'host/native/subs.ts'))
  subs.useVelaSubs(plugin)
  const shimProcess = await load(resolve(android, 'host/shims/process.ts'))
  // Desktop's ffmpegDir() finds nothing here, so its trackSync takes the "can't hear the file" branch.
  shimProcess.process.env.VELA_FFMPEG_DIR = '/nonexistent'
  const fs = await load(resolve(android, 'host/shims/fs.ts'))
  const remux = await load(resolve(android, 'host/replace/media/remux.ts'))
  const sync = await load(resolve(android, 'host/replace/subtitles/sync.ts'))
  const desktopSync = await load(resolve(desktopMain, 'subtitles/sync.ts'))
  const subdl = await load(resolve(desktopMain, 'subtitles/subdl.ts'))
  const { createSubtitles } = await load(resolve(android, 'host/subtitles.ts'))
  const host = createSubtitles()

  // ── sync.ts: desktop's text when the file can't be heard ─────────────
  for (const name of ['SYNC_NOTE', 'SYNC_PENDING', 'SYNC_UNSURE'] as const) same(`sync ${name}`, sync[name], desktopSync[name])
  check('sync parseCues is desktop’s', sync.parseCues === desktopSync.parseCues)
  const source = { file: 'abc|Movie.mkv', url: 'http://127.0.0.1:1/x/f/y/Movie.mkv?for=sync', plan: { duration: 7200, subtitles: [], audio: { index: 1, channels: 2 }, fps: 23.976 } }
  const view = { at: 100, ahead: 40, behind: 5 }
  const vttInput = 'WEBVTT\n\n1\n00:00:00.000 --> 00:00:00.000\nzero\n\n' + MOVIE_SRT.replace(/,/g, '.') + '\n01:02:03.4 --> 1:02:05.25 align:start\nLast <i>line</i>\nsecond\n'
  for (const [label, raw] of [['SRT', MOVIE_SRT], ['WebVTT', vttInput], ['few cues', srt(['one', 'two'])], ['no cues', 'not a subtitle'], ['BOM', '\uFEFF' + MOVIE_SRT]] as const) {
    const mine = sync.trackSync(source, 'English · SubDL 1')
    const theirs = desktopSync.trackSync(source, 'English · SubDL 1')
    const a = mine(raw, view), b = theirs(raw, view)
    same(`trackSync ${label} matches desktop`, a, b)
    same(`trackSync ${label} again`, mine(raw, { at: 3000, ahead: 0, behind: 0 }), theirs(raw, { at: 3000, ahead: 0, behind: 0 }))
    check(`trackSync ${label} not marked incomplete`, !a.includes('NOTE vela-incomplete'))
  }
  same('trackSync SRT text', sync.trackSync(source, 'x')(srt(['Hi', 'There']), view),
    'WEBVTT\n\n00:00:00.500 --> 00:00:04.250\nHi\n\n00:00:10.500 --> 00:00:14.250\nThere\n')

  // ── remux.ts: what isn't on Android yet, and what answers as desktop with nothing converted ──
  check('openRemux rejects for Phase 4', /Phase 4/.test(await rejection(remux.openRemux('f', 'u', source.plan)) ?? ''))
  same('embeddedSubtitles', await remux.embeddedSubtitles('f', 'u', { ...source.plan, subtitles: [{ index: 3, codec_type: 'subtitle' }] }), [])
  same('remuxKeyframes', remux.remuxKeyframes('http://127.0.0.1:1/s/x/index.m3u8'), undefined)
  same('remuxMadeUntil', remux.remuxMadeUntil('http://127.0.0.1:1/s/x/index.m3u8', 5), null)
  same('remuxedLines', remux.remuxedLines('f', 3), null)
  same('subtitleTracks English first, at most 12', remux.subtitleTracks({ subtitles: [
    { index: 2, tags: { language: 'fre' } }, { index: 3, tags: { language: 'eng' } }, ...Array.from({ length: 12 }, (_, i) => ({ index: 10 + i })),
  ] }).map((s: { index: number }) => s.index), [3, 2, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19])

  // ── remoteSubtitle: the address, the query, the text ─────────────────
  const views: unknown[] = []
  const retimedUrl: string = await remux.remoteSubtitle('fileA', async () => 'RAW', (raw: string, v: unknown) => { views.push(v); return `WEBVTT\n\nNOTE ${raw} ${JSON.stringify(v)}\n\nNOTE vela-incomplete\n` })
  check('remoteSubtitle address is local (Player.tsx polls it)', retimedUrl.startsWith('http://127.0.0.1:'), retimedUrl)
  check('listening before the first address', !!plugin.listener && plugin.clears === 1)
  const a1 = await plugin.ask(retimedUrl, 'at=754&ahead=31.5&behind=12.0&paused=1')
  same('retimed answer', a1.text, 'WEBVTT\n\nNOTE RAW {"at":754,"ahead":31.5,"behind":12}\n\nNOTE vela-incomplete\n')
  // Desktop's parsing of odd values: Number(x) || 0, never below 0.
  await plugin.ask(retimedUrl, 'at=-5&ahead=abc&behind=0x10')
  await plugin.ask(retimedUrl, '')
  same('query parsed as desktop', views.slice(1), [{ at: 0, ahead: 0, behind: 16 }, { at: 0, ahead: 0, behind: 0 }])
  check('a retimed track is never handed over as final', !plugin.puts.size)
  same('unknown track', await plugin.ask('http://127.0.0.1:1/s/sub/nosuch.vtt'), { request: `r${plugin.n}`, missing: true })

  let loads = 0
  let fail = true
  const flaky: string = await remux.remoteSubtitle('fileB', async () => { loads++; if (fail) throw new Error('down'); return 'WEBVTT\n\n00:01.000 --> 00:02.000\nok\n' })
  const f1 = await plugin.ask(flaky, 'at=1')
  check('failed download answers 502', f1.text === undefined && !f1.missing, f1)
  fail = false
  const f2 = await plugin.ask(flaky, 'at=4')
  await new Promise(r => setTimeout(r, 0))
  same('downloaded again on the next request', [f2.text, loads], ['WEBVTT\n\n00:01.000 --> 00:02.000\nok\n', 2])
  same('untimed track handed over as final', plugin.puts.get(/\/sub\/([\w-]+)\.vtt$/.exec(flaky)![1]), f2.text)
  await plugin.ask(flaky, 'at=9')
  same('downloaded once', loads, 2)

  remux.forgetSubtitles('fileB')
  same('forgetSubtitles drops the file’s tracks', plugin.dropped, [/\/sub\/([\w-]+)\.vtt$/.exec(flaky)![1]])
  check('dropped track is unknown', !!(await plugin.ask(flaky)).missing)
  remux.focusFile('fileZ')
  check('focusFile drops other files’ tracks', !!(await plugin.ask(retimedUrl)).missing)
  remux.closeRemux()
  check('closeRemux clears the server', plugin.clears === 2)

  // ── SubDL key, through safeStorage and the fs shim ───────────────────
  fakeSubdl = true
  same('subdl status without key', await host.subdl.status(), { connected: false })
  same('setKey refuses a bad key', await rejection(host.subdl.setKey('short')), 'That doesn’t look like a SubDL API key.')
  same('setKey refused by SubDL', await rejection(host.subdl.setKey('WrongKey_0123456789')), 'SubDL rejected this API key.')
  check('a refused key is not stored', !fs.existsSync('/vela/userData/subdl.bin'))
  same('setKey', await host.subdl.setKey(`  ${GOOD_KEY}  `), { connected: true })
  same('key stored in userData/subdl.bin', fs.existsSync('/vela/userData/subdl.bin') && fs.readFileSync('/vela/userData/subdl.bin', 'utf8'), GOOD_KEY)
  same('subdl status', await host.subdl.status(), { connected: true })

  // ── thirdParty through the host: SubDL tracks served locally, OpenSubtitles as links ──
  plugin.puts.clear()
  const movie = await host.subtitles.thirdParty({ imdbId: 'tt0903747' })
  const subdlTracks = movie.filter((t: { label: string }) => t.label.includes('SubDL'))
  same('SubDL movie labels', subdlTracks.map((t: { label: string }) => t.label), ['English · SubDL 1', 'English · SubDL 2'])
  check('SubDL tracks are local addresses', subdlTracks.every((t: { url: string; origin: string }) => t.url.startsWith('http://127.0.0.1:') && t.origin === 'third-party'))
  check('search asked for English movie subtitles', subdlHits.some(h => /\/subtitles\?.*imdb_id=tt0903747.*type=movie.*languages=EN/.test(h)), subdlHits)
  const zipped = await plugin.ask(subdlTracks[0].url, 'at=0&ahead=0.0&behind=0.0')
  same('zip unpacked (deflate through the zlib shim)', zipped.text, MOVIE_SRT)
  const latin = await plugin.ask(subdlTracks[1].url, 'at=0&ahead=0.0&behind=0.0')
  same('Windows-1252 file decoded', latin.text, '1\r\n00:00:01,000 --> 00:00:02,000\r\nCafé\r\n')

  const episode = await host.subtitles.thirdParty({ imdbId: 'tt0903747', season: 1, episode: 2 })
  const epTracks = episode.filter((t: { label: string }) => t.label.includes('SubDL'))
  same('SubDL episode labels', epTracks.map((t: { label: string }) => t.label), ['English · SubDL 1', 'English · SubDL 2 · SDH'])
  same('season pack: this episode’s file', (await plugin.ask(epTracks[0].url, 'at=0')).text, EPISODE_SRT)
  dlStatus = 500
  const broken = await host.subtitles.thirdParty({ imdbId: 'tt0903747', season: 1, episode: 2 })
  const b1 = await plugin.ask(broken.find((t: { label: string }) => t.label.includes('SubDL'))!.url, 'at=0')
  check('SubDL download failure answers 502', b1.text === undefined && !b1.missing, b1)
  dlStatus = 200
  same('bad query', await host.subtitles.thirdParty({ imdbId: 'nope' }), [])
  same('season without episode', await host.subtitles.thirdParty({ imdbId: 'tt0903747', season: 1 }), [])

  if (!offline) {
    // Live OpenSubtitles: raw https links the player fetches itself (no sync for other servers, as on desktop).
    const live = (await host.subtitles.thirdParty({ imdbId: 'tt0903747', season: 1, episode: 1 })).filter((t: { label: string }) => t.label.includes('OpenSubtitles'))
    check('live OpenSubtitles episode tracks', live.length > 0, live)
    check('OpenSubtitles tracks are https links', live.every((t: { url: string }) => /^https:\/\//.test(t.url)), live)
    check('OpenSubtitles labels', live.every((t: { label: string }, i: number) => t.label.startsWith(`English · OpenSubtitles ${i + 1}`)), live.map((t: { label: string }) => t.label))
    const shawshank = (await host.subtitles.thirdParty({ imdbId: 'tt0111161' })).filter((t: { label: string }) => t.label.includes('OpenSubtitles'))
    check('live OpenSubtitles movie tracks', shawshank.length > 0)
    if (shawshank[0]) {
      const text = await realFetch(shawshank[0].url).then(r => r.text())
      check('live OpenSubtitles file is a subtitle', text.includes('-->'), text.slice(0, 200))
    }

    if (liveKey) {
      fakeSubdl = false
      await host.subdl.clear()
      same('live SubDL key', await host.subdl.setKey(liveKey), { connected: true })
      same('live SubDL status', await host.subdl.status(), { connected: true })
      const tracks = (await host.subtitles.thirdParty({ imdbId: 'tt0903747', season: 1, episode: 1 })).filter((t: { label: string }) => t.label.includes('SubDL'))
      check('live SubDL tracks', tracks.length > 0)
      if (tracks[0]) {
        const text = (await plugin.ask(tracks[0].url, 'at=0')).text ?? ''
        check('live SubDL download unpacked', text.includes('-->'), text.slice(0, 200))
      }
      await host.subdl.clear()
    } else console.log('SubDL live: skipped (set SUBDL_API_KEY to run it)')
  } else console.log('Live checks skipped (VELA_OFFLINE=1)')

  await host.subdl.clear()
  check('clear removes the key', !fs.existsSync('/vela/userData/subdl.bin'))
  same('status after clear', await subdl.subdlStatus(), { connected: false })
} finally {
  await server.close()
}

// ── A production build ────────────────────────────────────────────────
const work = mkdtempSync(join(tmpdir(), 'vela-subs-'))
try {
  const entry = join(work, 'entry.ts')
  writeFileSync(entry, `export { createSubtitles } from ${JSON.stringify(resolve(android, 'host/subtitles.ts').replace(/\\/g, '/'))}\n`)
  try {
    await build({ configFile, logLevel: 'error', build: { outDir: join(work, 'out'), emptyOutDir: true, write: true, rolldownOptions: { input: entry, preserveEntrySignatures: 'strict' } } })
    passes++
  } catch (e) {
    check('build of host/subtitles.ts', false, (e as Error).message)
  }
} finally {
  rmSync(work, { recursive: true, force: true })
}

console.log(`${passes} passed, ${failures} failed`)
process.exit(failures ? 1 : 0)
