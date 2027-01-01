# Design brief for every Phase 1 agent

From PLAN-android.md. Read DESIGN.md and AGENTS.md too.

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


### The desktop layout on a touch screen

Electron's desktop is driven by a mouse. A tablet is driven by a finger, and the same CSS shows the tells of a website on a touch screen. `android.css` and a few renderer changes fix them, without changing the Electron app:

- **Sticky hover.** The 49 `:hover` rules in `styles/` move inside `@media (hover: hover) and (pointer: fine)`. A mouse matches it, so Electron looks the same. A finger gets the press state (`:active`, scale to 97%) instead.
- **Things only reachable by hovering.** The banner's arrows and anything else that appears only under the pointer gets a touch equivalent (swipe for the banner, which iOS already has).
- **Right-click menus** (8 `onContextMenu` handlers) open on a long press, which Chromium sends as `contextmenu`. Controls and posters get `user-select: none` and `-webkit-touch-callout: none` so a long press doesn't select their text or offer to save the image.
- **Tap highlight and delay.** `-webkit-tap-highlight-color: transparent` and `touch-action: manipulation` on controls.
- **Font.** The desktop's Segoe UI Variable can't be shipped outside Windows. Without it the WebView falls back to Roboto, which changes the look. The Android build bundles Selawik, Microsoft's open-source (OFL) stand-in for Segoe UI with the same metrics ([Microsoft](https://learn.microsoft.com/typography/font-list/selawik)), placed first in `--font` and `--font-display` by `android.css`.
- **Window chrome.** No caption buttons. The toolbar starts below the status bar inset.
