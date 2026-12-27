import Foundation
import Observation
import SwiftUI
import UIKit

/// The main screen state machine. This is the SwiftUI/MVVM analogue of the
/// giant `state` object + free functions (loadHome, runSearch, openContent,
/// selectSeason, selectEpisode, switchServer, ...) in index.html.
@MainActor
@Observable
final class CatalogViewModel {
    let store: AppStore
    private let client: TMDBClient

    // Home + search
    private(set) var homeRows: [MediaRow] = []
    private(set) var searchItems: [MediaItem] = []
    var searchQuery: String = ""
    private(set) var isLoadingHome = false
    private(set) var homeErrorMessage: String?
    private(set) var homeLoaded = false
    // Search loading state — true while the debounce is pending or the
    // network request is in flight. Drives the spinner in the search UI.
    private(set) var isSearching = false
    private var searchTask: Task<[MediaItem], Never>?
    private var searchDebounceTask: Task<Void, Never>?
    /// Incremented at the start of every `runSearch` call. Lets us discard
    /// results from a superseded search without needing reference equality
    /// on Task (which is a struct in Swift 6 and doesn't support ===).
    private var searchGeneration = 0

    // Hero / currently previewed item on the home screen.
    // Cycles through homeRows items every 10s; never shows recents.
    private(set) var hero: MediaItem?
    private var heroCycleIndex = 0
    private var heroCycleTask: Task<Void, Never>?
    /// The banner's titles: the first six from the home rows that have a backdrop, as on desktop.
    private(set) var heroSlides: [MediaItem] = []
    /// How far the current slide is through its ten seconds, 0…1 (drawn as the active dot filling up).
    private(set) var heroSlideProgress: Double = 0
    /// The viewer is touching the banner: it stays on this title (WCAG 2.2.2).
    var heroHeld = false
    static let heroSlideSeconds: Double = 10

    // Player sheet. Presented from the root of the tab hierarchy (see
    // `RootView`) rather than from an individual tab, so opening a title
    // from any tab (Home, Favourites, a deep link) shows the player over
    // the whole app instead of only over whichever tab happened to
    // present it.
    var isPlayerPresented = false
    private(set) var selected: MediaItem?
    private(set) var tvDetails: TVDetails?
    private(set) var selectedSeason: SeasonSummary?
    private(set) var episodes: [Episode] = []
    private(set) var selectedEpisode: Episode?
    var episodeQuery: String = ""
    private(set) var isLoadingEpisodes = false
    private(set) var episodeErrorMessage: String?
    private(set) var currentServerIndex = 0
    private(set) var currentStreamURL: URL?
    private(set) var currentNativeVideoURL: URL?
    private(set) var nativeSources: [StreamURLExtractor.ResolvedStream] = []
    private(set) var selectedNativeSourceIndex = 0
    private(set) var isResolvingStream = false
    /// Set when an addon server has nothing playable (no web
    /// player exists to fall back to).
    private(set) var streamErrorMessage: String?
    /// The Vela Tunnel password's cap in Mbps (Torrentio), nil with no tunnel or no cap. Files above it are unavailable.
    private(set) var tunnelCapMbps: Double?
    /// What the viewer is told about the cap.
    var capMessage: String? { tunnelCapMbps.map(VelaTunnel.capMessage) }
    /// The error is the network swapping Torrentio's security certificate, which the viewer can choose to accept.
    var streamErrorIsCertificate: Bool { streamErrorMessage == TorrentioTrust.explanation }
    static let notCachedMessage = "Real-Debrid doesn’t have this yet. Try another server."
    /// The Torrentio server is the one being watched (it offers Download under Reload and Save).
    var isOnTorrentio: Bool { activeServer?.isTorrentio == true }

    // MARK: - Downloads

    /// The download playing from the phone; nil while streaming.
    private(set) var offlineDownload: OfflineDownload?
    var isOffline: Bool { offlineDownload != nil }
    /// A downloaded copy of what was opened, and the question asked about it (no connection, or mobile data).
    var offlinePrompt: OfflinePrompt?

    struct OfflinePrompt: Identifiable {
        let id = UUID()
        let download: OfflineDownload
        /// No connection at all (else: on mobile data).
        let offline: Bool
    }

    /// What the download setup page needs for the movie or episode on screen.
    func downloadSetupRequest() -> DownloadSetupRequest? {
        guard let item = selected else { return nil }
        var episode: OfflineEpisode?
        if item.type == .tv {
            guard let season = selectedSeason?.seasonNumber, let e = selectedEpisode else { return nil }
            episode = OfflineEpisode(season: season, episode: e.episodeNumber, name: e.name ?? "", overview: e.overview ?? "",
                                     runtime: e.runtime, stillPath: e.stillPath)
        }
        let client = client
        let credential = store.credential
        let episodeMinutes = selectedEpisode?.runtime
        return DownloadSetupRequest(
            item: item, episode: episode,
            imdbID: { await client.imdbID(type: item.type, tmdbId: item.tmdbId, credential: credential) },
            runtime: { await CatalogViewModel.runtimeMinutes(client: client, type: item.type, tmdbId: item.tmdbId, credential: credential, episodeMinutes: episodeMinutes) }
        )
    }

    /// Opens a download's title and plays it from the phone (Downloads tab), with no connection needed.
    @MainActor
    func openOffline(_ download: OfflineDownload) async {
        let item = download.title.mediaItem
        let key = partyKey(for: item, season: download.episode?.season, episode: download.episode?.episode)
        guard await PartySession.shared.confirmLeave("Playing \(item.title)", mediaKey: key) else { return }
        MiniPlayerCenter.shared.release(playerManager)
        heroCycleTask?.cancel()
        castTask?.cancel()
        selected = item
        hero = item
        tvDetails = nil
        cast = []
        resumeIntent = false
        isPlayerPresented = true
        playOffline(download)
    }

    /// Plays a finished download from the phone: mpv, or Apple's player through the phone's converter, like any
    /// Torrentio file. Its tracks: the caption saved with it, the file's own, and with a connection the online ones.
    func playOffline(_ download: OfflineDownload) {
        guard let item = selected else { return }
        offlineDownload = download
        offlinePrompt = nil
        streamResolutionTask?.cancel()
        rejectedNativeStreamURLs.removeAll()
        streamErrorMessage = nil
        streamErrorDismissed = false
        isResolvingStream = false
        currentStreamURL = nil
        currentNativeVideoURL = nil
        if let ep = download.episode {
            let same = OfflineStore.shared.downloads(of: download.titleKey).filter { $0.state == .done && $0.episode?.season == ep.season }
            selectedSeason = SeasonSummary(id: ep.season, seasonNumber: ep.season, episodeCount: same.count, name: "Season \(ep.season)", airDate: nil)
            episodes = same.compactMap { d in
                d.episode.map { Episode(id: $0.season * 10_000 + $0.episode, episodeNumber: $0.episode, name: $0.name, overview: $0.overview,
                                        stillPath: $0.stillPath, runtime: $0.runtime, airDate: nil, seasonNumber: $0.season) }
            }
            selectedEpisode = episodes.first { $0.episodeNumber == ep.episode }
            store.addRecent(item, season: ep.season, episode: ep.episode, episodeTitle: ep.name.isEmpty ? nil : ep.name)
        } else {
            selectedSeason = nil
            selectedEpisode = nil
            episodes = []
            store.addRecent(item)
        }
        playerManager.cleanup()
        playerManager.setNowPlayingMetadata(title: item.title, subtitle: nowPlayingEpisodeSubtitle, artworkURL: item.posterURL)
        let file = OfflineStore.shared.videoURL(download)
        // Already on the phone: never through the resume cache.
        cacheBypassURLs.insert(file)
        var stream = StreamURLExtractor.ResolvedStream(id: "offline:\(download.id)", name: download.source.name, url: file)
        stream.usesMPV = true
        stream.release = download.source.release
        var saved: [ExternalSubtitle] = []
        if let caption = download.caption, caption.saved {
            // From a subtitle site, like the online ones: lined up with the file when it plays in the Apple player.
            saved = [ExternalSubtitle(label: "\(caption.label) · Downloaded", url: OfflineStore.shared.captionURL(download), referer: "",
                                      thirdParty: true)]
        }
        // The subtitle tracks that came with a saved stream (anime soft subs).
        for (n, label) in (download.subtitles ?? []).enumerated() {
            let file = OfflineStore.shared.subtitleURL(download, n)
            if FileManager.default.fileExists(atPath: file.path) { saved.append(ExternalSubtitle(label: label, url: file, referer: "")) }
        }
        stream.subtitles = saved
        nativeSources = [stream]
        selectedNativeSourceIndex = 0
        loadNativeSource(at: 0)
        guard ConnectionMonitor.shared.isOnline, !download.title.imdbId.isEmpty else { return }
        let imdb = download.title.imdbId, season = download.episode?.season, number = download.episode?.episode
        let release = download.source.release, id = download.id
        Task { @MainActor [weak self] in
            async let open = Torrentio.openSubtitles(imdbId: imdb, season: season, episode: number)
            async let subdl = SubDL.search(imdbId: imdb, season: season, episode: number)
            let (o, s) = await (open, subdl)
            let online = Torrentio.subdlSubtitles(s, for: release) + Torrentio.subtitles(o, for: release)
            guard let self, self.offlineDownload?.id == id, !online.isEmpty else { return }
            if self.nativeSources.indices.contains(0) { self.nativeSources[0].subtitles = saved + online }
            self.playerManager.setExternalSubtitles(saved + online, autoSelect: false)
        }
    }

    /// The viewer's answer about the downloaded copy: play it, or stream as usual.
    @MainActor
    func answerOfflinePrompt(playDownload: Bool) async {
        guard let prompt = offlinePrompt else { return }
        offlinePrompt = nil
        if playDownload { playOffline(prompt.download); return }
        if let item = selected { await open(item, askAboutDownload: false) }
    }

    /// The next downloaded episode of the show playing from the phone.
    private var nextOffline: OfflineDownload? {
        guard let current = offlineDownload, current.episode != nil else { return nil }
        let list = OfflineStore.shared.downloads(of: current.titleKey).filter { $0.state == .done }
        guard let i = list.firstIndex(where: { $0.id == current.id }), i + 1 < list.count else { return nil }
        return list[i + 1]
    }
    /// The viewer closed an error; the player area then offers "Try again".
    private(set) var streamErrorDismissed = false

    /// "Connect anyway": for the rest of this session, accept the certificate the network presents for Torrentio.
    func connectToTorrentioAnyway() {
        TorrentioTrust.shared.allowsInsecure = true
        startPlaybackForCurrentSelection()
    }

    func dismissStreamError() {
        streamErrorMessage = nil
        streamErrorDismissed = true
    }
    private(set) var cast: [CastMember] = []

    /// True when the current server has no web player to fall back to (Torrentio).
    var currentStreamIsProvider: Bool {
        activeServer?.isTorrentio == true
    }

    let playerManager = VideoPlayerManager()
    private var streamResolutionTask: Task<Void, Never>?
    private var rejectedNativeStreamURLs: Set<URL> = []
    /// Torrentio files the Apple player couldn't play; they go straight to mpv.
    @ObservationIgnored private var remuxFallbackURLs: Set<URL> = []
    /// The local repackaging session the current file plays from, if any.
    @ObservationIgnored private var remuxSessionID: String?

    private var castTask: Task<Void, Never>?
    /// True from `open()` until the first playback request goes out.
    private var resumeIntent = false

    // Toasts
    var toastMessage: String?
    private var toastTask: Task<Void, Never>?

    init(store: AppStore, client: TMDBClient = TMDBClient()) {
        self.store = store
        self.client = client
    }

    // MARK: - Derived collections

