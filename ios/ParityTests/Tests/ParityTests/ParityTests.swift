import XCTest
@testable import Fingerprinting

/// The app's fingerprinting against the desktop app's, on the same inputs (vectors.json, made by
/// desktop/scripts/parity-vectors.ts). Recordings and matches cross devices, so both must agree.
final class ParityTests: XCTestCase {
    private struct Vectors: Decodable {
        struct Frame: Decodable {
            let thumb: String
            let bars: [Int]
            let hi: UInt32
            let lo: UInt32
            let informative: Bool
            let legacyHi: UInt32
            let legacyLo: UInt32
            let legacyInformative: Bool
        }
        struct Picture: Decodable {
            let name: String
            let frames: [Frame]
        }
        struct Code: Decodable {
            let time: Double
            let code: UInt32
        }
        struct Sound: Decodable {
            let name: String
            let start: Double
            let rate: Double
            let samples: String
            let codes: [Code]
        }
        let thumbWidth: Int
        let thumbHeight: Int
        let picture: [Picture]
        let sound: [Sound]
    }

    private func vectors() throws -> Vectors {
        // …/ios/ParityTests/Tests/ParityTests/ParityTests.swift → …/ios/ParityTests/vectors.json
        let file = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
            .appendingPathComponent("vectors.json")
        return try JSONDecoder().decode(Vectors.self, from: Data(contentsOf: file))
    }

    func testPictureMatchesDesktop() throws {
        let vectors = try vectors()
        XCTAssertEqual(vectors.thumbWidth, PictureArea.width)
        XCTAssertEqual(vectors.thumbHeight, PictureArea.height)
        var checked = 0
        for sequence in vectors.picture {
            // One area per stream, as in the app: the bars are learnt over the frames so far.
            let area = PictureArea()
            for (index, frame) in sequence.frames.enumerated() {
                let label = "\(sequence.name), frame \(index)"
                let thumb = [UInt8](try XCTUnwrap(Data(base64Encoded: frame.thumb)))
                XCTAssertEqual(thumb.count, PictureArea.width * PictureArea.height, label)
                let bars = area.observe(thumb)
                XCTAssertEqual([bars.top, bars.bottom, bars.left, bars.right], frame.bars, "\(label): bars")

                let cropped = FrameHasher.hash(FrameHasher.cells(thumb, bars: bars))
                XCTAssertEqual(cropped.hash, UInt64(frame.hi) << 32 | UInt64(frame.lo), "\(label): hash")
                XCTAssertEqual(cropped.informative, frame.informative, "\(label): informative")

                let whole = FrameHasher.hash(FrameHasher.cells(thumb, bars: .none))
                XCTAssertEqual(whole.hash, UInt64(frame.legacyHi) << 32 | UInt64(frame.legacyLo), "\(label): legacy hash")
                XCTAssertEqual(whole.informative, frame.legacyInformative, "\(label): legacy informative")
                checked += 1
            }
        }
        XCTAssertGreaterThan(checked, 50)
    }

    func testSoundMatchesDesktop() throws {
        for sound in try vectors().sound {
            let data = try XCTUnwrap(Data(base64Encoded: sound.samples))
            let samples: [Float] = data.withUnsafeBytes { Array($0.bindMemory(to: Float.self)) }
            XCTAssertEqual(samples.count * 4, data.count, sound.name)

            let codes = AudioFingerprinter().append(samples, startTime: sound.start, inputRate: sound.rate)
            XCTAssertEqual(codes.count, sound.codes.count, "\(sound.name): number of codes")

            var wrongBits = 0
            var totalBits = 0
            for (mine, theirs) in zip(codes, sound.codes) {
                XCTAssertEqual(mine.time, theirs.time, accuracy: 1e-6, "\(sound.name): time")
                wrongBits += (mine.code ^ theirs.code).nonzeroBitCount
                totalBits += 32
            }
            // The FFTs differ (Accelerate in single precision, plain doubles on the desktop), so a bit that sits
            // on a tie can flip. Unrelated sound would be about 50 % wrong; the same sound is well under 3 %.
            let rate = Double(wrongBits) / Double(max(1, totalBits))
            print("sound parity “\(sound.name)”: \(wrongBits) of \(totalBits) bits differ (\(String(format: "%.2f", rate * 100)) %)")
            XCTAssertLessThan(rate, 0.03, "\(sound.name): sound codes differ from the desktop's by \(rate * 100) %")
        }
    }
}
