import SwiftUI

/// What the Download page needs from the player sheet that opened it.
struct DownloadRequest: Identifiable {
    let id = UUID()
    let item: MediaItem
    /// TV seasons, in order. Empty for movies.
    let seasons: [Int]
    /// The season and episode on screen when Download was tapped.
    let season: Int?
    let episode: Int?
    let imdbID: @MainActor () async -> String?
    let episodes: @MainActor (Int) async -> [Episode]
    /// A movie's length, or the show's usual episode length, in minutes.
    let runtime: @MainActor () async -> Int?
    /// The file last chosen for this title on Torrentio, so the closest one is picked first.
    let remembered: SourcePreference?
}

/// One episode of the season being downloaded, with the file chosen for it.
struct EpisodePlan: Identifiable {
    enum Match {
        /// The same torrent as the file picked (a season pack).
        case samePack
        /// The same release group: same encoder and settings.
        case sameGroup
        case closest
        case different
        /// Real-Debrid already has a file for this episode: nothing to download for it.
        case ready
        case notFound
    }
    var id: Int { number }
    let number: Int
    let title: String?
    let runtime: Int?
    var options: [Torrentio.Source]
    var choice: Torrentio.Source?
    var match: Match
    /// Excluded from the download by the viewer.
    var skipped = false
}

/// Loads the files for a movie or season and works out what to download.
@MainActor
@Observable
final class DownloadPlanner {
    let request: DownloadRequest
    private(set) var season: Int?
    private(set) var episodes: [Episode] = []
    /// The episode whose files are listed to choose from (TV), else the movie.
    private(set) var referenceEpisode: Int?
    private(set) var candidates: [Torrentio.Source] = []
    private(set) var chosen: Torrentio.Source?
    private(set) var plan: [EpisodePlan] = []
    private(set) var loading = false
    private(set) var matching = false
    private(set) var starting = false
    private(set) var errorMessage: String?
    private(set) var startError: String?
    /// Torrents Real-Debrid refused (its filename filter, HTTP 451): greyed out like cached ones.
    private(set) var blocked: Set<String> = []
    var finished = false

    /// Shown but not choosable: already on Real-Debrid, or blocked by it.
    func isUnavailable(_ source: Torrentio.Source) -> Bool {
        source.cached || source.hash.map { blocked.contains($0) } == true
    }

    private var imdb: String?
    private var usualRuntime: Int?
    private var cache: [Int: [Torrentio.Source]] = [:]
    private var loadTask: Task<Void, Never>?
    private var matchTask: Task<Void, Never>?

    init(request: DownloadRequest) {
        self.request = request
        season = request.season ?? request.seasons.first
    }

    var isTV: Bool { request.item.type == .tv }

    /// The episodes that would be downloaded, with a file each.
    var planned: [EpisodePlan] { plan.filter { !$0.skipped && $0.choice != nil } }

