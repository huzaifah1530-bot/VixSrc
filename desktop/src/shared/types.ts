// Shared shapes between main, preload and renderer. Field names mirror the
// iOS app's Codable models so backups move between platforms unchanged.

import type { ScheduleEpisode } from './released'

export type MediaType = 'movie' | 'tv'

export interface MediaItem {
  tmdbId: string
  type: MediaType
  title: string
  description: string
  posterPath?: string | null
  backdropPath?: string | null
  rating?: number | null
  year: string
  popularity: number
  resumeSeason?: number | null
  resumeEpisode?: number | null
  resumeTitle?: string | null
  /** ISO-8601 */
  updatedAt?: string | null
  anime?: boolean | null
}

export interface MediaRow {
  title: string
  subtitle: string
  items: MediaItem[]
}

export interface WatchProgress {
  /** "movie:123" or "tv:456:2:3" */
  id: string
  position: number
  duration: number
  /** ISO-8601 */
  lastWatchedAt: string
  completed: boolean
}

export interface StreamServer {
  id: string
  name: string
  base: string
}

export type AnimeServer = StreamServer

export interface ExternalSubtitle {
  label: string
  url: string
  referer: string
  /**
   * Where the track comes from: the video file or its stream (default), or a subtitle site
   * (SubDL, OpenSubtitles) whose timing may not match this exact release.
   */
  origin?: 'file' | 'third-party'
}

/** What to look up third-party subtitles (SubDL, OpenSubtitles) for. */
export interface ThirdPartyQuery {
  /** TMDB titles; OpenSubtitles needs it. */
  imdbId?: string
  season?: number
  episode?: number
  /** Anime-catalogue titles have no IMDb id: SubDL is searched by name, with `episode` counted from 1 in the entry's own season. */
  anime?: { title: string; year?: string }
}

/** A skippable part of an episode, in seconds. See shared/introSkip.ts. */
export interface SkipSegment {
  kind: 'intro' | 'recap' | 'outro' | 'preview' | 'custom'
  start: number
  end: number
  source: 'stream' | 'skipdb' | 'theintrodb' | 'aniskip' | 'custom' | 'recorded'
  /** false: offer the Skip button but never skip automatically (timing uncertain). */
  autoSkip?: boolean
  /** Button text for the viewer's own segments (`custom` kind), e.g. "Skip Opening". */
  label?: string
  /** With My Segments as a fallback: use this one even where an online skip covers the same part. */
  overridesOnline?: boolean
}

export interface SegmentReadRequest { id: string; url: string; headers?: Record<string, string>; from: number; to: number; audio: boolean; visual: boolean }
export interface SegmentReadResult { from: number; pcm: Uint8Array | null; rate: number; frames: Uint8Array | null; fps: number }

/** Intro times the user set for a whole show (overrides found ones). */
export interface IntroOverride {
  title: string
  /** Seconds; both must be set for the override to apply. */
  start: number | null
  end: number | null
}

/** One Quick Resume copy, as Settings lists it. key is the watch-progress id; 	itle is empty when not known. */
export interface SavedCopy {
  key: string
  title: string
  art: string
  savedAt: number
  bytes: number
}

/** A stream playing through the quick resume: the id to report progress against, and the local address to play. */
export interface ResumeSession {
  id: string
  url: string
}

/** A saved copy playing at once: what it is played as, the file it came from (Torrentio), and how far it reaches. */
export interface ResumeInstant extends ResumeSession {
  /** hls (a stream's segments, or a converted file), or mp4 / mkv / webm (a file played as it is). */
  format: string
  release: string
  /** Seconds the saved part reaches. */
  savedUntil: number
  /** A stream's segments: which source they came from (see the player's `sourceIdentity`), when known. */
  source?: string | null
}

