// npm run test:streams: resolveStreams, anime.* and skip.* from host/streams.ts against the live services, checked two ways.
//
// 1. The desktop's own expectations. The live cases in desktop/scripts/intro-skip-test.ts (SkipDB, TheIntroDB, Kitsu,
//    AniSkip, AniKoto) run again on the Android stack, with the same inputs and the same assertions.
// 2. The same answers as desktop. Every call runs twice: once through the Android host, loaded by Vite with the app's
//    own config (vite.config.ts, so build/nodeShims.ts swaps in nativeFetch, the Buffer shim and host/shims/crypto.ts),
//    and once through the untouched desktop modules on plain Node (real node:crypto, Buffer and fetch), as Electron's
//    main process runs them. The two results must match, apart from the parts that change on every request (signed
//    tokens and expiry times in stream URLs).
//
// It also checks how requests leave: each one the desktop modules make on the Android stack must go through
// nativeFetch (VelaHttp on the device, the only path that can send Referer, Origin and User-Agent), and the scraping
// requests must carry the Referer and User-Agent the desktop code sets. Off the device nativeFetch falls back to
// Node's fetch, so the test sees the real sites' answers.
//
// A live service that is down or blocks shows up as a failure that names it; it is not skipped.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build, createServer, type ViteDevServer } from 'vite'
import type { AnimeIdentity } from '../../desktop/src/shared/introSkip'
import type { AnimeDetails, ResolvedStream, SkipSegment } from '../../desktop/src/shared/types'

const android = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const desktop = resolve(android, '../desktop')

// ── Recording every request ───────────────────────────────────────────
interface Sent { phase: Phase; url: string; headers: Record<string, string>; viaNative: boolean }
type Phase = 'android' | 'desktop'
let phase: Phase = 'android'
const sent: Sent[] = []
const realFetch = globalThis.fetch
globalThis.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
  const headers: Record<string, string> = {}
  new Headers(init?.headers).forEach((v, k) => { headers[k] = v })
  // nativeFetch calls the platform fetch synchronously, so it is on the stack when the request leaves.
  const stack = new Error().stack ?? ''
  const viaNative = /host[\\/]native[\\/]http\.ts/.test(stack) || /\bnativeFetch\b/.test(stack)
  sent.push({ phase, url, headers, viaNative })
  return realFetch(input, init)
}

// ── Test runner ───────────────────────────────────────────────────────
let passed = 0
let failed = 0
async function test(name: string, fn: () => void | Promise<void>) {
  try { await fn(); passed++; console.log('  ok  ', name) } catch (e) {
    failed++
    console.log('  FAIL', name, '\n       ', ((e as Error).message ?? String(e)).split('\n').slice(0, 12).join('\n        '))
  }
}

/** Android's and desktop's answers to one call, or the error each threw (compared as text). */
async function both<T>(onAndroid: () => Promise<T>, onDesktop: () => Promise<T>): Promise<{ a: T | string; d: T | string }> {
  const settle = (p: () => Promise<T>) => p().catch((e: Error) => `threw: ${e?.message ?? e}`)
  phase = 'android'
  const a = await settle(onAndroid)
  phase = 'desktop'
  const d = await settle(onDesktop)
  phase = 'android'
  return { a, d }
}

