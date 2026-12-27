// Native player: <video> + hls.js with custom Vela controls. Mirrors the
// iOS player redesign: Quality / Server / Captions menus top-right, skip +
// play/pause centre, thickening timeline, hold for 2×, Next Episode in the
// last five minutes. Falls back to the server's web player in a sandboxed
// <webview> when no direct stream can be resolved.
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import Hls from 'hls.js'
import { Icon } from '@/components/Icon'
import { NOT_CACHED, recordProgress, sourcePending, usePlayer } from '@/stores/player'
import { useSettings } from '@/stores/settings'
import { serverLabel, shownServerIndices, useDebridLink } from '@/stores/debridLink'
import { captionAt, parseVtt, syncEta, syncState, type Cue, type SubtitleSync } from '@/lib/vtt'
import { SyncNotice } from './SyncNotice'
import { cx, formatTime, sourceName } from '@/lib/format'
import { imageUrl } from '@/lib/tmdb'
import { registerPlayer } from '@/lib/remote'
import { party, partyActive, useParty } from '@/lib/party'
import { PartyButton, PartyPanel } from '../party/PartyPanel'
import { useIntroSkip } from './useIntroSkip'
import { AutoCaptionSession, type CaptionLanguage, type GeneratedCaptionState } from './autoCaptions'
import { useZoom } from './useZoom'
import { useSystemCaptionStyle } from './useSystemCaptionStyle'
import { PlayerSettingsMenu, type SettingsPage } from './PlayerSettingsMenu'
import { guardPartyLeave } from '../party/ConfirmDialog'
import { CAPTION_SIZES } from '@/stores/settings'
import { useDock } from '@/stores/dock'
import { activeSegments, describeTiming, titleKey, titleSettingsOf, useTitleSettings } from '@/stores/titleSettings'
import { useSegmentStatus } from '@/stores/segmentStatus'
import { bestCaption } from '@/lib/captionLanguage'
import { SegmentRecorder } from './SegmentRecorder'
import { CaptionOffsetControl } from '../titlesettings/CaptionOffsetControl'
import { openTitleSettings, titleKind } from '../titlesettings/TitleSettingsDialog'
import { useRecorderRequest } from '../titlesettings/recorderRequest'
import { useDockLayout } from './useDockLayout'
import { SourceDetails, torrentioSections } from './sourceMenu'
import { currentConnection } from '@/lib/recommend'
import { serverKey } from '@shared/sync'
import { slowWarning } from '@shared/resumeWarning'
import { CopyDetailsButton } from '@/components/Media'
import { itemLine } from '@/lib/errorReport'

type Caption =
  | { kind: 'off' }
  | { kind: 'external'; index: number }
  | { kind: 'hls'; index: number }
  | { kind: 'generated'; language: CaptionLanguage; translate: boolean }
const captionPreferenceKey = 'vela_caption_preference'
let captionPreference: { kind: Caption['kind']; label?: string; index?: number; language?: CaptionLanguage; translate?: boolean } | null = (() => {
  try {
    const saved = JSON.parse(localStorage.getItem(captionPreferenceKey) ?? 'null')
    return saved && ['off', 'external', 'hls', 'generated'].includes(saved.kind) ? saved : null
  } catch { return null }
})()

/** The last captions that were on, so the Captions button can turn them back on. */
const lastCaptionKey = 'vela_caption_last'
let lastCaption: typeof captionPreference = (() => {
  try {
    const saved = JSON.parse(localStorage.getItem(lastCaptionKey) ?? 'null')
    return saved && ['external', 'hls', 'generated'].includes(saved.kind) ? saved : null
  } catch { return null }
})()

/** Rotation stays where the user left it for the rest of the session. */
let sessionRotation = 0

type SkipSide = 'left' | 'right'
type SkipFxState = { amount: number; key: number; leaving?: boolean }

const generatedLabel = (language: CaptionLanguage, translate: boolean) =>
  language === 'ja' ? (translate ? 'Auto-generated · Japanese → English' : 'Auto-generated · Japanese') : 'Auto-generated · English'

/** Probed streams say what they are; others are guessed from the URL. */
/** How far the video is buffered, unbroken, from where it is playing: what has been downloaded and not yet played. */
function bufferedEnd(v: HTMLVideoElement): number {
  const t = v.currentTime
  let end = t
  for (let i = 0; i < v.buffered.length; i++) if (v.buffered.start(i) <= end + 0.5 && v.buffered.end(i) > end) end = v.buffered.end(i)
  return end
}

function sourceIsHls(source: { format?: string; url: string }): boolean {
  return source.format
    ? source.format === 'hls'
    : /\.m3u8|\/hls|playlist|master/i.test(source.url) || !/\.(mp4|webm|mov|mkv)(\?|$)/i.test(source.url)
}

/** What Vela did to a third-party track's timing, for the Caption timing panel. */
function autoSyncNote(s: SubtitleSync | 'pending' | 'unsure'): string {
  if (s === 'pending') return 'Lining these captions up with the dialogue…'
  if (s === 'unsure') return 'Couldn’t line these captions up, so they play as downloaded. Another track may fit better.'
  const parts = [Math.abs(s.shift) >= 0.05 ? `moved ${describeTiming(s.shift)}` : '', s.speed ? 'speed adjusted' : ''].filter(Boolean)
  const what = parts.length ? ` (${parts.join(', ')})` : ''
  const cut = s.parts > 1 ? ' They’re timed in parts, for a different cut of the video.' : ''
  return parts.length ? `Lined up with ${s.via === 'subtitles' ? 'the video’s own captions' : 'the dialogue'}${what}.${cut}` : `Already in time with the dialogue.${cut}`
}

/** A playback error in the viewer's words; the raw text goes in the report. */
function playerProblem(raw: string, anime: boolean, offline: boolean): { title: string; message: string } {
  const is = (re: RegExp) => re.test(raw)
  if (is(/no (anime )?servers configured/i)) return { title: 'No servers to play from', message: anime ? 'Add one in Settings › Anime.' : 'Add one in Settings › Servers.' }
  if (raw.endsWith(NOT_CACHED) || is(/doesn.t have this yet/i)) return { title: 'This isn’t ready to stream yet', message: 'Try another server, or try again later.' }
  if (is(/above that, so none can play/i)) return { title: 'Your Vela Tunnel password can’t play this', message: 'Every source is above its streaming limit. Try another server.' }
  if (offline || is(/^Downloads:|download wouldn.t play/i)) return { title: 'This download won’t play', message: 'Delete it, then download another source.' }
  if (is(/none of the .*would play/i)) return { title: 'None of the sources would play', message: 'Try another server.' }
  if (is(/couldn.t find this title on/i)) return { title: 'This anime isn’t on this server', message: 'Try another anime server.' }
  if (is(/episode isn.t available/i)) return { title: 'This episode isn’t on this server', message: 'Try another server.' }
  if (is(/choose an episode/i)) return { title: 'Choose an episode first', message: '' }
  if (is(/imdb/i)) return { title: 'This title can’t play on this server', message: 'Try another server.' }
  if (is(/audio format/i)) return { title: 'This source’s sound can’t play', message: 'Choose another source.' }
  if (is(/ERR_(NAME_NOT_RESOLVED|CONNECTION_\w+|ADDRESS_UNREACHABLE|TIMED_OUT|INTERNET_DISCONNECTED|NETWORK_CHANGED)/)) return { title: 'Couldn’t reach this server', message: 'Check your connection, or try another server.' }
  return { title: 'Couldn’t play this', message: 'Try again, or try another server.' }
}

/** The skip button's words: what it skips (a recorded segment keeps its own name). */
const SKIP_WORDS: Record<string, string> = { intro: 'Skip intro', recap: 'Skip recap', outro: 'Skip credits', credits: 'Skip credits', preview: 'Skip preview' }

