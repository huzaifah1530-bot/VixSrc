import Foundation

/// TVmaze episode release dates (see `Released` for why). Answers nil on any failure or an unknown show: the dates
/// are only a refinement, so the app carries on with TMDB's. Mirrors desktop/src/main/tvmaze.ts.
actor TVmazeClient {
    static let shared = TVmazeClient()

    private let base = "https://api.tvmaze.com"
    private let session: URLSession
    /// An episode out today shows up the day it does, so a hit is kept only briefly.
    private let hitTTL: TimeInterval = 10 * 60
    /// "TVmaze doesn't have this show" is worth remembering longer than a failure, which is retried at once.
    private let missTTL: TimeInterval = 60 * 60

    private struct Entry {
        let at: Date
        let ttl: TimeInterval
        let value: [Released.ScheduleEpisode]?
    }
    private var cache: [String: Entry] = [:]
    private var inflight: [String: Task<[Released.ScheduleEpisode]?, Never>] = [:]

    init(session: URLSession = .shared) {
        self.session = session
    }

    private struct ShowRow: Decodable { let id: Int }
    private struct EpisodeRow: Decodable {
        let season: Int?
        let number: Int?
        let airdate: String?
    }

    /// Release dates of a show's regular episodes (TVmaze leaves specials out unless asked), by IMDb id.
    func episodes(imdbId: String) async -> [Released.ScheduleEpisode]? {
        guard imdbId.range(of: "^tt\\d{5,10}$", options: .regularExpression) != nil else { return nil }
        if let hit = cache[imdbId], Date().timeIntervalSince(hit.at) < hit.ttl { return hit.value }
        if let pending = inflight[imdbId] { return await pending.value }
        let task = Task { await self.load(imdbId) }
        inflight[imdbId] = task
        let result = await task.value
        inflight[imdbId] = nil
        return result
    }

    private func load(_ imdbId: String) async -> [Released.ScheduleEpisode]? {
        guard let show = await get("\(base)/lookup/shows?imdb=\(imdbId)") else { return nil }
        if show.status == 404 {
            remember(imdbId, nil, ttl: missTTL)
            return nil
        }
        guard show.status == 200, let id = (try? JSONDecoder().decode(ShowRow.self, from: show.data))?.id,
              let eps = await get("\(base)/shows/\(id)/episodes"), eps.status == 200,
              let rows = try? JSONDecoder().decode([EpisodeRow].self, from: eps.data) else { return nil }
        let list = rows.compactMap { row -> Released.ScheduleEpisode? in
            guard let season = row.season, let number = row.number, let airdate = row.airdate,
                  airdate.range(of: "^\\d{4}-\\d{2}-\\d{2}$", options: .regularExpression) != nil else { return nil }
            return Released.ScheduleEpisode(season: season, number: number, airdate: airdate)
        }
        let value = list.isEmpty ? nil : list
        remember(imdbId, value, ttl: value == nil ? missTTL : hitTTL)
        return value
    }

    private func remember(_ imdbId: String, _ value: [Released.ScheduleEpisode]?, ttl: TimeInterval) {
        cache[imdbId] = Entry(at: Date(), ttl: ttl, value: value)
        if cache.count > 200, let oldest = cache.min(by: { $0.value.at < $1.value.at })?.key { cache[oldest] = nil }
    }

    private func get(_ urlString: String) async -> (status: Int, data: Data)? {
        guard let url = URL(string: urlString) else { return nil }
        var request = URLRequest(url: url, timeoutInterval: 6)
        request.setValue("Vela (+https://github.com/huzaifah1530-bot/Vela)", forHTTPHeaderField: "User-Agent")
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        guard let (data, response) = try? await session.data(for: request),
              let http = response as? HTTPURLResponse else { return nil }
        return (http.statusCode, data)
    }
}