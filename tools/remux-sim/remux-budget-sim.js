// Model of the iOS Apple-player converter (RemuxSession worker + budget, RangeReader block cache), main's rules
// (fix: false) against fix/ios-remux-budget's (fix: true). Prints extra network data vs data played, stalls and peak
// segment memory, for a 45-min episode at several bitrates, with and without the sound reader and seeks.
// Run: node tools/remux-sim/remux-budget-sim.js   (takes a few minutes). It models the code; it doesn't run it.
// RemuxSession model: current main logic vs the proposed fix (reader positions, never drop what a reader is about
// to read, budget counts only that, worker skips segments it already has). Includes the sound reader and seeks.
const BLOCK = 256 * 1024, READ_AHEAD = 24, CACHE_BLOCKS = (48 * 1024 * 1024) / BLOCK, BUDGET = 110 * 1024 * 1024, RESEEK = 16
const READER_TIMEOUT = 30, READER_STEP = 4, SEEK_SECONDS = 120

function run({ fix, mbps, segDur = 5, minutes = 45, lookahead = 14, avBuffer = 30, linkMbps = 100, sound = false, seeks = [] }) {
  const segBytes = Math.round((mbps * 1e6 * segDur) / 8), nSeg = Math.floor((minutes * 60) / segDur)
  const totalBlocks = Math.ceil((nSeg * segBytes) / BLOCK), linkBps = (linkMbps * 1e6) / 8
  const cache = new Set(); let cur = 0, network = 0
  const fetchBlock = b => { if (b >= 0 && b < totalBlocks && !cache.has(b)) { cache.add(b); network += BLOCK; return BLOCK } return 0 }
  const trimCache = () => {
    if (cache.size <= CACHE_BLOCKS) return
    const w = b => (b >= cur ? b - cur : (cur - b) * 2)
    const list = [...cache].filter(b => b >= 4 && b < totalBlocks - 4).sort((a, b) => w(b) - w(a))
    for (const b of list.slice(0, cache.size - CACHE_BLOCKS)) cache.delete(b)
  }
  const readSegment = k => {
    const first = Math.floor((k * segBytes) / BLOCK), last = Math.floor(((k + 1) * segBytes - 1) / BLOCK)
    let got = 0
    for (let b = first; b <= last; b++) { got += fetchBlock(b); cur = b; trimCache() }
    for (let b = last + 1; b <= last + READ_AHEAD; b++) got += fetchBlock(b)
    trimCache(); return got
  }

  const ready = new Map(); let readyBytes = 0
  const waiters = new Map(); let wanted = 0, latest = 0, recent = [], position = -1, maxReady = 0
  let readers = [] // {index, at}
  const start = k => k * segDur
  const drop = k => { ready.delete(k); readyBytes -= segBytes }
  const noteReader = (n, t) => {
    readers = readers.filter(r => t - r.at <= READER_TIMEOUT)
    let best = -1
    readers.forEach((r, i) => { if (r.index <= n && n - r.index <= READER_STEP && (best < 0 || r.index > readers[best].index)) best = i })
    if (best >= 0) readers[best] = { index: n, at: t }
    else {
      if (readers.every(r => Math.abs(start(r.index) - start(n)) > SEEK_SECONDS)) readers = []
      readers.push({ index: n, at: t }); if (readers.length > 4) { let o = 0; readers.forEach((r, i) => { if (r.at < readers[o].at) o = i }); readers.splice(o, 1) }
    }
    const seen = new Set(); readers = readers.filter(r => !seen.has(r.index) && seen.add(r.index))
  }
  const windowOf = () => readers.length
    ? [Math.min(...readers.map(r => r.index)), Math.max(...readers.map(r => r.index)) + lookahead]
    : [latest, latest + lookahead]
  const keptBytes = () => { const [lo, hi] = windowOf(); let s = 0; for (const k of ready.keys()) if (k >= lo && k <= hi) s += segBytes; return s }
  const trim = t => {
    recent = recent.filter(r => t - r.at <= 90)
    const oldest = recent.length ? Math.min(...recent.map(r => r.n)) : latest
    for (const k of [...ready.keys()]) if (k < oldest - 3) drop(k)
    if (readyBytes <= BUDGET) return
    if (!fix) {
      while (readyBytes > BUDGET) { let v = null; for (const k of ready.keys()) if (v === null || Math.abs(k - latest) > Math.abs(v - latest)) v = k; drop(v) }
      return
    }
    const [lo, hi] = windowOf()
    const weight = k => (k < lo ? 1e9 + (lo - k) : k - hi)
    const spare = [...ready.keys()].filter(k => k < lo || k > hi).sort((a, b) => weight(b) - weight(a))
    for (const k of spare) { if (readyBytes <= BUDGET) break; drop(k) }
    while (readyBytes > 1.5 * BUDGET) { let v = null; for (const k of ready.keys()) if (v === null || k > v) v = k; drop(v) }
  }
  const firstMissing = from => { let p = from; while (p < nSeg && ready.has(p)) p++; return p }
  const nextTarget = () => {
    const w = [...waiters.keys()]
    if (w.length) {
      if (position >= 0 && w.some(x => x >= position && x <= position + RESEEK)) return position
      const from = Math.max(0, position)
      return w.reduce((a, b) => (Math.abs(b - from) < Math.abs(a - from) || (Math.abs(b - from) === Math.abs(a - from) && b > a) ? b : a))
    }
    if (wanted !== null) { if (position < 0 || wanted < position || wanted > position + RESEEK) return wanted; return position }
    if (position < 0) return null
    const p = position
    const room = fix ? keptBytes() < BUDGET : readyBytes < BUDGET
    if (p < nSeg && p <= latest + lookahead && room) return p
    return null
  }

  const clients = [{ id: 0, next: 0, pending: null, lead: 0, buffer: avBuffer }]
  if (sound) clients.push({ id: 1, next: 0, pending: null, lead: 45, buffer: 12 })
  const deliver = k => {
    const ids = waiters.get(k); waiters.delete(k); if (wanted === k) wanted = null
    for (const c of clients) if (ids && ids.has(c.id) && c.pending === k) { c.pending = null; c.next = k + 1 }
  }
  const request = (c, n, t) => {
    latest = n; recent.push({ n, at: t }); noteReader(n, t)
    if (ready.has(n)) { trim(t); c.next = n + 1; return }
    if (!waiters.has(n)) waiters.set(n, new Set())
    waiters.get(n).add(c.id); wanted = n; c.pending = n
  }

  let t = 0, playhead = 0, busyUntil = 0, job = null, stall = 0, watched = 0
  const plan = [...seeks]
  const dt = 0.05, end = nSeg * segDur - 1
  while (watched < minutes * 60 - 5 && playhead < end && t < minutes * 60 * 4) {
    if (plan.length && watched >= plan[0].after) {
      const s = plan.shift(); playhead = s.to
      for (const c of clients) { c.next = Math.floor((playhead + c.lead) / segDur); c.pending = null }
      waiters.clear(); wanted = null
    }
    if (job !== null && t >= busyUntil) {
      const k = job; job = null
      if (!ready.has(k)) { ready.set(k, true); readyBytes += segBytes }
      deliver(k); trim(t); position = k + 1
      maxReady = Math.max(maxReady, readyBytes)
    }
    if (job === null) {
      const k = nextTarget()
      if (k !== null) { const got = readSegment(k); job = k; busyUntil = t + got / linkBps + 0.03 }
    }
    for (const c of clients) {
      if (c.pending !== null) continue
      const target = playhead + c.lead
      if (c.next < nSeg && c.next * segDur - target < c.buffer) request(c, c.next, t)
    }
    const av = clients[0]
    if (Math.floor(playhead / segDur) < av.next && Math.floor(playhead / segDur) >= av.next - 200) { playhead += dt; watched += dt } else stall += dt
    t += dt
  }
  return { extraPct: Math.round((network / ((watched / segDur) * segBytes) - 1) * 100), stallS: Math.round(stall), peakMB: Math.round(maxReady / 1048576) }
}

const rows = []
const scenarios = {
  straight: [],
  seeks: [{ after: 600, to: 1200 }, { after: 900, to: 700 }, { after: 1200, to: 2000 }]
}
for (const [name, seeks] of Object.entries(scenarios)) for (const sound of [false, true]) for (const mbps of [5, 8, 12, 20, 40]) {
  const a = run({ fix: false, mbps, sound, seeks }), b = run({ fix: true, mbps, sound, seeks })
  rows.push({ scenario: name, sound, mbps, mainExtra: a.extraPct + '%', fixExtra: b.extraPct + '%', mainStall: a.stallS, fixStall: b.stallS, mainPeakMB: a.peakMB, fixPeakMB: b.peakMB })
}
console.table(rows)


