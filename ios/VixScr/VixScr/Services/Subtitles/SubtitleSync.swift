import Foundation

/// Automatic timing for a third-party subtitle (SubDL, OpenSubtitles) on a Torrentio file: finds the offset and
/// speed (`SubtitleAligner`) that line its lines up with the playing file, as the viewer watches. Works like the
/// desktop app's subtitles/sync.ts, except that it only hears what plays.
///
/// It listens only to the Apple player's local stream (the file repackaged on this phone, read through
/// `HLSAudioFeed`), so nothing is downloaded twice; files mpv plays aren't lined up. Wherever the viewer is, the
/// two minutes from there are heard; this happens again whenever they're five minutes from every pair heard so
/// far (they seek, or watch on), so a jump from 40:00 to 5:00 is checked at 5:00 too. Every minute heard is lined
/// up together: minutes far apart show whether the subtitle runs at another speed (made for another frame rate),
/// and minutes that agree among themselves but not with the rest (a subtitle made for a different cut) get their
/// own timing for the lines nearest them. Where the Apple player has read the file's own subtitle track, its
/// lines stand in for the sound.
@MainActor
final class SubtitleSync {
    enum Status: Equatable, Sendable {
        /// Listening, with no timing yet.
        case listening
        /// Lined up where the viewer is: lines show `shift` seconds later than the file had them at the start
        /// (negative: earlier); `speed` says why their speed changed (nil at the same speed); `parts` is how many
        /// timings the subtitle is split into (more than one: made for a different cut).
        case synced(shift: Double, speed: String?, via: SubtitleAligner.Window.Kind, parts: Int)
        /// Listened where the viewer is, and nothing matched clearly: the lines play as downloaded.
        case unsure
    }

    /// Seconds of each stretch listened to.
    static let windowSeconds = 60.0
    /// A pair is heard where the viewer is when they're this far from every pair so far…
    private static let verifySeconds = 300.0
    /// …or this far, where the subtitle is split into parts or a minute heard nearby fitted nothing.
    private static let verifyCutSeconds = 120.0
    private static let maxPairs = 16
    /// Largest offset looked for, either way.
    private static let maxShift = 300.0
    /// A stretch of the file's own subtitle track needs this many lines to stand in for its sound.
    private static let minTrackLines = 6

    let levels = SpeechLevels()
    private(set) var status: Status = .listening
    private(set) var anchors: [SubtitleAligner.Anchor] = []
    private let cues: [SubtitleAligner.Span]
    private let videoFps: () -> Double?
    private let ownLines: (() -> [SubtitleCue])?
    private let onChange: ([SubtitleAligner.Anchor], Status) -> Void
    private let name: String
    /// Pairs of window starts planned where the viewer was, and the windows heard.
    private var pairs: [[Double]] = []
    private var heard: [Double: SubtitleAligner.Window] = [:]
    /// Windows with enough lines to say anything (the rest are music or quiet), from the last alignment.
    private var voting: Set<Double> = []
    private var analysing = false
    private var again = false
    private var stopped = false
    private var playhead = 0.0
    private var duration = 0.0
    /// Minutes added after a pair that didn't settle the timing (see `extendIfUndecided`).
    private var extraMinutes = 0
    private static let maxExtraMinutes = 4

    /// `ownLines`: lines of the file's own (full, English) subtitle track read so far, when there is one.
    init(cues: [SubtitleCue], name: String, videoFps: @escaping () -> Double?, ownLines: (() -> [SubtitleCue])?,
         onChange: @escaping ([SubtitleAligner.Anchor], Status) -> Void) {
        self.cues = cues.map { SubtitleAligner.Span(start: $0.start, end: $0.end) }
        self.name = name
        self.videoFps = videoFps
        self.ownLines = ownLines
        self.onChange = onChange
    }

    /// The pair being heard where the viewer is, if any.
    private var current: [Double]? {
        let spacing = spacing(at: playhead)
        return pairs.first { abs($0[0] - playhead) < spacing }
    }

    /// Whether the pair where the viewer is still has minutes to hear (the sound reader can rest otherwise).
    var needsSound: Bool { !stopped && (current?.contains { heard[$0] == nil } ?? false) }