    var filteredHomeRows: [MediaRow] {
        var rows = homeRows
        let recents = store.homeRecents
        if searchQuery.trimmingCharacters(in: .whitespaces).isEmpty {
            // Continue watching first, then what is recommended, then the usual rows.
            if let recommendedRow { rows = [recommendedRow] + rows }
            if !recents.isEmpty {
                rows = [MediaRow(title: "Continue watching", subtitle: "", items: recents)] + rows
            }
        }
        return applyContentFilter(rows).filter { !$0.items.isEmpty }
    }

    var displayedRows: [MediaRow] {
        if !searchQuery.trimmingCharacters(in: .whitespaces).isEmpty {
            return applyContentFilter([MediaRow(title: "Search results", subtitle: "", items: searchItems)])
        }
        return filteredHomeRows
    }

    var totalResultCount: Int {
        Set(displayedRows.flatMap(\.items).map(\.id)).count
    }

    private func applyContentFilter(_ rows: [MediaRow]) -> [MediaRow] {
        rows.map { row in
            // Dedupe per row, like `dedupe(...)` on every row in index.html.
            // TMDB can return the same id twice (e.g. trending + popular
            // overlap), which would otherwise collide in ForEach.
            var seen = Set<String>()
            // Anime lives in its own tab.
            let items = row.items
                .filter { !$0.isAnime }
                .filter(passesContentFilter)
                .filter { seen.insert($0.id).inserted }
            return MediaRow(title: row.title, subtitle: row.subtitle, items: items)
        }
    }

    private func passesContentFilter(_ item: MediaItem) -> Bool {
        switch store.contentFilter {
        case .movie: return item.type == .movie
        case .tv: return item.type == .tv
        case .favorites: return store.isFavorite(item)
        case .all: return true
        }
    }

    private func allKnownItems() -> [MediaItem] {
        var seen = Set<String>()
        var out: [MediaItem] = []
        for item in homeRows.flatMap(\.items) + searchItems {
            if seen.insert(item.id).inserted { out.append(item) }
        }
        return out
    }

    // MARK: - Recommended for you

    /// Ten titles, movies and shows mixed, from what was recently watched and favourited and not already in either.
    /// Shown under Continue watching; nil while there is nothing to base it on.
    private(set) var recommendedRow: MediaRow?
    /// What TMDB recommended for one seed, kept for a while so the home screen doesn't ask again every time it is shown.
    @ObservationIgnored private var recommendationCache: [String: (at: Date, items: [MediaItem])] = [:]
    private static let recommendationTTL: TimeInterval = 12 * 3600

    /// What decides the row. When it changes (something watched or saved, the home rows arriving) the row is worked
    /// out again; playing something doesn't change it.
    var recommendedSignature: String {
        let recents = store.homeRecents.map(\.id).joined(separator: ",")
        let favorites = store.favorites.map(\.id).joined(separator: ",")
        let watched = Recommended.watchedTitles(watchRecords()).map { "\($0.key):\(String(format: "%.2f", $0.strength))" }.joined(separator: ",")
        return [recents, favorites, watched, homeLoaded ? "loaded" : "loading"].joined(separator: "|")
    }
    /// Every saved watch position, as the ranking reads them.
    private func watchRecords() -> [Recommended.WatchRecord] {
        store.watchProgress.map {
            Recommended.WatchRecord(id: $0.id, position: $0.position, duration: $0.duration, completed: $0.completed,
                                    at: $0.lastWatchedAt.timeIntervalSince1970 * 1000)
        }
    }

    @MainActor
    func refreshRecommended() async {
        let credential = store.credential
        guard homeLoaded, !credential.trimmingCharacters(in: .whitespaces).isEmpty else {
            recommendedRow = nil
            return
        }
        // What was really watched (not just opened) is what the row is built from.
        let records = watchRecords()
        let anime = Set((store.recents + store.favorites).filter { $0.isAnimeCatalog || $0.isAnime }.map(\.id))
        let watched = Recommended.watchedTitles(records, anime: anime).filter { !anime.contains($0.key) }
        let seeds = Recommended.seeds(
            watched: watched,
            favorites: store.favorites.filter { !$0.isAnimeCatalog && !$0.isAnime }.map(\.id))
        guard !seeds.isEmpty else {
            recommendedRow = nil
            return
        }
        // Nothing already watched or saved is recommended again. A title only opened, or watched for a minute, can still come up.
        var exclude = Recommended.watchedKeys(records)
        exclude.formUnion(store.favorites.map(\.id))
        exclude.formUnion(seeds.map(\.key))
        // Trending is the first home row: it fills the gaps when there aren't ten recommendations.
        let fallback = (homeRows.first?.items ?? []).filter { !$0.isAnime }

        var fetched: [String: [MediaItem]] = [:]
        var missing: [Recommended.Seed] = []
        for seed in seeds {
            if let hit = recommendationCache[seed.key], Date().timeIntervalSince(hit.at) < Self.recommendationTTL {
                fetched[seed.key] = hit.items
            } else {
                missing.append(seed)
            }
        }
        if !missing.isEmpty {
            let client = client
            let results = await withTaskGroup(of: (String, [MediaItem]?).self) { group -> [(String, [MediaItem]?)] in
                for seed in missing {
                    group.addTask {
                        let parts = seed.key.split(separator: ":")
                        guard parts.count == 2, let type = MediaItem.MediaType(rawValue: String(parts[0])) else { return (seed.key, []) }
                        guard let raw = try? await client.list("/\(type.rawValue)/\(parts[1])/recommendations",
                                                               credential: credential, query: ["page": "1"]) else {
                            return (seed.key, nil)   // not remembered: the next look asks again
                        }
                        // Not out yet (left out by `normalized`), or with no picture to show, doesn't make the row.
                        return (seed.key, raw.compactMap { $0.normalized(forcedType: type) }.filter { $0.posterPath != nil })
                    }
                }
                var all: [(String, [MediaItem]?)] = []
                for await result in group { all.append(result) }
                return all
            }
            for (key, items) in results {
                fetched[key] = items ?? []
                if let items { recommendationCache[key] = (Date(), items) }
            }
        }
        guard !Task.isCancelled else { return }

        func candidate(_ item: MediaItem) -> Recommended.Candidate {
            Recommended.Candidate(key: item.id, type: item.type.rawValue, popularity: item.popularity)
        }
        var byKey: [String: MediaItem] = [:]
        var lists: [Recommended.List] = []
        for seed in seeds {
            let items = (fetched[seed.key] ?? []).filter { !$0.isAnime }
            for item in items where byKey[item.id] == nil { byKey[item.id] = item }
            lists.append(Recommended.List(weight: seed.weight, items: items.map(candidate)))
        }
        for item in fallback where byKey[item.id] == nil { byKey[item.id] = item }
        lists.append(Recommended.List(weight: Recommended.fallbackWeight, items: fallback.map(candidate)))

        let items = Recommended.pick(lists, exclude: exclude).compactMap { byKey[$0.key] }
        recommendedRow = items.isEmpty ? nil
            : MediaRow(title: "Recommended for you", subtitle: "", items: items)
    }

    // MARK: - Home loading

    @MainActor
    func loadHome() async {
        guard !store.credential.trimmingCharacters(in: .whitespaces).isEmpty else {
            hero = nil
            homeRows = []
            homeErrorMessage = nil
            return
        }

        isLoadingHome = true
        homeErrorMessage = nil

        // Snapshot into a local before the async let block. `store` is a
        // non-Sendable, MainActor-only type; reading `store.credential`
        // directly inside `async let`'s initializer expression counts as
        // sending main-actor state across an isolation boundary under
        // Swift 6.2's stricter checking.
        let credential = store.credential

        do {
            async let trending = client.list("/trending/all/week", credential: credential)
            async let moviePopular = client.list("/movie/popular", credential: credential, query: ["page": "1"])
            async let tvPopular = client.list("/tv/popular", credential: credential, query: ["page": "1"])
            async let movieTop = client.list("/movie/top_rated", credential: credential, query: ["page": "1"])
            async let tvTop = client.list("/tv/top_rated", credential: credential, query: ["page": "1"])

            let (trendingItems, moviePopularItems, tvPopularItems, movieTopItems, tvTopItems) = try await (
                trending.compactMap { $0.normalized() },
                moviePopular.compactMap { $0.normalized(forcedType: .movie) },
                tvPopular.compactMap { $0.normalized(forcedType: .tv) },
                movieTop.compactMap { $0.normalized(forcedType: .movie) },
                tvTop.compactMap { $0.normalized(forcedType: .tv) }
            )

            homeRows = [
                MediaRow(title: "Trending this week", subtitle: "", items: trendingItems),
                MediaRow(title: "Popular movies", subtitle: "", items: moviePopularItems),
                MediaRow(title: "Popular TV shows", subtitle: "", items: tvPopularItems),
                MediaRow(title: "Top rated movies", subtitle: "", items: movieTopItems),
                MediaRow(title: "Top rated TV", subtitle: "", items: tvTopItems)
            ]
            .map { MediaRow(title: $0.title, subtitle: $0.subtitle, items: $0.items.filter { !$0.isAnime }) }
            .filter { !$0.items.isEmpty }

            var seen = Set<String>()
            heroSlides = Array(homeRows.flatMap(\.items).filter { $0.backdropPath != nil && seen.insert($0.id).inserted }.prefix(6))
            if let first = heroSlides.first ?? homeRows.flatMap(\.items).first {
                hero = first
                heroCycleIndex = 0
                heroSlideProgress = 0
            }
            homeLoaded = true
            startHeroCycle()
        } catch {
            homeErrorMessage = error.localizedDescription
        }

        isLoadingHome = false
    }

    func previewHero(fromQueryPreview query: String) {
        let trimmed = query.trimmingCharacters(in: .whitespaces)
        guard !trimmed.isEmpty else {
            // Search cleared — restart the cycle from the current index
            startHeroCycle()
            return
        }
        // Pause cycle while user is actively searching
        heroCycleTask?.cancel()
        guard FuzzySearch.compactForMatch(trimmed).count >= 3 else { return }
        let local = localFuzzyItems(query: trimmed, limit: 1).first
        if let local { hero = local }
    }

    // MARK: - Hero cycling

    /// Index of the banner's title in `heroSlides`, or nil when the banner shows something else (a search, an opened title).
    var heroSlideIndex: Int? { hero.flatMap { h in heroSlides.firstIndex { $0.id == h.id } } }

    /// Shows one of the banner's titles (a tapped dot) and starts its ten seconds again.
    func showHeroSlide(_ index: Int) {
        guard heroSlides.indices.contains(index) else { return }
        heroCycleIndex = index
        heroSlideProgress = 0
        withAnimation(.easeOut(duration: 0.9)) { hero = heroSlides[index] }
        startHeroCycle()
    }

    /// Cycles the banner through `heroSlides`, ten seconds each, shown as the active dot filling up.
    /// Never includes recents — the LastWatchedCard handles those.
    ///
    /// The clock stops while the viewer touches the banner, while the player sheet is open (no visible
    /// banner, no wasted image loads) and with Reduce Motion on (moving content must be able to stay put).
    /// It waits for the next title's picture and blur before moving on, so the next slide appears complete.
    private func startHeroCycle() {
        heroCycleTask?.cancel()
        heroCycleTask = Task { @MainActor [weak self] in
            let tick = 0.25
            while !Task.isCancelled {
                try? await Task.sleep(nanoseconds: UInt64(tick * 1_000_000_000))
                guard !Task.isCancelled, let self else { return }
                // A title that isn't one of the slides (one just watched, a search) also gets its ten seconds,
                // then the banner goes back to the slides.
                guard !isPlayerPresented, !heroHeld, !UIAccessibility.isReduceMotionEnabled, !UIAccessibility.isVoiceOverRunning,
                      !heroSlides.isEmpty, heroSlides.count > 1 || heroSlideIndex == nil else { continue }
                let allItems = heroSlides
                let nextIndex = heroSlideIndex.map { ($0 + 1) % allItems.count } ?? min(heroCycleIndex, allItems.count - 1)
                let nextItem = allItems[nextIndex]

                if heroSlideProgress < 1 {
                    // As a slide starts, start getting the next one's picture and blur ready.
                    if heroSlideProgress == 0 {
                        Task { _ = await AmbientArtwork.banner(for: nextItem) }
                    }
                    withAnimation(.linear(duration: tick)) {
                        heroSlideProgress = min(1, heroSlideProgress + tick / CatalogViewModel.heroSlideSeconds)
                    }
                    continue
                }

                // Moves on only once the next picture and its blur are ready (or couldn't be had), so the next slide
                // never comes in blank or without its blur. Joins the download started above if it's still running.
                _ = await AmbientArtwork.banner(for: nextItem)

                guard !Task.isCancelled, !isPlayerPresented, !heroHeld else { continue }

                heroCycleIndex = nextIndex
                heroSlideProgress = 0
                withAnimation(.easeOut(duration: 0.9)) {
                    hero = nextItem
                }
            }
        }
    }

