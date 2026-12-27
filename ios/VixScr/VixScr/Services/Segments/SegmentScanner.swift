import Foundation
import Network

/// Finds the viewer's recorded segments in an episode by reading the stream itself, a chunk at a time,
/// nearest to where each segment was recorded first (openings and recaps sit in about the same place every
/// episode). Nothing here depends on the player on screen, so it works for files mpv plays. An actor, so the
/// fingerprinting and matching run off the main thread.
/// iOS counterpart of `useRecordedSegments.ts` on the desktop.
actor SegmentScanner {
    /// Seconds read per chunk, and how far before it a chunk starts so a segment on the edge still matches.
    private static let chunk = 120.0
    private static let lead = 20.0
    /// Seconds read per request.
    private static let step = 30.0
    private static let maxFailures = 3

    private let bank: SegmentMatchBank
    private let reader: HLSStreamReader
    private let duration: Double
    private let hints: [Double]

    /// `hints`: where each looked-for segment was recorded (its middle, in seconds).
    init(bank: SegmentMatchBank, reader: HLSStreamReader, duration: Double, hints: [Double]) {
        self.bank = bank
        self.reader = reader
        self.duration = duration
        self.hints = hints
    }

    /// Reads chunk after chunk until everything is found, the episode is covered, or the task is cancelled.
    func run() async {
        guard duration > 0 else { return }
        let count = max(1, Int((duration / Self.chunk).rounded(.up)))
        func distance(_ index: Int) -> Double {
            let middle = (Double(index) + 0.5) * Self.chunk
            return hints.map { abs(middle - $0) }.min() ?? Double(index)
        }
        let order = (0..<count).sorted { (distance($0), $0) < (distance($1), $1) }
        var failures = 0
        var readSeconds = 0.0
        for index in order {
            if Task.isCancelled || bank.searching.isEmpty { break }
            let from = max(0, Double(index) * Self.chunk - Self.lead)
            let to = min(duration, Double(index + 1) * Self.chunk)
            guard to - from >= 2 else { continue }
            do {
                try await scan(from: from, to: to)
                readSeconds += to - from
                failures = 0
            } catch {
                if Task.isCancelled { break }
                failures += 1
                RemuxLog.shared.add("segments: couldn’t read \(Int(from))–\(Int(to)) s (\(error.localizedDescription))")
                if failures >= Self.maxFailures {
                    RemuxLog.shared.add("segments: giving up on this episode")
                    return
                }
            }
            try? await Task.sleep(for: .milliseconds(600))
        }
        guard !Task.isCancelled else { return }
        RemuxLog.shared.add("segments: searched \(Int(readSeconds)) s of this episode, \(bank.searching.count) not found")
        for line in bank.notFoundLines() { RemuxLog.shared.add(line) }
    }

    /// One chunk: sound first (its reach tells where the picture read should end), then picture.
    private func scan(from: Double, to: Double) async throws {
        // A new stretch of the episode: nothing carries over from the last one.
        bank.beginNewStretch()
        let fingerprinters = SegmentSpeeds.all.map { _ in AudioFingerprinter() }
        var cursor = from
        while cursor < to, !Task.isCancelled, !bank.searching.isEmpty {
            var reach = min(to, cursor + Self.step)
            if bank.wantsSound {
                let chunks = try await reader.audio(from: cursor, to: reach)
                for piece in chunks {
                    for (index, speed) in SegmentSpeeds.all.enumerated() {
                        // Claiming a rate `speed` times the real one resamples the sound to the recording's speed.
                        let codes = fingerprinters[index].append(piece.samples, startTime: piece.start / speed,
                                                                 inputRate: piece.rate * speed)
                        if !codes.isEmpty { bank.feed(codes, speedIndex: index) }
                    }
                }
                if let end = chunks.last?.playlistEnd, end > reach { reach = end }
            }
            if bank.wantsPicture, !bank.searching.isEmpty {
                let samples = try await reader.visualSamples(from: cursor, to: reach)
                for sample in samples where sample.time >= cursor - 0.01 { bank.feed(sample) }
            }
            // Always move on, even past a stretch with nothing in it.
            cursor = max(reach, cursor + 1)
            await Task.yield()
        }
    }
}

/// Settings › Real-Debrid (or Vela Tunnel) Playback › Find Recorded Segments: whether files mpv plays are read a second time to find segments.
enum SegmentScanSetting: String {
    case wifiOnly = "wifi"
    case always
    case off

    static let key = "vela_mpv_segment_scan"

    static var current: SegmentScanSetting {
        SegmentScanSetting(rawValue: UserDefaults.standard.string(forKey: key) ?? "") ?? .wifiOnly
    }
}

/// Whether the phone is on a connection that costs the viewer (mobile data, or a hotspot).
enum NetworkCost {
    private final class Once: @unchecked Sendable {
        private let lock = NSLock()
        private var taken = false
        func take() -> Bool {
            lock.lock()
            defer { lock.unlock() }
            if taken { return false }
            taken = true
            return true
        }
    }

    static func isExpensive() async -> Bool {
        await withCheckedContinuation { (continuation: CheckedContinuation<Bool, Never>) in
            let monitor = NWPathMonitor()
            let once = Once()
            monitor.pathUpdateHandler = { path in
                monitor.cancel()
                if once.take() { continuation.resume(returning: path.isExpensive || path.isConstrained) }
            }
            monitor.start(queue: DispatchQueue(label: "vela.netcost"))
        }
    }
}
