import XCTest
@testable import Fingerprinting

/// The home screen's "Recommended for you" row against the desktop app's, on the same inputs (vectors.json, made by
/// desktop/scripts/parity-vectors.ts): which titles are asked about, which count as watched, and which ten are picked.
final class RecommendedParityTests: XCTestCase {
    private struct Vectors: Decodable {
        struct Seed: Decodable { let key: String; let weight: Double }
        struct SeedCase: Decodable { let recents: [String]; let favorites: [String]; let seeds: [Seed] }
        struct Watched: Decodable { let progress: [String]; let keys: [String] }
        struct Item: Decodable { let key: String; let type: String; let popularity: Double }
        struct List: Decodable { let weight: Double; let items: [Item] }
        struct Pick: Decodable { let lists: [List]; let exclude: [String]; let limit: Int; let picked: [String] }
        struct Recommended: Decodable { let seeds: [SeedCase]; let watched: Watched; let picks: [Pick] }
        let recommended: Recommended
    }

    private func recommended() throws -> Vectors.Recommended {
        let file = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
            .appendingPathComponent("vectors.json")
        return try JSONDecoder().decode(Vectors.self, from: Data(contentsOf: file)).recommended
    }

    func testSeedsMatchDesktop() throws {
        for item in try recommended().seeds {
            let seeds = Recommended.seeds(recents: item.recents, favorites: item.favorites)
            XCTAssertEqual(seeds.map(\.key), item.seeds.map(\.key), "\(item.recents) \(item.favorites)")
            for (mine, theirs) in zip(seeds, item.seeds) {
                XCTAssertEqual(mine.weight, theirs.weight, accuracy: 1e-12, mine.key)
            }
        }
    }

    func testWatchedTitlesMatchDesktop() throws {
        let data = try recommended().watched
        XCTAssertEqual(Recommended.watchedKeys(progressIDs: data.progress).sorted(), data.keys)
    }

    func testThePickedTenMatchDesktop() throws {
        for (index, item) in try recommended().picks.enumerated() {
            let lists = item.lists.map { list in
                Recommended.List(weight: list.weight,
                                 items: list.items.map { Recommended.Candidate(key: $0.key, type: $0.type, popularity: $0.popularity) })
            }
            let picked = Recommended.pick(lists, exclude: Set(item.exclude), limit: item.limit).map(\.key)
            XCTAssertEqual(picked, item.picked, "case \(index)")
        }
    }
}
