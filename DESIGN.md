# Vela design rules

The rules every screen of Vela follows, on desktop (Windows) and iOS. They exist so the app looks chosen rather than generated: every visual choice and every sentence should help someone find something to watch, start it, or fix a problem. If it does none of those, it goes.

## 1. Principles

1. **Artwork first.** Posters, backdrops, logos and episode stills carry the colour, and each page takes its tint from its picture (section 3, Depth). The chrome stays monochrome because the brand is: a white play mark on black. That is a decision, not an absence of one.
2. **Every pixel is motivated.** A badge, glow, animation or border is there only if it tells the viewer something: state, what matters most, or what to do next.
3. **One action per moment.** A page has one primary button. A title has one Play (or Resume) button, not one per section.
4. **Platform-native.** Desktop behaves like a Windows app (Windows caption buttons, sentence case, Segoe UI). iOS behaves like an iOS app (system navigation, sheets, Title Case buttons, haptics).
5. **Plain words, short.** Say what something does in the viewer's words. Never explain how the app works inside.

## 2. Words

### Rules

- **Who it's for.** Someone who wants to watch something. Not a developer, not someone who knows what a codec, a torrent, a port or an API is.
- **No service names in rows, statuses, empty states or errors.** Don't name TMDB, TVmaze, Torrentio, Real-Debrid, SubDL, OpenSubtitles, SkipDB, TheIntroDB, AniSkip, AnimeKai, mpv, FFmpeg or hls.js there. Say what happened ("Couldn't load this episode"), not who failed.
  - The exceptions are places where the viewer has to deal with that service themselves: entering a TMDB key, a SubDL key, signing in to Real-Debrid. Name it there, once.
  - Server names are names of choices and stay as they are (VixSrc, VidSrc, AnimeKai…). The Torrentio server is never shown as "Torrentio": it is **Real-Debrid** (linked with a key) or **Vela Tunnel** (through a tunnel).
- **No technical detail on screen.** No codecs (HEVC, H.264, AAC, DDP), release tiers (WEB-DL, BluRay), bitrates (Mbps), HTTP codes, IP addresses, ports, file names, hashes, ids or raw error text. Quality is shown as resolution and size only: "1080p · 4.2 GB". The technical detail goes into the copyable error report (section 5).
- **Footers and hints: one short sentence, at most about 20 words.** Only when the label alone leaves a real question. Never restate the control ("Turns the picture a quarter turn"). If more is needed, it belongs in a separate screen or nowhere.
- **Errors say what happened and what to do**, in that order, in plain words: "Couldn't load this episode. Try another server." Every error that isn't the viewer's own typo gets a **Copy details** button.
- **No marketing voice, no exclamation marks, no emoji in the UI.**
- **Spelling: British** (favourite, colour, catalogue, cancelled, minimise, anticlockwise).
- **Capitalisation**
  - Desktop: **sentence case everywhere** (Microsoft style), including buttons, menu items, window and section titles. Proper names keep their capitals (Vela, Real-Debrid, Vela Tunnel, Quick Resume). Feature names that are ordinary words don't ("Watch party", "Continue watching").
  - iOS: **Title Case for buttons, navigation titles, tab names, section headers and toggle labels**; sentence case for footers, messages and descriptions.
- **Punctuation**
  - Curly apostrophes and quotes: ’ “ ”.
  - "…" (one character), never "...". Use it on a button or menu item only when it opens a further step that asks for more ("Export backup…"), and on progress text ("Loading…").
  - No full stop on a label, a button, or a one-line hint. Full stops on sentences in footers and messages.
  - "and", not "&", except in fixed product phrases.
- **Formats**
  - Episodes: **S1 · E2** everywhere (with the title after: "S1 · E2 · Pilot"). Anime: **Episode 2**, compact **E2**.
  - Runtime and time left: **1h 20m**, **45m**, **1h 20m left**, **12m left**.
  - Seconds in controls: **10s**, **−0.5s**, **+1s** (no space; real minus sign).
  - Sizes: **4.2 GB**, **850 MB** (one decimal at most).
  - Percentages: whole numbers (**42%**).
  - Relative times: **Just now**, **3m ago**, **2h ago**, **Yesterday**, then a date.