/** How a saved copy is doing, for the slow-connection warning. */
export interface ResumeStatus {
  savedFrom: number
  savedUntil: number
  /** The real stream has been found (and is the same one). */
  attached: boolean
  /** Seconds of video the real stream downloads per second; null until measured. */
  rate: number | null
  failed: string | null
  /** Nothing is left to download after the saved part (it reaches the end of the video): no warning is needed. */
  complete?: boolean
}

export interface ResolvedStream {
  id: string
  name: string
  url: string
  requestHeaders: Record<string, string>
  audio?: 'Sub' | 'Dub'
  quality?: string
  subtitles: ExternalSubtitle[]
  /** Timestamps the host ships with this exact stream (anime). */
  segments?: SkipSegment[]
  /** Container the URL serves, when known (Nuvio streams are probed). */
  format?: 'hls' | 'mp4' | 'mkv' | 'ts' | 'webm'
  /**
   * Torrentio + Real-Debrid file. Until `window.vela.torrentio.resolve(id)`
   * returns its link, `url` equals `id` (a placeholder, not playable).
   */
  debrid?: boolean
  /** Release and file name (Torrentio), for matching a remembered source. */
  release?: string
  /** Torrentio: the file's size, from the listing. */
  sizeBytes?: number
  /** Torrentio: the file's average bitrate in Mbps (size over the title's runtime), set by the player. */
  mbps?: number
  /** Torrentio through a Vela Tunnel: the password's cap is below this file's bitrate, so it can't be played. Set by the player. */
  capped?: boolean
  /**
   * Playing through the resume cache (set by the player, never by a resolver): `url` is the local address, `resumeId`
   * the session, and `origin` the stream itself, to play directly if the cache can't.
   */
  resumeId?: string
  origin?: { url: string; headers: Record<string, string> }
  /** Started from the saved copy (the slow-connection warning applies). */
  saved?: boolean
  /** A download on this PC (set by the player): plays from disk, never through the resume cache. */
  offline?: boolean
}

/**
 * A download started through Vela, keyed by the torrent's hash (lower case). Real-Debrid lists the torrent itself
 * (name, progress, speed); this says which title, season and episodes it's for, which Real-Debrid can't. Synced
 * (DownloadRec in shared/sync.ts).
 */
export interface DownloadInfo {
  type: 'movie' | 'tv'
  tmdbId: string
  title: string
  /** TMDB poster path ("/abc.jpg"), or "". */
  poster: string
  season?: number
  episodes?: number[]
  /** The chosen file's description ("1080p · WEB-DL · H.264 · 3.6 GB"), shown until Real-Debrid lists the torrent. */
  name: string
}/** The source a viewer last chose for a movie or show (see shared/sourceMatch.ts). */
export interface SourcePreference {
  /** Address of the server the source belongs to (`serverKey` in shared/sync.ts). */
  server: string
  name: string
  release?: string
  /** Always play what's recommended for this connection, not one particular file. `name` and `release` stay as the file that was playing. */
  recommended?: boolean
}


/** What is kept about a title with a download, so its page works with no connection. */
export interface OfflineTitle {
  tmdbId: string
  type: MediaType
  title: string
  description: string
  year: string
  rating?: number | null
  posterPath?: string | null
  backdropPath?: string | null
  /** "Drama, Crime" */
  genres?: string
  imdbId: string
}

/** The episode a download is of. */
export interface OfflineEpisode {
  season: number
  episode: number
  name: string
  overview: string
  runtime?: number | null
  stillPath?: string | null
}

/**
 * queued: waiting its turn · downloading · paused (by the viewer) · waiting: for a connection or a retry ·
 * failed: stopped, with `error` · done: saved, plays with no connection.
 */
export type OfflineState = 'queued' | 'downloading' | 'paused' | 'waiting' | 'failed' | 'done'

