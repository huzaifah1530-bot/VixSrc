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
}
