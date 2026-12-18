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
    typealias Target = SegmentTarget

    private let bank: SegmentMatchBank
    private let tap: PlaybackFeatureTap
    /// (segment, start in this video, speed: its length here is the recorded length × speed).
    private let onMatch: (UUID, Double, Double) -> Void
    private var reportTask: Task<Void, Never>?
    /// Segments still being looked for.
    var searching: Set<UUID> { bank.searching }

    init?(item: AVPlayerItem, targets: [Target], audioFeed: HLSAudioFeed?,
          onMatch: @escaping (UUID, Double, Double) -> Void) {
        guard let bank = SegmentMatchBank(targets: targets, pictureAvailable: true, soundAvailable: audioFeed != nil) else { return nil }
        self.bank = bank
        self.onMatch = onMatch
        tap = PlaybackFeatureTap(item: item, visual: bank.wantsPicture,
                                 audioFeed: bank.wantsSound ? audioFeed : nil, speeds: SegmentSpeeds.all)
        bank.onFound { [weak self] id, start, speed in
            Task { @MainActor [weak self] in self?.found(id, start: start, speed: speed) }
        }
        tap.onVisual = { [weak bank] sample in bank?.feed(sample) }
        tap.onAudio = { [weak bank] index, codes in bank?.feed(codes, speedIndex: index) }
        tap.start()
        // Every minute it's still looking, the Player log says how close it has come, so a miss can be explained.
        reportTask = Task { @MainActor [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(60))
                guard let self, !Task.isCancelled, !self.searching.isEmpty else { return }
                self.report()
            }
        }
    }

    /// The playhead jumped: what was seen so far doesn't continue.
    func noteSeek() {
        tap.noteSeek()
        bank.beginNewStretch()
    }

    func stop() {
        reportTask?.cancel()
        reportTask = nil
        tap.stop()
        bank.stop()
    }

    /// "Skip Opening: not found yet, picture 19 bits off (a match needs ≤ 10), sound 41 % wrong (needs ≤ 30 %)".
    func report() {
        for line in bank.notFoundLines() { RemuxLog.shared.add(line) }
    }

    private func found(_ id: UUID, start: Double, speed: Double) {
        onMatch(id, start, speed)
        if searching.isEmpty {
            reportTask?.cancel()
            tap.stop()
        }
    }
}
