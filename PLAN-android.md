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
      plugins/VelaIntercept.kt the WebView's request hook: stream headers, CORS, local files
      plugins/VelaEmbed.kt     second WebView for embedded web players
      plugins/VelaPlayer.kt    Media3 player for files the WebView can't play
      plugins/VelaAudio.kt     decodes a file's sound to speech levels (subtitle auto-sync)
      plugins/VelaDownloads.kt downloads, run as user-initiated data transfer jobs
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
| `torrentio.resolve / release` | The file's own link, played by the WebView or by `VelaPlayer` (Part 2). There is no remux. |
| `setPlaybackHeaders`, `embed.*`, `on('embed-sniffed')` | Part 2. |
| `offline.*`, `on('offline-changed')` | Part 5. |
| `resumeCache.*` | Part 5. Until then, `begin`, `beginFile` and `instant` return `null`, which `stores/player.ts` already treats as "play directly", and `list` returns nothing. |
| `segments.available` | Returns `false`. `Player.tsx` then hides "Record a segment…" and `useRecordedSegments.ts` skips matching, the same as on a desktop without FFmpeg. See "Later". |
| `link.*`, `on('link')` | Part 6. |
| `updater.*`, `on('update-…')` | Part 7. |
| `on('open-tmdb-id' / 'open-party')`, `pendingParty` | Intent filters for `vela://` and `vixscr://`, delivered through `@capacitor/app`'s `appUrlOpen`. |
| `on('menu' / 'maximized')` | Never fire. Android's back button and gesture go to the same `back` command the desktop menu sends (see "Back"). |

## Part 2: Playback

### HLS streams and plain files: the WebView, as on the desktop

The WebView has MSE, so `Player.tsx` keeps using hls.js for HLS and a plain `<video>` for files Chromium can play. Electron does two things for them in `network.ts`, and `VelaIntercept` does both from the WebView's `shouldInterceptRequest`:

1. Adds the stream's `Referer` / `Origin` / `User-Agent` (from `setPlaybackHeaders`) to the page's media and XHR requests.
2. Replaces the `Access-Control-*` response headers with `Access-Control-Allow-Origin: *`.

For requests to the current stream's hosts, the plugin makes the request itself with OkHttp, passes `Range` through, and returns a `WebResourceResponse` with the real status and the rewritten headers. The body is streamed, never buffered. All of these are GETs, so the missing request body in `shouldInterceptRequest` doesn't matter.

The System WebView adds `X-Requested-With: com.vela.app` to requests, which some hosts block. `WebSettingsCompat.setRequestedWithHeaderOriginAllowList(emptySet())` from `androidx.webkit` turns it off.

### Real-Debrid files the WebView can't play: Media3

The desktop plays Dolby, DTS and wrong-first-audio-track files by remuxing them with FFmpeg into a local HLS stream (`main/media/remux.ts`). That can't come across: FFmpegKit, the usual way to get FFmpeg on Android, has been retired.

Android doesn't need the remux. Media3 ExoPlayer (stable 1.11.2, 21 December 2026, [release notes](https://developer.android.com/jetpack/androidx/releases/media3)) plays MKV and MP4 from the Real-Debrid or Vela Tunnel link with range requests, and can pick any audio track. AC-3 and E-AC-3 decode on most devices. DTS and TrueHD need the FFmpeg audio decoder extension. Jellyfin publishes it prebuilt as `org.jellyfin.media3:media3-ffmpeg-decoder`, but its latest is 1.9.0+1 and it must match the Media3 version. So either Media3 is pinned to 1.9.x, or CI builds the extension against current Media3 with the NDK. Decided in Phase 4.

To keep Vela's own controls (desktop look on big screens, iOS look on phones), Media3 draws into a `SurfaceView` behind the WebView, and the WebView is transparent over the video. This is how `@capacitor/google-maps` places a native map under web content. In the renderer, a `NativeVideo` class gives `Player.tsx` the parts of `HTMLVideoElement` it uses (`currentTime`, `duration`, `paused`, `play()`, `pause()`, `playbackRate`, `volume`, `buffered`, audio and text track lists, and the `timeupdate` / `waiting` / `playing` / `ended` / `error` / `loadedmetadata` events), backed by `VelaPlayer`. A `ResizeObserver` sends the video's rectangle to the plugin.

