import Foundation

/// A segment to look for in an episode, with the fingerprint it was recorded with.
struct SegmentTarget {
    let segment: RecordedSegment
    let print: SegmentPrint
}

/// The matchers for the segments being looked for, fed picture samples and sound codes by whoever reads the
/// episode: the live tap on Apple's player (main actor), or `SegmentScanner` (its own task, off the main
/// thread). Safe to use from several threads; matches are handed to the handler set with `onFound`, which
/// is called outside the bank's locks.
final class SegmentMatchBank: @unchecked Sendable {
    /// Guards the matchers.
    private let lock = NSLock()
    private var visual: [UUID: VisualMatcher] = [:]
    /// One matcher per speed in `SegmentSpeeds`.
    private var audio: [UUID: [AudioMatcher]] = [:]
    private let names: [UUID: String]

    /// Guards what other threads read while a feed is running: what's still searched, and what for.
    private let stateLock = NSLock()
    private var pending: Set<UUID>
    private var usesPicture: Bool
    private var usesSound: Bool
    private var handler: (@Sendable (UUID, Double, Double) -> Void)?

    /// `pictureAvailable` / `soundAvailable`: what the reader can supply. A segment is looked for by whatever
    /// its detection method asks for and is available; with neither, it isn't looked for at all.
    init?(targets: [SegmentTarget], pictureAvailable: Bool, soundAvailable: Bool) {
        var visualMatchers: [UUID: VisualMatcher] = [:]
        var audioMatchers: [UUID: [AudioMatcher]] = [:]
        var found: Set<UUID> = []
        var names: [UUID: String] = [:]
        for target in targets {
            guard let method = target.segment.effectiveDetection else { continue }
            let confidence = target.segment.matchConfidence
            var usable = false
            if method.usesVisual, pictureAvailable, let matcher = VisualMatcher(print: target.print, confidence: confidence) {
                visualMatchers[target.segment.id] = matcher
                usable = true
            }
            if method.usesAudio, soundAvailable {
                let matchers = SegmentSpeeds.all.compactMap { AudioMatcher(print: target.print, confidence: confidence, speed: $0) }
                if !matchers.isEmpty {
                    audioMatchers[target.segment.id] = matchers
                    usable = true
                }
            }
            if usable {
                found.insert(target.segment.id)
                names[target.segment.id] = target.segment.buttonTitle
            }
        }
        guard !found.isEmpty else { return nil }
        visual = visualMatchers
        audio = audioMatchers
        self.names = names
        pending = found
        usesPicture = !visualMatchers.isEmpty
        usesSound = !audioMatchers.isEmpty
    }

    /// Called with (segment, start in this video, speed: its length here is the recorded length × speed).
    func onFound(_ handler: @escaping @Sendable (UUID, Double, Double) -> Void) {
        stateLock.lock()
        self.handler = handler
        stateLock.unlock()
    }

    /// Segments still being looked for.
    var searching: Set<UUID> {
        stateLock.lock()
        defer { stateLock.unlock() }
        return pending
    }

    /// Whether any segment still looked for needs the picture / the sound (so a reader knows what to read).
    var wantsPicture: Bool {
        stateLock.lock()
        defer { stateLock.unlock() }
        return usesPicture
    }

    var wantsSound: Bool {
        stateLock.lock()
        defer { stateLock.unlock() }
        return usesSound
    }

    /// What was seen so far doesn't continue into what comes next (a seek, or the next stretch read).
    func beginNewStretch() {
        lock.lock()
        defer { lock.unlock() }
        for id in visual.keys { visual[id]?.reset() }
        for id in audio.keys {
            guard var list = audio[id] else { continue }
            for index in list.indices { list[index].reset() }
            audio[id] = list
        }
    }

    func feed(_ sample: VisualSample) {
        var results: [(UUID, Double, Double)] = []
        lock.lock()
        for id in Array(visual.keys) {
            guard var matcher = visual[id] else { continue }
            let found = matcher.add(sample)
            visual[id] = matcher
            if let found, let result = resolveLocked(id, start: found, speed: matcher.speed) { results.append(result) }
        }
        lock.unlock()
        deliver(results)
    }

    /// Codes made at `SegmentSpeeds.all[speedIndex]`.
    func feed(_ codes: [AudioCode], speedIndex: Int) {
        guard SegmentSpeeds.all.indices.contains(speedIndex) else { return }
        let speed = SegmentSpeeds.all[speedIndex]
        var results: [(UUID, Double, Double)] = []
        lock.lock()
        for id in Array(audio.keys) {
            guard var list = audio[id], let index = list.firstIndex(where: { $0.speed == speed }) else { continue }
            let found = list[index].add(codes)
            audio[id] = list
            if let found, let result = resolveLocked(id, start: found, speed: speed) { results.append(result) }
        }
        lock.unlock()
        deliver(results)
    }

    func stop() {
        lock.lock()
        visual.removeAll()
        audio.removeAll()
        lock.unlock()
        stateLock.lock()
        pending.removeAll()
        usesPicture = false
        usesSound = false
        handler = nil
        stateLock.unlock()
    }

    /// "Skip Opening: not found yet, picture 19 bits off (a match needs ≤ 10), sound 41 % wrong (needs ≤ 30 %)",
    /// one line for each segment still searched, so a miss can be explained.
    func notFoundLines() -> [String] {
        let open = searching
        lock.lock()
        defer { lock.unlock() }
        return open.sorted { $0.uuidString < $1.uuidString }.map { id in
            var parts: [String] = []
            if let matcher = visual[id], matcher.closest != Int.max {
                parts.append("picture \(matcher.closest) bits off (a match needs ≤ \(matcher.maxDistance))")
            }
            if let list = audio[id], let first = list.first {
                let best = list.map(\.closest).min() ?? 1
                if best < 1 { parts.append("sound \(Int((best * 100).rounded())) % wrong (needs ≤ \(Int((first.threshold * 100).rounded())) %)") }
            }
            return "\(names[id] ?? "segment"): not found yet, " + (parts.isEmpty ? "nothing comparable seen yet" : parts.joined(separator: ", "))
        }
    }

    /// Called with `lock` held. Nil when the segment was already found.
    private func resolveLocked(_ id: UUID, start: Double, speed: Double) -> (UUID, Double, Double)? {
        stateLock.lock()
        let first = pending.remove(id) != nil
        stateLock.unlock()
        guard first else { return nil }
        if speed != 1 {
            RemuxLog.shared.add("\(names[id] ?? "segment"): found at \(Int(start)) s, playing \(speed > 1 ? "slower" : "faster") than the recording (PAL)")
        }
        visual[id] = nil
        audio[id] = nil
        stateLock.lock()
        usesPicture = !visual.isEmpty
        usesSound = !audio.isEmpty
        stateLock.unlock()
        return (id, start, speed)
    }

    private func deliver(_ results: [(UUID, Double, Double)]) {
        guard !results.isEmpty else { return }
        stateLock.lock()
        let handler = self.handler
        stateLock.unlock()
        for (id, start, speed) in results { handler?(id, start, speed) }
    }
}