export function Player() {
  const p = usePlayer()
  const servers = useSettings(s => (p.kind === 'anime' ? s.animeServers : s.servers))
  const debridVia = useDebridLink(s => s.via)
  const seekInterval = useSettings(s => s.seekInterval)
  const volume = useSettings(s => s.volume)
  const muted = useSettings(s => s.muted)
  const setSettings = useSettings(s => s.set)
  const captionScale = useSettings(s => s.captionScale ?? 1)
  const partyWaiting = useParty(s => s.waitingOn)
  const partyStatus = useParty(s => (s.active ? s.status : 'closed'))
  const partyLocked = useParty(s => s.active && !s.canControl)

  const root = useRef<HTMLDivElement>(null)
  // The server's own page, when no stream could be found. If the page itself won't load, say so instead of
  // leaving a black box.
  const embedRef = useCallback((el: HTMLElement | null) => {
    if (!el) return
    const url = el.getAttribute('src')
    el.addEventListener('did-fail-load', (e: Event) => {
      const f = e as Event & { errorCode: number; errorDescription: string; validatedURL: string; isMainFrame: boolean }
      if (!f.isMainFrame || f.errorCode === -3) return // -3: aborted by a redirect or a new load
      if (usePlayer.getState().embedUrl !== url) return
      usePlayer.setState({ embedUrl: null, resolving: false, status: null, error: `Server page: ${f.errorDescription || 'error ' + f.errorCode} (${f.validatedURL})` })
    })
  }, [])
  const video = useRef<HTMLVideoElement>(null)
  const hls = useRef<Hls | null>(null)
  const started = useRef(false)
  /** The file whose full-screen details page is open. */
  const [detailsIndex, setDetailsIndex] = useState<number | null>(null)

  const [playing, setPlaying] = useState(false)
  const [time, setTime] = useState(0)
  const [duration, setDuration] = useState(0)
  const [buffered, setBuffered] = useState(0)
  const [waiting, setWaiting] = useState(false)
  const [controls, setControls] = useState(true)
  const [scrub, setScrub] = useState<number | null>(null)
  const [fullscreen, setFullscreen] = useState(false)
  const [fast, setFast] = useState(false)
  const [fastBadge, setFastBadge] = useState(false)
  /** The resume cache's slow-connection warning, sliding in from the top like the 2× badge. */
  const [slow, setSlow] = useState<{ text: string; leaving: boolean } | null>(null)
  // Each side has its own skip indicator, so a left skip never slides into a
  // right one: they fade in and out independently.
  const [skipFx, setSkipFx] = useState<Record<SkipSide, SkipFxState | null>>({ left: null, right: null })
  const [playFx, setPlayFx] = useState<{ playing: boolean; key: number } | null>(null)
  const [rotation, setRotation] = useState(sessionRotation)
  const rotateClockwise = useSettings(s => s.rotateClockwise ?? true)
  const minimized = p.minimized
  const zoom = useZoom(root, video, rotation)
  const captionStyle = useSystemCaptionStyle()
  // Inline on the details page (the picture slot), or full window.
  const slotEl = useDock(s => s.el)
  const docked = p.docked && !minimized && !!slotEl
  const compact = docked && !fullscreen
  // The show's own settings (Show Settings): default captions, caption timing, next episode.
  const savedTitle = useTitleSettings(s => (p.item ? s.byTitle[titleKey(p.item)] : undefined))
  const titleSettings = savedTitle && p.item ? titleSettingsOf(p.item) : null
  const captionOffset = titleSettings?.captionTiming.enabled ? titleSettings.captionTiming.offset : 0
  const captionOffsetRef = useRef(0)
  captionOffsetRef.current = captionOffset
  const [recording, setRecording] = useState(false)
  const [segmentsReadable, setSegmentsReadable] = useState(false)
  const [titleMatch, setTitleMatch] = useState<{ label: string; confidence: number } | null>(null)
  const pendingTitleLanguage = useRef<{ language: string; label?: string; minimum: number } | null>(null)
  const [spin, setSpin] = useState<{ back: number; fwd: number }>({ back: 0, fwd: 0 })
  const [caption, setCaption] = useState<Caption>({ kind: 'off' })
  const [cues, setCues] = useState<Cue[]>([])
  // Third-party captions on a Torrentio file are lined up with it by main: how, or 'pending' while it listens.
  const [autoSync, setAutoSync] = useState<SubtitleSync | 'pending' | 'unsure' | null>(null)
  /** While it listens: about how long until it's done (see SyncNotice). */
  const [autoSyncEta, setAutoSyncEta] = useState<{ seconds: number; waits: boolean } | null>(null)
  const [hlsTracks, setHlsTracks] = useState<string[]>([])
  const [hlsCaption, setHlsCaption] = useState<string | null>(null)
  const [genCues, setGenCues] = useState<Cue[]>([])
  const [genState, setGenState] = useState<GeneratedCaptionState>({ status: 'idle' })

  const source = p.sources[p.sourceIndex]
  const native = !!source

  // While a video is open (playing or paused, full size or docked), the window isn't slowed down when it's covered or
  // in the background: hls.js loads on timers, and a slowed one let the buffer run out behind another window.
  useEffect(() => {
    if (!native) return
    window.vela.window.setPlaybackActive(true)
    return () => window.vela.window.setPlaybackActive(false)
  }, [native])
  // Everything the Captions menu can pick (Torrentio's third-party tracks are already in the source).
  const subtitles = useMemo(() => [...(source?.subtitles ?? []), ...(source && !source.debrid ? p.thirdParty : [])], [source, p.thirdParty])
  const chooseCaption = (choice: Caption) => {
    captionPreference = choice.kind === 'external'
      ? { kind: 'external', label: subtitles[choice.index]?.label, index: choice.index }
      : choice.kind === 'hls'
        ? { kind: 'hls', label: hlsTracks[choice.index], index: choice.index }
        : choice.kind === 'generated'
          ? { kind: 'generated', language: choice.language, translate: choice.translate }
          : { kind: 'off' }
    localStorage.setItem(captionPreferenceKey, JSON.stringify(captionPreference))
    if (captionPreference.kind !== 'off') {
      lastCaption = captionPreference
      localStorage.setItem(lastCaptionKey, JSON.stringify(lastCaption))
    }
    setCaption(choice)
  }

  /**
   * The captions a source starts with: the show's own default, else the remembered choice, else the subtitled
   * track. Remembers what it picked for that load (see the takeover effect below).
   */
  const autoPicked = useRef<{ token: number; tracks: number; caption: Caption | null } | null>(null)
  const pickCaptions = (src: NonNullable<typeof source>) => {
    // Soft subs switch on automatically for the subtitled track only.
    const english = src.subtitles.findIndex(t => /english/i.test(t.label))
    let next: Caption | null = null
    if (applyTitleCaption(src.subtitles.map(t => t.label))) {
      // The show's own default captions are on: they decide.
    } else if (captionPreference?.kind === 'external') {
      const match = src.subtitles.findIndex(t => t.label === captionPreference?.label)
      const index = match >= 0 ? match : captionPreference.index ?? -1
      next = index >= 0 && index < src.subtitles.length ? { kind: 'external', index } : { kind: 'off' }
    } else if (captionPreference?.kind === 'hls') {
      next = { kind: 'hls', index: captionPreference.index ?? 0 }
    } else if (captionPreference?.kind === 'generated') {
      // Japanese is only offered for anime; anything else falls back to English.
      const japanese = captionPreference.language === 'ja' && p.kind === 'anime'
      next = { kind: 'generated', language: japanese ? 'ja' : 'en', translate: japanese && !!captionPreference.translate }
    } else if (captionPreference?.kind === 'off') {
      next = { kind: 'off' }
    } else {
      next = src.audio === 'Sub' && src.subtitles.length ? { kind: 'external', index: Math.max(0, english) } : { kind: 'off' }
    }
    if (next) setCaption(next)
    autoPicked.current = { token: p.loadToken, tracks: src.subtitles.length, caption: next }
  }

  /**
   * The show's default captions (Show Settings), when it has them on: picks
   * the track in this episode that best fits. True when it chose captions.
   * A language not among the video's own tracks may still turn up in the
   * stream's tracks, which arrive later (`pendingTitleLanguage`).
   */
  const applyTitleCaption = (labels: string[], hlsNames: string[] = []): boolean => {
    pendingTitleLanguage.current = null
    setTitleMatch(null)
    const tc = titleSettingsOf(usePlayer.getState().item)?.caption
    if (!tc?.enabled) return false
    const c = tc.choice
    if (c.kind === 'off') { setCaption({ kind: 'off' }); return true }
    if (c.kind === 'generated') {
      const japanese = c.language === 'ja' && p.kind === 'anime'
      setCaption({ kind: 'generated', language: japanese ? 'ja' : 'en', translate: japanese && c.translate })
      return true
    }
    const external = bestCaption(labels, c.language, c.label, tc.minimumConfidence)
    if (external) { setTitleMatch({ label: external.label, confidence: external.confidence }); setCaption({ kind: 'external', index: external.index }); return true }
    const stream = bestCaption(hlsNames, c.language, c.label, tc.minimumConfidence)
    if (stream) { setTitleMatch({ label: stream.label, confidence: stream.confidence }); setCaption({ kind: 'hls', index: stream.index }); return true }
    pendingTitleLanguage.current = { language: c.language, label: c.label, minimum: tc.minimumConfidence }
    return false
  }

  /** The Captions button: off, or back to whatever was on last time. */
  const toggleCaptions = () => {
    if (caption.kind !== 'off') { chooseCaption({ kind: 'off' }); return }
    const subs = subtitles
    const last = lastCaption
    if (last?.kind === 'external') {
      const i = subs.findIndex(t => t.label === last.label)
      if (i >= 0) { chooseCaption({ kind: 'external', index: i }); return }
    }
    if (last?.kind === 'hls') {
      const i = hlsTracks.findIndex(t => t === last.label)
      if (i >= 0) { chooseCaption({ kind: 'hls', index: i }); return }
    }
    if (last?.kind === 'generated') {
      const japanese = last.language === 'ja' && p.kind === 'anime'
      chooseCaption({ kind: 'generated', language: japanese ? 'ja' : 'en', translate: japanese && !!last.translate })
      return
    }
    const english = subs.findIndex(t => /english/i.test(t.label))
    if (subs.length) { chooseCaption({ kind: 'external', index: Math.max(0, english) }); return }
    const englishHls = hlsTracks.findIndex(t => /english|eng\b|^en\b/i.test(t))
    if (hlsTracks.length) { chooseCaption({ kind: 'hls', index: Math.max(0, englishHls) }); return }
    chooseCaption({ kind: 'generated', language: 'en', translate: false })
  }

  // ── Load source ─────────────────────────────────────────────────────
  useEffect(() => {
    const v = video.current
    // A Real-Debrid link is still being fetched; the store reloads once it's in.
    if (!v || !source || sourcePending(source)) return
    started.current = false
    setTime(0); setDuration(0); setBuffered(0); setWaiting(true); setHlsTracks([])
    hls.current?.destroy(); hls.current = null

    // Save the position first so the next source resumes from here.
    const fail = (why: string) => { save(); usePlayer.getState().rejectCurrent(why) }
    // Probed streams say what they are; others are guessed from the URL.
    const isHls = sourceIsHls(source)
    if (isHls && Hls.isSupported()) {
      // Torrentio's local stream makes segments on request: start loading at
      // the resume point, not at 0:00 followed by a seek.
      const resumeAt = usePlayer.getState().resumeAt
      const h = new Hls({ enableWorker: true, maxBufferLength: 45, startFragPrefetch: true, ...((source.debrid || source.resumeId) && resumeAt > 0 ? { startPosition: resumeAt } : {}) })
      hls.current = h
      h.on(Hls.Events.SUBTITLE_TRACKS_UPDATED, (_e, d) => {
        const names = d.subtitleTracks.map(t => t.name || t.lang || 'Subtitles')
        setHlsTracks(names)
        // The show's default captions, when they weren't among the video's own tracks.
        const want = pendingTitleLanguage.current
        if (want) {
          const m = bestCaption(names, want.language, want.label, want.minimum)
          if (m) {
            pendingTitleLanguage.current = null
            setTitleMatch({ label: m.label, confidence: m.confidence })
            setCaption({ kind: 'hls', index: m.index }); h.subtitleTrack = m.index
            return
          }
        }
        if (captionPreference?.kind === 'hls') {
          const selected = names.findIndex(n => n === captionPreference?.label)
          const index = selected >= 0 ? selected : captionPreference.index ?? -1
          if (index >= 0 && index < names.length) { setCaption({ kind: 'hls', index }); h.subtitleTrack = index }
        }
      })
      h.on(Hls.Events.ERROR, (_e, d) => {
        if (!d.fatal) return
        // Through the quick resume: if it can't serve the stream, play the stream itself from where the viewer is.
        if (source.resumeId && (!started.current || source.saved)) { save(); if (usePlayer.getState().bypassCache()) return }
        if (started.current && d.type === Hls.ErrorTypes.NETWORK_ERROR) { h.startLoad(); return }
        if (started.current && d.type === Hls.ErrorTypes.MEDIA_ERROR) { h.recoverMediaError(); return }
        fail(d.details)
      })
      h.subtitleDisplay = false
      h.loadSource(source.url)
      h.attachMedia(v)
    } else {
      v.src = source.url
    }
    v.onerror = () => {
      if (hls.current) return
      // Through the quick resume: a saved copy that can't play, or a file the cache couldn't start, plays without it.
      if (source.resumeId && (!started.current || source.saved)) { save(); if (usePlayer.getState().bypassCache()) return }
      fail('Video failed to load')
    }
    v.play().catch(() => {})

    // Torrent releases often carry AC3 / E-AC3 / DTS audio, which Chromium
    // can't decode: the picture plays with no sound and no error. After ~6 s
    // of playback with no audio decoded, move on to the next file.
    let audioCheck: number | undefined
    if (source.debrid) {
      let playingTicks = 0
      audioCheck = window.setInterval(() => {
        const decoded = (v as HTMLVideoElement & { webkitAudioDecodedByteCount?: number }).webkitAudioDecodedByteCount
        if (typeof decoded !== 'number' || decoded > 0) { window.clearInterval(audioCheck); return }
        // Only judge while audible: Chromium may skip decoding muted audio.
        if (!v.paused && !v.muted && v.volume > 0 && v.readyState >= 3 && ++playingTicks >= 3) {
          window.clearInterval(audioCheck)
          fail('This file’s audio format can’t play in Vela')
        }
      }, 2000)
    }

    pickCaptions(source)

    return () => {
      window.clearInterval(audioCheck)
      // The resume cache keeps what is buffered ahead of where the viewer is.
      if (source.resumeId) window.vela.resumeCache.finish(source.resumeId, started.current ? v.currentTime : usePlayer.getState().resumeAt, Number.isFinite(v.duration) ? v.duration : 0)
      h_destroy()
    }
    function h_destroy() { hls.current?.destroy(); hls.current = null; v!.removeAttribute('src'); v!.load() }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [p.loadToken])

  // ── External captions ───────────────────────────────────────────────
  useEffect(() => {
    setCues([])
    setAutoSync(null)
    setAutoSyncEta(null)
    if (hls.current) hls.current.subtitleTrack = caption.kind === 'hls' ? caption.index : -1
    // Cues still load with display off ("hidden" mode); Vela draws them.
    if (hls.current) hls.current.subtitleDisplay = false
    setHlsCaption(null)
    if (caption.kind !== 'external' || !source) return
    const track = subtitles[caption.index]
    if (!track) return
    let live = true
    let timer: ReturnType<typeof setTimeout> | undefined
    // Subtitles inside a Torrentio file are read by FFmpeg in main, starting
    // where the viewer is; keep fetching until it has read the whole file.
    const local = track.url.startsWith('http://127.0.0.1:')
    let last = ''
    const load = () => {
      const v = video.current
      const now = v?.currentTime ?? 0
      const at = Math.floor(now > 1 ? now : usePlayer.getState().resumeAt)
      // While paused, main reads nothing new for the captions.
      const paused = !!v?.paused && started.current
      // How much is buffered around the viewer: caption timing reads ahead only while the connection keeps up.
      let ahead = 0, behind = 0
      if (v) for (let i = 0; i < v.buffered.length; i++) {
        if (v.buffered.start(i) <= now + 0.5 && v.buffered.end(i) >= now) { ahead = v.buffered.end(i) - now; behind = now - v.buffered.start(i) }
      }
      const query = `?at=${at}&ahead=${ahead.toFixed(1)}&behind=${behind.toFixed(1)}${paused ? '&paused=1' : ''}`
      window.vela.fetchText(local ? track.url + query : track.url, track.referer ? { Referer: track.referer } : {}).then(t => {
        if (!live) return
        // Asked again every few seconds: only a changed file is parsed again.
        if (t !== last) { last = t; setCues(parseVtt(t)) }
        const incomplete = local && t.includes('NOTE vela-incomplete')
        if (local && track.origin === 'third-party') { setAutoSync(syncState(t)); setAutoSyncEta(syncEta(t)) }
        if (incomplete) timer = setTimeout(load, 3000)
      }).catch(() => { if (live && local) timer = setTimeout(load, 5000) })
    }
    load()
    return () => { live = false; clearTimeout(timer) }
  }, [caption, source, subtitles])

  // A quick resume starts from the saved copy with no tracks; when the stream takes over, the same playback carries on
  // (no new loadToken), so the captions are picked again then, once, unless the viewer has chosen meanwhile.
  useEffect(() => {
    const picked = autoPicked.current
    if (!source || !picked || picked.token !== p.loadToken || picked.tracks > 0 || !source.subtitles.length) return
    const untouched = picked.caption === null ? caption.kind === 'off' : JSON.stringify(caption) === JSON.stringify(picked.caption)
    if (untouched) pickCaptions(source)
    else autoPicked.current = { ...picked, tracks: source.subtitles.length }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [source?.subtitles])

  // Third-party tracks arrive after playback has started: the remembered or default captions can use them.
  useEffect(() => {
    if (!p.thirdParty.length || !source || source.debrid || caption.kind !== 'off') return
    if (applyTitleCaption(subtitles.map(t => t.label), hlsTracks)) return
    if (captionPreference?.kind !== 'external') return
    const i = subtitles.findIndex(t => t.origin === 'third-party' && t.label === captionPreference?.label)
    if (i >= 0) setCaption({ kind: 'external', index: i })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [p.thirdParty])

  useEffect(() => { if (video.current) { video.current.volume = volume; video.current.muted = muted } }, [volume, muted, p.loadToken])

  // ── Auto-generated captions ─────────────────────────────────────────
  // A session owns the audio tap + Whisper worker for as long as this caption
  // choice is active; changing source or track tears it down.
  useEffect(() => {
    setGenCues([])
    if (caption.kind !== 'generated' || !native) {
      setGenState({ status: 'idle' })
      return
    }
    const element = video.current
    if (!element) return
    if (!source || sourcePending(source)) return
    const session = new AutoCaptionSession(
      element,
      { url: source.url, hls: sourceIsHls(source) },
      { language: caption.language, translate: caption.translate },
      setGenCues,
      setGenState
    )
    session.start()
    return () => session.dispose()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [caption, p.loadToken, native])

  // ── Progress + media session ────────────────────────────────────────
  const playNextRef = useRef<() => void>(() => {})
  const lastSave = useRef(0)
  const save = useCallback(() => {
    const v = video.current
    if (v && started.current && v.duration) recordProgress(usePlayer.getState().progressId, v.currentTime, v.duration)
    const { sources, sourceIndex } = usePlayer.getState()
    const resumeId = sources[sourceIndex]?.resumeId
    if (v && started.current && resumeId) window.vela.resumeCache.note(resumeId, v.currentTime, bufferedEnd(v))
  }, [])
  useEffect(() => () => save(), [save, p.loadToken])

  // Started from the saved copy: halfway through it, warn if the real stream won't keep up (see slowWarning). Once.
  const savedId = source?.saved ? source.resumeId : undefined
  useEffect(() => {
    setSlow(null)
    if (!savedId) return
    let done = false
    let hide: number | undefined
    const timer = window.setInterval(async () => {
      const v = video.current
      if (done || !v || v.paused) return
      const s = await window.vela.resumeCache.status(savedId).catch(() => null)
      if (done || !s) return
      const verdict = slowWarning(s, v.currentTime)
      if (verdict === undefined) return
      done = true
      window.clearInterval(timer)
      if (!verdict) return
      setSlow({ text: verdict, leaving: false })
      hide = window.setTimeout(() => {
        setSlow(x => (x ? { ...x, leaving: true } : x))
        hide = window.setTimeout(() => setSlow(null), 400)
      }, 6000)
    }, 2000)
    return () => { done = true; window.clearInterval(timer); window.clearTimeout(hide) }
  }, [savedId])

  useEffect(() => {
    if (!p.item || !('mediaSession' in navigator)) return
    navigator.mediaSession.metadata = new MediaMetadata({
      title: p.item.title,
      artist: p.subtitle ?? 'Vela',
      artwork: p.item.posterPath ? [{ src: imageUrl(p.item.posterPath, 'w500'), sizes: '500x750' }] : []
    })
    const ms = navigator.mediaSession
    ms.setActionHandler('play', () => video.current?.play())
    ms.setActionHandler('pause', () => video.current?.pause())
    ms.setActionHandler('seekbackward', () => skip(-1))
    ms.setActionHandler('seekforward', () => skip(1))
    ms.setActionHandler('nexttrack', usePlayer.getState().hasNext() ? () => playNextRef.current() : null)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [p.item, p.subtitle, p.loadToken])

  // ── Controls auto-hide ──────────────────────────────────────────────
  const hideTimer = useRef<ReturnType<typeof setTimeout>>(undefined)
  const poke = useCallback(() => {
    setControls(true)
    clearTimeout(hideTimer.current)
    hideTimer.current = setTimeout(() => { if (!video.current?.paused && !root.current?.querySelector('.popover, .recorder')) setControls(false) }, 2600)
  }, [])
  useEffect(() => { poke(); return () => clearTimeout(hideTimer.current) }, [poke, playing])

  // ── Actions ─────────────────────────────────────────────────────────
  const skipAccum = useRef<{ dir: number; amount: number; t: number }>({ dir: 0, amount: 0, t: 0 })
  // Every user seek goes through here: in a watch party it moves the room
  // (if this viewer may) and is mirrored locally; otherwise it's local only.
  const seekTo = useCallback((t: number) => {
    const v = video.current
    if (!v) return false
    const clamped = Math.max(0, Math.min((v.duration || Infinity) - 0.5, t))
    if (partyActive() && !party.seek(clamped)) return false
    v.currentTime = clamped
    return true
  }, [])

  const introSkip = useIntroSkip({ native, time, duration, seekTo })
  // Keyboard handler reads the latest intro without re-subscribing.
  const introSkipRef = useRef<(() => void) | null>(null)
  introSkipRef.current = introSkip.segment && !partyLocked ? introSkip.skip : null

  const skip = useCallback((dir: -1 | 1) => {
    const v = video.current
    if (!v) return
    const now = Date.now()
    const acc = skipAccum.current
    acc.amount = acc.dir === dir && now - acc.t < 900 ? acc.amount + seekInterval : seekInterval
    acc.dir = dir; acc.t = now
    if (!seekTo(v.currentTime + dir * seekInterval)) return
    const side: SkipSide = dir < 0 ? 'left' : 'right'
    setSkipFx(fx => ({ ...fx, [side]: { amount: acc.amount, key: now } }))
    setSpin(s => (dir < 0 ? { ...s, back: s.back + 1 } : { ...s, fwd: s.fwd + 1 }))
    poke()
  }, [seekInterval, poke, seekTo])

  const setPlaying_ = useCallback((on: boolean) => {
    const v = video.current
    if (!v) return
    if (partyActive() && !(on ? party.play() : party.pause())) return
    if (on) v.play().catch(() => {}); else v.pause()
  }, [])
  const toggle = useCallback(() => { const v = video.current; if (v) setPlaying_(v.paused) }, [setPlaying_])
  /** Click on the picture: play/pause with a quick centre flash, and show the controls. */
  const togglePicture = useCallback(() => {
    const v = video.current
    if (!v) return
    const willPlay = v.paused
    setPlaying_(willPlay)
    setPlayFx({ playing: willPlay, key: Date.now() })
    poke()
  }, [setPlaying_, poke])
  const rotate = useCallback(() => {
    setRotation(r => {
      const next = (r + (rotateClockwise ? 90 : -90) + 360) % 360
      sessionRotation = next
      return next
    })
    poke()
  }, [rotateClockwise, poke])
  const waitingRef = useRef(false)
  waitingRef.current = waiting
  const toggleFullscreen = useCallback(() => {
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {})
    else root.current?.requestFullscreen().catch(() => {})
  }, [])
  /** Leaving the player keeps the video going in the mini-player. */
  const minimize = useCallback(() => {
    save()
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {})
    usePlayer.getState().minimize()
  }, [save])
  const close = useCallback(() => {
    // In a party: the host closing the player means "back to browsing" (the
    // room stays open); a viewer closing it leaves (lib/party.ts handles both).
    guardPartyLeave('Closing the player', () => {
      save()
      if (document.fullscreenElement) document.exitFullscreen().catch(() => {})
      usePlayer.getState().close()
    })
  }, [save])
  const playNext = useCallback(() => {
    guardPartyLeave('Playing the next episode', () => { save(); usePlayer.getState().next() })
  }, [save])
  playNextRef.current = playNext

  /** Show Settings opens over the page, so leave full screen first (it can't show over it). */
  const openShowSettings = () => {
    const item = usePlayer.getState().item
    if (!item) return
    const go = () => openTitleSettings(item, usePlayer.getState().tv?.seasons.map(s => s.seasonNumber))
    if (document.fullscreenElement) document.exitFullscreen().then(go, go); else go()
  }

  // ── Show Settings: segments, captions, status ───────────────────────
  useEffect(() => { window.vela.segments.available().then(setSegmentsReadable).catch(() => {}) }, [])
  // "Record from the playing episode" in Show Settings.
  const recorderAsks = useRecorderRequest(s => s.token)
  const firstAsk = useRef(recorderAsks)
  useEffect(() => { if (recorderAsks !== firstAsk.current) { firstAsk.current = recorderAsks; if (native && segmentsReadable) setRecording(true) } }, [recorderAsks, native, segmentsReadable])
  useEffect(() => { setRecording(false) }, [p.loadToken])
  // Editing the default captions while an episode plays applies to it straight away.
  const captionSetting = JSON.stringify(titleSettings?.caption ?? null)
  const firstCaptionSetting = useRef(captionSetting)
  useEffect(() => {
    if (captionSetting === firstCaptionSetting.current) return
    firstCaptionSetting.current = captionSetting
    if (source && native) applyTitleCaption(subtitles.map(t => t.label), hlsTracks)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [captionSetting])
  // What the Show Settings window reads about the playing episode.
  useEffect(() => {
    useSegmentStatus.setState({
      key: p.item ? titleKey(p.item) : null,
      starts: introSkip.recorded.starts, searching: introSkip.recorded.searching, failed: introSkip.recorded.failed, captionMatch: titleMatch,
      online: introSkip.segments.filter(s => s.source !== 'recorded').map(s => ({ kind: s.kind, start: s.start, end: s.end }))
    })
  }, [p.item, introSkip.recorded, introSkip.segments, titleMatch])
  useEffect(() => () => useSegmentStatus.setState({ key: null, starts: {}, searching: [], failed: null, captionMatch: null, online: [] }), [])

  // ── Docked on the details page ──────────────────────────────────────
  const dockSince = useRef(0)
  // Set before the layout hook below first measures: the page is still scrolling the picture into view.
  useLayoutEffect(() => { if (docked) dockSince.current = Date.now() }, [docked])
  useDockLayout(root, slotEl, docked || (minimized && !!slotEl), useCallback((visible: number) => {
    const st = usePlayer.getState()
    // The picture scrolled away: carry on in the corner. Back in view: carry on in the page.
    if (st.docked && visible < 0.15 && Date.now() - dockSince.current > 1500 && !document.fullscreenElement) st.undockToMini()
    else if (st.minimized && visible >= 0.6) st.redock()
  }, []))
  // The picture's size changed with the layout: the zoom maths re-measures.
  useEffect(() => { window.dispatchEvent(new Event('resize')) }, [docked, minimized])

  // Caption list for the remote: side-loaded tracks first, then HLS tracks.
  const captionApi = useRef({ list: [] as string[], index: -1, set: (_i: number) => {} })
  captionApi.current = {
    list: [...subtitles.map(t => t.label), ...hlsTracks],
    index: caption.kind === 'off' || caption.kind === 'generated' ? -1 : caption.kind === 'external' ? caption.index : subtitles.length + caption.index,
    set: (i: number) => {
      const ext = subtitles.length
      chooseCaption(i < 0 ? { kind: 'off' } : i < ext ? { kind: 'external', index: i } : { kind: 'hls', index: i - ext })
    }
  }

  // Lets a paired phone drive this player (see lib/remote.ts).
  useEffect(() => registerPlayer({
    captions: () => ({ list: captionApi.current.list, index: captionApi.current.index }),
    setCaption: i => captionApi.current.set(i),
    state: () => {
      const v = video.current
      return v && v.readyState > 0 ? { position: v.currentTime, duration: Number.isFinite(v.duration) ? v.duration : 0, playing: !v.paused && !v.ended } : null
    },
    play: () => setPlaying_(true),
    pause: () => setPlaying_(false),
    toggle,
    seek: to => { seekTo(to) },
    skip: by => { const v = video.current; if (v) seekTo(v.currentTime + by) },
    raw: {
      play: () => { video.current?.play().catch(() => {}) },
      pause: () => video.current?.pause(),
      seek: to => { const v = video.current; if (v) v.currentTime = Math.max(0, Math.min(to, (v.duration || to + 1) - 0.5)) },
      setRate: r => { const v = video.current; if (v && v.playbackRate !== r) v.playbackRate = r },
      waiting: () => waitingRef.current
    }
  }), [toggle, setPlaying_, seekTo])

  useEffect(() => {
    const onFs = () => setFullscreen(!!document.fullscreenElement)
    document.addEventListener('fullscreenchange', onFs)
    return () => document.removeEventListener('fullscreenchange', onFs)
  }, [])

  // ── Keyboard ────────────────────────────────────────────────────────
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null
      if (['INPUT', 'SELECT', 'TEXTAREA'].includes(target?.tagName ?? '') || target?.closest?.('.recorder, .sheet') || e.ctrlKey || e.metaKey || e.altKey) return
      // The mini-player leaves the keyboard to the page being browsed.
      if (minimized) return
      const v = video.current
      switch (e.key) {
        case ' ': case 'k': case 'K': if (native) { e.preventDefault(); toggle() } break
        case 'ArrowLeft': case 'j': case 'J': if (native) { e.preventDefault(); skip(-1) } break
        case 'ArrowRight': case 'l': case 'L': if (native) { e.preventDefault(); skip(1) } break
        // On the details page the arrow keys keep scrolling the page.
        case 'ArrowUp': if (docked && !document.fullscreenElement) return; e.preventDefault(); setSettings({ volume: Math.min(1, volume + 0.1), muted: false }); break
        case 'ArrowDown': if (docked && !document.fullscreenElement) return; e.preventDefault(); setSettings({ volume: Math.max(0, volume - 0.1) }); break
        case 'm': case 'M': setSettings({ muted: !muted }); break
        case 'f': case 'F': toggleFullscreen(); break
        case 'n': case 'N': if (usePlayer.getState().hasNext()) playNext(); break
        case 's': case 'S': if (introSkipRef.current) { e.preventDefault(); introSkipRef.current() } break
        case 'c': case 'C': if (native) toggleCaptions(); break
        case 'z': case 'Z': if (native) zoom.toggleFill(); break
        case 'r': case 'R': if (native) rotate(); break
        case 'Escape': if (!document.fullscreenElement && !docked) minimize(); break
        default: if (/^[0-9]$/.test(e.key) && v?.duration) seekTo((Number(e.key) / 10) * v.duration)
      }
      poke()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [native, minimized, docked, toggle, skip, seekTo, toggleFullscreen, minimize, playNext, poke, setSettings, volume, muted, source, caption, hlsTracks, zoom.toggleFill, rotate])

  // ── Click / double-click / hold-for-2× on the video surface ─────────
  const holdTimer = useRef<ReturnType<typeof setTimeout>>(undefined)
  const held = useRef(false)
  const clickTimer = useRef<ReturnType<typeof setTimeout>>(undefined)
  const onDown = (e: React.MouseEvent) => {
    if (e.button !== 0) return
    held.current = false
    if (minimized) return
    // Hold-for-2× would pull this viewer out of a watch party's timeline.
    if (partyActive()) return
    holdTimer.current = setTimeout(() => {
      held.current = true
      const v = video.current
      if (v && !v.paused) { v.playbackRate = 2; setFast(true); setFastBadge(true); setTimeout(() => setFastBadge(false), 3000) }
    }, 380)
  }
  const onUp = () => {
    clearTimeout(holdTimer.current)
    if (held.current) { if (video.current) video.current.playbackRate = 1; setFast(false); setFastBadge(false) }
  }
  const onClick = (e: React.MouseEvent) => {
    if (held.current) return
    // The surface covers the letterbox bars too, so edges work anywhere.
    const r = e.currentTarget.getBoundingClientRect()
    const x = (e.clientX - r.left) / r.width
    const edge: -1 | 0 | 1 = x < 0.3 ? -1 : x > 0.7 ? 1 : 0
    if (minimized) { usePlayer.getState().expand(); return }
    if (e.detail >= 2) {
      clearTimeout(clickTimer.current)
      // Double-click the left/right edge to skip (keep clicking to add more),
      // the middle to toggle fullscreen.
      if (edge) skip(edge)
      else if (e.detail === 2) toggleFullscreen()
      return
    }
    // A short wait tells a single click from the start of a double-click.
    clickTimer.current = setTimeout(togglePicture, edge ? 220 : 180)
  }

  // ── Timeline ────────────────────────────────────────────────────────
  const bar = useRef<HTMLDivElement>(null)
  const [hover, setHover] = useState<number | null>(null)
  const fraction = (clientX: number) => {
    const r = bar.current!.getBoundingClientRect()
    return Math.max(0, Math.min(1, (clientX - r.left) / r.width))
  }
  const onBarDown = (e: React.PointerEvent) => {
    if (!duration) return
    e.currentTarget.setPointerCapture(e.pointerId)
    const at = fraction(e.clientX)
    setScrub(at)
    setHover(at)
  }
  const onBarMove = (e: React.PointerEvent) => {
    if (!duration) return
    const at = fraction(e.clientX)
    setHover(at)
    if (scrub !== null) setScrub(at)
  }
  const onBarUp = (e: React.PointerEvent) => {
    if (scrub !== null) seekTo(fraction(e.clientX) * duration)
    setScrub(null)
  }

  const shown = scrub !== null ? scrub * duration : time
  const caption_text = caption.kind === 'external' ? captionAt(cues, time - captionOffset)
    : caption.kind === 'hls' ? hlsCaption
      : caption.kind === 'generated' ? captionAt(genCues, time - captionOffset)
        : null
  const captionLabel = caption.kind === 'off' ? 'Captions off'
    : caption.kind === 'external' ? subtitles[caption.index]?.label ?? 'Captions'
      : caption.kind === 'hls' ? hlsTracks[caption.index] ?? 'Captions'
        : generatedLabel(caption.language, caption.translate)
  const captionStatus = caption.kind === 'generated' && genState.status !== 'ready'
    ? genState.status === 'error'
      ? genState.detail ?? 'Auto-generated captions are unavailable for this video.'
      : `${genState.detail ?? 'Preparing on-device captions…'}${genState.progress != null && genState.progress < 1 ? ` ${Math.round(genState.progress * 100)}%` : ''}`
    : null
  // When the Next Episode button appears: the show's own timing (Show Settings), else five minutes before the end.
  const nextTiming = titleSettings?.nextEpisode.enabled ? titleSettings.nextEpisode : null
  const nextAt = (() => {
    if (!(duration > 0)) return Infinity
    const trigger = nextTiming?.trigger
    if (trigger?.kind === 'onlineCredits' && introSkip.onlineOutroStart != null) return introSkip.onlineOutroStart
    if (trigger?.kind === 'segment' && titleSettings) {
      const wanted = trigger.name.trim().toLowerCase()
      const starts = activeSegments(titleSettings, p.tv?.season ?? null)
        .filter(x => x.isEnabled && x.name.trim().toLowerCase() === wanted)
        .map(x => introSkip.recorded.starts[x.id]).filter((x): x is number => x !== undefined)
      if (starts.length) return Math.max(0, Math.min(...starts))
    }
    return duration - (nextTiming?.secondsBeforeEnd ?? 300)
  })()
  const showNext = native && Number.isFinite(duration) && duration > 0 && time >= nextAt && usePlayer.getState().hasNext()

  // Play Next Automatically: a countdown once the button appears. Not in a
  // watch party, where the room decides what plays next.
  const [autoNext, setAutoNext] = useState<number | null>(null)
  const autoNextCancelled = useRef('')
  useEffect(() => {
    if (!showNext || !nextTiming?.autoPlay || partyActive() || p.error || autoNextCancelled.current === p.progressId) { setAutoNext(null); return }
    let left = nextTiming.countdown
    setAutoNext(left)
    const timer = setInterval(() => {
      left -= 1
      if (left <= 0) { clearInterval(timer); setAutoNext(null); playNextRef.current() } else setAutoNext(left)
    }, 1000)
    return () => clearInterval(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [showNext, nextTiming?.autoPlay, nextTiming?.countdown, p.progressId, p.error])

  const grouped = useMemo(() => {
    const sub = p.sources.map((s, i) => ({ s, i })).filter(x => x.s.audio === 'Sub')
    const dub = p.sources.map((s, i) => ({ s, i })).filter(x => x.s.audio === 'Dub')
    const other = p.sources.map((s, i) => ({ s, i })).filter(x => !x.s.audio)
    return { sub, dub, other }
  }, [p.sources])

  // The source last chosen for this title on this server, for the source list's first group.
  const sourcePrefs = useSettings(s => s.sourcePrefs)
  const rememberedSource = useMemo(() => {
    const server = servers[p.serverIndex]
    if (!p.item || p.kind !== 'tmdb' || !server) return null
    const pref = sourcePrefs?.[`${p.item.type}:${p.item.tmdbId}`]
    return pref && pref.server === serverKey(server.base) ? pref : null
  }, [p.item, p.kind, p.serverIndex, servers, sourcePrefs])

  const qualityLabel = source ? (source.quality ? `${source.quality}${source.audio ? ' · ' + source.audio : ''}` : sourceName(source.name)) : 'Quality'
  const captionSizeLabel = CAPTION_SIZES.find(c => c.v === captionScale)?.label ?? 'Medium'

  const indexed = subtitles.map((t, i) => ({ t, i }))
  const fileTracks = indexed.filter(x => x.t.origin !== 'third-party')
  const siteTracks = indexed.filter(x => x.t.origin === 'third-party')
  const captionChoice = (t: (typeof subtitles)[number], i: number) => ({
    key: 'x' + t.url, label: t.label, selected: caption.kind === 'external' && caption.index === i, onSelect: () => chooseCaption({ kind: 'external', index: i })
  })
  const captionSections = native ? [
    { choices: [{ key: 'off', label: 'Off', selected: caption.kind === 'off', onSelect: () => chooseCaption({ kind: 'off' }) }] },
    {
      title: 'Auto-generated',
      note: captionStatus,
      choices: [
        { key: 'gen-en', label: 'English (auto-generated)', selected: caption.kind === 'generated' && caption.language === 'en', onSelect: () => chooseCaption({ kind: 'generated', language: 'en', translate: false }) },
        ...(p.kind === 'anime' ? [
          { key: 'gen-ja', label: 'Japanese (auto-generated)', selected: caption.kind === 'generated' && caption.language === 'ja' && !caption.translate, onSelect: () => chooseCaption({ kind: 'generated', language: 'ja', translate: false }) },
          { key: 'gen-ja-en', label: 'Japanese → English', selected: caption.kind === 'generated' && caption.language === 'ja' && caption.translate, onSelect: () => chooseCaption({ kind: 'generated', language: 'ja', translate: true }) }
        ] : [])
      ]
    },
    // Tracks that come with the video (its own, the stream's) and ones from subtitle sites (SubDL, OpenSubtitles).
    ...(fileTracks.length || hlsTracks.length ? [{
      title: 'In the video',
      choices: [
        ...fileTracks.map(({ t, i }) => captionChoice(t, i)),
        ...hlsTracks.map((t, i) => ({ key: 'h' + i, label: t, selected: caption.kind === 'hls' && caption.index === i, onSelect: () => chooseCaption({ kind: 'hls', index: i }) }))
      ]
    }] : []),
    ...(siteTracks.length ? [{
      title: 'From the web',
      note: 'Their timing may be off. Adjust it in Caption timing.',
      choices: siteTracks.map(({ t, i }) => captionChoice(t, i))
    }] : [])
  ] : []

  const settingsPages: SettingsPage[] = [
    ...(p.sources.length > 1 ? [{
      id: 'quality', icon: 'quality' as const, label: p.kind === 'anime' ? 'Quality' : 'Source', value: qualityLabel,
      sections: p.sources.some(s => s.debrid)
        ? torrentioSections({
          sources: p.sources, remembered: rememberedSource, selected: p.sourceIndex, rejected: p.rejected, connection: currentConnection(), capMbps: p.capMbps,
          choose: (i, recommended) => { save(); p.selectSource(i, recommended) }, info: setDetailsIndex
        })
        : (['sub', 'dub', 'other'] as const).filter(g => grouped[g].length > 0).map(g => ({
          title: g === 'other' ? undefined : g === 'sub' ? 'Subtitled' : 'Dubbed',
          choices: grouped[g].map(({ s, i }) => ({ key: s.id, label: s.quality ?? sourceName(s.name), selected: i === p.sourceIndex, disabled: p.rejected.includes(s.url), onSelect: () => { save(); p.selectSource(i) } }))
        }))
    }] : []),
    // A download plays from this computer: there's no server to choose.
    ...(p.offline ? [] : [{
      id: 'server', icon: 'server' as const, label: 'Server', value: p.kind === 'anime' ? servers[p.serverIndex]?.name : serverLabel(servers[p.serverIndex], debridVia),
      sections: [{ title: p.kind === 'anime' ? 'Anime servers' : 'Servers', choices: (p.kind === 'anime' ? servers.map((_, i) => i) : shownServerIndices(servers, debridVia)).map(i => ({ key: servers[i].id, label: p.kind === 'anime' ? servers[i].name : serverLabel(servers[i], debridVia), selected: i === p.serverIndex, onSelect: () => { save(); p.selectServer(i) } })) }]
    }]),
    ...(native ? [
      { id: 'captions', icon: 'captions' as const, label: 'Captions', value: caption.kind === 'off' ? 'Off' : captionLabel, sections: captionSections },
      {
        id: 'caption-size', icon: 'textSize' as const, label: 'Caption size', value: captionSizeLabel,
        sections: [{ note: 'Colour, font and background follow Windows caption style.', choices: CAPTION_SIZES.map(c => ({ key: String(c.v), label: c.label, selected: captionScale === c.v, onSelect: () => setSettings({ captionScale: c.v }) })) }]
      },
      ...(window.vela.platform === 'win32' ? [{ id: 'caption-style', icon: 'captions' as const, label: 'Caption style', external: true, onSelect: () => window.vela.captions.openSettings() }] : []),
      { id: 'fill', icon: 'fill' as const, label: 'Zoom to fill', value: zoom.filled ? 'On' : 'Off', toggle: true, onSelect: zoom.toggleFill },
      {
        id: 'rotate-direction', icon: (rotateClockwise ? 'rotate' : 'rotateLeft') as 'rotate' | 'rotateLeft', label: 'Rotate direction', value: rotateClockwise ? 'Clockwise' : 'Anticlockwise',
        sections: [{ choices: [
          { key: 'cw', label: 'Clockwise', selected: rotateClockwise, onSelect: () => setSettings({ rotateClockwise: true }) },
          { key: 'ccw', label: 'Anticlockwise', selected: !rotateClockwise, onSelect: () => setSettings({ rotateClockwise: false }) }
        ] }]
      }
    ] : []),
    ...(native && p.item ? [
      {
        id: 'caption-timing', icon: 'clock' as const, label: 'Caption timing',
        value: autoSync === 'pending' ? 'Syncing…'
          : autoSync === 'unsure' ? (Math.abs(captionOffset) < 0.05 ? 'Not synced' : `Not synced, ${describeTiming(captionOffset)}`)
          : autoSync ? (Math.abs(captionOffset) < 0.05 ? 'Synced automatically' : `Synced, then ${describeTiming(captionOffset)}`)
            : describeTiming(captionOffset),
        render: () => (
          <>
            {autoSync && <div className="form-hint offset-hint">{autoSyncNote(autoSync)}</div>}
            <CaptionOffsetControl offset={captionOffset} onChange={offset => p.item && useTitleSettings.getState().update(p.item, s => ({ ...s, captionTiming: { enabled: offset !== 0, offset } }))} />
          </>
        )
      },
      ...(segmentsReadable ? [{ id: 'record', icon: 'plus' as const, label: 'Record a segment…', onSelect: () => setRecording(true) }] : []),
      { id: 'title-settings', icon: 'gear' as const, label: `${titleKind(p.item)[0].toUpperCase()}${titleKind(p.item).slice(1)} settings`, onSelect: openShowSettings }
    ] : []),
    { id: 'more', icon: 'gear', label: 'More settings', external: true, onSelect: () => window.vela.window.openSettings() }
  ]

  /** Party, picture-in-picture, rotate, captions, settings and full screen. */
  const rightControls = (
    <>
      <PartyButton />
      {native && document.pictureInPictureEnabled && (
        <button className="ctl" aria-label="Picture in picture" title="Picture in picture" onClick={() => {
          if (document.pictureInPictureElement) document.exitPictureInPicture().catch(() => {})
          else video.current?.requestPictureInPicture().catch(() => {})
        }}><Icon name="pip" size={18} /></button>
      )}
      {native && (
        <button className="ctl" aria-label={`Rotate ${rotateClockwise ? 'clockwise' : 'anticlockwise'}`} title="Rotate (R)" onClick={rotate}>
          <Icon name={rotateClockwise ? 'rotate' : 'rotateLeft'} size={18} />
        </button>
      )}
      {native && (
        <button className={cx('ctl', caption.kind !== 'off' && 'is-on')} aria-label="Captions" aria-pressed={caption.kind !== 'off'} title={`Captions (C) · ${caption.kind === 'off' ? 'Off' : captionLabel}`} onClick={() => { toggleCaptions(); poke() }}>
          <Icon name="captions" size={19} />
        </button>
      )}
      <PlayerSettingsMenu pages={settingsPages} placement={native ? 'up' : 'down'} onOpenChange={open => { if (!open) poke() }} />
      <button className="ctl" aria-label={fullscreen ? 'Exit full screen' : 'Full screen'} title="Full screen (F)" onClick={toggleFullscreen}>
        <Icon name={fullscreen ? 'exitFullscreen' : 'fullscreen'} size={18} />
      </button>
    </>
  )

  return (
    <div ref={root}
      className={cx('player', !controls && !minimized && 'is-idle', fullscreen && 'is-fullscreen', minimized && 'is-mini', docked && 'is-docked', compact && 'is-compact', zoom.adjusting && 'is-zooming')}
      onMouseMove={minimized ? undefined : poke}
      style={{ '--caption-scale': captionScale, ...captionStyle } as React.CSSProperties}
      role={minimized ? 'region' : 'dialog'} aria-label={minimized ? `Mini player: ${p.item?.title ?? ''}` : `Playing ${p.item?.title ?? ''}`}>
      {native ? (
        <video
          ref={video}
          className="player-video"
          style={{ transform: minimized ? undefined : zoom.transform }}
          playsInline
          onPlay={() => setPlaying(true)}
          onPause={() => { setPlaying(false); save() }}
          onWaiting={() => setWaiting(true)}
          onPlaying={() => setWaiting(false)}
          onLoadedMetadata={e => {
            const v = e.currentTarget
            setDuration(v.duration || 0)
            const at = usePlayer.getState().resumeAt
            if (at > 0 && at < v.duration - 5) v.currentTime = at
          }}
          onDurationChange={e => setDuration(e.currentTarget.duration || 0)}
          onTimeUpdate={e => {
            const v = e.currentTarget
            if (!started.current && v.currentTime > 0.2) started.current = true
            setTime(v.currentTime)
            if (caption.kind === 'hls') {
              const lines: string[] = []
              // With the show's caption timing on, cues are shifted by the offset.
              const shift = captionOffsetRef.current
              for (const track of Array.from(v.textTracks)) {
                const list = shift === 0 ? track.activeCues : track.cues
                if (track.mode === 'disabled' || !list) continue
                for (const cue of Array.from(list)) {
                  if (shift !== 0 && !(cue.startTime + shift <= v.currentTime && v.currentTime < cue.endTime + shift)) continue
                  const text = (cue as VTTCue).text?.replace(/<[^>]+>/g, '').trim()
                  if (text) lines.push(text)
                }
              }
              const next = lines.length ? lines.join('\n') : null
              setHlsCaption(c => (c === next ? c : next))
            }
            if (v.buffered.length) setBuffered(v.buffered.end(v.buffered.length - 1))
            if (Date.now() - lastSave.current > 5000) { lastSave.current = Date.now(); save() }
          }}
          onEnded={() => {
            save()
            // In a party only the leader advances; everyone else follows the room.
            if (partyActive()) party.ended()
            else if (usePlayer.getState().hasNext()) usePlayer.getState().next()
          }}
        />
      ) : p.embedUrl ? (
        <webview key={p.embedUrl} ref={embedRef} className="player-embed" src={p.embedUrl} partition="persist:embed" webpreferences="contextIsolation=yes,sandbox=yes" />
      ) : <div className="player-video" />}

      {native && <div className="player-surface" onMouseDown={onDown} onMouseUp={onUp} onMouseLeave={onUp} onClick={onClick}
        onWheel={minimized || compact ? undefined : e => { zoom.onWheel(e); poke() }} />}

      {minimized && (
        <div className="mini-controls">
          {native && (
            <button className="round-btn mini-play" aria-label={playing ? 'Pause' : 'Play'} onClick={toggle}>
              <span key={String(playing)} className="play-icon"><Icon name={playing ? 'pause' : 'play'} size={18} fill stroke={0} /></span>
            </button>
          )}
          <button className="round-btn" aria-label="Expand player" title="Expand" onClick={() => usePlayer.getState().expand()}><Icon name="expand" size={14} /></button>
          <button className="round-btn" aria-label="Close player" title="Close" onClick={close}><Icon name="close" size={14} stroke={2.2} /></button>
        </div>
      )}
      {minimized && native && duration > 0 && <div className="mini-progress" aria-hidden="true"><div style={{ width: `${(time / duration) * 100}%` }} /></div>}

      {caption_text && <div className={cx('caption', controls && 'is-raised')}>{caption_text.split('\n').map((l, i) => <span key={i}>{l}</span>)}</div>}

      {((p.resolving && !p.instant) || (native && waiting && !p.error)) && (
        <div className="player-center-status"><div className="spinner" />{p.status && <span>{p.status}</span>}</div>
      )}
      {p.error && (() => {
        const problem = playerProblem(p.error, p.kind === 'anime', !!p.offline)
        const server = p.offline ? undefined : p.kind === 'anime' ? servers[p.serverIndex]?.name : servers[p.serverIndex] ? serverLabel(servers[p.serverIndex], debridVia) : undefined
        return (
          <div className="player-error glass-strong" role="alert">
            <strong>{problem.title}</strong>
            {problem.message && <p>{problem.message}</p>}
            <div className="hero-actions">
              <button className="btn btn-primary" onClick={p.reload}>Try again</button>
              <CopyDetailsButton className="quiet" report={{
                title: problem.title, where: p.offline ? 'Player › Download' : 'Player', doing: 'Starting playback',
                item: itemLine(p.item, p.tv?.season, p.tv?.episode ?? (p.anime ? Number(p.anime.episode.number) : null)), server,
                details: [p.error, source ? `Source: ${source.name}` : '', p.rejected.length ? `Sources that failed: ${p.rejected.length}` : '']
              }} />
            </div>
          </div>
        )
      })()}
      {detailsIndex !== null && !minimized && p.sources[detailsIndex] && (
        <SourceDetails stream={p.sources[detailsIndex]} connection={currentConnection()} onClose={() => setDetailsIndex(null)}
          onPlay={() => { const i = detailsIndex; setDetailsIndex(null); save(); p.selectSource(i, false) }} />
      )}
      {!minimized && <PartyPanel />}
      {zoom.indicator && !minimized && <div key={zoom.indicator.includes('×') ? 'zoom' : zoom.indicator} className="zoom-badge glass-strong" role="status">{zoom.indicator}</div>}
      {playFx && !minimized && (
        <div key={playFx.key} className="play-fx" aria-hidden="true" onAnimationEnd={() => setPlayFx(null)}>
          <Icon name={playFx.playing ? 'play' : 'pause'} size={30} fill stroke={0} />
        </div>
      )}
      {partyWaiting.length > 0 && <div className="party-banner glass-strong" role="status">Waiting for {partyWaiting.slice(0, 3).join(', ')}{partyWaiting.length > 3 ? ` +${partyWaiting.length - 3}` : ''}…</div>}
      {partyStatus === 'reconnecting' && <div className="party-banner glass-strong" role="status">Reconnecting to the watch party…</div>}
      {captionStatus && <div className="caption-status glass-strong" role="status">{captionStatus}</div>}
      {fastBadge && <div className="fast-badge glass-strong">2× <Icon name="next" size={12} fill /></div>}
      <SyncNotice state={autoSync} eta={autoSyncEta} playing={playing} lower={!!fastBadge || !!slow} />
      {slow && <div className={cx('resume-warning glass-strong', fastBadge && 'is-lower', slow.leaving && 'is-leaving')} role="status"><Icon name="info" size={14} />{slow.text}</div>}
      {(['left', 'right'] as const).map(side => skipFx[side] && (
        <SkipIndicator key={side} side={side} fx={skipFx[side]!}
          onLeave={key => setSkipFx(fx => (fx[side]?.key === key ? { ...fx, [side]: { ...fx[side]!, leaving: true } } : fx))}
          onDone={key => setSkipFx(fx => (fx[side]?.key === key ? { ...fx, [side]: null } : fx))} />
      ))}

      {/* Top bar: just where you are. Everything you press lives in the bottom bar. */}
      <div className="player-top">
        {!compact && (
          <button className="ctl" aria-label="Back" title="Back (Esc)" onClick={minimize}><Icon name="chevronLeft" size={20} stroke={2} /></button>
        )}
        <div className="player-titles">
          <div className="player-title clamp-1">{p.item?.title}</div>
          {p.subtitle && <div className="player-subtitle clamp-1">{p.subtitle}</div>}
        </div>
        {!native && <div className="player-menus">{rightControls}</div>}
        {compact && <button className="ctl" aria-label="Close player" title="Close" onClick={close}><Icon name="close" size={16} stroke={2.2} /></button>}
      </div>

      {introSkip.segment && !partyLocked && !p.error && (
        <button className={cx('btn btn-primary skip-intro', (introSkip.segment.kind === 'outro' || introSkip.segment.kind === 'preview') && 'is-secondary')} onClick={() => { introSkip.skip(); poke() }}>
          <span key={introSkip.segment.label ?? introSkip.segment.kind} className="skip-action-label"><Icon name="next" size={13} fill />{introSkip.segment.label ?? SKIP_WORDS[introSkip.segment.kind] ?? `Skip ${introSkip.segment.kind}`}</span>
        </button>
      )}

      {native && (
        <div className={cx('player-bottom', partyLocked && 'is-locked')} title={partyLocked ? 'The host is controlling playback' : undefined}>
          {showNext && (
            <div className="next-ep">
              {autoNext !== null && <button className="btn" onClick={() => { autoNextCancelled.current = p.progressId; setAutoNext(null) }}>Cancel</button>}
              <button className="btn btn-primary" onClick={playNext}>
                <Icon name="next" size={13} fill />{autoNext !== null ? `Next episode in ${autoNext}` : 'Next episode'}
              </button>
            </div>
          )}
          <div className="timeline-row">
            <div
              ref={bar}
              className={cx('timeline', scrub !== null && 'is-scrubbing')}
              role="slider" aria-label="Seek" aria-valuemin={0} aria-valuemax={Math.round(duration)} aria-valuenow={Math.round(shown)} aria-valuetext={formatTime(shown)} tabIndex={0}
              onPointerDown={onBarDown} onPointerMove={onBarMove} onPointerUp={onBarUp}
              onPointerEnter={onBarMove} onPointerLeave={() => setHover(null)} onPointerCancel={() => { setScrub(null); setHover(null) }}
            >
              {hover !== null && duration > 0 && <div className="timeline-preview" style={{ left: `clamp(25px, ${hover * 100}%, calc(100% - 25px))` }} aria-hidden="true">{formatTime(hover * duration)}</div>}
              <div className="timeline-track">
                <div className="timeline-buffer" style={{ width: duration ? `${(buffered / duration) * 100}%` : 0 }} />
                <div className="timeline-fill" style={{ width: duration ? `${(shown / duration) * 100}%` : 0 }} />
              </div>
              <div className="timeline-thumb" style={{ left: duration ? `${(shown / duration) * 100}%` : 0 }} aria-hidden="true" />
            </div>
          </div>
          <div className="controls-row">
            <div className="controls-left">
              <button className="ctl ctl-play" aria-label={playing ? 'Pause' : 'Play'} onClick={toggle}>
                <span key={String(playing)} className="play-icon"><Icon name={playing ? 'pause' : 'play'} size={22} fill stroke={0} /></span>
              </button>
              <button className="ctl" aria-label={`Back ${seekInterval} seconds`} onClick={() => skip(-1)}>
                <SkipGlyph dir={-1} seconds={seekInterval} spin={spin.back} />
              </button>
              <button className="ctl" aria-label={`Forward ${seekInterval} seconds`} onClick={() => skip(1)}>
                <SkipGlyph dir={1} seconds={seekInterval} spin={spin.fwd} />
              </button>
              <div className="volume">
                <button className="ctl" aria-label={muted ? 'Unmute' : 'Mute'} onClick={() => setSettings({ muted: !muted })}><Icon name={muted || volume === 0 ? 'mute' : 'volume'} size={18} /></button>
                <input type="range" min={0} max={1} step={0.02} value={muted ? 0 : volume} aria-label="Volume" style={{ '--fill': `${(muted ? 0 : volume) * 100}%` } as React.CSSProperties}
                  onChange={e => setSettings({ volume: Number(e.target.value), muted: false })} />
              </div>
              <span className="time"><span>{formatTime(shown)}</span><span className="time-sep">/</span><span className="time-total">{formatTime(duration)}</span></span>
            </div>
            <div className="controls-right">{rightControls}</div>
          </div>
        </div>
      )}
      {recording && native && p.item && <SegmentRecorder video={() => video.current} seekTo={seekTo} onClose={() => setRecording(false)} />}
      {fast && <span className="sr-only" aria-live="polite">Playing at double speed</span>}
    </div>
  )
}

/**
 * One side's double-click skip indicator. Each side is its own layer with its
 * own timers: it holds briefly after the last press, then fades out.
 */
function SkipIndicator({ side, fx, onLeave, onDone }: { side: SkipSide; fx: SkipFxState; onLeave: (key: number) => void; onDone: (key: number) => void }) {
  useEffect(() => {
    // Leaving: transitionend removes it; the timer is the fallback if it never fires.
    const t = fx.leaving ? setTimeout(() => onDone(fx.key), 600) : setTimeout(() => onLeave(fx.key), 750)
    return () => clearTimeout(t)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fx.key, fx.leaving])
  return (
    <div className={cx('skip-fx', side === 'left' ? 'is-left' : 'is-right', fx.leaving && 'is-leaving')} aria-hidden="true"
      onTransitionEnd={e => { if (e.target === e.currentTarget && fx.leaving) onDone(fx.key) }}>
      {/* Re-keyed per press so the ripple and icon pulse restart; the layer only fades once. */}
      <div key={fx.key} className="skip-fx-ripple" />
      <div key={'l' + fx.key} className="skip-fx-label">
        <Icon name={side === 'left' ? 'chevronLeft' : 'chevronRight'} size={22} stroke={2.6} />
        {fx.amount} seconds
      </div>
    </div>
  )
}

function SkipGlyph({ dir, seconds, spin }: { dir: -1 | 1; seconds: number; spin: number }) {
  return (
    <span className="skip-glyph" style={{ transform: `rotate(${dir * spin * 360}deg)` }}>
      <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"
        style={dir < 0 ? undefined : { transform: 'scaleX(-1)' }}>
        <path d="M4.5 12a7.5 7.5 0 1 0 2.2-5.3" /><path d="M4 3.5v4h4" />
      </svg>
      <span className="skip-num">{seconds}</span>
    </span>
  )
}
