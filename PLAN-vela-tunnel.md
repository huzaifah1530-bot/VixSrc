# Vela Tunnel

A program for a laptop at home. Vela (desktop and iOS) connects to it with an address and a password instead of a Real-Debrid key, so Real-Debrid always sees the home network. Branch: `vela-tunnel`. Code: `tunnel/` (Rust).

## Rules

- The tunnel uses **port 8000 and nothing else**. `server::PORT` is a constant, not a setting. The admin calls share the port and only answer to this PC.
- The Real-Debrid key lives only on the laptop (Windows DPAPI). Clients never get it. The tunnel swaps it for the word `tunnel` in every Torrentio link it hands out.
- No GitHub Releases or tags (see `AGENTS.md`). `tunnel-build.yml` only uploads an artifact.

## Built (tunnel/)

| Part | File |
| --- | --- |
| Passwords: nickname, max file bitrate (filters files, doesn't slow anything), download permission, on/off. Stored as salted hashes. | `config.rs` |
| Real-Debrid key encrypted with DPAPI | `secure.rs` |
| One limit for the whole tunnel. Streams come first; while anything downloads, 50 Mbps is kept for downloads, which share what streams leave per password, then per download (see PLAN-offline-downloads.md) | `limiter.rs` |
| Signed, expiring media links, so players need no password header | `token.rs` |
| Torrentio and Real-Debrid calls, with the allowlist of Real-Debrid endpoints | `upstream.rs` |
| The client API | `server.rs` |
| Local-only management API (loopback, `X-Vela-Admin` header, Host check) | `admin.rs` |
| Command line: `serve` (no window), `pw ...`, `key ...` | `main.rs` |
| The admin web page (`/admin` on port 8000): overview graphs, every password and device, sharing warnings, passwords and caps, device limit, Real-Debrid key, HTTPS setup | `admin.rs`, `admin.html` |
| Everything the tunnel sees, kept in SQLite on the laptop: every call (30 days), bandwidth every 10 seconds (a year), and each password's devices and IP addresses | `analytics.rs` |
| What a Vela app says about its device, read safely from one header | `device.rs` |
| 14 unit tests and 12 end-to-end tests against a fake Torrentio and Real-Debrid | `tests/e2e.rs` |

## Client API

The tunnel looks like Torrentio and Real-Debrid, so Vela makes the same calls as before. Only the base address changes, and the password goes where the Real-Debrid key went.

- `GET {tunnel}/{options}|realdebrid=<password>/stream/{movie|series}/{id}.json` is Torrentio's list. Vela's options (`sort`, `qualityfilter`, `debridoptions`) pass through and anything else is dropped. The `/resolve/` links in the answer point back at the tunnel and carry the password. A list without `debridoptions=nodownloadlinks` was how older versions downloaded to Real-Debrid: it answers 410 `downloads_moved` (0.3.0).
- `GET {tunnel}/resolve/realdebrid/<password>/...` answers with a 302, like Torrentio. It goes to `{tunnel}/m/<signed token>/<file name>`, or to Torrentio's own `/videos/...` placeholder, which the clients already explain. With `?dl=1` it is a download link: it needs the download permission and lasts a week (0.3.0).
- `GET|HEAD {tunnel}/m/<token>/<name>` is the video. It honours `Range` and is held to the tunnel's limit (a download link to what streams leave). Errors: 410 `link_expired`, 403 `password_disabled`, 403 `downloads_not_allowed`.
- `{tunnel}/rest/1.0/...` is Real-Debrid's API with `Authorization: Bearer <password>`. Only `user` (anyone) and `torrents`, `torrents/info/{id}`, `torrents/addMagnet`, `torrents/selectFiles/{id}`, `torrents/delete/{id}` were passed until 0.3.0; they now answer 410 `downloads_moved` ("Downloads now save to your device. Update Vela to download."), which older versions show as it is.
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

## HTTPS

Built (`tls.rs`, `server.rs`). Needs nothing but your DuckDNS name and token, and no extra ports.

- The tunnel gets a free Let's Encrypt certificate for a `name.duckdns.org` name by the **DNS check**: it writes a short code into the name's DuckDNS record (using the token) and Let's Encrypt reads it from DuckDNS's DNS servers. Nothing connects in to the laptop, so ports 80 and 443 are not needed. The laptop only makes outgoing HTTPS calls to DuckDNS and Let's Encrypt.
- It renews itself 30 days before the certificate expires (checked twice a day). A certificate lasts 90 days. The PC that manages it does not need to be on.
- **One port, both protocols.** The first byte of a connection tells HTTPS (a TLS handshake) from plain HTTP. Once a certificate exists, plain HTTP is only answered to this PC and the home network (private addresses). From anywhere else it gets a 403 that says to use https://. A password sent over plain HTTP before that reply was already readable, so the apps use https:// by default for a bare DuckDNS name; an IP address or home-network name stays http (a certificate can't match an IP).
- The token, the certificate's private key and the Let's Encrypt account key are stored encrypted for the Windows user. The token is never put in a message or log.
- Set up from the command line for now (the web page will do it later):
  - `vela-tunnel https set vela-ss.duckdns.org --test` first (Let's Encrypt's practice server: the certificate isn't trusted, but nothing is used up)
  - `vela-tunnel https set vela-ss.duckdns.org` for the real one
  - `vela-tunnel https status`, `vela-tunnel https remove`
- Tested: 17 unit tests and 15 end-to-end tests, including HTTPS and plain HTTP on one port, links that keep the scheme the client used, and no HTTPS when there is no certificate. Run against Let's Encrypt's practice server with a made-up token, it created an account, asked for a certificate and stopped at DuckDNS refusing the token, with a clear message. **Not yet tested: a real certificate**, which needs your DuckDNS token entered on the laptop.
- Not done: updating the DuckDNS address (A record). Your router may already do it. The tunnel could, but on a VPN it would publish the wrong IP, so it's left off.
## The admin page and what it shows

Open `http://<laptop's address>:8000/admin` (or `https://vela-ss.duckdns.org:8000/admin` once HTTPS is on).

- **Who can open it.** The laptop itself (and the command line) with no sign-in. Other devices on the home network sign in with an admin password (`vela-tunnel admin password` on the laptop sets it). Nothing else is answered, unless "allow from anywhere" is switched on, which needs HTTPS and an admin password. The address in the browser must be an IP address, a one-word name or the HTTPS name, which stops a web page from reaching it through a name it controls.
- **Overview:** requests, data sent, streams open now, devices, IP addresses; bandwidth, requests (answered and refused) and streams-at-once graphs; a table of passwords; the latest calls. Range: 1 hour to 30 days.
- **Each password:** nickname, limit and device limit, on/off, can download; bandwidth against its cap; requests and refused calls; every device (model, name, system, Vela version, memory, storage, screen, language, time zone, first and last seen, requests, data) with a "Free place" button; every IP address with first and last seen; the titles it asked for; counts by kind and result; the latest requests.
- **Sharing warnings** on a password: 3 or more devices in 30 days (4+ is red), 5 or more IP addresses in 7 days (8+ is red), two devices streaming within the same 10 minutes, and calls from an app that didn't say which device it was.
- **Device limit** (optional per password): a device takes a place the first time it is seen. A fourth device on a password limited to three is refused with "already in use on 3 devices". "Free place" gives a place back.
- Charts are drawn in the page with no outside libraries. Anything from the tunnel's data is put in as text, never markup, and the page is served with a strict content policy.

## What the apps send about a device

Only to a tunnel, never to Torrentio or Real-Debrid, as one header (`X-Vela-Device`) on every call. Settings says so in plain words.

- **iPhone:** a random install ID (in the Keychain, so it survives deleting the app), the device's name, its model code (`iPhone18,1`, which the page shows as "iPhone 17 Pro"), iOS version, Vela version, memory, storage size, screen, language, time zone, the app's vendor ID, whether low power mode is on.
- **Computer:** a random install ID, the computer's name, make and model, Windows version, Vela version, processor, memory, storage size, screen, language, time zone.
- **Not sent:** MAC addresses (iOS doesn't give them to apps), serial numbers, user names, files, contacts, photos.
- This catches casual sharing. Someone who reinstalls on a computer, or fakes the details, can get around it.
## Updating the tunnel from the admin page

Settings > Software update. Built in version 0.2.0, so a laptop on anything older needs one last copy by hand.

- **Why signed:** an upload that installs a program would let anyone who got into the admin page run anything on the laptop. So the tunnel only installs a `.velaupdate` file signed with the owner's key. The private key never leaves the PC the tunnel is built on (`%APPDATA%\VelaTunnelSigning`, encrypted for this Windows user); the public key is built into the tunnel (`PUBLIC_KEY` in `update.rs`). A stolen admin password can install nothing the owner didn't sign.
- **Making an update (on the build PC):** build, then `vela-tunnel sign <path to the new vela-tunnel.exe>`. That writes `vela-tunnel-<version>.velaupdate` next to it.
- **Installing it:** admin page > Settings > Software update > choose the file > Check and install. The tunnel: checks the signature; saves the program next to the running one; runs the new program's `selftest` (it starts a copy of the server on a spare port and asks it for its address and the admin page) and `version`; refuses a version that isn't newer unless "allow an older version" is ticked; renames the running program to `vela-tunnel.old.exe`; puts the new one in place; opens the new one in a new window and stops itself. The new one waits for port 8000 to be free. Passwords, the Real-Debrid key, the certificate and the history stay (they are in the settings folder, not in the program).
- **Going back:** "Go back to the previous version" on the same card swaps the two programs again.
- **Cost:** about 3 seconds off the air, and any stream playing at that moment is cut (the page warns first).
- **If the signing key is lost:** copy a new program (built with a new key) to the laptop by hand once, and keep it. `vela-tunnel keygen --force` makes a new key.
- Tested: signature checks (wrong key, changed file, no signature, damaged), the swap and rollback, a signed program that can't run is refused, and a real run: 0.2.0 running, a tampered update refused, a signed 0.2.1 uploaded, the tunnel restarted as 0.2.1 by itself with its passwords, then rolled back to 0.2.0.
## Not built yet

1. Start with Windows (a scheduled task or the Startup folder), and a tray icon. Closing the window stops the tunnel; `vela-tunnel serve` runs it without one.
2. iOS compile and a device test (push to a `codex/**` branch; CI only uploads an artifact).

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
