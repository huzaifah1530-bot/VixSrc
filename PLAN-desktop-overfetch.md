# Plan: Vela Desktop downloads the same file many times over

Branch: `fix/desktop-overfetch` (from `9734fa2`).

## Status

| Phase | State | Where |
|---|---|---|
| 1. Instrument | Done | Tunnel log: `range`, `content_range`, `req_id`, `purpose`, `closed_by`, `close_reason` (admin log, live table, CSV). Desktop: every tunnel request from the cache carries `X-Vela-Purpose: cache blocks=a-b for=<readers>`; events in `<userData>/logs/playback.log` (`media/log.ts`). |
| 2. Stop the loop | Done, folded into Phases 3 and 4 | `media/cues.ts` reads times with the hour optional. The open-ended forward and backfill reads are gone. Earlier openings' subtitle tracks are dropped on re-resolve. Nothing new is read while paused (`&paused=1`). |
| 3. Local file cache | Done | `media/fileCache.ts`. Probe, keyframes, remux, subtitles, scanner and Chromium direct play all read it (`torrentio.ts`, `segments/reader.ts`). Keyed by info hash + file name. |
| 4. Subtitles from the remux pass | Done | Each remux run writes one WebVTT per text track; `RemuxSubtitle` merges them. Direct-play files: `DirectSubtitle`, 150 s reads just ahead of the viewer, no backfill. A run failing on its subtitles retries without them. |
| 5. Read-ahead bound | Done | `JOB_SECONDS` 90, `AHEAD_SECONDS` 60. Cache read-ahead is 1 MB growing to 8 MB per reader; requests upstream are 2–16 MB. |
| 6. Phone check | Not started | Needs a full phone play with the new tunnel log. |

Tests: `npm run test:cache` (15, including failing, stalling, lying and dead upstreams and a full disk), `npm run test:remux` (6, real FFmpeg on H.264 + AC-3 + SRT and H.264 + AAC + SRT files), `npm run test:electron` (the whole path inside Electron: hls.js and direct playback, seeking, captions, sound for auto captions, segment matching by picture and sound, pause, reload), `cargo test` in `tunnel` (one new e2e test). Results on the 78.5 MB H.264/AC-3 test file:
- A full remux play fetched 78.5 MB in 28 requests, with 0 bytes fetched twice and every segment and caption present.
- Requests up to 75 s fetched 56.7 MB, under a bound of 66.9 MB, and nothing more while idle.

Still to check on a real Real-Debrid / tunnel play: the brief's 5-minute and full-episode totals, and seeking latency in Chromium direct play through the cache.

## Goal

Every byte of a file crosses the network at most once per viewing, whichever part of the app reads it. A full play of E03 (2.58 GB) totals close to 2.58 GB. A 5-minute play totals about 250 MB plus a stated read-ahead bound.

## Why it happens today

### Every reader downloads on its own

For one Torrentio/tunnel file, the desktop opens separate connections from each of these readers:

| Reader | Where | What it reads |
|---|---|---|
| ffprobe | `media/ffmpeg.ts` `probe` | Header (about 50 KB, open-ended request) |
| Keyframe index | `media/keyframes.ts` | Head 256 KB, Cues element |
| Remux runs | `media/remux.ts` `Job` | 240 s of media per run, open-ended `bytes=N-` |
| Embedded subtitles | `media/remux.ts` `SubtitleExtract` | Backfill 0 → position, plus forward reads position → end of file |
| Intro/credits scanner | `segments/reader.ts` | 140 s chunks. It goes to the server directly, on purpose (`directFileFor`). |
| Chromium, direct play | `<video src>` | Its own range requests |
| Auto-caption hidden player | `autoCaptions.ts` | Shares the remux segments for HLS. For direct play it is a second Chromium read. |

None of them shares bytes with another.

### The 18 s loop (bug in `SubtitleExtract`)

