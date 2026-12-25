import Foundation

/// The home screen's "Recommended for you" row: ten titles, movies and shows mixed, built from what was
/// actually watched and what is saved as a favourite, and never including a title that is already in either of those (or that
/// has been properly watched). Mirrors desktop/src/shared/recommended.ts; ios/ParityTests checks both give the same
/// answers. Foundation only, so the parity package can compile this file on its own.
///
///   1. Seeds: what was watched (most recently first) and favourites. A watched title counts up to twice a favourite, by
///      how much of it was really watched: opening a title or a few minutes of it counts for nothing or little, 20
///      minutes (10 for anime) or a finished episode or film counts in full, and further episodes add up to half as
///      much again. Watching something again adds nothing.
///   2. Each seed has a list from TMDB (`/{type}/{id}/recommendations`), best first.
///   3. A title scores for every list it is in: higher for a heavier seed and a better place in its list.
///   4. Movies and shows are ranked on their own and then alternated, so the row is a mix (if one kind runs out, the
///      other fills the rest). Trending titles are the last list, with almost no weight, so they only fill gaps.
enum Recommended {
    static let count = 10
    /// How many titles from the viewer's history are asked about.
    static let maxSeeds = 8
    /// What the filler list (trending) counts for: less than any real recommendation.
    static let fallbackWeight = 0.05
    private static let seedDecay = 0.25
    private static let rankDecay = 0.15

    struct Seed: Equatable, Sendable {
        /// "movie:123" or "tv:456".
        var key: String
        var weight: Double
    }

    struct Candidate: Equatable, Sendable {
        var key: String
        /// "movie" or "tv".
        var type: String
        var popularity: Double
    }

    /// One seed's recommendations, best first (or the filler list).
    struct List: Sendable {
        var weight: Double
        var items: [Candidate]
    }

