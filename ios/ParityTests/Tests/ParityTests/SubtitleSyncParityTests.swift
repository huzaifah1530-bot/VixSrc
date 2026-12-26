import XCTest
@testable import Fingerprinting

/// Caption timing for third-party subtitles against the desktop app's (vectors.json, made by
/// desktop/scripts/parity-vectors.ts from desktop/src/main/subtitles/align.ts): the same sound gives the same
/// speech activity, and the same windows and lines give the same offset, speed and verdict.
final class SubtitleSyncParityTests: XCTestCase {
    private struct Vectors: Decodable {
        struct Sound: Decodable { let rate: Double; let samples: String; let levels: String; let activity: String }
        struct Window: Decodable { let start: Double; let values: String }
        struct Case: Decodable {
            let cues: [[Double]]
            let fps: Double?
            let scale: Double
            let offset: Double
            let agree: Int
            let voting: Int
            let acceptable: Bool
            let confidence: Double
        }
        struct Anchor: Decodable { let scale: Double; let offset: Double; let local: Bool; let windows: [Double] }
        struct Parts: Decodable {
            let windows: [Window]
            let cues: [[Double]]
            let fps: Double?
            let anchors: [Anchor]
            let probes: [[Double]]
        }
        struct Subsync: Decodable { let sound: [Sound]; let windows: [Window]; let align: [Case]; let parts: Parts }
        let subsync: Subsync
    }

    private func vectors() throws -> Vectors.Subsync {
        let file = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
            .appendingPathComponent("vectors.json")
        return try JSONDecoder().decode(Vectors.self, from: Data(contentsOf: file)).subsync
    }

    private func floats(_ base64: String) throws -> [Float] {
        let data = try XCTUnwrap(Data(base64Encoded: base64))
        return data.withUnsafeBytes { Array($0.bindMemory(to: Float.self)) }
    }

    func testSpeechActivityMatchesDesktop() throws {
        for sound in try vectors().sound {
            let data = try XCTUnwrap(Data(base64Encoded: sound.samples))
            let pcm = data.withUnsafeBytes { Array($0.bindMemory(to: Int16.self)) }.map { Float($0) / 32768 }
            let levels = SubtitleAligner.frameLevels(pcm, sampleRate: sound.rate)
            let wantedLevels = try floats(sound.levels)
            XCTAssertEqual(levels.count, wantedLevels.count, "\(sound.rate) Hz levels")
            for (mine, theirs) in zip(levels, wantedLevels) { XCTAssertEqual(mine, theirs, accuracy: 1e-3) }
            let activity = SubtitleAligner.activity(levels: wantedLevels)
            let wantedActivity = try floats(sound.activity)
            XCTAssertEqual(activity.count, wantedActivity.count, "\(sound.rate) Hz activity")
            for (mine, theirs) in zip(activity, wantedActivity) { XCTAssertEqual(mine, theirs, accuracy: 1e-3) }
        }
    }

    func testAlignmentMatchesDesktop() throws {
        let data = try vectors()
        let windows = try data.windows.map { SubtitleAligner.Window(start: $0.start, values: try floats($0.values), kind: .speech) }
        for (index, item) in data.align.enumerated() {
            let cues = item.cues.map { SubtitleAligner.Span(start: $0[0], end: $0[1]) }
            let found = try XCTUnwrap(SubtitleAligner.align(windows, cues: cues, maxShift: 300, videoFps: item.fps), "case \(index)")
            print(String(format: "subsync parity case %d: scale %.6f / %.6f, offset %.3f / %.3f, agree %d / %d, confidence %.2f / %.2f",
                         index, found.scale, item.scale, found.offset, item.offset, found.agree, item.agree, found.confidence, item.confidence))
            XCTAssertEqual(found.isAcceptable, item.acceptable, "case \(index): verdict")
            guard item.acceptable else { continue }
            XCTAssertEqual(found.scale, item.scale, accuracy: 1e-9, "case \(index): speed")
            XCTAssertEqual(found.offset, item.offset, accuracy: 0.021, "case \(index): offset")
            XCTAssertEqual(found.agree, item.agree, "case \(index): windows agreeing")
            XCTAssertEqual(found.windowOffsets.count, item.voting, "case \(index): windows voting")
            XCTAssertEqual(found.confidence, item.confidence, accuracy: max(0.05, item.confidence * 0.01), "case \(index): confidence")
        }
    }

    /// A subtitle made for a different cut: the same timings for the same parts, and lines land where the desktop
    /// app puts them.
    func testPartsMatchDesktop() throws {
        let data = try vectors().parts
        let windows = try data.windows.map { SubtitleAligner.Window(start: $0.start, values: try floats($0.values), kind: .speech) }
        let cues = data.cues.map { SubtitleAligner.Span(start: $0[0], end: $0[1]) }
        let found = SubtitleAligner.anchors(windows, cues: cues, maxShift: 300, videoFps: data.fps).anchors
        print("subsync parity parts: \(found.map { String(format: "%.3f%@ %@", $0.offset, $0.local ? " (part)" : "", $0.windows.map { String(Int($0)) }.joined(separator: ",")) })")
        XCTAssertEqual(found.count, data.anchors.count, "timings")
        for (mine, theirs) in zip(found, data.anchors) {
            XCTAssertEqual(mine.scale, theirs.scale, accuracy: 1e-9)
            XCTAssertEqual(mine.offset, theirs.offset, accuracy: 0.021)
            XCTAssertEqual(mine.local, theirs.local)
            XCTAssertEqual(mine.windows.sorted(), theirs.windows.sorted())
        }
        for probe in data.probes {
            let a = try XCTUnwrap(SubtitleAligner.anchor(for: probe[0], in: found, length: 60))
            XCTAssertEqual(a.videoTime(probe[0]), probe[1], accuracy: 0.021, "line at \(probe[0])")
        }
    }

    /// Sound handed over in pieces lands at its own time, and a window is ready once all of it was heard.
    func testLevelsFromPiecesOfSound() {
        let store = SpeechLevels()
        store.wanted = [(100, 160)]
        let rate = 16_000.0
        // 70 s in pieces of 5 s, from 95 s on.
        for piece in 0..<14 {
            let start = 95 + Double(piece) * 5
            let samples = (0..<Int(rate * 5)).map { i -> Float in
                let t = start + Double(i) / rate
                return Float(sin(2 * Double.pi * 700 * t) * (Int(t) % 2 == 0 ? 0.3 : 0.01))
            }
            XCTAssertNil(piece < 13 ? store.levels(from: 100, length: 60) : nil)
            store.add(samples: samples, rate: rate, start: start)
        }
        let levels = try? XCTUnwrap(store.levels(from: 100, length: 60))
        XCTAssertEqual(levels?.count, 6000)
        // Loud in even seconds, quiet in odd ones (after the filter settles).
        if let levels {
            XCTAssertGreaterThan(levels[250], levels[1150] + 20) // 102.5 s (loud) and 111.5 s (quiet)
        }
        XCTAssertGreaterThan(store.coverage(from: 100, to: 160), 0.99)
    }
}
