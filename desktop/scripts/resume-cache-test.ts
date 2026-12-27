// npm run test:resume - the resume cache (src/shared/resumeHls.ts, src/main/resumeCache): the playlist rewriting, and
// the whole record / replay / hand-over path against a fake HLS host.
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { attribute, looksLikeHls, ownerOf, parsePlaylist, reduceMaster, segmentAt } from '../src/shared/resumeHls'
import { ResumeCacheService } from '../src/main/resumeCache/service'
const sideUrl = ResumeCacheService.sideUrl

import { ResumeStore, MAX_AGE_MS } from '../src/main/resumeCache/store'
import { slowWarning } from '../src/shared/resumeWarning'

let passed = 0
const tests: { name: string; fn: () => Promise<void> | void }[] = []
const test = (name: string, fn: () => Promise<void> | void) => { tests.push({ name, fn }) }

// ── A fake HLS host ────────────────────────────────────────────────
interface Host { server: Server; base: string; hits: string[]; tokens: Set<string>; segments: number; segmentLength: number; live: boolean; close(): void }
async function startHost(tokens: string[], opts: { segments?: number; segmentLength?: number; live?: boolean; fill?: number } = {}): Promise<Host> {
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
      res.writeHead(200, { 'Content-Type': url.pathname.endsWith('.aac') ? 'audio/aac' : 'video/mp2t' }).end(Buffer.alloc(500 + n, opts.fill ?? (url.pathname.startsWith('/s/1080') ? 1 : 2)))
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

test('switching source: another source’s saved segments are never served, the same source’s still are', async () => {
  const key = 'tv:9:1:1'
  const watch = async (url: string, until: number) => {
    const b = url.slice(0, url.lastIndexOf('/') + 1)
    await get(url); await get(b + 'v0.m3u8'); await get(b + 'r0.m3u8')
    for (let i = 0; i < until; i++) { await get(b + `v0-s${i}.ts`); await get(b + `r0-s${i}.aac`) }
    return b
  }
  const a = await startHost(['A'], { fill: 7 })
  const store = newStore(); const service = newService(store)
  const s = (await service.begin(key, master(a, 'A'), headers, 0, 'tmdb|srv1|Berlin||'))!
  await watch(s.url, 4)
  service.note(s.id, 5); service.finish(s.id, 5, 24)
  // The same source again (a reload: new token): what was saved is reused, not downloaded again.
  const a2 = await startHost(['A2'], { fill: 7 })
  const same = (await service.begin(key, master(a2, 'A2'), headers, 5, 'tmdb|srv1|Berlin||'))!
  const bs = await watch(same.url, 0)
  const kept = await get(bs + 'v0-s2.ts')
  assert.equal(kept.body[0], 7)
  assert.ok(!a2.hits.includes('/s/1080/2.ts'), 'the same source’s saved segment is not fetched again')
  service.note(same.id, 5); service.finish(same.id, 5, 24)
  // Another server, same length and segments: its own bytes play, never the saved ones.
  const b = await startHost(['B'], { fill: 9 })
  const other = (await service.begin(key, master(b, 'B'), headers, 5, 'tmdb|srv2|Zendaya||'))!
  const ob = await watch(other.url, 0)
  const seg = await get(ob + 'v0-s2.ts')
  assert.equal(seg.status, 200)
  assert.equal(seg.body[0], 9, 'segment 2 comes from the source being played')
  assert.ok(b.hits.includes('/s/1080/2.ts'))
  service.close(); a.close(); a2.close(); b.close()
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

// ── Files: byte ranges, any container, any player ─────────────────
const MB = 1024 * 1024
const FILE_SIZE = 200 * MB
/** The byte at `offset` of the fake file (so any range can be checked). */
const byteAt = (offset: number) => (offset * 7 + 3) & 255
const expected = (from: number, length: number) => { const b = Buffer.alloc(length); for (let i = 0; i < length; i++) b[i] = byteAt(from + i); return b }

interface FileHost { base: string; requests: number[]; purposes: string[]; close(): void }
async function startFileHost(size = FILE_SIZE): Promise<FileHost> {
  const host: FileHost = { base: '', requests: [], purposes: [], close() { server.close(); server.closeAllConnections() } }
  const server = createServer((req, res) => {
    const m = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? '')
    if (!m) { res.writeHead(200, { 'Content-Length': size }).end(); return }
    const from = Number(m[1])
    const to = m[2] ? Math.min(size - 1, Number(m[2])) : size - 1
    host.requests.push(from)
    host.purposes.push(String(req.headers['x-vela-purpose'] ?? ''))
    res.writeHead(206, { 'Content-Range': `bytes ${from}-${to}/${size}`, 'Content-Length': to - from + 1, 'Content-Type': 'video/x-matroska' })
    let pos = from
    const pump = () => {
      while (pos <= to) {
        const n = Math.min(256 * 1024, to - pos + 1)
        const ok = res.write(expected(pos, n))
        pos += n
        if (!ok) { res.once('drain', pump); return }
      }
      res.end()
    }
    res.on('close', () => { pos = to + 1 })
    pump()
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()))
  host.base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/file.mkv`
  return host
}

/** What a player does: reads `length` bytes from `from`, then hangs up (it has what it needs for now). */
async function readRange(url: string, from: number, length: number): Promise<Buffer> {
  const res = await fetch(url, { headers: { Range: `bytes=${from}-` } })
  if (res.status !== 206) throw new Error(`HTTP ${res.status}`)
  const reader = res.body!.getReader()
  const parts: Buffer[] = []
  let got = 0
  while (got < length) {
    const { done, value } = await reader.read()
    if (done) break
    parts.push(Buffer.from(value)); got += value.length
  }
  await reader.cancel().catch(() => {})
  return Buffer.concat(parts).subarray(0, length)
}

/** A first viewing: opens the file (header, index at the end), plays from 1000 s (100 MB) and leaves at 1400 s. */
async function firstViewing(service: ResumeCacheService, key: string, host: FileHost) {
  const s = await service.beginFile(key, host.base, {}, 1000, 'Film.2020.1080p', 'mkv')
  assert.ok(expected(0, 2 * MB).equals(await readRange(s.url, 0, 2 * MB)), 'header bytes are passed on unchanged')
  assert.ok(expected(FILE_SIZE - MB, MB).equals(await readRange(s.url, FILE_SIZE - MB, MB)), 'index bytes are passed on unchanged')
  // The player reports where it is and how far it has the video every few seconds, as it plays.
  service.note(s.id, 1000, 1000)
  assert.ok(expected(100 * MB, 30 * MB).equals(await readRange(s.url, 100 * MB, 30 * MB)))
  service.note(s.id, 1050, 1300)
  assert.ok(expected(130 * MB, 30 * MB).equals(await readRange(s.url, 130 * MB, 30 * MB)))
  service.note(s.id, 1400, 1600)
  service.finish(s.id, 1400, 2000)
  return s
}

test('a file is kept as the player read it: header, index, and what was downloaded ahead of the viewer', async () => {
  const host = await startFileHost()
  const store = newStore(); const service = newService(store)
  await firstViewing(service, 'movie:20', host)
  // Nothing was asked for that the player didn't ask for: every request starts inside one of the player's.
  const asked = [[0, 2 * MB], [FILE_SIZE - MB, FILE_SIZE], [100 * MB, 130 * MB], [130 * MB, 160 * MB]]
  for (const r of host.requests) assert.ok(asked.some(([a, b]) => r >= a && r < b), `request at ${r} was the player's`)
  const names = folderFiles(store, 'movie:20')
  const ranges = names.filter(n => n.endsWith('.bin')).map(n => /^([co])(\d+)-(\d+)\.bin$/.exec(n)!).map(m => [m[1], Number(m[2]), Number(m[3])] as const)
  const covered = (kind: string, from: number, to: number) => {
    let at = from
    for (const [k, s, e] of ranges.filter(r => r[0] === kind).sort((x, y) => x[1] - y[1])) if (s <= at && e > at) at = e
    return at >= to
  }
  if (process.env.RESUME_DEBUG) console.log("      ranges", ranges.map(r => r[0] + (r[1] / MB).toFixed(1) + "-" + (r[2] / MB).toFixed(1)).join(" "), "requests", host.requests.map(r => (r / MB).toFixed(1)).join(" "))
  if (process.env.RESUME_DEBUG) { const cs = ranges.filter(r => r[0] === "c").sort((x, y) => x[1] - y[1]); const gaps = []; for (let i = 1; i < cs.length; i++) if (cs[i][1] !== cs[i - 1][2]) gaps.push(cs[i - 1][2] + ">" + cs[i][1]); console.log("      c-first", cs[0]?.[1], "c-last", cs[cs.length - 1]?.[2], "gaps", gaps.join(" ") || "none", "120MB=", 120 * MB) }
  assert.ok(covered('o', 0, 2 * MB), 'the header is kept')
  assert.ok(covered('o', FILE_SIZE - MB, FILE_SIZE), 'the index is kept')
  assert.ok(covered('c', 120 * MB, 160 * MB), 'what was ahead of the viewer is kept')
  assert.ok(!ranges.some(([k, s]) => k === 'c' && s < 110 * MB), 'what the viewer had watched long ago is not')
  const meta = JSON.parse(readFileSync(join(store.folder(store.entry('movie:20')!), 'file.json'), 'utf8'))
  assert.equal(meta.size, FILE_SIZE); assert.equal(meta.savedUntil, 1600); assert.equal(meta.release, 'Film.2020.1080p')
  assert.ok(Math.abs(meta.runEnd - 160 * MB) < MB, 'the saved run ends where the download had got')
  service.close(); host.close()
})

test('played again, the file starts from disk with no server at all, then carries on from the real file in the same request', async () => {
  const host = await startFileHost()
  const store = newStore(); const service = newService(store)
  await firstViewing(service, 'movie:21', host)
  host.close()
  const again = (await service.instantFile('movie:21', 1400))!
  assert.ok(again, 'a copy that reaches past the viewer starts at once')
  assert.equal(again.release, 'Film.2020.1080p'); assert.equal(again.format, 'mkv'); assert.equal(again.savedUntil, 1600)
  // The player opens the file and seeks, all from disk.
  assert.ok(expected(0, 2 * MB).equals(await readRange(again.url, 0, 2 * MB)))
  assert.ok(expected(FILE_SIZE - MB, MB).equals(await readRange(again.url, FILE_SIZE - MB, MB)))
  service.note(again.id, 1400, 1400)
  // It plays on past the saved bytes: that part waits for the real file, which turns up a moment later.
  const fresh = await startFileHost()
  const playing = readRange(again.url, 140 * MB, 30 * MB)
  await sleep(300)
  service.attach(again.id, fresh.base, {})
  const data = await playing
  assert.ok(expected(140 * MB, 30 * MB).equals(data), 'the saved bytes and the real file join up exactly')
  if (process.env.RESUME_DEBUG) console.log('      fresh requests', fresh.requests.map(r => (r / MB).toFixed(2)).join(' '))
  assert.equal(fresh.requests.length, 1, 'one request carries the stream on')
  assert.ok(Math.abs(fresh.requests[0] - 160 * MB) < MB, 'from where the saved bytes end')
  const status = service.status(again.id)!
  assert.equal(status.attached, true); assert.equal(status.savedFrom, 1400); assert.equal(status.savedUntil, 1600)
  assert.ok(status.rate !== null && status.rate > 1.1, 'a fast connection keeps up')
  assert.equal(slowWarning(status, 1500), null)
  service.close(); fresh.close()
})

test('another file under the same link is never played from the saved bytes', async () => {
  const host = await startFileHost()
  const store = newStore(); const service = newService(store)
  await firstViewing(service, 'movie:22', host)
  host.close()
  const again = (await service.instantFile('movie:22', 1400))!
  const other = await startFileHost(FILE_SIZE + 4096)
  const playing = readRange(again.url, 150 * MB, 20 * MB).then(() => 'played', () => 'stopped')
  await sleep(200)
  service.attach(again.id, other.base, {})
  assert.equal(await playing, 'stopped')
  assert.match(service.failure(again.id) ?? '', /isn’t this file/)
  service.finish(again.id, 1450, 2000)
  assert.equal(store.entry('movie:22'), null, 'the saved copy of the other file is deleted')
  service.close(); other.close()
})

/** A player that reads in bounded pieces (the iOS converter asks for up to 8 MB at a time). */
async function readPieces(url: string, from: number, to: number, piece = 8 * MB): Promise<Buffer> {
  const parts: Buffer[] = []
  for (let at = from; at < to; at += piece) {
    const end = Math.min(to, at + piece) - 1
    const res = await fetch(url, { headers: { Range: `bytes=${at}-${end}` } })
    if (res.status !== 206) throw new Error(`HTTP ${res.status}`)
    parts.push(Buffer.from(await res.arrayBuffer()))
  }
  return Buffer.concat(parts)
}

test('a player that reads in bounded pieces is followed the same way', async () => {
  const host = await startFileHost()
  const store = newStore(); const service = newService(store)
  const s = await service.beginFile('movie:25', host.base, {}, 1000, 'Show.S01E01', 'mkv')
  assert.ok(expected(0, 2 * MB).equals(await readPieces(s.url, 0, 2 * MB, 256 * 1024)))
  assert.ok(expected(FILE_SIZE - 4 * MB, 4 * MB).equals(await readPieces(s.url, FILE_SIZE - 4 * MB, FILE_SIZE, MB)))
  service.note(s.id, 1000, 1000)
  assert.ok(expected(100 * MB, 32 * MB).equals(await readPieces(s.url, 100 * MB, 132 * MB)))
  service.note(s.id, 1050, 1320)
  assert.ok(expected(132 * MB, 32 * MB).equals(await readPieces(s.url, 132 * MB, 164 * MB)))
  service.note(s.id, 1400, 1640)
  service.finish(s.id, 1400, 2000)
  const meta = JSON.parse(readFileSync(join(store.folder(store.entry('movie:25')!), 'file.json'), 'utf8'))
  assert.equal(meta.runEnd, 164 * MB, 'one run, from the first piece to the last')
  const names = folderFiles(store, 'movie:25').filter(n => n.endsWith('.bin'))
  const kept = names.map(n => /^([co])(\d+)-(\d+)\.bin$/.exec(n)!).reduce((sum, m) => sum + Number(m[3]) - Number(m[2]), 0)
  assert.ok(kept < 80 * MB, `only what was ahead of the viewer (and the header and index) is kept: ${(kept / MB).toFixed(1)} MB`)
  const again = (await service.instantFile('movie:25', 1400))!
  assert.ok(again)
  assert.ok(expected(140 * MB, 16 * MB).equals(await readPieces(again.url, 140 * MB, 156 * MB)), 'and plays again from disk')
  service.close(); host.close()
})
test('a file watched to the end keeps nothing, and one left before playing keeps nothing', async () => {
  const host = await startFileHost()
  const store = newStore(); const service = newService(store)
  const s = await service.beginFile('movie:23', host.base, {}, 0, '', 'mp4')
  await readRange(s.url, 0, MB)
  service.finish(s.id, 0, 0)
  assert.equal(store.entry('movie:23'), null)
  const s2 = await service.beginFile('movie:24', host.base, {}, 0, '', 'mp4')
  await readRange(s2.url, 0, MB); service.note(s2.id, 1900, 1990); await readRange(s2.url, 190 * MB, 9 * MB)
  service.finish(s2.id, 1950, 2000)
  assert.equal(store.entry('movie:24'), null)
  service.close(); host.close()
})

// ── Something reading ahead of the video ───────────────────────────
/** The bytes kept for the run being played, as [start, end] pieces. */
const runPieces = (store: ResumeStore, key: string) => folderFiles(store, key).map(n => /^c(\d+)-(\d+)\.bin$/.exec(n)).filter(Boolean).map(m => [Number(m![1]), Number(m![2])] as const)
const holds = (pieces: readonly (readonly [number, number])[], byte: number) => pieces.some(([a, b]) => a <= byte && b > byte)

test('reads far ahead of the video (subtitles) do not move what is kept off the viewer', async () => {
  for (const lead of [60, 100]) {
    const host = await startFileHost()
    const store = newStore(); const service = newService(store)
    // 1 MB per second of video. The video is at t; something else has read `lead` seconds further.
    const s = await service.beginFile('movie:30', host.base, {}, 40, 'r', 'mkv')
    let downloaded = 40 * MB
    for (let t = 40; t <= 90; t += 10) {
      const want = (t + lead) * MB
      if (want > downloaded) { await readPieces(s.url, downloaded, want); downloaded = want }
      service.note(s.id, t, t + 5, null, (t + 5) * MB)
    }
    service.finish(s.id, 90, 7200)
    const pieces = runPieces(store, 'movie:30')
    assert.ok(holds(pieces, 90 * MB), `lead ${lead}: the viewer's own bytes are kept`)
    assert.ok(holds(pieces, downloaded - 1), `lead ${lead}: and everything downloaded after them`)
    assert.ok(!holds(pieces, 45 * MB), `lead ${lead}: what was watched long ago is not`)
    service.close(); host.close()
  }
})

test('requests that arrive out of order do not cut off what is under the viewer', async () => {
  const host = await startFileHost()
  const store = newStore(); const service = newService(store)
  const s = await service.beginFile('movie:35', host.base, {}, 40, 'r', 'mkv')
  // Read ahead in parallel: a later piece is asked for before the one in front of it, which starts a second run.
  await readPieces(s.url, 40 * MB, 72 * MB)
  await readPieces(s.url, 80 * MB, 88 * MB)
  // The report's clean-up runs while the piece in between is still on its way.
  service.note(s.id, 45, 80, null, 88 * MB)
  await readPieces(s.url, 72 * MB, 80 * MB)
  await readPieces(s.url, 96 * MB, 104 * MB)
  await readPieces(s.url, 88 * MB, 96 * MB)
  await readPieces(s.url, 104 * MB, 120 * MB)
  service.note(s.id, 45, 110, null, 110 * MB)
  service.finish(s.id, 45, 7200)
  const pieces = runPieces(store, 'movie:35')
  assert.ok(holds(pieces, 45 * MB), 'the viewer’s own bytes are kept')
  assert.ok(holds(pieces, 120 * MB - 1), 'and everything downloaded after them')
  host.close()
  const again = (await service.instantFile('movie:35', 45))!
  assert.ok(expected(45 * MB, 70 * MB).equals(await readPieces(again.url, 45 * MB, 115 * MB)), 'they play with no server')
  service.close()
})
test('on a quick resume, reads that aren’t the player’s (scanner, captions) don’t change what is kept', async () => {
  const host = await startFileHost()
  const store = newStore(); const service = newService(store)
  await firstViewing(service, 'movie:40', host)
  host.close()
  const again = (await service.instantFile('movie:40', 1400))!
  const fresh = await startFileHost()
  service.attach(again.id, fresh.base, {})
  // The player plays on from the viewer...
  service.note(again.id, 1400, 1400)
  assert.ok(expected(140 * MB, 30 * MB).equals(await readRange(again.url, 140 * MB, 30 * MB)))
  service.note(again.id, 1450, 1700)
  // ...while the scanner and caption sync read far from it, through the same session (no second download).
  // (Past the 32 MB the session itself fetches after the saved part, which is the viewer's.)
  assert.ok(expected(195 * MB, 4 * MB).equals(await readPieces(sideUrl(again.url, 'scan'), 195 * MB, 199 * MB)))
  assert.ok(expected(20 * MB, 30 * MB).equals(await readPieces(sideUrl(again.url, 'sync'), 20 * MB, 50 * MB)))
  service.note(again.id, 1450, 1700)
  service.finish(again.id, 1450, 2000)
  const pieces = runPieces(store, 'movie:40')
  assert.ok(holds(pieces, 150 * MB), 'the viewer’s run is still what is kept')
  assert.ok(!holds(pieces, 197 * MB) && !holds(pieces, 30 * MB), 'the side reads are not kept as if they were the viewer’s')
  const any = folderFiles(store, 'movie:40').map(n => /^[co](\d+)-(\d+)\.bin$/.exec(n)).filter(Boolean).map(m => [Number(m![1]), Number(m![2])] as const)
  assert.ok(!holds(any, 197 * MB) && !holds(any, 30 * MB), 'nor as a header or index')
  const meta = JSON.parse(readFileSync(join(store.folder(store.entry('movie:40')!), 'file.json'), 'utf8'))
  assert.ok(meta.runEnd >= 160 * MB && meta.runEnd <= 195 * MB, 'the saved run still ends where the player’s download got to')
  service.close(); fresh.close()
})

test('through the user’s tunnel, what each request is for is passed on; elsewhere nothing is sent', async () => {
  const host = await startFileHost()
  const store = newStore(); const service = newService(store)
  const tunnel = await service.beginFile('movie:41', host.base, {}, 0, 'r', 'mkv', true)
  await (await fetch(tunnel.url, { headers: { Range: 'bytes=0-1048575', 'X-Vela-Purpose': 'cache blocks=0-3 for=play' } })).arrayBuffer()
  await (await fetch(sideUrl(tunnel.url, 'sync'), { headers: { Range: `bytes=${40 * MB}-${41 * MB - 1}` } })).arrayBuffer()
  assert.deepEqual(host.purposes.slice(-2), ['cache blocks=0-3 for=play', 'quick resume for=sync'])
  service.finish(tunnel.id, 0, 0)
  const before = host.purposes.length
  const direct = await service.beginFile('movie:42', host.base, {}, 0, 'r', 'mkv')
  await (await fetch(direct.url, { headers: { Range: 'bytes=0-1048575', 'X-Vela-Purpose': 'cache blocks=0-3 for=play' } })).arrayBuffer()
  assert.ok(host.purposes.slice(before).every(p => p === ''), 'Real-Debrid and servers are never told')
  service.close(); host.close()
})
test('bytes another cache already holds are copied in, so the saved copy is whole', async () => {
  const host = await startFileHost()
  const store = newStore(); const service = newService(store)
  const s = await service.beginFile('movie:31', host.base, {}, 40, 'r', 'mkv')
  const session = service.fileSession(s.id)!
  // What was downloaded before this session: the header, and the stretch around the viewer.
  for (let at = 0; at < 2 * MB; at += 256 * 1024) session.seed(FILE_SIZE, at, expected(at, 256 * 1024), true)
  for (let at = 40 * MB; at < 72 * MB; at += 256 * 1024) session.seed(FILE_SIZE, at, expected(at, 256 * 1024), false)
  // Then the download carries on from where that ended.
  assert.ok(expected(72 * MB, 8 * MB).equals(await readPieces(s.url, 72 * MB, 80 * MB)))
  service.note(s.id, 45, 70, null, 45 * MB)
  service.finish(s.id, 45, 7200)
  host.close()
  const again = (await service.instantFile('movie:31', 45))!
  assert.ok(again)
  assert.ok(expected(0, 2 * MB).equals(await readPieces(again.url, 0, 2 * MB, 256 * 1024)), 'the header plays from disk')
  assert.ok(expected(45 * MB, 30 * MB).equals(await readPieces(again.url, 45 * MB, 75 * MB)), 'and on from the viewer, with no server')
  service.close()
})

// ── Settings: the list, and deleting ───────────────────────────────
test('the list names what can be played, newest first, and a deleted one does not come back', async () => {
  let now = 1_000_000
  const host = await startFileHost()
  const store = newStore(() => now); const service = newService(store)
  store.describe('tv:5:2:4', { title: 'A Show', art: 'https://image.test/a.jpg' })
  const watch = async (key: string) => {
    const s = await service.beginFile(key, host.base, {}, 40, '', 'mkv')
    await readPieces(s.url, 40 * MB, 72 * MB)
    service.note(s.id, 45, 70, null, 45 * MB)
    return s
  }
  const first = await watch('tv:5:2:4'); service.finish(first.id, 45, 7200)
  now += 60_000
  const second = await watch('movie:32'); service.finish(second.id, 45, 7200)
  store.open('movie:33', 'file', 0) // opened, nothing saved
  const list = store.list()
  assert.deepEqual(list.map(c => [c.key, c.title]), [['movie:32', ''], ['tv:5:2:4', 'A Show']])
  assert.ok(list.every(c => c.bytes > 30 * MB) && list[0].savedAt === now)

  // Deleted while it is playing: it plays on, and nothing is saved when the player closes.
  const live = await watch('tv:5:2:4')
  service.forget(k => k === 'tv:5:2:4'); store.delete('tv:5:2:4')
  assert.ok(expected(72 * MB, 4 * MB).equals(await readPieces(live.url, 72 * MB, 76 * MB)), 'playback carries on')
  service.note(live.id, 50, 74, null, 50 * MB)
  service.finish(live.id, 50, 7200)
  assert.deepEqual(store.list().map(c => c.key), ['movie:32'])

  // Delete all (also what turning Quick Resume off does).
  const another = await watch('movie:34')
  service.forget(() => true); store.removeAll()
  service.finish(another.id, 45, 7200)
  assert.deepEqual(store.list(), [])
  assert.equal(store.totalBytes, 0)
  service.close(); host.close()
})
// ── The slow-connection warning ────────────────────────────────────
test('the warning waits for the halfway point, then speaks only when the stream will not keep up', () => {
  const base = { savedFrom: 100, savedUntil: 200, attached: true, rate: 3, failed: null }
  assert.equal(slowWarning(base, 120), undefined, 'not before halfway')
  assert.equal(slowWarning(base, 150), null, 'fast enough: nothing')
  assert.match(slowWarning({ ...base, rate: 0.8 }, 150)!, /slower than this video/)
  assert.match(slowWarning({ ...base, rate: 1.05 }, 150)!, /slower/, 'just barely is not enough')
  assert.equal(slowWarning({ ...base, attached: false }, 150), undefined, 'still connecting: give it until three quarters')
  assert.match(slowWarning({ ...base, attached: false }, 180)!, /Still connecting/)
  assert.equal(slowWarning({ ...base, rate: null }, 160), undefined)
  assert.match(slowWarning({ ...base, rate: null }, 176)!, /slow to get going/)
  assert.equal(slowWarning({ ...base, failed: 'x' }, 180), null)
  assert.equal(slowWarning({ ...base, savedUntil: 101 }, 150), null, 'nothing saved to speak of')
  assert.equal(slowWarning({ ...base, rate: null, complete: true }, 180), null, 'nothing left to download: nothing to warn about')
})
;(async () => {
  for (const t of tests) {
    try { await t.fn(); passed++; console.log('  ok  ', t.name) } catch (e) { console.log('  FAIL', t.name, '\n       ', (e as Error).stack?.split('\n').slice(0, 4).join('\n        ')); process.exitCode = 1 }
  }
  for (const d of dirs) rmSync(d, { recursive: true, force: true })
  console.log(`\n${passed} of ${tests.length} passed`)
  process.exit(process.exitCode ?? 0)
})()