    // MARK: - Search

    func debounceSearch(_ value: String) {
        searchQuery = value
        searchDebounceTask?.cancel()

        let trimmed = value.trimmingCharacters(in: .whitespaces)
        if trimmed.isEmpty {
            isSearching = false
            searchItems = []
            // Restore hero to wherever the cycle currently is — don't snap
            // back to item 0. startHeroCycle() owns this, not debounceSearch.
            startHeroCycle()
            return
        }

        // Mark as searching immediately for UI feedback.
        // Do NOT run previewHero here — it does synchronous fuzzy matching
        // across every loaded item on the main thread and is the cause of
        // per-keystroke lag. It runs inside the debounced task instead.
        isSearching = true
        heroCycleTask?.cancel()

        searchDebounceTask = Task { @MainActor in
            try? await Task.sleep(nanoseconds: 700_000_000)
            guard !Task.isCancelled else { return }
            // Now safe to do the fuzzy preview — debounce has settled
            previewHero(fromQueryPreview: trimmed)
            await runSearch(value)
        }
    }

    private func localFuzzyItems(query: String, limit: Int = 12, year: String = "") -> [MediaItem] {
        guard FuzzySearch.compactForMatch(query).count >= 3 else { return [] }
        return Array(FuzzySearch.rankAndFilter(items: allKnownItems(), query: query, year: year).prefix(limit))
    }

    @MainActor
    func runSearch(_ query: String) async {
        searchTask?.cancel()
        searchQuery = query
        searchGeneration += 1
        let generation = searchGeneration

        let trimmed = query.trimmingCharacters(in: .whitespaces)
        guard !trimmed.isEmpty else {
            isSearching = false
            searchItems = []
            return
        }

        let parsed = FuzzySearch.parseSearchQuery(trimmed)
        // previewHero is already called by debounceSearch before runSearch
        // is invoked — no need to run it again here (double fuzzy scan).

        guard !store.credential.trimmingCharacters(in: .whitespaces).isEmpty else {
            isSearching = false
            searchItems = []
            return
        }
        guard FuzzySearch.compactForMatch(parsed.titleQuery).count >= 2 else {
            isSearching = false
            searchItems = []
            return
        }

        let task = Task { [weak self] () -> [MediaItem] in
            guard let self else { return [] }
            do {
                let raw = try await client.list("/search/multi", credential: store.credential, query: ["query": parsed.titleQuery, "include_adult": "false", "page": "1"])
                let rawItems = raw.compactMap { $0.normalized() }.filter { !$0.isAnime }

                var items = FuzzySearch.rankAndFilter(items: rawItems, query: parsed.titleQuery, year: parsed.year)

                if items.isEmpty {
                    let localItems = localFuzzyItems(query: parsed.titleQuery, year: parsed.year)
                    if let bestLocal = localItems.first {
                        if let fuzzyRaw = try? await client.list("/search/multi", credential: store.credential, query: ["query": bestLocal.title, "include_adult": "false", "page": "1"]) {
                            let fuzzyItems = fuzzyRaw.compactMap { $0.normalized() }
                            let cleaned = FuzzySearch.rankAndFilter(items: fuzzyItems, query: bestLocal.title, year: parsed.year, threshold: 0.72)
                            var seen = Set<String>()
                            items = (localItems + cleaned).filter { seen.insert($0.id).inserted }
                        } else {
                            items = localItems
                        }
                    }
                }
                return items
            } catch {
                let localItems = localFuzzyItems(query: parsed.titleQuery, year: parsed.year)
                return localItems
            }
        }
        searchTask = task
        let result = await task.value
        // Discard stale results: if searchGeneration advanced while we were
        // awaiting, a newer runSearch call has already taken over.
        guard searchGeneration == generation else { return }
        isSearching = false
        searchItems = result
        if let first = result.first { hero = first }
        // Save to history after a successful search with results
        if !result.isEmpty {
            store.addSearchHistory(searchQuery.trimmingCharacters(in: .whitespaces))
        }
    }

    func commitSearch(openBest: Bool) async {
        searchDebounceTask?.cancel()
        let query = searchQuery.trimmingCharacters(in: .whitespaces)
        guard !query.isEmpty else {
            await runSearch("")
            return
        }
        // Do NOT save history here — runSearch saves after a successful
        // (non-empty) result, which avoids persisting zero-result queries.
        await runSearch(query)
        if openBest, let best = searchItems.first {
            await open(best)
        } else if openBest {
            showToast("Nothing found")
        }
    }

    // MARK: - Opening content / player

    /// `askAboutDownload`: when the movie or episode is downloaded and there's no connection, or only mobile data,
    /// the viewer is asked whether to play the downloaded copy (on Wi-Fi it streams as usual).
    @MainActor
    func open(_ item: MediaItem, askAboutDownload: Bool = true) async {
        // A party viewer opening their own pick leaves the party: ask first.
        // Room-driven opens (loadPartyMedia) never ask.
        let key = partyKey(for: item, season: item.resumeSeason, episode: item.resumeEpisode)
        if askAboutDownload || !isPlayerPresented {
            guard await PartySession.shared.confirmLeave("Opening \(item.title)", mediaKey: key) else { return }
        }
        offlineDownload = nil
        offlinePrompt = nil
        // The new title replaces whatever the mini player was showing.
        MiniPlayerCenter.shared.release(playerManager)
        heroCycleTask?.cancel()
        selected = item
        hero = item
        tvDetails = nil
        selectedSeason = nil
        selectedEpisode = nil
        episodes = []
        // A new title starts on the first server the viewer can see.
        currentServerIndex = shownServerIndices.first ?? 0
        currentStreamURL = nil
        currentNativeVideoURL = nil
        nativeSources = []
        selectedNativeSourceIndex = 0
        isResolvingStream = false
        streamResolutionTask?.cancel()
        playerManager.cleanup()
        playerManager.setNowPlayingMetadata(title: item.title, subtitle: nil, artworkURL: item.posterURL)
        cast = []
        resumeIntent = true
        isPlayerPresented = true

        if askAboutDownload {
            let offline = !ConnectionMonitor.shared.isOnline
            let downloads = OfflineStore.shared
            let saved = downloads.finished(item, season: item.resumeSeason, episode: item.resumeEpisode)
                ?? (offline && item.type == .tv ? downloads.downloads(of: item.id).first { $0.state == .done } : nil)
            if let saved, offline || ConnectionMonitor.shared.kind != .wifi {
                offlinePrompt = OfflinePrompt(download: saved, offline: offline)
                return
            }
        }
        // Cancel any in-flight cast fetch, otherwise a slow response for a
        // previously-opened title can overwrite the cast of this one.
        castTask?.cancel()
        castTask = Task { await loadCast(for: item) }

        if item.type == .movie {
            store.addRecent(item)
            startPlaybackForCurrentSelection()
            return
        }

        isLoadingEpisodes = true
        episodeErrorMessage = nil
        do {
            let details = try await client.tvDetails(id: item.tmdbId, credential: store.credential)
            tvDetails = details
            let seasons = details.usableSeasons
            guard let firstSeason = seasons.first else {
                throw TMDBError.decoding
            }
            let targetSeasonNumber = item.resumeSeason ?? firstSeason.seasonNumber
            await selectSeason(targetSeasonNumber, preferredEpisode: item.resumeEpisode, leaveAction: nil)
        } catch {
            isLoadingEpisodes = false
            episodeErrorMessage = error.localizedDescription
        }
    }

    /// Opens a title directly from a TMDB id, used for deep links (Universal
    /// Links / custom URL scheme), mirroring `openContentByTmdbId`. Tries
    /// movie first, falls back to tv, same as the JS version.
    @MainActor
    func openByTMDBId(_ id: String) async {
        guard !store.credential.trimmingCharacters(in: .whitespaces).isEmpty else { return }
        if let movie = try? await client.detail(type: .movie, tmdbId: id, credential: store.credential) {
            await open(movie)
            return
        }
        if let tv = try? await client.detail(type: .tv, tmdbId: id, credential: store.credential) {
            await open(tv)
            return
        }
        showToast("Couldn’t find this title")
    }

    /// `leaveAction` names the change in the "leave the party?" question;
    /// nil when the caller already asked (or the room asked for it).
    @MainActor
    func selectSeason(_ seasonNumber: Int, preferredEpisode: Int? = nil,
                      leaveAction: String? = "Choosing another season") async {
        guard let details = tvDetails,
              let seasonMeta = details.usableSeasons.first(where: { $0.seasonNumber == seasonNumber }),
              let tvId = selected?.tmdbId, !tvId.isEmpty else {
            // Clear the spinner, otherwise `open()` leaves it spinning forever.
            isLoadingEpisodes = false
            return
        }
        if let leaveAction, let item = selected {
            let key = partyKey(for: item, season: seasonNumber, episode: preferredEpisode)
            guard await PartySession.shared.confirmLeave(leaveAction, mediaKey: key) else { return }
        }

        selectedSeason = seasonMeta
        episodeQuery = ""
        isLoadingEpisodes = true
        // A failed load before (Try Again) shouldn't stay on screen over this one.
        episodeErrorMessage = nil
        episodes = []

        do {
            let seasonDetails = try await client.season(tvId: tvId, seasonNumber: seasonNumber, credential: store.credential, schedule: details.schedule)
            // Inject seasonNumber into each episode so the NextEpisodeButton
            // can display "S2E1" without re-querying the season number.
            let fetchedEpisodes = (seasonDetails.episodes ?? []).map { ep -> Episode in
                var e = ep
                e.seasonNumber = seasonNumber
                return e
            }
            episodes = fetchedEpisodes
            isLoadingEpisodes = false

            if let target = fetchedEpisodes.first(where: { $0.episodeNumber == preferredEpisode }) ?? fetchedEpisodes.first {
                await selectEpisode(target, leaveAction: nil)
            }
        } catch {
            isLoadingEpisodes = false
            episodeErrorMessage = error.localizedDescription
        }
    }

    var filteredEpisodes: [Episode] {
        let query = FuzzySearch.normalizeForMatch(episodeQuery)
        guard !query.isEmpty else { return episodes }
        return episodes.filter { episode in
            let haystack = FuzzySearch.normalizeForMatch([
                String(episode.episodeNumber),
                episode.name ?? "",
                episode.overview ?? ""
            ].joined(separator: " "))
            return haystack.contains(query) || FuzzySearch.fuzzyScore(query: query, title: episode.name ?? "") >= 0.62
        }
    }

    /// The episode that comes after the currently-playing one in the loaded
    /// season. Returns nil when on the last episode of the last season, or
    /// when no episode is selected yet. The button uses this to offer
    /// "Play Next" without any extra network call.
    /// The season after the current one, when the current episode is the
    /// last in its season.
    private var nextSeason: SeasonSummary? {
        guard nextEpisode == nil, let current = selectedSeason, let details = tvDetails,
              let last = episodes.map(\.episodeNumber).max(),
              selectedEpisode?.episodeNumber == last else { return nil }
        return details.usableSeasons.first { $0.seasonNumber > current.seasonNumber }
    }

