// One line per playback event (cache, remux runs, subtitle reads), so a
// session's network use can be traced afterwards: what started each request
// to the tunnel and why it stopped. Written to the console, and to
// <userData>/logs/playback.log once main has said where that is.
import { appendFile, mkdirSync, renameSync, statSync } from 'node:fs'
import { join } from 'node:path'

const MAX_BYTES = 5 * 1024 * 1024
let file: string | null = null
let quiet = false

/** Where the log file goes (called once main knows its folders). */
export function setMediaLogDir(dir: string) {
  try {
    mkdirSync(dir, { recursive: true })
    file = join(dir, 'playback.log')
  } catch { file = null }
}

/** Tests turn the console copy off. */
export function setMediaLogQuiet(on: boolean) { quiet = on }

export function mediaLog(event: string, fields: Record<string, unknown> = {}) {
  const line = `${new Date().toISOString()} ${event} ${JSON.stringify(fields)}`
  if (!quiet) console.info('[media]', line)
  if (!file) return
  const target = file
  try {
    if ((statSync(target, { throwIfNoEntry: false })?.size ?? 0) > MAX_BYTES) renameSync(target, target + '.1')
  } catch { /* next time */ }
  appendFile(target, line + '\n', () => {})
}
