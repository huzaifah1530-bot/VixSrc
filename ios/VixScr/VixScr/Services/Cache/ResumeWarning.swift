import Foundation

/// The resume cache's slow-connection warning. A saved copy started at once; halfway through it, the question is
/// whether the real stream, now downloading in the background, will keep up once the saved part runs out.
/// Same rules as the desktop app (shared/resumeWarning.ts).
enum ResumeWarning {
    enum Verdict: Equatable {
        /// Not known yet: ask again later.
        case wait
        /// It will keep up (or there's nothing to say): no warning.
        case quiet
        case warn(String)
    }

    ///  - Before the halfway point: not yet.
    ///  - The stream hasn't been found, or hasn't sent enough to measure: wait until three quarters, then warn.
    ///  - It downloads less than 1.1 seconds of video per second: warn (below 1 it can only fall behind).
    static func verdict(_ s: ResumeStatus, at t: Double) -> Verdict {
        let span = s.savedUntil - s.savedFrom
        if s.failed != nil || s.complete || span <= 2 { return .quiet }
        if t < s.savedFrom + span / 2 { return .wait }
        let late = t >= s.savedFrom + span * 0.75
        if !s.attached { return late ? .warn("Still connecting. Playback may pause when the saved part runs out.") : .wait }
        guard let rate = s.rate else { return late ? .warn("Your connection is slow to get going. Playback may pause soon.") : .wait }
        return rate < 1.1 ? .warn("Your connection is slower than this video. Playback may pause soon.") : .quiet
    }
}
