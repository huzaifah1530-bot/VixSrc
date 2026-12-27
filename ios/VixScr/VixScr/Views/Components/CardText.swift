import Foundation

/// The short lines under a title on cards, in the formats DESIGN.md sets: "Movie · 2024", "S1 · E2",
/// "Episode 2", "1h 20m left".
enum CardText {
    /// What the title is: "Movie · 2024", "TV · 2019"; for anime catalogue entries, what the catalogue gives.
    static func meta(_ item: MediaItem) -> String {
        if item.isAnimeCatalog { return item.year.isEmpty ? item.typeLabel : item.year }
        return [item.typeLabel, item.year].filter { !$0.isEmpty }.joined(separator: " · ")
    }

    /// Where the viewer is in a show: "S1 · E2" (anime: "Episode 2", or "E2" when `compact`).
    static func episode(_ item: MediaItem, compact: Bool = false) -> String? {
        guard let episode = item.resumeEpisode else { return nil }
        if item.isAnimeCatalog { return compact ? "E\(episode)" : "Episode \(episode)" }
        guard let season = item.resumeSeason else { return nil }
        return "S\(season) · E\(episode)"
    }

    /// "1h 20m left", "45m left"; nil before it's started or once it's all but finished.
    static func timeLeft(_ progress: WatchProgress?) -> String? {
        guard let progress, progress.duration > 0, progress.progress > 0, progress.progress < 0.98 else { return nil }
        let minutes = max(1, Int((progress.timeRemaining / 60).rounded()))
        let hours = minutes / 60
        let rest = minutes % 60
        if hours == 0 { return "\(minutes)m left" }
        return rest == 0 ? "\(hours)h left" : "\(hours)h \(rest)m left"
    }

    /// The line under a card's title: on something being watched, the episode and time left; otherwise what it is.
    static func line(_ item: MediaItem, progress: WatchProgress?, compact: Bool = false) -> String {
        let watching = [episode(item, compact: compact), timeLeft(progress)].compactMap { $0 }
        return watching.isEmpty ? meta(item) : watching.joined(separator: " · ")
    }
}
