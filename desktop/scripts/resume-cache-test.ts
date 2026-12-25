// npm run test:resume - the resume cache (src/shared/resumeHls.ts, src/main/resumeCache): the playlist rewriting, and
// the whole record / replay / hand-over path against a fake HLS host.
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { attribute, looksLikeHls, ownerOf, parsePlaylist, reduceMaster, segmentAt } from '../src/shared/resumeHls'
import { ResumeCacheService } from '../src/main/resumeCache/service'
import { ResumeStore, MAX_AGE_MS } from '../src/main/resumeCache/store'
import { chooseRun, loadRemux, restoreRemuxFiles, sameCut, saveRemux, type SavedCut, type SavedPlan } from '../src/main/resumeCache/remuxStore'
import { writeFileSync } from 'node:fs'

let passed = 0
const tests: { name: string; fn: () => Promise<void> | void }[] = []
const test = (name: string, fn: () => Promise<void> | void) => { tests.push({ name, fn }) }

// ── A fake HLS host ────────────────────────────────────────────────
interface Host { server: Server; base: string; hits: string[]; tokens: Set<string>; segments: number; segmentLength: number; live: boolean; close(): void }
async function startHost(tokens: string[], opts: { segments?: number; segmentLength?: number; live?: boolean } = {}): Promise<Host> {
  const host: Host = { server: null as unknown as Server, base: '', hits: [], tokens: new Set(tokens), segments: opts.segments ?? 6, segmentLength: opts.segmentLength ?? 4, live: !!opts.live, close() { server.close() } }
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x')
    host.hits.push(url.pathname)
    // A host that wants a Referer, a User-Agent, and a valid token.
    if (req.headers.referer !== 'https://example.test/' || !req.headers['user-agent'] || !host.tokens.has(url.searchParams.get('t') ?? '')) { res.writeHead(403).end(); return }
    const t = url.searchParams.get('t')
    const list = (prefix: string) => {
      const lines = ['#EXTM3U', '#EXT-X-VERSION:3', `#EXT-X-TARGETDURATION:${host.segmentLength}`, '#EXT-X-MEDIA-SEQUENCE:0']
      for (let i = 0; i < host.segments; i++) lines.push(`#EXTINF:${host.segmentLength}.000,`, `/${prefix}/${i}.${prefix.startsWith('a/') ? 'aac' : 'ts'}?t=${t}`)
      if (!host.live) lines.push('#EXT-X-ENDLIST')
      return lines.join('\n') + '\n'
    }
    if (url.pathname === '/master.m3u8') {
      res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' }).end([
        '#EXTM3U',
        `#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="English",DEFAULT=YES,URI="a/en.m3u8?t=${t}"`,
        `#EXT-X-STREAM-INF:BANDWIDTH=5000000,AVERAGE-BANDWIDTH=4000000,RESOLUTION=1920x1080,AUDIO="aud"`, `v/1080.m3u8?t=${t}`,
        `#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=1280x720,AUDIO="aud"`, `v/720.m3u8?t=${t}`, ''
      ].join('\n'))
    } else if (url.pathname === '/v/1080.m3u8') res.writeHead(200).end(list('s/1080'))
    else if (url.pathname === '/v/720.m3u8') res.writeHead(200).end(list('s/720'))
    else if (url.pathname === '/a/en.m3u8') res.writeHead(200).end(list('a/en'))
    else if (/^\/(s\/\d+|a\/en)\/\d+\.(ts|aac)$/.test(url.pathname)) {
      const n = Number(/(\d+)\.(ts|aac)$/.exec(url.pathname)![1])
      res.writeHead(200, { 'Content-Type': url.pathname.endsWith('.aac') ? 'audio/aac' : 'video/mp2t' }).end(Buffer.alloc(500 + n, url.pathname.startsWith('/s/1080') ? 1 : 2))
    } else res.writeHead(404).end()
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()))
  host.server = server
  host.base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  return host
}