    func load() {
        loadTask?.cancel()
        matchTask?.cancel()
        loading = true
        errorMessage = nil
        candidates = []
        chosen = nil
        plan = []
        cache = [:]
        loadTask = Task {
            guard let token = RealDebrid.token() else {
                fail("Connect Real-Debrid in Settings › Servers to download.")
                return
            }
            if imdb == nil { imdb = await request.imdbID() }
            if usualRuntime == nil { usualRuntime = await request.runtime() }
            guard let imdb else {
                fail("TMDB has no IMDb id for this title, which Torrentio needs.")
                return
            }
            var reference: Int?
            referenceEpisode = nil
            if isTV {
                guard let season else { fail("This show has no seasons to download."); return }
                episodes = await request.episodes(season).sorted { $0.episodeNumber < $1.episodeNumber }
                guard !Task.isCancelled else { return }
                guard let first = episodes.first else { fail("TMDB lists no episodes for season \(season)."); return }
                // The episode on screen when it's this season, else the first.
                reference = season == request.season && episodes.contains(where: { $0.episodeNumber == request.episode })
                    ? request.episode : first.episodeNumber
            }
            do {
                var found = try await Torrentio.downloadCandidates(imdbId: imdb, season: isTV ? season : nil,
                                                                   episode: reference, token: token)
                guard !Task.isCancelled else { return }
                if let reference { cache[reference] = found }
                // A season: if Real-Debrid already has everything for that episode, list the next one that still
                // has something to download.
                if isTV, let season, let first = reference, found.allSatisfy(\.cached) {
                    let numbers = episodes.map(\.episodeNumber)
                    for number in numbers.filter({ $0 > first }) + numbers.filter({ $0 < first }) {
                        let next = (try? await Torrentio.downloadCandidates(imdbId: imdb, season: season, episode: number, token: token)) ?? []
                        guard !Task.isCancelled else { return }
                        cache[number] = next
                        if next.contains(where: { !$0.cached }) {
                            reference = number
                            found = next
                            break
                        }
                    }
                }
                referenceEpisode = reference
                candidates = found
                loading = false
                if found.isEmpty {
                    errorMessage = "Torrentio found no files for this\(isTV ? " episode" : ""). Try another season, or later."
                    return
                }
                // Files Real-Debrid already has play at once: they're never downloaded again.
                let downloadable = found.filter { !$0.cached }
                guard !downloadable.isEmpty else {
                    errorMessage = isTV
                        ? "Real-Debrid already has every file Torrentio found for season \(season ?? 0), so there’s nothing to download. Play it, or pick another season."
                        : "Real-Debrid already has every file Torrentio found for this, so there’s nothing to download. Play it instead."
                    return
                }
                // First pick: the closest to what was watched before, else the file most people are sharing.
                let start = SourcePreferences.closest(in: downloadable.map(stream), to: request.remembered)
                    ?? downloadable.firstIndex { ($0.seeders ?? 0) > 0 } ?? 0
                choose(downloadable[start])
            } catch {
                guard !Task.isCancelled else { return }
                fail(TorrentioTrust.isCertificateProblem(error) ? TorrentioTrust.explanation : error.localizedDescription)
            }
        }
    }

    func selectSeason(_ value: Int) {
        guard value != season else { return }
        season = value
        load()
    }

    /// The viewer picked a file. For a season, every other episode gets the file closest to it.
    func choose(_ source: Torrentio.Source) {
        chosen = source
        guard isTV, let season else { return }
        matchTask?.cancel()
        plan = episodes.map { episode in
            EpisodePlan(number: episode.episodeNumber, title: episode.name, runtime: episode.runtime,
                        options: cache[episode.episodeNumber] ?? [], choice: nil, match: .notFound)
        }
        matching = true
        let reference = referenceEpisode
        matchTask = Task {
            guard let token = RealDebrid.token(), let imdb else { matching = false; return }
            let missing = plan.map(\.number).filter { cache[$0] == nil }
            let fetched = await Self.fetch(missing, imdb: imdb, season: season, token: token)
            guard !Task.isCancelled else { return }
            for (number, found) in fetched { cache[number] = found }
            plan = plan.map { entry in
                var entry = entry
                entry.options = cache[entry.number] ?? []
                if entry.number == reference {
                    entry.choice = source
                    entry.match = .samePack
                } else {
                    let best = Self.closest(in: entry.options, to: source)
                    entry.choice = best.choice
                    entry.match = best.match
                }
                return entry
            }
            matching = false
        }
    }

    func setChoice(_ source: Torrentio.Source, for number: Int) {
        guard !isUnavailable(source), let index = plan.firstIndex(where: { $0.id == number }), let picked = chosen else { return }
        plan[index].choice = source
        plan[index].match = Self.closest(in: [source], to: picked).match
        plan[index].skipped = false
    }

    func toggleSkip(_ number: Int) {
        guard let index = plan.firstIndex(where: { $0.id == number }) else { return }
        plan[index].skipped.toggle()
    }

