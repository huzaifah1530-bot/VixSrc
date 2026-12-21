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
| Command line: run, `pw ...`, `key ...` | `main.rs` |
| 14 unit tests and 11 end-to-end tests against a fake Torrentio and Real-Debrid | `tests/e2e.rs` |

## Client API

All `/v1` calls send `Authorization: Bearer <password>`.

- `GET /v1/hello` returns `{ nickname, capMbps, allowDownloads, realDebrid: { connected, username, premium, expiration } }`. Clients show the cap message from this.
- `GET /v1/streams/{play|download}/{movie|series}/{imdb or imdb:season:episode}` returns Torrentio's JSON as it is. Only the key is replaced, so each client keeps its own filtering and ranking. `download` needs the download permission.
- `POST /v1/resolve` with `{ url }` (a URL from the list above) returns `{ path, filename, expires }`. The client joins `path` to the tunnel address.
- `GET|HEAD /m/{token}/{name}` is the video. It honours `Range`. Errors: 410 `link_expired` (open the title again), 403 `password_disabled`.
- `/v1/rd/...` passes `user` (anyone) and `torrents`, `torrents/info/{id}`, `torrents/addMagnet`, `torrents/selectFiles/{id}`, `torrents/delete/{id}` (downloads permission) to Real-Debrid.
- Errors are `{ "error": { "code", "message" } }`. After 10 wrong passwords from one address the tunnel answers 429 for 10 minutes.

## Not built yet

1. **HTTPS.** Deferred on request. The server speaks plain HTTP for now, so the password and what is playing are readable on the network. Plan: DuckDNS plus a Let's Encrypt certificate through the DNS challenge (no extra port), renewed automatically. The server is built so TLS wraps the same listener.
2. **Laptop window** (egui) for passwords, live streams and the key. The CLI does the same for now.
3. **Desktop client.** A tunnel backend behind `torrentio.ts` and `debridDownloads.ts`, a Settings > Servers choice (API key or tunnel), the cap message.
4. **iOS client.** The same through `RealDebrid.swift` and `Torrentio.swift`. CI only, about 25 minutes a build.
5. **Unavailable section** in both source menus (`SourceMenu.swift` on iOS, `sourceMenu.tsx` on desktop). A file is unavailable when its average Mbps is above the cap (threshold still to decide). Clicking one shows the cap message. Unavailable files are never picked for failover.
6. Start with Windows (a scheduled task or the Startup folder), and a tray icon.

## Open questions

- Threshold for "unavailable": 85% of the cap is the suggestion.
- Files with an unknown bitrate: available or unavailable?
- Should segment scanning's second read be switched off for capped passwords?
- Port 8000 on this PC is held by a Python `http.server` from `server_start.bat`. It must be stopped on the laptop.

## Running it

```
cd tunnel
cargo run --release                 # start (port 8000)
cargo run --release -- pw add Mum --cap 10
cargo run --release -- key set      # asks for the Real-Debrid token
```

On Windows the build needs the MSVC Build Tools environment (`vcvars64.bat`). The Visual Studio Insiders install on this PC lacks `msvcrt.lib`.