const headers = { Referer: 'https://example.test/' }
const get = async (url: string) => { const r = await fetch(url); return { status: r.status, type: r.headers.get('content-type'), body: Buffer.from(await r.arrayBuffer()) } }
const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))
const dirs: string[] = []
const newStore = (now?: () => number) => { const d = mkdtempSync(join(tmpdir(), 'vela-resume-')); dirs.push(d); return new ResumeStore(d, now) }
const newService = (store: ResumeStore) => new ResumeCacheService(store, 'Test UA', m => { if (process.env.RESUME_DEBUG) console.log('      [cache]', m) }, undefined, true)
const folderFiles = (store: ResumeStore, key: string) => { const e = store.entry(key); return e ? readdirSync(store.folder(e)).sort() : [] }

// ── Playlist rewriting ─────────────────────────────────────────────
test('a master is rewritten to local names, and attributes are matched whole', () => {
  const text = [
    '#EXTM3U', '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",URI="https://cdn.test/audio/en.m3u8?x=1"',
    '#EXT-X-STREAM-INF:AVERAGE-BANDWIDTH=4000000,BANDWIDTH=5000000,RESOLUTION=1920x1080', 'https://cdn.test/v/1080.m3u8',
    '#EXT-X-I-FRAME-STREAM-INF:BANDWIDTH=1,URI="https://cdn.test/iframe.m3u8"',
    '#EXT-X-STREAM-INF:BANDWIDTH=2000000', '720.m3u8'
  ].join('\n')
  const p = parsePlaylist(text, 'https://cdn.test/path/master.m3u8', 'm.m3u8')
  assert.equal(p.isMaster, true)
  assert.deepEqual(p.refs.map(r => [r.name, r.url]), [
    ['r0.m3u8', 'https://cdn.test/audio/en.m3u8?x=1'], ['v0.m3u8', 'https://cdn.test/v/1080.m3u8'], ['v1.m3u8', 'https://cdn.test/path/720.m3u8']
  ])
  assert.ok(p.text.includes('URI="r0.m3u8"') && !p.text.includes('cdn.test') && !p.text.includes('I-FRAME'))
  assert.equal(p.variantInfo['v0.m3u8'], '5000000|1920x1080')
  assert.equal(attribute('BANDWIDTH', '#EXT-X-STREAM-INF:AVERAGE-BANDWIDTH=4,BANDWIDTH=5'), '5')
})
test('a media playlist gets segment, key and init-segment names that do not depend on the address', () => {
  const text = ['#EXTM3U', '#EXT-X-KEY:METHOD=AES-128,URI="https://k.test/key?id=9",IV=0x1', '#EXT-X-MAP:URI="init.mp4?s=1"',
    '#EXTINF:4.0,', 'seg-a.m4s?sig=abc', '#EXTINF:3.5,', 'seg-b.m4s?sig=def', '#EXT-X-ENDLIST'].join('\n')
  const a = parsePlaylist(text, 'https://cdn.test/v/1.m3u8?t=1', 'v1.m3u8')
  const b = parsePlaylist(text.replaceAll('sig=', 'sig=other'), 'https://other.test/x/1.m3u8?t=2', 'v1.m3u8')
  assert.equal(a.text, b.text)
  assert.deepEqual(a.refs.map(r => r.name), ['v1-key0.key', 'v1-map0.mp4', 'v1-s0.m4s', 'v1-s1.m4s'])
  assert.deepEqual(a.durations, [4, 3.5])
  assert.equal(a.isComplete, true)
  assert.ok(a.text.includes('IV=0x1'))
})
test('what the cache cannot hold is refused, not half-handled', () => {
  const media = (extra: string) => ['#EXTM3U', extra, '#EXTINF:4,', 'a.ts', '#EXT-X-ENDLIST'].join('\n')
  for (const bad of ['#EXT-X-BYTERANGE:100@0', '#EXT-X-PART-INF:PART-TARGET=1', '#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://x"']) {
    assert.ok(parsePlaylist(media(bad), 'https://c.test/p.m3u8', 'm.m3u8').unsupported, bad)
  }
  assert.ok(parsePlaylist('<html>', 'https://c.test/p.m3u8', 'm.m3u8').unsupported)
  assert.equal(parsePlaylist(['#EXTM3U', '#EXTINF:4,', 'a.ts'].join('\n'), 'https://c.test/p.m3u8', 'm.m3u8').isComplete, false)
})
test('the master is cut down to the quality that was watched', () => {
  const master = parsePlaylist([
    '#EXTM3U', '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",URI="a.m3u8"', '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="s",URI="s.m3u8"',
    '#EXT-X-STREAM-INF:BANDWIDTH=5,AUDIO="a",SUBTITLES="s"', 'hi.m3u8', '#EXT-X-STREAM-INF:BANDWIDTH=2,AUDIO="a",SUBTITLES="s"', 'lo.m3u8'
  ].join('\n'), 'https://c.test/m.m3u8', 'm.m3u8')
  const cut = reduceMaster(master.text, 'v1.m3u8', n => n !== 'r1.m3u8')
  assert.ok(cut.includes('v1.m3u8') && !cut.includes('v0.m3u8') && cut.includes('r0.m3u8') && !cut.includes('r1.m3u8'))
  assert.ok(!cut.includes('SUBTITLES='), 'a group with no members left is not named')
})
test('names, owners, positions and addresses', () => {
  assert.equal(ownerOf('v0-s12.ts'), 'v0.m3u8')
  assert.equal(ownerOf('m-s3.ts'), 'm.m3u8')
  assert.equal(ownerOf('r1.m3u8'), 'm.m3u8')
  assert.equal(segmentAt(9, [4, 4, 4, 4]), 2)
  assert.equal(segmentAt(99, [4, 4, 4, 4]), 3)
  assert.ok(looksLikeHls('https://x.test/a/master.m3u8?t=1') && looksLikeHls('https://vixsrc.to/playlist/123?token=1'))
  assert.ok(!looksLikeHls('https://x.test/a.mp4') && !looksLikeHls('http://127.0.0.1:5/a.m3u8') && !looksLikeHls('ftp://x/a.m3u8'))
})

