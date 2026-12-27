import Foundation

/// The playing episode's sound, decoded by Vela from the stream's own
/// segments (`HLSStreamReader`), kept up to `lookahead` seconds ahead of the
/// playhead. On-device captions and sound-based segment detection both
/// listen to it. Because it runs ahead, both are ready before the moment
/// they're needed.
@MainActor
final class HLSAudioFeed {
    enum State: Equatable {
        case starting
        case running
        case failed(String)
    }

    private(set) var state: State = .starting
    /// Long enough that captions are always transcribed before they play.
    var lookahead: Double = 45
    /// While caption timing listens: decode up to here (playlist seconds) even past `lookahead`, so the minutes it needs
    /// are heard without waiting for playback to get near them. Set by the player, already limited to what the
    /// converter can hold, so nothing read early is thrown away and downloaded again. Nil: `lookahead` only.
    var reachUntil: Double?
    /// Playlist time decoded up to, while running.
    var decodedUntil: Double? { cursor }
    /// Seconds of sound decoded per second, lately (how fast it gets through what's ahead).
    private(set) var decodeRate: Double?
    /// The furthest this run has been allowed to go: lowering `reachUntil` mustn't make what's already decoded look
    /// like a jump and start again at the playhead.
    private var furthest: Double = 0

    private let reader: HLSStreamReader
    private let playbackTime: () -> Double
    private var listeners: [UUID: (AudioChunk) -> Void] = [:]
    private var task: Task<Void, Never>?
    /// Playlist time decoded up to.
    private var cursor: Double?
    /// Where the current unbroken stretch of decoding began.
    private var runStart: Double?
    private var generation = 0
    private var onState: [UUID: (State) -> Void] = [:]

    init(reader: HLSStreamReader, playbackTime: @escaping () -> Double) {
        self.reader = reader
        self.playbackTime = playbackTime
    }

    /// Starts listening. Audio already passed isn't replayed; a listener
    /// joining late gets everything from the playhead on.
    @discardableResult
    func listen(_ handler: @escaping (AudioChunk) -> Void, state: ((State) -> Void)? = nil) -> UUID {
        let id = UUID()
        listeners[id] = handler
        if let state {
            onState[id] = state
            state(self.state)
        }
        // A new listener wants audio from now, not from where others are.
        restart()
        return id
    }

    func stopListening(_ id: UUID) {
        listeners[id] = nil
        onState[id] = nil
        if listeners.isEmpty { stop() }
    }

    /// The playhead jumped: start decoding from there.
    /// The playhead jumped. Decoding carries on from where it is when that
    /// still covers the new position (a short skip back or forward), and
    /// starts again at the playhead otherwise.
    func noteSeek() {
        guard !listeners.isEmpty else { return }
        task?.cancel()
        generation += 1
        let generation = generation
        task = Task { @MainActor [weak self] in
            await self?.run(generation)
        }
    }

    func stop() {
        task?.cancel()
        task = nil
        generation += 1
        cursor = nil
        runStart = nil
        furthest = 0
    }

    private func restart() {
        stop()
        guard !listeners.isEmpty else { return }
        let generation = generation
        task = Task { @MainActor [weak self] in
            await self?.run(generation)
        }
    }

    private func setState(_ new: State) {
        guard new != state else { return }
        state = new
        for handler in onState.values { handler(new) }
    }

    private func run(_ generation: Int) async {
        var failures = 0
        while !Task.isCancelled, generation == self.generation {
            let now = playbackTime()
            let ahead = max(now + lookahead, reachUntil ?? 0)
            do {
                // Start over at the playhead when it left the stretch being
                // decoded: ahead of it, too far behind, or before it began.
                if cursor == nil || cursor! < now - 2 || cursor! > max(ahead, furthest) + 30 || now < (runStart ?? 0) - 0.5 {
                    cursor = try await reader.audioSegmentStart(at: max(0, now - 0.5))
                    runStart = cursor
                    furthest = 0
                }
                furthest = max(furthest, ahead)
                guard generation == self.generation, let from = cursor else { return }
                if from >= ahead {
                    try? await Task.sleep(for: .milliseconds(500))
                    continue
                }
                let duration = await reader.duration
                if duration > 0, from >= duration - 0.05 {
                    // The end of the episode: wait in case of a seek back.
                    try? await Task.sleep(for: .seconds(1))
                    continue
                }
                // Just after a jump, a short first piece so captions start sooner.
                let span: Double = from - now < 6 ? 5 : 12
                let began = Date()
                let chunks = try await reader.audio(from: from, to: from + span)
                guard !Task.isCancelled, generation == self.generation else { return }
                let took = Date().timeIntervalSince(began)
                if took > 0.05 { decodeRate = decodeRate.map { $0 * 0.6 + span / took * 0.4 } ?? span / took }
                failures = 0
                setState(.running)
                for chunk in chunks {
                    for listener in listeners.values { listener(chunk) }
                }
                // Always move on, even past a piece with no sound in it.
                if let reach = chunks.last?.playlistEnd, reach > from {
                    cursor = reach
                } else {
                    cursor = try await reader.audioSegmentsEnd(from: from, to: from + span)
                }
            } catch {
                guard !Task.isCancelled, generation == self.generation else { return }
                if case HLSStreamReader.Failure.unsupported = error {
                    setState(.failed(error.localizedDescription))
                    return
                }
                // Network trouble: keep trying, backing off to 10 seconds.
                failures += 1
                if failures >= 3 { setState(.failed(error.localizedDescription)) }
                try? await Task.sleep(for: .seconds(min(10, Double(failures) * 2)))
            }
        }
    }
}
