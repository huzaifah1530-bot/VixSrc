import SwiftUI

// Downloads from servers that only stream (VixSrc and the like, and the anime sites): none has a download link, so
// the stream that is playing is saved, segment by segment in the background, with its own subtitle tracks.

extension CatalogViewModel {
    /// The stream on screen can be saved: a native stream from a server that isn't Torrentio.
    var canSaveStream: Bool {
        !isOnTorrentio && !isOffline && currentStreamURL != nil && nativeSources.indices.contains(selectedNativeSourceIndex)
    }

    /// The download id of the movie or episode on screen.
    var offlineID: String? {
        guard let item = selected else { return nil }
        let key = OfflineTitle(tmdbId: item.tmdbId, type: item.type, title: "", overview: "", year: "", genres: "", imdbId: "").key
        if item.type == .movie { return key }
        guard let s = selectedSeason?.seasonNumber, let e = selectedEpisode?.episodeNumber else { return nil }
        return "\(key)-s\(s)e\(e)"
    }

    /// Saves the stream that is playing. Its page on the server is kept, to find it again when its addresses expire.
    func saveStream() async {
        guard canSaveStream, let item = selected, let page = currentStreamURL else { return }
        let source = nativeSources[selectedNativeSourceIndex]
        var episode: OfflineEpisode?
        if item.type == .tv {
            guard let s = selectedSeason?.seasonNumber, let e = selectedEpisode else { return }
            episode = OfflineEpisode(season: s, episode: e.episodeNumber, name: e.name ?? "", overview: e.overview ?? "", runtime: e.runtime, stillPath: e.stillPath)
        }
        // The IMDb id finds caption tracks online while it plays later; a download works without one.
        let imdb = await TMDBClient().imdbID(type: item.type, tmdbId: item.tmdbId, credential: store.credential) ?? ""
        let title = OfflineTitle(tmdbId: item.tmdbId, type: item.type, title: item.title, overview: item.description, year: item.year,
                                 rating: item.rating, posterPath: item.posterPath, backdropPath: item.backdropPath, genres: "", imdbId: imdb)
        do {
            try OfflineStore.shared.startStream(title: title, episode: episode, recipe: .web(server: currentServerLabel, page: page, name: source.name),
                                                name: source.name, subtitles: source.subtitles, caption: nil)
            showToast("Downloading \(item.title)\(episode.map { " · S\($0.season) · E\($0.episode)" } ?? "")")
        } catch {
            // In the viewer's words; the raw text isn't shown.
            showToast(DownloadProblem.of(state: .failed, error: error.localizedDescription).title)
        }
    }
}

extension AnimeViewModel {
    /// The download id of the episode on screen.
    var offlineID: String? {
        guard let item = selected, let episode = selectedEpisode else { return nil }
        let key = OfflineTitle(tmdbId: item.tmdbId, type: .tv, title: "", overview: "", year: "", genres: "", imdbId: "").key
        return "\(key)-s1e\(episode.intNumber)"
    }

    var canSaveStream: Bool {
        selected != nil && selectedEpisode != nil && currentServer != nil && nativeSources.indices.contains(selectedNativeSourceIndex)
    }

    /// Saves the episode's stream that is playing (its sound and quality), with the episode's subtitle tracks.
    func saveStream() {
        guard canSaveStream, let item = selected, let episode = selectedEpisode, let server = currentServer else { return }
        let source = nativeSources[selectedNativeSourceIndex]
        let title = OfflineTitle(tmdbId: item.tmdbId, type: .tv, title: item.title, overview: item.description, year: item.year,
                                 rating: item.rating, posterPath: item.posterPath, backdropPath: item.backdropPath ?? item.posterPath, genres: "", imdbId: "")
        let name = episode.title == "Episode \(episode.number)" ? "" : episode.title
        do {
            try OfflineStore.shared.startStream(
                title: title, episode: OfflineEpisode(season: 1, episode: episode.intNumber, name: name, overview: "", runtime: nil, stillPath: nil),
                recipe: .anime(server: server.name, base: server.base, episodeIds: episode.ids, audio: source.audio, quality: source.quality),
                name: source.name, subtitles: source.subtitles, caption: nil)
            showToast("Downloading \(item.title) · Episode \(episode.number)")
        } catch {
            // In the viewer's words; the raw text isn't shown.
            showToast(DownloadProblem.of(state: .failed, error: error.localizedDescription).title)
        }
    }
}

/// A full-width Download under Reload and Save for a stream, showing how far the download of what's on screen is.
struct StreamDownloadButton: View {
    let id: String?
    let enabled: Bool
    /// In a row of three: "Download" stays "Download" (a tick and a brighter fill once done), "42%" while it runs.
    var compact = false
    let start: () -> Void
    @Environment(\.glassFidelity) private var fidelity
    @State private var detail: String?

    var body: some View {
        let d: OfflineDownload? = id.flatMap { OfflineStore.shared.download($0) }
        let unavailable = !enabled && d == nil
        let startKey = StartKey(id: id, created: d?.createdAt)
        Button {
            if let d, d.state != .failed { detail = d.id } else { start() }
        } label: {
            label(for: d)
        }
        .buttonStyle(CapsuleGlassButtonStyle(isActive: d?.state == .done, fidelity: fidelity, compact: compact))
        .disabled(unavailable)
        .opacity(unavailable ? 0.5 : 1)
        // A new download of what's on screen has started.
        .sensoryFeedback(.success, trigger: startKey, condition: StartKey.started)
        .sheet(item: sheetItem) { DownloadDetailSheet(id: $0.id) }
    }

    @ViewBuilder
    private func label(for d: OfflineDownload?) -> some View {
        if let d, d.state == .done {
            Label(compact ? "Download" : "Downloaded", systemImage: "checkmark.circle.fill")
                .accessibilityLabel("Downloaded")
        } else if let d, d.state != .failed {
            let percent = Int((OfflineStore.shared.shownFraction(d) * 100).rounded())
            Label(compact ? "\(percent)%" : "Downloading · \(percent)%", systemImage: "arrow.down.circle")
                .contentTransition(.numericText())
                .accessibilityLabel("Downloading, \(percent)%")
        } else {
            Label("Download", systemImage: "arrow.down.circle")
        }
    }

    private var sheetItem: Binding<StreamSheetID?> {
        Binding(get: { detail.map { StreamSheetID(id: $0) } }, set: { detail = $0?.id })
    }

    private struct StartKey: Equatable {
        let id: String?
        let created: Date?

        /// The same title's download now exists and is a new one.
        static func started(_ old: StartKey, _ new: StartKey) -> Bool {
            guard old.id == new.id, let created = new.created else { return false }
            return old.created != created
        }
    }
}

private struct StreamSheetID: Identifiable { let id: String }
