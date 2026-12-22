import XCTest
@testable import Fingerprinting

/// The source list's ratings and recommended order against the desktop app's, on the same inputs (vectors.json, made
/// by desktop/scripts/parity-vectors.ts). Both apps rate and rank the same file the same way.
final class RatingParityTests: XCTestCase {
    private struct Vectors: Decodable {
        struct Facts: Decodable {
            let resolution: String
            let height: Int
            let hdr: Bool
            let release: String?
            let codec: String?
            let audio: String?
            let size: String?
            let multiLanguage: Bool
        }
        struct Parsed: Decodable { let name: String; let facts: Facts }
        struct Quality: Decodable { let name: String; let mbps: Double?; let level: Int; let estimated: Bool }
        struct Speed: Decodable { let mbps: Double?; let level: Int? }
        struct Usable: Decodable { let network: String; let route: String; let measured: Double?; let usable: Double; let budget: Double }
        struct Fit: Decodable { let mbps: Double?; let usable: Double; let network: String; let fits: Bool }
        struct File: Decodable { let name: String; let mbps: Double?; let capped: Bool?; let preferred: Bool? }
        struct Order: Decodable { let network: String; let hdrDisplay: Bool; let usable: Double; let order: [Int] }
        struct Sample: Decodable { let ms: Double; let bytes: Double }
        struct Sustained: Decodable { let samples: [Sample]; let mbps: Double? }
        struct Rating: Decodable {
            let parsed: [Parsed]
            let quality: [Quality]
            let speed: [Speed]
            let usable: [Usable]
            let fits: [Fit]
            let files: [File]
            let order: [Order]
            let sustained: [Sustained]
        }
        let rating: Rating
    }

    private func rating() throws -> Vectors.Rating {
        let file = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
            .appendingPathComponent("vectors.json")
        return try JSONDecoder().decode(Vectors.self, from: Data(contentsOf: file)).rating
    }

    func testLabelsAreReadTheSameWay() throws {
        for item in try rating().parsed {
            let facts = SourceRating.parse(item.name)
            XCTAssertEqual(facts.resolution, item.facts.resolution, item.name)
            XCTAssertEqual(facts.height, item.facts.height, item.name)
            XCTAssertEqual(facts.hdr, item.facts.hdr, item.name)
            XCTAssertEqual(facts.release, item.facts.release, item.name)
            XCTAssertEqual(facts.codec, item.facts.codec, item.name)
            XCTAssertEqual(facts.audio, item.facts.audio, item.name)
            XCTAssertEqual(facts.size, item.facts.size, item.name)
            XCTAssertEqual(facts.multiLanguage, item.facts.multiLanguage, item.name)
        }
    }

    func testQualityMatchesDesktop() throws {
        for item in try rating().quality {
            let result = SourceRating.rateQuality(SourceRating.parse(item.name), mbps: item.mbps)
            XCTAssertEqual(result.level, item.level, "\(item.name) at \(String(describing: item.mbps))")
            XCTAssertEqual(result.estimated, item.estimated, "\(item.name) at \(String(describing: item.mbps))")
        }
    }

    func testSpeedMatchesDesktop() throws {
        for item in try rating().speed {
            XCTAssertEqual(SourceRating.rateSpeed(item.mbps), item.level, "\(String(describing: item.mbps)) Mbps")
        }
    }

    func testUsableAndFitMatchDesktop() throws {
        let data = try rating()
        for item in data.usable {
            let kind = try XCTUnwrap(ConnectionKind(rawValue: item.network))
            let route = try XCTUnwrap(StreamRoute(rawValue: item.route))
            let usable = SourceRating.usableMbps(kind, measured: item.measured, route: route)
            XCTAssertEqual(usable, item.usable, accuracy: 1e-9, "\(item.network) \(item.route)")
            XCTAssertEqual(SourceRating.budget(kind, usable: usable), item.budget, accuracy: 1e-9, "\(item.network) \(item.route)")
        }
        for item in data.fits {
            let kind = try XCTUnwrap(ConnectionKind(rawValue: item.network))
            XCTAssertEqual(SourceRating.fits(item.mbps, usable: item.usable, kind: kind), item.fits,
                           "\(String(describing: item.mbps)) in \(item.usable) on \(item.network)")
        }
    }
    func testRecommendedOrderMatchesDesktop() throws {
        let data = try rating()
        let files = data.files.map { RankInput(name: $0.name, mbps: $0.mbps, capped: $0.capped ?? false, preferred: $0.preferred ?? false) }
        for item in data.order {
            let kind = try XCTUnwrap(ConnectionKind(rawValue: item.network))
            XCTAssertEqual(SourceRating.recommendedOrder(files, usable: item.usable, kind: kind, hdrDisplay: item.hdrDisplay), item.order,
                           "usable \(item.usable) on \(item.network), HDR screen: \(item.hdrDisplay)")
        }
    }
    func testSustainedSpeedMatchesDesktop() throws {
        for item in try rating().sustained {
            let samples = item.samples.map { SourceRating.ThroughputSample(ms: $0.ms, bytes: $0.bytes) }
            let result = SourceRating.sustainedMbps(samples)
            if let expected = item.mbps {
                XCTAssertEqual(try XCTUnwrap(result), expected, accuracy: 1e-6, "\(item.samples.count) samples")
            } else {
                XCTAssertNil(result, "\(item.samples.count) samples")
            }
        }
    }
}