    /// The end (seconds) of the last minute still to be heard where the viewer is, or nil when nothing is. The sound
    /// reader reads this far ahead while it listens, and the player works out how long syncing will take from it.
    var listeningUntil: Double? {
        guard !stopped else { return nil }
        return current?.filter { heard[$0] == nil }.max().map { $0 + Self.windowSeconds }
    }

    /// No more listening will be planned.
    var isFinished: Bool { stopped || (pairs.count >= Self.maxPairs && !needsSound) }

    func stop() { stopped = true }

    /// Called every couple of seconds with where playback is.
    func tick(playhead: Double, duration: Double) {
        guard !stopped, cues.count >= 5, playhead.isFinite, duration > 2 * Self.windowSeconds else { return }
        self.playhead = playhead
        self.duration = duration
        plan(playhead: playhead, duration: duration)
        let listening = current?.filter { heard[$0] == nil } ?? []
        levels.wanted = listening.map { ($0, $0 + Self.windowSeconds) }
        var added = false
        for start in listening {
            guard let window = window(at: start) else { continue }
            heard[start] = window
            added = true
            RemuxLog.shared.add(String(format: "caption timing: heard %.0f–%.0f s (%@) for %@", start, start + Self.windowSeconds, window.kind.rawValue, name))
        }
        levels.prune()
        if added { analyse() } else { report() }
    }

    /// How far apart pairs are heard around `at`: closer together where the subtitle is split into parts, or
    /// where a minute heard nearby has lines no timing explains (maybe a cut, which needs a third minute).
    private func spacing(at: Double) -> Double {
        if anchors.count > 1 { return Self.verifyCutSeconds }
        let complete = pairs.filter { $0.allSatisfy { heard[$0] != nil } }
        guard let nearest = complete.min(by: { abs($0[0] - at) < abs($1[0] - at) }), abs(nearest[0] - at) < Self.verifySeconds else {
            return Self.verifySeconds
        }
        let explained = Set(anchors.flatMap(\.windows))
        return nearest.contains { voting.contains($0) && !explained.contains($0) } ? Self.verifyCutSeconds : Self.verifySeconds
    }

    /// A pair from where the viewer is, unless one is near already.
    private func plan(playhead: Double, duration: Double) {
        guard pairs.count < Self.maxPairs, current == nil else { return }
        let first = min(max(0, playhead.rounded(.down)), (duration - 2 * Self.windowSeconds).rounded(.down))
        pairs.append([first, first + Self.windowSeconds])
    }

    /// The stretch from `start`, once all of it has been heard.
    private func window(at start: Double) -> SubtitleAligner.Window? {
        let end = start + Self.windowSeconds
        guard let levels = levels.levels(from: start, length: Self.windowSeconds) else { return nil }
        // Where the file's own lines were read for this stretch, they say when people talk more exactly.
        if let own = ownLines?().filter({ $0.end > start && $0.start < end }), own.count >= Self.minTrackLines {
            let spans = own.map { SubtitleAligner.Span(start: $0.start, end: $0.end) }
            return SubtitleAligner.Window(start: start, values: SubtitleAligner.lineActivity(spans, start: start, seconds: Self.windowSeconds),
                                          kind: .subtitles)
        }
        return SubtitleAligner.Window(start: start, values: SubtitleAligner.activity(levels: levels), kind: .speech)
    }

    private func analyse() {
        guard !analysing else { again = true; return }
        guard heard.count >= 2 else { report(); return }
        analysing = true
        let windows = heard.values.sorted { $0.start < $1.start }
        let cues = cues
        let fps = videoFps()
        let maxShift = Self.maxShift
        Task.detached(priority: .utility) { [weak self] in
            let found = SubtitleAligner.anchors(windows, cues: cues, maxShift: maxShift, videoFps: fps)
            await self?.finish(found, windows: windows)
        }
    }

