// npm run test:subsync - the subtitle aligner (src/main/subtitles/align.ts) on made-up speech:
// a constant offset, NTSC and PAL drift, both at once, lines missing and extra, and a subtitle that doesn't
// belong to the file at all (which must not be "aligned").
import assert from 'node:assert/strict'
import { acceptable, align, anchorFor, anchorsFor, lineActivity, RATE, RATIOS, speechActivity, toVideoTime, type RefWindow, type Span } from '../src/main/subtitles/align'

let seed = 7
const random = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff)

/** Lines of dialogue over `duration` seconds: 0.8–5 s each, 0.3–6 s apart. */
function dialogue(duration: number): Span[] {
  const out: Span[] = []
  for (let t = 2 + random() * 5; t < duration - 6; ) {
    const len = 0.8 + random() * 4.2
    out.push({ start: t, end: t + len })
    t += len + 0.3 + random() * 5.7
  }
  return out
}

/** The sound of `lines` as 8 kHz PCM between `from` and `from + seconds`: noise in the gaps, louder "speech" in lines. */
function sound(lines: Span[], from: number, seconds: number, rate = 8000): Int16Array {
  const out = new Int16Array(Math.round(seconds * rate))
  for (let i = 0; i < out.length; i++) out[i] = (random() - 0.5) * 300
  for (const l of lines) {
    const a = Math.max(0, Math.round((l.start - from) * rate)), b = Math.min(out.length, Math.round((l.end - from) * rate))
    for (let i = a; i < b; i++) {
      // Syllables: the level rises and falls about 5 times a second.
      const envelope = 0.4 + 0.6 * Math.abs(Math.sin(Math.PI * 5 * (i / rate)))
      out[i] += (random() - 0.5) * 12000 * envelope
    }
  }
  return out
}

const DURATION = 2700 // a 45-minute episode
const WINDOW = 60
const starts = [120, 0.3 * DURATION, 0.55 * DURATION, 0.8 * DURATION]

function speechWindows(spoken: Span[]): RefWindow[] {
  return starts.map(start => ({ start, kind: 'speech' as const, values: speechActivity(sound(spoken, start, WINDOW), 8000) }))
}

/** The subtitle a release with s = scale·v + offset would have, with some lines dropped and some added. */
function subtitleFor(spoken: Span[], scale: number, offset: number, drop = 0.1, extra = 0.05): Span[] {
  const out: Span[] = []
  for (const l of spoken) {
    if (random() < drop) continue
    // Subtitle lines start a little before the voice and linger a little after.
    out.push({ start: scale * (l.start - 0.1) + offset, end: scale * (l.end + 0.4) + offset })
    if (random() < extra) out.push({ start: scale * (l.end + 1) + offset, end: scale * (l.end + 2.5) + offset })
  }
  return out
}

const spoken = dialogue(DURATION)
const windows = speechWindows(spoken)
const opts = { maxShift: 300, ratios: RATIOS }
let failures = 0

async function check(name: string, scale: number, offset: number) {
  const subs = subtitleFor(spoken, scale, offset)
  const started = Date.now()
  const a = await align(windows, subs, opts)
  const ms = Date.now() - started
  try {
    assert.ok(a, 'no alignment')
    assert.ok(acceptable(a), `not confident enough: confidence ${a.confidence.toFixed(1)}, margin ${a.margin.toFixed(2)}`)
    assert.ok(Math.abs(a.scale - scale) < 1e-9, `scale ${a.scale} (${a.label}), wanted ${scale}`)
    // Within 2 bins (plus the lines' lead) at the start and at the end of the episode.
    for (const v of [60, DURATION - 60]) {
      const s = scale * v + offset
      const err = toVideoTime(a, s) - v
      assert.ok(Math.abs(err) < 2 / RATE + 0.15, `${err.toFixed(3)} s off at ${v} s`)
    }
    console.log(`  ok  ${name}: scale ${a.scale.toFixed(5)}, offset ${a.offset.toFixed(2)} s, confidence ${a.confidence.toFixed(1)}, margin ${a.margin.toFixed(2)} (${ms} ms)`)
  } catch (err) {
    failures++
    console.log(`  FAIL ${name}: ${(err as Error).message}`, a ? { scale: a.scale, offset: a.offset, confidence: a.confidence, margin: a.margin, windows: a.windowOffsets } : '')
  }
}