// ── The store ──────────────────────────────────────────────────────
test('an entry unused for three days is deleted, one used since is not', () => {
  let now = 1_000_000
  const store = newStore(() => now)
  store.open('movie:1', 'hls', 5); store.open('movie:2', 'hls', 5)
  now += MAX_AGE_MS - 1000
  store.open('movie:2', 'hls', 6) // watched again
  now += 2000
  assert.equal(store.entry('movie:1'), null)
  assert.ok(store.entry('movie:2'))
  store.purge()
  assert.equal(store.size, 1)
})
test('removing a show removes every episode saved for it, and only that show', () => {
  const store = newStore()
  for (const k of ['tv:10:1:1', 'tv:10:1:2', 'tv:100:1:1', 'movie:10']) store.open(k, 'hls', 1)
  store.removePrefix('tv:10:')
  assert.deepEqual(['tv:10:1:1', 'tv:10:1:2', 'tv:100:1:1', 'movie:10'].map(k => !!store.entry(k)), [false, false, true, true])
  store.removeAll()
  assert.equal(store.size, 0)
})
test('the same episode saved through another kind of server replaces the old entry', () => {
  const store = newStore()
  const e = store.open('movie:1', 'hls', 1)
  assert.ok(existsSync(store.folder(e)))
  const r = store.open('movie:1', 'remux', 1)
  assert.equal(store.entry('movie:1')?.kind, 'remux')
  assert.equal(readdirSync(store.folder(r)).length, 0)
})

// ── Record, replay and hand over ───────────────────────────────────
const master = (h: Host, token: string) => `${h.base}/master.m3u8?t=${token}`