    /// Bitrate of a file in Mbps, from its size and the episode's (or movie's) length.
    func mbps(_ source: Torrentio.Source, episode: Int? = nil) -> String? {
        let minutes = episode.flatMap { number in episodes.first { $0.episodeNumber == number }?.runtime } ?? usualRuntime
        return SourceMenu.bitrateText(Torrentio.megabitsPerSecond(bytes: source.sizeBytes, minutes: minutes))
    }

    func start() {
        guard let token = RealDebrid.token() else { return }
        let item = request.item
        var items: [DownloadStarter.Item] = []
        if isTV {
            // One torrent can hold several episodes (a season pack): add it once, with all of their files.
            var byHash: [String: (names: [String], episodes: [Int], source: Torrentio.Source)] = [:]
            for entry in planned {
                guard let choice = entry.choice, let hash = choice.hash else { continue }
                var group = byHash[hash] ?? (names: [], episodes: [], source: choice)
                group.names.append(choice.filename)
                group.episodes.append(entry.number)
                byHash[hash] = group
            }
            items = byHash.map { hash, group in
                DownloadStarter.Item(hash: hash, filenames: group.names,
                                     info: DownloadInfo(type: "tv", tmdbId: item.tmdbId, title: item.title, poster: item.posterPath ?? "",
                                                        season: season, episodes: group.episodes.sorted(), name: group.source.name))
            }
        } else if let chosen, let hash = chosen.hash {
            items = [DownloadStarter.Item(hash: hash, filenames: [chosen.filename],
                                          info: DownloadInfo(type: "movie", tmdbId: item.tmdbId, title: item.title, poster: item.posterPath ?? "",
                                                             season: nil, episodes: [], name: chosen.name))]
        }
        guard !items.isEmpty else { return }
        starting = true
        startError = nil
        Task {
            do {
                let result = try await DownloadStarter.start(items, token: token)
                if !result.blocked.isEmpty {
                    handleBlocked(result.blocked, started: result.started)
                    return
                }
                // The choice is remembered like a played file, so the next season starts from it.
                if let chosen { SourcePreferences.save(SourcePreference(server: SourcePreferences.serverKey(Torrentio.base), name: chosen.name,
                                                                       release: String(chosen.release.prefix(1000))),
                                                       for: "\(item.type.rawValue):\(item.tmdbId)") }
                starting = false
                finished = true
            } catch {
                starting = false
                startError = error.localizedDescription
            }
        }
    }

    private func fail(_ message: String) {
        loading = false
        errorMessage = message
    }

    /// Real-Debrid refused some torrents: grey them out, leave out the episodes that did start, and give the
    /// blocked episodes the next closest file, so the viewer can check them and try again.
    private func handleBlocked(_ refused: Set<String>, started: Set<String>) {
        blocked.formUnion(refused)
        starting = false
        var count = 0
        if isTV, let picked = chosen {
            plan = plan.map { entry in
                var entry = entry
                guard let hash = entry.choice?.hash, !entry.skipped else { return entry }
                if started.contains(hash) { entry.skipped = true; return entry }
                guard blocked.contains(hash) else { return entry }
                count += 1
                let best = Self.closest(in: entry.options, to: picked, blocked: blocked)
                entry.choice = best.choice
                entry.match = best.match
                return entry
            }
        } else {
            count = 1
            if let current = chosen, isUnavailable(current) {
                chosen = candidates.first { !isUnavailable($0) }
            }
        }
        let others = started.isEmpty ? "" : " \(started.count) other torrent\(started.count == 1 ? "" : "s") started."
        startError = "Real-Debrid blocks \(count == 1 ? "that file" : "the file for \(count) episodes") (its copyright filter), so it can’t be downloaded.\(others) "
            + (isTV ? "Those episodes now have the next closest file: check them and try again." : "Pick another file.")
    }

