import XCTest
@testable import Fingerprinting

/// The home screen's "Recommended for you" row against the desktop app's, on the same inputs (vectors.json, made by
/// desktop/scripts/parity-vectors.ts): which titles are asked about, which count as watched, and which ten are picked.
final class RecommendedParityTests: XCTestCase {
    private struct Vectors: Decodable {
        struct Seed: Decodable { let key: String; let weight: Double }
        struct Title: Decodable { let key: String; let strength: Double; let at: Double }
        struct SeedCase: Decodable { let watched: [Title]; let favorites: [String]; let seeds: [Seed] }
        struct Record: Decodable { let id: String; let position: Double; let duration: Double; let completed: Bool; let at: Double }
        struct Watched: Decodable { let records: [Record]; let anime: [String]; let titles: [Title]; let keys: [String] }
        struct Item: Decodable { let key: String; let type: String; let popularity: Double }
        struct List: Decodable { let weight: Double; let items: [Item] }
        struct Pick: Decodable { let lists: [List]; let exclude: [String]; let limit: Int; let picked: [String] }
        struct Recommended: Decodable { let seeds: [SeedCase]; let watched: [Watched]; let picks: [Pick] }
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
            let watched = item.watched.map { Recommended.WatchedTitle(key: $0.key, strength: $0.strength, at: $0.at) }
            let seeds = Recommended.seeds(watched: watched, favorites: item.favorites)
            XCTAssertEqual(seeds.map(\.key), item.seeds.map(\.key), "\(item.watched.map(\.key)) \(item.favorites)")
            for (mine, theirs) in zip(seeds, item.seeds) {
                XCTAssertEqual(mine.weight, theirs.weight, accuracy: 1e-12, mine.key)
            }
        }
    }

    func testWatchedTitlesMatchDesktop() throws {
        for (index, data) in try recommended().watched.enumerated() {
            let records = data.records.map {
                Recommended.WatchRecord(id: $0.id, position: $0.position, duration: $0.duration, completed: $0.completed, at: $0.at)
            }
            let titles = Recommended.watchedTitles(records, anime: Set(data.anime))
            XCTAssertEqual(titles.map(\.key), data.titles.map(\.key), "case \(index)")
            for (mine, theirs) in zip(titles, data.titles) {
                XCTAssertEqual(mine.strength, theirs.strength, accuracy: 1e-12, "case \(index) \(mine.key)")
                XCTAssertEqual(mine.at, theirs.at, accuracy: 1e-9, "case \(index) \(mine.key)")
            }
            XCTAssertEqual(Recommended.watchedKeys(records).sorted(), data.keys, "case \(index)")
        }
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
