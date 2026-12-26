import Foundation

/// Automatic timing for a third-party subtitle (SubDL, OpenSubtitles) on a Torrentio file: finds the offset and
/// speed (`SubtitleAligner`) that line its lines up with the playing file, as the viewer watches.
///
/// It listens only to the Apple player's local stream (the file repackaged on this phone, read through
/// `HLSAudioFeed`), so nothing is downloaded twice; files mpv plays aren't lined up. That means it hears the file
/// as it plays: the two minutes from where the viewer turned the track on give the offset, and later minutes, a
/// few minutes apart, show whether the subtitle runs at another speed (made for another frame rate) and correct
/// both together.
/// Where the Apple player has read the file's own subtitle track there, its lines stand in for the sound.
@MainActor
final class SubtitleSync {
    enum Status: Equatable, Sendable {
        /// Listening to the first minutes.
        case listening
        /// Lined up: lines show `shift` seconds later than the file had them at the start (negative: earlier),
        /// and `speed` says why their speed changed (nil at the same speed).
        case synced(shift: Double, speed: String?, via: SubtitleAligner.Window.Kind)
        /// Listened, but nothing matched clearly: the lines play as downloaded.
        case unsure
    }

    /// Seconds of each stretch listened to.
    static let windowSeconds = 60.0
    /// Later stretches start this long after the previous one.
    private static let spacing = 180.0
    private static let maxWindows = 8
    /// Largest offset looked for, either way.
    private static let maxShift = 300.0
    /// A stretch of the file's own subtitle track needs this many lines to stand in for its sound.
    private static let minTrackLines = 6

    let levels = SpeechLevels()
    private(set) var status: Status = .listening
    private(set) var alignment: SubtitleAligner.Alignment?
    private let cues: [SubtitleAligner.Span]
    private let videoFps: () -> Double?
    private let ownLines: (() -> [SubtitleCue])?
    private let onChange: (SubtitleAligner.Alignment?, Status) -> Void
    private let name: String
    /// Stretches planned (start times), and the ones heard, in the order heard.
    private var planned: [Double] = []
    private var heard: [SubtitleAligner.Window] = []
    private var abandoned: Set<Double> = []
    private var analysing = false
    private var stopped = false

    /// `ownLines`: lines of the file's own (full, English) subtitle track read so far, when there is one.
    init(cues: [SubtitleCue], name: String, videoFps: @escaping () -> Double?, ownLines: (() -> [SubtitleCue])?,
         onChange: @escaping (SubtitleAligner.Alignment?, Status) -> Void) {
        self.cues = cues.map { SubtitleAligner.Span(start: $0.start, end: $0.end) }
        self.name = name
        self.videoFps = videoFps
        self.ownLines = ownLines
        self.onChange = onChange
    }

    /// Whether a planned stretch is still waiting for its sound (sources can rest otherwise).
    var needsSound: Bool { !stopped && planned.contains { !isHeard($0) && !abandoned.contains($0) } }

    /// No more listening is planned: everything that will be heard has been.
    var isFinished: Bool { stopped || (planned.count >= Self.maxWindows && !needsSound) }

    func stop() { stopped = true }

    /// Called every couple of seconds with where playback is.
    func tick(playhead: Double, duration: Double) {
        guard !stopped, cues.count >= 5, playhead.isFinite, duration > Self.windowSeconds else { return }
        plan(playhead: playhead, duration: duration)
        levels.wanted = planned.filter { !isHeard($0) && !abandoned.contains($0) }.map { ($0, $0 + Self.windowSeconds) }
        var added = false
        for start in planned where !isHeard(start) && !abandoned.contains(start) {
            if let window = window(at: start) {
                heard.append(window)
                added = true
                RemuxLog.shared.add(String(format: "caption timing: heard %.0f–%.0f s (%@) for %@", start, start + Self.windowSeconds, window.kind.rawValue, name))
            } else if playhead > start + Self.windowSeconds + 30 {
                // The viewer moved on (or skipped) before it was all heard.
                abandoned.insert(start)
            }
        }
        levels.prune()
        if added { analyse() }
    }

    private func isHeard(_ start: Double) -> Bool { heard.contains { $0.start == start } }

    /// Plans the stretches to listen to: the two minutes from where the viewer first is, then one every few
    /// minutes from wherever they are then.
    private func plan(playhead: Double, duration: Double) {
        guard planned.count < Self.maxWindows else { return }
        let start = min(max(0, playhead.rounded(.down)), (duration - Self.windowSeconds).rounded(.down))
        if planned.isEmpty {
            planned = [start]
            if start + 2 * Self.windowSeconds <= duration { planned.append(start + Self.windowSeconds) }
            return
        }
        // Wait for what's planned before planning more, and keep stretches apart.
        guard !needsSound, planned.allSatisfy({ abs($0 - start) >= Self.spacing }) else { return }
        planned.append(start)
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
        guard !analysing, heard.count >= 2 else { return }
        analysing = true
        let windows = heard
        let cues = cues
        let fps = videoFps()
        // Minutes side by side show the offset; the speed needs minutes far apart.
        let span = (windows.map(\.start).max() ?? 0) - (windows.map(\.start).min() ?? 0)
        let ratios = span < Self.spacing ? [SubtitleAligner.ratios[0]] : SubtitleAligner.ratios
        let maxShift = Self.maxShift
        Task.detached(priority: .utility) { [weak self] in
            let found = SubtitleAligner.align(windows, cues: cues, maxShift: maxShift, ratios: ratios, videoFps: fps)
            await self?.finish(found, windows: windows)
        }
    }

    private func finish(_ found: SubtitleAligner.Alignment?, windows: [SubtitleAligner.Window]) {
        analysing = false
        guard !stopped else { return }
        let detail = found.map {
            String(format: "scale %.6f, offset %.3f s (%@), confidence %.1f, margin %.2f, %d of %d minutes agree",
                   $0.scale, $0.offset, $0.label, $0.confidence, $0.margin, $0.agree, $0.windowOffsets.count)
        } ?? "nothing to compare"
        RemuxLog.shared.add("caption timing for \(name) over \(windows.count) minutes: \(detail)\(found?.isAcceptable == true ? " (used)" : "")")
        if let found, found.isAcceptable {
            alignment = found
            let via: SubtitleAligner.Window.Kind = windows.allSatisfy { $0.kind == .subtitles } ? .subtitles : .speech
            status = .synced(shift: -found.offset / found.scale, speed: found.scale == 1 ? nil : found.label, via: via)
        } else if alignment == nil, isFinished || heard.count >= 4 {
            status = .unsure
        }
        onChange(alignment, status)
        // More was heard while this ran.
        if heard.count > windows.count { analyse() }
    }

    /// A Torrentio file the Apple player plays, repackaged on this phone (set by the view model): the sound
    /// reader listens to the local stream.
    struct Source {
        /// The picture's frame rate, when the file says.
        let fps: Double?
        /// The file's own (full, English) subtitle lines read so far, when it has such a track.
        let ownLines: (() -> [SubtitleCue])?
    }

    /// `cues` moved to the playing file's time by `alignment`.
    static func retimed(_ cues: [SubtitleCue], by alignment: SubtitleAligner.Alignment?) -> [SubtitleCue] {
        guard let alignment else { return cues }
        return cues.compactMap { cue in
            let start = alignment.videoTime(cue.start), end = alignment.videoTime(cue.end)
            return end > 0 ? SubtitleCue(start: max(0, start), end: end, text: cue.text) : nil
        }
    }
}