- **Stuck progress marker.** `reached` is parsed with `/(\d+):(\d\d):(\d\d)\.(\d{3}) -->/`. FFmpeg's WebVTT muxer leaves the hour out while it is zero (`webvtt_write_time`, `libavformat/webvttenc.c`). So for the first hour of a file `reached` never moves.
- **A new read every ~18 s.** `covered()` fails about 15 to 18 s after each read starts, and the 3 s poll then starts another forward read to the end of the file at 8×.
- **Overlap.** `MAX_SUB_READS = 3` kills the oldest forward read only when three are running. That gives lifetimes of exactly 2 cycles (~35.5 s) while the backfill read runs, and 3 cycles (~53.5 s) after it ends. In the log the switch is at 21:17:23, when the 572 MB backfill from 21:13:52 ended.
- **Leaks.** Extracts for the same URL are never disposed on reload or track change, so their open-ended reads run to the end of the file. This explains the 1 to 2 GB long requests; Phase 1 confirms it.
- **Remux is fine.** Runs are visible at 21:15:33, 21:19:33, 21:23:33 and 21:27:33 (about 210 MB each, exactly 4 min apart). E06's "healthy" pattern is the same rhythm.
- **Codec is a lead, not a cause.** What separates the files is whether an embedded text subtitle track is selected (Phase 1 checks this).

### Even without the bug, subtitles cost a full copy

Subtitle lines sit inside the same Matroska clusters as the picture and sound. To find every line, FFmpeg has to download all the video and audio in those clusters.

## Design: download once, use locally

```
                 tunnel / Real-Debrid
                          │   bounded ranges, ≤3 at a time, each block once
                          ▼
         ┌──────── local file cache (main process) ────────┐
         │ blocks on disk, 127.0.0.1 server, Range support │
         └────────────────────────────────────────────────┘
            │          │            │             │            │
         ffprobe   keyframes    remux runs     scanner    Chromium (direct play,
                                    │                       hidden caption player)
                                    ├─► HLS segments ─► hls.js player, hidden caption player
                                    └─► subtitle cues ─► player captions
```

### Layer 1: local file cache (new `desktop/src/main/media/fileCache.ts`)

The cache is the desktop counterpart of iOS `RangeReader`. The desktop runs FFmpeg as a separate process, so the cache is a local HTTP server that FFmpeg and Chromium read from, not an in-process reader.

- **One `CachedFile` per file.** It is keyed by the file's identity, not the URL: Torrentio info-hash + file name + `Content-Length`. A re-resolve that hands out a new tunnel token therefore reuses the blocks already downloaded. Today every reload downloads again.
- **Local address:** `http://127.0.0.1:<port>/<secret>/f/<id>`. The host check and secret path are the same as the remux server's (no DNS rebinding). It answers GET/HEAD with `Range`: `206` with `Content-Range` and `Accept-Ranges`, or `200` without a range.
- **Storage.** 1 MiB blocks as separate files in `temp/vela-stream/<id>/`, plus an in-memory bitmap of which blocks are present. This avoids NTFS zero-filling a 12 GB pre-sized file. The block size gets measured in Phase 3a and may change.
- **Upstream requests.**
  - Always bounded: `bytes=a-b`, at most 16 MiB per request, at most 3 in flight per file.
  - A block already in flight is waited for, not fetched again.
  - 3 tries per block. A request that sends nothing for 10 s is dropped and retried.
  - These are the same rules as iOS.
- **Serving.** Bytes go to a reader as they arrive from upstream, not after the whole block is stored, so start-up and seeking don't wait for a full block.
- **Driven by real consumption.**
  - Upstream fetching follows what local readers actually read, plus a small window: 8 MiB ahead of each reader's position.
  - Node's socket backpressure stops a reader that isn't reading.
  - An FFmpeg open-ended `bytes=N-` to the cache costs nothing upstream beyond that window.
  - When a reader disconnects, requests that only served it stop.
