import AVFoundation
import CoreMedia
import Foundation
import QuartzCore

/// Fingerprints what's playing, without changing playback:
///   - picture: an `AVPlayerItemVideoOutput` sampled four times a second;
///   - sound: the stream's own audio, decoded by Vela (`HLSAudioFeed`),
///     which runs ahead of the playhead.
@MainActor
final class PlaybackFeatureTap {
    var onVisual: ((VisualSample) -> Void)?
    /// Codes at one of `speeds` (its index), timed in the recording's seconds at that speed.
    var onAudio: ((Int, [AudioCode]) -> Void)?

    /// Sound is read from the stream itself, on every iOS version.
    static var canReadAudio: Bool { true }

    private weak var item: AVPlayerItem?
    private let wantsVisual: Bool
    private let audioFeed: HLSAudioFeed?
    private var videoOutput: AVPlayerItemVideoOutput?
    private var videoTask: Task<Void, Never>?
    private var audioListener: UUID?
    /// Where the picture sits between any black bars in this item.
    private let area = PictureArea()
    /// The speeds the sound is fingerprinted at: 1, or all of `SegmentSpeeds` for detection.
    let speeds: [Double]
    /// One per speed: the same sound, resampled back to the recording's speed (which also undoes PAL's pitch).
    private let fingerprinters: [AudioFingerprinter]

    init(item: AVPlayerItem, visual: Bool, audioFeed: HLSAudioFeed?, speeds: [Double] = [1]) {
        self.item = item
        self.wantsVisual = visual
        self.audioFeed = audioFeed
        self.speeds = speeds
        fingerprinters = speeds.map { _ in AudioFingerprinter() }
    }

    func start() {
        guard let item else { return }
        if wantsVisual, videoOutput == nil {
            let output = AVPlayerItemVideoOutput(pixelBufferAttributes: [
                kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_420YpCbCr8BiPlanarFullRange
            ])
            item.add(output)
            videoOutput = output
            videoTask = Task { @MainActor [weak self] in
                while !Task.isCancelled {
                    try? await Task.sleep(for: .milliseconds(250))
                    guard let self, !Task.isCancelled else { return }
                    self.pollVideo()
                }
            }
        }
        if let audioFeed, audioListener == nil {
            audioListener = audioFeed.listen { [weak self] chunk in
                guard let self else { return }
                for (index, speed) in self.speeds.enumerated() {
                    // Claiming a rate `speed` times the real one resamples the sound to the recording's speed;
                    // its codes are then timed in the recording's seconds (real time ÷ speed).
                    let codes = self.fingerprinters[index].append(chunk.samples, startTime: chunk.start / speed,
                                                                  inputRate: chunk.rate * speed)
                    if !codes.isEmpty { self.onAudio?(index, codes) }
                }
            }
        }
    }

    func stop() {
        videoTask?.cancel()
        videoTask = nil
        if let videoOutput, let item { item.remove(videoOutput) }
        videoOutput = nil
        if let audioListener { audioFeed?.stopListening(audioListener) }
        audioListener = nil
    }

    /// The playhead jumped. The feed restarts itself; a new run of sound
    /// begins a new fingerprint run.
    func noteSeek() {
        for fingerprinter in fingerprinters { fingerprinter.reset() }
    }

    private func pollVideo() {
        guard let output = videoOutput else { return }
        let itemTime = output.itemTime(forHostTime: CACurrentMediaTime())
        guard itemTime.isValid, output.hasNewPixelBuffer(forItemTime: itemTime) else { return }
        var displayTime = CMTime.invalid
        guard let buffer = output.copyPixelBuffer(forItemTime: itemTime, itemTimeForDisplay: &displayTime) else { return }
        let time = displayTime.isValid ? displayTime.seconds : itemTime.seconds
        if let sample = FrameHasher.sample(buffer, time: time, area: area) { onVisual?(sample) }
    }
}

/// Live detection of the title's recorded segments in the playing item.
/// Sound is matched ahead of the playhead, so a segment found by sound is
/// usually known before it plays.
@MainActor
final class SegmentDetector {
    struct Target {
        let segment: RecordedSegment
        let print: SegmentPrint
    }

    private var visual: [UUID: VisualMatcher] = [:]
    /// One matcher per speed in `SegmentSpeeds`.
    private var audio: [UUID: [AudioMatcher]] = [:]
    private let tap: PlaybackFeatureTap?
    /// (segment, start in this video, speed: its length here is the recorded length × speed).
    private let onMatch: (UUID, Double, Double) -> Void
    private var names: [UUID: String] = [:]
    private var reportTask: Task<Void, Never>?
    /// Segments still being looked for.
    private(set) var searching: Set<UUID> = []
    /// Whether any segment is looked for by picture / by sound (so a scanner knows what to read).
    var wantsPicture: Bool { !visual.isEmpty }
    var wantsSound: Bool { !audio.isEmpty }

    /// Matches fed to it by hand (`feed`), not taken from a playing item: used by `SegmentScanner`, which
    /// reads the stream itself, so it works whatever player is on screen.
    convenience init?(targets: [Target], pictureAvailable: Bool, onMatch: @escaping (UUID, Double, Double) -> Void) {
        self.init(item: nil, targets: targets, audioFeed: nil, soundAvailable: true, pictureAvailable: pictureAvailable, onMatch: onMatch)
    }