    /// Label for the player's Next Episode button, crossing seasons.
    var nextEpisodeLabel: String? {
        if isOffline {
            guard let e = nextOffline?.episode else { return nil }
            return "S\(e.season) · E\(e.episode)" + (e.name.isEmpty ? "" : " · \(e.name)")
        }
        if let next = nextEpisode {
            return "S\(next.seasonNumber ?? selectedSeason?.seasonNumber ?? 0) · E\(next.episodeNumber)"
                + (next.name.map { $0.isEmpty ? "" : " · \($0)" } ?? "")
        }
        if let season = nextSeason { return "S\(season.seasonNumber) · E1" }
        return nil
    }

    func playNextEpisode() async {
        guard let item = selected else { return }
        if isOffline {
            guard let next = nextOffline else { return }
            let key = partyKey(for: item, season: next.episode?.season, episode: next.episode?.episode)
            guard await PartySession.shared.confirmLeave("Playing the next episode", mediaKey: key) else { return }
            playOffline(next)
            return
        }
        if let next = nextEpisode {
            let key = partyKey(for: item, season: next.seasonNumber ?? selectedSeason?.seasonNumber, episode: next.episodeNumber)
            guard await PartySession.shared.confirmLeave("Playing the next episode", mediaKey: key) else { return }
            await selectEpisode(next, leaveAction: nil)
        } else if let season = nextSeason {
            let key = partyKey(for: item, season: season.seasonNumber, episode: 1)
            guard await PartySession.shared.confirmLeave("Playing the next episode", mediaKey: key) else { return }
            await selectSeason(season.seasonNumber, leaveAction: nil)
        }
    }

    var nextEpisode: Episode? {
        guard let current = selectedEpisode else { return nil }
        let sorted = episodes.sorted { $0.episodeNumber < $1.episodeNumber }
        guard let idx = sorted.firstIndex(where: { $0.id == current.id }),
              idx + 1 < sorted.count else { return nil }
        return sorted[idx + 1]
    }

    /// The regular server the user last picked. Changing episode must NOT
    /// silently drop back to server 0.
    private var activeServer: StreamServer? {
        if store.servers.indices.contains(currentServerIndex) {
            return store.servers[currentServerIndex]
        }
        return store.servers.first
    }

    /// Positions in `store.servers` the viewer sees: the Torrentio server only once Real-Debrid or a Vela Tunnel is linked.
    var shownServerIndices: [Int] { store.servers.shownIndices }

    /// The current server under the name the viewer sees ("Real Debrid" or "Vela Server" for the Torrentio server).
    var currentServerLabel: String {
        store.servers.indices.contains(currentServerIndex) ? store.servers[currentServerIndex].shownName : "Select"
    }

    var currentServerName: String {
        store.servers.indices.contains(currentServerIndex) ? store.servers[currentServerIndex].name : "Select"
    }

    /// The computer is playing a different episode of this show (it resumed
    /// from its own, newer place): move the phone's selection to match
    /// without sending another play command.
    func followRemote(_ state: RemoteState) async {
        guard let item = selected, item.type == .tv, state.open,
              state.itemKey == "\(item.type.rawValue):\(item.tmdbId)",
              let s = state.season, let e = state.episode else { return }
        if selectedSeason?.seasonNumber == s, selectedEpisode?.episodeNumber == e { return }
        if selectedSeason?.seasonNumber != s,
           let meta = tvDetails?.usableSeasons.first(where: { $0.seasonNumber == s }) {
            selectedSeason = meta
            if let details = try? await client.season(tvId: item.tmdbId, seasonNumber: s, credential: store.credential, schedule: tvDetails?.schedule) {
                episodes = (details.episodes ?? []).map { ep -> Episode in
                    var x = ep
                    x.seasonNumber = s
                    return x
                }
            }
        }
        if let ep = episodes.first(where: { $0.episodeNumber == e }) { selectedEpisode = ep }
    }

    /// `leaveAction`: see `selectSeason`.
    @MainActor
    func selectEpisode(_ episode: Episode, leaveAction: String? = "Choosing another episode") async {
        if let leaveAction, let item = selected {
            let key = partyKey(for: item, season: episode.seasonNumber ?? selectedSeason?.seasonNumber, episode: episode.episodeNumber)
            guard await PartySession.shared.confirmLeave(leaveAction, mediaKey: key) else { return }
        }
        selectedEpisode = episode
        guard let item = selected, let season = selectedSeason else { return }
        let episodeLabel = "S\(season.seasonNumber) · E\(episode.episodeNumber)"
        let subtitle = episode.name.map { "\(episodeLabel) · \($0)" } ?? episodeLabel
        playerManager.setNowPlayingMetadata(title: item.title, subtitle: subtitle, artworkURL: item.posterURL)
        store.addRecent(item, season: season.seasonNumber, episode: episode.episodeNumber, episodeTitle: episode.name)
        startPlaybackForCurrentSelection()
    }

    @MainActor
    func switchServer(to index: Int) {
        guard selected != nil, store.servers.indices.contains(index) else { return }
        currentServerIndex = index
        startPlaybackForCurrentSelection()
        showToast("Switched to \(currentServerLabel)")
    }

    /// Builds the stream for the selected movie / episode on the current
    /// server, or hands it to the paired computer when that's the target.
    func startPlaybackForCurrentSelection() {
        if let download = offlineDownload { playOffline(download); return }
        streamErrorDismissed = false
        guard let item = selected else { return }
        rejectedNativeStreamURLs.removeAll()
        cacheBypassURLs.removeAll()
        PartySession.shared.localMediaChanged()
        if DeviceLink.shared.routesPlayback {
            if item.type == .tv && (selectedSeason == nil || selectedEpisode == nil) { return }
            streamResolutionTask?.cancel()
            isResolvingStream = false
            playerManager.cleanup()
            currentStreamURL = nil
            currentNativeVideoURL = nil
            nativeSources = []
            var extra: [String: Any] = ["server": activeServer?.name ?? ""]
            // Opened via Resume / Continue watching rather than a chosen
            // episode: the computer keeps its own place if it's newer.
            if resumeIntent { extra["resume"] = true }
            resumeIntent = false
            if item.type == .tv, let season = selectedSeason, let episode = selectedEpisode {
                extra["season"] = season.seasonNumber
                extra["episode"] = episode.episodeNumber
                extra["episodeTitle"] = episode.name ?? ""
            }
            DeviceLink.shared.playOnDesktop("play-tmdb", item: item, extra: extra)
            return
        }
        resumeIntent = false
        if item.type == .movie {
            currentStreamURL = activeServer?.movieURL(tmdbId: item.tmdbId)
        } else if let season = selectedSeason, let episode = selectedEpisode {
            currentStreamURL = activeServer?.tvURL(tmdbId: item.tmdbId, season: season.seasonNumber, episode: episode.episodeNumber)
        } else {
            return
        }
        resolvePlaybackURL()
    }

    func reloadPlayer() {
        if let download = offlineDownload { playOffline(download); return }
        if DeviceLink.shared.routesPlayback || currentStreamIsProvider {
            startPlaybackForCurrentSelection()
            return
        }
        let url = currentStreamURL
        rejectedNativeStreamURLs.removeAll()
        currentStreamURL = nil
        currentNativeVideoURL = nil
        nativeSources = []
        selectedNativeSourceIndex = 0
        playerManager.cleanup()
        Task { @MainActor in
            try? await Task.sleep(nanoseconds: 80_000_000)
            currentStreamURL = url
        }
    }

    /// What was buffered the last time this episode was watched, played at once while its stream is being found
    /// (Settings › Playback › Quick Resume). The stream, once found, takes over without a restart.
    private func startFromResumeCache() {
        guard ResumeCacheSetting.enabled, let item = selected else { return }
        let key = currentProgressID
        guard let local = playerManager.startFromResumeCache(
            progressId: key, startPosition: playbackResumePosition, mediaTitle: item.title,
            subtitle: nowPlayingEpisodeSubtitle, artworkURL: item.posterURL) else { return }
        playerManager.onProgressUpdate = { [weak self] position, duration in
            self?.recordPlaybackProgress(position: position, duration: duration, progressID: key)
        }
        currentNativeVideoURL = local
    }

    private func resolvePlaybackURL() {
        currentNativeVideoURL = nil
        streamErrorMessage = nil
        streamResolutionTask?.cancel()
        if activeServer?.isTorrentio == true {
            resolveTorrentio()
            return
        }
        isResolvingStream = true
        guard let pageURL = currentStreamURL else { return }
        startFromResumeCache()
        streamResolutionTask = Task { @MainActor [weak self] in
            let mode = await StreamURLExtractor.determinePlaybackMode(for: pageURL)
            guard let self, !Task.isCancelled, self.currentStreamURL == pageURL else { return }
            self.isResolvingStream = false
            switch mode {
            case .native(let sources):
                self.nativeSources = sources
                let start = self.preferredSourceIndex()
                self.selectedNativeSourceIndex = start
                self.loadNativeSource(at: start)
            case .embed where self.currentStreamIsProvider:
                self.playerManager.cleanup()
                self.streamErrorMessage = "\(self.currentServerLabel) found no streams. Try another server."
            case .embed:
                self.playerManager.cleanup()
                if let item = self.selected {
                    self.playerManager.setNowPlayingMetadata(
                        title: item.title,
                        subtitle: self.nowPlayingEpisodeSubtitle,
                        artworkURL: item.posterURL
                    )
                }
            }
        }
    }

    /// `recommended`: the viewer picked the Recommended row, so this title stays on whatever is recommended.
    func switchNativeSource(to index: Int, recommended: Bool = false) {
        guard nativeSources.indices.contains(index) else { return }
        // A file above the tunnel password's cap: say why instead of playing it.
        if nativeSources[index].capped {
            if let message = capMessage { showToast(message) }
            return
        }
        PartySession.shared.personalReload()
        // Another file than the one the saved segments came from: they're not wanted any more.
        if let restored = restoredFile, nativeSources[index].release != restored.release { dropRestoredFile() }
        selectedNativeSourceIndex = index
        rememberSource(nativeSources[index], recommended: recommended)
        loadNativeSource(at: index)
    }

    // MARK: - Remembered source (one per movie / show)

    /// "movie:<tmdbId>" or "tv:<tmdbId>": the whole show, not the episode.
    private var sourcePreferenceKey: String? {
        selected.map { "\($0.type.rawValue):\($0.tmdbId)" }
    }

    /// Which source a server's stream is, the same on every resolve (not its address: tokens change). See the resume
    /// cache.
    private func sourceID(_ source: StreamURLExtractor.ResolvedStream) -> String {
        ["tmdb", activeServer?.id.uuidString ?? "", source.name, source.audio ?? "", source.quality ?? ""].joined(separator: "|")
    }

    /// The source closest to the one last chosen for this title on this server, else the top one.
    private func preferredSourceIndex() -> Int {
        // The saved copy playing came from one of these: carry on with that one.
        if let saved = playerManager.waitingSourceID, let i = nativeSources.firstIndex(where: { sourceID($0) == saved }) { return i }
        let wanted = rememberedSourceIndex()
        // A file the tunnel password's cap rules out is never picked for the viewer.
        if nativeSources.indices.contains(wanted), nativeSources[wanted].capped {
            return nativeSources.firstIndex { !$0.capped } ?? 0
        }
        return wanted
    }

    /// Set while this title is on "Recommended": every episode plays what is recommended for the connection.
    private(set) var recommendedMode = false

    private func rememberedSourceIndex() -> Int {
        var preference: SourcePreference?
        if let key = sourcePreferenceKey, let server = activeServer, let saved = SourcePreferences.load(key),
           saved.server == SourcePreferences.serverKey(server.base) {
            preference = saved
        }
        // Torrentio's files go to what is recommended unless the viewer picked a particular file.
        let isTorrentioList = nativeSources.contains { $0.appleCompatible != nil }
        if isTorrentioList, preference == nil || preference?.recommended == true,
           let top = SourceMenu.recommendedIndex(in: nativeSources, connection: StreamConnection.current()) {
            recommendedMode = preference?.recommended == true
            return top
        }
        recommendedMode = false
        guard let preference else { return 0 }
        return SourcePreferences.closest(in: nativeSources, to: preference) ?? 0
    }

