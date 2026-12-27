# How media bytes flow in Vela (desktop and iOS), and what Android must copy

Research notes for the Android port (`feature/android-port`, HEAD `11f1fe1`). Every claim cites the file and the
function, class or constant it comes from. Paths are relative to `C:\VixScr-android`. "MiB" = 1024² bytes.

Contents

1. Desktop
2. iOS
3. Consumers of media bytes: shared cache or network
4. Where desktop and iOS differ, and which is authoritative
5. What Android must implement

---

## 0. The short version

- **Desktop has one byte cache that every reader of a Torrentio file goes through**:
  `desktop/src/main/media/fileCache.ts` (`CachedFile`, `openCached`). It is a loopback HTTP server
  (`http://127.0.0.1:<random>/<secret>/f/<id>/<name>?for=<purpose>`) that turns any reader's range request into bounded
  upstream requests of 256 KiB blocks, shares blocks in flight, and keeps them on disk in 64 MiB pack files (cap
  16 GiB, keep 5 GiB free). ffprobe, the keyframe reader, every FFmpeg remux run, embedded-subtitle reads, caption
  sync, the segment scanner and Chromium's `<video>` all read it.
- **Quick Resume is a second, persistent layer** (`desktop/src/main/resumeCache/*`). For Torrentio it sits *between*
  the byte cache and the network (fresh play) or *in front of* the byte cache (instant start from a saved copy). For
  other servers it is the only layer (HLS proxy `HlsCacheSession`, file proxy `FileCacheSession`).
- **iOS has no all-readers disk cache.** The Apple-player path decodes the file once in `RemuxSession` (libav,
  in-memory segments) reading through `RangeReader` (256 KiB blocks, 48 MiB in memory only). Everything that needs the
  file's bytes (picture, sound, subtitles, the sound reader for caption sync and auto captions) reads the *output* of
  that one session from `LocalHLSServer`. Quick Resume (`FileCacheSession`, on disk) sits under `RangeReader` when on.
- **Neither app lets a download reuse bytes already fetched for playback, or playback reuse a download in progress.**
  Desktop `Transfer.attempt` (`offline/downloads.ts`) and iOS `OfflineStore` fetch from the network on their own.
  Finished downloads play from local files and never touch the network.
