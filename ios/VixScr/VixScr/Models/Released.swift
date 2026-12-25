import Foundation

/// What counts as "out yet". TMDB lists titles, seasons and episodes long before they exist (a movie announced for
/// next year, a season with a date on the calendar), and nothing can be played from them. Mirrors
/// desktop/src/shared/released.ts; ios/ParityTests checks both give the same answers. Foundation only, so the parity
/// package can compile this file on its own.
///
/// Dates are TMDB's own "YYYY-MM-DD" and are compared with today's date where the viewer is, so something that comes
/// out today is shown. Something with no date at all is shown: TMDB leaves the date off plenty of real, older titles,
/// and hiding those would be worse than showing the odd placeholder.
enum Released {
    /// Today as "YYYY-MM-DD" in the viewer's own time zone.
    static func today(_ now: Date = Date(), calendar: Calendar = .current) -> String {
        let parts = calendar.dateComponents([.year, .month, .day], from: now)
        return String(format: "%04d-%02d-%02d", parts.year ?? 0, parts.month ?? 0, parts.day ?? 0)
    }

    /// A date that is still to come. Anything that isn't a full date is not "in the future".
    static func isFuture(_ date: String?, today: String = Released.today()) -> Bool {
        guard let date, date.range(of: "^\\d{4}-\\d{2}-\\d{2}$", options: .regularExpression) != nil else { return false }
        return date > today
    }

    /// A movie or show from a TMDB list that is already out (or has no date).
    static func isOut(release: String?, firstAir: String?, today: String = Released.today()) -> Bool {
        let date = (release?.isEmpty == false) ? release : firstAir
        return !isFuture(date, today: today)
    }

    struct Season: Equatable, Sendable {
        var number: Int
        var episodeCount: Int
        var airDate: String?
    }

    /// The last episode that has aired (TMDB's `last_episode_to_air`).
    struct LastAired: Equatable, Sendable {
        var season: Int
        var episode: Int
    }

    /// The seasons of a show that are out, with the episode counts of what has aired. TMDB counts every episode it
    /// knows of, including the ones still to come, so the season being broadcast would offer episodes that don't
    /// exist yet. Seasons after `last` haven't started, and its own season stops there. Season 0 (specials) is left alone.
    static func airedSeasons(_ seasons: [Season], last: LastAired?, today: String = Released.today()) -> [Season] {
        let lastSeason = (last?.season ?? 0) >= 1 ? last : nil
        var out: [Season] = []
        for var season in seasons {
            if season.number >= 1 {
                if isFuture(season.airDate, today: today) { continue }
                if let lastSeason, season.number > lastSeason.season { continue }
                if let lastSeason, season.number == lastSeason.season {
                    season.episodeCount = min(season.episodeCount, lastSeason.episode)
                }
            }
            out.append(season)
        }
        return out
    }
    // MARK: - TVmaze dates
    //
    // TMDB dates a show's episodes by one broadcast; for a streaming-first show that can be days after the episodes
    // were actually released (Dexter: Resurrection is dated for Showtime's Sunday, but arrives on Paramount+ on
    // Friday). Once a show is open, TVmaze's date for an episode decides whether it is out. Anything TVmaze has no
    // date for falls back to TMDB's rule above, and with no TVmaze data at all nothing changes. Lists of titles
    // (home, search) stay on TMDB. Mirrors the same section of desktop/src/shared/released.ts.

    /// One episode's release date from TVmaze.
    struct ScheduleEpisode: Equatable, Sendable {
        var season: Int
        var number: Int
        var airdate: String
    }

    /// TVmaze's dates by season number, then episode number.
    typealias Schedule = [Int: [Int: String]]

    private static func isFullDate(_ date: String) -> Bool {
        date.range(of: "^\\d{4}-\\d{2}-\\d{2}$", options: .regularExpression) != nil
    }

    /// The dates indexed for lookup, or nil when there are none to go by.
    static func schedule(_ list: [ScheduleEpisode]) -> Schedule? {
        var out: Schedule = [:]
        for episode in list where isFullDate(episode.airdate) {
            out[episode.season, default: [:]][episode.number] = episode.airdate
        }
        return out.isEmpty ? nil : out
    }

    /// `airedSeasons`, with TVmaze's dates deciding which episodes of a season are out. For each season TVmaze knows,
    /// the count is the last episode (up to TMDB's own count, since TMDB is what lists them) that TVmaze dates today
    /// or earlier; an episode TVmaze has no date for is out when TMDB's rule says so. A season with no episode out is
    /// hidden. Seasons TVmaze knows nothing of, and season 0, follow `airedSeasons`.
    static func airedSeasons(_ seasons: [Season], last: LastAired?, schedule: Schedule?, today: String = Released.today()) -> [Season] {
        guard let schedule else { return airedSeasons(seasons, last: last, today: today) }
        var out: [Season] = []
        for var season in seasons {
            guard season.number >= 1, let dates = schedule[season.number] else {
                out += airedSeasons([season], last: last, today: today)
                continue
            }
            let byTMDB = airedSeasons([season], last: last, today: today).first?.episodeCount ?? 0
            var count = 0
            for n in stride(from: 1, through: season.episodeCount, by: 1) {
                let outToday = dates[n].map { !isFuture($0, today: today) } ?? (n <= byTMDB)
                if outToday { count = n }
            }
            if count > 0 {
                season.episodeCount = count
                out.append(season)
            }
        }
        return out
    }

    /// Whether an episode is out: TVmaze's date for it when there is one, else TMDB's.
    static func episodeIsOut(season: Int, number: Int, airDate: String?, schedule: Schedule?, today: String = Released.today()) -> Bool {
        !isFuture(schedule?[season]?[number] ?? airDate, today: today)
    }
}