    private func finish(_ found: (global: SubtitleAligner.Alignment?, anchors: [SubtitleAligner.Anchor]), windows: [SubtitleAligner.Window]) {
        analysing = false
        guard !stopped else { return }
        let detail = found.global.map {
            String(format: "scale %.6f, offset %.3f s (%@), confidence %.1f, margin %.2f, %d of %d minutes agree",
                   $0.scale, $0.offset, $0.label, $0.confidence, $0.margin, $0.agree, $0.windowOffsets.count)
        } ?? "nothing to compare"
        let parts = found.anchors.map { String(format: "%.3f s%@", $0.offset, $0.local ? " (part)" : "") }.joined(separator: ", ")
        RemuxLog.shared.add("caption timing for \(name) over \(windows.count) minutes: \(detail); timings: \(parts.isEmpty ? "none" : parts)")
        anchors = found.anchors
        voting = Set(found.global?.windowStarts ?? [])
        extendIfUndecided()
        report(force: true)
        if again { again = false; analyse() }
    }

    /// Every minute of the pair where the viewer is was heard, and no timing came of it (usually a minute with too few
    /// lines to vote: music, action, quiet). The next minute is heard straight away, rather than after two more minutes
    /// of playback: it's what plays next, so nothing more is downloaded in all. Up to `maxExtraMinutes` per title; the
    /// timing still needs two minutes that agree.
    private func extendIfUndecided() {
        guard anchors.isEmpty, extraMinutes < Self.maxExtraMinutes, let pair = current,
              pair.allSatisfy({ heard[$0] != nil }), let index = pairs.firstIndex(of: pair), let last = pair.max() else { return }
        let next = last + Self.windowSeconds
        guard next + Self.windowSeconds <= duration else { return }
        pairs[index].append(next)
        extraMinutes += 1
        RemuxLog.shared.add(String(format: "caption timing: not settled yet for %@; hearing %.0f–%.0f s next", name, next, next + Self.windowSeconds))
    }

    /// Works out the status where the viewer is, and tells the player when it or the timings changed.
    private func report(force: Bool = false) {
        let new: Status
        if let a = nearestAnchor(to: playhead) {
            let via: SubtitleAligner.Window.Kind = a.windows.allSatisfy { heard[$0]?.kind == .subtitles } ? .subtitles : .speech
            new = .synced(shift: -a.offset / a.scale, speed: a.scale == 1 ? nil : a.label, via: via, parts: anchors.count)
        } else {
            new = analysing || needsSound || heard.isEmpty ? .listening : .unsure
        }
        guard force || new != status else { return }
        status = new
        onChange(anchors, status)
    }

    /// The timing in effect at video time `at`: the one whose windows are nearest.
    private func nearestAnchor(to at: Double) -> SubtitleAligner.Anchor? {
        var best: SubtitleAligner.Anchor?, distance = Double.infinity
        for a in anchors {
            for w in a.windows {
                let d = at < w ? w - at : at > w + Self.windowSeconds ? at - w - Self.windowSeconds : 0
                if d < distance { best = a; distance = d }
            }
        }
        return best
    }

    /// A Torrentio file the Apple player plays, repackaged on this phone (set by the view model): the sound
    /// reader listens to the local stream.
    struct Source {
        /// The picture's frame rate, when the file says.
        let fps: Double?
        /// The file's own (full, English) subtitle lines read so far, when it has such a track.
        let ownLines: (() -> [SubtitleCue])?
        /// How far past the playhead (seconds) the converter can hold what the sound reader reads early
        /// (`RemuxSession.holdableSeconds`); nil until it knows.
        var holdAhead: (() -> Double?)? = nil
    }

    /// `cues`, each moved to the playing file's time by its timing (as they are without one).
    static func retimed(_ cues: [SubtitleCue], by anchors: [SubtitleAligner.Anchor]) -> [SubtitleCue] {
        guard !anchors.isEmpty else { return cues }
        return cues.compactMap { cue in
            guard let a = SubtitleAligner.anchor(for: cue.start, in: anchors, length: windowSeconds) else { return cue }
            let start = a.videoTime(cue.start), end = a.videoTime(cue.end)
            return end > 0 ? SubtitleCue(start: max(0, start), end: end, text: cue.text) : nil
        }
    }
}