    /// The source list as the player shows it: grouped and with bitrates (see `SourceMenu`). Kept until the
    /// list, the Apple-player setting or the remembered choice changes, since the player redraws often.
    var sourceMenuEntries: [SourceMenuEntry] {
        let connection = StreamConnection.current()
        let signature = "\(nativeSources.count)|\(nativeSources.first?.id ?? "")|\(RemuxService.enabled)|\(SegmentScanSetting.current.rawValue)|\(sourceMenuRevision)|\(nativeSources.filter(\.capped).count)|\(connection.kind.rawValue)|\(connection.hdrDisplay)"
        if let cached = sourceMenuCache, cached.signature == signature { return cached.entries }
        var remembered: SourcePreference?
        if let key = sourcePreferenceKey, let server = activeServer, let saved = SourcePreferences.load(key),
           saved.server == SourcePreferences.serverKey(server.base) {
            remembered = saved
        }
        let entries = SourceMenu.entries(for: nativeSources, remembered: remembered, connection: connection)
        sourceMenuCache = (signature, entries)
        return entries
    }
    @ObservationIgnored private var sourceMenuCache: (signature: String, entries: [SourceMenuEntry])?
    @ObservationIgnored private var sourceMenuRevision = 0

    /// The viewer chose `source`: remember it for this movie / show.
    private func rememberSource(_ source: StreamURLExtractor.ResolvedStream, recommended: Bool = false) {
        sourceMenuRevision += 1
        recommendedMode = recommended
        guard let key = sourcePreferenceKey, let server = activeServer else { return }
        SourcePreferences.save(SourcePreference(server: SourcePreferences.serverKey(server.base), name: source.name,
                                                release: String(source.release.prefix(1000)),
                                                recommended: recommended ? true : nil), for: key)
    }

    /// Everything the full-screen page about one file shows.
    func sourceDetail(for index: Int) -> SourceDetailModel? {
        guard nativeSources.indices.contains(index) else { return nil }
        let source = nativeSources[index]
        let facts = SourceRating.parse(source.name)
        let connection = StreamConnection.current()
        return SourceDetailModel(
            id: index, name: source.name, release: source.release, facts: facts, mbps: source.bitrateMbps,
            quality: SourceRating.rateQuality(facts, mbps: source.bitrateMbps), speed: SourceRating.rateSpeed(source.bitrateMbps, kind: connection.kind),
            segments: SourceMenu.segmentsSupported(source), appleCompatible: source.appleCompatible,
            usesAppleSetting: RemuxService.enabled, capped: source.capped, capMessage: capMessage,
            connection: connection,
            play: { [weak self] in self?.switchNativeSource(to: index) })
    }

    private func loadNativeSource(at index: Int) {
        guard nativeSources.indices.contains(index) else { return }
        let source = nativeSources[index]
        if Torrentio.isResolveLink(source.url) {
            prepareTorrentioSource(at: index)
            return
        }
        // This episode's saved bytes are playing (or being opened): when this is the file they came from, its link
        // goes to that session and nothing restarts. Another file replaces them.
        if let restored = restoredFile {
            if restored.link != nil {
                // Already given its link: this is a fresh load (a reload, another choice).
                restoredTask?.cancel()
                restoredFile = nil
            } else if source.usesMPV, !source.release.isEmpty, source.release == restored.release {
                attachRestoredFile(source, index: index)
                return
            } else {
                RemuxLog.shared.add("quick resume: another file was picked; the saved copy stops")
                dropRestoredFile()
            }
        }
        // Flush the previous item while its progress callback still carries
        // its own movie or episode ID. (An episode playing from its saved copy while its stream was being
        // found keeps playing: the stream is handed to the cache, see `VideoPlayerManager.load`.)
        if !playerManager.isWaitingForSource(progressId: currentProgressID) { playerManager.cleanup() }
        remuxSessionID = nil
        // Torrentio files: Apple's player, through a local repackaged stream, when
        // that's turned on and it hasn't failed for this file. Otherwise mpv.
        if source.usesMPV, RemuxService.enabled, !remuxFallbackURLs.contains(source.url) {
            startRemuxPlayback(source: source, index: index)
            return
        }
        beginPlayback(source, remux: nil)
    }

    // MARK: - Resume cache (Torrentio files)

    /// The saved bytes of this episode's file, playing while the list of files is fetched and the file's link found.
    /// `id` is the file session; `link` the file's address once found; `player` is "mpv" or "apple" (the phone's converter reading the saved bytes).
    @ObservationIgnored private var restoredFile: (id: String, release: String, player: String, link: URL?)?
    @ObservationIgnored private var restoredTask: Task<Void, Never>?
    /// Subtitles for the saved copy: the file's own tracks (Apple's player), and the ones that come with its link.
    @ObservationIgnored private var restoredSubtitles: (file: [ExternalSubtitle], extra: [ExternalSubtitle]) = ([], [])

    private func applyRestoredSubtitles() {
        let all = restoredSubtitles.file + restoredSubtitles.extra
        if !all.isEmpty { playerManager.setExternalSubtitles(all, autoSelect: false) }
    }

    /// Files that failed while being read through the quick resume: played directly from then on.
    @ObservationIgnored private var cacheBypassURLs: Set<URL> = []

    /// The saved copy is on screen.
    private var restoredFilePlaying: Bool {
        guard let restored = restoredFile else { return false }
        return playerManager.fileCacheID == restored.id && playerManager.hasPlayback
    }

    /// What was downloaded and not yet played the last time this episode was watched plays at once, while the list of
    /// files is fetched and the file found (Settings › Playback › Quick Resume). Its link goes to the same session later,
    /// so playback carries on from it without a restart.
    private func startFromFileCache() {
        // Whatever was restored for another episode is over.
        restoredTask?.cancel()
        restoredTask = nil
        restoredFile = nil
        restoredSubtitles = ([], [])
        guard ResumeCacheSetting.enabled, let item = selected else { return }
        let key = currentProgressID
        let start = playbackResumePosition
        guard let meta = FileCacheSession.savedMeta(key: key, position: start), !meta.release.isEmpty,
              meta.player == "mpv" || (meta.player == "apple" && RemuxService.enabled),
              let started = FileCacheService.shared.instantNow(key: key, position: start) else { return }
        restoredFile = (started.id, meta.release, meta.player, nil)
        let title = item.title
        let subtitle = nowPlayingEpisodeSubtitle
        let artwork = item.posterURL
        if meta.player == "mpv" {
            playerManager.loadWithMPV(url: started.url, startPosition: start, progressId: key, mediaTitle: title, subtitle: subtitle, artworkURL: artwork)
            playerManager.useFileCache(id: started.id, key: key, saved: true, waiting: true, origin: nil)
            playerManager.onProgressUpdate = { [weak self] position, duration in
                self?.recordPlaybackProgress(position: position, duration: duration, progressID: key)
            }
            currentNativeVideoURL = started.url
            configureIntroSkip(progressID: key)
            return
        }
        // Apple's player: the phone's converter reads the saved bytes (header, index, then the part to play) from disk.
        var languages = ["en"]
        if let code = playerManager.titleAudioLanguage { languages.insert(code, at: 0) }
        let preferred = languages
        restoredTask = Task { @MainActor [weak self] in
            do {
                let opened = try await RemuxService.shared.open(url: started.url, preferredLanguages: preferred, startPosition: start)
                guard let self, !Task.isCancelled, self.restoredFile?.id == started.id, self.currentProgressID == key else {
                    RemuxService.shared.close(opened.id)
                    return
                }
                self.playerManager.load(url: opened.playlist, startPosition: start, progressId: key, mediaTitle: title, subtitle: subtitle,
                                        artworkURL: artwork, timelineBase: RemuxSession.timelineBase, soundURL: opened.soundPlaylist)
                let sessionID = opened.id
                // After `load`, whose own cleanup would close the session this item plays from.
                self.playerManager.onCleanup = { RemuxService.shared.close(sessionID) }
                // The file's link may have been found while the converter was opening the saved bytes.
                let link = self.restoredFile?.link
                self.playerManager.useFileCache(id: started.id, key: key, saved: true, waiting: link == nil, origin: link)
                self.playerManager.onProgressUpdate = { [weak self] position, duration in
                    self?.recordPlaybackProgress(position: position, duration: duration, progressID: key)
                }
                self.remuxSessionID = sessionID
                self.currentNativeVideoURL = link ?? opened.playlist
                self.restoredSubtitles.file = opened.subtitles.map { ExternalSubtitle(label: $0.label, url: $0.url, referer: "") }
                // Before the subtitles: a remembered track is selected as they're applied, and the sync checks for a
                // source when that track's text arrives. (`load` above cleared the last one.)
                self.playerManager.subtitleSyncSource = self.syncSource(for: opened)
                self.applyRestoredSubtitles()
                self.configureIntroSkip(progressID: key)
            } catch {
                RemuxLog.shared.add("quick resume: the saved copy couldn’t be opened (\(error.localizedDescription))")
                FileCacheService.shared.discard(started.id)
                guard let self, self.restoredFile?.id == started.id else { return }
                self.restoredFile = nil
            }
        }
    }

    /// The saved copy's own file: its link goes to the session that is playing (which reads on from it).
    private func attachRestoredFile(_ source: StreamURLExtractor.ResolvedStream, index: Int) {
        guard let restored = restoredFile else { return }
        FileCacheService.shared.attach(restored.id, url: source.url)
        restoredFile?.link = source.url
        if playerManager.fileCacheID == restored.id {
            playerManager.fileCacheAttached(origin: source.url)
            // The list knows the file by this address (segment recording picks the playing file by it).
            currentNativeVideoURL = source.url
        }
        isResolvingStream = false
        streamErrorMessage = nil
        // The rest of the file's subtitles (SubDL / OpenSubtitles) come with its link.
        restoredSubtitles.extra = source.subtitles
        if playerManager.fileCacheID == restored.id { applyRestoredSubtitles() }
        playerManager.onReloadRequested = { [weak self] in self?.reloadCurrentSource() }
        RemuxLog.shared.add("quick resume: the saved copy’s file was found; it carries on from it")
        // If it turns out not to be the same file, the saved bytes stop and the file plays normally.
        let id = restored.id
        Task { @MainActor [weak self] in
            for _ in 0..<15 {
                try? await Task.sleep(nanoseconds: 2_000_000_000)
                guard let self, self.restoredFile?.id == id else { return }
                if let reason = await FileCacheService.shared.failure(id) {
                    RemuxLog.shared.add("quick resume: \(reason); playing the file without the saved copy")
                    self.dropRestoredFile()
                    self.loadNativeSource(at: index)
                    return
                }
            }
            if self?.restoredFile?.id == id { self?.restoredFile = nil }
        }
    }

    /// The saved copy stops (another file, or it couldn't play).
    private func dropRestoredFile() {
        guard let restored = restoredFile else { return }
        restoredFile = nil
        restoredTask?.cancel()
        restoredTask = nil
        if playerManager.fileCacheID == restored.id {
            playerManager.cleanup()
            remuxSessionID = nil
            currentNativeVideoURL = nil
        } else {
            FileCacheService.shared.discard(restored.id)
        }
    }

    /// The listed file the saved bytes came from, if the list has it.
    private func restoredSourceIndex() -> Int? {
        guard let restored = restoredFile, !restored.release.isEmpty else { return nil }
        return nativeSources.firstIndex { $0.release == restored.release && !$0.capped }
    }