test('what plays is kept, and what the viewer has passed is not', async () => {
  const host = await startHost(['A'])
  const store = newStore(); const service = newService(store)
  const s = await service.begin('tv:7:1:3', master(host, 'A'), headers, 0)
  assert.ok(s)
  const m = await get(s!.url)
  assert.equal(m.status, 200)
  const text = m.body.toString()
  assert.ok(!text.includes('127.0.0.1:' + new URL(host.base).port), 'no host address reaches the player')
  const base = s!.url.slice(0, s!.url.lastIndexOf('/') + 1)
  assert.equal((await get(base + 'v0.m3u8')).status, 200)
  assert.equal((await get(base + 'r0.m3u8')).status, 200)
  for (let i = 0; i < 5; i++) { const seg = await get(base + `v0-s${i}.ts`); assert.equal(seg.status, 200); assert.equal(seg.body.length, 500 + i); assert.equal(seg.type, 'video/mp2t') }
  for (let i = 0; i < 5; i++) assert.equal((await get(base + `r0-s${i}.aac`)).status, 200)
  assert.equal((await get(base + 'v0-s0.ts')).status, 200)
  service.note(s!.id, 9)
  service.finish(s!.id, 9, 24)
  const files = folderFiles(store, 'tv:7:1:3')
  for (const kept of ['v0-s2.ts', 'v0-s3.ts', 'v0-s4.ts', 'r0-s2.aac', 'm.m3u8', 'v0.m3u8']) assert.ok(files.includes(kept), `keeps ${kept}`)
  for (const gone of ['v0-s0.ts', 'v0-s1.ts', 'r0-s0.aac', 'r0-s1.aac']) assert.ok(!files.includes(gone), `drops ${gone}`)
  assert.equal(store.entry('tv:7:1:3')?.position, 9)
  service.close(); host.close()
})

test('played again, it starts from disk before the stream is found, then the stream takes over', async () => {
  const host = await startHost(['A'])
  const store = newStore(); const service = newService(store)
  const first = (await service.begin('movie:5', master(host, 'A'), headers, 0))!
  const base1 = first.url.slice(0, first.url.lastIndexOf('/') + 1)
  await get(first.url); await get(base1 + 'v0.m3u8'); await get(base1 + 'r0.m3u8')
  for (let i = 0; i < 4; i++) { await get(base1 + `v0-s${i}.ts`); await get(base1 + `r0-s${i}.aac`) }
  service.note(first.id, 9); service.finish(first.id, 9, 24)
  host.close()

  // The host is gone, and its signed address is dead: only the saved copy can answer.
  const again = await service.instant('movie:5', 9)
  assert.ok(again, 'a copy that holds the viewer’s segment starts at once')
  const base = again!.url.slice(0, again!.url.lastIndexOf('/') + 1)
  const cut = (await get(again!.url)).body.toString()
  assert.ok(cut.includes('v0.m3u8') && !cut.includes('v1.m3u8'), 'only the watched quality is offered')
  assert.equal((await get(base + 'v0-s2.ts')).body.length, 502)

  // The stream is found later, with new signed addresses. The segment that was not saved waits for it.
  const fresh = await startHost(['B'])
  const waiting = get(base + 'v0-s5.ts')
  await sleep(150)
  service.attach(again!.id, master(fresh, 'B'), headers)
  const late = await waiting
  assert.equal(late.status, 200)
  assert.equal(late.body.length, 505)
  assert.ok(fresh.hits.some(h => h === '/s/1080/5.ts'))
  assert.ok(!fresh.hits.includes('/s/1080/2.ts'), 'a saved segment is not downloaded again')
  service.close(); fresh.close()
})

test('a copy that does not hold the viewer’s segment is not used', async () => {
  const host = await startHost(['A'])
  const store = newStore(); const service = newService(store)
  const s = (await service.begin('movie:6', master(host, 'A'), headers, 0))!
  const base = s.url.slice(0, s.url.lastIndexOf('/') + 1)
  await get(s.url); await get(base + 'v0.m3u8'); await get(base + 'r0.m3u8')
  for (let i = 0; i < 3; i++) { await get(base + `v0-s${i}.ts`); await get(base + `r0-s${i}.aac`) }
  service.note(s.id, 1); service.finish(s.id, 1, 24)
  assert.ok(await service.instant('movie:6', 1))
  assert.equal(await service.instant('movie:6', 20), null, 'segment 5 was never saved')
  assert.equal(await service.instant('movie:nothing', 0), null)
  service.close(); host.close()
})