    /// Each episode's files, four requests at a time (Torrentio answers each in a second or two).
    nonisolated private static func fetch(_ numbers: [Int], imdb: String, season: Int, token: String) async -> [Int: [Torrentio.Source]] {
        await withTaskGroup(of: (Int, [Torrentio.Source]).self, returning: [Int: [Torrentio.Source]].self) { group in
            var queue = numbers
            var running = 0
            var out: [Int: [Torrentio.Source]] = [:]
            while !queue.isEmpty || running > 0 {
                while running < 4, let number = queue.popLast() {
                    group.addTask {
                        let found = (try? await Torrentio.downloadCandidates(imdbId: imdb, season: season, episode: number, token: token)) ?? []
                        return (number, found)
                    }
                    running += 1
                }
                guard let (number, found) = await group.next() else { break }
                out[number] = found
                running -= 1
            }
            return out
        }
    }

    private func stream(_ source: Torrentio.Source) -> StreamURLExtractor.ResolvedStream {
        var stream = StreamURLExtractor.ResolvedStream(id: source.url.absoluteString, name: source.name, url: source.url)
        stream.release = source.release
        return stream
    }

    /// The file in `options` most like `picked`: the same torrent first (a season pack), then the same release
    /// group, resolution, source and codec (`SourcePreferences.similarity`).
    static func closest(in all: [Torrentio.Source], to picked: Torrentio.Source,
                        blocked: Set<String> = []) -> (choice: Torrentio.Source?, match: EpisodePlan.Match) {
        // Files Real-Debrid already has play at once: they're never downloaded again. Ones it blocks never arrive.
        let options = all.filter { !$0.cached && !($0.hash.map { blocked.contains($0) } ?? false) }
        guard !options.isEmpty else { return (nil, all.isEmpty ? .notFound : .ready) }
        if let hash = picked.hash, !blocked.contains(hash), let pack = options.first(where: { $0.hash == hash }) { return (pack, .samePack) }
        let preference = SourcePreference(server: "", name: picked.name, release: picked.release)
        var best = 0, bestScore = -1
        for (index, option) in options.enumerated() {
            // Something nobody shares never arrives: only when there's nothing else.
            let dead = !option.cached && option.seeders == 0
            let score = SourcePreferences.similarity(name: option.name, release: option.release, to: preference) - (dead ? 500 : 0)
            if score > bestScore { best = index; bestScore = score }
        }
        let match: EpisodePlan.Match = bestScore >= 100 ? .sameGroup : bestScore > 0 ? .closest : .different
        return (options[best], match)
    }
}

/// Download: choose a file for a movie, or for a season (each episode then gets the closest file), and hand it to
/// Real-Debrid. Laid out like Movie / Show Settings: the title at the top, then the choices.
struct DownloadSheet: View {
    @State private var planner: DownloadPlanner
    @Environment(\.dismiss) private var dismiss

    init(request: DownloadRequest) {
        _planner = State(initialValue: DownloadPlanner(request: request))
    }

    private var item: MediaItem { planner.request.item }