    /// Opens the file for the Apple player (a few seconds), then plays it. Any
    /// failure falls back to mpv for this file.
    private func startRemuxPlayback(source: StreamURLExtractor.ResolvedStream, index: Int) {
        currentNativeVideoURL = nil
        streamErrorMessage = nil
        isResolvingStream = true
        let key = currentProgressID
        var languages = ["en"]
        if let code = playerManager.titleAudioLanguage { languages.insert(code, at: 0) }
        let preferred = languages
        let resumeAt = playbackResumePosition
        // With the resume cache on, the converter reads the file through it, which keeps what it downloads.
        let cache = cacheBypassURLs.contains(source.url) ? nil
            : FileCacheService.shared.beginNow(key: key, url: source.url, position: resumeAt, release: source.release, player: "apple")
        let readURL = cache?.url ?? source.url
        streamResolutionTask = Task { @MainActor [weak self] in
            do {
                let opened = try await RemuxService.shared.open(url: readURL, preferredLanguages: preferred, startPosition: resumeAt)
                guard let self, !Task.isCancelled, self.currentProgressID == key,
                      self.nativeSources.indices.contains(index), self.nativeSources[index].url == source.url else {
                    RemuxService.shared.close(opened.id)
                    if let cache { FileCacheService.shared.finishLater(cache.id, position: resumeAt, duration: 0) }
                    return
                }
                self.isResolvingStream = false
                self.beginPlayback(source, remux: opened, fileCacheID: cache?.id)
            } catch {
                if let cache { FileCacheService.shared.discard(cache.id) }
                guard let self, !Task.isCancelled, self.currentProgressID == key,
                      self.nativeSources.indices.contains(index), self.nativeSources[index].url == source.url else { return }
                RemuxLog.shared.add("using mpv for this file: \(error.localizedDescription)")
                self.remuxFallbackURLs.insert(source.url)
                self.isResolvingStream = false
                self.loadNativeSource(at: index)
            }
        }
    }

    /// If Apple's player hasn't started the repackaged file after a while (it doesn't always report a
    /// failure: a stream it can't parse can just sit at 0:00), say so in the Player log and play the file in
    /// mpv instead.
    private func watchRemuxStart(source: StreamURLExtractor.ResolvedStream, sessionID: String) {
        Task { @MainActor [weak self] in
            let began = Date()
            var lastBytes = RemuxService.shared.downloadedBytes(sessionID) ?? 0
            var lastGrowth = Date()
            while !Task.isCancelled {
                try? await Task.sleep(nanoseconds: 3_000_000_000)
                guard let self, self.remuxSessionID == sessionID, self.currentNativeVideoURL == source.url else { return }
                // Started.
                guard self.playerManager.isLoading || self.playerManager.duration <= 0 else { return }
                let bytes = RemuxService.shared.downloadedBytes(sessionID) ?? lastBytes
                if bytes > lastBytes {
                    lastBytes = bytes
                    lastGrowth = Date()
                }
                // A slow start is fine while the file keeps arriving: giving up takes 15 s of nothing (after the
                // first 20 s), or a whole minute.
                let elapsed = Int(Date().timeIntervalSince(began))
                let quiet = Int(Date().timeIntervalSince(lastGrowth))
                guard (elapsed >= 20 && quiet >= 15) || elapsed >= 60 else { continue }
                RemuxLog.shared.add("Apple player hadn’t started after \(elapsed) s (nothing arrived for \(quiet) s, loading: \(self.playerManager.isLoading), length: \(Int(self.playerManager.duration)) s); using mpv for this file")
                self.remuxFallbackURLs.insert(source.url)
                self.loadNativeSource(at: self.selectedNativeSourceIndex)
                return
            }
        }
    }

    /// Opens the playing title again at the saved position (the app was away and its connection died, or playing
    /// produced nothing).
    private func reloadCurrentSource() {
        guard nativeSources.indices.contains(selectedNativeSourceIndex) else { return }
        loadNativeSource(at: selectedNativeSourceIndex)
    }

    /// Starts `source` in the player: through the local Apple-player stream when
    /// `remux` is given, otherwise mpv (Torrentio) or AVPlayer on its own URL.
    /// `fileCacheID`: the resume cache's session the converter reads the file through, if any.
    private func beginPlayback(_ source: StreamURLExtractor.ResolvedStream, remux: RemuxService.Opened?, fileCacheID: String? = nil) {
        currentNativeVideoURL = source.url
        let progressID = currentProgressID
        playerManager.onProgressUpdate = { [weak self] position, duration in
            self?.recordPlaybackProgress(position: position, duration: duration, progressID: progressID)
        }
        if let remux {
            playerManager.load(
                url: remux.playlist,
                startPosition: playbackResumePosition,
                progressId: progressID,
                mediaTitle: selected?.title,
                subtitle: nowPlayingEpisodeSubtitle,
                artworkURL: selected?.posterURL,
                timelineBase: RemuxSession.timelineBase,
                soundURL: remux.soundPlaylist
            )
            // After `load`, whose own cleanup would close the session this item plays from.
            let sessionID = remux.id
            playerManager.onCleanup = { RemuxService.shared.close(sessionID) }
            if let fileCacheID { playerManager.useFileCache(id: fileCacheID, key: progressID, saved: false, waiting: false, origin: source.url) }
            // Apple's player gave up on the stream: play the file in mpv now instead of waiting on 0:00.
            playerManager.onLocalStreamFailed = { [weak self] in
                guard let self, self.remuxSessionID == sessionID, self.currentNativeVideoURL == source.url else { return }
                RemuxLog.shared.add("Apple player couldn’t play this file; using mpv for it")
                self.remuxFallbackURLs.insert(source.url)
                self.loadNativeSource(at: self.selectedNativeSourceIndex)
            }
            remuxSessionID = sessionID
            watchRemuxStart(source: source, sessionID: sessionID)
        } else if source.usesMPV {
            // With the resume cache on, mpv reads the file through it, which keeps what it downloads.
            let cache = cacheBypassURLs.contains(source.url) ? nil
                : FileCacheService.shared.beginNow(key: progressID, url: source.url, position: playbackResumePosition,
                                                   release: source.release, player: "mpv")
            playerManager.loadWithMPV(
                url: cache?.url ?? source.url,
                startPosition: playbackResumePosition,
                progressId: progressID,
                mediaTitle: selected?.title,
                subtitle: nowPlayingEpisodeSubtitle,
                artworkURL: selected?.posterURL
            )
            if let cache { playerManager.useFileCache(id: cache.id, key: progressID, saved: false, waiting: false, origin: source.url) }
        } else {
            playerManager.load(
                url: source.url,
                requestHeaders: source.requestHeaders,
                httpCookies: source.httpCookies,
                startPosition: playbackResumePosition,
                progressId: progressID,
                mediaTitle: selected?.title,
                subtitle: nowPlayingEpisodeSubtitle,
                artworkURL: selected?.posterURL,
                sourceID: sourceID(source)
            )
        }
        // Torrentio files: if the app was away and the connection died, play opens the file again.
        if remux != nil || source.usesMPV {
            playerManager.onReloadRequested = { [weak self] in self?.reloadCurrentSource() }
        }
        // Subtitles: the file's own tracks (through the Apple player path), then the ones
        // side-loaded from SubDL / OpenSubtitles. `load` cleared the old ones.
        var subtitles = source.subtitles
        if let remux {
            subtitles = remux.subtitles.map { ExternalSubtitle(label: $0.label, url: $0.url, referer: "") } + subtitles
        }
        // Torrentio in the Apple player: third-party subtitles are lined up with the file from its local stream.
        if let remux { playerManager.subtitleSyncSource = syncSource(for: remux) }
        if !subtitles.isEmpty { playerManager.setExternalSubtitles(subtitles, autoSelect: false) }
        configureIntroSkip(progressID: progressID)
    }

    /// Where caption sync hears a Torrentio file playing in the Apple player: its local stream's sound, and the lines of
    /// its own full English track as the converter reads them (a better reference, and free). Set again after every
    /// `load`, which clears it.
    private func syncSource(for opened: RemuxService.Opened) -> SubtitleSync.Source {
        let sessionID = opened.id
        let own = opened.plan.subtitles.first { track in
            let label = track.label.lowercased()
            return label.contains("english") && !["forced", "signs", "songs", "commentary"].contains { label.contains($0) }
        }
        var ownLines: (() -> [SubtitleCue])?
        if let ordinal = own?.ordinal {
            ownLines = { RemuxService.shared.session(id: sessionID)?.cues(track: ordinal) ?? [] }
        }
        return SubtitleSync.Source(fps: opened.plan.fps, ownLines: ownLines,
                                   holdAhead: { RemuxService.shared.session(id: sessionID)?.holdableSeconds() })
    }

    /// TheIntroDB lookup for TMDB TV episodes (TMDB id + TMDB numbering).
    private func configureIntroSkip(progressID: String) {
        let store = store
        playerManager.autoSkipEnabled = { store.autoSkipIntro }
        playerManager.loadIntroOverride = { store.introOverrides[$0] }
        var fetch: (@Sendable (Double) async -> [SkipSegment])?
        var showKey: String?
        if let item = selected, item.type == .tv, let season = selectedSeason?.seasonNumber,
           let episode = selectedEpisode?.episodeNumber {
            let tmdbId = item.tmdbId
            let title = item.title
            let year = item.year
            let credential = store.credential
            showKey = "\(item.type.rawValue):\(item.tmdbId)"
            fetch = { duration in
                await IntroSkipService.shared.tv(tmdbId: tmdbId, title: title, year: year, season: season, episode: episode, duration: duration, credential: credential)
            }
        } else if let item = selected, item.type == .movie {
            let tmdbId = item.tmdbId
            let title = item.title
            let year = item.year
            let credential = store.credential
            fetch = { duration in
                await IntroSkipService.shared.movie(tmdbId: tmdbId, title: title, year: year, duration: duration, credential: credential)
            }
        }
        playerManager.configureIntroSkip(episodeKey: progressID, showKey: showKey, showTitle: selected?.title ?? "",
                                         streamSegments: [], fetch: fetch)
        applyTitleSettings()
    }

    // MARK: - Title settings

    /// Hands the title's saved settings to the player, and remembers where
    /// recorded segments are found.
    func applyTitleSettings() {
        guard let item = selected else { return }
        let store = store
        let titleKey = item.id
        playerManager.onRecordedSegmentFound = { id, episodeKey, start, videoDuration, speed in
            store.rememberSegmentMatch(titleKey: titleKey, segmentID: id, episodeKey: episodeKey,
                                       start: start, videoDuration: videoDuration, speed: speed)
        }
        playerManager.titleIsAnime = item.isAnime
        playerManager.applyTitleConfig(store.titleSettings[titleKey]?.playback(season: selectedSeason?.seasonNumber))
        updateCaptionVocabulary()
    }

    /// The title, its episode, cast and character names: generated
    /// captions get names right more often when told what to listen for.
    private func updateCaptionVocabulary() {
        var names: [String] = []
        if let item = selected { names.append(item.title) }
        if let episode = selectedEpisode?.name { names.append(episode) }
        for member in cast.prefix(30) {
            names.append(member.name)
            if let character = member.character?.split(separator: "/").first {
                let clean = character.trimmingCharacters(in: .whitespaces)
                if !clean.isEmpty, clean.count < 40 { names.append(clean) }
            }
        }
        var seen = Set<String>()
        playerManager.captionVocabulary = names.filter { seen.insert($0.lowercased()).inserted }
    }