test('a stream that is not the saved one is dropped, and the player is told to start over', async () => {
  const host = await startHost(['A'])
  const store = newStore(); const service = newService(store)
  const s = (await service.begin('movie:8', master(host, 'A'), headers, 0))!
  const base = s.url.slice(0, s.url.lastIndexOf('/') + 1)
  await get(s.url); await get(base + 'v0.m3u8'); await get(base + 'r0.m3u8')
  for (let i = 0; i < 4; i++) { await get(base + `v0-s${i}.ts`); await get(base + `r0-s${i}.aac`) }
  service.note(s.id, 5); service.finish(s.id, 5, 24)
  const other = await startHost(['C'], { segments: 9, segmentLength: 4 }) // a longer cut of the same title
  const again = (await service.instant('movie:8', 5))!
  const b2 = again.url.slice(0, again.url.lastIndexOf('/') + 1)
  service.attach(again.id, master(other, 'C'), headers)
  await sleep(300)
  assert.equal((await get(b2 + 'v0-s1.ts')).status, 502, 'saved segments of another file are never played')
  assert.equal(service.failure(again.id)?.includes('isn’t this stream'), true)
  service.close(); host.close(); other.close()
})

test('a playlist that never ends is not cached, and says so', async () => {
  const host = await startHost(['A'], { live: true })
  const store = newStore(); const service = newService(store)
  const s = (await service.begin('movie:9', master(host, 'A'), headers, 0))!
  const base = s.url.slice(0, s.url.lastIndexOf('/') + 1)
  assert.equal((await get(s.url)).status, 200)
  assert.equal((await get(base + 'v0.m3u8')).status, 502)
  assert.match(service.failure(s.id) ?? '', /live/)
  service.close(); host.close()
})

test('a host that refuses the request is not retried into a hang, and the stream is not HLS-cached when it is not HLS', async () => {
  const host = await startHost(['A'])
  const store = newStore(); const service = newService(store)
  const dead = (await service.begin('movie:10', master(host, 'WRONG'), headers, 0))!
  assert.equal((await get(dead.url)).status, 502)
  assert.equal(await service.begin('movie:11', `${host.base}/movie.mp4`, headers, 0), null)
  service.close(); host.close()
})

test('the viewer finishing the episode keeps nothing', async () => {
  const host = await startHost(['A'])
  const store = newStore(); const service = newService(store)
  const s = (await service.begin('movie:12', master(host, 'A'), headers, 0))!
  const base = s.url.slice(0, s.url.lastIndexOf('/') + 1)
  await get(s.url); await get(base + 'v0.m3u8'); await get(base + 'v0-s5.ts'); await get(base + 'r0.m3u8')
  service.finish(s.id, 23, 24)
  assert.equal(store.entry('movie:12'), null)
  service.close(); host.close()
})

// ── Torrentio files: the converter's segments ──────────────────────
const cuts: SavedCut[] = Array.from({ length: 12 }, (_, i) => ({ start: i * 4, end: i * 4 + 4 }))
const savedPlan: SavedPlan = { container: 'matroska,webm', duration: 48, video: { index: 0, codec_name: 'h264' }, audio: { index: 1, codec_name: 'dts', channels: 6 }, convertAudio: true }
/** Segment files as the converter leaves them. */
function converted(have: number[]): Map<number, string> {
  const dir = mkdtempSync(join(tmpdir(), 'vela-conv-')); dirs.push(dir)
  const ready = new Map<number, string>()
  for (const n of have) { const f = join(dir, `j1_${String(n).padStart(6, '0')}.ts`); writeFileSync(f, Buffer.alloc(1000 + n, n)); ready.set(n, f) }
  return ready
}