    /// Watching this long (seconds) counts in full. Anime episodes are about half as long as other shows'.
    static let fullWatchSeconds = 20.0 * 60
    static let fullWatchSecondsAnime = 10.0 * 60
    /// Less than this (a click, a look at the first scene) doesn't count as watching at all.
    static let minWatchSeconds = 60.0
    /// What a title with several episodes watched can add up to, at most (one full watch is 1).
    static let maxStrength = 1.5
    /// What a fully watched title counts for as a seed; a favourite counts 1.
    static let watchedWeight = 2.0
    /// One saved watch position ("movie:1" or "tv:2:1:3"), with when it was last played (milliseconds since 1970).
    struct WatchRecord: Equatable, Sendable {
        var id: String
        var position: Double
        var duration: Double
        var completed: Bool
        var at: Double
    }
    struct WatchedTitle: Equatable, Sendable {
        var key: String
        var strength: Double
        var at: Double
    }
    /// "movie:123" and "tv:456:2:3" give "movie:123" and "tv:456"; anything else gives nil.
    static func titleKey(_ id: String) -> String? {
        let parts = id.split(separator: ":", omittingEmptySubsequences: false)
        guard parts.count >= 2, parts[0] == "movie" || parts[0] == "tv", !parts[1].isEmpty else { return nil }
        return "\(parts[0]):\(parts[1])"
    }
    /// The titles that were really watched, most recently first, with how much of each: 1 is a full watch (a
    /// finished episode or film, or 20 minutes of one, 10 for the titles in `anime`), less for less, 0 (and so left
    /// out) for under a minute. Episodes add up, to `maxStrength`. An episode counts once, so playing it again adds nothing.
    static func watchedTitles(_ records: [WatchRecord], anime: Set<String> = []) -> [WatchedTitle] {
        // Each episode counts once, by the most of it that was watched.
        struct Episode {
            var key: String
            var strength: Double
            var at: Double
        }
        var episodes: [String: Episode] = [:]
        var order: [String] = []
        for r in records {
            guard let key = titleKey(r.id) else { continue }
            let full = anime.contains(key) ? fullWatchSecondsAnime : fullWatchSeconds
            let strength = r.completed ? 1 : r.position >= minWatchSeconds ? min(1, r.position / full) : 0
            if strength <= 0 { continue }
            if let seen = episodes[r.id] {
                if strength > seen.strength { episodes[r.id] = Episode(key: key, strength: strength, at: max(r.at, seen.at)) }
            } else {
                episodes[r.id] = Episode(key: key, strength: strength, at: max(r.at, 0))
                order.append(r.id)
            }
        }
        var byTitle: [String: WatchedTitle] = [:]
        for id in order {
            guard let episode = episodes[id] else { continue }
            var entry = byTitle[episode.key] ?? WatchedTitle(key: episode.key, strength: 0, at: 0)
            entry.strength += episode.strength
            entry.at = max(entry.at, episode.at.isFinite ? episode.at : 0)
            byTitle[episode.key] = entry
        }
        return byTitle.values
            .map { WatchedTitle(key: $0.key, strength: min($0.strength, maxStrength), at: $0.at) }
            .sorted { $0.at != $1.at ? $0.at > $1.at : $0.key < $1.key }
    }
    /// Every title that was really watched (see `watchedTitles`): these are not recommended again.
    static func watchedKeys(_ records: [WatchRecord]) -> Set<String> {
        Set(watchedTitles(records).map(\.key))
    }
    /// The titles to ask TMDB about, heaviest first. `watched` comes from `watchedTitles` (most recent first) and
    /// `favorites` is title keys, newest first. A title in both counts for both.
    static func seeds(watched: [WatchedTitle], favorites: [String], max: Int = maxSeeds) -> [Seed] {
        var weight: [String: Double] = [:]
        for (i, w) in watched.enumerated() { weight[w.key, default: 0] += watchedWeight * w.strength / (1 + seedDecay * Double(i)) }
        for (i, key) in favorites.enumerated() { weight[key, default: 0] += 1 / (1 + seedDecay * Double(i)) }
        return weight.map { Seed(key: $0.key, weight: $0.value) }
            .sorted { $0.weight != $1.weight ? $0.weight > $1.weight : $0.key < $1.key }
            .prefix(max).map { $0 }
    }
    /// The row: up to `limit` titles from `lists` (one per seed, then the filler), none of them in `exclude`, movies
    /// and shows alternating. A title in several lists comes first.
    static func pick(_ lists: [List], exclude: Set<String>, limit: Int = count) -> [Candidate] {
        var scored: [String: (item: Candidate, score: Double)] = [:]
        for list in lists {
            var inThisList = Set<String>()
            for (place, item) in list.items.enumerated() {
                if exclude.contains(item.key) || inThisList.contains(item.key) { continue }
                inThisList.insert(item.key)
                let entry = scored[item.key] ?? (item: item, score: 0)
                scored[item.key] = (item: entry.item, score: entry.score + list.weight / (1 + rankDecay * Double(place)))
            }
        }
        let ranked = scored.values.sorted { a, b in
            if a.score != b.score { return a.score > b.score }
            if a.item.popularity != b.item.popularity { return a.item.popularity > b.item.popularity }
            return a.item.key < b.item.key
        }
        let movies = ranked.filter { $0.item.type == "movie" }
        let shows = ranked.filter { $0.item.type == "tv" }
        // The kind with the best title goes first (a movie, when they are level), then they take turns.
        var moviesTurn = (shows.first?.score ?? -1) <= (movies.first?.score ?? -1)
        var out: [Candidate] = []
        var m = 0, s = 0
        while out.count < limit && (m < movies.count || s < shows.count) {
            let takeMovie = moviesTurn ? m < movies.count : s >= shows.count
            if takeMovie {
                out.append(movies[m].item)
                m += 1
            } else {
                out.append(shows[s].item)
                s += 1
            }
            moviesTurn.toggle()
        }
        return out
    }
}