/** Stream URLs carry a signature or expiry that differs on every request; everything else must match. */
function stable(value: unknown): unknown {
  // Stream ids embed the URL too ("Sub|https://…"), so this works on any string holding one.
  return JSON.parse(JSON.stringify(value), (_k, v) => typeof v === 'string'
    ? v.replace(/([?&](?:token|expires|e|t|s|sig|signature)=)[^&#\s"]*/g, '$1*')
      // VixSrc signs the path of its playlists too.
      .replace(/(https?:\/\/[^\s"]*?)\/[A-Za-z0-9_-]{40,}(?=\/|\?|$)/g, '$1/*')
    : v)
}

const isArr = (x: unknown): x is unknown[] => Array.isArray(x)

function streamShape(s: ResolvedStream) {
  assert.equal(typeof s.id, 'string')
  assert.equal(typeof s.name, 'string')
  assert.match(s.url, /^https?:\/\//)
  assert.equal(typeof s.requestHeaders, 'object')
  assert.ok(Array.isArray(s.subtitles))
}

// ── Two module graphs ────────────────────────────────────────────────
async function server(options: Parameters<typeof createServer>[0]): Promise<ViteDevServer> {
  // No dependency scan: it would crawl the renderer's entry, which this test never loads.
  return createServer({ logLevel: 'error', appType: 'custom', server: { middlewareMode: true, hmr: false, ws: false }, optimizeDeps: { noDiscovery: true, entries: [] }, ...options })
}
// The Android build: the app's config, with build/nodeShims.ts.
const androidVite = await server({ configFile: resolve(android, 'vite.config.ts') })
// Desktop's main process: the same files with nothing swapped, Node built-ins and globals as they are.
const desktopVite = await server({ configFile: false, root: desktop, resolve: { alias: { '@shared': resolve(desktop, 'src/shared') } } })

try {
  // The production build of this host file, with build/nodeShims.ts's check: nothing Node-only may reach it.
  await test('host/streams.ts builds for the WebView with no Node built-in or Electron left in it', async () => {
    const work = mkdtempSync(join(tmpdir(), 'vela-streams-'))
    try {
      await build({
        configFile: resolve(android, 'vite.config.ts'),
        logLevel: 'error',
        build: { outDir: join(work, 'out'), emptyOutDir: true, write: true, rolldownOptions: { input: resolve(android, 'host/streams.ts'), preserveEntrySignatures: 'strict' } },
      })
    } finally { rmSync(work, { recursive: true, force: true }) }
  })
  const { createStreams } = await androidVite.ssrLoadModule(resolve(android, 'host/streams.ts'))
  const host = createStreams() as Pick<import('../host/index').AndroidHost, 'resolveStreams' | 'anime' | 'skip'>
  const aSkip = await androidVite.ssrLoadModule(resolve(desktop, 'src/main/skip.ts'))
  const aKai = await androidVite.ssrLoadModule(resolve(desktop, 'src/main/resolvers/animekai.ts'))
  const dSkip = await desktopVite.ssrLoadModule(resolve(desktop, 'src/main/skip.ts'))
  const dKai = await desktopVite.ssrLoadModule(resolve(desktop, 'src/main/resolvers/animekai.ts'))
  const dStreams = await desktopVite.ssrLoadModule(resolve(desktop, 'src/main/resolvers/streams.ts'))

  // The module the host imports is the one build/nodeShims.ts rewrote: prove the rewrite is in place.
  await test('Android graph: desktop modules get nativeFetch, Node graph keeps Node fetch', async () => {
    const mod = androidVite.moduleGraph.getModuleById(resolve(desktop, 'src/main/skip.ts').replace(/\\/g, '/'))
    const code = mod?.ssrTransformResult?.code ?? ''
    assert.ok(/nativeFetch/.test(code), 'skip.ts on the Android graph does not import nativeFetch')
    const dmod = desktopVite.moduleGraph.getModuleById(resolve(desktop, 'src/main/skip.ts').replace(/\\/g, '/'))
    assert.ok(!/nativeFetch/.test(dmod?.ssrTransformResult?.code ?? ''), 'the desktop graph picked up a shim')
  })

  console.log('SkipDB / TheIntroDB / AniSkip on the Android stack (desktop/scripts/intro-skip-test.ts cases)')
  await test('SkipDB: Breaking Bad S1E1 has approved segments', async () => {
    const segments: SkipSegment[] = await aSkip.skipDb('tt0903747', 1, 1, 3500)
    assert.ok(segments.some(s => s.kind === 'intro' && s.source === 'skipdb'), JSON.stringify(segments))
  })
  await test('SkipDB: Prison Break S1E2 preserves the shifted recap and outro', async () => {
    const segments: SkipSegment[] = await aSkip.skipDb('tt0455275', 1, 2, 2700)
    assert.ok(segments.some(s => s.kind === 'recap' && s.start === 0), JSON.stringify(segments))
    assert.ok(segments.some(s => s.kind === 'outro' && s.end === 2700), JSON.stringify(segments))
  })
  // SkipDB's title search (skipdb.tv/api/titles/search) is a separate service from its segment API; name it when down.
  const titleSearch = await realFetch('https://skipdb.tv/api/titles/search?q=Prison%20Break', { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(10_000) })
    .then(r => r.status === 200 ? '' : `skipdb.tv/api/titles/search is answering HTTP ${r.status} (service down; desktop gets the same null)`)
    .catch(e => `skipdb.tv/api/titles/search unreachable: ${(e as Error).message}`)
  await test('SkipDB: Prison Break title resolves without an IMDb API (through host.skip.tv)', async () => {
    const id = await aSkip.skipDbTitleId(['Prison Break'], '2005', 'series')
    const { d } = await both(async () => id, () => dSkip.skipDbTitleId(['Prison Break'], '2005', 'series'))
    assert.equal(id, d, 'Android and desktop disagree')
    assert.equal(id, 'tt0455275', titleSearch || undefined)
    const segments = await host.skip.tv('2288', '', 1, 2, 2600, 'Prison Break', '2005')
    assert.ok(segments.some(s => s.kind === 'recap' && s.source === 'skipdb'), JSON.stringify(segments))
    assert.ok(segments.some(s => s.kind === 'intro' && s.source === 'skipdb'), JSON.stringify(segments))
    const outro = segments.find(s => s.kind === 'outro' && s.source === 'skipdb')
    assert.ok(outro && Math.abs(outro.end - 2600) < 1, JSON.stringify(segments))
  })
  await test('SkipDB: exact anime title and year resolve to covered IMDb series', async () => {
    const jjkId = { titles: ['Jujutsu Kaisen'], type: 'tv', aired: '2020-10-03', episodes: 24 }
    const { a: id, d } = await both(() => aSkip.skipDbAnimeId(jjkId), () => dSkip.skipDbAnimeId(jjkId))
    assert.equal(id, d, 'Android and desktop disagree')
    assert.equal(id, 'tt12343534', titleSearch || undefined)
    assert.ok((await aSkip.skipDb(id, 1, 2, 1450) as SkipSegment[]).some(s => s.kind === 'intro'))
  })
  await test('TV lookup falls back to TheIntroDB when SkipDB has no usable ID (through host.skip.tv)', async () => {
    const segments = await host.skip.tv('1396', '', 1, 1, 3500)
    assert.ok(segments.some(s => s.kind === 'intro' && s.source === 'theintrodb'), JSON.stringify(segments))
  })
  await test('TheIntroDB: One Piece in TMDB numbering (S22E1100) resolves', async () => {
    const s: SkipSegment[] = await aSkip.introDbTv('37854', 22, 1100, 1400)
    assert.ok(s.some(x => x.kind === 'intro'), JSON.stringify(s))
  })
  await test('TheIntroDB: missing episode and invalid id → no timestamps (no throw)', async () => {
    assert.deepEqual(await aSkip.introDbTv('1396', 9, 1, 0), [])
    assert.deepEqual(await aSkip.introDbTv('abc', 1, 1, 0), [])
  })
  await test('AniSkip: unverifiable identity → no timestamps', async () => {
    assert.deepEqual(await aSkip.aniSkip({ titles: ['Definitely Not A Real Show 9000'], type: 'tv', aired: '2020-01-01', episodes: 12 }, '1', 1400), [])
  })

  console.log('skip.* arguments, as the IPC handlers take them')
  await test('skip.anime: a malformed identity answers [] without a request', async () => {
    const before = sent.length
    for (const bad of [null, undefined, 'x', 5, {}, { titles: 'Naruto', type: 'tv' }, { titles: ['Naruto'] }, { titles: ['Naruto'], type: 3 }]) {
      assert.deepEqual(await host.skip.anime(bad as never, '1', 1400), [])
    }
    assert.equal(sent.length, before)
  })
  await test('skip.tv / skip.movie: loose arguments are coerced as the handler does', async () => {
    // Numbers as strings and a missing duration, as a careless caller might send them over IPC.
    const loose = await host.skip.tv(1396 as never, '' as never, '1' as never, '1' as never, undefined as never)
    const strict = await host.skip.tv('1396', '', 1, 1, 0)
    assert.deepEqual(loose, strict)
    assert.deepEqual(await host.skip.movie('not-an-id', NaN), [])
  })
  await test('skip.tv: same answer as desktop (Prison Break S1E2, Breaking Bad S1E1)', async () => {
    for (const args of [['2288', '', 1, 2, 2600, 'Prison Break', '2005'], ['1396', 'tt0903747', 1, 1, 3500, 'Breaking Bad', '2008']] as const) {
      const { a, d } = await both(() => host.skip.tv(...args), () => dSkip.tvSkip(...args))
      assert.deepEqual(a, d)
      assert.ok(isArr(a) && a.length > 0, `no segments for ${args[5]}`)
    }
  })
  await test('skip.movie: same answer as desktop (Fight Club by id, and by title)', async () => {
    const { a, d } = await both(() => host.skip.movie('tt0137523', 8340, 'Fight Club', '1999'), () => dSkip.movieSkip('tt0137523', 8340, 'Fight Club', '1999'))
    assert.deepEqual(a, d)
    assert.ok(isArr(a))
  })

  console.log('Anime catalogue (AniKoto and AnimeKai, the two default servers)')
  const paths = ['/most-viewed?page=1', '/filter?sort=latest-updated&page=1', '/filter?sort=score&page=1', '/filter?sort=latest-added&page=1']
  for (const base of ['https://anikototv.to', 'https://animekaitv.to']) {
    await test(`${base}: the Anime page's four lists match desktop`, async () => {
      for (const p of paths) {
        const { a, d } = await both(() => host.anime.list(base, p), () => dKai.list(base, p))
        assert.ok(isArr(a), `${p}: ${String(a)}`)
        assert.ok(a.length > 0, `${p}: empty list`)
        for (const s of a) {
          assert.equal(typeof s.slug, 'string'); assert.equal(typeof s.title, 'string'); assert.equal(typeof s.posterURL, 'string')
        }
        assert.deepEqual(a, d, `${p} differs from desktop`)
      }
    })
    await test(`${base}: search and findSlug match desktop`, async () => {
      const s = await both(() => host.anime.search(base, 'jujutsu kaisen'), () => dKai.search(base, 'jujutsu kaisen'))
      assert.ok(isArr(s.a) && s.a.length > 0, String(s.a))
      assert.deepEqual(s.a, s.d)
      const f = await both(() => host.anime.findSlug(base, 'Jujutsu Kaisen'), () => dKai.findSlug(base, 'Jujutsu Kaisen'))
      assert.equal(f.a, f.d)
      assert.equal(typeof f.a, 'string')
    })
  }

  const JJK = 'jujutsu-kaisen-tv-8ssye'
  let jjk: AnimeDetails | null = null
  await test('AniKoto details: same as desktop, identity parsed (type tv, aired 2020-10-03)', async () => {
    const { a, d } = await both(() => host.anime.details('https://anikototv.to', JJK), () => dKai.details('https://anikototv.to', JJK))
    assert.ok(typeof a === 'object', String(a))
    assert.deepEqual(a, d)
    jjk = a as AnimeDetails
    assert.ok(jjk.identity, 'identity parsed')
    assert.equal(jjk.identity!.type, 'tv')
    assert.equal(jjk.identity!.aired, '2020-10-03')
    assert.ok(jjk.episodes.length >= 24, `${jjk.episodes.length} episodes`)
  })
  await test('anime.details: an unknown slug rejects with the desktop message', async () => {
    const { a, d } = await both(() => host.anime.details('https://anikototv.to', 'definitely-not-a-show-9000'), () => dKai.details('https://anikototv.to', 'definitely-not-a-show-9000'))
    assert.equal(typeof a, 'string', 'expected a rejection')
    assert.equal(a, d)
  })
  await test('AniKoto page identity → MAL 40748 → AniSkip opening for E2 (Android stack)', async () => {
    assert.ok(jjk?.identity)
    const s: SkipSegment[] = await aSkip.aniSkip(jjk!.identity!, '2', 1420)
    assert.ok(s.some(x => x.kind === 'intro' && Math.abs(x.start - 345) < 5), JSON.stringify(s))
  })
  await test('skip.anime (the handler copied from main/index.ts): JJK E2 has an opening and matches the desktop pieces', async () => {
    assert.ok(jjk?.identity)
    const identity = jjk!.identity! as AnimeIdentity
    const segments = await host.skip.anime(identity, '2', 1420)
    assert.ok(segments.some(s => s.kind === 'intro'), JSON.stringify(segments))
    // The handler's steps, run on the desktop graph: SkipDB id first, then SkipDB, then AniSkip, merged.
    phase = 'desktop'
    const { mergeSegmentSources } = await desktopVite.ssrLoadModule(resolve(desktop, 'src/shared/introSkip.ts'))
    const id = await dSkip.skipDbAnimeId(identity) ?? await dSkip.tmdbAnimeId(identity, 'ce5e1892fe2fdf9006a6b4dfabe1fea4') ?? ''
    const primary: SkipSegment[] = await dSkip.skipDb(id, 1, 2, 1420)
    const want = primary.some(s => s.kind === 'intro') && primary.some(s => s.kind === 'outro')
      ? primary : mergeSegmentSources(1420, primary, await dSkip.aniSkip(identity, '2', 1420))
    phase = 'android'
    assert.deepEqual(segments, want)
  })
  await test('skip.anime: a title neither SkipDB nor AniSkip knows → []', async () => {
    assert.deepEqual(await host.skip.anime({ titles: ['Definitely Not A Real Show 9000'], type: 'tv', aired: '2020-01-01', episodes: 12 }, '1', 1400), [])
  })

  console.log('Anime streams (MegaPlay / VidTube: AES-CBC and the CDN signature on the crypto shim)')
  await test('AniKoto streams for JJK E2: Sub and Dub sources, same as desktop apart from the token', async () => {
    assert.ok(jjk)
    const ids = jjk!.episodes[1].ids
    const { a, d } = await both(() => host.anime.streams('https://anikototv.to', ids), () => dKai.streams('https://anikototv.to', ids))
    assert.ok(isArr(a), String(a))
    assert.ok(a.length > 0)
    a.forEach(streamShape)
    for (const s of a) {
      assert.ok(s.audio === 'Sub' || s.audio === 'Dub')
      assert.ok(s.requestHeaders.Referer, `${s.name} has no Referer`)
    }
    assert.deepEqual(stable(a), stable(d))
    const withIntro = a.filter(s => s.segments?.some(x => x.kind === 'intro'))
    console.log('        ', `${a.length} streams: ${[...new Set(a.map(s => s.name))].join(', ')}; ${withIntro.length} carry an intro`)
    // The CDN signature: token=b64url("<expiry>|<id>/<id>").b64url(HMAC) where the URL has the two ids.
    const signed = a.filter(s => /[?&]token=/.test(s.url))
    for (const s of signed) {
      const token = new URL(s.url).searchParams.get('token')!
      const [msg] = token.split('.')
      assert.match(Buffer.from(msg, 'base64url').toString(), /^\d+\|[0-9a-f]{32}\/[0-9a-f]{32}$/)
    }
  })
  await test('anime.streams: unknown episode ids reject with the desktop message', async () => {
    const { a, d } = await both(() => host.anime.streams('https://anikototv.to', '0'), () => dKai.streams('https://anikototv.to', '0'))
    assert.equal(typeof a, 'string', 'expected a rejection')
    assert.equal(a, d)
  })

  console.log('resolveStreams')
  await test('direct playlist, bad URL and an unsupported page answer as desktop without guessing', async () => {
    assert.deepEqual(await host.resolveStreams('https://cdn.example.com/show/master.m3u8?x=1'), [
      { id: 'https://cdn.example.com/show/master.m3u8?x=1', name: 'Direct stream', url: 'https://cdn.example.com/show/master.m3u8?x=1', requestHeaders: {}, subtitles: [] }
    ])
    assert.deepEqual(await host.resolveStreams('not a url'), [])
    const { a, d } = await both(() => host.resolveStreams('https://example.com/'), () => dStreams.resolveStreams('https://example.com/'))
    assert.deepEqual(a, d)
    assert.deepEqual(a, [])
  })
  for (const page of ['https://vixsrc.to/movie/550', 'https://vixsrc.to/tv/1396/1/1']) {
    await test(`VixSrc ${page}: playlists with the mobile UA, same as desktop apart from the signature`, async () => {
      const { a, d } = await both(() => host.resolveStreams(page), () => dStreams.resolveStreams(page))
      assert.ok(isArr(a), String(a))
      assert.ok(a.length > 0, 'no streams (VixSrc answered, but the embed had no playlist)')
      a.forEach(streamShape)
      assert.ok(a.every(s => /iPhone/.test(s.requestHeaders['User-Agent'] ?? '')))
      assert.deepEqual(stable(a), stable(d))
      console.log('        ', a.map(s => `${s.name} ${new URL(s.url).host}`).join(', '))
    })
  }

  console.log('How the requests left')
  await test('every request the desktop modules made on the Android stack went through nativeFetch', () => {
    const bypass = sent.filter(s => s.phase === 'android' && !s.viaNative)
    assert.ok(sent.filter(s => s.phase === 'android').length > 20, 'too few requests recorded')
    assert.deepEqual(bypass.map(s => s.url), [])
    // The detector itself: desktop's run on plain Node never passes through nativeFetch.
    assert.ok(sent.some(s => s.phase === 'desktop') && sent.filter(s => s.phase === 'desktop').every(s => !s.viaNative), 'the nativeFetch detector sees it everywhere')
  })
  await test('scraping requests carry the headers the desktop code sets (Referer, User-Agent, X-Requested-With)', () => {
    const mine = sent.filter(s => s.phase === 'android')
    const kai = mine.filter(s => /anikototv\.to|animekaitv\.to/.test(s.url))
    assert.ok(kai.length > 0)
    for (const s of kai) {
      assert.match(s.headers['user-agent'] ?? '', /Chrome\/135/, s.url)
      assert.match(s.headers.referer ?? '', /^https:\/\/(anikototv|animekaitv)\.to\//, s.url)
    }
    const ajax = kai.filter(s => s.url.includes('/ajax/'))
    assert.ok(ajax.length > 0 && ajax.every(s => s.headers['x-requested-with'] === 'XMLHttpRequest'))
    const vix = mine.filter(s => /vixsrc\.to/.test(s.url))
    assert.ok(vix.length > 0 && vix.every(s => /iPhone/.test(s.headers['user-agent'] ?? '') && s.headers.referer?.startsWith('https://vixsrc.to/')))
    const skip = mine.filter(s => /skipdb\.tv|theintrodb\.org|aniskip\.com|kitsu\.io/.test(s.url))
    assert.ok(skip.length > 0 && skip.every(s => (s.headers['user-agent'] ?? '').startsWith('Vela (')))
    // Same requests, same headers, as desktop's run of the same calls.
    const key = (s: Sent) => `${new URL(s.url).host} ${JSON.stringify(Object.entries(s.headers).sort())}`
    const desk = new Set(sent.filter(s => s.phase === 'desktop').map(key))
    const onlyAndroid = [...new Set(kai.concat(vix).map(key))].filter(k => !desk.has(k))
    assert.deepEqual(onlyAndroid, [], 'header sets Android sent that desktop never did')
  })
} finally {
  await androidVite.close()
  await desktopVite.close()
}

console.log(`\n${passed} passed${failed ? `, ${failed} FAILED` : ''}`)
process.exit(failed ? 1 : 0)
