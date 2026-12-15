// Downloads the FFmpeg build Vela ships with into resources/ffmpeg/:
// ffmpeg.exe, ffprobe.exe and their DLLs from BtbN's LGPL "shared" build
// (FFmpeg 9.1 branch). Vela uses it to play Torrentio files whose audio
// Chromium can't decode: the video is copied, only the audio is converted.
//
//   node scripts/fetch-ffmpeg.mjs           (skips if already present)
//   node scripts/fetch-ffmpeg.mjs --force
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const NAME = 'ffmpeg-n9.1-latest-win64-lgpl-shared-9.1'
const URL_ = process.env.VELA_FFMPEG_URL ?? `https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/${NAME}.zip`
const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const target = join(root, 'resources', 'ffmpeg')
// ffplay isn't needed; everything else in bin/ is (ffmpeg.exe links every DLL).
const SKIP = new Set(['ffplay.exe'])

if (existsSync(join(target, 'ffmpeg.exe')) && existsSync(join(target, 'ffprobe.exe')) && !process.argv.includes('--force')) {
  console.log('FFmpeg already in resources/ffmpeg')
  process.exit(0)
}

console.log('Downloading', URL_)
const res = await fetch(URL_, { redirect: 'follow' })
if (!res.ok) throw new Error(`Download failed: HTTP ${res.status}`)
const zip = Buffer.from(await res.arrayBuffer())
console.log(`${(zip.length / 1048576).toFixed(1)} MB, sha256 ${createHash('sha256').update(zip).digest('hex')}`)

const work = join(tmpdir(), `vela-ffmpeg-${process.pid}`)
rmSync(work, { recursive: true, force: true })
mkdirSync(work, { recursive: true })
try {
  writeFileSync(join(work, 'ffmpeg.zip'), zip)
  // bsdtar (tar.exe, built into Windows 10+) reads zip files.
  execFileSync('tar', ['-xf', 'ffmpeg.zip'], { cwd: work, stdio: 'inherit' })
  const top = readdirSync(work).find(n => n.startsWith('ffmpeg-') && !n.endsWith('.zip'))
  if (!top) throw new Error('Unexpected archive layout')
  rmSync(target, { recursive: true, force: true })
  mkdirSync(target, { recursive: true })
  for (const f of readdirSync(join(work, top, 'bin'))) if (!SKIP.has(f)) cpSync(join(work, top, 'bin', f), join(target, f))
  cpSync(join(work, top, 'LICENSE.txt'), join(target, 'LICENSE.txt'))
  writeFileSync(join(target, 'SOURCE.txt'),
    'FFmpeg (https://ffmpeg.org) is licensed under the GNU LGPL v2.1 or later; see LICENSE.txt.\n' +
    `These binaries are the unmodified "${NAME}" build from https://github.com/BtbN/FFmpeg-Builds,\n` +
    'whose build scripts and source references are published there.\n')
  console.log('FFmpeg ready:', readdirSync(target).join(', '))
} finally {
  rmSync(work, { recursive: true, force: true })
}