/** A movie or episode saved on this PC (Downloads). Never synced: the file is on this PC only. */
export interface OfflineDownload {
  /** `movie-<tmdb>` or `tv-<tmdb>-s<season>e<episode>` */
  id: string
  title: OfflineTitle
  episode?: OfflineEpisode
  /** The Torrentio file: its description ("1080p · WEB-DL · H.264 · 3.6 GB"), release, torrent and name. */
  source: { name: string; release: string; hash: string; filename: string; sizeBytes?: number; mbps?: number }
  /** The caption track saved with it, if one was chosen. `saved` is false until its text is on disk. */
  caption: { label: string; saved: boolean } | null
  state: OfflineState
  error?: string
  /** Bytes saved, and the file's size (0 until known). */
  bytes: number
  total: number
  /** Bytes a second over the last few seconds, while downloading. */
  speed: number
  /** Seconds left at that speed; null when it can't be told yet. */
  eta: number | null
  createdAt: number
  completedAt?: number
  /** Local addresses of the pictures saved with it. */
  art: { poster?: string; backdrop?: string; still?: string }
}

/** A file the download setup can choose (the same Real-Debrid files the player lists). */
export interface OfflineSourceChoice {
  id: string
  name: string
  release: string
  sizeBytes?: number
}

/** A caption track the download setup can save with the video. */
export interface OfflineCaptionChoice { id: string; label: string }

/** What the download setup page lists for one movie or episode. */
export interface OfflineSetup {
  /** Refers to this listing in `captions` and `start`. */
  setup: string
  sources: OfflineSourceChoice[]
  /** Free space on the disk downloads go to, in bytes. */
  freeBytes: number | null
}

export interface OfflineStartRequest {
  setup: string
  sourceId: string
  captionId: string | null
  title: OfflineTitle
  episode?: OfflineEpisode
  mbps?: number
}

/** A server that only streams: how its stream for the movie or episode is found again (its addresses expire). */
export type OfflineStreamRecipe =
  | { kind: 'web'; server: string; pageUrl: string; name: string }
  | { kind: 'anime'; server: string; base: string; episodeIds: string; audio?: 'Sub' | 'Dub'; quality?: string }

export interface OfflineStreamRequest {
  title: OfflineTitle
  episode?: OfflineEpisode
  recipe: OfflineStreamRecipe
  /** The stream's name on its server ("1080p", "1080p · Sub"). */
  name: string
  /** A caption track to save with it. */
  caption?: { label: string; url: string } | null
  /** The stream's own subtitle tracks (anime soft subs): all saved. */
  subtitles?: { label: string; url: string }[]
}

/** What the player gets for a download. */
export interface OfflinePlayable {
  url: string
  format: ResolvedStream['format']
  subtitles: ExternalSubtitle[]
}

/** What the player gets for a Torrentio source once Real-Debrid has the file. */
export interface TorrentioPlayable {
  url: string
  format: ResolvedStream['format']
  /** The converter's session, when the resume cache keeps this file's segments (pass it to resumeCache.note / finish). */
  resumeId?: string
  /**
   * The file's own subtitle tracks (local WebVTT, still being read while the
   * text ends with "NOTE vela-incomplete"), then OpenSubtitles matches.
   */
  subtitles: ExternalSubtitle[]
}

/** Real-Debrid account linked on this PC. The token itself stays in main. */
export interface DebridStatus {
  connected: boolean
  username?: string
  premium?: boolean
  /** ISO-8601 end of premium time. */
  expiration?: string | null
  /** Set when the saved token couldn't be checked or was rejected. */
  error?: string
  /** How Real-Debrid is reached: with its API key, or through a Vela Tunnel. */
  via?: 'key' | 'tunnel'
  tunnel?: TunnelStatus
}

/** The Vela Tunnel this PC uses instead of a Real-Debrid key. The password stays in main. */
export interface TunnelStatus {
  /** Its address, like http://home.duckdns.org:8000. */
  address: string
  /** The password's nickname on the tunnel. */
  nickname?: string
  /** Megabits a second the password may stream; null is unlimited. */
  capMbps?: number | null
  /** Whether the password may download files to this PC. */
  allowDownloads?: boolean
  /** The tunnel hands out download links (version 0.3.0 and later). */
  offlineDownloads?: boolean
}

