# Handoff: Vela Desktop downloads the same file many times over

## Where the work is

- Folder: `C:\VixScr-overfetch` (a git worktree of `C:\VixScr`)
- Branch: `fix/desktop-overfetch`, based on `9734fa2` (`codex/remux-resume-cache`)
- Code pushed to GitHub up to `f5698b3`. CI artifacts from that commit: Desktop Build run `51827180348`, Tunnel build run `51827181624`.
- Design, causes and phase status: `PLAN-desktop-overfetch.md`
- Release policy: `AGENTS.md` in `C:\VixScr`. No releases or tags unless the user asks.

## What was built

- `desktop/src/main/media/fileCache.ts`: local `127.0.0.1` disk cache. ffprobe, keyframe index, remux runs, subtitle reads, segment scanner and Chromium direct play all read through it.
- `desktop/src/main/media/remux.ts`, `cues.ts`: remux runs also write the subtitle tracks. Fixes the 18 s subtitle re-read loop (FFmpeg leaves the hour out of WebVTT times).
- `tunnel/`: request log records range, content range, request id, purpose, and who ended each stream.

## Open bug: fixed on `codex/quick-resume`

Switching source A -> B -> A, or Reload, no longer downloads again or fails: cached files stay until the player closes or the
title changes, and a source that isn't playing is set up afresh when chosen again. Covered by `npm run test:electron`
("switching there and back", "Reload downloads nothing twice"). The 1.12.0 installer still has the bug.

## Other things to know

- `codex/desktop-resume-cache` (`6c98353` when last checked) is not included. A trial merge conflicts in `desktop/src/main/index.ts`, `media/remux.ts` and `resolvers/torrentio.ts`. It also caches file bytes, so the two designs need reconciling. Ask the user.
- Commit `35f1bde` on `feature/android-apk` is a stray copy of the first desktop commit. It was left there; ask before removing it.
- Not tested: real tunnel / Real-Debrid playback, the installed app, and the phone check (Phase 6).

## Running the tests

The worktree has no `desktop/node_modules` and no FFmpeg (git-ignored). In `desktop/`:

```powershell
npm ci
$env:VELA_FFMPEG_DIR = 'C:\VixScr\desktop\resources\ffmpeg'   # remux and electron tests
$env:VELA_FFMPEG = "$env:VELA_FFMPEG_DIR\ffmpeg.exe"           # segments test
npm run typecheck
npm run test:cache      # 15
npm run test:remux      # 6
npm run test:electron   # whole path inside Electron
```

- `test:party` needs a local relay on port 8787 (`wrangler dev` in `relay/`).
- Tunnel tests need the MSVC environment: run `vcvars64.bat` from `C:\Program Files (x86)\Microsoft Visual Studio\18\BuildTools\VC\Auxiliary\Build`, then `cargo test --locked` in `tunnel/`.
