import XCTest
@testable import Fingerprinting

/// Which titles, seasons and episodes are hidden as "not out yet", against the desktop app's answers on the same inputs
/// (vectors.json, made by desktop/scripts/parity-vectors.ts).
final class ReleasedParityTests: XCTestCase {
    private struct Vectors: Decodable {
        struct Future: Decodable { let date: String?; let future: Bool }
        struct Out: Decodable { let release: String?; let first: String?; let out: Bool }
        struct Season: Decodable { let number: Int; let count: Int; let air: String? }
        struct Last: Decodable { let season: Int; let episode: Int }
        struct Show: Decodable {
            let seasons: [Season]
            let last: Last?
            let aired: [[Int]]
        }
        struct Dated: Decodable { let season: Int; let number: Int; let airdate: String }
        struct ScheduledShow: Decodable {
            let seasons: [Season]
            let last: Last?
            let schedule: [Dated]
            let aired: [[Int]]
        }
        struct ScheduledEpisode: Decodable { let number: Int; let air: String? }
        struct ScheduledEpisodes: Decodable {
            let season: Int
            let schedule: [Dated]
            let episodes: [ScheduledEpisode]
            let out: [Int]
        }
        struct Released: Decodable {
            let today: String
            let future: [Future]
            let out: [Out]
            let seasons: [Show]
            let scheduledSeasons: [ScheduledShow]
            let scheduledEpisodes: [ScheduledEpisodes]
        }
        let released: Released
    }

    private func released() throws -> Vectors.Released {
        let file = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
            .appendingPathComponent("vectors.json")
        return try JSONDecoder().decode(Vectors.self, from: Data(contentsOf: file)).released
    }

    func testFutureDatesMatchDesktop() throws {
        let data = try released()
        for item in data.future {
            XCTAssertEqual(Released.isFuture(item.date, today: data.today), item.future, "\(String(describing: item.date))")
        }
    }

    func testTitlesMatchDesktop() throws {
        let data = try released()
        for item in data.out {
            XCTAssertEqual(Released.isOut(release: item.release, firstAir: item.first, today: data.today), item.out,
                           "\(String(describing: item.release)) / \(String(describing: item.first))")
        }
    }

    func testSeasonsMatchDesktop() throws {
        let data = try released()
        for show in data.seasons {
            let input = show.seasons.map { Released.Season(number: $0.number, episodeCount: $0.count, airDate: $0.air) }
            let last = show.last.map { Released.LastAired(season: $0.season, episode: $0.episode) }
            let result = Released.airedSeasons(input, last: last, today: data.today).map { [$0.number, $0.episodeCount] }
            XCTAssertEqual(result, show.aired, "\(show.seasons)")
        }
    }

    private func schedule(_ list: [Vectors.Dated]) -> Released.Schedule? {
        Released.schedule(list.map { Released.ScheduleEpisode(season: $0.season, number: $0.number, airdate: $0.airdate) })
    }

    func testSeasonsWithTVmazeDatesMatchDesktop() throws {
        let data = try released()
        XCTAssertFalse(data.scheduledSeasons.isEmpty)
        for show in data.scheduledSeasons {
            let input = show.seasons.map { Released.Season(number: $0.number, episodeCount: $0.count, airDate: $0.air) }
            let last = show.last.map { Released.LastAired(season: $0.season, episode: $0.episode) }
            let result = Released.airedSeasons(input, last: last, schedule: schedule(show.schedule), today: data.today)
                .map { [$0.number, $0.episodeCount] }
            XCTAssertEqual(result, show.aired, "\(show.seasons) \(show.schedule)")
        }
    }

    func testEpisodesWithTVmazeDatesMatchDesktop() throws {
        let data = try released()
        XCTAssertFalse(data.scheduledEpisodes.isEmpty)
        for group in data.scheduledEpisodes {
            let dates = schedule(group.schedule)
            let out = group.episodes
                .filter { Released.episodeIsOut(season: group.season, number: $0.number, airDate: $0.air, schedule: dates, today: data.today) }
                .map(\.number)
            XCTAssertEqual(out, group.out, "season \(group.season) \(group.schedule)")
        }
    }

    func testTodayIsWrittenLikeTMDBWritesDates() {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(identifier: "UTC")!
        let date = calendar.date(from: DateComponents(year: 2026, month: 1, day: 5, hour: 23, minute: 59))!
        XCTAssertEqual(Released.today(date, calendar: calendar), "2026-01-05")
    }
}
