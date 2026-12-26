// npm run test:cache - the local file cache (src/main/media/fileCache.ts) against a fake Real-Debrid / tunnel that
// counts every byte it sends: each byte crosses the network once, requests always have an end, readers get the
// right bytes whatever order they ask in, and nothing waits forever when the upstream misbehaves.
import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BLOCK, cacheStats, configureCache, openCached, releaseCached, stopCache, UpstreamError } from '../src/main/media/fileCache'
import { setMediaLogQuiet } from '../src/main/media/log'

setMediaLogQuiet(!process.env.VELA_CACHE_LOG)
const root = mkdtempSync(join(tmpdir(), 'vela-cache-test-'))
configureCache({ root, capBytes: 16 * 1024 ** 3, minFreeBytes: 0 })

/** Byte `i` of a fake file (cheap to make at any offset, unlikely to repeat). */
const byteAt = (i: number) => ((i * 2654435761) >>> 24) & 255
function content(from: number, to: number) {
  const b = Buffer.allocUnsafe(to - from + 1)
  for (let i = 0; i < b.length; i++) b[i] = byteAt(from + i)
  return b
}

interface Upstream {
  url: string; server: Server; sent: [number, number][]; ranges: string[]
  /** `X-Vela-Purpose` of each request. */
  purposes: (string | undefined)[]
  /** Answer every request with this status. */
  status?: number
  ignoreRanges?: boolean
  /** Close the connection without answering, this many times. */
  dropNext?: number
  /** Answer from the wrong offset (a broken proxy). */
  wrongStart?: boolean
  /** Stop sending for `ms` once a response reaches `at`, once. */
  stall?: { at: number; ms: number }
  /** Milliseconds between 64 KB pieces. */
  throttle?: number
}

async function upstream(size: number, o: Partial<Upstream> = {}): Promise<Upstream> {
  const u: Upstream = { url: '', server: null as unknown as Server, sent: [], ranges: [], purposes: [], ...o }
  u.server = createServer((req, res) => {
    if (u.dropNext) { u.dropNext--; req.socket.destroy(); return }
    if (u.status) { res.writeHead(u.status).end(); return }
    const range = String(req.headers.range ?? '')
    u.ranges.push(range)
    u.purposes.push(req.headers['x-vela-purpose'] as string | undefined)
    const m = /^bytes=(\d+)-(\d*)$/.exec(range)
    if (!m || u.ignoreRanges) {
      res.writeHead(200, { 'Content-Length': size })
      res.end(content(0, size - 1))
      u.sent.push([0, size - 1])
      return
    }
    let start = +m[1]
    const end = m[2] ? Math.min(+m[2], size - 1) : size - 1
    if (u.wrongStart && start > 0) start = Math.max(0, start - 1000)
    res.writeHead(206, { 'Content-Range': `bytes ${start}-${end}/${size}`, 'Content-Length': end - start + 1 })
    // Sent in 64 KB pieces so an early close really stops it.
    let at = start
    let closed = false
    const pump = () => {
      while (at <= end && !closed) {
        if (u.stall && at >= u.stall.at) { const ms = u.stall.ms; u.stall = undefined; setTimeout(pump, ms); return }
        const to = Math.min(end, at + 65535)
        const ok = res.write(content(at, to))
        u.sent.push([at, to])
        at = to + 1
        if (u.throttle) { setTimeout(pump, u.throttle); return }
        if (!ok) { res.once('drain', pump); return }
      }
      if (!closed) res.end()
    }
    res.on('close', () => { closed = true })
    pump()
  })
  await new Promise<void>(r => u.server.listen(0, '127.0.0.1', () => r()))
  u.url = `http://127.0.0.1:${(u.server.address() as AddressInfo).port}/m/token/file.mkv`
  return u
}

/** Bytes the upstream sent more than once. */
function repeated(sent: [number, number][]) {
  const s = [...sent].sort((a, b) => a[0] - b[0])
  let dup = 0, reach = -1
  for (const [a, b] of s) {
    if (a <= reach) dup += Math.min(b, reach) - a + 1
    reach = Math.max(reach, b)
  }
  return dup
}
const total = (sent: [number, number][]) => sent.reduce((n, [a, b]) => n + b - a + 1, 0)

