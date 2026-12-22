// npm run test:throughput - the test download that measures the connection (src/main/net/throughput.ts and
// src/shared/throughput.ts), against a local server that sends at a speed it is told.
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { measureThroughput } from '../src/main/net/throughput'
import { sustainedMbps } from '../src/shared/throughput'

let passed = 0
const test = async (name: string, fn: () => void | Promise<void>) => {
  try { await fn(); passed++; console.log('  ok  ', name) } catch (e) { console.log('  FAIL', name, '\n       ', (e as Error).message); process.exitCode = 1 }
}

// ---- the arithmetic
async function sums() {
  console.log('Working out the speed')
  await test('a steady download gives its speed, leaving out the ramp-up', () => {
    // 1 MB at once (the server's first answer), then 1 MB every 100 ms: 80 Mbps.
    const samples = Array.from({ length: 31 }, (_, i) => ({ ms: 100 + i * 100, bytes: 1_000_000 * (i + 1) }))
    const mbps = sustainedMbps(samples)!
    assert.ok(Math.abs(mbps - 80) < 2, String(mbps))
  })
  await test('a slow start does not drag the figure down', () => {
    // Nothing much for the first 400 ms, then 10 Mbps.
    const samples = [{ ms: 0, bytes: 1000 }, { ms: 400, bytes: 2000 }, ...Array.from({ length: 30 }, (_, i) => ({ ms: 500 + i * 100, bytes: 2000 + 125_000 * (i + 1) }))]
    const mbps = sustainedMbps(samples)!
    assert.ok(Math.abs(mbps - 10) < 0.5, String(mbps))
  })
  await test('too little to go on gives nothing', () => {
    assert.equal(sustainedMbps([]), null)
    assert.equal(sustainedMbps([{ ms: 5, bytes: 100 }]), null)
    assert.equal(sustainedMbps([{ ms: 5, bytes: 100 }, { ms: 900, bytes: 100 }]), null)
  })
  await test('a download that finished at once counts as at least as fast as it looks', () => {
    const mbps = sustainedMbps([{ ms: 10, bytes: 1_000_000 }, { ms: 12, bytes: 8_000_000 }])!
    assert.ok(mbps > 200 && mbps <= 2000, String(mbps))
  })
}

// ---- the whole download, against a local server
const FILE = 64 * 1024 * 1024
function serve() {
  const server = createServer((req, res) => {
    const url = req.url ?? ''
    if (url.startsWith('/dead')) return req.socket.destroy()
    if (url.startsWith('/forbidden')) { res.writeHead(403); return res.end() }
    const size = url.startsWith('/small') ? 1_000_000 : FILE
    const m = /bytes=(\d+)-(\d+)?/.exec(String(req.headers.range ?? ''))
    const start = m ? Number(m[1]) : 0
    if (start >= size) { res.writeHead(416, { 'content-range': `bytes */${size}` }); return res.end() }
    const end = Math.min(size - 1, m?.[2] ? Number(m[2]) : size - 1)
    res.writeHead(m ? 206 : 200, { 'content-type': 'video/x-matroska', 'content-length': end - start + 1, 'content-range': `bytes ${start}-${end}/${size}`, 'accept-ranges': 'bytes' })
    // /slow: 2 MB a second (16 Mbps), /slower: 0.5 MB a second (4 Mbps), in pieces of 64 KB, paced against the clock so
    // the speed is what it says. The rest: as fast as it goes.
    const rate = url.startsWith('/slower') ? 500_000 : url.startsWith('/slow') ? 2_000_000 : 0
    const piece = Buffer.alloc(64 * 1024, 7)
    const began = performance.now()
    let sent = start
    const next = () => {
      if (sent > end || res.destroyed) return res.end()
      const n = Math.min(piece.length, end - sent + 1)
      const due = rate ? began + ((sent - start + n) / rate) * 1000 : 0
      sent += n
      res.write(piece.subarray(0, n), () => { if (rate) setTimeout(next, Math.max(0, due - performance.now())); else setImmediate(next) })
    }
    next()
  })
  return new Promise<{ base: string; close: () => void }>(resolve => server.listen(0, '127.0.0.1', () => resolve({ base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: () => { server.closeAllConnections(); server.close() } })))
}

async function download() {
  console.log('Measuring a download')
  const { base, close } = await serve()
  try {
    await test('a 16 Mbps server measures about 16 Mbps', async () => {
      const mbps = (await measureThroughput(`${base}/slow`))!
      assert.ok(mbps > 12 && mbps < 20, String(mbps))
    })
    await test('a 4 Mbps server measures about 4 Mbps, not the file\u2019s own bitrate', async () => {
      const mbps = (await measureThroughput(`${base}/slower`, { bytes: 3_000_000, readMs: 4000 }))!
      assert.ok(mbps > 3 && mbps < 5.2, String(mbps))
    })
    await test('a fast server measures fast', async () => {
      const mbps = (await measureThroughput(`${base}/fast`))!
      assert.ok(mbps > 150, String(mbps))
    })
    await test('it reads from the middle of the file, not the start the player already has', async () => {
      const seen: string[] = []
      const original = globalThis.fetch
      globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => { seen.push(String((init?.headers as Record<string, string>)?.Range)); return original(input, init) }) as typeof fetch
      try { await measureThroughput(`${base}/fast`) } finally { globalThis.fetch = original }
      assert.ok(seen[0].startsWith('bytes=20000000-'), seen[0])
    })
    await test('a file shorter than that is read from its start', async () => {
      const mbps = await measureThroughput(`${base}/small`)
      assert.ok(mbps !== null && mbps > 0)
    })
    await test('a server that hangs up, or refuses, gives nothing', async () => {
      assert.equal(await measureThroughput(`${base}/dead`), null)
      assert.equal(await measureThroughput(`${base}/forbidden`), null)
    })
    await test('nothing is listening: nothing is measured', async () => {
      assert.equal(await measureThroughput('http://127.0.0.1:1/x', { firstByteMs: 1500 }), null)
    })
  } finally { close() }
}

;(async () => {
  await sums()
  await download()
  console.log(`\n${passed} passed${process.exitCode ? ', some failed' : ''}`)
})()