- **Known places where today's apps do fetch twice** (section 4.3): desktop non-Torrentio streams with Quick Resume off
  (auto-captions' hidden `<video>`, segment reader); iOS non-Torrentio HLS sound reader; iOS segment scanner and
  recorder under mpv / recorder sessions; iOS reloads with Quick Resume off.
- **`PLAN-android.md` as written does not meet the "one cache" rule**: it plays Real-Debrid links in the WebView and in
  Media3 straight from the link, proxies with OkHttp per request (`VelaIntercept`), and has `VelaAudio` decode the file
  with `MediaExtractor` separately. Section 5 gives the design that does.
- **One renderer detail forces a loopback HTTP server on Android**: `Player.tsx` only adds `?at=&ahead=&behind=&paused=1`
  to a subtitle URL, and only keeps re-fetching it while it says `NOTE vela-incomplete`, when the URL starts with
  `http://127.0.0.1:` (`Player.tsx` line 408, `const local = track.url.startsWith('http://127.0.0.1:')`). Embedded
  subtitles and caption sync depend on that.

---

## 1. Desktop

### 1.1 Local servers

All listen on `127.0.0.1`, port 0 (OS-chosen), reject any `Host` other than `127.0.0.1:<port>` (403), answer `OPTIONS`
with 204, allow only `GET`/`HEAD` (405), and require a random secret as the first path segment.

| Server | File / function | Secret | Routes | Headers it adds |
| --- | --- | --- | --- | --- |
| Byte cache | `media/fileCache.ts` `handle`, `ensureServer` | `randomBytes(18).toString('base64url')` | `GET/HEAD /<secret>/f/<id>/<sanitised name>?for=<purpose>` (regex `^\/([\w-]+)\/f\/([\w-]+)(?:\/[^?]*)?(?:\?for=([\w-]{1,24}))?$`) | `Access-Control-Allow-Origin: *`, `Access-Control-Allow-Headers: *`, `Access-Control-Expose-Headers: content-length, content-range, accept-ranges`, `Cache-Control: no-store`, `Accept-Ranges: bytes`, `Content-Type` from the name's extension (`TYPES`: mkv `video/x-matroska`, webm, mp4/m4v `video/mp4`, mov, avi, ts) |
| Remux / subtitles | `media/remux.ts` `handle`, `ensureServer` | `randomBytes(18)` base64url | `/<secret>/<session>/index.m3u8`, `/<secret>/<session>/<n>.ts`, `/<secret>/sub/<id>.vtt?at=&ahead=&behind=&paused=1` | ACAO `*`, ACAH `*`, `no-store`; segments `video/mp2t`; playlist `application/vnd.apple.mpegurl`; subtitles `text/vtt; charset=utf-8`; a segment that can't be made in time: `503 Retry-After: 1` |
| Quick Resume | `resumeCache/service.ts` `ResumeCacheService.handle` | `randomBytes(18)` base64url (per service) | `/<secret>/f/<id>/video.<ext>` (file session, byte ranges; `?for=<reader>` marks a non-player reader), `/<secret>/<id>/<local name>` (HLS session: `m.m3u8`, `v0.m3u8`, `v0-s12.ts`…) | ACAO `*`, ACAH `*`, `no-store` |
| Downloads | `offline/server.ts` `handle`, `startOfflineServer` | `randomBytes(16).toString('hex')` | `/<secret>/v/<id>.<ext>` video, `/<secret>/c/<id>.vtt` caption, `/<secret>/a/<id>/<poster\|backdrop\|still>.jpg?<stamp>`, `/<secret>/h/<id>/<name>` saved HLS, `/<secret>/s/<id>/<n>.vtt` saved subtitle tracks | Range support (`send`), ACAO `*`, `no-store` |
| Computer link | `link/server.ts` `LinkServer` | n/a | TCP on `0.0.0.0:LINK_PORT`, Bonjour `_vixscr._tcp`, ChaCha20 frames | Carries commands and state only. No media. |

Folders: byte cache `%TEMP%\vela-cache\<id>\<pack>.bin` (wiped at start, `ensureServer`; configured in
`main/index.ts` `configureCache({ root: join(app.getPath('temp'), 'vela-cache') })`); remux
`%TEMP%\vela-stream\<session>\` (wiped at start); Quick Resume `userData\ResumeCache\` (`resumeCache/instance.ts`);
downloads `userData\Downloads\` (`offline/downloads.ts` `root`).

### 1.2 The Torrentio path end to end (`resolvers/torrentio.ts` `torrentioResolve`)

1. `cachedFiles` gets the list: `GET <origin>/sort=qualitysize|qualityfilter=…|debridoptions=nodownloadlinks,nocatalog|realdebrid=<secret>/stream/<series|movie>/<path>.json`
   with `User-Agent: DESKTOP_UA`, `Accept: application/json`, and `X-Vela-Device` only through a tunnel. The
   renderer only ever sees opaque ids (`links` map); the `/resolve/` link holds the key.
2. `resolveLink` sends `GET <resolve link>` with `redirect: 'manual'` (45 s timeout) and takes the `Location`. Through a
   tunnel the target must be on the tunnel's own origin (`sameOrigin`); direct, it must be `https:`. A `strem.fun`
   target is a placeholder video and becomes an error (`placeholderError`).
3. File identity: `file = "<infoHash>|<file name>"` (`infoHash` reads the 40-hex hash from the `/resolve/` path;
   falls back to the target origin). The byte cache is keyed by this, **not by the URL**, so a reload's new link reuses
   what was downloaded (`openCached` → `setUrl`).
4. Fresh play with Quick Resume on (the default, `resumeKey` passed by the renderer):
   `beginFileCache(resumeKey, target.href, release, conn.tunnel)` starts a resume `FileCacheSession` whose origin is
   the real link, then `openCached(saved.url, file, name, conn.tunnel)` opens the byte cache **with the resume
   session's local URL as its upstream**. Chain:

   ```
   Chromium / FFmpeg / ffprobe ─▶ byte cache (fileCache.ts, 127.0.0.1) ─▶ Quick Resume FileCacheSession (127.0.0.1) ─▶ Real-Debrid / tunnel
   ```

   If the resume session can't be opened, the byte cache reads the link itself (loop over `[saved.url, target.href]`).
   If neither can be opened: 404/410 → "Real-Debrid no longer has this link"; 401/403 → refused; anything else →
   Chromium gets the raw link (`return { url: target.href, … }`), the only case where Chromium reads the network for a
   Torrentio file.
5. `resumed.follow(opened)` seeds the resume session with what the byte cache already holds (`CacheHandle.held()`:
   first 16 MiB, last 16 MiB, and from `videoAt − 64 MiB` to the end of the unbroken stretch at `videoAt`, at most
   256 MiB), so a file opened before (source switched back) is kept whole without fetching again
   (`FileCacheSession.seed`).
6. `probe(opened.url('probe'))` (ffprobe through the cache) → `planPlayback` (`media/ffmpeg.ts`):
   - `direct` = container matches `/matroska|webm|mp4|mov/` **and** the chosen audio is in
     `CHROMIUM_AUDIO = {aac, opus, mp3, flac, vorbis}` **and** it is the first audio track. Video must be in
     `CHROMIUM_VIDEO = {h264, hevc, av1, vp9, vp8}`; 10-bit H.264 is refused.
   - `pickAudio`: English and not commentary/description/director, default first.
   - `subtitles`: text codecs only (`subrip, ass, ssa, mov_text, webvtt, text`).
7. Subtitles: `embeddedSubtitles(file, opened.url('sub'), plan)` and `thirdPartyTracks(…, { file, url: opened.url('sync'), plan, ownLines })`.
8. Direct: the player gets `opened.url('play')`. Otherwise `openRemux(file, opened.url('remux'), plan)` and the player
   gets the local HLS playlist.
9. The renderer reports progress every 5 s (`Player.tsx` `save`, `lastSave`) as `resume:note(id, currentTime, bufferedEnd)`;
   for remuxed files `noteFile` replaces `bufferedEnd` with `remuxMadeUntil` (what FFmpeg has made), and passes
   `videoAt` from the byte cache as `front`.

Instant start (Quick Resume, before the list is fetched; `stores/player.ts` `startInstant` → `resume:instant` →
`resumeCache/files.ts` `instantFile`): the player reads the resume session's local URL (direct files), or a remux of it
(`openRemux("resume:<key>", started.url, converted.plan, { keyframes })`, plan and keyframes saved in `file.json`
`extra`, so nothing is probed). When the link arrives, `torrentioResolve` takes the `restored` branch:
`attachSaved(restored, openCached(target.href, file, name, tunnel).url('resume'))`. Chain then:

```
Chromium / FFmpeg ─▶ Quick Resume FileCacheSession (saved bytes) ─▶ byte cache ─▶ Real-Debrid / tunnel
```

Other readers use `sideUrl(restored.fileUrl, reader)` (`?for=scan|probe|sync|sub`) on the resume session, so their
reads aren't taken for the viewer's run. `retagRemux` renames the converter to the real file identity.

Release: `torrentioRelease(keepFiles)` (`torrentio:release`, from `stores/player.ts` `resetPlayback`) closes all remux
sessions and subtitle sources, and drops the byte cache unless the same episode is being reloaded. `focusFile(file)`
disposes other files' remux sessions, subtitle sources and sync work, but **not** their cached bytes: files tried
before stay cached until the player closes or the title changes.

### 1.3 Byte cache (`media/fileCache.ts`)

Constants:

| Name | Value | Meaning |
| --- | --- | --- |
| `BLOCK` | 256 KiB | Unit of fetching, storing and serving |
| `PACK_BLOCKS` | 256 (64 MiB) | Blocks per pack file `<pack>.bin`; unit of eviction |
| `AHEAD_BLOCKS` | 32 (8 MiB) | Most read-ahead per reader |
| `ahead(r)` | `min(32, 4 + served × 4)` blocks | 1 MiB at first, 8 MiB after 2 MiB served |
| `MIN_RUN` | 8 (2 MiB) | Opening request `bytes=0-2097151` |
| `STEADY_RUN` | 16 (4 MiB) | A read-ahead request waits until it can ask for this much |
| `MAX_RUN` | 64 (16 MiB) | Longest upstream request |
| `MAX_FLIGHTS` | 4 | Concurrent read-ahead requests |
| `HARD_MAX_FLIGHTS` | 8 | Concurrent requests including ones a reader waits on |
| `STALL_MS` | 10 000 | A request that sends nothing this long is cancelled (`dropStalled`, checked every 2 s) |
| `TRIES` | 3 | Per block, and for the opening request |
| `WAIT_MS` | 30 000 | A reader waiting this long for one block gets an error (connection destroyed) |
| `OPEN_MS` | 45 000 | `openCached` gives up |
| `MEMORY_BLOCKS` | 64 (16 MiB) | LRU of recent blocks in memory |
| `capBytes` | 16 GiB | Total on disk across files |
| `minFreeBytes` | 5 GiB | Below this free space, blocks are kept in memory only (`room`, `statfs` every 5 s) |

Upstream request (`CachedFile.run`): `GET <url>` with `Range: bytes=<from>-<to>` (always bounded), `User-Agent:
DESKTOP_UA`, `Accept-Encoding: identity`, and `X-Vela-Purpose: cache blocks=<a>-<b> for=<purposes>` only when `tag`
(the file is on the user's tunnel). Checks:

- First answer is `200` from byte 0 → `passthrough` (server ignores ranges): every local request is then forwarded as
  it is (`passThrough`), nothing cached.
- Anything but `206` → `UpstreamError(status)`. 401/403/404/410 are `final`: the file is `dead`, and every reader gets
  **HTTP 502** (not a cut-off body: FFmpeg reconnects after a 502 but gives up after a truncated answer).
- `Content-Range` must be `bytes a-b/total` with `total > 0` and `a == from` (else error; bytes from elsewhere would
  be stored in the wrong place).
- A different `total` than before → `reset` (another file behind the same identity): everything is dropped.
- The body is cut into blocks as it arrives (`deliver`): waiters are woken, the block goes to the memory LRU and is
  written to its pack at offset `(n % 256) × BLOCK` (`store`). The last block is `size − n × BLOCK` long.

Readers share fetches:

- `block(n, reader)`: memory → blocks being written → disk (`readStored`) → else register a waiter and `ensure(n)`.
- `ensure` starts a request only if no live flight covers `n` (`covered`: `f.next <= n < f.end`), extending the run while
  blocks are missing and either some reader reads toward them or someone waits on them, up to `MAX_RUN`.
- `topUp` keeps each reader's window `[pos, pos + ahead(r)]` (clipped at the reader's own requested end) fetched, in
  requests of at least `min(STEADY_RUN, ahead/2)` blocks unless the block is within 2 of the reader or the window is
  clipped.
- A failed request (`ended`): counts a try for `f.next`; after 3 the waiters on its remaining blocks are rejected;
  then `settle` re-ensures every waited block. Readers leaving don't cancel requests ahead of them.

Eviction (`room`, `evictable`): over the cap, packs are dropped other files' first, then farthest from any reader or
waiter (behind counts double). Never pack 0, never the last pack, never a pack being written, read ahead into, or
waited on.

Serving (`handle`): parses `Range` (single range, suffix ranges allowed), 416 with `Content-Range: bytes */<size>` when
bad, else 206/200 with `Content-Length`. Streams block by block, honouring backpressure (`drained`). On an error it
destroys the connection (FFmpeg reconnects, Chromium asks again).

Purposes (`?for=`) used in the code: `play` (Chromium), `remux` (FFmpeg runs), `probe`, `keyframes`, `sub`
(embedded subtitles), `sync` (caption sync), `scan` (segment reader), `resume` (Quick Resume reading on from the cache),
`other`. `servedBytes` is counted per purpose. **`videoAt`** (how far the video itself has been read) moves only for
`play`/`remux` requests that are open-ended (`bytes=N-` or no Range) once they've sent ≥ 1 MiB: bounded reads are
looks at an index, and other purposes run ahead of the video.

`stats.refetchedBytes` counts bytes fetched a second time; tests (`npm run test:cache`, `test:electron`) expect 0 under
the cap.

### 1.4 Remux (`media/remux.ts`, `media/keyframes.ts`, `media/ffmpeg.ts`)

- Keyframes: `keyframeTimes(cacheUrl?for=keyframes, container)` reads the index with a few bounded range requests
  **through the byte cache**: MKV Cues via the SeekHead (`mkvKeyframes`, first read 256 KiB, index ≤ 32 MiB); MP4
  `stss` + `stts` + `ctts` + `elst` from `moov` (`mp4Keyframes`, walks top-level boxes with 16-byte reads).
- Segments (`buildSegments`): cut on the first keyframe ≥ `TARGET_SEGMENT` = 4 s after the last cut (and > 1 s before
  the end); without an index, fixed `FALLBACK_SEGMENT` = 6 s. The playlist (`RemuxSession.playlist`) lists the whole
  file at once (`#EXT-X-VERSION:3`, VOD, `TARGETDURATION` = ceil(longest), segments `0.ts`, `1.ts`…).
- Runs (`Job`): FFmpeg `-user_agent DESKTOP_UA -reconnect 1 -reconnect_on_network_error 1 -reconnect_delay_max 5
  -rw_timeout 30000000`, `-noaccurate_seek -ss <keyframe + 0.2>` (FFmpeg's B-frame heuristic aims 0.13 s early),
  `-i <cache url ?for=remux> -copyts -avoid_negative_ts disabled`, `-c:v copy`, audio `aac` (`-ac 2|6`,
  `192k`/`384k`) when `convertAudio` (anything but AAC/MP3) else copy, `-f segment -segment_format mpegts
  -segment_times …`, files `j<job>_%06d.ts`. The same run writes each text subtitle track to `j<job>_s<index>.vtt`
  (`-c:s webvtt -flush_packets 1`), so subtitles cost nothing extra.
- Scheduling: `JOB_SECONDS` = 90 s per run, `AHEAD_SECONDS` = 60 kept ready, a run within `WAIT_AHEAD_SECONDS` = 45 s
  of a wanted segment is waited for, `MAX_JOBS` = 3 (player, auto-caption reader, one ahead; LRU evicted),
  `KEEP_BEHIND_SECONDS` = 180 (older segments deleted), `SEGMENT_TIMEOUT_MS` = 45 000, `IDLE_MS` = 5 min (runs stop),
  `FORGET_MS` = 6 h (session dropped). Segment n is complete when n + 1 exists (polled every 50 ms).
- One playback at a time: `openRemux` → `focusFile` disposes every other file's sessions.

### 1.5 Embedded subtitles (`media/remux.ts`)

`embeddedSubtitles(file, cacheUrl?for=sub, plan)` returns up to `MAX_SUBTITLE_TRACKS` = 12 text tracks, English first,
each `http://127.0.0.1:<port>/<secret>/sub/<id>.vtt`:

- Remuxed file → `RemuxSubtitle`: merges the `.vtt` every run wrote (`mergeCueBlocks`). **No extra read.**
- Direct file → `DirectSubtitle`: FFmpeg reads the subtitle stream **from the byte cache** in stretches of
  `DIRECT_READ_SECONDS` = 150 s starting 5 s before the viewer, starts the next when the viewer is within
  `DIRECT_READ_BEFORE` = 60 s of the end of what's read, at most `MAX_DIRECT_READS` = 2 at once; nothing is read while
  `paused=1`; a jump kills reads elsewhere. Because subtitle packets sit in the same clusters as video and audio, a
  read pulls the same bytes Chromium needs next, from the shared cache.
- The WebVTT ends with `NOTE vela-incomplete` (`cues.ts` `INCOMPLETE`) while more can come; the renderer re-fetches
  every 3 s while that's there (`Player.tsx` external captions effect) and sends `?at=<floor(t)>&ahead=<s>&behind=<s>[&paused=1]`.
  FFmpeg omits the hour in WebVTT times; `cues.ts` reads the hour as optional.

### 1.6 Third-party subtitles and caption sync (`subtitles/thirdParty.ts`, `subdl.ts`, `sync.ts`)

- Text only, from the network: OpenSubtitles `https://opensubtitles-v3.strem.io/subtitles/<path>.json` (English,
  https URLs), SubDL API `https://api.subdl.com/api/v1/subtitles` and downloads `https://dl.subdl.com<path>` (zip parsed
  in `unzip`, UTF-8 or Windows-1252 `decode`). Torrentio files: each becomes a `RemoteSubtitle` on the remux server,
  fetched once on first request and retimed on every request (`trackSync`). Other servers (`thirdPartyFor`): raw URLs,
  no sync.
- Sync audio (`FileReference.read`): FFmpeg `-ss <start> -t 60 -i <cache url ?for=sync> -map 0:<audio> -vn -af
  <dialogue>,highpass=f=200,lowpass=f=3400 -ar 8000 -ac 1 -f s16le pipe:1`, where `<dialogue>` is `anull` (mono),
  `pan=mono|c0=FC` (surround, `surround()`), or `pan=mono|c0=0.5*c0+0.5*c1`. **Read from the byte cache.**
- What is read: `WINDOW_SECONDS` = 60; two windows from the viewer (`near`), again when ≥ `VERIFY_SECONDS` = 300 s
  (120 s after a cut is found) from every pair; far windows at 0.30 / 0.55 / 0.80 of the length (`FAR_WINDOWS`) only
  when `fast`. A window is free when it lies inside what the player has buffered (`buffered`: `at − behind − 0.5` to
  `at + ahead + 0.5`, from the renderer's query). Windows not yet buffered are read only while `ahead ≥ HEALTHY_AHEAD`
  = 30 s, and such a read is killed if `ahead < LOW_AHEAD` = 10 s. Windows are read one at a time; 90 s timeout;
  `MAX_PAIRS` = 16; `MAX_SHIFT` = 300 s.
- Where the remux runs already read the file's own full English track for a window (`ownLines` → `remuxedLines`),
  its lines replace the sound (`ownWindow`, ≥ 6 lines) and nothing is read.
- Downloads (`offlinePlay`) set `local: true`: every window is free.
- Notes the player reads: `NOTE vela-sync scale=… offset=… via=… parts=… speed=…`, `NOTE vela-sync-pending`,
  `NOTE vela-sync-unsure` (`SYNC_NOTE` etc.).

### 1.7 Quick Resume (`resumeCache/*`, `shared/resumeHls.ts`)

Store (`store.ts` `ResumeStore`, root `userData/ResumeCache`):

- `index.json`: array of `CacheEntry { key, dir, kind: 'hls'|'file', created, lastUsed, position, bytes, savedAt? }`
  (times in epoch ms), written via `index.json.tmp` + rename. `info.json`: `{ [key]: { title, art, at } }` (`info.ts`).
- Key = watch-progress id: `movie:<tmdb>` or `tv:<tmdb>:<season>:<episode>` (anime season 1). Folder name
  `sha256(key).hex.slice(0, 20)` (`folderName`).
- `MAX_AGE_MS` = 3 days unused; `MAX_TOTAL_BYTES` = 600 MiB (`trimToSize`, least recently used first); `purge` at
  start (5 s after `registerResumeCache`) also deletes folders no entry owns. An entry of the other kind is replaced.

File session (`fileCache.ts` `FileCacheSession`): a pass-through that never asks for anything the reader didn't,
except the prefetch below.

- Pieces on disk named `n<start>.bin` while playing (appended up to `CHUNK` = 256 KiB, then a new piece), renamed on
  `finish` to `o<start>-<end>.bin` (header/index, kept) or `c<start>-<end>.bin` (the run being played).
- `file.json` = `FileMeta { size, type, release, format, position, savedUntil, bps, runEnd, extra? }`. `extra` holds
  `{ plan, keyframes }` (`files.ts` `Converted`) so a quick resume needs no probe or index read.
- Upstream request (`request`): `Range: bytes=<from>-<to or empty>`, `User-Agent`, the stream's headers,
  `Accept-Encoding: identity`, `X-Vela-Purpose: <purpose or "quick resume">` only when `tag`, 30 s timeout. Must be
  206 with a total; a different total fails the session ("the saved copy isn't this file").
- Concurrency: a request is `claim`ed before it starts (`Pull`); another reader whose position lies inside a pull
  within 16 MiB of its cursor waits (`waitChange(2000)`) instead of fetching.
- Runs: a request within `RUN_GAP` = 2 MiB after a run's end continues it; a run > `INDEX_MAX` = 24 MiB is playback;
  always kept: first `HEAD_KEEP` = 16 MiB and small non-side runs (index/header reads). Readers with `?for=` other than
  `play` are `side`: never the kept run.
- Pruning every 10 s (`note` → `prune(t, OUT_OF_ORDER = 64 MiB)`): keep from `keepFrom(t)` (bitrate from two progress
  marks ≥ 5 s of video apart, margin `max(24 MiB, 30 s × bps)`) to the end of the unbroken stretch.
- `finish`: played ≥ 95 % → removed; nothing buffered (`savedUntil < position + 2`) → removed.
- Instant start needs `savedUntil ≥ position + 2` (`canStartFileInstantly`). `attachOrigin` prefetches from `runEnd`
  `max(32 MiB, 60 s × bps)` and measures the rate for the slow-connection warning (`status`).

HLS session (`hlsSession.ts` `HlsCacheSession`, names from `shared/resumeHls.ts`):

- Local names: `m.m3u8` (entry), `v<i>.m3u8` variants, `r<j>.m3u8` renditions, `<stem>-s<n>.<ext>` segments,
  `<stem>-map<k>.<ext>` init segments, `<stem>-key<k>.key` AES-128 keys (`parsePlaylist`). Refuses
  `#EXT-X-BYTERANGE|PART|PRELOAD-HINT|I-FRAMES-ONLY|DEFINE`, non-AES-128 encryption, init byte ranges, live playlists.
- `manifest.json` = `{ master, types, durations, played, variantInfo, source }`.
- `resource(name)`: segments from disk if present (playlists only on instant start), else one `produce` per name in
  flight (`inflight` map), written to disk and served. Subtitle renditions pass through, never stored.
- Download: `User-Agent` + stream headers, 3 tries, 30 s timeout, 400 ms × (n+1) backoff, 4xx except 429 final.
- `noteTime` every 8 s deletes segments more than 3 behind; `checkpoint` every 15 s; `finish` keeps what's ahead;
  `stale` drops segments when the variant info or playlist shape changed.
- `canStartInstantly`: the segment at the position exists for the played variant and every `r*` rendition.

Renderer contract (`stores/player.ts`): `cacheable(src)` = Quick Resume on, not debrid, not offline, http(s) URL →
`resume:begin` (HLS by `looksLikeHls`: `.m3u8` or VixSrc `/playlist`) or `resume:begin-file` (`beginServerFile`). A
`null` answer means "play directly". `looksLikeHls` never caches `127.0.0.1`/`localhost`.

### 1.8 Streams from other servers (VixSrc, anime)

- hls.js in the page (`Player.tsx`: `new Hls({ enableWorker: true, maxBufferLength: 45, startFragPrefetch: true,
  startPosition })`; non-HLS → `video.src`).
- With Quick Resume on: the URL is the resume server's (`m.m3u8` or `video.<ext>`), so the main process fetches with the
  stream's headers.
- With Quick Resume off: hls.js / Chromium fetch the host directly. `network.ts` `configureDefaultSession` injects
  `setPlaybackHeaders` (Referer/Origin/UA) into the main window's `xhr`/`media`/`other` requests to non-local,
  non-TMDB hosts and replaces every `Access-Control-*` response header with `*`.
- Embedded web players: `<webview partition="persist:embed">` with Ghostery, frame-header stripping and an `.m3u8`
  sniffer (`configureEmbedSession`) that hands the stream to the native player (`embed-sniffed`).

### 1.9 Segment reader (`segments/reader.ts`)

`readFeatures` runs FFmpeg twice on one URL (`-ss from -t len`, `MAX_SECONDS` = 720): sound `-map 0:a:0 -ac 1 -ar 8000
-f s16le`, picture `fps=4,scale=64:48:flags=area,format=gray -f rawvideo`. URL choice:
`directFileFor(url)` (a Torrentio remux playlist → the byte cache `?for=scan`, or the resume session's side URL) ??
`cacheUrlFor(url, 'scan')` (a byte-cache URL with `?for=scan`) ?? the URL as given. So Torrentio reads come from the
byte cache; a resume-server URL is read through Quick Resume (HLS segments shared by name, file bytes through the
session); anything else is a fresh network read.

### 1.10 Auto captions (`renderer/features/player/autoCaptions.ts`)

`AutoCaptionSession.attachHidden` creates a second, hidden `<video>` (with its own hls.js when HLS) on the **same
`source.url`**, kept ahead of the visible one, and taps its sound with an `AudioWorklet`. For Torrentio that URL is the
byte cache or the local remux playlist (shared). For a resume-server URL the HLS session shares segments by name. With
Quick Resume off on another server, the hidden player downloads the stream a second time.

### 1.11 Downloads (`offline/downloads.ts`, `offline/hls.ts`, `offline/server.ts`)

- Torrentio file (`Transfer.attempt`): resolves again (`resolve` → `cachedFiles` → same `infoHash` + filename →
  `resolveLink(conn, link, true)`, which adds `?dl=1` through a tunnel). **One** open-ended ranged request
  `Range: bytes=<have>-` with `If-Range: <ETag or Last-Modified>`, headers `User-Agent`, `X-Vela-Purpose: download`
  (sent to Real-Debrid too), `X-Vela-Device` (tunnel). Appends to `video.<ext>.part`, renames when complete.
  `MAX_ACTIVE` = 2, `STALL_MS` = 30 s, `BACKOFF` = [2, 5, 10, 20, 30, 60] s, `MAX_FAILURES` = 8, relink up to 3 times on
  404/410/416, `LINK_AGE_MS` = 6 days, `SPARE_BYTES` = 512 MiB, 429 → `RateLimited(retryAfter)` (10 s to 5 min).
  Tunnel requires `hello.offlineDownloads` and `hello.allowDownloads` (`checkTunnel`).
- Stream (`downloadStream`/`planStream`): best variant only (bandwidth + width), one audio rendition (English, default,
  first), every subtitle rendition; playlists rewritten with `resumeHls` names; `PARALLEL` = 4 files at once, one fewer
  after each 429; per-file `.part` resumed with `Range`; addresses re-resolved on 401/403/404/410 (≤ 5 times); marker
  files `complete` and `bytes`.
- **No reuse either way.** Nothing in `downloads.ts` reads `media/fileCache` or the resume store, and playback never reads
  a `.part`.
- Playing a download (`offlinePlay`): `videoUrl` from the offline server; ffprobe, remux, embedded subtitles and sync
  read that local URL (`local: true`); the saved caption is served through `remoteSubtitle` with sync; a saved stream
  plays `h/<id>/m.m3u8`.

### 1.12 Headers, retries, Real-Debrid vs Vela Tunnel

- User-Agent everywhere in main: `DESKTOP_UA` (Chrome 135 on Windows, `http.ts`).
- Real-Debrid: links are https, the key stays in main. Tunnel: same Torrentio/RD paths on the tunnel's origin with the
  tunnel password in place of the key (`connection()`); may be plain `http://`; links must stay on the tunnel origin;
  `X-Vela-Device` on list/resolve/hello; `X-Vela-Purpose` on every byte request so the tunnel can log and shape them
  (`tag`); downloads use `?dl=1`.
- Retries: byte cache (stall 10 s, 3 tries, 30 s reader wait, 502 on dead links), FFmpeg (`-reconnect…`,
  `-rw_timeout 30 s`), hls.js (`startLoad` on network error after start, `recoverMediaError`), resume HLS (3 tries),
  downloads (above).

---

## 2. iOS

### 2.1 Local server (`Services/Remux/LocalHLSServer.swift`)

One `NWListener` on the loopback interface only (`requiredInterfaceType = .loopback`), random port, secret of 24 chars
from `[a-z0-9]`, `Host` must be `127.0.0.1:<port>` or `localhost:<port>` (else 403), `GET`/`HEAD` only, keep-alive.
`start()` pings itself (`/<secret>/ping`) and restarts the listener if iOS took it away in the background. Routes:

| Route | Served by |
| --- | --- |
| `/<secret>/ping` | 200 `ok` |
| `/<secret>/f/<id>/video.<ext>` | `FileCacheService.session(id).serve` (Quick Resume file, streamed `StreamResponse`) |
| `/<secret>/<id>/<name>` (id is a resume HLS session) | `ResumeCacheService.session(id).resource(name)` |
| `/<secret>/<remux id>/index.m3u8` | `RemuxSession.playlist()` |
| `/<secret>/<remux id>/<n>.ts` or `<n>.m4s` | `RemuxSession.segment(n)`, 503 if it can't be made |
| `/<secret>/<remux id>/init.mp4` | HEVC init segment |
| `/<secret>/<remux id>/audio.m3u8`, `a<n>.ts` | HEVC files: sound-only MPEG-TS copy for the sound reader |
| `/<secret>/<remux id>/sub<k>.vtt` | `RemuxSession.webVTT(track:)`: lines read so far |

In-memory bodies honour one byte range (`respond`): 206 with `Content-Range`, suffix ranges, 416.

### 2.2 Torrentio path (`ViewModels/CatalogViewModel.swift`)

- `loadNativeSource` → `prepareTorrentioSource` (resolve link via `Torrentio.playableURL` → `redirectTarget`) →
  `startRemuxPlayback` when `RemuxService.enabled` (default on, `vela_torrentio_avplayer`), else mpv.
- `startRemuxPlayback`: with Quick Resume on, `FileCacheService.shared.beginNow(key, url, position, release,
  player: "apple")` and the converter reads `cache.url`; otherwise the link. `RemuxService.open(url: readURL…)` →
  AVPlayer plays `http://127.0.0.1:<port>/<secret>/<id>/index.m3u8`.
- mpv (`beginPlayback`, `usesMPV`): mpv reads the `FileCacheSession` URL (`player: "mpv"`) or the link, with
  `cache=yes`, `demuxer-max-bytes=150MiB`, `demuxer-max-back-bytes=50MiB` (`MPVEngine.swift`).
- Instant start (`startFromFileCache`): `FileCacheService.instantNow`; Apple player re-converts the saved bytes
  (`RemuxService.open(url: started.url)`), mpv plays them; the link is handed over later (`attachRestoredFile` →
  `FileCacheService.attach`). Chain: AVPlayer → `LocalHLSServer` (remux) → `RangeReader` → `FileCacheSession` → link.

### 2.3 `RangeReader` (`Services/Remux/RangeReader.swift`)

libav's custom AVIO (`RemuxSession.makeIO`, on by default `vela_range_reader`) for http(s) inputs:

| Constant | Value |
| --- | --- |
| `blockSize` | 256 KiB |
| `readAheadBlocks` | 24 (6 MiB) |
| `maxRunBlocks` | 32 (8 MiB) |
| `maxFlights` | 3 |
| `pinnedHead` / `pinnedTail` | 4 blocks each (never trimmed) |
| `memoryBudget` | 48 MiB, **memory only** (`trimLocked` drops farthest, behind counts double) |
| open | first request blocks 0–7 (2 MiB), waits ≤ 20 s |
| stall | flight with no data for 10 s (50 s when the host is 127.0.0.1) is cancelled |
| read gives up | 45 s (60 s for 127.0.0.1), 3 attempts per block |
| URLSession | ephemeral, 4 connections per host, 15 s request timeout, no URL cache |

Headers: `Range: bytes=a-b` (always bounded), `User-Agent: StreamURLExtractor.userAgent` (iPhone Safari 18),
`Accept-Encoding: identity`. A non-206 first answer fails (`"the server ignores byte ranges"`). After a seek, flights
outside the new window are cancelled (`cancelOutsideWindowLocked`); when full, the farthest is cancelled for a waited
block (`cancelFarthestIfFullLocked`). A short final block is only stored if it is the file's last block.

### 2.4 `RemuxSession` (`Services/Remux/RemuxSession.swift`)

- Opens with libav (`probesize`/`analyzeduration` 3 000 000), reads keyframes from libav's own index
  (`avformat_index_get_entries_count`, after `av_seek_frame` so Matroska loads its Cues), cuts on keyframes
  ≥ `targetSegment` = 4 s.
- H.264 → MPEG-TS segments; HEVC → fragmented MP4 (`init.mp4` + `.m4s`) plus a sound-only MPEG-TS copy per segment
  (`hasSoundStream`). Non-Apple audio is converted to AAC (`AudioConverter`). Timestamps shifted by
  `timestampShift` = 1.4 s; `timelineBase` = 1.4 × 90 000 for the sound reader.
- Segments kept **in memory**, not on disk (class doc: "Nothing is decoded and nothing is written to storage").
  `lookahead` = 14 segments on Wi-Fi, `cellularLookahead` = 6, `reseekDistance` = 16, `byteBudget` = 110 MiB (hard
  limit ×1.5), `segmentTimeout` = 90 s; readers tracked (`readerTimeout` 30 s, `readerStep` 4, `readerSeekSeconds`
  120, `maxReaders` 4) so the player and the sound reader never cause segments to be dropped before both have read
  them (`HANDOFF-ios-remux-budget.md`). Scanner sessions: 40 MiB, 2 ahead.
- Text subtitle packets are collected while segments are made (`collectSubtitle` → `RemuxCueStore`), served as
  `sub<k>.vtt`. No separate read.
- `playlist()` adds `#EXT-X-START:TIME-OFFSET=<resume>,PRECISE=YES` when resuming.
- `RemuxService` keeps one session per role (`playback`, `recorder`, `scanner`).

### 2.5 Quick Resume (`Services/Cache/*`)

- `ResumeCacheStore`: root `Caches/ResumeCache/` (iOS may purge it), `index.json` of `ResumeCacheEntry { key, dir,
  created, lastUsed, position, bytes, savedAt?, kind? }` with Swift `Date` encoding (seconds since 2001, not epoch ms),
  `info.json`, `maxAge` 3 days, `maxTotalBytes` 600 MiB, folder `SHA256(key).prefix(10)` hex (20 chars) **+ "-" + 8 UUID
  chars**.
- `FileCacheSession`: same design and constants as desktop (`piece` 256 KiB, `runGap` 2 MiB, `indexMax` 24 MiB,
  `headKeep` 16 MiB, `outOfOrder` 64 MiB, piece names `n<start>.bin` → `o|c<start>-<end>.bin`, prefetch window
  `max(32 MiB, 60 s × bps)`). `file.json` = `FileCacheMeta { size, type, release, player, position, savedUntil, bps,
  runEnd }`: `player` ("mpv", "apple", "direct") instead of desktop's `format` + `extra`. `OriginFetch` pauses reading
  when more than 8 MiB is queued, resumes below 2 MiB. No side readers (`?for=`): iOS has none.
- `HLSCacheSession`: same naming (`ResumeCachePlaylist.swift` is the Swift twin of `shared/resumeHls.ts`), manifest,
  in-flight dedupe by name, 3 tries, 30 s, 400 ms × (n+1), subtitle renditions never stored; adds cookie handling.
- `VideoPlayerManager.load` routes AVPlayer through `ResumeCacheService.begin` (HLS) or `FileCacheService.beginNow(…,
  player: "direct")` (server files without cookies).

### 2.6 Sound reader, caption sync, auto captions, segments (`Services/HLS/*`, `Services/Subtitles/*`, `Services/Segments/*`)

- `HLSStreamReader` (actor): fetches playlists and segments with its own ephemeral `URLSession` (4 per host, 20 s), no
  cache; decrypts AES-128; `MPEGTSDemuxer` unpacks TS; decodes ADTS AAC and H.264/HEVC (VideoToolbox). Picks the audio
  rendition in the preferred language, else **the lowest-bandwidth variant**. Refuses fMP4.
- `VideoPlayerManager.load`: `streamReader = HLSStreamReader(url: soundURL ?? url, …)`. For a remuxed Torrentio file
  `url` is the local playlist (or `audio.m3u8` for HEVC): shared, no extra download. For a server's HLS stream `url` is
  the **remote** URL, even when AVPlayer plays through `HLSCacheSession`.
- `HLSAudioFeed`: decodes 5–12 s pieces up to `lookahead` = 45 s ahead, shared by auto captions (`AutoCaptionEngine`),
  sound-based segment detection (`PlaybackFeatureTap`) and caption sync (`SubtitleSync.levels`).
- `SubtitleSync` + `SpeechLevels`: same windows as desktop (60 s, pairs, 300/120 s spacing, 16 pairs, 300 s shift, 6
  own lines) but **only hears what plays** (no far windows). `SpeechLevels`: voice band = two biquads (high-pass 200 Hz,
  low-pass `min(3400, 0.45 × rate)`, Q 0.707), levels every 10 ms in dB of mean square on the 16-bit scale + 1
  (`SubtitleAligner.frameLevels`), keyed by time; `levels(…, minimumCoverage: 0.97)`. Sync is set only for the Apple
  player path (`CatalogViewModel.syncSource(for:)`); files mpv plays aren't synced.
- Segment detection: under AVPlayer, `PlaybackFeatureTap` samples `AVPlayerItemVideoOutput` 4×/s (free) plus the
  shared audio feed. Under mpv, `startScanSearch` opens a second `RemuxSession` (role `.scanner`) on
  `fileCache?.origin ?? currentURL` with `url.host != "127.0.0.1"`, i.e. **the link itself, bypassing Quick Resume**.
  The recorder (`recordingStream`) opens yet another session on the link (`role: .recorder`).

### 2.7 Downloads (`Services/Offline/OfflineStore.swift`)

Background `URLSession` (`com.vela.downloads`); Torrentio files in `piece` = 8 MiB ranged pieces, `piecesAtOnce` = 2
(64 in the background), `X-Vela-Purpose: download`, `X-Vela-Device` through a tunnel, `?dl=1` link
(`Torrentio.playableURL(for:download:)`); streams segment by segment (`segmentsAtOnce` = 4) with `resumeData`;
`maxActive` 2, backoff [2, 5, 10, 20, 30, 60], `maxFailures` 8, `spare` 512 MiB. Files in
`Application Support/Downloads`. No reuse of playback bytes. Playback (`CatalogViewModel.playOffline`): `file://` URL,
`cacheBypassURLs.insert(file)` ("never through the resume cache"), mpv or Apple converter (libav opens files natively,
`RangeReader` is only for http).

### 2.8 Party, link

`PartyCore.swift`/`shared/party.ts`: shared timeline only ("nobody has to stream time to anyone"). `DeviceLink.swift`:
encrypted commands to the desktop. Neither moves media bytes. No thumbnail/scrub previews exist in either app.

---

## 3. Consumers of media bytes

"Cache" = reads bytes another consumer also uses, fetched once. "Network" = its own download.

| Consumer | Desktop | iOS |
| --- | --- | --- |
| Player, Torrentio direct | Chromium `<video>` → byte cache `?for=play` (→ Quick Resume → link) | n/a (always converted, or mpv) |
| Player, Torrentio converted | hls.js → remux server → FFmpeg → byte cache `?for=remux` | AVPlayer → `RemuxSession` → `RangeReader` (memory) → `FileCacheSession` (Quick Resume on) or link |
| Player, Torrentio mpv | n/a | mpv → `FileCacheSession` or link (mpv's own 150 MiB demuxer cache) |
| Player, other servers' HLS | hls.js → `HlsCacheSession` (Quick Resume on) / host directly (off) | AVPlayer → `HLSCacheSession` (on) / host (off) |
| Player, other servers' files | Chromium → resume `FileCacheSession` (on) / host (off) | AVPlayer → `FileCacheSession` "direct" (on, no cookies) / host |
| Probe / track list | ffprobe → byte cache `?for=probe` (resume: side URL; saved `extra` skips it) | libav inside `RemuxSession` (same reader) |
| Keyframe index | `keyframes.ts` → byte cache `?for=keyframes` (saved in `extra` for resume) | libav index, same reader |
| Embedded subtitles | remuxed: same FFmpeg runs (free); direct: `DirectSubtitle` FFmpeg → byte cache `?for=sub` | same `RemuxSession` packets (free); mpv: mpv itself |
| Third-party subtitles | text from OpenSubtitles/SubDL (network, small) | same |
| Caption auto-sync sound | FFmpeg → byte cache `?for=sync` (windows ahead only with a healthy buffer) | `HLSAudioFeed` on the local remux playlist (Apple player only) |
| Auto captions (speech to text) | hidden `<video>` on the same URL: shared for Torrentio and resume URLs; **network again** for other servers with Quick Resume off | `HLSAudioFeed`: shared for Torrentio; **network again** for other servers' HLS (remote URL, lowest variant or audio rendition) |
| Quick Resume | layer in the chain, seeded from the byte cache (`held`) | layer under `RangeReader` / mpv / AVPlayer |
| Downloads | **network**, own request (`?dl=1` through a tunnel) | **network**, 8 MiB pieces |
| Offline playback | local files via the offline server | local `file://` |
| Segment detection while playing | `readFeatures` FFmpeg → byte cache `?for=scan` (Torrentio) / resume server / **network** (others, Quick Resume off) | AVPlayer: playback frames + audio feed (free); mpv: **network** (second `RemuxSession` on the link) |
| Segment recorder | same reader | **network** (own `RemuxSession` on the link, or a web server stream) |
| Watch party | no media | no media |
| Remote control / computer link | no media | no media |
| Thumbnails | none | none |

---

## 4. Differences and authority

### 4.1 Architecture

| Topic | Desktop | iOS | Authority |
| --- | --- | --- | --- |
| Shared byte cache | `media/fileCache.ts`, disk, 16 GiB | none; `RangeReader` per session, 48 MiB memory | Desktop. `PLAN-desktop-overfetch.md` "Design: download once, use locally"; `fileCache.ts` header calls itself "the desktop counterpart of iOS's RangeReader", built as a server because FFmpeg is a separate process. Matches the user's rule. |
| Read-ahead per reader | 1 → 8 MiB, runs 2–16 MiB, 4/8 flights | 6 MiB, runs ≤ 8 MiB, 3 flights | Both bounded; desktop's numbers are the ones tested with `test:cache`. |
| Who decodes | Chromium directly when it can, FFmpeg remux otherwise | always converted (Apple) or mpv | Platform-driven. |
| Embedded subtitles on direct play | FFmpeg reads 150 s stretches from the cache | n/a | Desktop (`remux.ts` comment "as on iOS" for the remux part). |
| Caption sync coverage | also far windows when `ahead ≥ 30 s` | only what plays | `SubtitleSync.swift` doc: "Works like the desktop app's subtitles/sync.ts, except that it only hears what plays." Desktop is the reference; iOS is a subset. |
| Sync under the fallback player | n/a | none under mpv | — |
| Downloads | one open-ended request, `If-Range` | 8 MiB pieces, 2 at once | Each follows its platform's background model. `PLAN-android.md` Part 5 copies iOS's pieces. |
| Quick Resume meta | `format`, `extra` (plan + keyframes), epoch-ms dates, folder = 20 hex | `player`, Swift dates, folder = 20 hex + `-` + 8 | Ports of each other (`store.ts` header: "port of iOS … ResumeCacheStore.swift"). Formats are per-device; nothing syncs them. |
| User-Agent | Chrome 135 Windows | iPhone Safari 18 | Per platform. |
| `X-Vela-Purpose` on stream bytes | yes, tunnel only | no (only on downloads) | Desktop (newer; `HANDOFF-desktop-overfetch.md` says the tunnel logs purpose). |

### 4.2 Nothing documents downloads reusing playback bytes

`PLAN-offline-downloads.md` and `PLAN-android.md` Part 5 describe downloads as their own fetch. Making a download reuse
cached blocks (and playback read a partial download) is new behaviour on Android, not parity. If done, the identity is
the same (`infoHash|filename`), but the tunnel distinguishes stream links from `?dl=1` download links (permission and
bandwidth class, `checkTunnel`), so only bytes, never links, should be shared.

### 4.3 Places the current apps fetch twice (don't copy these)

1. Desktop, other servers, Quick Resume off: auto captions' hidden `<video>` and `readFeatures` both fetch the host again.
2. Desktop `readFeatures` on a resume HLS master: FFmpeg's HLS demuxer may open a different variant than the one played.
3. iOS other servers' HLS: `HLSStreamReader` reads the remote URL, not the `HLSCacheSession`, and prefers the
   lowest-bandwidth variant: a second download of a whole variant (or of the audio rendition).
4. iOS mpv: segment scanner reads the link directly (`startScanSearch`), recorder opens its own session.
5. iOS with Quick Resume off: a reload or a new `RemuxSession` starts with an empty `RangeReader`.
6. iOS `RemuxSession` re-makes segments after a jump back; with Quick Resume off those bytes come from the network again
   (`HANDOFF-ios-remux-budget.md`, "made again").

---

## 5. What Android must implement

### 5.1 Conflicts with the current plan

`PLAN-android.md` Part 2 and 5, as written:

- `torrentio.resolve` returns "the file's own link, played by the WebView or by `VelaPlayer`". The WebView, Media3, and
  `VelaAudio` (`MediaExtractor`) would each fetch the link.
- `VelaIntercept` proxies each request with OkHttp and streams it: no block sharing between readers.
- Quick Resume in `VelaIntercept` plus "Media3 gets the same through a `CacheDataSource` over the same store": two code
  paths over one store, easy to diverge.
- Offline files under `https://localhost/_vela/offline/…`: fine for video, but subtitle URLs there would not get the
  `?at=…` query or re-polling (`Player.tsx` line 408).

Replace them with one native media cache that everything reads.

### 5.2 `VelaMedia` (Kotlin): one loopback server and one byte cache

A port of `media/fileCache.ts`, keeping its numbers:

- **Server**: `ServerSocket` bound to `InetAddress.getLoopbackAddress()`, port 0, random secret path segment (18
  random bytes, base64url), `Host` must equal `127.0.0.1:<port>`, `GET`/`HEAD`/`OPTIONS` only, the same CORS and
  `Expose-Headers`, `Cache-Control: no-store`. The renderer's page is `https://localhost`; loopback `http://127.0.0.1`
  is a potentially trustworthy origin in Chromium, so it should not be blocked as mixed content, and CORS `*` covers
  hls.js `fetch`/XHR. Verify both on the System WebView in Phase 1 (mixed-content mode and Local/Private Network
  Access), and add a network security config entry permitting cleartext to `127.0.0.1`.
- **Routes**, same shapes as desktop so `stores/player.ts` and `Player.tsx` need no changes:
  - `/<secret>/f/<id>/<name>?for=<purpose>` byte ranges (purposes `play`, `probe`, `keyframes`, `sub`, `sync`,
    `scan`, `resume`, plus `exo` for Media3 if it reads over HTTP).
  - `/<secret>/sub/<id>.vtt?at=&ahead=&behind=&paused=1` WebVTT with the `NOTE vela-incomplete` / `NOTE vela-sync…`
    lines.
  - `/<secret>/<id>/<local name>` Quick Resume HLS proxy (`m.m3u8`, `v0-s12.ts`…), and `/<secret>/f/<id>/video.<ext>`
    for server files.
  - Offline: `/<secret>/v/<id>.<ext>`, `/c/<id>.vtt`, `/a/<id>/<kind>.jpg`, `/h/<id>/<name>`, `/s/<id>/<n>.vtt`
    (or keep video under the intercept scheme, but subtitles must be `http://127.0.0.1:`).
- **Cache**: identity `"<infoHash>|<file name>"` (port `infoHash` and `fileName` from `torrentio.ts`); `BLOCK` 256 KiB;
  `PACK_BLOCKS` 256 (64 MiB `<pack>.bin` files written at `(n % 256) × BLOCK`, in `cacheDir/vela-cache/<id>/`, wiped at
  start); 16 MiB memory LRU; per-reader windows (1 → 8 MiB), bounded upstream runs of 2–16 MiB, 4 read-ahead flights and
  8 total; waiters per block with 30 s timeout; stall 10 s; 3 tries; 45 s open; never evict packs 0 and last, packs in
  flight, read into or waited on; other files first, then farthest. Pick a phone cap from free space (desktop's 16 GiB
  cap and 5 GiB floor are too large for many phones; keep the rule "a nearly full disk stops growing, never thrashes").
- **Upstream** (OkHttp, one client, HTTP/1.1 or 2): `Range: bytes=a-b` always bounded, `Accept-Encoding: identity`
  (OkHttp adds gzip by default and then strips `Content-Length`; set identity explicitly), `User-Agent`, and
  `X-Vela-Purpose` only to the tunnel, never to Real-Debrid. First answer `200` at byte 0 → passthrough; check
  `Content-Range` start equals the request; size change → reset; 401/403/404/410 → dead, answer readers **502** (Media3
  and FFmpeg-style readers treat a truncated body differently from an HTTP error).
- **Last block** is shorter than 256 KiB. Store it only when it is the file's last block (iOS `RangeReader` makes the
  same check).
- **`videoAt`**: move only on open-ended `play` requests (and Media3's reads) after 1 MiB; Quick Resume's `held()` and
  `front` depend on it.

### 5.3 Who reads it

| Reader | How it reads the one cache |
| --- | --- |
| WebView `<video>` (direct play) | `http://127.0.0.1:<port>/<secret>/f/<id>/<name>?for=play`. Chromium asks `bytes=0-` then `bytes=N-` on seeks; the cache turns those into bounded runs. |
| WebView hls.js (other servers) | Through the Quick Resume HLS proxy always (with Quick Resume off, just don't persist on finish), so auto captions' hidden player and any segment reader share segments by name. |
| Media3 ExoPlayer (files the WebView can't play) | A custom `DataSource` that calls the cache in process (`open(dataSpec)` → reader at `position`, `read` → `block(n)`), or `DefaultHttpDataSource` to `?for=play`. Do **not** add Media3 `SimpleCache`/`CacheDataSource` as a second store. Its `MatroskaExtractor`/`Mp4Extractor` also give embedded subtitle samples from the same bytes. |
| Speech levels for auto-sync (`VelaAudio`) | `MediaExtractor.setDataSource(MediaDataSource)` backed by the cache (in process), or `setDataSource("http://127.0.0.1…?for=sync")`. Decode with `MediaCodec`, downmix as desktop (`FC` for surround, else 0.5·(L+R)), resample to 8 kHz, voice band 200–3400 Hz (biquads as `SpeechLevels.swift` `VoiceBand`), 10 ms levels. Read only windows that are buffered, or ahead when `ahead ≥ 30 s`, stop below 10 s (`sync.ts` `HEALTHY_AHEAD`, `LOW_AHEAD`). `MediaExtractor.seekTo` before the window, read 60 s. |
| Probe / track list | No ffprobe on Android: `MediaExtractor` (or Media3 extractors) over the cache gives codecs, channels, languages, durations. The direct-vs-Media3 decision replaces `planPlayback`; Chromium-on-Android codec support differs from desktop (MKV demuxing, AC-3/E-AC-3, HEVC depend on the WebView build and device) and must be measured, not copied from `CHROMIUM_AUDIO`/`CHROMIUM_VIDEO`. |
| Embedded subtitles, direct play | Port `DirectSubtitle`: read 150 s stretches from 5 s before the viewer, next when within 60 s, ≤ 2 at once, nothing while paused, from the cache (Media3 `MatroskaExtractor` with only the text track enabled, or `MediaExtractor` if it exposes the track). Serve as `/sub/<id>.vtt` with `NOTE vela-incomplete`. |
| Embedded subtitles, Media3 play | Collect cues from the player's own text output and serve them the same way (the iOS `RemuxCueStore` idea): no extra read. |
| Quick Resume (file) | Port `resumeCache/fileCache.ts` and its chain: fresh play = byte cache upstream is the resume session (or the resume session records what the cache fetches); instant start = player → resume session → byte cache → link. Keep `held()` seeding, `side` readers, `file.json` with `extra` (track plan) so a quick resume needs no probe. |
| Quick Resume (HLS) | Port `hlsSession.ts` + `shared/resumeHls.ts` (naming must match the vectors), `manifest.json`, inflight dedupe by name. |
| Downloads | Port desktop/iOS rules (`PLAN-android.md` Part 5). To meet the user's rule beyond parity: seed the `.part` from cached blocks of the same identity before fetching, and let the cache read a download's completed byte ranges. Requires the downloader to record which ranges it has (8 MiB pieces make that natural). |
| Offline playback | Local files through the same server (or intercept), never the network; sync with `local: true`. |
| Segment reader (later) | Read through the cache (`?for=scan`) or reuse the player's decoded frames, as iOS does under AVPlayer. |
| Party, link | No media. |

### 5.4 Details that are easy to get wrong

1. Subtitle URLs must start with `http://127.0.0.1:` or the renderer won't send `?at=` and won't re-poll
   (`Player.tsx` line 408). Same for `NOTE vela-incomplete` (`cues.ts`) and the sync notes (`sync.ts`).
2. FFmpeg-style WebVTT times may omit the hour; parse it as optional (`cues.ts` `TIME`).
3. Don't let a reader's open-ended `bytes=N-` become an open-ended upstream request. Real-Debrid and the tunnel would
   then send the rest of the file (`RangeReader.swift` header: 16–18 MB per seek).
4. In-flight dedupe must cover the time between "request started" and "bytes on disk" (desktop `writing` map, iOS
   `Pull` claims): a block being written is served from memory.
5. A resume `FileCacheSession` must not treat side readers (subtitles, sync, probe, scan) as the viewer's run
   (`?for=` other than `play` → `side`), or it keeps the wrong bytes.
6. Keyed by identity, not URL: Real-Debrid and the tunnel hand out a new link on every resolve; `setUrl` keeps the
   blocks. A size change under the same identity resets.
7. `Accept-Encoding: identity` on every ranged request; a compressed body doesn't match byte ranges.
8. WebView adds `X-Requested-With: com.vela.app` to its own requests; irrelevant for `127.0.0.1` but matters for any
   request it still sends to hosts (`setRequestedWithHeaderOriginAllowList(emptySet())`).
9. `X-Vela-Purpose` and `X-Vela-Device` go to the tunnel only (`tag`, `connection().tunnel`).
10. hls.js reads `Content-Range`/`Content-Length` only if `Access-Control-Expose-Headers` lists them.
11. Media3's `DefaultHttpDataSource` may open more than one connection and reopen on seek; the cache absorbs that,
    but a stall must answer with an error inside Media3's read timeout (desktop: 30 s, then the connection is closed).
12. Android can stop a backgrounded process; the server must restart and the player must be pointed at the new port
    (iOS `LocalHLSServer.start` pings itself and rebuilds the listener for this reason).
13. Quick Resume disk layout: desktop uses epoch-ms numbers and `format`/`extra`; iOS uses Swift dates and `player`.
    Pick desktop's format (Android reuses desktop's renderer contract); nothing needs to read another platform's files.
14. Downloads through a tunnel need `?dl=1` links and `hello.allowDownloads`; never reuse a stream link for a download
    or the other way round (`checkTunnel`, `resolveLink(…, download)`).
15. Free-space rules: desktop keeps 5 GiB free and 512 MiB spare for downloads; choose phone values deliberately so the
    cache never evicts blocks the player still needs (that is where `refetchedBytes` would stop being 0).
16. Count it. Port `CacheStats` (`fetchedBytes`, `refetchedBytes`, `servedBytes` per purpose) and log it on close
    (`cache.close` in `mediaLog`), so "downloaded once" can be checked on a device the way `test:cache` checks it on
    desktop.