### Terminology

Use exactly these words, on both apps.

| Concept | Word | Never |
|---|---|---|
| Titles the viewer keeps | **Favourites** (add to / remove from favourites) | Save, Saved, Watchlist |
| Watching with others | **Watch party** (the thing), **Watch together** (the button) | Party (alone), room, Watch Together & Devices |
| A file kept on this device to watch with no connection | **Download** / **Downloads** | Offline copy, saved |
| What was buffered and is kept so a title starts at once | **Quick Resume** (its list: "Quick Resume videos") | Saved videos, resume cache |
| Where a title plays from | **Server** | Provider, API |
| One file or stream on a server | **Source** | Stream, file, release, Quality |
| Resolution | **Quality** (only for 1080p, 720p…) | |
| Subtitles | **Captions** (Sub and Dub only for anime audio) | Subtitles, CC |
| Skipping parts of an episode | **Skip** (Skip intro, Skip recap, Skip credits); a viewer-recorded part is a **segment** | Intro times, timestamps |
| Settings for one title | **Show settings** / **Movie settings** / **Anime settings** | Title settings, Show & Movie Settings |
| The Windows PC from the iPhone | **Computer** ("This computer" on the PC) | PC, desktop, Windows PC |
| The iPhone from the PC | **iPhone** | Phone, mobile, device |
| Both, together | **Devices** | |
| The account | **Vela account** | Vela Cloud, cloud account |
| Copying data to the account | **Sync** (automatic), **Back up now** (manual) | Upload, push |
| A file of all data | **Backup** (Export backup…, Import backup…) | Vela Data, data file |
| The home program that relays Real-Debrid | **Vela Tunnel** | Vela Server, tunnel server, home server |
| Recently watched | **Continue watching** (the row), **Watch history** (the list in settings) | Recently watched, History |
| Download states | **Waiting**, **Downloading**, **Paused**, **Downloaded**, **Couldn't download** | Queued, Waiting its turn, Stopped |

## 3. Desktop visual system

All values come from `desktop/src/renderer/styles/tokens.css`. Nothing else names a colour, size, radius or shadow of its own.

- **Type** (Segoe UI Variable on Windows): `--fs-caption` 11, `--fs-small` 12, `--fs-body` 13, `--fs-callout` 15, `--fs-title3` 17, `--fs-title2` 21, `--fs-title1` 28, plus one display size for hero and detail titles. Weights: 400, 600, 700.
- **Text colours**: `--text`, `--text-2` (secondary), `--text-3` (quiet). Quiet text must still pass 4.5:1 on the background.
- **Surfaces**: `--bg`, `--surface` (cards, panels), `--surface-raised` (menus, dialogs); fills `--fill`, `--fill-hover`, `--fill-active`; borders `--hairline`, `--hairline-strong`.
- **State colours**: `--danger`, `--success`, `--warning`. Used only for state (a failed download, a connected device), never for decoration.
- **Radii**: `--r-xs` 4 (tags), `--r-sm` 6 (inputs, small controls), `--r-md` 8 (buttons, menus, posters), `--r-lg` 12 (cards, panels, dialogs). **Fully round only** for switches, avatars, progress bars, dots and the round play button.
- **Spacing**: 4, 8, 12, 16, 24, 32, 48.
- **Buttons**: one primary (white on dark) per view; secondary is a filled grey rectangle; quiet is text only. Same height per size (32 default, 26 small).
- **Glass**: only on surfaces that float over moving content or pictures (menus, popovers, the toolbar once the page scrolls under it, the banner's secondary buttons, the player's controls, the mini-player). Panels over the ambient wash are a veil (`--surface-veil`), which needs no blur because the wash is already blurred.
- **Motion**: see Depth and life below.
- **Native controls**: dropdowns, checkboxes and scrollbars are styled to match; the document sets `color-scheme: dark` so anything native is dark.
- **Window**: Windows' own minimise, maximise and close buttons (title bar overlay), never drawn traffic lights.