- **Pinned blocks.** The first and last 4 blocks (header, Cues, tags) are never evicted, so every FFmpeg open after the first one is free.
- **Size cap.** 16 GB across all files, while keeping at least 5 GB of disk free. Blocks are evicted farthest from the playback position first, with blocks behind playback counting double (the iOS rule). Deadpool (12.6 GB) fits whole.
- **Lifetime.** The cache is deleted when the player closes or moves to another file, and on app start, the same as the remux temp folder today. Keeping it for resume is listed under later options.
- **Fallback.** If upstream ignores ranges (`200` to a ranged request) or sends no size, the file is passed through without caching, and the log says so.
- **Request tags.** Upstream requests carry `User-Agent: DESKTOP_UA` and `X-Vela-Purpose: cache block=<a>-<b> for=<reader>`.

### Readers moved onto the cache, in this order

1. **ffprobe, keyframes, remux runs.** In `torrentio.ts`, `torrentioResolve` opens the `CachedFile` first and hands its local URL to `probe`, `keyframeTimes` and `openRemux`. FFmpeg's `-reconnect` flags stay.
2. **`SubtitleExtract`.** It reads from the cache URL until Layer 2 replaces it.
3. **Scanner.** `directFileFor` returns the cache URL, so scanned stretches are reused by playback and the other way round.
4. **Chromium direct play.** For `plan.direct`, the player gets the cache URL instead of the tunnel URL.
   - `network.ts` already skips header injection for `127.0.0.1`, and the cache adds its own CORS headers like the remux server does.
   - The hidden auto-caption `<video>` shares the cache, so its second read stops costing a download.

### Layer 2: subtitles from the remux pass (iOS `RemuxCueStore` approach)

- **Extra outputs.** Each remux `Job` adds one WebVTT output per text subtitle track (up to the 12 that `embeddedSubtitles` lists) from the same input: `-map 0:<s> -c:s webvtt -f webvtt <dir>/j<id>_s<k>.vtt`. Subtitle packets are tiny, so switching track is instant for everything already read.
- **Serving.** The subtitle endpoint merges and de-duplicates cues from finished and running runs, and parses times with the hour optional. The player's 3 s poll stays as it is.
- **What gets removed.** Remuxed files no longer start any separate subtitle FFmpeg, backfill or forward.
- **Direct-play files.** These have no remux run. One paced read through the cache covers them:
  - it starts at the playback position and is bounded to the position + 120 s (`-readrate 1.5`);
  - it is stopped while paused and restarted on seek;
  - there is no backfill before the resume point, so a seek back reads from there.

  The read only runs a little ahead of the picture, and Chromium then reads the same blocks from the cache, so it costs no extra download.

### Layer 3: read-ahead bound

- Today a remux run makes 240 s and the next one starts when playback is within 90 s of what's ready. That can mean up to ~330 s ahead: ~270 MB for E03, ~580 MB for Deadpool.
- Default: `JOB_SECONDS` 240 → 90 and `AHEAD_SECONDS` 90 → 60, about 150 s ahead (~125 MB for E03). FFmpeg opens after the first are served from pinned cache blocks, so shorter runs cost no extra download.
- The hls.js `maxBufferLength` (45 s player, 30 s hidden) stays as it is.

## Phases

### Phase 1: instrument and confirm (before any behaviour change)

- **Tunnel** (`server.rs`, `analytics.rs`). New request-log columns, migrated like the existing `ALTER TABLE` ones:
  - `range` and `content_range`;
  - `req_id`;
  - `purpose` (from `X-Vela-Purpose`);
  - `closed_by` (`client` / `upstream` / `complete`) and `close_reason`.

  They appear in the admin request log and in the CSV export. Only `Range` and `If-Range` go on to Real-Debrid, as now.
- **Desktop.** Every reader sends `X-Vela-Purpose`: `-headers` for FFmpeg, a header on `fetch` for the keyframe reader. A main-process event log in `userData/logs` records:
  - remux job start and stop, with the reason;
  - segment requests;
  - subtitle extract and read start and stop, with `reached`;
  - each `covered()` result.
