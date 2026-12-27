import Foundation

/// The view model's errors as the viewer sees them (DESIGN.md, section 5): a plain title and one sentence on screen,
/// the raw text kept for Copy Details. The raw messages stay as they are, since other code compares them.
extension CatalogViewModel {
    /// The title on screen, for a report: "Reacher (tv 108978) · S1 · E2".
    var reportItemLine: String? {
        guard let item = selected else { return nil }
        let season = item.type == .tv ? selectedSeason?.seasonNumber : nil
        let episode = item.type == .tv ? selectedEpisode?.episodeNumber : nil
        return ErrorReport.itemLine(title: item.title, type: item.type.rawValue, id: item.tmdbId, season: season, episode: episode)
    }

    /// Home or search couldn't load.
    var homeErrorReport: ErrorReport? {
        guard let raw = homeErrorMessage else { return nil }
        let plain = PlainError.catalogue(raw)
        return ErrorReport(title: plain.title, message: plain.message, location: "Home",
                           doing: searchQuery.isEmpty ? "Loading the catalogue" : "Searching", details: [raw])
    }

    /// A season's episodes couldn't load.
    var episodeErrorReport: ErrorReport? {
        guard let raw = episodeErrorMessage else { return nil }
        return ErrorReport(title: "Couldn’t load the episodes", message: "Check your connection, then try again.",
                           location: "Player › Episodes", doing: "Loading a season", item: reportItemLine, details: [raw])
    }

    /// Nothing on the current server would play.
    var streamErrorReport: ErrorReport? {
        guard let raw = streamErrorMessage else { return nil }
        let plain = PlainError.playback(raw, offline: isOffline)
        return ErrorReport(title: plain.title, message: plain.message, location: isOffline ? "Player › Download" : "Player",
                           doing: "Starting playback", item: reportItemLine, server: isOffline ? nil : currentServerLabel,
                           details: [raw])
    }
}

extension AnimeViewModel {
    /// The anime home couldn't load.
    var homeErrorReport: ErrorReport? {
        guard let raw = homeErrorMessage else { return nil }
        return ErrorReport(title: "Couldn’t load anime", message: "Check your connection, or choose another anime server in Settings.",
                           location: "Anime", doing: "Loading the anime catalogue", details: [raw])
    }

    /// A show's episodes couldn't load.
    var detailsErrorReport: ErrorReport? {
        guard let raw = detailsErrorMessage else { return nil }
        let notHere = raw.range(of: "couldn't find this title on", options: .caseInsensitive) != nil
            || raw.range(of: "couldn’t find this title on", options: .caseInsensitive) != nil
        return ErrorReport(title: notHere ? "This anime isn’t on this server" : "Couldn’t load this anime",
                           message: notHere ? "Try another anime server." : "Try again, or choose another anime server in Settings.",
                           location: "Anime › Episodes", doing: "Loading the episode list", item: reportItemLine, details: [raw])
    }

    /// The title on screen, for a report: "Frieren (anime kai-slug) · Episode 3".
    var reportItemLine: String? {
        guard let item = selected else { return nil }
        return ErrorReport.itemLine(title: item.title, type: "anime", id: item.animeSlug ?? item.tmdbId,
                                    episode: selectedEpisode?.intNumber)
    }

    /// The episode couldn’t play, or the show has nothing to play here (the player area’s message). Nil while
    /// something is loading, and while the episode list itself has failed (that error is shown with the list).
    var playbackErrorReport: ErrorReport? {
        guard !isResolvingStream, !isLoadingDetails, detailsErrorMessage == nil, let raw = statusMessage,
              // "Loading episode 3…", "Finding on AnimeKai…": progress, not a problem (it can linger while the
              // leave-the-party question waits for an answer).
              !raw.hasSuffix("…") else { return nil }
        let plain: PlainError.Words = raw == "No episodes yet"
            ? PlainError.Words(title: "No episodes yet", message: "Try another anime server.")
            : PlainError.playback(raw, anime: true)
        return ErrorReport(title: plain.title, message: plain.message, location: "Anime › Player", doing: "Starting playback",
                           item: reportItemLine, server: currentServer?.name, details: [raw])
    }
}