### Depth and life

The first pass of these rules took out the glow, the pills and the bounce, and took too much with them: the app came out flat. Flat is its own tell. NN/g's case against fully flat design is that it removes the cues people use to see hierarchy and what can be clicked, and that "flat 2.0" (subtle shadows, highlights and layers) is the fix ([NN/g](https://www.nngroup.com/articles/flat-design/)). The same anti-slop guides that ban purple gradients warn that replacing one default look with another (now: the quiet, empty, "tasteful" one) is not a fix; what reads as designed is a choice made for this product, anchored to a real reference ([unslop-ui](https://github.com/JCarterJohnson/vibecoded-design-tells/blob/main/skill/SKILL.md)). Vela's references are the Apple TV app and Netflix on the big screen, and Windows 11's own apps for the chrome.

- **The ambient wash.** Every page that is about a picture (Home's banner, a details page, the anime banner) tints the window with it: a small copy of the picture, blurred once onto a canvas and scaled up behind the toolbar, the page and (faintly) the sidebar, fading to `--bg` further down. It crossfades over `--t-scene` when the picture changes and fades out on pages without one. The blur is baked in, so scrolling costs nothing. Off in Ultra performance mode.
- **Full-bleed banner.** Home's banner runs from the window's top edge (under the clear toolbar and the caption buttons) to the right edge. Its picture fades out at the bottom into the wash (which is the same picture, blurred), and the first row sits on that fade. On iOS the picture also runs up under the large title and the search field, but blurs there progressively (heavy at the top, sharp again about a centimetre below the search field) and darkens a little, so the title reads. The picture fills 85% of that space; the top 15%, by the status bar, is the same picture mirrored upside down, so the colours carry on across the join, and the heaviest blur covers it. The app draws the picture and its mirrored strip into one image when it downloads, and makes the blurred copies from that image, so all three line up; the banner's clock doesn't move on until the next title's image and blur are ready.
- **Title logos.** Banners and details pages show a title's logo (TMDB's English or language-free logo) instead of its name in text, when it has one that is readable on dark: logos whose visible pixels average under 32% luminance fall back to text. The name stays as the image's text alternative.
- **Elevation is tonal.** Darker is further away: `--sidebar-veil` < `--bg` < `--surface` < `--surface-raised` < `--surface-overlay`. Material's dark theme uses lighter surfaces, not black, to show what is nearer ([Material](https://m2.material.io/design/color/dark-theme.html)). Raised surfaces also get a lit top edge (`--edge`, a 1px inset highlight), and the ones that float get a two-layer black shadow (`--shadow-sm`, `--shadow`, `--shadow-lg`). Shadows are never coloured and never glow.
- **Toolbar.** Clear over the top of a page, so pictures run to the window's edge; a frosted backing (`--toolbar-bg` + blur, hairline below) fades in once content scrolls under it, the way Windows 11 and macOS title bars behave.
- **Hover and focus say "this is the one".** A poster under the pointer or keyboard focus grows to 104.5% and lifts (`--shadow-lift`) over `--t-hover` (220 ms, decelerating), with a faint 1px ring; keyboard focus gets the strong focus ring as well. The details picture leans in to 101.5% under the pointer. Buttons press to 97%. Nothing tilts, nothing glows.
- **Motion has a job.** Microsoft's guidance: quick and smooth, and larger things take longer than small ones ([Fluent 2 motion](https://fluent2.microsoft.design/motion)). Durations: `--t-fast` 140 ms (state), `--t-hover` 220 ms, `--t-base` 240 ms (movement), `--t-slow` 420 ms (entrances), `--t-scene` 900 ms (crossfades of whole pictures). Arrivals decelerate (`--ease`). Things that physically move into place (the player docking and opening) use the damped springs (`--spring`, `--spring-soft`), which overshoot by a hair and settle; nothing else bounces.
- **Entrances.** Pages fade up 6px. A banner's text comes in a line at a time, 50 ms apart (what it is, its name, what it's about, what you can do).
- **The banner's clock.** The active dot fills over the slide's ten seconds; when it is full the next title comes in. Pointing at the text, buttons or dots, or focusing them, holds the current title (WCAG 2.2.2: moving content can be paused). With Reduce animations on, nothing advances on its own.
- **Selected section.** The sidebar's selected item has a short white marker at its left edge, as in Windows' own navigation panes.
- **Performance modes** turn the cost down, not the design off: Performance drops blur (glass becomes near-solid); Ultra also drops the ambient wash, shadows and entrance animation.

