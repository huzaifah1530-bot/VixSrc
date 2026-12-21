# Vela (VixScr)

Vela is a movie, TV and anime player for Windows and iPhone. It uses The Movie Database (TMDB) for the catalogue and plays from streaming servers you configure. The project was first called VixScr, so the repository, bundle IDs and some folders still use that name.

This repository holds the source code. Builds are published in [huzaifah1530-bot/Vela](https://github.com/huzaifah1530-bot/Vela/releases).

> Vela does not host or distribute any media. It loads third-party sites and services that you choose. You are responsible for what you watch and for following the laws that apply to you.

## Features

- **Catalogue and search.** Trending, popular and top-rated titles from TMDB, plus fuzzy search that tolerates typos and understands years ("Batman 2022").
- **Several playback sources.** Configurable streaming servers (VixSrc by default), an anime section, and Torrentio with Real-Debrid.
- **Torrentio playback with seeking.** On desktop, a bundled FFmpeg copies the video unchanged and converts only the audio to AAC, so resuming and seeking work on the original file.
- **Ad and popup blocking** in the embedded players on desktop. On iOS, popups and redirects are denied by a navigation policy.
- **Captions.** The file's own tracks, third-party subtitles (SubDL, OpenSubtitles), and optional auto-generated captions from a local model.
- **Skip intro, recap, outro and preview.** Segments come from SkipDB, with TheIntroDB and AniSkip as fallbacks. You can also record your own segments, and they sync between desktop and iOS.
- **Per-title settings.** Default captions, caption timing, sub or dub, next-episode behaviour and custom skipping can be set for each show, movie or anime.
- **Watch Together.** Synchronised playback in a room. Everything sent through the relay is encrypted on the devices, and the key lives only in the invite link.
- **Vela Tunnel (optional).** A small Windows program for a laptop at home. Vela connects to it with an address and a password instead of a Real-Debrid key, so Real-Debrid sees the home network and the key never leaves the laptop. Each password can have a speed limit, a device limit and a download permission. See [Vela Tunnel](#vela-tunnel).
- **Phone link.** Pair the desktop app with the iOS app over the local network using a QR code.
- **Downloads, favourites, continue watching, accounts.** Accounts use a username and PIN, and sync data through a small cloud service.

## Repository layout

| Folder | What it is |
| --- | --- |
| `desktop/` | The current Windows app. Electron, React, TypeScript, built with electron-vite. |
| `ios/` | The native SwiftUI app for iOS 17 and later. The project is generated with XcodeGen. See [ios/README.md](ios/README.md) and [ios/SIGNING.md](ios/SIGNING.md). |
| `tunnel/` | Vela Tunnel, a Rust program for a home laptop. Details in [PLAN-vela-tunnel.md](PLAN-vela-tunnel.md). |
| `relay/` | Cloudflare Worker with one Durable Object per Watch Together room. |
| `account/` | Cloudflare Worker for accounts and sync. |
| `tools/caption-lab/` | A test bench for scoring speaker splitting in auto captions. It ships nothing. |
| `tasks/` | Planning notes. |
| `.github/workflows/` | CI for the desktop build, iOS build, parity checks, and Worker deploys. |
| Root files (`main.js`, `index.html`, ...) and `BackUps/` | The original VixScr Electron app, kept for reference. Use `desktop/` for current work. |

## Getting started

### Desktop (Windows)

You need a recent Node.js and npm.

```bash
cd desktop
npm install
npm run dev          # run in development
npm run typecheck    # type-check
npm run dist         # build the Windows installer into desktop/release
```

`npm run dist` downloads FFmpeg first (`npm run fetch:ffmpeg`) and builds an NSIS installer without publishing it.

Test scripts, each run with `npm run <name>`:

| Script | What it checks |
| --- | --- |
| `test:party` | Several simulated Watch Together viewers against a relay |
| `test:sync` | Merge rules for synced data |
| `test:parity` | Fingerprint vectors shared with the iOS app |
| `test:segments` | Segment recording and matching (needs FFmpeg and two test videos) |
| `test:intro` | Intro skip providers and the auto-skip logic |
| `test:tunnel` | Tunnel address and file-size cap rules |

### iOS

Building needs macOS with Xcode 16 or later.

```bash
brew install xcodegen
cd ios/VixScr
xcodegen generate
open VixScr.xcodeproj
```

Without a Mac, the `iOS Build` workflow builds an unsigned `.ipa` on GitHub's macOS runners. Download it from the run's artifacts and sideload it with AltStore or Sideloadly. [ios/SIGNING.md](ios/SIGNING.md) has the steps.

### Vela Tunnel (Rust)

You need Rust and, on Windows, the MSVC Build Tools.

```bash
cd tunnel
cargo test                                  # unit and end-to-end tests against a fake Torrentio and Real-Debrid
cargo build --release                       # target/release/vela-tunnel.exe
cargo run --release -- serve                # run the tunnel
cargo run --release -- key set              # store the Real-Debrid token (asks for it, never as an argument)
cargo run --release -- pw add <nickname>    # add a password (see `pw` for more)
```

### Cloudflare Workers

```bash
cd relay      # or: cd account
npm install
npx wrangler dev
```

The `Relay Deploy` and `Account Service Deploy` workflows deploy to Cloudflare. Both need the repository secrets `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`. The account workflow also needs `VELA_ACCOUNT_PIN_PEPPER`, which it sets as the Worker's `PIN_PEPPER` secret.

## Vela Tunnel

Vela Tunnel runs on a laptop at home. The apps talk to it like they would talk to Torrentio and Real-Debrid, so only the base address changes and the password goes where the Real-Debrid key went.

- It uses port 8000 and nothing else. The port is a constant, not a setting.
- The Real-Debrid key is stored on the laptop, encrypted with Windows DPAPI. Clients never receive it.
- Media links are signed and expire, so players need no password header. Each password has its own bandwidth bucket, shared by all of its streams.
- An admin page at `/admin` shows usage graphs, devices, IP addresses and sharing warnings, and manages passwords, limits and the Real-Debrid key. It answers only to the laptop itself unless you turn on remote access, which needs HTTPS and an admin password.
- HTTPS uses a free Let's Encrypt certificate for a DuckDNS name. It is requested with the DNS check, so no extra ports are needed, and it renews itself.
- Updates are installed from the admin page, and only if the `.velaupdate` file is signed with the owner's key.
- Apps send a device header (model, system, app version and similar) to a tunnel only. It is never sent to Torrentio or Real-Debrid. It is used for sharing warnings and the optional device limit.

[PLAN-vela-tunnel.md](PLAN-vela-tunnel.md) has the client API, the admin page, HTTPS setup and open questions. The iOS side of the tunnel has been written but not yet tested on a device.

## Releases

This repository does not create GitHub Releases or tags. CI builds (including the `Tunnel build` workflow for `tunnel/`) upload workflow artifacts only. Releases are made by hand in the [Vela](https://github.com/huzaifah1530-bot/Vela) repository.

## License

No license has been chosen for this repository yet.