    /// Everything Show / Movie Settings needs for the open title.
    func titleContext() -> TitleContext? {
        guard let item = selected else { return nil }
        let store = store
        let client = client
        var current: EpisodeRef?
        if item.type == .movie {
            current = EpisodeRef(id: "movie:\(item.tmdbId)", label: item.title, title: nil, season: nil, number: 1)
        } else if let season = selectedSeason?.seasonNumber, let episode = selectedEpisode {
            current = Self.episodeRef(item: item, season: season, episode: episode)
        }
        let loadedSeason = selectedSeason?.seasonNumber
        let loadedEpisodes = episodes
        let schedule = tvDetails?.schedule
        let webServer = webServerStream(item: item)
        return TitleContext(
            key: item.id,
            item: item,
            kind: TitleKind(item: item),
            playerManager: playerManager,
            seasons: tvDetails?.usableSeasons.map(\.seasonNumber) ?? [],
            currentSeason: loadedSeason,
            currentEpisode: current,
            loadEpisodes: { season in
                guard item.type == .tv else {
                    return [EpisodeRef(id: "movie:\(item.tmdbId)", label: item.title, title: nil, season: nil, number: 1)]
                }
                guard let season else { return [] }
                let list: [Episode]
                if season == loadedSeason, !loadedEpisodes.isEmpty {
                    list = loadedEpisodes
                } else {
                    list = (try? await client.season(tvId: item.tmdbId, seasonNumber: season, credential: store.credential, schedule: schedule))?.episodes ?? []
                }
                return list.map { Self.episodeRef(item: item, season: season, episode: $0) }
            },
            resolveStream: webServer,
            apply: { [weak self] in self?.applyTitleSettings() },
            openRecording: { [weak self] episode in
                await self?.recordingStream(for: episode, item: item, fallback: webServer)
            }
        )
    }

    // MARK: - Segment recorder streams

    /// A stream from the servers that have a web page behind them (not Torrentio), the server being
    /// watched first. Season suggestions use this, and the recorder when Torrentio can't be used.
    private func webServerStream(item: MediaItem) -> @MainActor (EpisodeRef) async -> StreamURLExtractor.ResolvedStream? {
        let store = store
        return { [weak self] episode in
            let preferred = self?.activeServer
            let servers = (preferred.map { [$0] } ?? []) + store.servers.filter { $0.id != preferred?.id }
            for server in servers where !server.isTorrentio {
                let url = item.type == .movie
                    ? server.movieURL(tmdbId: item.tmdbId)
                    : server.tvURL(tmdbId: item.tmdbId, season: episode.season ?? 1, episode: episode.number)
                guard let url else { continue }
                if let stream = await StreamURLExtractor.resolveStreams(for: url).first {
                    RemuxLog.shared.add("recorder opens \(server.name) (\(stream.url.host ?? "?"))")
                    return stream
                }
            }
            return nil
        }
    }

    /// What the segment recorder plays: on Torrentio, a Real-Debrid file repackaged on this phone (the very
    /// file playing, for the episode being watched; the closest match to it for any other episode), so the
    /// recording comes from the same kind of file the segment will be looked for in. Anything else, or when
    /// that fails, the web servers as before, with the reason shown on the recorder.
    private func recordingStream(for episode: EpisodeRef, item: MediaItem,
                                 fallback: @MainActor (EpisodeRef) async -> StreamURLExtractor.ResolvedStream?) async -> RecordingStream? {
        var reason: String?
        if activeServer?.isTorrentio == true {
            do {
                let file = try await torrentioRecordingFile(for: episode, item: item)
                var languages = ["en"]
                if let code = playerManager.titleAudioLanguage { languages.insert(code, at: 0) }
                let opened = try await RemuxService.shared.open(url: file.url, preferredLanguages: languages, role: .recorder)
                let sessionID = opened.id
                RemuxLog.shared.add("recorder opens Torrentio: \(file.name)")
                return RecordingStream(stream: StreamURLExtractor.ResolvedStream(id: sessionID, name: file.name, url: opened.playlist),
                                       timelineBase: RemuxSession.timelineBase,
                                       soundURL: opened.soundPlaylist,
                                       note: nil,
                                       close: { RemuxService.shared.close(sessionID) })
            } catch {
                reason = error.localizedDescription
                RemuxLog.shared.add("recorder can’t use Torrentio: \(error.localizedDescription)")
            }
        }
        guard let stream = await fallback(episode) else { return nil }
        let note = reason.map { _ in "Recording from another server, since this one couldn’t be opened." }
        return RecordingStream(stream: stream, note: note)
    }

    /// The Real-Debrid file to record from. The episode being watched uses the file that's playing; another
    /// episode gets the file most like it (same release, then group, then resolution: the player's own matching).
    private func torrentioRecordingFile(for episode: EpisodeRef, item: MediaItem) async throws -> (url: URL, name: String) {
        let playing = currentNativeVideoURL.flatMap { url in nativeSources.first { $0.url == url } }
        if episode.id == currentProgressID, let playing, !Torrentio.isResolveLink(playing.url) {
            return (playing.url, playing.name)
        }
        guard let token = RealDebrid.token() else { throw UserFacingError("Real-Debrid isn’t connected.") }
        guard let imdb = await client.imdbID(type: item.type, tmdbId: item.tmdbId, credential: store.credential) else {
            throw UserFacingError("TMDB has no IMDb id for this title, which Torrentio needs.")
        }
        let season: Int? = item.type == .tv ? (episode.season ?? 1) : nil
        let number: Int? = item.type == .tv ? episode.number : nil
        let found = try await Torrentio.sources(imdbId: imdb, season: season, episode: number, token: token)
        guard !found.isEmpty else { throw UserFacingError("Real-Debrid has no cached copy of \(episode.label).") }
        let listed = found.map { source -> StreamURLExtractor.ResolvedStream in
            var stream = StreamURLExtractor.ResolvedStream(id: source.url.absoluteString, name: source.name, url: source.url)
            stream.release = source.release
            return stream
        }
        let preference = playing.map { SourcePreference(server: "", name: $0.name, release: $0.release) }
            ?? sourcePreferenceKey.flatMap { SourcePreferences.load($0) }
        let index = SourcePreferences.closest(in: listed, to: preference) ?? 0
        let url = try await Torrentio.playableURL(for: found[index])
        return (url, found[index].name)
    }

    private static func episodeRef(item: MediaItem, season: Int, episode: Episode) -> EpisodeRef {
        EpisodeRef(id: "tv:\(item.tmdbId):\(season):\(episode.episodeNumber)",
                   label: "S\(season) · E\(episode.episodeNumber)",
                   title: episode.name, season: season, number: episode.episodeNumber)
    }

    private var nowPlayingEpisodeSubtitle: String? {
        guard let season = selectedSeason, let episode = selectedEpisode else { return nil }
        let number = "S\(season.seasonNumber) · E\(episode.episodeNumber)"
        guard let name = episode.name, !name.isEmpty else { return number }
        return "\(number) · \(name)"
    }

    private var currentProgressID: String {
        guard let item = selected else { return "movie:unknown" }
        if item.type == .tv, let season = selectedSeason, let episode = selectedEpisode {
            return "tv:\(item.tmdbId):\(season.seasonNumber):\(episode.episodeNumber)"
        }
        return "movie:\(item.tmdbId)"
    }

    var playbackResumePosition: Double {
        guard let progress = store.progress(for: currentProgressID),
              progress.position > 0, progress.progress < 0.95 else { return 0 }
        return progress.position
    }

    func recordPlaybackProgress(position: Double, duration: Double) {
        recordPlaybackProgress(position: position, duration: duration, progressID: currentProgressID)
    }

    func updateWebPlaybackPosition(_ position: Double, duration: Double, isPlaying: Bool) {
        playerManager.updateWebPlaybackPosition(position, duration: duration, isPlaying: isPlaying)
    }

    private func recordPlaybackProgress(position: Double, duration: Double, progressID: String) {
        guard position.isFinite, duration.isFinite, position >= 0, duration > 0 else { return }
        store.saveProgress(WatchProgress(
            id: progressID,
            position: position,
            duration: duration,
            lastWatchedAt: Date(),
            completed: position / duration >= 0.95
        ))
    }

    func adoptNativeStream(_ url: URL, cookies: [HTTPCookie]) {
        guard currentNativeVideoURL != url, !rejectedNativeStreamURLs.contains(url) else { return }
        let source = StreamURLExtractor.ResolvedStream(
            id: url.absoluteString,
            name: "Native stream",
            url: url,
            requestHeaders: ["User-Agent": StreamURLExtractor.userAgent],
            httpCookies: cookies
        )
        nativeSources = [source]
        selectedNativeSourceIndex = 0
        loadNativeSource(at: 0)
    }

    // MARK: - Torrentio (Real-Debrid)

    /// The listed Torrentio files, by their /resolve/ link (holds each
    /// file's release name, for matching subtitles).
    @ObservationIgnored private var torrentioSources: [URL: Torrentio.Source] = [:]
    /// OpenSubtitles' English subtitles for the current movie / episode.
    @ObservationIgnored private var torrentioSubtitles: [Torrentio.OpenSubtitle] = []
    /// SubDL's English subtitles for it, when a SubDL key is set.
    @ObservationIgnored private var torrentioSubDL: [SubDL.Candidate] = []

    /// Lists the Real-Debrid-cached files for the current movie / episode.
    /// Each file's playable link is only fetched when it's played.
    private func resolveTorrentio() {
        guard let item = selected else { return }
        playerManager.cleanup()
        guard let token = RealDebrid.token() else {
            isResolvingStream = false
            streamErrorMessage = "Connect Real-Debrid in Settings › Servers to use Torrentio."
            return
        }
        let numbers: (season: Int, episode: Int)?
        if item.type == .tv {
            guard let s = selectedSeason?.seasonNumber, let e = selectedEpisode?.episodeNumber else {
                isResolvingStream = false
                return
            }
            numbers = (s, e)
        } else {
            numbers = nil
        }
        let key = currentProgressID
        let type = item.type
        let tmdbId = item.tmdbId
        let credential = store.credential
        let client = client
        let serverName = currentServerLabel
        let episodeMinutes = selectedEpisode?.runtime
        // What was saved the last time plays now; the list below is fetched while it does.
        startFromFileCache()
        isResolvingStream = true
        streamResolutionTask = Task { @MainActor [weak self] in
            do {
                guard let imdb = await client.imdbID(type: type, tmdbId: tmdbId, credential: credential) else {
                    throw UserFacingError("TMDB has no IMDb id for this title, which Torrentio needs.")
                }
                async let subtitles = Torrentio.openSubtitles(imdbId: imdb, season: numbers?.season, episode: numbers?.episode)
                async let subdl = SubDL.search(imdbId: imdb, season: numbers?.season, episode: numbers?.episode)
                // The title's length, to turn each file's size into a bitrate.
                async let capLookup = VelaTunnel.currentCap()
                async let runtime = CatalogViewModel.runtimeMinutes(client: client, type: type, tmdbId: tmdbId,
                                                        credential: credential, episodeMinutes: episodeMinutes)
                let found = try await Torrentio.sources(imdbId: imdb, season: numbers?.season, episode: numbers?.episode, token: token)
                let subtitleList = await subtitles
                let subdlList = await subdl
                let minutes = await runtime
                let cap = await capLookup
                guard let self, !Task.isCancelled, self.currentProgressID == key else { return }
                guard !found.isEmpty else { throw UserFacingError(Self.notCachedMessage) }
                self.torrentioSubtitles = subtitleList
                self.torrentioSubDL = subdlList
                self.torrentioSources = Dictionary(found.map { ($0.url, $0) }, uniquingKeysWith: { a, _ in a })
                self.nativeSources = found.map {
                    var stream = StreamURLExtractor.ResolvedStream(id: $0.url.absoluteString, name: $0.name, url: $0.url)
                    stream.release = $0.release
                    stream.bitrateMbps = Torrentio.megabitsPerSecond(bytes: $0.sizeBytes, minutes: minutes)
                    stream.capped = VelaTunnel.exceedsCap(mbps: stream.bitrateMbps, cap: cap)
                    stream.appleCompatible = $0.appleCompatible
                    return stream
                }
                self.tunnelCapMbps = cap
                if let cap, self.nativeSources.allSatisfy(\.capped) {
                    self.nativeSources = []
                    throw UserFacingError("\(VelaTunnel.capDetail(cap)). Every file for this title is above that, so none can play.")
                }
                var start = self.preferredSourceIndex()
                // The saved segments are one particular file: carry on with that one when it is still listed.
                if let saved = self.restoredSourceIndex() {
                    start = saved
                } else if self.restoredFile != nil {
                    RemuxLog.shared.add("quick resume: the saved file isn’t listed any more; playing the best listed one")
                    self.dropRestoredFile()
                }
                self.selectedNativeSourceIndex = start
                self.loadNativeSource(at: start)
            } catch {
                guard let self, !Task.isCancelled, self.currentProgressID == key else { return }
                self.isResolvingStream = false
                // A network swapping the site's certificate gets its own explanation and a way past it.
                self.streamErrorMessage = TorrentioTrust.isCertificateProblem(error)
                    ? TorrentioTrust.explanation : "\(serverName): \(error.localizedDescription)"
            }
        }
    }