`Player.tsx` picks the engine the way it now picks between direct play and remux: the file's codecs decide. The WebView stays the engine for everything it can play, because auto captions (an `AudioWorklet` on the `<video>`) and the segment tools read from it.

### Subtitle auto-sync

Desktop's `subtitles/sync.ts` runs FFmpeg to measure where speech is, then `align.ts` lines the captions up with it. On Android, `VelaAudio` decodes the file's sound with `MediaExtractor` and `MediaCodec` and returns the same speech levels, the way iOS's `Services/Subtitles/SpeechLevels.swift` does. `align.ts` runs unchanged in the page. `test:subsync` vectors check that Android's levels give the same offsets as the desktop's. DTS and TrueHD files wait for the FFmpeg extension (above).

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
- **Terminology.** `DESIGN.md` calls the phone "iPhone" on the computer's side and bans "Phone". An Android phone paired with the computer needs a word. Proposed: the computer names each device by its kind ("iPhone", "Android phone"). This is open question 6.

## Part 5: Downloads and Quick Resume

Both keep video on the device and play it back through the WebView or Media3.

### Downloads

Desktop's `main/offline/downloads.ts` and iOS's `Services/Offline/OfflineStore.swift` hold the rules: 8 MB pieces, two at a time, each byte fetched once, `If-Range` so a changed file isn't mixed with the old one, a 429 waits as long as the server asks (10 s at least) and carries on with one fewer piece at once, stream downloads segment by segment with their captions, finding the stream again when its addresses expire.

A download has to carry on with the app closed, and the WebView's JavaScript stops when the app leaves the screen. So the downloader is Kotlin (`VelaDownloads`), ported from those two files. `shared/sourceMatch.ts` (which file to download for more episodes) stays in TypeScript, because it runs while the viewer is choosing. The playlist naming in `shared/resumeHls.ts` is needed in the background, so it is ported to Kotlin, as iOS already did in `ResumeCachePlaylist.swift`, and checked against the same vectors.

- Each download runs as a user-initiated data transfer job (Android 14 and newer), which Android made for long downloads the user starts. It shows a notification with progress, pause and cancel, and isn't held to the six-hour daily limit that Android 15 puts on `dataSync` foreground services ([UIDT](https://developer.android.com/develop/background-work/background-tasks/uidt), [FGS timeouts](https://developer.android.com/develop/background-work/services/fgs/timeout)). Android 8 to 13 use WorkManager's foreground worker instead.
- Wi-Fi, mobile data and offline rules from `PLAN-offline-downloads.md` map to the job's network constraints.
- Files go in the app's own storage. Playback: `VelaIntercept` serves them to the WebView under `https://localhost/_vela/offline/…` with range support, so there is no local port for other apps to reach and no mixed content. Media3 reads them directly.
- `offline-changed` fires from the plugin's progress events.

### Quick Resume

Desktop keeps what the player had buffered through a local cache server (`main/resumeCache/*`, about 1,900 lines). Android does the same inside `VelaIntercept`: requests for the current stream's segments or byte ranges are answered from the saved copy when it has them, and fetched and stored when it doesn't. `resumeCache.instant` plays the saved copy at once, before the stream is found, as on desktop and iOS. Media3 gets the same through a `CacheDataSource` over the same store. This comes after downloads because it reuses their file store and serving.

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
| 1. Desktop layout works on Android | `desktop/src/core` move, `VelaHttp`, `VelaSecure`, TMDB, TVmaze, resolvers, Real-Debrid and Vela Tunnel, anime, skip times, captions, account, backups, deep links, settings overlay, header and CORS injection, the 600 to 959 px rules, touch rules, Selawik, the `DESIGN.md` Android section | On a 1920 × 1080 emulator and a tablet: browse, search, play a VixSrc stream and an AAC Real-Debrid file, sign in, export and import a backup, all by touch. Desktop-layout screenshots match Electron's. |
| 2. Phone shell | Ionic-or-own spike, `useLayout`, tab bar, stacks, Home and search, title sheet, Favourites, Anime, Settings, mini player, party dock, errors, status pill, back handling | Every screen in the table above has a side-by-side screenshot with the iOS app, reviewed and accepted. Resizing an emulator window across 600 dp switches layouts and keeps the page. |
| 3. Phone player | iOS-style controls, landscape fullscreen, PiP, `MediaSession`, background playback, source picker, captions, skip | A full episode on a phone works, including lock-screen controls and PiP. |
| 4. Native engine, embeds, auto-sync | `VelaPlayer` (Media3 and the FFmpeg audio decoder), `NativeVideo`, `VelaEmbed` with sniffer and blocklist, `VelaAudio` for subtitle auto-sync | A DTS MKV and an E-AC-3 file play with sound and seek. An embed-only title plays and its stream is sniffed into the Vela player. Third-party captions line up as on desktop. |
| 5. Downloads and Quick Resume | `VelaDownloads` (UIDT, WorkManager fallback), offline serving, Downloads screens in both layouts, Quick Resume in `VelaIntercept` and Media3 | A file and a stream download finish with the app closed and play in airplane mode. A second start of a watched episode plays at once. |
| 6. Link and party | `VelaLink`, protocol port, QR, remote control, party links | An Android phone pairs with the desktop app, controls it and syncs data. A party link opens and stays in sync. |
| 7. Updates and release readiness | In-app updater, release signing, low-end device pass (Performance mode by default where needed), developer verification done | Updating from one CI-built APK to the next keeps all data. |

