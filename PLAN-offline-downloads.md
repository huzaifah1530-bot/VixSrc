# Offline downloads
Branch: `feature/offline-downloads` (worktree `C:\VixScr-offline-downloads`). Status: built. Tunnel 0.3.0 (`cargo test`), desktop (`npm run test:offline`, inside Electron against a fake tunnel) and iOS (CI build; not run on a phone yet).

Today "Download" adds a torrent to the viewer's Real-Debrid account. That goes away. "Download" now saves the video file on the computer or phone so it plays with no connection. Only the Torrentio server gets it for now (anime later). It works with a Real-Debrid token and with a Vela Tunnel password.

## What the viewer sees

### Starting a download
- **Desktop:** the Download button that already sits right after Movie / Show Settings in the details page's hero row (`DetailsPage.tsx` `hero-actions`) stays where it is. It now opens the setup page below instead of the Real-Debrid dialog. It shows only when Torrentio is the server and downloads are allowed. Nothing is added to the player's controls.
- **iOS:** the small `arrow.down.circle` icon in the Source row header goes (`PlayerSheet.swift` `nativeSourceSelectorView`, about L122-167). A full-width **Download** button goes under Reload and Save. It uses `CapsuleGlassButtonStyle` like them, and the two rows sit in a `VStack(spacing: 10)` so the gap matches the gap between Reload and Save.
- Both open a **download setup page**:
  - **Source:** the same sections as the player's source list (Recommended, Last used / Closest match, All files). The current source is picked first. Each row shows its size. Files listed as Unavailable for streaming (too high a bitrate for the password) can be downloaded, because a download doesn't play in real time.
  - **Captions:** None (the default) or one track to save with the video. Tracks inside the file are always kept because the whole file is saved, so they're listed as "In the file". OpenSubtitles and SubDL tracks are the ones the picker saves.
  - Free space on the disk, and a warning if the file won't fit.
  - **Download** starts it. For an episode, the setup page is for that episode only.
- The Download buttons that showed for files Real-Debrid doesn't have go (desktop error panel `Player.tsx` about L976-986; iOS `streamErrorOffersDownload`). A file Real-Debrid doesn't have can't be saved.

### Downloads tab
- Appears only when at least one download exists, finished or not. It hides again when the last one is deleted.
- **Desktop:** a "Downloads" item in the sidebar after Favourites (Settings sits under it in the sidebar footer). **iOS:** a tab between Favourites and Settings, shown conditionally the same way Anime is (`VixScrApp.swift`, both the iOS 18 `Tab(value:)` list and the older `.tag()` list, plus the `onChange` that moves the selection off a tab that disappears).
- A grid of posters, drawn from images saved on disk.
- **While downloading:** a progress bar along the bottom of the poster with a rough time left ("About 12 min"). Tapping it opens the detail view: speed, time left, total size, amount downloaded, the source's name, the chosen caption track, and Cancel (deletes what's been saved).
- A show has one poster. Its bar covers every episode still downloading.

### Offline title page
Opening a finished download shows a page built only from what was saved.
- **Movie:**
  - Shown: player, description, Reload, Save, Movie Settings, **Manage download**.
  - Not shown: server, source, cast.
  - iOS order: player, then Reload / Save, then Movie Settings, both moved up to where server and source were, then Manage download, then the description.
  - Desktop: the hero buttons become Play, Favourite, Movie Settings and Manage download. The player's settings menu loses the Source and Server pages.
  - **Manage:** Delete.