## 4. iOS visual system

All values come from `VixTheme` in `ios/VixScr/VixScr/Theme/GlassStyle.swift`.

- **Type**: system text styles only (`.body`, `.headline`, `.caption`…), so Dynamic Type works. `.system(size:)` only inside the video player's overlay, and then with `relativeTo:` scaling.
- **Colours**: `VixTheme.primaryText`, `secondaryText`, `tertiaryText`; surfaces `VixTheme.surface`, `surfaceRaised`; `VixTheme.hairline`; state `VixTheme.danger`, `success`, `warning`. No `.blue`: the accent is white, and selected states use white or the system accent.
- **Radii**: `VixTheme.Radius.small` 8, `.medium` 12, `.large` 18.
- **Spacing**: 4, 8, 12, 16, 20, 24, 32.
- **System first**: system `List`/`Form`, `NavigationStack`, `.sheet`, `.alert`, `.confirmationDialog`, `.contextMenu`, `.swipeActions`, `ShareLink`. Custom controls only in the player.
- **Haptics**: `.sensoryFeedback` on favourite, download start, delete, and successful pairing; never on a failure that isn't the viewer's doing.
- **Tap targets**: at least 44 × 44 pt.

## 5. Errors and the error report

On screen, an error has:

1. A short title: what happened ("Couldn't play this episode").
2. One sentence: what to do ("Try another server, or try again later.").
3. **Try again** (when it can work) and **Copy details**.

**Copy details** puts a report on the clipboard that the viewer can paste to the developer or to an AI. It is plain text in a fenced block, with the same fields on both apps:

````
```
Vela error report
What happened: Couldn't play this episode
Where: Player
Doing: Starting playback
Title: Reacher (tv 108978) · S1 · E2
Server: Real-Debrid
App: Vela 1.12.0 · Windows 10.0.26100 · x64
When: 2026-12-27 14:03:12 (UTC+00:00)
Details:
  fragLoadError
  GET https://… 403
```
````

- "What happened" is the on-screen title. "Details" is the raw technical text (error message, code, the service's own words), one item per line.
- Lines with nothing to say are left out.
- Never include keys, tokens, passwords, PINs, recovery codes or full stream URLs with credentials. URLs are cut to scheme, host and path.

## 6. Banned

- Service and stack names in rows, statuses, empty states and errors (section 2).
- Raw error text anywhere on screen.
- Footers over about 20 words, and footers that restate their control.
- Rating badges on Continue watching cards (they show progress instead).
- More than one primary button in a view; two buttons that do the same thing on one page.
- Coloured or glowing shadows; gradients on text or buttons; gradients as decoration (a gradient is allowed only as a scrim that makes text readable on a picture, or as a fade between a picture and the page).
- A page that is only grey boxes on black when it has a picture to show: use the ambient wash and the picture.
- Pill-shaped buttons and cards (fully round is reserved, section 3).
- Uppercase "eyebrow" labels above headings that already say what the section is.
- Pulsing or animated indicators on anything that isn't working right now.
- Hard-coded colours, sizes and radii outside the tokens.
- `window.alert`, `confirm`, `prompt` on desktop.
- Destructive actions without a confirmation that names what will be lost; confirmations whose button says "OK" or "Continue" instead of the action ("Delete download").