export interface AnimeShow {
  slug: string
  title: string
  japaneseTitle: string
  posterURL: string
  kind: string
  subCount?: number
  dubCount?: number
}

export interface AnimeEpisode {
  number: string
  title: string
  ids: string
  hasSub: boolean
  hasDub: boolean
}

export interface AnimeDetails {
  show: AnimeShow
  description: string
  episodes: AnimeEpisode[]
  /** What the watch page says about the show; used to find its MAL id. */
  identity?: import('./introSkip').AnimeIdentity
}

export interface UpdateCheckResult {
  updateAvailable?: boolean
  currentVersion?: string
  latestVersion?: string
  /** Setup .exe asset of the latest GitHub release. */
  downloadUrl?: string
  /** Release page, opened when the installer can't be run. */
  releaseUrl?: string
  notes?: string
  error?: string
}

export interface SniffedStream {
  url: string
  referer?: string
}

export type MenuCommand =
  | 'home' | 'anime' | 'favorites' | 'downloads' | 'settings' | 'search' | 'refresh'
  | 'toggle-sidebar' | 'back' | 'forward' | 'play-pause' | 'fullscreen'
  | 'export' | 'import' | 'check-updates' | 'about' | 'join-party'
/** Android only: one row of the app menu, which the page draws there (desktop pops a native one, main's buildMenu).
 *  `separator` draws a line above the row; a row has either a `submenu` or `select`. */
export interface AppMenuItem {
  label: string
  shortcut?: string
  separator?: boolean
  submenu?: AppMenuItem[]
  select?: () => void
}

/** API exposed on `window.vela` by the preload script. */
export interface SystemCaptionStyle {
  textColor: string | null
  textOpacity: number | null
  /** Relative to Vela's normal caption size. */
  scale: number | null
  fontFamily: string | null
  smallCaps: boolean
  edge: 'none' | 'raised' | 'depressed' | 'uniform' | 'shadow' | null
  backgroundColor: string | null
  backgroundOpacity: number | null
  windowColor: string | null
  windowOpacity: number | null
}