    convenience init?(item: AVPlayerItem, targets: [Target], audioFeed: HLSAudioFeed?,
                      onMatch: @escaping (UUID, Double, Double) -> Void) {
        self.init(item: item, targets: targets, audioFeed: audioFeed, soundAvailable: audioFeed != nil,
                  pictureAvailable: true, onMatch: onMatch)
    }

    private init?(item: AVPlayerItem?, targets: [Target], audioFeed: HLSAudioFeed?, soundAvailable: Bool,
                  pictureAvailable: Bool, onMatch: @escaping (UUID, Double, Double) -> Void) {
        var visualMatchers: [UUID: VisualMatcher] = [:]
        var audioMatchers: [UUID: [AudioMatcher]] = [:]
        var pending: Set<UUID> = []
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
                pending.insert(target.segment.id)
                names[target.segment.id] = target.segment.buttonTitle
            }
        }
        guard !pending.isEmpty else { return nil }
        if let item {
            tap = PlaybackFeatureTap(item: item, visual: !visualMatchers.isEmpty,
                                     audioFeed: audioMatchers.isEmpty ? nil : audioFeed, speeds: SegmentSpeeds.all)
        } else {
            tap = nil
        }
        self.onMatch = onMatch
        visual = visualMatchers
        audio = audioMatchers
        searching = pending
        self.names = names
        tap?.onVisual = { [weak self] sample in self?.handle(sample) }
        tap?.onAudio = { [weak self] index, codes in self?.handle(codes, speedIndex: index) }
        tap?.start()
        // Every minute it's still looking, the Player log says how close it has come, so a miss can be explained.
        reportTask = Task { @MainActor [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(60))
                guard let self, !Task.isCancelled, !self.searching.isEmpty else { return }
                self.report()
            }
        }
    }

    /// The playhead jumped. (Not for a scanner, which reads the stream on its own: the viewer scrubbing the
    /// player doesn't change what it reads.)
    func noteSeek() {
        guard tap != nil else { return }
        beginNewStretch()
    }

    /// What was seen so far doesn't continue into what comes next.
    func beginNewStretch() {
        tap?.noteSeek()
        for id in visual.keys { visual[id]?.reset() }
        for id in audio.keys {
            guard var list = audio[id] else { continue }
            for index in list.indices { list[index].reset() }
            audio[id] = list
        }
    }

    func stop() {
        reportTask?.cancel()
        reportTask = nil
        tap?.stop()
        visual.removeAll()
        audio.removeAll()
        searching.removeAll()
    }

    /// "Skip Opening: not found yet, picture 19 bits off (a match needs ≤ 10), sound 41 % wrong (needs ≤ 30 %)".
    func report() {
        for id in searching {
            var parts: [String] = []
            if let matcher = visual[id], matcher.closest != Int.max {
                parts.append("picture \(matcher.closest) bits off (a match needs ≤ \(matcher.maxDistance))")
            }
            if let list = audio[id], let first = list.first {
                let best = list.map(\.closest).min() ?? 1
                if best < 1 { parts.append("sound \(Int((best * 100).rounded())) % wrong (needs ≤ \(Int((first.threshold * 100).rounded())) %)") }
            }
            RemuxLog.shared.add("\(names[id] ?? "segment"): not found yet, " + (parts.isEmpty ? "nothing comparable seen yet" : parts.joined(separator: ", ")))
        }
    }

    /// A picture sample read by the scanner (see `SegmentScanner`).
    func feed(_ sample: VisualSample) { handle(sample) }

    /// Sound codes read by the scanner, made at `SegmentSpeeds.all[speedIndex]`.
    func feed(_ codes: [AudioCode], speedIndex: Int) { handle(codes, speedIndex: speedIndex) }

    private func handle(_ sample: VisualSample) {
        for id in Array(visual.keys) {
            guard var matcher = visual[id] else { continue }
            let found = matcher.add(sample)
            visual[id] = matcher
            if let found { resolve(id, start: found, speed: matcher.speed) }
        }
    }

    private func handle(_ codes: [AudioCode], speedIndex: Int) {
        guard SegmentSpeeds.all.indices.contains(speedIndex) else { return }
        let speed = SegmentSpeeds.all[speedIndex]
        for id in Array(audio.keys) {
            guard var list = audio[id], let index = list.firstIndex(where: { $0.speed == speed }) else { continue }
            let found = list[index].add(codes)
            audio[id] = list
            if let found { resolve(id, start: found, speed: speed) }
        }
    }

    private func resolve(_ id: UUID, start: Double, speed: Double) {
        guard searching.remove(id) != nil else { return }
        if speed != 1 {
            RemuxLog.shared.add("\(names[id] ?? "segment"): found at \(Int(start)) s, playing \(speed > 1 ? "slower" : "faster") than the recording (PAL)")
        }
        visual[id] = nil
        audio[id] = nil
        onMatch(id, start, speed)
        if searching.isEmpty {
            reportTask?.cancel()
            tap?.stop()
        }
    }
}