**Later, not in the first APK:** auto captions on the phone (transformers.js only gets WASM in the WebView, which is too slow on phones; a native Whisper is the likely route), the segment reader and recorder (port iOS's `HLSStreamReader` and `MPEGTSDemuxer`, or decode with Media3 / `MediaCodec`), keeping one `<video>` across layout switches, and Android TV.

## Testing

- **Desktop look must not change.** A Playwright harness (the renderer plus a mocked `window.vela`, like the uncommitted one in `C:\VixScr\.artifacts\uitest`) takes screenshots at 1920 × 1080 and 1280 × 800 before the first renderer change. Every later commit is compared against them pixel by pixel, in both the Electron build and the Android build at those sizes (where only the font may differ).
- **Phone look.** The same harness at 390 × 844 and 844 × 390, next to iOS simulator screenshots of the same screens with the same mocked data, in every state (loading, empty, error, normal).
- **Real content lengths.** The mocked data includes the long cases: a 60-character show name, a long episode title, a title with no logo or backdrop, non-Latin names, and 200% font size. Text must wrap or truncate where iOS does, never run out of its box.
- **Motion.** Screen recordings of the same gestures (push, pop, sheet open and drag-to-close, large title collapse, long-press menu) on the iOS simulator and the Android build, compared frame by frame for duration and curve.
- **Touch.** Playwright with `hasTouch` and `isMobile` for taps, long presses and swipes, then a pass on real hardware each phase, since hover, tap delay, insets and the keyboard don't behave the same in emulation.
- **Host contract.** The Android host is typed as `VelaApi`, so a missing call fails `tsc`. A small test calls every method against fake plugins.
- **Core logic.** The existing `desktop/scripts/*-test.ts` run against `desktop/src/core`, in both CI workflows.
- **Kotlin.** Unit tests for header and CORS rewriting, range serving of local files, the downloader's piece and retry rules (with the desktop's `test:offline` cases as vectors), the Keystore wrapper and the version code. One instrumented test that plays a short local HLS stream through the interception path.
- **Devices.** Pixel 8 (phone), Pixel Tablet, a resizable emulator, a foldable emulator, and one low-end Android 10 phone for performance.

## Open questions

1. Is 600 dp wide / 480 dp tall the right switch point? The alternative is 840 dp wide, which gives tablets in portrait the phone layout, as an iPad shows a narrow window.
2. Ionic in iOS mode or our own iOS parts? The plan settles it with the Phase 2 spike, unless you already prefer one.
3. iOS 26 or iOS 27 glass? The iPhone app draws whatever the iPhone's iOS draws. The phone layout should match the version you compare it with.
4. Developer verification (Part 7): register as a developer, use the free limited-distribution account (50 devices), or rely on the advanced flow?
5. Media3: pin to the Jellyfin decoder's 1.9.x, or build the FFmpeg extension against current Media3 in CI?
6. What does the computer call an Android phone (Part 4)?
7. Android TV: not planned. It would need D-pad focus handling in the desktop layout.