async function main() {
  console.log('aligner')
  await check('already in sync', 1, 0)
  await check('2.5 s late', 1, 2.5)
  await check('41 s early (a longer opening)', 1, -41)
  await check('made for 24 fps (NTSC drift)', 1000 / 1001, 0)
  await check('made for 23.976 on a 24 fps file, 3 s late', 1001 / 1000, 3)
  await check('PAL speed-up, 1.2 s early', 24000 / 1001 / 25, -1.2)
  await check('PAL the other way, 10 s late', 25 / (24000 / 1001), 10)

  // Another episode's subtitle: no offset or speed should look convincing.
  const other = subtitleFor(dialogue(DURATION), 1, 0)
  const wrong = await align(windows, other, opts)
  if (acceptable(wrong)) { failures++; console.log(`  FAIL another episode's subtitle was accepted (confidence ${wrong.confidence.toFixed(1)}, margin ${wrong.margin.toFixed(2)})`) }
  else console.log(`  ok  another episode's subtitle is rejected (confidence ${wrong?.confidence.toFixed(1)}, margin ${wrong?.margin.toFixed(2)})`)

  // Silence: nothing to line up with.
  const silent = starts.map(start => ({ start, kind: 'speech' as const, values: speechActivity(new Int16Array(WINDOW * 8000), 8000) }))
  const none = await align(silent, subtitleFor(spoken, 1, 0), opts)
  if (none !== null && acceptable(none)) { failures++; console.log('  FAIL silence was aligned') } else console.log('  ok  silence gives no alignment')

  // The file's own subtitle track as the reference.
  const own = starts.map(start => ({ start, kind: 'subtitles' as const, values: lineActivity(subtitleFor(spoken, 1, 0, 0.05, 0), start, WINDOW) }))
  const viaTrack = await align(own, subtitleFor(spoken, 1000 / 1001, 4), opts)
  if (acceptable(viaTrack) && Math.abs(viaTrack.scale - 1000 / 1001) < 1e-9 && Math.abs(viaTrack.offset - 4) < 0.1) console.log(`  ok  against the file's own track: offset ${viaTrack.offset.toFixed(2)} s, confidence ${viaTrack.confidence.toFixed(1)}`)
  else { failures++; console.log('  FAIL against the file\'s own track', viaTrack) }

  // The Loki case: seven minutes heard, three of them music or quiet (nothing in them matches), four agree.
  {
    const starts7 = [120, 480, 860, 1250, 1580, 2000, 2300]
    const quiet = new Set([480, 1250, 2000])
    const seven = starts7.map(start => ({
      start, kind: 'speech' as const,
      values: speechActivity(quiet.has(start) ? sound(dialogue(WINDOW), 0, WINDOW) : sound(spoken, start, WINDOW), 8000)
    }))
    const a = await align(seven, subtitleFor(spoken, 1000 / 1001, 3), opts)
    if (acceptable(a) && Math.abs(a.scale - 1000 / 1001) < 1e-9 && Math.abs(a.offset - 3) < 0.15) console.log(`  ok  four of seven minutes agreeing is enough (${a.agree}/${a.windowOffsets.length} agree, offset ${a.offset.toFixed(2)} s)`)
    else { failures++; console.log('  FAIL four of seven minutes agreeing', a && { agree: a.agree, voting: a.windowOffsets.length, offset: a.offset, scale: a.scale, confidence: a.confidence }) }
  }

  // Another episode's subtitle against ten minutes heard: still not used.
  {
    const ten = Array.from({ length: 10 }, (_, i) => 100 + i * 255).map(start => ({ start, kind: 'speech' as const, values: speechActivity(sound(spoken, start, WINDOW), 8000) }))
    for (let k = 0; k < 3; k++) {
      const a = await align(ten, subtitleFor(dialogue(DURATION), 1, 0), opts)
      if (acceptable(a)) { failures++; console.log(`  FAIL another episode's subtitle was used with ten minutes heard (${a.agree}/${a.windowOffsets.length} agree)`) }
      else console.log(`  ok  another episode's subtitle is rejected with ten minutes heard (${a?.agree}/${a?.windowOffsets.length} agree, confidence ${a?.confidence.toFixed(1)})`)
    }
  }

  // A different cut: the subtitle has 5 s more before a scene at 1700 s. The pair heard after a seek to 2160 s
  // gets its own timing, and the lines on each side land right.
  {
    const cutAt = 1700
    const cut: Span[] = subtitleFor(spoken, 1, 0, 0.05, 0).map(c => (c.start >= cutAt ? { start: c.start + 5, end: c.end + 5 } : c))
    // After the seek, the pair and the next minute heard (pairs come closer together where nothing fits).
    const heardAt = [120, 180, 810, 1485, 1545, 2160, 2220, 2280]
    const windows = heardAt.map(start => ({ start, kind: 'speech' as const, values: speechActivity(sound(spoken, start, WINDOW), 8000) }))
    const { anchors } = await anchorsFor(windows, cut, opts)
    const at = (v: number) => {
      const s = v >= cutAt ? v + 5 : v
      return toVideoTime(anchorFor(anchors, s, WINDOW), s) - v
    }
    // Between the last minute heard before the cut (1545–1605 s) and the first after it (2160 s) nothing says where
    // the cut is: the parts meet halfway (about 1880 s). Lines away from that are checked.
    const errs = [300, 900, 1500, 1650, 2000, 2200, 2600].map(v => +at(v).toFixed(2))
    if (anchors.length === 2 && errs.every(e => Math.abs(e) < 0.3)) console.log(`  ok  a different cut gets two timings (${anchors.map(a => a.offset.toFixed(2)).join(' s, ')} s); lines off by ${errs.join(', ')} s`)
    else { failures++; console.log('  FAIL a different cut', anchors.map(a => ({ offset: a.offset, local: a.local, windows: a.windows })), errs) }
  }

  if (failures) { console.log(`\n${failures} failed`); process.exit(1) }
  console.log('\nall passed')
}
main()