- **Show:** the same page, plus seasons and episodes. Only seasons with a downloaded episode are listed, and only the downloaded episodes inside them (with S1E1 and S2E2 saved, that's all you see).
  - **Manage:** delete an episode, a season, or everything. With a connection (Wi-Fi or mobile data) it also lists the episodes you don't have, each with Download. The file closest to the one you already saved is picked (the existing `closest()` matching from the old season downloads), with the same caption choice.
- **Captions:** the saved track and the tracks inside the file always work. With a connection, the usual online list (OpenSubtitles, SubDL) is offered too, using the IMDb id saved with the download.
- Watch progress uses the same keys as now (`movie:<tmdb>`, `tv:<tmdb>:<s>:<e>`) and syncs once there's a connection.

### Opening a downloaded title from anywhere else
When you open a title you've downloaded from Home, Favourites or search, what plays depends on the connection:
- **Wi-Fi:** it streams as usual.
- **Mobile data** (iOS, or any connection iOS marks as costly, such as a phone hotspot): before playing, a warning says streaming will use data and offers **Play downloaded copy** or **Stream anyway**.
- **No connection:** a prompt says you're offline and offers **Play downloaded copy**.
- **Desktop** can't tell Wi-Fi from mobile data, so any connection counts as Wi-Fi. It streams when online and shows the offline prompt when not.

## Downloads through the tunnel
Downloads are a per-password permission: the existing `allowDownloads`, renamed in the admin page to "Can download to devices". Today it only gates the Real-Debrid torrent calls. Fetching a file through `/m/` never checks it, so the tunnel has to change. Tunnel version goes to 0.3.0. No release (see `AGENTS.md`).

### What limits speed today
A password's `capMbps` hasn't limited speed since `14791b0`. It only hides files whose bitrate is too high. The only speed limit is the tunnel limit: one bucket for every password together (`limiter.rs`, `tunnel_limit_mbps`, 500 Mbps by default, set in the admin page). "What's left" below means what's left of the tunnel limit. `PLAN-vela-tunnel.md` still describes per-password buckets and gets corrected.

### Download links
- The client resolves as now, adding `?dl=1` to the `/resolve/` link. The tunnel refuses with 403 `downloads_not_allowed` unless the password may download. Otherwise it answers with a `/m/` link whose signed claims include `k: "dl"`, lasting 7 days instead of 24 hours.
- The download/stream split comes from that signed claim, not from `X-Vela-Purpose`. The header is unsigned, iOS never sends it, and desktop blocks can carry several readers at once.
- Every request on a `k: "dl"` link checks the permission. Turning downloads off cuts running downloads at the next chunk, the same way a disabled password is cut now.
- `/v1/hello` gains `"offlineDownloads": true`. A client that doesn't see it says "Update the tunnel to download" instead of failing halfway.
- The media client gets a 30 s read timeout so a stalled Real-Debrid connection doesn't hold a download open forever.

### Bandwidth
The rules:
1. **Streams come first.** Streams are anything being played. They draw from the tunnel bucket as now.
2. **50 Mbps reserve.** While at least one download is running, 50 Mbps of the tunnel limit is kept for downloads, so streams can't push downloads down to 0. With no downloads running, streams get the whole limit.
3. **Downloads share what's left.** That's the tunnel limit minus what streams used over the last second, and never less than the 50 Mbps reserve. With a 500 Mbps limit and 120 Mbps of streams, downloads share 380. With 480 Mbps of streams, streams are held to 450 and downloads share 50.
4. **Equal shares, password by password.** What downloads get is split equally between the passwords downloading, then equally between each password's own downloads. Alice with two downloads and Bob with one, sharing 90 Mbps: Alice and Bob get 45 each, Alice's two get 22.5 each. A download never gets more than its share unless others leave theirs unused.
5. **Spare share goes to the others.** A download that doesn't use its whole share (slow phone, slow Real-Debrid) gives the unused part to the other downloads. If it starts pushing for more again, it gets its fair share back.
6. **Spare reserve goes to streams.** If the downloads together use less than 50 Mbps, streams may use the rest of the reserve.

Assumption: if the tunnel limit is set to 100 Mbps or less, the reserve is half the limit, so streams are never left with nothing.

How it's built:
- A scheduler in `limiter.rs` runs every 100 ms. Streams keep drawing from the tunnel bucket, whose rate drops to the limit minus the reserve while downloads run. Each download gets its own small bucket.
- It shares out what's left by max-min fairness:
  1. A download that used less than 90% of its last allowance is "satisfied". It's given what it used plus 25% headroom.
  2. The rest is split evenly among the others, capped at their fair share.
- A satisfied download that uses its headroom counts as unsatisfied on the next tick. That's how it gets back to its fair share.
- The reserve is a constant (`DOWNLOAD_RESERVE_MBPS = 50`), not a setting.
- Unit tests follow the existing wall-clock style:
  - A stream plus a download at a 200 Mbps limit: the stream gets what it asks for up to 150, and the download never drops below 50.
  - A stream alone: it gets the full limit. Starting a download takes the reserve back within one tick.
  - Two downloads: they split evenly.
  - One slow reader: the other takes the spare.
  - The slow one speeds up: the split returns to even.
  - The permission is turned off mid-download: the download is cut.

**Limit:** the tunnel can only give streams priority over bandwidth it knows about. If the home upload is slower than the tunnel limit (say 40 Mbps upload against the 500 default), downloads and streams fight over the real line and streams lose. The admin page will say to set the tunnel limit at or just under the home upload speed. Measuring the line automatically is a later step.

### Admin page and analytics
- Downloads are counted apart from streams:
  - `Stat` gets a download count.
  - The log gets `kind = "download"`.
  - `samples` gets a downloads column.
  - Pages read "1 streaming · 2 downloading · 41 Mbps".
- The "two devices streaming at once" warning ignores downloads.

### Old app versions
The tunnel drops the Real-Debrid download calls: `torrents`, `torrents/info/{id}`, `torrents/addMagnet`, `torrents/selectFiles/{id}`, `torrents/delete/{id}`, and the Torrentio list without `nodownloadlinks`. They answer with an error that older apps already show as it is:
- HTTP 410 and `{ "error": { "code": "downloads_moved", "message": "Downloads now save to your device. Update Vela to download." } }`.
- Old desktop (`debridDownloads.ts` `rd()`) and old iOS (`RealDebrid.swift`, `Torrentio.swift` through `VelaTunnel.message`) both display `error.message` for any tunnel refusal. The old download dialog and the old Downloads list therefore show that sentence.
- `/v1/hello` keeps sending `allowDownloads`, so older apps still show their Download button and the tap gets the message, rather than the button silently vanishing.

### Found along the way
**"The tunnel sent a link that isn't its own."** Desktop compares `new URL(location).origin` with a saved address that always carries a port, and `URL.origin` drops `:443` and `:80`. iOS has the same problem with `hasPrefix`. A tunnel reached on a default port fails every resolve, downloads included. Fix: compare normalised origins on both sides.

## How it's built

### Desktop (`desktop/`)
- **Storage:**
  - Saved under `userData\Downloads`. That's not `%TEMP%`, which is wiped on start, and not `ResumeCache`, where `purge()` deletes folders it doesn't own.
  - One folder per item: `video.<ext>` (`video.part` while downloading), `meta.json`, `poster.jpg`, `backdrop.jpg`, `still.jpg` and `captions\<id>.vtt`.
  - A show folder holds the show's metadata and season and episode names, overviews and runtimes.
- **Downloader:** new `main/offline/`, separate from the player's `fileCache`, which is a single-playback cache.
  - Queue, ranged GET with `Range: bytes=<have>-`.
  - Checks the answer is a 206 starting where asked.
  - Saves state to `downloads.json` and resumes after a restart or a dropped connection.
  - **Re-resolving:** on a 410, or when the link is old, it lists Torrentio again and finds the same file by info hash and file name.
  - **Secrets on disk:** none. The `/resolve/` link holds the password or key, so it's rebuilt from `connection()` each time.
  - **Speed and time left:** averaged over the last 10 s.
  - **Finishing:** size is checked against `Content-Range`, then `video.part` is renamed.
- **Offline playback:**
  - A new route on the local media server, `/<secret>/d/<id>/video.<ext>`, serves saved files with Range.
  - It goes through the same `probe` → `planPlayback` → direct or `openRemux` path. Quick Resume already remuxes from a local URL, so that path is known to work.
  - Offline titles skip TMDB, the IMDb lookup, Torrentio and the caption searches.
- **Renderer:**
  - New routes `downloads` and `offline-details` in `stores/ui.ts` and `App.tsx`. The sidebar item goes in `Chrome.tsx`. Also updated: `sectionTitle`, `searchable`, the Ctrl+number map and the View menu.
  - New `features/offline/`: the setup dialog, the grid, the progress detail, the manage dialog and the offline / play-the-copy prompt. Online and offline come from `navigator.onLine` plus a failed TMDB call.
  - The hero row's Download button opens the setup dialog. The Download button in the player's error panel goes.
  - `features/downloads/` is replaced.
- **Removed:**
  - `debridDownloads.ts`, `torrentioDownloadCandidates`, `DOWNLOAD_OPTIONS`, the four `torrentio:download-candidates` / `debrid:*` IPC channels and their preload entries.
  - `DownloadDialog`, `DownloadsPane`, the Settings › Torrentio downloads pane, the `DebridTorrent` and `DownloadStartItem` types, and the old `.dl-*` styles that aren't reused.

### iOS (`ios/VixScr/VixScr/`)
- **Storage:**
  - Saved under Application Support/Downloads, marked `isExcludedFromBackup`. Not Caches, which iOS can empty.
  - Files get plain names (`<uuid>.mkv`). FFmpeg's `file:` path doesn't decode `%20`, so torrent names would break it.
- **Downloader:**
  - A background `URLSession` (none exists today) so downloads continue when the app is closed. `handleEventsForBackgroundURLSession` is wired in.
  - The file comes down in 32 MB `Range` pieces, one download task each, appended in order.
  - Pieces work around a limit of iOS resume data: it only works with the same URL. When a link expires, the next piece simply uses the re-resolved one.
  - Same re-resolve and state rules as desktop.
- **Playback:**
  - mpv (the default player) loads the file URL.
  - The Apple-player remux path is given the file path.
  - `VideoPlayerManager.load` is called with `useResumeCache: false`.
  - Offline titles skip `open(item)`'s TMDB calls and the Torrentio, IMDb and caption lookups.
  - Saved captions are passed in as `ExternalSubtitle` with a file URL. `selectExternalSubtitle` already reads those.
- **Connection:** `ConnectionMonitor` never checks `path.status`, so having no connection reports Wi-Fi. That gets fixed, and it gains an offline state. Then "download more episodes" shows only when there is a connection, and the Wi-Fi / mobile data / offline choice above uses the monitor's `.wifi`, `.cellular` / `.lowData` and offline states.
- **Tabs and views:**
  - `AppTab.downloads`.
  - New `Views/Offline/`: setup sheet, grid, progress detail, offline title page and manage sheet.
  - The Download button in `PlayerSheet.actionRow`.
  - `allowDownloads` is read from the tunnel so the button hides. Today iOS doesn't hide anything.
- **Removed:**
  - `DownloadStarter`, `DownloadLibrary`, `DownloadsView`, and the Real-Debrid parts of `DownloadPlanner`. `closest()` is kept.
  - The Settings › Torrentio downloads entry, the source-row icon and `streamErrorOffersDownload`.
- The app only compiles in CI, so every step ends with a CI build.

### Sync
The old `downloads` map (desktop `settings.downloads`, iOS `vela_downloads`) syncs between devices. Both apps stop writing it and ignore it when read. The field stays accepted so older app versions don't break. Saved files are per device and never sync.

## Order of work
1. Tunnel: download links and the permission check, the scheduler with the 50 Mbps reserve, the `downloads_moved` answer for the dropped Real-Debrid calls, analytics and admin page, the hello flag, the read timeout. Tests.
2. Origin fix on both clients.
3. Desktop: downloader, storage, the saved-file route and offline playback, tested against the fake tunnel with the network off.
4. Desktop screens, then removal of the Real-Debrid download feature.
5. iOS: the same steps, with CI builds.
6. Update `PLAN-vela-tunnel.md` (cap wording, downloads).

## Testing
- **Tunnel:** `cargo test`. The new e2e tests:
  - A download link needs the permission.
  - Turning the permission off cuts a running download.
  - A stream keeps priority over a download, down to the 50 Mbps reserve.
  - Two downloads split the leftover evenly.
  - A slow download gives its spare to the others.
  - An expired download link gets 410, and re-resolving works.
  - Each dropped Real-Debrid call answers 410 `downloads_moved` with the message.
- **Desktop:** downloader tests against a fake server: resume after a cut, resume after a restart, re-resolve on 410, wrong Range answers refused. Then play a saved movie and a saved episode with the network adapter off, with a saved caption and the file's own tracks.
- **iOS:** CI build, then on a phone: a download continues with the app in the background, survives the app being closed, and plays in airplane mode on both players.

## Decided
- Streams have priority over downloads, and 50 Mbps is kept for downloads while any are running.
- Downloaded title opened elsewhere: stream on Wi-Fi, warn on mobile data, offer the saved copy when offline.
- Desktop keeps its hero-row Download button, after Movie / Show Settings.
- The tunnel drops the Real-Debrid download calls and tells older apps to update.
- With a direct Real-Debrid token, downloads aren't slowed while streaming.
- Fair share is per password first, then per download.
- Downloads show a rough time left on their poster, and the exact speed, time left and sizes in their details.
