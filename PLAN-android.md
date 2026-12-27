# Vela for Android (APK)

Branch: `feature/android-port`, made from `main` at `69e08b6` (Vela 1.12.0).

Status: Phase 0 done. The debug APK (versionCode 11200) opens to the desktop UI on a Pixel Tablet emulator (Android 17, 1280 × 800 dp) with a black launch, light system bar icons, the toolbar below the status bar, no window buttons, and Home loaded from TMDB, which is the first call moved to `desktop/src/core`. Every other call is a stub (`android/host/index.ts`). Not done yet: `__VELA_TARGET__` in the Electron config (added with its first use) and a CI run on GitHub (the branch isn't pushed).

This replaces the first Android plan on `feature/android-apk` (`425b3bd`), which was written against 1.11. Since then `main` has gained downloads, Quick Resume, subtitle auto-sync, TVmaze release dates, error reports and the design rules in `DESIGN.md`. All of those are covered below.

One APK, two layouts:

- **Large window** (tablet, Chromebook, Android desktop windowing, Samsung DeX, an external 1920 × 1080 screen): the desktop UI. It is the same React renderer as `desktop/src/renderer` (HTML, CSS and TypeScript), so it looks the same as it does now.
- **Phone-sized window**: a phone UI that copies the iOS app (`ios/VixScr`) as closely as Android allows.

The app switches between the two while it runs, so resizing a window (split screen, freeform windows, folding a foldable) changes the layout without restarting.

Sizes in this plan are in dp, which is what CSS pixels are in the Android WebView. A phone whose screen is 1080 × 2400 physical pixels is about 412 × 915 dp, so it gets the phone layout. A 1920 × 1080 monitor at density 1 is 1920 × 1080 dp, so it gets the desktop layout.

## Rules

- No GitHub Releases or tags (see `AGENTS.md`). `android-build.yml` only uploads the APK as a workflow artifact. An APK goes on `huzaifah1530-bot/Vela` only when asked.
- The Electron app must not change for users. Every change to `desktop/` is either a move with no change in behaviour, or new code that only runs on Android. The desktop screenshot tests (see Testing) must match before and after.
- One copy of the UI code. The Android app builds from `desktop/src/renderer` and `desktop/src/shared`. It does not fork them.
- `DESIGN.md` applies to both layouts. Phase 1 adds an Android section to it (see "Design rules for Android").

## What is being ported

The desktop app has two halves, and only one of them can run on Android as it is.

| Half | What it is | On Android |
| --- | --- | --- |
| Renderer (`desktop/src/renderer`) | React 19, zustand, hls.js, CSS in `styles/`. Talks to the main process only through `window.vela` (the `VelaApi` type in `shared/types.ts`, wired in `preload/index.ts`: about 80 calls and 9 event channels). | Runs in the Android System WebView. |
| Main process (`desktop/src/main`) | Node and Electron: `fetch` with forged `User-Agent`/`Referer`, `session.webRequest` hooks and Ghostery, `safeStorage`, FFmpeg through `child_process` (remux, subtitle sync, segment reader), local HTTP servers (remux, downloads, Quick Resume), a TCP server with Bonjour, `<webview>`, file dialogs, the updater. | Can't run. Each part is replaced (tables below). |

`window.vela` is the seam. Android gets its own implementation of `VelaApi`, and the renderer doesn't know which one it has.

## Approach

**Chosen: Capacitor 9 (latest 9.2.1, 22 December 2026) hosting the existing renderer, plus Kotlin plugins.**

| Option | Desktop look on big screens | Phone look like iOS | Work | Verdict |
| --- | --- | --- | --- | --- |
| Capacitor + existing renderer + Kotlin plugins | Same code, so the same look | New React phone shell, styled like iOS | Medium | **Chosen** |
| Native Kotlin + Jetpack Compose, as iOS did with SwiftUI | The whole desktop UI redrawn in Compose, so it won't match | Good, but Compose draws Material, so the iOS look is hand-made either way | Very large: a third full copy of the app | Rejected: fails "sized up looks like the current one" |
| nodejs-mobile running `desktop/src/main` | Same | Same as chosen | Medium, plus about 40 MB of APK | Rejected: `session`, `safeStorage`, `<webview>` and FFmpeg still don't exist, so most of `main/` needs rewriting anyway |

Capacitor 9 supports Android 8 (API 26) and newer, targets API 37, and needs Node 24 to build ([Capacitor releases](https://github.com/ionic-team/capacitor/releases), [Android docs](https://capacitorjs.com/docs/android)). hls.js needs MSE and the glass needs `backdrop-filter`. Every System WebView that still gets updates has both.

## Project layout

```
android/                       Capacitor project (new)
  package.json                 @capacitor/core, cli, android, app, haptics, keyboard, splash-screen
  capacitor.config.ts          appId com.vela.app, webDir dist, android.path native
  vite.config.ts               builds the desktop renderer with the same aliases as electron.vite.config.ts,
                               define __VELA_TARGET__ = 'android', __VELA_VERSION__
  web/                         Android entry: index.html (same CSP, viewport-fit=cover) and boot.ts, which
                               installs window.vela, loads android.css, then starts desktop/src/renderer/main.tsx
  host/                        TypeScript implementation of window.vela for Android
  native/                      Gradle project (made by `npx cap add android`)
    app/src/main/java/com/vela/app/
      MainActivity.kt
      plugins/VelaHttp.kt      OkHttp requests with any headers, no CORS
      plugins/VelaSecure.kt    Android Keystore AES-GCM secrets
      media/                   VelaMedia: the 127.0.0.1 server and the one byte cache every reader
                               uses (files, HLS proxy, /sub/ captions, Quick Resume, offline routes)
      plugins/VelaIntercept.kt headers and CORS for the page's non-media requests
      plugins/VelaEmbed.kt     second WebView for embedded web players
      plugins/VelaPlayer.kt    Media3 player on a VelaMedia data source, for files the WebView can't play
      plugins/VelaAudio.kt     decodes a file's sound from VelaMedia to speech levels (auto-sync)
      plugins/VelaDownloads.kt downloads, run as user-initiated data transfer jobs, sharing VelaMedia's bytes
      plugins/VelaLink.kt      NSD discovery and the TCP socket for the computer link
      plugins/VelaSystem.kt    insets, font scale, predictive back, orientation, immersive mode,
                               caption style, files, updates
desktop/src/core/              (new) main-process logic that only needs HTTP, moved out of main/
desktop/src/renderer/phone/    (new) the phone shell, loaded only in the Android build
desktop/src/renderer/styles/android.css  (new) touch and font rules, loaded only in the Android build
.github/workflows/android-build.yml      (new)
```

The applicationId is `com.vela.app`, the same as the desktop `appId`. `versionName` comes from `desktop/package.json`, and `versionCode` = major × 10000 + minor × 100 + patch (1.12.0 → 11200).

`__VELA_TARGET__` is `'electron'` in the Electron build, so every `if (__VELA_TARGET__ === 'android')` branch, the phone shell and `android.css` are removed from the Electron bundle at build time.

### The page's origin is permanent

Capacitor serves the renderer from `https://localhost`. Favourites, watch history, settings and the rest of the library live in that origin's `localStorage`. Changing the scheme or host later would lose all of it for every user, so `androidScheme` and `hostname` are set once in Phase 0 and never changed.

## Part 1: `window.vela` on Android

### Share the main-process logic instead of rewriting it

Most of `main/` is scraping and API calls that only need an HTTP client that can set any header. These files move to `desktop/src/core/` and take an injected `Http` interface (`get(url, headers, timeout)` returning status, headers and text; `head`; `post`):

`http.ts`, `tvmaze.ts`, `skip.ts`, `resolvers/streams.ts`, `resolvers/torrentio.ts` (the listing and link half; the remux half stays in `main/`), `resolvers/tunnel.ts`, `resolvers/animekai.ts`, `subtitles/thirdParty.ts`, `subtitles/subdl.ts`, `subtitles/align.ts` (already pure), `account.ts`, the TMDB handler in `main/index.ts`, and the "is there a newer version" half of `updater.ts`.

Electron's main process passes Node's `fetch`. Android's host passes the `VelaHttp` plugin. The Node-only pieces inside them change as follows:

| Uses | Replace with |
| --- | --- |
| `node:crypto` in `animekai.ts` | `@noble/hashes` / `@noble/ciphers` (`@noble/ciphers` is already used by the link) |
| `node:zlib` in `subdl.ts` | `fflate` |
| `node:fs` + `safeStorage` for the Real-Debrid token, tunnel password, SubDL key and account session | an injected `SecretStore`: Electron keeps its current files, Android uses `VelaSecure` |

The tests that touch this code (`test:tunnel`, `test:recommended`, `test:released`, `test:rating`, `test:intro`, `test:subsync`, `test:parity`) run against the moved code, which shows the move changed nothing.

`VelaHttp` is our own plugin rather than `CapacitorHttp`, because `CapacitorHttp` patches every `fetch` in the page and moves bodies through the bridge as strings. Ours is called only by the host, for text and JSON. Media never crosses the bridge.

Vela Tunnel can be an `http://` address on a home network, so the network security config allows cleartext traffic. Keystore keys don't survive Android's cloud backup, so the encrypted secrets are excluded from it (`dataExtractionRules`). After a restore to a new phone the viewer signs in to Real-Debrid again, instead of the app failing to decrypt.

### Everything else in `VelaApi`

| `VelaApi` | Android |
| --- | --- |
| `platform`, `version` | `'android'` and the APK's `versionName`. The `platform === 'win32'` checks (caption style in `Player.tsx` and `SettingsWindow.tsx`) get an Android branch that opens the system caption settings. `errorReport.ts` reports "Android 15 · arm64" instead of reading the user agent. |
| `window.minimize / toggleMaximize / close / isMaximized / popupMenu` | No-ops, or the app menu as a sheet. The desktop toolbar hides the caption-button space when `platform === 'android'` (`systemCaptionButtons()` in `Chrome.tsx` already returns false). |
| `window.setFullScreen` | Immersive mode (system bars hidden) plus orientation lock on phones. |
| `window.setPlaybackActive` | Keeps the screen on while a video is open, and starts the media session (Part 2). |
| `window.openSettings`, `showMainWindow` | Settings opens inside the main window: as a full-window overlay in the desktop layout, and as the Settings tab on phones. `showMainWindow` is a no-op. |
| Settings in the same document | On desktop the settings window is a second document, so the stores reload from `storage` events. Those events don't fire inside one document. The stores are shared there, so nothing needs reloading, but `debridLink.ts` and `syncStatus.ts` listen for a `storage` key to refresh. They get a same-document event as well (`syncStatus.ts` already has one for sync status). |
| `saveFile`, `openFile` (backups) | Storage Access Framework (`ACTION_CREATE_DOCUMENT`, `ACTION_OPEN_DOCUMENT`). |
| `openExternal` | Chrome Custom Tabs, `https://` only, as now. |
| `captions.systemStyle / openSettings` | `CaptioningManager` / `Settings.ACTION_CAPTIONING_SETTINGS`. |
| `tmdb`, `tvmaze`, `resolveStreams`, `torrentio.streams`, `anime.*`, `skip.*`, `subtitles.thirdParty`, `subdl.*`, `debrid.*`, `fetchText`, `checkServer` | `desktop/src/core` over `VelaHttp`. |
| `torrentio.resolve / release` | Opens the file in `VelaMedia` and returns its `http://127.0.0.1` address, with the probe's track list and the engine to use (WebView or `VelaPlayer`). There is no remux (Part 2). |
| `setPlaybackHeaders` | Hands the stream's headers to `VelaMedia`, which sends them upstream (Part 2). |
| `embed.*`, `on('embed-sniffed')` | Part 2. |
| `offline.*`, `on('offline-changed')` | Part 5. |
| `resumeCache.*` | Part 5. `begin` and `beginFile` always return a `VelaMedia` address for other servers' streams, even with Quick Resume off (then nothing is kept at the end), so no reader goes to the host itself. Until Quick Resume lands, `instant` returns `null` and `list` returns nothing. |
| `segments.*` | Phase 4. Until then `available` returns `false`, which hides "Record a segment…" as on a desktop without FFmpeg. |
| `link.*`, `on('link')` | Part 6. |
| `updater.*`, `on('update-…')` | Part 7. |
| `on('open-tmdb-id' / 'open-party')`, `pendingParty` | Intent filters for `vela://` and `vixscr://`, delivered through `@capacitor/app`'s `appUrlOpen`. |
| `on('menu' / 'maximized')` | Never fire. Android's back button and gesture go to the same `back` command the desktop menu sends (see "Back"). |

## Part 2: Playback

### Rule: each byte of a video comes over the network once

Every part of the app that reads a video reads it from one place on the phone: the player, the second player behind auto captions, the track probe, captions inside the file, the sound that auto-sync listens to, the segment reader and recorder, Quick Resume and downloads. None of them goes to Real-Debrid, the Vela Tunnel or a stream host by itself. This is the desktop's design ("download once, use locally" in `PLAN-desktop-overfetch.md`, built in `main/media/fileCache.ts`), and Android copies it, numbers included. The research behind this section is in `.research/media-pipeline.md`.

An earlier draft of this plan let the WebView and Media3 each play the link, proxied every request through OkHttp in `VelaIntercept`, and had `VelaAudio` open the file a third time. That would have downloaded the same film up to three times. It is replaced by the design below.

The existing apps have a few places where they fetch the same bytes twice (listed in the research, section 4.3: the desktop's hidden captions player and segment reader on other servers with Quick Resume off; iOS's segment reader on other servers' HLS, which picks the lowest variant; iOS's scanner and recorder under mpv; iOS's empty `RangeReader` after a reload). Android doesn't copy those.

### `VelaMedia`: one local server and one byte cache

`VelaMedia` is a Kotlin port of `main/media/fileCache.ts`, the parts of `main/media/remux.ts` that serve subtitles, `main/resumeCache/*` and the offline server. It is one HTTP server on `127.0.0.1` with one byte cache under it.

**Server.** A socket bound to the loopback address on a random port, with a random 18-byte secret as the first path segment. It refuses any `Host` other than `127.0.0.1:<port>`, answers only `GET`, `HEAD` and `OPTIONS`, and sends the same `Access-Control-Allow-Origin`, `Access-Control-Expose-Headers` (hls.js needs `Content-Range` and `Content-Length`) and `Cache-Control: no-store` as the desktop. If Android stops the process, the server starts again on the next request from the page and the player is given the new address, as iOS's `LocalHLSServer.start` does.

**Routes.** The same paths as the desktop, so `stores/player.ts` and `Player.tsx` don't change:

| Path | Serves |
| --- | --- |
| `/<secret>/f/<id>/<name>?for=<purpose>` | Byte ranges of a file. Purposes as on desktop: `play`, `probe`, `keyframes`, `sub`, `sync`, `scan`, `resume`. |
| `/<secret>/sub/<id>.vtt?at=&ahead=&behind=&paused=1` | Captions from inside the file as WebVTT, with `NOTE vela-incomplete` while more is coming. |
| `/<secret>/<id>/m.m3u8`, `v0-s12.ts`, … | Other servers' HLS through Quick Resume, names from `shared/resumeHls.ts`. |
| `/<secret>/f/<id>/video.<ext>` | Other servers' plain files through Quick Resume. |
| `/<secret>/v/…`, `/c/…`, `/a/…`, `/h/…`, `/s/…` | Downloaded files, captions, artwork and streams, as the desktop's offline server. |

Subtitle addresses have to start with `http://127.0.0.1:`. Only then does `Player.tsx` (line 408) add `?at=&ahead=&behind=&paused=1` and keep asking while the file says it is incomplete. So downloaded captions are served here too, not under `https://localhost`.

**Cache.** The same numbers as `fileCache.ts`, checked by porting its `test:cache` cases to Kotlin unit tests:

- Files are known by `<infoHash>|<file name>`, not by link. Real-Debrid and the tunnel give a new link on every resolve; the blocks already fetched stay usable. A different size under the same name starts the file again.
- 256 KiB blocks, kept in 64 MiB pack files in the app's cache folder and in a 16 MiB memory cache. The last block of a file is shorter and is only accepted as the last block.
- Requests to the network always have an end (`bytes=a-b`), between 2 and 16 MiB. Each reader's read-ahead grows from 1 to 8 MiB, with at most 4 read-ahead requests per reader and 8 in total. A block that is already being fetched is waited for, never fetched again; a block being written to disk is served from memory.
- A request that stalls for 10 s is retried, three tries in all. A reader that waits 30 s gets an error. A dead link (401, 403, 404, 410) answers `502`, not a cut-off body, so Media3 and the WebView report an error instead of a short file.
- Every request upstream sends `Accept-Encoding: identity`, because OkHttp otherwise asks for gzip, which breaks byte ranges. `X-Vela-Purpose` and `X-Vela-Device` go to the tunnel only, never to Real-Debrid.
- Eviction keeps the first and last pack of every open file and anything being read or waited on, and drops other files first, then the packs farthest from the viewer. The limits are the desktop's, unchanged: at most 16 GiB on disk, and 5 GiB of the phone's storage always left free. Below that the cache keeps blocks in memory only and stops growing, which is how the iPhone app always works (a 48 MiB in-memory `RangeReader`). It never throws away blocks the player still needs to make room.
- `CacheStats` (`fetchedBytes`, `refetchedBytes`, bytes served per purpose) is ported and written to the media log when a file closes. On a test device, `refetchedBytes` must be 0 and `fetchedBytes` must not exceed the file's size after a normal watch.

**Headers for other servers.** The desktop's `network.ts` adds the stream's `Referer`, `Origin` and `User-Agent` (from `setPlaybackHeaders`) and rewrites CORS. On Android, the requests that carry media go through `VelaMedia`, so it adds those headers itself. `VelaIntercept` remains only for the page's own non-media requests that need them (subtitle sites, embed pages). `X-Requested-With` is turned off with `WebSettingsCompat.setRequestedWithHeaderOriginAllowList(emptySet())`.

**Checked on the System WebView (145, emulator, 27 December 2026):** the page at `https://localhost` loads `http://127.0.0.1` video and reads it with `fetch` and XHR (ranges, `Content-Range` exposed) with no mixed-content or Local Network Access block and no network security config entry. What `<video>` does with each kind of file:

| File | WebView |
| --- | --- |
| H.264 + AAC, MP4 or MKV | Plays, seeks |
| H.264 + AC-3, E-AC-3 or DTS, MP4 or MKV | Picture plays, **no sound** (no decoder): Media3 |
| HEVC 8-bit and 10-bit | Decode error or no picture on the emulator, which has no hardware HEVC. Real phones differ, so the choice is made per device from `MediaCodecList`, never from a fixed list. |
| Subtitles inside an MKV | Not exposed as text tracks: the `DirectSubtitle` port is needed, as planned |
| MSE | AVC and HEVC yes, AC-3 and E-AC-3 no |

The WebView asks for `bytes=0-`, then the end of the file, then open-ended ranges from each seek point, the same as desktop Chromium. So the cache's rule of only bounded requests upstream applies here unchanged.

### Who reads the cache

| Reader | How |
| --- | --- |
| WebView `<video>`, files it can play | `…/f/<id>/<name>?for=play`. The WebView's open-ended `bytes=N-` requests become bounded requests upstream. |
| WebView hls.js, other servers' HLS | Always through the `…/<id>/m.m3u8` proxy, also with Quick Resume off (then nothing is kept when the video closes). The auto-captions player and the segment reader ask for the same segment names, so they share them. |
| Media3, files the WebView can't play | A Kotlin `DataSource` that reads the cache in process (`open` places a reader at the position, `read` takes blocks). Media3's `SimpleCache` is not used, because it would be a second copy. |
| Track probe | `MediaExtractor` or Media3's extractors over the cache, in place of ffprobe. The WebView-or-Media3 choice is made from what this probe finds and from codec support measured on Android, not from the desktop's `CHROMIUM_AUDIO` / `CHROMIUM_VIDEO` lists. |
| Captions inside the file, WebView playback | A port of `DirectSubtitle`: reads 150 s stretches from 5 s before the viewer, the next one when within 60 s, at most two at once and none while paused. Media3's `MatroskaExtractor` with only the text track selected reads them from the cache. Served at `/sub/`. |
| Captions inside the file, Media3 playback | Taken from the player's own text output and served at `/sub/` (as iOS's `RemuxCueStore`), so there is no extra read. |
| Auto-sync sound (`VelaAudio`) | `MediaExtractor` with a `MediaDataSource` over the cache. Decoded with `MediaCodec`, mixed down as on the desktop (the centre channel for surround, otherwise half of left plus right), resampled to 8 kHz, filtered to 200–3400 Hz as in `SpeechLevels.swift`, levels every 10 ms. It reads 60 s windows already buffered, and windows ahead only while 30 s or more is buffered, stopping below 10 s (`HEALTHY_AHEAD`, `LOW_AHEAD` in `sync.ts`). `align.ts` runs unchanged in the page. |
| Auto captions | The hidden second player reads the same local address as the main one. |
| Segment reader and recorder | `?for=scan` from the cache, or the HLS proxy's segments. |
| Quick Resume | Part 5. |
| Downloads | Part 5. |

Readers other than the player don't move the viewer's position. Only `play` requests (and Media3's reads) past the first 1 MiB do, as on the desktop, because Quick Resume decides what to keep from that position.

### Real-Debrid files the WebView can't play: Media3

The desktop plays Dolby, DTS and wrong-first-audio-track files by remuxing them with FFmpeg into a local HLS stream (`main/media/remux.ts`). FFmpegKit, the usual way to get FFmpeg on Android, has been retired, so that can't come across.

Android doesn't need the remux. Media3 ExoPlayer (stable 1.11.2, 21 December 2026, [release notes](https://developer.android.com/jetpack/androidx/releases/media3)) plays MKV and MP4 through the `VelaMedia` data source and can pick any audio track. AC-3 and E-AC-3 decode on most devices. DTS and TrueHD need the FFmpeg audio decoder extension. Jellyfin publishes it prebuilt as `org.jellyfin.media3:media3-ffmpeg-decoder`, but its latest is 1.9.0+1 and it must match the Media3 version. So either Media3 is pinned to 1.9.x, or CI builds the extension against current Media3 with the NDK. CI builds it, so Media3 stays current.

To keep Vela's own controls, Media3 draws into a `SurfaceView` behind the WebView, and the WebView is transparent over the video, as `@capacitor/google-maps` places a map under web content. In the renderer, a `NativeVideo` class gives `Player.tsx` the parts of `HTMLVideoElement` it uses (`currentTime`, `duration`, `paused`, `play()`, `pause()`, `playbackRate`, `volume`, `buffered`, audio and text track lists, and the `timeupdate`, `waiting`, `playing`, `ended`, `error` and `loadedmetadata` events), backed by `VelaPlayer`. A `ResizeObserver` sends the video's rectangle to the plugin.

`Player.tsx` picks the engine as it now picks between direct play and remux: the file's codecs decide. The WebView stays the engine for everything it can play.

### Embedded web players (the `<webview>` fallback)

Android's WebView has no `<webview>` tag. `VelaEmbed` opens a second, separate native WebView over the player's rectangle, like `ios/.../Views/Player/StreamWebView.swift` does with `WKWebView`. It has:

- no new windows (`setSupportMultipleWindows(false)`, `onCreateWindow` refuses), and navigation kept to the embed's host;
- the `.m3u8` sniffer in `shouldInterceptRequest`, which emits `embed-sniffed` with the `Referer`, as `network.ts` does;
- ad blocking from a host blocklist built in CI from the EasyList lists Ghostery uses (Ghostery's engine hooks Electron's session and can't hook a native WebView);
- `embed.state` / `embed.control` through `evaluateJavascript`.

### Phone player behaviour (from the iOS app)

Fullscreen turns the phone to landscape and hides the system bars. Also: picture-in-picture, a `MediaSession` so lock-screen and headset controls work, and playback carrying on with the screen off (a `mediaPlayback` foreground service). On Android 16, apps can't lock orientation on screens 600 dp and wider ([Android 16 changes](https://developer.android.com/develop/adaptive-apps/guides/app-orientation-aspect-ratio-resizability)), which is fine: those get the desktop layout, which never locks.

## Part 3: The two layouts

### When each one is used

Phone layout when the window is **narrower than 600 dp or shorter than 480 dp**. Otherwise the desktop layout.

- 600 dp is Android's own boundary between "compact" and "medium" windows.
- The height rule keeps a phone in landscape (about 915 × 412) on the phone layout, so turning a phone never swaps layouts.
- Tablets get the desktop layout in both orientations, so turning a tablet never swaps either.
- 1920 × 1080 is the desktop layout.

The desktop layout was designed for 960 px and wider (Electron's `minWidth`). On Android it can be as narrow as 600 px (a tablet in portrait, an unfolded foldable). The details page already stacks its inspector below 1180 px, and the sidebar can already collapse to 64 px (`components.css`). Phase 1 adds rules for 600 to 959 px: the sidebar starts collapsed, plus banner height, row card sizes, the details page columns and dialog widths. They sit inside `@media (max-width: 959px)`, which Electron never reaches, so the desktop app doesn't change.

### How the switch works

- `useLayout()` in `stores/ui.ts` watches `matchMedia` and returns `'desktop' | 'phone'`. In the Electron build it always returns `'desktop'`.
- `App.tsx` renders the current markup (renamed `DesktopShell`, unchanged) or `PhoneShell`. `PhoneShell` is loaded with `React.lazy`.
- Both shells use the same stores (`useNav`, `useSearch`, `player`, `settings`, `library`, `link`, `offline`), so the page, the search and the saved data carry over.
- A video playing during a switch is closed and reopened at the same time in the other layout. Switches are rare (resizing a split screen, folding a phone). Keeping one `<video>` across both would mean splitting `Player.tsx` into a media host and two sets of controls. That can come later if the restart turns out to be noticeable.

### The desktop layout on a touch screen

Electron's desktop is driven by a mouse. A tablet is driven by a finger, and the same CSS shows the tells of a website on a touch screen. `android.css` and a few renderer changes fix them, without changing the Electron app:

- **Sticky hover.** The 49 `:hover` rules in `styles/` move inside `@media (hover: hover) and (pointer: fine)`. A mouse matches it, so Electron looks the same. A finger gets the press state (`:active`, scale to 97%) instead.
- **Things only reachable by hovering.** The banner's arrows and anything else that appears only under the pointer gets a touch equivalent (swipe for the banner, which iOS already has).
- **Right-click menus** (8 `onContextMenu` handlers) open on a long press, which Chromium sends as `contextmenu`. Controls and posters get `user-select: none` and `-webkit-touch-callout: none` so a long press doesn't select their text or offer to save the image.
- **Tap highlight and delay.** `-webkit-tap-highlight-color: transparent` and `touch-action: manipulation` on controls.
- **Font.** The desktop's Segoe UI Variable can't be shipped outside Windows. Without it the WebView falls back to Roboto, which changes the look. The Android build bundles Selawik, Microsoft's open-source (OFL) stand-in for Segoe UI with the same metrics ([Microsoft](https://learn.microsoft.com/typography/font-list/selawik)), placed first in `--font` and `--font-display` by `android.css`.
- **Window chrome.** No caption buttons. The toolbar starts below the status bar inset.

### The phone shell: what to copy from iOS

Each phone screen copies an iOS view. The iOS file is the spec for it, and screenshots of the two side by side are the test.

| Phone screen | iOS source |
| --- | --- |
| Tab bar: Home, Anime (when on), Favourites, Downloads (only once something is downloaded, with a count of those on their way), Settings. Floating glass bar. Tapping the current tab again clears its search and goes back to its root. | `App/VixScrApp.swift` (`RootView`), `App/TabRouter.swift` |
| One navigation stack per tab. Large title that shrinks into the bar on scroll. Search field under the title with Cancel. Recent searches when the field is empty. Pull to refresh where iOS has it. | `Views/Home/HomeView.swift`, `FilterBar.swift`, `Views/Anime/AnimeView.swift` |
| Home: full-bleed banner with the ambient wash, title logos and swipe between titles; Continue watching (swipe to remove); rows; last watched card; search results grid; press-and-hold menus on posters | `HeroView`, `AmbientWash`, `TitleLogo`, `ContinueWatchingRowView`, `MediaRowView`, `LastWatchedCard`, `SearchResultsGrid`, `PosterCard`, `CardPressStyle` |
| A title opens as a sheet (grabber, rounded top corners, drag down to close, which shrinks the video into the mini player) holding the player, details and episodes | `Views/Player/PlayerSheet.swift`, `EpisodeHub.swift`, `Views/Anime/AnimePlayerSheet.swift` |
| Player controls, settings panel, source picker sheet (half and full height), source details, captions, zoom | `NativeVideoPlayerView.swift`, `PlayerSettingsPanel.swift`, `SourceRows.swift`, `SourceDetailView.swift`, `CaptionStyle.swift`, `PlayerZoom.swift` |
| Mini player above the tab bar | `MiniPlayerView.swift` |
| Downloads: tab, setup sheet, download details, Manage, stream downloads | `Views/Offline/OfflineViews.swift`, `StreamDownloads.swift` |
| Watch party dock, sheets, paste banner | `Views/Party/PartyViews.swift` |
| Settings: inset grouped lists, as in `SettingsView.swift`, with Quick Resume videos, Vela account and the model settings | `Views/Settings/*` |
| Show, Movie and Anime settings, segment views | `Views/TitleSettings/*` (the recorder waits for the segment reader, see "Later") |
| Devices: connect a computer, QR scan, remote control | `Views/Devices/*` |
| Errors (title, one sentence, Try Again, Copy Details), status pill, toasts | `Views/Components/ErrorViews.swift`, `Views/Common/StatusPill.swift` |
| Launch | `Views/Launch/LaunchView.swift`, done with Android's splash screen API: the white mark on black, held until the web UI's first frame, so there is no white flash |

#### Building the iOS parts: Ionic in iOS mode, or our own

The iOS app gets most of its feel from system parts: `NavigationStack` pushes, `.searchable`, `.sheet` with detents, `.swipeActions`, `.confirmationDialog`, `.refreshable`, `Toggle`, inset grouped `List`. Hand-making each of these well in React (gesture physics, the page behind a sheet shrinking, the large title collapsing) is the bulk of Phase 2.

Two ways to get them:

| | Ionic Framework 9 in `mode: 'ios'` with the `@rdlabo/ionic-theme-ios26` / `-ios27` themes | Our own primitives in `renderer/phone/ui/` |
| --- | --- | --- |
| What it gives | Nav transitions, sheet and card modals with breakpoints, collapsing large titles, inset lists, iOS toggles, search bar with Cancel, sliding rows, action sheets, pull to refresh. The theme adds iOS 26/27 Liquid Glass to the toolbar and the floating tab bar ([Ionic blog](https://ionic.io/blog/introducing-ionic-theme-ios27)). | Exactly what we write: `TabBar`, `NavStack`, `LargeTitle`, `SearchField`, `Sheet`, `List` / `Section` / `Row`, `SwipeRow`, `ActionSheet`, `ContextMenu`, `Toggle`, `SegmentedControl` |
| Look | Close to iOS out of the box | As close as we make it |
| Risk | Global CSS that could touch the desktop layout once loaded; Shadow DOM limits styling; the theme has one maintainer; driving its pop animation from Android's predictive back may not be possible | Several weeks of gesture and animation work |
| Bundle | Android build only (`__VELA_TARGET__`) | Same |

**Plan: decide with a one-week spike at the start of Phase 2.** Build Settings (a list, a push, a toggle, a sheet) both ways. Ionic wins if (1) the desktop-layout screenshots are unchanged with its CSS loaded, (2) the side-by-side with iOS is closer, (3) it holds 60 fps on the low-end test phone, and (4) a predictive back gesture can scrub its pop. Otherwise we build our own. Either way, Vela's own surfaces (banner, posters, player sheet, mini player, context menu with a lifted preview) are our code, since neither Ionic nor iOS supplies them.

#### Look

- **Colours and glass** from `Theme/GlassStyle.swift` (`VixTheme`). Glass has the same three levels as iOS's `glassFidelity`, driven by the `perf` / `ultra` classes the desktop already sets: full (Liquid Glass: blur, saturation, a lit rim, and edge refraction through an SVG `feDisplacementMap` in `backdrop-filter: url()`, which only Chromium supports and the WebView is Chromium ([kube.io](https://kube.io/blog/liquid-glass-css-svg/))); flat (blur only, for Performance mode); opaque (Ultra). Refraction is used only on the tab bar, the mini player and the player's controls, where iOS has glass.
- **Lists:** iOS dark system colours: grouped background `#000`, cells `#1C1C1E`, separators `rgba(84,84,88,0.65)`.
- **Type:** iOS text styles: Large Title 34, Title 3 20, Headline 17 semibold, Body 17, Subheadline 15, Footnote 13, Caption 12. These scale with Android's font size setting the way Dynamic Type scales them on iOS: `VelaSystem` passes the font scale to a CSS variable, and the WebView's own text zoom stays at 100% so the desktop layout doesn't reflow unpredictably.
- **Words:** the phone layout follows `DESIGN.md`'s iOS rules: Title Case for buttons, navigation titles, tabs, section headers and toggle labels; sentence case for footers and messages. Where a desktop string and its iOS counterpart differ, the phone shell uses the iOS one.
- **Motion:** iOS-like springs written as CSS `linear()` easing. Shared-element moves (a poster growing into the sheet, Continue watching's `matchedGeometryEffect`) use the View Transitions API. `prefers-reduced-motion` and Reduce animations turn them off, as on the desktop.
- **Haptics** wherever iOS has `.sensoryFeedback` (favourite, download start, delete, successful pairing, swipe actions, long press), through `@capacitor/haptics`. Never on a failure that isn't the viewer's doing.
- **Touch targets** at least 44 × 44.

Two things can't be copied exactly:

- **SF Pro and SF Symbols.** Apple's licences allow them only on Apple platforms. Inter is the closest open font, but left at its defaults it is also the most common "nobody picked a font" tell (see the research below). So it is set up to behave like SF Pro rather than like Inter: the optical-size axis switches to the Display cut at 20 pt and above, as SF Pro does; letter spacing follows Apple's size-by-size tracking table instead of Inter's; and times and progress use tabular figures, as iOS does. The SF Symbols the iOS app uses are redrawn from an open icon set in the same line weight, extending `components/Icon.tsx`.
- **iOS's rubber-band scrolling.** The WebView has Android's stretch at the ends of a scroll. Keep it: faking rubber-banding in JavaScript costs frames and feels worse than either.

### Research: what makes the port look vibecoded, cheap, flat or lifeless

`AGENTS.md` asks for this research before UI work. It was done for this plan in December 2026, on top of what `DESIGN.md` already cites. The port can look cheap in three separate ways, and each needs its own defence.

**1. The UI looks generated.** The tells people name most often are: stock component defaults left untouched, purple or indigo accents, gradients (worst on text), decorative glow on dark backgrounds, emoji standing in for icons, one large radius and pill buttons on everything, a default font (Inter, Geist and Roboto now, plus Instrument Serif or Fraunces for the "tasteful" look), motion on every element, everything boxed in cards inside cards, and loose layout: text running out of its box, spacing with no system, edges that nearly line up ([vibecoded-design-tells](https://github.com/JCarterJohnson/vibecoded-design-tells/blob/main/skill/references/tells.md), from about 3.2 million Reddit posts; [Fountain Institute](https://www.thefountaininstitute.com/blog/signs-vibe-coded-ui)). The screens people forget to design also give it away: blank empty states, a spinner instead of the shape of what's coming, buttons that change between screens, and taps that show no response ([Wednesday](https://www.wednesday.is/articles/what-makes-an-app-look-vibe-coded/)).

For Vela, `DESIGN.md` already bans most of these. The port adds three rules:

- **Inter has to be chosen, not defaulted to.** It is the SF Pro stand-in only because it is the closest open font, and it is set up as SF Pro is (see "Two things can't be copied exactly"). Roboto, the WebView's fallback, must never show.
- **Pill shapes come only from iOS.** `DESIGN.md` bans pill buttons. iOS 26 draws its own tab bar and glass buttons as capsules, so the phone layout uses capsules exactly where the iPhone app gets them from the system (14 `Capsule()` uses in `ios/…/Views`) and nowhere else.
- **Every state is designed.** Each phone screen copies the iOS view's loading, empty and error states along with its normal one, and the desktop layout keeps its skeletons. A screen isn't done until all its states have a side-by-side screenshot.

**2. It looks flat or lifeless.** Taking out the decoration can leave grey boxes on black, which is its own tell (`DESIGN.md`, "Depth and life"). The phone layout gets its life where the iOS app does. Each page takes its tint from its picture (`AmbientWash`). The banner runs under the large title and blurs there. Surfaces are tonal layers with a lit edge. A sheet shrinks and dims the page behind it, which gives a sense of depth that a plain dimmed backdrop doesn't ([gameanimation.info](https://gameanimation.info/en/archives/5470)). Presses respond with movement and haptics. None of this is extra decoration: each piece is copied from a named iOS file.

**3. It looks like a website, or like a fake iPhone.** A WebView app has tells from the platform layer: a grey flash on every tap, hover states that stick, a long press that selects a button's label, a white flash at launch, bars that jump when insets arrive late, and back leaving the app from a sheet ([Emil Kowalski, mobile-native](https://github.com/emilkowalski/skills/blob/main/skills/mobile-native/SKILL.md)). An iOS look on Android adds an uncanny-valley risk. Copying the look without the behaviour gives an app that looks native but whose details are slightly off. People notice the details: touch momentum, how fast a sheet follows the finger, dialogs, the keyboard ([lobste.rs discussion](https://lobste.rs/~ssokolow/threads)). So:

- **Copy behaviour as well as pictures.** Durations, spring curves, the drag distance and speed that close a sheet, where the large title starts to shrink and the delay before a long-press menu are measured from iOS simulator recordings, frame by frame, and written into the phone tokens. They are not guessed.
- **Android keeps what Android owns.** The system back gesture, the keyboard, the share sheet, permission prompts, notifications, the splash screen and the scroll stretch stay Android's. Faking those is the uncanny part, and Android users' hands expect them.

The platform tells and their fixes:

| Tell | Fix |
| --- | --- |
| Tap highlight, 300 ms tap delay, feedback only on release | `-webkit-tap-highlight-color: transparent`, `touch-action: manipulation`, press styles on `:active` (100 to 160 ms) |
| Sticky hover | Hover rules behind `(hover: hover) and (pointer: fine)` |
| Long press selects or offers to save | `user-select: none` and `-webkit-touch-callout: none` on controls and posters only, never on text the viewer might copy (error reports, codes) |
| White flash at launch, between pages or behind the keyboard | Window and WebView background `#000`, splash screen held until first frame, `color-scheme: dark` |
| Content under the status bar, bars that jump | Edge to edge with insets in CSS from the first frame (see "Safe areas") |
| Pull-to-refresh or the page moving behind a sheet | `overscroll-behavior: none` on the root, `contain` on sheets and lists |
| Back gesture closes the app from a sheet | Back closes the top layer first (see "Back") |
| Animating `top`/`height`, dropped frames | Only `transform` and `opacity` animate; posters use the TMDB size they're shown at (`w342` on phones) |
| Wrong font, or Roboto showing through | Selawik in the desktop layout, Inter set up as SF Pro in the phone layout, both bundled, so the fallback is never reached |
| Emulator-only testing | Every phase ends with a check on real phones, including the low-end one |

### Back

Android's back button and gesture close the top sheet or menu, then pop the current tab's stack, then go to Home, then leave the app. Android takes both screen edges for its back gesture, so the iOS swipe from the left edge can't be an in-app gesture. Android 16 turns predictive back on for apps targeting it ([behaviour changes](https://developer.android.com/about/versions/16/behavior-changes-16)), and `VelaSystem` forwards the gesture's progress to the page, so the iOS pop animation follows the finger and the page underneath shows during the gesture.

### Safe areas

Android 15 and newer draw apps edge to edge. The WebView reports system bar and cutout insets through `env(safe-area-inset-*)` from Chromium 144, and before 140 it reported wrong values ([WebView insets](https://chromium.googlesource.com/chromium/src/+/HEAD/android_webview/docs/insets.md), [Capacitor SystemBars](https://capacitorjs.com/docs/apis/system-bars)). Capacitor's SystemBars sets `--safe-area-inset-*` CSS variables for older WebViews. Both shells read the variables with `env()` as the fallback. The keyboard resizes the visual viewport (Chromium 139 and newer), so sheets with a text field stay above it.

## Part 4: Design rules for Android

Phase 1 adds a section to `DESIGN.md`:

- **Desktop layout on Android** follows section 3 (desktop visual system) with Selawik for Segoe UI and no window chrome. Touch rules from Part 3.
- **Phone layout** follows section 4 (iOS visual system), with `VixTheme`'s values copied into CSS tokens (`styles/phone/tokens.css`), Inter for SF Pro, and the drawn symbols for SF Symbols.
- **Terminology.** The computer's side calls a linked device "iPhone" (`main/link/server.ts` uses the name the device sends and falls back to "iPhone", and Settings › Devices says "iPhone" throughout). That is desktop code, so this port doesn't change it. The Android app sends its own device name (for example "Pixel 8"), the way the iPhone app sends its name.

## Part 5: Downloads and Quick Resume

Both keep video on the device. Both are part of `VelaMedia` (Part 2) and are served by its local server.

### Downloads

Desktop's `main/offline/downloads.ts` and iOS's `Services/Offline/OfflineStore.swift` hold the rules: 8 MB pieces, two at a time, each byte fetched once, `If-Range` so a changed file isn't mixed with the old one, a 429 waits as long as the server asks (10 s at least) and carries on with one fewer piece at once, stream downloads segment by segment with their captions, finding the stream again when its addresses expire.

A download has to carry on with the app closed, and the WebView's JavaScript stops when the app leaves the screen. So the downloader is Kotlin (`VelaDownloads`), ported from those two files. `shared/sourceMatch.ts` (which file to download for more episodes) stays in TypeScript, because it runs while the viewer is choosing. The playlist naming in `shared/resumeHls.ts` is needed in the background, so it is ported to Kotlin, as iOS already did in `ResumeCachePlaylist.swift`, and checked against the same vectors.

- Each download runs as a user-initiated data transfer job (Android 14 and newer), which Android made for long downloads the user starts. It shows a notification with progress, pause and cancel, and isn't held to the six-hour daily limit that Android 15 puts on `dataSync` foreground services ([UIDT](https://developer.android.com/develop/background-work/background-tasks/uidt), [FGS timeouts](https://developer.android.com/develop/background-work/services/fgs/timeout)). Android 8 to 13 use WorkManager's foreground worker instead.
- Wi-Fi, mobile data and offline rules from `PLAN-offline-downloads.md` map to the job's network constraints.
- Files go in the app's own storage and are played through `VelaMedia`'s offline routes, never the network. Captions are served there too, so the renderer treats them as local (Part 2). Sync marks the progress `local: true`, as on desktop.
- `offline-changed` fires from the plugin's progress events.
- Through a tunnel, a download uses its own `?dl=1` link and needs `hello.allowDownloads`, as on desktop (`checkTunnel`). A stream link is never used for a download or the other way round.

**Bytes are not shared with playback**, as on desktop and iOS: a download fetches the file with its own requests and its own link, even if the file was just watched. Through a tunnel this keeps downloads under their own permission and bandwidth class (`?dl=1`, `checkTunnel`).

### Quick Resume

A port of `main/resumeCache/*` (about 1,900 lines) inside `VelaMedia`, in the desktop's file format (`format`, `extra` with the track plan and keyframes, epoch-millisecond dates). No other platform reads these files.

- **Fresh play:** player → byte cache → Quick Resume session → link. The session records what the byte cache fetches, and `held()` copies blocks the cache already had into it.
- **Instant start:** player → Quick Resume session (saved bytes) → byte cache → link. `resumeCache.instant` plays the saved copy at once, before the stream is found, as on desktop and iOS. The saved `extra` means no probe is needed.
- **Side readers** (`?for=` anything but `play`) never count as the viewer's position, so the session keeps the right bytes.
- **Other servers' HLS:** a port of `hlsSession.ts` with `shared/resumeHls.ts` naming (checked against the same vectors) and `manifest.json`, deduplicating segments being fetched by name.
- Media3 reads the same chain through its `VelaMedia` data source. There is one store and one code path.
- Limits as on desktop and iOS (`MAX_TOTAL_BYTES` in `store.ts`, `maxTotalBytes` and `maxAge` in `ResumeCacheStore.swift`): 600 MB in all, and nothing kept longer than 3 days.

## Part 6: Computer link, watch party, Vela account

- **Computer link.** The desktop is the server (`main/link/server.ts`, Bonjour `_vixscr._tcp`, QR pairing). The iPhone is a client (`Services/Link/DeviceLink.swift`). The Android app is a client like the iPhone, in both layouts. `VelaLink` finds computers with `NsdManager` and holds the TCP socket. The protocol (handshake, ChaCha20 framing) is ported from `DeviceLink.swift` to TypeScript on top of `main/link/crypto.ts`, which already uses `@noble/ciphers`, and checked against `scripts/interop/kat.json`. QR scanning uses CameraX with ML Kit's bundled barcode model, which doesn't need Google Play services. The phone screens copy `Views/Devices/*`. The desktop layout shows the same in a dialog. Android doesn't host a link server.
- **Watch party.** `shared/partyClient.ts` and `lib/party.ts` are WebSocket code and run unchanged. `vela://party/<room>#<key>` arrives through the intent filter.
- **Vela account.** `lib/cloudSync.ts` runs unchanged. As on iOS, sync runs when the app comes to the front and stops polling in the background (`@capacitor/app` `appStateChange`).

## Part 7: Updates, signing, CI, distribution

- **Updates.** Check the same `huzaifah1530-bot/Vela` latest release as the desktop and look for an `.apk` asset. Download it to the app's cache and install it with a `PackageInstaller` session. This needs `REQUEST_INSTALL_PACKAGES`, and the viewer allows installs from Vela once.
- **Signing.** Android only installs an update signed with the same key as the installed app. One release keystore, kept forever, stored as GitHub secrets (`ANDROID_KEYSTORE_B64`, `ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS`, `ANDROID_KEY_PASSWORD`) and backed up somewhere besides GitHub. Without the secrets, CI builds a debug-signed APK.
- **`android-build.yml`.** Runs on `ubuntu-latest` with Node 24 and JDK 21. It runs `npm ci` (desktop and android), typecheck, `test:parity` and the core tests, builds the web bundle, then `npx cap sync android` and `./gradlew assembleRelease`, and uploads `Vela-<version>.apk` as an artifact. It never publishes a release. It runs on pushes to `main` and `feature/android-port` that touch `android/**` or `desktop/src/**`, and by hand.
- **SDK levels.** `minSdk 26` (Capacitor's floor), `targetSdk` and `compileSdk` 37 (Capacitor 9's template).
- **Developer verification.** Google began blocking apps from unregistered developers on certified devices in four countries on 30 September 2026, and starts the worldwide rollout in January 2027, covering all install sources over several months ([Android Developers](https://developer.android.com/blog/posts/android-developer-verification-2027), [heise](https://www.heise.de/en/news/Starting-January-2027-Google-expands-Android-developer-verification-worldwide-11534186.html)). A sideloaded Vela APK then needs one of: a registered developer (full account, one-off fee and ID check), the free limited-distribution account (up to 50 devices, no fee or ID), or each viewer going through Google's one-time advanced flow, which includes a waiting period of a day. This has to be decided before the first APK goes to anyone.

## Phases

Each phase ends with something that can be installed and checked on a real device.

| Phase | Work | Done when |
| --- | --- | --- |
| 0. Shell | `android/` project, fixed origin, web build target and `__VELA_TARGET__`, `window.vela` host with stubs, splash, edge to edge, CI building a debug APK | The APK opens to the desktop UI on a tablet emulator with no white flash. The Electron build and its tests are unchanged. |
| 1. Desktop layout works on Android | `desktop/src/core` move, `VelaHttp`, `VelaSecure`, TMDB, TVmaze, resolvers, Real-Debrid and Vela Tunnel, anime, skip times, captions, account, backups, deep links, settings overlay, `VelaMedia` server and byte cache with `CacheStats` and the HLS proxy, the 600 to 959 px rules, touch rules, Selawik, the `DESIGN.md` Android section | On a 1920 × 1080 emulator and a tablet: browse, search, play a VixSrc stream and an AAC Real-Debrid file through `VelaMedia`, sign in, export and import a backup, all by touch. After a full watch with seeks, `refetchedBytes` is 0 and `fetchedBytes` is at most the file's size. Desktop-layout screenshots match Electron's. |
| 2. Phone shell | Ionic-or-own spike, `useLayout`, tab bar, stacks, Home and search, title sheet, Favourites, Anime, Settings, mini player, party dock, errors, status pill, back handling | Every screen in the table above has a side-by-side screenshot with the iOS app, reviewed and accepted. Resizing an emulator window across 600 dp switches layouts and keeps the page. |
| 3. Phone player | iOS-style controls, landscape fullscreen, PiP, `MediaSession`, background playback, source picker, captions, skip | A full episode on a phone works, including lock-screen controls and PiP. |
| 4. Native engine, embeds, captions, auto-sync, segments | `VelaPlayer` (Media3 and the FFmpeg audio decoder) on the `VelaMedia` data source, `NativeVideo`, `VelaEmbed` with sniffer and blocklist, captions inside files (`DirectSubtitle` port and Media3 cues at `/sub/`), `VelaAudio` for auto-sync, auto captions, segment reader and recorder | A DTS MKV and an E-AC-3 file play with sound and seek. An embed-only title plays and its stream is sniffed into the Vela player. Third-party captions line up as on desktop (`test:subsync` vectors give the same offsets). Captions inside an MKV show in both engines. Auto captions and segments work. `CacheStats` shows no extra bytes from any of them. |
| 5. Downloads and Quick Resume | `VelaDownloads` (UIDT, WorkManager fallback), offline routes, Downloads screens in both layouts, Quick Resume in `VelaMedia` (files and HLS) | A file and a stream download finish with the app closed and play in airplane mode. A second start of a watched episode plays at once. |
| 6. Link and party | `VelaLink`, protocol port, QR, remote control, party links | An Android phone pairs with the desktop app, controls it and syncs data. A party link opens and stays in sync. |
| 7. Updates and release readiness | In-app updater, release signing, low-end device pass (Performance mode by default where needed), developer verification done | Updating from one CI-built APK to the next keeps all data. |

**Auto captions and segments are in Phase 4, not "later".** The desktop runs Whisper with transformers.js, which only gets WASM in the Android WebView and is too slow on phones. iOS uses Apple's own recognizer (`AutoCaptionEngine.swift`, `LongFormTranscriber.swift`). Android's equivalent, the on-device `SpeechRecognizer` fed audio through `EXTRA_AUDIO_SOURCE` (Android 13 and newer), isn't on every phone and its quality varies. So Phase 4 starts with a comparison on the same three episodes: whisper.cpp with the desktop's model (same text as desktop) against the on-device recognizer. Either way the sound comes from `VelaAudio` over the byte cache. The segment reader and recorder read the cache (`?for=scan`) or the HLS proxy's segments and decode with `MediaCodec`, in place of the desktop's FFmpeg.

**Later, not in the first APK:** keeping one `<video>` across layout switches, and Android TV.

## Testing

- **Desktop look must not change.** A Playwright harness (the renderer plus a mocked `window.vela`, like the uncommitted one in `C:\VixScr\.artifacts\uitest`) takes screenshots at 1920 × 1080 and 1280 × 800 before the first renderer change. Every later commit is compared against them pixel by pixel, in both the Electron build and the Android build at those sizes (where only the font may differ).
- **Phone look.** The same harness at 390 × 844 and 844 × 390, next to iOS simulator screenshots of the same screens with the same mocked data, in every state (loading, empty, error, normal).
- **Real content lengths.** The mocked data includes the long cases: a 60-character show name, a long episode title, a title with no logo or backdrop, non-Latin names, and 200% font size. Text must wrap or truncate where iOS does, never run out of its box.
- **Motion.** Screen recordings of the same gestures (push, pop, sheet open and drag-to-close, large title collapse, long-press menu) on the iOS simulator and the Android build, compared frame by frame for duration and curve.
- **Touch.** Playwright with `hasTouch` and `isMobile` for taps, long presses and swipes, then a pass on real hardware each phase, since hover, tap delay, insets and the keyboard don't behave the same in emulation.
- **Host contract.** The Android host is typed as `VelaApi`, so a missing call fails `tsc`. A small test calls every method against fake plugins.
- **Core logic.** The existing `desktop/scripts/*-test.ts` run against `desktop/src/core`, in both CI workflows.
- **Kotlin.** Unit tests for `VelaMedia` with the desktop's `test:cache` cases ported (bounded runs, in-flight dedupe, the short last block, stalls and retries, dead links answering 502, eviction, a new link for the same file reusing blocks), the Quick Resume chain with the `shared/resumeHls.ts` vectors, the downloader's piece and retry rules (the desktop's `test:offline` cases), the Keystore wrapper and the version code. One instrumented test plays a short HLS stream and a file through `VelaMedia` in the WebView and in Media3.
- **Downloaded once.** A device test watches a file with seeks, captions from the file, auto-sync and a segment scan, then reads `CacheStats`: `refetchedBytes` 0, `fetchedBytes` no more than the file's size. The same for an HLS stream, by segment.
- **Devices.** Pixel 8 (phone), Pixel Tablet, a resizable emulator, a foldable emulator, and one low-end Android 10 phone for performance.

## Open questions

1. Developer verification (Part 7): not registering for now (your decision). Builds go on the emulator and your own devices. Before an APK goes to anyone else, pick the free limited-distribution account (50 devices), full registration, or the advanced flow.

## Settled from the desktop and iOS apps

- **Switch point.** 600 dp wide or 480 dp tall: phone-sized windows get the iOS layout, everything larger, tablets included, the desktop layout.
- **Glass.** iOS 26 Liquid Glass: the iPhone app is built with Xcode 26 and uses `glassEffect` on iOS 26 (`Theme/GlassStyle.swift`), with Performance mode's flat and opaque fallbacks. Phone screenshots are compared with an iOS 26 simulator.
- **Byte cache limits.** The desktop's (Part 2).
- **Quick Resume limits.** 600 MB, 3 days, as both apps (Part 5).
- **Downloads and playback bytes.** Not shared, as both apps (Part 5).
- **What the computer calls an Android phone.** Unchanged desktop code; the Android app sends its device name (Part 4).
- **Ionic or own iOS parts** and **Media3 version** are build choices made during Phases 2 and 4, judged by the screenshot comparison and by DTS and TrueHD playing. Media3 stays current and CI builds the FFmpeg decoder against it, so no Media3 fix is held back by the prebuilt decoder.
- **Android TV.** Not in scope: neither app has a TV version.