/// Raw error text mapped to the viewer's words, the same way on desktop (`playerProblem` and friends).
@MainActor
enum PlainError {
    struct Words { let title: String; let message: String }

    static func catalogue(_ raw: String) -> Words {
        let s = raw.lowercased()
        if s.contains("missing tmdb") {
            return Words(title: "The catalogue needs a key", message: "Add a TMDB key in Settings.")
        }
        if s.contains("401") || s.contains("invalid api key") || s.contains("authentication") || s.contains("unauthor") {
            return Words(title: "The catalogue key isn’t working", message: "Check the TMDB key in Settings.")
        }
        if isOffline(s) { return Words(title: "You’re offline", message: "Connect to the internet, then try again.") }
        return Words(title: "Couldn’t load the catalogue", message: "Check your connection, then try again.")
    }

    /// `offline`: a download playing from this iPhone. `anime`: an anime server (its titles are looked up by name).
    static func playback(_ raw: String, offline: Bool = false, anime: Bool = false) -> Words {
        let s = raw.lowercased()
        if raw == TorrentioTrust.explanation {
            return Words(title: "This network isn’t private",
                         message: "It’s replacing the server’s security certificate with its own. Try another network.")
        }
        if s.contains("no servers configured") || s.contains("no anime servers") {
            return Words(title: "No servers to play from", message: anime ? "Add one in Settings › Anime." : "Add one in Settings › Servers.")
        }
        if raw == CatalogViewModel.notCachedMessage || s.contains("doesn’t have this yet") || s.contains("doesn't have this yet") {
            return Words(title: "This isn’t ready to stream yet", message: "Try another server, or try again later.")
        }
        if s.contains("connect real-debrid") {
            return Words(title: "Real-Debrid isn’t connected", message: "Connect it in Settings › Servers, or choose another server.")
        }
        if s.contains("above that") || s.contains("password can") {
            return Words(title: "Your Vela Tunnel password can’t play this", message: "Every source is above its streaming limit. Try another server.")
        }
        if offline { return Words(title: "This download won’t play", message: "Delete it, then download another source.") }
        if s.contains("found no streams") { return Words(title: "Nothing to play on this server", message: "Try another server.") }
        if s.contains("none of the") && s.contains("would play") { return Words(title: "None of the sources would play", message: "Try another server.") }
        if s.contains("download") && (s.contains("won’t play") || s.contains("wouldn’t play") || s.contains("wouldn't play")) {
            return Words(title: "This download won’t play", message: "Delete it, then download another source.")
        }
        if s.contains("couldn't find this title on") || s.contains("couldn’t find this title on") {
            return anime ? Words(title: "This anime isn’t on this server", message: "Try another anime server.")
                : Words(title: "This title isn’t on this server", message: "Try another server.")
        }
        if (s.contains("episode") && (s.contains("isn't on") || s.contains("isn’t on") || s.contains("doesn't have")
            || s.contains("doesn’t have"))) || s.contains("episode isn't available") || s.contains("episode isn’t available") {
            return Words(title: "This episode isn’t on this server", message: "Try another server.")
        }
        if s.contains("imdb") { return Words(title: "This title can’t play on this server", message: "Try another server.") }
        if s.contains("audio format") { return Words(title: "This source’s sound can’t play", message: "Choose another source.") }
        if isOffline(s) { return Words(title: "Couldn’t reach this server", message: "Check your connection, or try another server.") }
        return Words(title: "Couldn’t play this", message: "Try again, or try another server.")
    }

    private static func isOffline(_ s: String) -> Bool {
        s.contains("offline") || s.contains("not connected to the internet") || s.contains("network connection was lost")
            || s.contains("timed out") || s.contains("could not be found") || s.contains("cannot find host")
            || s.contains("could not connect")
    }
}
