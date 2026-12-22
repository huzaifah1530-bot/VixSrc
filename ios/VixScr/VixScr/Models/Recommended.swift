import Foundation

/// The home screen's "Recommended for you" row: ten titles, movies and shows mixed, built from what was recently
/// watched and what is saved as a favourite, and never including a title that is already in either of those (or that
/// has been watched at all). Mirrors desktop/src/shared/recommended.ts; ios/ParityTests checks both give the same
/// answers. Foundation only, so the parity package can compile this file on its own.
///
///   1. Seeds: the newest recently watched and favourites, the recently watched counting for more.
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

    /// The titles to ask TMDB about, heaviest first. `recents` and `favorites` are title keys, newest first. A title
    /// in both counts for both.
    static func seeds(recents: [String], favorites: [String], max: Int = maxSeeds) -> [Seed] {
        var weight: [String: Double] = [:]
        for (i, key) in recents.enumerated() { weight[key, default: 0] += 2 / (1 + seedDecay * Double(i)) }
        for (i, key) in favorites.enumerated() { weight[key, default: 0] += 1 / (1 + seedDecay * Double(i)) }
        return weight.map { Seed(key: $0.key, weight: $0.value) }
            .sorted { $0.weight != $1.weight ? $0.weight > $1.weight : $0.key < $1.key }
            .prefix(max).map { $0 }
    }

    /// Every title that has any watch progress: "movie:123" stays, "tv:456:2:3" becomes "tv:456".
    static func watchedKeys(progressIDs: [String]) -> Set<String> {
        var out = Set<String>()
        for id in progressIDs {
            let parts = id.split(separator: ":", omittingEmptySubsequences: false)
            guard parts.count >= 2, parts[0] == "movie" || parts[0] == "tv", !parts[1].isEmpty else { continue }
            out.insert("\(parts[0]):\(parts[1])")
        }
        return out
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
