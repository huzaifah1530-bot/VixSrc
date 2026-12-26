// The FFmpeg build Vela ships (resources/ffmpeg, fetched by
// scripts/fetch-ffmpeg.mjs) and what Vela asks of it: probing a remote file's
// tracks, and deciding whether Chromium can play the file as it is.
import { app } from 'electron'
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { DESKTOP_UA } from '../http'

export function ffmpegDir(): string | null {
  const dir = process.env.VELA_FFMPEG_DIR
    ?? (app.isPackaged ? join(process.resourcesPath, 'ffmpeg') : join(app.getAppPath(), 'resources', 'ffmpeg'))
  return existsSync(join(dir, 'ffmpeg.exe')) || existsSync(join(dir, 'ffmpeg')) ? dir : null
}
export const ffmpegBin = (dir: string, name: 'ffmpeg' | 'ffprobe') => join(dir, process.platform === 'win32' ? `${name}.exe` : name)

export interface ProbeStream {
  index: number
  codec_type: 'video' | 'audio' | 'subtitle' | 'attachment' | 'data'
  codec_name?: string
  profile?: string
  pix_fmt?: string
  channels?: number
  /** "5.1(side)", "stereo" */
  channel_layout?: string
  /** "24000/1001" */
  avg_frame_rate?: string
  r_frame_rate?: string
  tags?: { language?: string; title?: string }
  disposition?: Record<string, number>
}
export interface Probe {
  format: { format_name: string; duration?: string }
  streams: ProbeStream[]
}

export function probe(url: string): Promise<Probe> {
  const dir = ffmpegDir()
  if (!dir) return Promise.reject(new Error('FFmpeg is missing from this install.'))
  return new Promise((resolve, reject) => {
    execFile(ffmpegBin(dir, 'ffprobe'), [
      '-v', 'error', '-user_agent', DESKTOP_UA, '-print_format', 'json', '-show_format', '-show_streams', url
    ], { timeout: 30_000, maxBuffer: 8 * 1024 * 1024, windowsHide: true }, (err, stdout) => {
      if (err) { reject(new Error('Couldn’t read this file’s tracks.')); return }
      try { resolve(JSON.parse(stdout) as Probe) } catch { reject(new Error('Couldn’t read this file’s tracks.')) }
    })
  })
}

/** Audio Chromium decodes. Anything else (AC3, E-AC3, DTS, TrueHD…) plays silently. */
const CHROMIUM_AUDIO = new Set(['aac', 'opus', 'mp3', 'flac', 'vorbis'])
/** Video Chromium decodes (HEVC needs hardware support, which current GPUs have). */
const CHROMIUM_VIDEO = new Set(['h264', 'hevc', 'av1', 'vp9', 'vp8'])
const ENGLISH = /^(en|eng|english)$/i
const EXTRA_TRACK = /commentary|description|descriptive|director/i

export interface PlaybackPlan {
  /** Chromium plays the file as it is. */
  direct: boolean
  container: string
  duration: number
  video: ProbeStream
  audio: ProbeStream | null
  /** Audio to convert to AAC (false: copied as it is). */
  convertAudio: boolean
  /** Text subtitle tracks in the file. */
  subtitles: ProbeStream[]
  /** Frames per second of the video, when FFprobe knows it. */
  fps: number | null
}

/** "24000/1001" → 23.976; null for "0/0" and the like. */
function frameRate(rate: string | undefined): number | null {
  const [n, d = '1'] = (rate ?? '').split('/')
  const fps = Number(n) / Number(d)
  return Number.isFinite(fps) && fps > 1 && fps < 200 ? fps : null
}

/** The track a viewer wants: English and not a commentary, else the default, else the first. */
function pickAudio(tracks: ProbeStream[]): ProbeStream | null {
  const main = tracks.filter(t => !EXTRA_TRACK.test(t.tags?.title ?? '') && !t.disposition?.comment && !t.disposition?.visual_impaired)
  const pool = main.length ? main : tracks
  return pool.find(t => ENGLISH.test(t.tags?.language ?? '') && t.disposition?.default)
    ?? pool.find(t => ENGLISH.test(t.tags?.language ?? ''))
    ?? pool.find(t => t.disposition?.default)
    ?? pool[0] ?? null
}

export function planPlayback(p: Probe): PlaybackPlan {
  const container = p.format.format_name ?? ''
  const video = p.streams.find(s => s.codec_type === 'video' && !s.disposition?.attached_pic)
  if (!video) throw new Error('This file has no video.')
  const codec = video.codec_name ?? ''
  if (!CHROMIUM_VIDEO.has(codec)) throw new Error(`Vela can’t play ${codec.toUpperCase() || 'this'} video.`)
  // Chromium has no decoder for 10-bit H.264 ("Hi10P", common in anime encodes).
  if (codec === 'h264' && /10/.test(video.pix_fmt ?? '')) throw new Error('Vela can’t play 10-bit H.264 video.')
  const audioTracks = p.streams.filter(s => s.codec_type === 'audio')
  const audio = pickAudio(audioTracks)
  const audioOk = !audio || CHROMIUM_AUDIO.has(audio.codec_name ?? '')
  // Chromium plays a file's first audio track, so a wanted track further down needs FFmpeg too.
  const firstAudio = !audio || audioTracks[0] === audio
  const containerOk = /matroska|webm|mp4|mov/.test(container)
  const fps = frameRate(video.avg_frame_rate) ?? frameRate(video.r_frame_rate)
  return {
    fps,
    direct: containerOk && audioOk && firstAudio,
    container,
    duration: Number(p.format.duration) || 0,
    video,
    audio,
    convertAudio: !!audio && !['aac', 'mp3'].includes(audio.codec_name ?? ''),
    subtitles: p.streams.filter(s => s.codec_type === 'subtitle' && ['subrip', 'ass', 'ssa', 'mov_text', 'webvtt', 'text'].includes(s.codec_name ?? ''))
  }
}