async function get(url: string, range?: string, limit?: number): Promise<{ status: number; body: Buffer; headers: Headers; cut: boolean }> {
  const controller = new AbortController()
  let res: Response
  // A connection closed before any answer is a cut-off read too.
  try { res = await fetch(url, { headers: range ? { Range: range } : {}, signal: controller.signal }) } catch { return { status: 0, body: Buffer.alloc(0), headers: new Headers(), cut: true } }
  const parts: Buffer[] = []
  let got = 0, cut = false
  try {
    for await (const c of res.body as unknown as AsyncIterable<Uint8Array>) {
      parts.push(Buffer.from(c))
      got += c.byteLength
      if (limit !== undefined && got >= limit) { controller.abort(); break }
    }
  } catch (e) {
    if (limit === undefined) cut = true
  }
  return { status: res.status, body: Buffer.concat(parts), headers: res.headers, cut }
}

let passed = 0
async function test(name: string, fn: () => Promise<void>) {
  const began = Date.now()
  try { await fn(); passed++; console.log('  ok  ', name, `(${((Date.now() - began) / 1000).toFixed(1)} s)`) } catch (e) { console.log('  FAIL', name, '\n       ', (e as Error).stack); process.exitCode = 1 }
  releaseCached()
}
const settle = (ms = 150) => new Promise(r => setTimeout(r, ms))
/** Rejects if `p` takes longer than `ms`: nothing in the cache may hang. */
const within = <T>(p: Promise<T>, ms: number, what: string) => Promise.race([p, new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`${what} took over ${ms} ms`)), ms))])