export interface VelaApi {
  platform: string
  version: string
  tmdb(path: string, params: Record<string, string | number | undefined>, credential?: string): Promise<unknown>
  resolveStreams(pageUrl: string): Promise<ResolvedStream[]>
  tvmaze: {
    /** Release dates of a show's regular episodes, by IMDb id. Null when TVmaze has no answer (unknown show, offline). */
    episodes(imdbId: string): Promise<ScheduleEpisode[] | null>
  }
  debrid: {
    status(): Promise<DebridStatus>
    /** Checks the token with Real-Debrid, then stores it encrypted. Throws if rejected. */
    setToken(token: string): Promise<DebridStatus>
    clear(): Promise<void>
    /** Checks the address and password with the tunnel, then stores them encrypted (and forgets any Real-Debrid token). Throws if refused. */
    setTunnel(address: string, password: string): Promise<DebridStatus>
  }
  /** Downloads: Torrentio files saved on this PC, to play with no connection (main/offline/downloads.ts). */
  offline: {
    /** Every download, newest first. */
    list(): Promise<OfflineDownload[]>
    /** The files that can be downloaded for a movie, or an episode when season and episode are set. */
    candidates(imdbId: string, season?: number, episode?: number): Promise<OfflineSetup>
    /** The caption tracks that can be saved with one of the setup's files, best match first. */
    captions(setup: string, sourceId: string): Promise<OfflineCaptionChoice[]>
    start(req: OfflineStartRequest): Promise<OfflineDownload>
    /** Saves the stream of a server that only streams (VixSrc, an anime site), segment by segment. */
    startStream(req: OfflineStreamRequest): Promise<OfflineDownload>
    /** Downloads more episodes of a show, each with the file closest to `baseId`'s. */
    more(baseId: string, episodes: OfflineEpisode[]): Promise<{ started: number; missing: string[] }>
    /** Stops a download if it is running and deletes it. Returns what is left. */
    remove(id: string): Promise<OfflineDownload[]>
    pause(id: string): void
    /** Carries on with a paused download, or tries a failed one again. */
    resume(id: string): void
    play(id: string): Promise<OfflinePlayable>
  }
  torrentio: {
    /** Real-Debrid-cached files for a movie, or an episode when season and episode are set. */
    streams(imdbId: string, season?: number, episode?: number): Promise<ResolvedStream[]>
    /**
     * Playable link for a source returned by `streams`: the file itself when
     * Chromium can play it, else a local HLS stream (FFmpeg converts the audio).
     */
    resolve(id: string, resumeKey?: string): Promise<TorrentioPlayable>
    /** Stops the local HLS stream, if any, and drops what was downloaded (unless `keepFiles`: a reload). */
    release(keepFiles?: boolean): void
  }
  /**
   * Resume cache (Settings › Resume cache): what the player had buffered when the viewer left is kept on disk, so
   * the same episode starts at once next time. HLS streams play through a local cache server in main; Torrentio
   * files keep the segments the converter made.
   */
  resumeCache: {
    /** Starts keeping an HLS stream as it plays. Returns the local address to play instead, or null (play it directly). */
    begin(key: string, url: string, headers: Record<string, string>, position: number, source?: string): Promise<ResumeSession | null>
    /** Starts keeping a file (not HLS) from a server as it plays. Returns the local address to play instead, or null. */
    beginFile(key: string, url: string, headers: Record<string, string>, position: number, format?: string): Promise<ResumeSession | null>
    /** The saved copy of an episode (any kind), playing at once, before its stream is found. Null when nothing usable is saved. */
    instant(key: string, position: number): Promise<ResumeInstant | null>
    /** For the slow-connection warning. */
    status(id: string): Promise<ResumeStatus | null>
    /** The stream's real address, for a session that started from the saved copy. */
    attach(id: string, url: string, headers: Record<string, string>, source?: string): void
    /** Where the viewer is, and how far the player has the video buffered, as it plays. */
    note(id: string, position: number, bufferedTo?: number): void
    /** The viewer left (or the stream was replaced): keep what is buffered ahead. */
    finish(id: string, position: number, duration: number): void
    /** The saved copy couldn't be played: delete it. */
    discard(id: string): void
    /** An episode or movie was removed from the watch history. */
    remove(key: string): void
    /** A whole show was removed ("tv:<tmdb>:"). */
    removePrefix(prefix: string): void
    /** The title being played, for the list in Settings. */
    describe(key: string, title: string, art: string): void
    /** Every saved copy, newest first. */
    list(): Promise<SavedCopy[]>
    /** Deletes one, and returns the rest. */
    delete(key: string): Promise<SavedCopy[]>
    /** Deletes them all (Delete all, or the setting turned off), and returns what is left (nothing). */
    clear(): Promise<SavedCopy[]>
  }
  subtitles: {
    /** SubDL and OpenSubtitles subtitles for a title, for streams that don't come from Torrentio. Empty on any failure. */
    thirdParty(query: ThirdPartyQuery): Promise<ExternalSubtitle[]>
  }
  /** SubDL API key for third-party subtitles; stored encrypted in main. */
  subdl: {
    status(): Promise<{ connected: boolean; error?: string }>
    /** Checks the key with SubDL, then stores it. Throws if rejected. */
    setKey(key: string): Promise<{ connected: boolean; error?: string }>
    clear(): Promise<void>
  }
  anime: {
    list(base: string, path: string): Promise<AnimeShow[]>
    search(base: string, query: string): Promise<AnimeShow[]>
    details(base: string, slug: string): Promise<AnimeDetails>
    findSlug(base: string, title: string): Promise<string | null>
    streams(base: string, episodeIds: string): Promise<ResolvedStream[]>
  }
  skip: {
    tv(tmdbId: string, imdbId: string, season: number, episode: number, duration: number, title?: string, year?: string): Promise<SkipSegment[]>
    movie(imdbId: string, duration: number, title?: string, year?: string): Promise<SkipSegment[]>
    anime(identity: import('./introSkip').AnimeIdentity, episode: string, duration: number, credential?: string): Promise<SkipSegment[]>
  }
  /** Reads a stretch of a stream's picture and sound for segment matching (FFmpeg, in main). */
  segments: {
    available(): Promise<boolean>
    read(req: SegmentReadRequest): Promise<SegmentReadResult>
    cancel(id: string): void
  }
  fetchText(url: string, headers: Record<string, string>): Promise<string>
  checkServer(url: string): Promise<boolean>
  setPlaybackHeaders(headers: Record<string, string> | null): Promise<void>
  captions: {
    /** Windows caption style preferences; null fields mean "use Vela's default". */
    systemStyle(): Promise<SystemCaptionStyle>
    openSettings(): void
  }
  window: {
    minimize(): void
    toggleMaximize(): void
    close(): void
    setFullScreen(on: boolean): void
    /** A video is open in the player: the window keeps its timers at full speed while it's covered or in the
     *  background, so the player keeps loading (see main's `win:playback`). */
    setPlaybackActive(on: boolean): void
    isMaximized(): Promise<boolean>
    openSettings(): void
    popupMenu(x: number, y: number): void
  }
  updater: {
    check(): Promise<UpdateCheckResult>
    apply(downloadUrl: string | undefined, releaseUrl: string | undefined): Promise<{ ok: boolean; error?: string }>
  }
  saveFile(name: string, contents: string): Promise<boolean>
  openFile(): Promise<string | null>
  openExternal(url: string): void
  on(channel: 'open-tmdb-id', cb: (id: string) => void): () => void
  on(channel: 'open-party', cb: (link: string) => void): () => void
  on(channel: 'menu', cb: (cmd: MenuCommand) => void): () => void
  /** Android only: draw the app menu with its top left at (x, y), as window.popupMenu(x, y) pops it on desktop. */
  on(channel: 'app-menu', cb: (m: { x: number; y: number; items: AppMenuItem[] }) => void): () => void
  on(channel: 'update-check-result', cb: (r: UpdateCheckResult) => void): () => void
  on(channel: 'update-download-progress', cb: (f: number) => void): () => void
  on(channel: 'embed-sniffed', cb: (s: SniffedStream) => void): () => void
  on(channel: 'maximized', cb: (m: boolean) => void): () => void
  on(channel: 'link', cb: (e: import('./link').LinkEvent) => void): () => void
  /** A download started, moved on, finished or was deleted. */
  on(channel: 'offline-changed', cb: (v: null) => void): () => void
  /** Android only: the back button or gesture. Call `answer` once, at once: whether something was closed or went back. */
  on(channel: 'back', cb: (answer: (handled: boolean) => void) => void): () => void
  /** Android only: how far a predictive back gesture has gone, for animations that follow the finger. */
  on(channel: 'back-progress', cb: (p: { phase: 'start' | 'progress' | 'cancel'; progress: number; edge: 'left' | 'right' }) => void): () => void
  link: {
    status(): Promise<import('./link').LinkStatus | null>
    startPairing(): Promise<import('./link').LinkStatus | null>
    cancelPairing(): void
    disconnect(deviceId: string): void
    forget(deviceId: string): void
    update(deviceId: string, patch: { syncEnabled?: boolean; autoReconnect?: boolean; lastSync?: number }): void
    send(deviceId: string | null, msg: Record<string, unknown>): void
    action(action: 'sync-now' | 'fresh-copy-to' | 'fresh-copy-from', deviceId: string): void
  }
  embed: {
    state(): Promise<{ position: number; duration: number; playing: boolean } | null>
    control(action: 'play' | 'pause' | 'toggle' | 'seek' | 'skip', value?: number): Promise<boolean>
  }
  showMainWindow(): void
  pendingParty(): Promise<string | null>
}