- **Repro.** E03 WEB, 5 min without seeking, embedded English subtitles on, then the same with them off. E06, with its subtitle tracks recorded (`ffprobe`: text or PGS) and which caption was picked. Deadpool, the same on/off pair, with its audio codec noted.
- **Done when** every request in the 18 s loop, and every long request, has a known purpose.

### Phase 2: stop the loop (small, can ship on its own)

All in `remux.ts`:
- The WebVTT time regex takes an optional hour.
- At most one forward read per extract.
- Superseded extracts are disposed on re-resolve and on track change. The renderer tells main the active track over IPC.
- Subtitle reads stop after 30 s of pause.

This removes the ~90 Mbps waste right away. A full extra copy for subtitles remains until Phase 4.

### Phase 3: local file cache

- **3a.** `fileCache.ts` with unit tests against a fake upstream that counts the bytes served per range. Measure block size and disk throughput on Windows.
- **3b.** Move ffprobe, keyframes and remux runs onto the cache.
- **3c.** Move `SubtitleExtract` and the scanner (`directFileFor`) onto it.
- **3d.** Move Chromium direct play and the hidden caption player onto it.
- **3e.** Key cache entries by file identity, so re-resolves reuse blocks.

### Phase 4: subtitles from the remux pass

WebVTT outputs on `Job`, the merged cue endpoint, removal of separate subtitle reads for remuxed files, and the paced reader for direct-play files.

### Phase 5: read-ahead bound

New `JOB_SECONDS` / `AHEAD_SECONDS` values, measured with the Phase 1 log.

### Phase 6: phone check (separate)

Full phone play with the new `range` column: check for repeated byte ranges, and look at the 21:05:30 reopen and the bursts. The iOS reader already bounds its requests, so this is a check rather than expected work.

## Verification

- **Byte-count test** (new `scripts/cache-test.ts`). Through a fake upstream: probe, keyframes, 3 remux runs, subtitle cues, the scanner and Chromium-style range reads over the same file. No byte is served upstream twice while under the cache cap.
- **5-minute desktop play, subtitles on, no seeking.** The tunnel total is about 250 MB plus the bound from Layer 3. There are no `purpose=sub-*` upstream requests for remuxed files and no repeating ~18 s requests.
- **Full play of E03.** The total is close to 2.58 GB plus FFmpeg's small opening reads (pinned blocks, about 1 MB in total).
- **Paused 2 minutes.** No upstream bytes after the buffers fill.
- **Reload mid-episode.** Blocks already downloaded aren't fetched again.
- **No overlapping `range` values** for one file in one session.
- **Existing tests.** `cargo test` in `tunnel`, and `desktop/scripts/*-test.cjs`. New unit tests cover the WebVTT time parse, cache range maths (short last block, upstream ignoring ranges, abort mid-block) and eviction order.

## Defaults I chose (say if you want them different)

| | Default | Alternative |
|---|---|---|
| Cache cap | 16 GB, at least 5 GB free | Whole file always, or a window around playback |
| Cache lifetime | Deleted when the player closes or changes file | Kept for resume, like the iOS resume cache |
| Order | Phase 2 quick fix first, then the cache | Straight to the cache |
| Read-ahead | 90 s runs, next starts 60 s ahead (~150 s) | Keep 240 s / 90 s |
| Subtitles before the resume point | Not read until you seek back | Backfill (downloads skipped parts) |

## Risks

- **Disk.** Up to 16 GB in temp. The cap and free-space check guard it. A Windows block-file write speed below the tunnel speed would show up in Phase 3a.
- **Chromium seeking latency** through the local server. Measured in 3d. The fallback is to leave direct play on the tunnel URL, which keeps Phase 4's paced reader as the only extra cost.
- **Tunnel tokens expiring mid-play.** The cache keeps blocks across re-resolves (3e). A `401`/`403` upstream triggers a re-resolve rather than an error.
- **Scanner reading ahead by design.** Its stretches are downloaded once and reused if playback reaches them. Stretches the viewer never watches still count. Its existing hint-first order keeps that small.

No version bump or release is part of this work (AGENTS.md).
