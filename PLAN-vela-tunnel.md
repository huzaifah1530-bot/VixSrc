# Vela Tunnel

A program for a laptop at home. Vela (desktop and iOS) connects to it with an address and a password instead of a Real-Debrid key, so Real-Debrid always sees the home network. Branch: `vela-tunnel`. Code: `tunnel/` (Rust).

## Rules

- The tunnel uses **port 8000 and nothing else**. `server::PORT` is a constant, not a setting. The admin calls share the port and only answer to this PC.
- The Real-Debrid key lives only on the laptop (Windows DPAPI). Clients never get it. The tunnel swaps it for the word `tunnel` in every Torrentio link it hands out.
- No GitHub Releases or tags (see `AGENTS.md`). `tunnel-build.yml` only uploads an artifact.

## Built (tunnel/)

| Part | File |
| --- | --- |
| Passwords: nickname, cap in Mbps, download permission, on/off. Stored as salted hashes. | `config.rs` |
| Real-Debrid key encrypted with DPAPI | `secure.rs` |
| One bandwidth bucket per password, shared by all of its streams, changeable while streaming | `limiter.rs` |
| Signed, expiring media links, so players need no password header | `token.rs` |
| Torrentio and Real-Debrid calls, with the allowlist of Real-Debrid endpoints | `upstream.rs` |
| The client API | `server.rs` |
| Local-only management API (loopback, `X-Vela-Admin` header, Host check) | `admin.rs` |
| Command line: `serve` (no window), `pw ...`, `key ...` | `main.rs` |
| The window: runs the tunnel, passwords with nicknames, caps, download and on/off switches, the Real-Debrid key, and who is streaming now and how fast | `bin/vela-tunnel-app.rs` |
| 14 unit tests and 12 end-to-end tests against a fake Torrentio and Real-Debrid | `tests/e2e.rs` |

## Client API

The tunnel looks like Torrentio and Real-Debrid, so Vela makes the same calls as before. Only the base address changes, and the password goes where the Real-Debrid key went.

- `GET {tunnel}/{options}|realdebrid=<password>/stream/{movie|series}/{id}.json` is Torrentio's list. Vela's options (`sort`, `qualityfilter`, `debridoptions`) pass through and anything else is dropped. The `/resolve/` links in the answer point back at the tunnel and carry the password. A list without `debridoptions=nodownloadlinks` also shows files Real-Debrid doesn't have, so it needs the download permission.
- `GET {tunnel}/resolve/realdebrid/<password>/...` answers with a 302, like Torrentio. It goes to `{tunnel}/m/<signed token>/<file name>`, or to Torrentio's own `/videos/...` placeholder, which the clients already explain.
- `GET|HEAD {tunnel}/m/<token>/<name>` is the video. It honours `Range` and is held to the password's cap. Errors: 410 `link_expired`, 403 `password_disabled`.
- `{tunnel}/rest/1.0/...` is Real-Debrid's API with `Authorization: Bearer <password>`. Only `user` (anyone) and `torrents`, `torrents/info/{id}`, `torrents/addMagnet`, `torrents/selectFiles/{id}`, `torrents/delete/{id}` (download permission) pass.
- `GET {tunnel}/v1/hello` with the Bearer password is the one new call. It returns `{ nickname, capMbps, allowDownloads, realDebrid: { connected, username, premium, expiration } }`.
- The tunnel's own errors are `{ "error": { "code", "message" } }`. After 10 wrong passwords from one address it answers 429 for 10 minutes.
## Clients

Both clients changed only where they reach Real-Debrid. All the filtering, ranking, downloads and playback code is untouched.

- **Desktop** (`desktop/`, done and tested). Settings > Servers > Real-Debrid has "API token" and "Vela Tunnel" (address and password). The address and password are stored encrypted by `safeStorage` in `tunnel.bin`. `main/resolvers/tunnel.ts` holds them and `torrentio.ts` has one `connection()` (token or tunnel) that `debridDownloads.ts` shares. Connecting tells the viewer the cap. Files above it go to an "Unavailable" section in the player's source list, never get picked or tried on failover, and tapping one shows the cap message. A password without the download permission hides the Download buttons.
- **iOS** (`ios/`, written but **not compiled**: Swift only builds in CI). Same behaviour. The password goes in the Keychain where the token was, with the address next to it (`RealDebrid.swift`). `Torrentio.origin` is the tunnel's address when one is used. New `Services/VelaTunnel.swift`. "Unavailable" is a section in `SourceMenu` and both source pickers.

Rules both share: a file is unavailable when its average Mbps (size over TMDB runtime) is above 85% of the cap; a file of unknown bitrate is available; if every file is unavailable the viewer is told so instead of anything playing.

## Testing

- `tunnel/`: `cargo test` (14 unit tests, 12 end-to-end tests against a fake Torrentio and Real-Debrid).
- Desktop helpers: `npm run test:tunnel` in `desktop/`.
- Desktop against the real tunnel binary: the debug build reads `VELA_TUNNEL_TEST_TORRENTIO` and `VELA_TUNNEL_TEST_RD_API` (release builds ignore them), which lets a fake pair stand in. The desktop main-process code was run under Electron against it: connect, cap and nickname, list, resolve, range seek, the download permission, a password turned off while connected, disconnect.
- The window was run for real against the fake pair: a capped password streaming at 3.5 Mbps showed "1 stream 3.3 Mbps", and the client measured 3.27 Mbps.
- Not tested: the desktop app's own screens (nobody opened the app), iOS (no compile yet), and anything against the real Torrentio or Real-Debrid.

## Not built yet

1. **HTTPS.** Deferred on request. The server speaks plain HTTP for now, so the password and what is playing are readable on the network. Plan: DuckDNS plus a Let's Encrypt certificate through the DNS challenge (no extra port), renewed automatically. The links the tunnel hands out use `http` in one place (`public_base` in `server.rs`) and clients accept `https` already.
2. Start with Windows (a scheduled task or the Startup folder), and a tray icon. Closing the window stops the tunnel; `vela-tunnel serve` runs it without one.
3. iOS compile and a device test (push to a `codex/**` branch; CI only uploads an artifact).

## Open questions

- Port 8000 on this PC is held by a Python `http.server` from `server_start.bat`. It must be stopped on the laptop.
- Should segment scanning's second read of a file be switched off for capped passwords? It reads the same file again through the tunnel and counts against the cap.
- The 85% rule is a guess. It may need adjusting after real use.
## Running it

```
cd tunnel
cargo run --release --bin vela-tunnel-app          # the window (runs the tunnel too)
cargo run --release --bin vela-tunnel -- serve    # the tunnel without a window
cargo run --release --bin vela-tunnel -- pw add Mum --cap 10
cargo run --release --bin vela-tunnel -- key set  # asks for the Real-Debrid token
```

On Windows the build needs the MSVC Build Tools environment (`vcvars64.bat`). The Visual Studio Insiders install on this PC lacks `msvcrt.lib`.