    var body: some View {
        NavigationStack {
            Form {
                header
                if planner.isTV, planner.request.seasons.count > 1 { seasonSection }
                filesSection
                if planner.isTV, planner.chosen != nil { episodesSection }
                startSection
            }
            .navigationTitle("Download")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Close") { dismiss() } }
            }
            .navigationDestination(isPresented: Binding(get: { planner.finished }, set: { planner.finished = $0 })) {
                DownloadsView(justStarted: item.title)
            }
        }
        .preferredColorScheme(.dark)
        .task { if planner.candidates.isEmpty, !planner.loading { planner.load() } }
    }

    // MARK: Sections

    private var header: some View {
        Section {
            HStack(spacing: 14) {
                AsyncImage(url: item.posterURL) { phase in
                    if let image = phase.image {
                        image.resizable().scaledToFill()
                    } else {
                        Image(systemName: planner.isTV ? "tv" : "film").font(.title2).foregroundStyle(.secondary)
                    }
                }
                .frame(width: 54, height: 80)
                .background(Color.white.opacity(0.08))
                .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
                .accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 4) {
                    Text(item.title).font(.headline).lineLimit(2)
                    Text(planner.isTV
                         ? "Pick a file for one episode and every episode of the season gets the closest match. Real-Debrid downloads them for you."
                         : "Pick a file and Real-Debrid downloads it for you. It plays here like any other file once it’s ready.")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
            }
            .padding(.vertical, 4)
        }
    }

    private var seasonSection: some View {
        Section {
            Picker("Season", selection: Binding(get: { planner.season ?? 0 }, set: { planner.selectSeason($0) })) {
                ForEach(planner.request.seasons, id: \.self) { Text("Season \($0)").tag($0) }
            }
        }
    }

    @ViewBuilder private var filesSection: some View {
        if planner.loading {
            Section { HStack(spacing: 10) { ProgressView(); Text("Finding files…").foregroundStyle(.secondary) } }
        } else if let message = planner.errorMessage {
            Section {
                Label(message, systemImage: "exclamationmark.triangle").foregroundStyle(.secondary)
                Button("Try Again") { planner.load() }
            }
        } else {
            Section {
                ForEach(planner.candidates, id: \.url) { source in
                    Button { planner.choose(source) } label: {
                        CandidateRow(source: source, blocked: planner.blocked.contains(source.hash ?? ""), mbps: planner.mbps(source, episode: planner.referenceEpisode),
                                     selected: source.url == planner.chosen?.url)
                    }
                    .buttonStyle(.plain)
                    .disabled(planner.isUnavailable(source))
                }
            } header: {
                if planner.isTV, let season = planner.season, let episode = planner.referenceEpisode {
                    Text("Files for S\(season) · E\(episode)")
                } else {
                    Text("Files")
                }
            } footer: {
                Text("Mbps is the file’s average bitrate, worked out from its size and TMDB’s runtime. Files with more seeders arrive sooner. Greyed-out files are already on Real-Debrid and play straight away, so they can’t be downloaded again.")
            }
        }
    }

    private var episodesSection: some View {
        Section {
            if planner.matching {
                HStack(spacing: 10) { ProgressView(); Text("Finding the closest file for each episode…").foregroundStyle(.secondary) }
            } else {
                ForEach(planner.plan) { entry in
                    NavigationLink {
                        EpisodeChoiceView(planner: planner, number: entry.number)
                    } label: {
                        EpisodeRow(entry: entry, mbps: entry.choice.flatMap { planner.mbps($0, episode: entry.number) })
                    }
                }
            }
        } header: {
            Text("Season \(planner.season ?? 0) episodes")
        } footer: {
            Text("Check each one before downloading. Tap an episode to choose another file or leave it out.")
        }
    }

    @ViewBuilder private var startSection: some View {
        if !planner.loading, planner.errorMessage == nil, planner.chosen != nil {
            Section {
                Button {
                    planner.start()
                } label: {
                    HStack {
                        Spacer()
                        if planner.starting {
                            ProgressView().padding(.trailing, 6)
                            Text("Adding to Real-Debrid…")
                        } else {
                            Label(startTitle, systemImage: "arrow.down.circle.fill").font(.headline)
                        }
                        Spacer()
                    }
                }
                .disabled(planner.starting || planner.matching || (planner.isTV && planner.planned.isEmpty))
                if let error = planner.startError {
                    Text(error).font(.footnote).foregroundStyle(.red)
                }
            }
        }
    }

    private var startTitle: String {
        guard planner.isTV else { return "Download" }
        let count = planner.planned.count
        return "Download Season \(planner.season ?? 0) · \(count) episode\(count == 1 ? "" : "s")"
    }
}

