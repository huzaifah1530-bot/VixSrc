# Handoff: the iOS Apple player downloads the same file data several times

Branch: `fix/ios-remux-budget`, from `main` at `f9379eb`. Worktree: `C:\VixScr-ios-remux-budget`. Not pushed, not built. Swift only builds in CI; no release or tag (see `AGENTS.md`).

## The bug

The Apple player path for Torrentio files (Settings › Torrentio › Torrentio player = Apple) converts the file into segments on the phone (`Services/Remux/RemuxSession.swift`). The worker makes up to 14 segments past the latest request on Wi-Fi (6 on mobile data), and the segments it holds are limited to 110 MB.

1. `trimLocked` keeps every segment from 3 before the oldest request of the last 90 s. With the 14 ahead, that is more than 110 MB once a file is above about 6 Mbps.
2. Over 110 MB, `trimLocked` dropped the segment farthest from `latest`. Once there were about as many ahead as behind, that was the segment the worker had just made. `store()` trims right after adding, so it was gone before anyone asked for it.
3. Dropping it put the total back under 110 MB, so `nextTarget` (`readyBytes < budgetBytes`) let the worker make the next one, which was dropped too, all the way to `latest + 14`. After that, every new request made and dropped one more.
4. When AVPlayer reached a dropped segment, the worker jumped back and read it again. The `RangeReader` block cache (48 MB, drops what's behind first) no longer had it, so it was downloaded again.

Modelled extra download on a straight 45-minute play at 100 Mbps: +80% at 8 Mbps, +134% at 12, +233% at 20 (up to +325% with the sound reader on). Nothing below about 6 Mbps.

## What changed (`ios/VixScr/VixScr/Services/Remux/RemuxSession.swift` only)

- **Readers.** `segment()` now notes where each reader is (`noteReaderLocked`): the player and the sound reader (auto captions, sound-based segment detection), told apart by position. A request up to 4 segments after a reader's last one moves that reader on; anything else adds a reader. A reader silent for 30 s is forgotten. A request more than 120 s from every reader is a seek and starts the list again. At most 4 are kept.
- **Unread range** (`unreadRangeLocked`): from the reader furthest behind to the lookahead past the one furthest ahead. These are the segments some reader still has to read.
- **`trimLocked`.** The 90 s rule is unchanged. Over 110 MB, it now drops only segments outside the unread range: behind every reader first (furthest back first), then any far ahead. Segments in the unread range are only dropped past 165 MB (`hardLimitBytes`, 1.5 × the budget), from the far end. Only the readers can force that, by asking far ahead (the sound reader on a very high-bitrate file). It is counted as "dropped before they were read".
- **`nextTarget`.** Only bytes in the unread range count against the budget (`unreadBytesLocked() < budgetBytes`). The worker stops when what is still to be read fills 110 MB, instead of making segments that would be dropped.
- **Player log.** The `logStats` line (every 50 segments, and when the session closes) now also says how many segments were made again, how many were dropped before they were read, MB held, and the `RangeReader` summary (requests and MB that came over the network).

The scanner session (`scanOnly`: 40 MB budget, 2 ahead) gets the same rules with its own limits (60 MB hard limit).

The worker still makes a segment again when it runs over one it already has after a jump back. In the model, skipping those made no difference once the drops were fixed, so it's left out. The log counts them.

## Expected effect

From the model (`tools/remux-sim/remux-budget-sim.js`, run with `node`, a few minutes):

| File | Before | After | Peak segment memory after |
|---|---|---|---|
| 5 Mbps | 0% | 0% | 107 MB |
| 8 Mbps | +80% | 0% | 110 MB |
| 12 Mbps | +134% (+201% with sound reader) | 0% | 107-114 MB |
| 20 Mbps | +233% (+325%) | 0% | 119 MB |
| 40 Mbps | +140% | 0% | 119-143 MB |

With three seeks in the play, it goes from +86-335% to +8-22%. What's left is the seeks themselves. Stalls are the same or lower.

Interaction with the resume cache on `main`. When it's on (the default), `startRemuxPlayback` reads through `FileCacheSession` on 127.0.0.1. That keeps the bytes on disk, so some re-reads may have come from disk rather than the network. The worker's wasted work and the memory churn happen either way. Real network duplication was certain when the cache is off or bypassed (`cacheBypassURLs`, after a failure through it). This change doesn't touch `FileCacheSession`.

## Not checked

- **Compiling.** Nothing here was built. Worth a careful look:
  - tuple assignment `readers[i] = (n, now)` into `[(index: Int, at: Date)]`;
  - the nested `distance` function in `trimLocked`;
  - the new private `drop(_:)`.
- **On a phone.** Play a 10-20 Mbps Torrentio file with the Apple player for 10 minutes, with and without auto captions, plus one seek forward and back.
  - In the Player log, "made again" and "dropped before they were read" should stay near 0.
  - The reader's MB fetched should be close to bitrate × minutes played.
  - Memory should stay under about 170 MB of segments.
- **Readers told apart by position.** While the player and the sound reader are within 4 segments of each other (right after start or a seek), they can share one entry for a few seconds. Only segments behind both can be dropped then, and only over budget.

## Not in this change (seen while looking, possibly worth doing)

- The recorder opens a second session on the file that is playing, and shares nothing with it (`CatalogViewModel.recordingStream`).
- After quick taps between two already-resolved files, `startRemuxPlayback` doesn't cancel the earlier open. The earlier one may then pass its guard and play.
- A waiter stays pending for 90 s after the client gave up. After a seek, that can pull the worker back to the old position.