async function main() {
  const SIZE = 40 * 1024 * 1024 + 12345 // not a whole number of blocks

  await test('the video’s position follows what plays it, not other readers, and what is held can be copied out', async () => {
  const size = 48 * 1024 * 1024
  const up = await upstream(size)
  const c = await openCached(up.url, 'hash|video.mkv', 'video.mkv')
  const get = async (purpose: string, range: string) => Buffer.from(await (await fetch(c.url(purpose), { headers: { Range: range } })).arrayBuffer())
  assert.equal(c.videoAt(), null)
  await get('play', `bytes=${40 * 1024 * 1024}-${44 * 1024 * 1024 - 1}`) // bounded: an index read
  await get('sub', `bytes=${20 * 1024 * 1024}-`) // another reader, to the end
  assert.equal(c.videoAt(), null, 'neither moves the video')
  const res = await fetch(c.url('play'), { headers: { Range: `bytes=${8 * 1024 * 1024}-` } })
  const reader = res.body!.getReader()
  let got = 0
  while (got < 3 * 1024 * 1024) got += (await reader.read()).value!.length
  await reader.cancel()
  const at = c.videoAt()!
  assert.ok(at >= 11 * 1024 * 1024, `the video is read up to ${at}`)
  let bytes = 0
  for await (const b of c.held()) {
    assert.ok(b.data.equals(content(b.start, b.start + b.data.length - 1)), 'held bytes are the file’s')
    bytes += b.data.length
  }
  assert.ok(bytes >= 16 * 1024 * 1024, 'the ends of the file and the stretch around the video')
  up.server.close()
})
await test('a whole read gets the right bytes, in bounded requests, each byte once', async () => {
    const up = await upstream(SIZE)
    const c = await openCached(up.url, 'hash|file.mkv', 'file.mkv')
    assert.equal(c.size, SIZE)
    const r = await get(c.url('play'))
    assert.equal(r.status, 200)
    assert.equal(r.body.length, SIZE)
    assert.ok(r.body.equals(content(0, SIZE - 1)), 'bytes differ')
    for (const range of up.ranges) {
      const m = /^bytes=(\d+)-(\d+)$/.exec(range)
      assert.ok(m, `open-ended request upstream: ${range}`)
      assert.ok(+m![2] - +m![1] + 1 <= 16 * 1024 * 1024, `request over 16 MB: ${range}`)
    }
    assert.equal(repeated(up.sent), 0)
    assert.equal(total(up.sent), SIZE)
    up.server.close()
  })

  await test('ranges like FFmpeg and Chromium ask for: header, tail, middle, suffix, then again from the cache', async () => {
    const up = await upstream(SIZE)
    const c = await openCached(up.url, 'hash|file.mkv', 'file.mkv')
    const asks: [string, number, number][] = [
      ['bytes=0-49151', 0, 49151], [`bytes=${SIZE - 510010}-`, SIZE - 510010, SIZE - 1], ['bytes=20000000-20999999', 20000000, 20999999],
      ['bytes=-1000', SIZE - 1000, SIZE - 1], [`bytes=${SIZE - 1}-`, SIZE - 1, SIZE - 1]
    ]
    for (const [range, a, b] of asks) {
      const r = await get(c.url('probe'), range)
      assert.equal(r.status, 206, range)
      assert.equal(r.headers.get('content-range'), `bytes ${a}-${b}/${SIZE}`, range)
      assert.ok(r.body.equals(content(a, b)), `bytes differ for ${range}`)
    }
    await settle()
    const before = total(up.sent)
    for (const [range, a, b] of asks) assert.ok((await get(c.url('remux'), range)).body.equals(content(a, b)))
    assert.equal(total(up.sent), before, 'read again from upstream')
    assert.equal(repeated(up.sent), 0)
    assert.equal((await get(c.url('x'), `bytes=${SIZE}-`)).status, 416)
    up.server.close()
  })

  await test('two readers of the same stretch share one download', async () => {
    const up = await upstream(SIZE)
    const c = await openCached(up.url, 'hash|file.mkv', 'file.mkv')
    const [a, b] = await Promise.all([get(c.url('remux'), 'bytes=5000000-'), get(c.url('sub'), 'bytes=5000000-')])
    assert.ok(a.body.equals(b.body) && a.body.equals(content(5000000, SIZE - 1)))
    assert.equal(repeated(up.sent), 0)
    assert.equal(cacheStats('hash|file.mkv')!.refetchedBytes, 0)
    up.server.close()
  })

  await test('a reader that walks away early leaves at most a few MB fetched past what it took', async () => {
    const up = await upstream(SIZE)
    const c = await openCached(up.url, 'hash|file.mkv', 'file.mkv')
    await get(c.url('remux'), 'bytes=10000000-', 1024 * 1024)
    await settle(400)
    const past = total(up.sent) - 2 * 1024 * 1024 /* the opening request */ - 1024 * 1024
    assert.ok(past <= 8 * 1024 * 1024 + 16 * 1024 * 1024, `fetched ${(past / 1048576).toFixed(1)} MB past the reader`)
    up.server.close()
  })

  await test('a new link for the same file keeps what was downloaded', async () => {
    const up = await upstream(SIZE)
    const c = await openCached(up.url, 'hash|file.mkv', 'file.mkv')
    await get(c.url('play'), 'bytes=0-9999999')
    await settle()
    const before = total(up.sent)
    const again = await openCached(up.url.replace('/token/', '/token2/'), 'hash|file.mkv', 'file.mkv')
    assert.ok((await get(again.url('play'), 'bytes=0-9999999')).body.equals(content(0, 9999999)))
    assert.equal(total(up.sent), before)
    up.server.close()
  })

  await test('a server that ignores byte ranges is passed straight through', async () => {
    const up = await upstream(3 * 1024 * 1024, { ignoreRanges: true })
    const c = await openCached(up.url, 'plain|file.mkv', 'file.mkv')
    const r = await get(c.url('play'))
    assert.equal(r.body.length, 3 * 1024 * 1024)
    assert.ok(r.body.equals(content(0, 3 * 1024 * 1024 - 1)))
    up.server.close()
  })

  await test('an expired link is an error with its status, not a hang', async () => {
    const up = await upstream(SIZE, { status: 410 })
    const err = await within(openCached(up.url, 'gone|file.mkv', 'file.mkv').then(() => null, e => e), 5000, 'opening')
    assert.ok(err instanceof UpstreamError && err.status === 410, String(err))
    up.server.close()
  })

  await test('opening survives a first request that fails, and gives up on a server that never answers', async () => {
    const flaky = await upstream(SIZE, { dropNext: 2 })
    const c = await within(openCached(flaky.url, 'flaky|file.mkv', 'file.mkv'), 10000, 'opening after two failures')
    assert.equal(c.size, SIZE)
    assert.ok((await get(c.url('play'), 'bytes=0-999999')).body.equals(content(0, 999999)))
    flaky.server.close()
    // Nothing listening there at all.
    const dead = await upstream(SIZE)
    const url = dead.url
    await new Promise(r => dead.server.close(r))
    await assert.rejects(within(openCached(url, 'dead|file.mkv', 'file.mkv'), 10000, 'opening a dead address'))
  })

  await test('many readers at once in different places, on a slow upstream: every one gets its bytes', async () => {
    const up = await upstream(SIZE, { throttle: 2 })
    const c = await openCached(up.url, 'busy|file.mkv', 'file.mkv')
    // More than the cache runs requests for at once, so some are shortened to make room.
    const starts = [0, 3, 6, 9, 12, 15, 18, 21, 24, 27, 30, 33, 36].map(mb => mb * 1024 * 1024 + 777)
    const reads = starts.map(s => get(c.url(`r${s}`), `bytes=${s}-${s + 3 * 1024 * 1024 - 1}`))
    const got = await within(Promise.all(reads), 60000, 'thirteen readers')
    got.forEach((r, i) => assert.ok(r.body.equals(content(starts[i], Math.min(SIZE, starts[i] + 3 * 1024 * 1024) - 1)), `reader ${i} got the wrong bytes (${r.body.length})`))
    assert.equal(repeated(up.sent), 0)
    up.server.close()
  })

  await test('a request that stops sending mid-file is asked again, and the reader carries on', async () => {
    const up = await upstream(SIZE, { stall: { at: 9 * 1024 * 1024, ms: 15000 } })
    const c = await openCached(up.url, 'stall|file.mkv', 'file.mkv')
    const r = await within(get(c.url('play'), 'bytes=8000000-14999999'), 40000, 'a read across a stall')
    assert.ok(r.body.equals(content(8000000, 14999999)), `got ${r.body.length} bytes`)
    up.server.close()
  })

  await test('bytes from the wrong place are never served', async () => {
    const up = await upstream(SIZE)
    const c = await openCached(up.url, 'wrong|file.mkv', 'file.mkv')
    up.wrongStart = true
    const r = await within(get(c.url('play'), 'bytes=20000000-20999999'), 40000, 'a read from a broken upstream')
    assert.ok(r.cut || r.body.length < 1000000, 'answered in full')
    assert.ok(r.body.equals(content(20000000, 20000000 + r.body.length - 1)), 'served wrong bytes')
    up.server.close()
  })

  await test('a link that dies mid-play answers with an HTTP error, then works again with a new link', async () => {
    const up = await upstream(SIZE)
    const c = await openCached(up.url, 'dies|file.mkv', 'file.mkv')
    await get(c.url('play'), 'bytes=0-999999')
    up.status = 410
    const r = await within(get(c.url('play'), 'bytes=30000000-30999999'), 10000, 'a read after the link died')
    assert.ok(r.cut || r.status === 502, `status ${r.status}`)
    assert.equal((await get(c.url('play'), 'bytes=31000000-31999999')).status, 502, 'still answers while dead')
    up.status = undefined
    const again = await openCached(up.url.replace('/token/', '/token3/'), 'dies|file.mkv', 'file.mkv')
    assert.ok((await get(again.url('play'), 'bytes=30000000-30999999')).body.equals(content(30000000, 30999999)))
    up.server.close()
  })

  await test('with the disk nearly full nothing is kept on disk, and reads stay right', async () => {
    configureCache({ minFreeBytes: Number.MAX_SAFE_INTEGER / 2 })
    const up = await upstream(SIZE)
    const c = await openCached(up.url, 'full|file.mkv', 'file.mkv')
    assert.ok((await get(c.url('play'), 'bytes=0-9999999')).body.equals(content(0, 9999999)))
    await settle(300)
    assert.equal(cacheStats('full|file.mkv')!.storedBytes, 0)
    configureCache({ minFreeBytes: 0 })
    up.server.close()
  })

  await test('over the cap, far-away packs go and reads stay right', async () => {
    const BIG = 330 * 1024 * 1024
    configureCache({ capBytes: 200 * 1024 * 1024 })
    const up = await upstream(BIG)
    const c = await openCached(up.url, 'big|file.mkv', 'file.mkv')
    const r = await get(c.url('play'))
    assert.equal(r.body.length, BIG)
    // Spot checks instead of a 330 MB comparison.
    for (const at of [0, BLOCK - 1, 100 * 1024 * 1024 + 7, BIG - 1]) assert.equal(r.body[at], byteAt(at), `byte ${at}`)
    await settle(300)
    const stats = cacheStats('big|file.mkv')!
    assert.ok(stats.storedBytes <= 200 * 1024 * 1024, `stored ${stats.storedBytes}`)
    // The head was kept (pinned): reading it costs nothing.
    const before = total(up.sent)
    assert.ok((await get(c.url('probe'), 'bytes=0-65535')).body.equals(content(0, 65535)))
    assert.equal(total(up.sent), before)
    configureCache({ capBytes: 16 * 1024 ** 3 })
    up.server.close()
  })

  await test('only the tunnel is told what a request is for', async () => {
    const up = await upstream(SIZE)
    await get((await openCached(up.url, 'rd|file.mkv', 'file.mkv')).url('play'), 'bytes=0-999999')
    assert.ok(up.purposes.length && up.purposes.every(p => p === undefined), `sent ${up.purposes.join(', ')}`)
    up.purposes.length = 0
    await get((await openCached(up.url, 'tunnel|file.mkv', 'file.mkv', true)).url('play'), 'bytes=0-999999')
    assert.ok(up.purposes.length && up.purposes.every(p => p?.startsWith('cache blocks=')), `sent ${up.purposes.join(', ')}`)
    up.server.close()
  })

  stopCache()
  await settle(300)
  rmSync(root, { recursive: true, force: true })
  console.log(`${passed} passed`)
  process.exit(process.exitCode ?? 0)
}

main()