/// A file to choose: its description and bitrate on one line (the description scrolls when it doesn't fit), and
/// whether Real-Debrid has it or how many people share it.
private struct CandidateRow: View {
    let source: Torrentio.Source
    /// Real-Debrid refused it (its copyright filter).
    var blocked = false
    let mbps: String?
    let selected: Bool

    var body: some View {
        HStack(spacing: 12) {
            Image(systemName: "checkmark")
                .font(.system(size: 14, weight: .bold))
                .foregroundStyle(.blue)
                .opacity(selected ? 1 : 0)
                .frame(width: 20)
            VStack(alignment: .leading, spacing: 4) {
                SourceRowLabel(title: source.name, trailing: mbps)
                if blocked {
                    Label("Blocked by Real-Debrid", systemImage: "nosign").font(.caption).foregroundStyle(.red)
                } else {
                    AvailabilityTag(source: source)
                }
            }
        }
        // Already on Real-Debrid, or blocked by it: shown, but not choosable.
        .opacity(source.cached || blocked ? 0.4 : 1)
        .contentShape(Rectangle())
        .accessibilityAddTraits(selected ? .isSelected : [])
    }
}

private struct AvailabilityTag: View {
    let source: Torrentio.Source

    var body: some View {
        let state = DownloadText.availability(source)
        Label(state.text, systemImage: source.cached ? "checkmark.circle.fill" : "person.2.fill")
            .font(.caption)
            .foregroundStyle(source.cached ? .green : state.good ? .secondary : .orange)
    }
}

private struct EpisodeRow: View {
    let entry: EpisodePlan
    let mbps: String?

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack {
                Text("E\(entry.number)").font(.subheadline.weight(.semibold).monospacedDigit())
                Text(entry.title ?? "Episode \(entry.number)").font(.subheadline).lineLimit(1)
                Spacer(minLength: 0)
                Text(tag.text).font(.caption.weight(.semibold)).foregroundStyle(tag.color)
            }
            if entry.skipped {
                Text("Left out").font(.caption).foregroundStyle(.secondary)
            } else if let choice = entry.choice {
                SourceRowLabel(title: choice.name, trailing: mbps, font: .caption)
                    .foregroundStyle(.secondary)
            }
        }
        .opacity(entry.skipped ? 0.5 : 1)
    }

    private var tag: (text: String, color: Color) {
        if entry.skipped { return ("Skipped", .secondary) }
        switch entry.match {
        case .samePack: return ("Same file", .green)
        case .sameGroup: return ("Same release", .green)
        case .closest: return ("Closest match", .yellow)
        case .different: return ("Different release", .orange)
        case .ready: return ("Already on Real-Debrid", .secondary)
        case .notFound: return ("Not found", .red)
        }
    }
}

/// Another file for one episode, or leave it out.
private struct EpisodeChoiceView: View {
    let planner: DownloadPlanner
    let number: Int
    @Environment(\.dismiss) private var dismiss

    private var entry: EpisodePlan? { planner.plan.first { $0.number == number } }

    var body: some View {
        Form {
            if let entry {
                Section {
                    Toggle("Download this episode", isOn: Binding(get: { !entry.skipped }, set: { _ in planner.toggleSkip(number) }))
                }
                Section("Files for E\(number)") {
                    if entry.options.isEmpty {
                        Text("Torrentio found no files for this episode.").foregroundStyle(.secondary)
                    }
                    ForEach(entry.options, id: \.url) { source in
                        Button {
                            planner.setChoice(source, for: number)
                            dismiss()
                        } label: {
                            CandidateRow(source: source, blocked: planner.blocked.contains(source.hash ?? ""), mbps: planner.mbps(source, episode: number),
                                         selected: source.url == entry.choice?.url)
                        }
                        .buttonStyle(.plain)
                        .disabled(planner.isUnavailable(source))
                    }
                }
            }
        }
        .navigationTitle(entry?.title ?? "Episode \(number)")
        .navigationBarTitleDisplayMode(.inline)
    }
}