    /// The title's length in minutes: the episode's own when TMDB has it, else the show's usual one.
    private static func runtimeMinutes(client: TMDBClient, type: MediaItem.MediaType, tmdbId: String,
                                       credential: String, episodeMinutes: Int?) async -> Int? {
        if type == .tv, let episodeMinutes, episodeMinutes > 0 { return episodeMinutes }
        return await client.runtimeMinutes(type: type, tmdbId: tmdbId, credential: credential)
    }

    /// Gets Real-Debrid's playable link for a listed file, then plays it.
    /// Playback resumes from the saved position, which `cleanup()` flushes
    /// first, so moving to another file carries on where the last one was.
    private func prepareTorrentioSource(at index: Int) {
        let pending = torrentioSources[nativeSources[index].url]
            ?? Torrentio.Source(name: nativeSources[index].name, url: nativeSources[index].url)
        let pendingID = nativeSources[index].id
        // The saved session keeps playing while its file's link is fetched.
        if !restoredFilePlaying {
            playerManager.cleanup()
            currentNativeVideoURL = nil
        }
        streamErrorMessage = nil
        guard RealDebrid.token() != nil else {
            isResolvingStream = false
            nativeSources = []
            streamErrorMessage = "Connect Real-Debrid in Settings › Servers to use Torrentio."
            return
        }
        let key = currentProgressID
        isResolvingStream = true
        streamResolutionTask?.cancel()
        streamResolutionTask = Task { @MainActor [weak self] in
            do {
                let resolveStarted = Date()
                RemuxLog.shared.add("resolving the Real-Debrid link…")
                let url = try await Torrentio.playableURL(for: pending)
                RemuxLog.shared.add(String(format: "link resolved (+%.1f s)", Date().timeIntervalSince(resolveStarted)))
                guard let self, !Task.isCancelled, self.currentProgressID == key,
                      self.nativeSources.indices.contains(index), self.nativeSources[index].url == pending.url else { return }
                self.isResolvingStream = false
                // The file itself, through mpv (MKV, any audio), with this release's best subtitles.
                var stream = StreamURLExtractor.ResolvedStream(id: pendingID, name: pending.name, url: url)
                stream.usesMPV = true
                stream.release = pending.release
                stream.bitrateMbps = self.nativeSources[index].bitrateMbps
                stream.appleCompatible = self.nativeSources[index].appleCompatible
                stream.subtitles = Torrentio.subdlSubtitles(self.torrentioSubDL, for: pending.release)
                    + Torrentio.subtitles(self.torrentioSubtitles, for: pending.release)
                self.nativeSources[index] = stream
                self.loadNativeSource(at: index)
            } catch {
                guard let self, !Task.isCancelled, self.currentProgressID == key,
                      self.nativeSources.indices.contains(index), self.nativeSources[index].url == pending.url else { return }
                self.isResolvingStream = false
                if TorrentioTrust.isCertificateProblem(error) {
                    // Every file would fail the same way: say so instead of working through the list.
                    self.streamErrorMessage = TorrentioTrust.explanation
                    return
                }
                self.rejectedNativeStreamURLs.insert(pending.url)
                self.playNextTorrentioSource(lastError: error.localizedDescription)
            }
        }
    }

    private func playNextTorrentioSource(lastError: String) {
        if let next = nativeSources.indices.first(where: { !rejectedNativeStreamURLs.contains(nativeSources[$0].url) && !nativeSources[$0].capped }) {
            selectedNativeSourceIndex = next
            loadNativeSource(at: next)
            return
        }
        playerManager.cleanup()
        currentNativeVideoURL = nil
        nativeSources = []
        selectedNativeSourceIndex = 0
        streamErrorMessage = "None of the Real-Debrid files would play (last: \(lastError)) Try another server."
    }

    func rejectNativeStream(_ url: URL) {
        guard currentNativeVideoURL == url else { return }
        // The saved copy (resume cache) wouldn't play: forget it, and play the file itself.
        if let restored = restoredFile {
            RemuxLog.shared.add("quick resume: the saved copy wouldn’t play (\(playerManager.error ?? "no detail")); playing the file without it")
            FileCacheService.shared.discard(restored.id)
            dropRestoredFile()
            if nativeSources.indices.contains(selectedNativeSourceIndex) { loadNativeSource(at: selectedNativeSourceIndex) }
            return
        }
        // The Apple player couldn't play a Torrentio file: try mpv on the same file before moving on.
        if activeServer?.isTorrentio == true, remuxSessionID != nil, !remuxFallbackURLs.contains(url) {
            RemuxLog.shared.add("the Apple player failed (\(playerManager.error ?? "no detail")); trying mpv")
            remuxFallbackURLs.insert(url)
            loadNativeSource(at: selectedNativeSourceIndex)
            return
        }
        // It was being read through the quick resume: try the same file directly before giving up on it.
        if activeServer?.isTorrentio == true, playerManager.fileCacheID != nil, nativeSources.indices.contains(selectedNativeSourceIndex),
           !cacheBypassURLs.contains(nativeSources[selectedNativeSourceIndex].url) {
            RemuxLog.shared.add("quick resume: the file failed through it (\(playerManager.error ?? "no detail")); playing it directly")
            cacheBypassURLs.insert(nativeSources[selectedNativeSourceIndex].url)
            loadNativeSource(at: selectedNativeSourceIndex)
            return
        }
        rejectedNativeStreamURLs.insert(url)
        if activeServer?.isTorrentio == true {
            playNextTorrentioSource(lastError: playerManager.error ?? "the file failed to play")
            return
        }
        // Provider servers: try the next untried source, then give up
        // (there's no web player behind a provider script).
        if currentStreamIsProvider {
            if let next = nativeSources.indices.first(where: { !rejectedNativeStreamURLs.contains(nativeSources[$0].url) }) {
                selectedNativeSourceIndex = next
                loadNativeSource(at: next)
                return
            }
            playerManager.cleanup()
            currentNativeVideoURL = nil
            nativeSources = []
            selectedNativeSourceIndex = 0
            streamErrorMessage = "None of the streams would play. Try another server."
            return
        }
        playerManager.cleanup()
        currentNativeVideoURL = nil
        nativeSources = []
        selectedNativeSourceIndex = 0
    }

    // MARK: - Mini player

    /// Set once the sheet's exit was dealt with (minimized or closed), so
    /// the swipe-down callbacks don't act a second time.
    @ObservationIgnored private var sheetExitHandled = false

    /// Native playback that can carry on in the mini player (not the web
    /// player, the computer, or a failed stream).
    private var canMinimize: Bool {
        playerManager.hasPlayback && playerManager.error == nil && !DeviceLink.shared.routesPlayback
    }

    /// The player sheet appeared (opened, or expanded from the mini player).
    func playerSheetAppeared() {
        sheetExitHandled = false
        MiniPlayerCenter.shared.playerWillShow(playerManager)
        // Armed for as long as the sheet is up (the stream may load later):
        // on a swipe-down the inline player's onDisappear can run before we
        // hear about the dismissal. Closing for real cleans up anyway.
        playerManager.keepsPlayingWhenHidden = true
    }

    /// The sheet's close button: shrink into the mini player when the
    /// video can keep playing, otherwise close as before.
    func leavePlayer() {
        sheetExitHandled = true
        if !minimize() { requestClose() }
    }

    /// The sheet went away without the close button (swipe-down).
    func playerSheetDisappeared() {
        // A fullscreen cover hides the sheet too; that isn't leaving.
        guard !sheetExitHandled, !playerManager.wantsFullscreen else { return }
        sheetExitHandled = true
        if !minimize() { requestClose(reopenOnCancel: true) }
    }

    /// Closes the player, asking a party viewer first. `reopenOnCancel`
    /// brings back a sheet that was already swiped away.
    func requestClose(reopenOnCancel: Bool = false) {
        let party = PartySession.shared
        guard party.wouldLeave(closing: self) else { closePlayer(); return }
        Task { @MainActor [weak self] in
            guard let self else { return }
            if await party.confirmLeave("Closing the player", closing: self) {
                self.closePlayer()
            } else if reopenOnCancel {
                self.sheetExitHandled = false
                self.isPlayerPresented = true
            }
        }
    }

    @discardableResult
    private func minimize() -> Bool {
        guard canMinimize, let item = selected else {
            playerManager.keepsPlayingWhenHidden = false
            return false
        }
        playerManager.keepsPlayingWhenHidden = true
        isPlayerPresented = false
        // Expanding goes back to the tab that presented the sheet.
        let tab = PartySession.shared.router?.selection
        MiniPlayerCenter.shared.show(
            manager: playerManager,
            title: item.title,
            subtitle: nowPlayingEpisodeSubtitle,
            artworkURL: item.backdropURL ?? item.posterURL,
            expand: { [weak self] in self?.expandFromMini(to: tab) },
            close: { [weak self] in self?.requestClose() }
        )
        return true
    }

    private func expandFromMini(to tab: AppTab?) {
        guard let router = PartySession.shared.router, let tab, router.selection != tab else {
            isPlayerPresented = true
            return
        }
        router.selection = tab
        // Let the tab come on screen first; a hidden tab can't present.
        Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: 350_000_000)
            self?.isPlayerPresented = true
        }
    }

    /// The Watch Together key `currentPartyMedia()` would report.
    private func partyKey(for item: MediaItem, season: Int?, episode: Int?) -> String? {
        if item.type == .movie { return "movie:\(item.tmdbId)" }
        guard let season, let episode else { return nil }
        return "tv:\(item.tmdbId):\(season):\(episode)"
    }

    @MainActor
    func closePlayer() {
        PartySession.shared.detach(self)
        sheetExitHandled = true
        playerManager.keepsPlayingWhenHidden = false
        MiniPlayerCenter.shared.release(playerManager)
        playerManager.wantsFullscreen = false
        isPlayerPresented = false
        rejectedNativeStreamURLs.removeAll()
        currentStreamURL = nil
        currentNativeVideoURL = nil
        nativeSources = []
        selectedNativeSourceIndex = 0
        isResolvingStream = false
        streamErrorMessage = nil
        streamResolutionTask?.cancel()
        restoredFile = nil
        restoredTask?.cancel()
        offlineDownload = nil
        offlinePrompt = nil
        playerManager.cleanup()
        startHeroCycle()
    }

    // MARK: - Cast

    @MainActor
    private func loadCast(for item: MediaItem) async {
        do {
            let response = try await client.credits(type: item.type, tmdbId: item.tmdbId, credential: store.credential)
            guard !Task.isCancelled, selected?.id == item.id else { return }
            cast = Array((response.cast ?? []).prefix(15))
            updateCaptionVocabulary()
        } catch {
            guard !Task.isCancelled, selected?.id == item.id else { return }
            cast = []
        }
    }

    // MARK: - Toasts

    func showToast(_ message: String) {
        toastTask?.cancel()
        toastMessage = message
        toastTask = Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: 1_550_000_000)
            guard !Task.isCancelled else { return }
            self?.toastMessage = nil
        }
    }

    // MARK: - Favorites convenience for hero/player

    func toggleFavoriteOnSelected() {
        guard let selected else { return }
        store.toggleFavorite(selected)
        showToast(store.isFavorite(selected) ? "Added to favourites" : "Removed from favourites")
    }

    func toggleFavoriteOnHero() {
        guard let hero else { return }
        store.toggleFavorite(hero)
        showToast(store.isFavorite(hero) ? "Added to favourites" : "Removed from favourites")
    }
}