test('the run kept starts at the viewer’s segment and has no gaps', () => {
  const ready = converted([3, 4, 5, 7, 8])
  assert.deepEqual(chooseRun(cuts, 13, ready), [3, 4, 5])
  assert.deepEqual(chooseRun(cuts, 9, ready), [], 'segment 2 is gone, so a copy could not start at the viewer')
  assert.deepEqual(chooseRun(cuts, 29, converted([7, 8])), [7, 8])
})
test('saved segments come back whole, and only when they hold the viewer’s segment', async () => {
  const store = newStore()
  const ready = converted([3, 4, 5, 6])
  assert.equal(await saveRemux(store, 'tv:1:1:1', 'Show.S01E01.1080p.WEB', savedPlan, cuts, 13, ready), true)
  assert.equal(store.entry('tv:1:1:1')?.kind, 'remux')
  assert.equal(store.entry('tv:1:1:1')?.position, 13)
  assert.equal(loadRemux(store, 'tv:1:1:1', 40), null, 'segment 10 was not saved')
  assert.equal(loadRemux(store, 'tv:9:9:9', 13), null)
  const loaded = loadRemux(store, 'tv:1:1:1', 14)!
  assert.ok(loaded)
  assert.equal(loaded.snapshot.release, 'Show.S01E01.1080p.WEB')
  assert.deepEqual(loaded.snapshot.segments, [3, 4, 5, 6])
  const session = mkdtempSync(join(tmpdir(), 'vela-session-')); dirs.push(session)
  const files = await restoreRemuxFiles(loaded, session)
  assert.deepEqual([...files.keys()].sort(), [3, 4, 5, 6])
  assert.equal(readdirSync(session).length, 4)
  // The session deleting what the viewer has passed must not touch the saved copy.
  rmSync(files.get(3)!)
  assert.ok(loadRemux(store, 'tv:1:1:1', 13))
})
test('a finished episode keeps nothing, and a new copy replaces the old one', async () => {
  const store = newStore()
  await saveRemux(store, 'movie:3', 'Film.2020', savedPlan, cuts, 5, converted([1, 2, 3]))
  assert.deepEqual(loadRemux(store, 'movie:3', 5)!.snapshot.segments, [1, 2, 3])
  await saveRemux(store, 'movie:3', 'Film.2020', savedPlan, cuts, 21, converted([5, 6]))
  assert.equal(loadRemux(store, 'movie:3', 5), null)
  assert.deepEqual(loadRemux(store, 'movie:3', 21)!.snapshot.segments, [5, 6])
  assert.equal(await saveRemux(store, 'movie:3', 'Film.2020', savedPlan, cuts, 47, converted([11])), false)
  assert.equal(store.entry('movie:3'), null)
})
test('the same file is cut the same way; another file is not', () => {
  assert.ok(sameCut(cuts, cuts.map(c => ({ ...c }))))
  assert.ok(sameCut(cuts, cuts.map(c => ({ start: c.start + 0.02, end: c.end + 0.02 }))))
  assert.ok(!sameCut(cuts, cuts.slice(0, 11)))
  assert.ok(!sameCut(cuts, cuts.map((c, i) => (i === 6 ? { ...c, start: c.start + 1 } : c))), 'a different keyframe somewhere in the middle')
  assert.ok(!sameCut(cuts, cuts.map(c => ({ start: c.start * 1.1, end: c.end * 1.1 }))))
})
;(async () => {
  for (const t of tests) {
    try { await t.fn(); passed++; console.log('  ok  ', t.name) } catch (e) { console.log('  FAIL', t.name, '\n       ', (e as Error).stack?.split('\n').slice(0, 4).join('\n        ')); process.exitCode = 1 }
  }
  for (const d of dirs) rmSync(d, { recursive: true, force: true })
  console.log(`\n${passed} of ${tests.length} passed`)
  process.exit(process.exitCode ?? 0)
})()
