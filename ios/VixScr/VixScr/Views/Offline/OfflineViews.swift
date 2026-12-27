import SwiftUI
import UIKit

// The Downloads screens: the setup page (choose the source and a caption track), the Downloads tab, one download in
// detail, Manage, and the episode list a downloaded show shows in the player. Mirrors desktop's features/offline.

/// What the download setup page needs for one movie or episode.
struct DownloadSetupRequest: Identifiable {
    let id = UUID()
    let item: MediaItem
    let episode: OfflineEpisode?
    let imdbID: @Sendable () async -> String?
    let runtime: @Sendable () async -> Int?
}

/// A picture saved with a download, else the catalogue's (with a connection).
struct OfflineArt: View {
    let file: URL
    var remote: URL?
    var contentMode: ContentMode = .fill
    @State private var image: UIImage?

    var body: some View {
        ZStack {
            VixTheme.surface
            if let image {
                Image(uiImage: image).resizable().aspectRatio(contentMode: contentMode)
            } else if let remote {
                AsyncImage(url: remote) { phase in
                    if let picture = phase.image { picture.resizable().aspectRatio(contentMode: contentMode) }
                }
            }
        }
        .task(id: "\(file.path)#\(OfflineStore.shared.artVersion)") {
            image = UIImage(contentsOfFile: file.path)
        }
    }
}

/// The buttons of the download sheets: one primary (black on white), the rest filled grey; a destructive one has red
/// text. Rounded rectangles, at least 44 pt tall.
struct DownloadButtonStyle: ButtonStyle {
    enum Kind { case primary, secondary, destructive }
    var kind: Kind = .secondary
    @Environment(\.isEnabled) private var isEnabled

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.subheadline.weight(.semibold))
            .foregroundStyle(kind == .primary ? Color.black : kind == .destructive ? VixTheme.danger : VixTheme.primaryText)
            .padding(.horizontal, 16)
            .padding(.vertical, 12)
            .frame(maxWidth: .infinity, minHeight: 44)
            .background(
                RoundedRectangle(cornerRadius: VixTheme.Radius.medium, style: .continuous)
                    .fill(kind == .primary ? Color.white : VixTheme.surfaceRaised)
            )
            .overlay(
                RoundedRectangle(cornerRadius: VixTheme.Radius.medium, style: .continuous)
                    .stroke(kind == .primary ? Color.clear : VixTheme.edge, lineWidth: 1)
            )
            .opacity(isEnabled ? (configuration.isPressed ? 0.8 : 1) : 0.4)
            .scaleEffect(configuration.isPressed ? 0.97 : 1)
            .animation(.easeOut(duration: 0.12), value: configuration.isPressed)
            .contentShape(Rectangle())
    }
}

/// A thin bar, filled to how much is downloaded.
struct OfflineProgressBar: View {
    let fraction: Double
    var state: OfflineState = .downloading
    var height: CGFloat = 4

    var body: some View {
        GeometryReader { geo in
            ZStack(alignment: .leading) {
                Capsule().fill(VixTheme.hairline)
                Capsule()
                    .fill(state == .failed ? VixTheme.danger : state == .paused ? Color.white.opacity(0.55) : Color.white)
                    .frame(width: max(state == .downloading ? 4 : 0, geo.size.width * fraction))
                    .animation(.easeOut(duration: 0.6), value: fraction)
            }
        }
        .frame(height: height)
        .accessibilityElement()
        .accessibilityLabel("\(Int((fraction * 100).rounded())) percent downloaded")
    }
}

// MARK: - Words

/// What went wrong with a download, in the viewer's words (desktop `downloadProblem`): a title, one sentence of what
/// to do, and the raw text for Copy Details. A download keeps the message it stopped with; services are named only
/// where the viewer has to deal with them (connecting Real-Debrid or Vela Tunnel).
struct DownloadProblem: Equatable, Sendable {
    var title: String
    var message: String
    var details: [String]

    static func of(_ d: OfflineDownload) -> DownloadProblem { of(state: d.state, error: d.error) }

    static func of(state: OfflineState, error: String?) -> DownloadProblem {
        let raw = error ?? ""
        func has(_ pattern: String) -> Bool { raw.range(of: pattern, options: [.regularExpression, .caseInsensitive]) != nil }
        func pick(_ title: String, _ message: String) -> DownloadProblem {
            DownloadProblem(title: title, message: message, details: raw.isEmpty ? (state == .failed ? ["No details"] : []) : [raw])
        }
        if state == .waiting {
            if has("server busy|too many") { return pick("The server is busy", "It carries on by itself in a moment.") }
            if raw.isEmpty || has("waiting for a connection") { return pick("Waiting for a connection", "It carries on by itself when you’re back online.") }
            return pick("Trying again", "It carries on by itself in a moment.")
        }
        if has("waiting for a connection") { return pick("Waiting for a connection", "It carries on by itself when you’re back online.") }
        if has("already downloaded") { return pick("This is already downloaded", "Find it in Downloads.") }
        if has("already downloading") { return pick("This is already downloading", "Find it in Downloads.") }
        if has("missing") { return pick("The downloaded file is missing", "Delete it, then download it again.") }
        if has("not enough space|is full") { return pick("Not enough space", "Free some space on this iPhone, then try again.") }
        if has("couldn.t be saved") { return pick("Couldn’t save the download", "Free some space on this iPhone, then try again.") }
        if has("connect real-debrid|in settings › servers") {
            return pick("Downloads need Real-Debrid or Vela Tunnel", "Connect one in Settings › Servers, then try again.")
        }
        if has("needs an update") { return pick("Vela Tunnel needs an update", "Install the latest Vela Tunnel on the computer it runs on, then try again.") }
        if has("password can.t download") { return pick("This Vela Tunnel password can’t download", "Ask the tunnel’s owner to allow downloads for it.") }
        if has("no longer has this file|expired") { return pick("This file isn’t available any more", "Delete it, then download another source.") }
        if has("imdb") { return pick("This title can’t be downloaded", "There’s no file for it on this server.") }
        if has("live stream|nothing to download|can.t be downloaded") { return pick("This can’t be downloaded", "Try another source or server.") }
        if has("has no stream for") { return pick("Couldn’t find the stream", "Try again later, or try another server.") }
        if has("slow down|keeps refusing|refused") { return pick("The server isn’t sending this file", "Try again later.") }
        if has("right size|wrong part") { return pick("The download didn’t finish properly", "Try again. If it happens again, delete it and download it again.") }
        if has("connection was lost|timed out|offline|not connected|could not connect") { return pick("The connection dropped", "Try again.") }
        return pick("Couldn’t download", "Try again, or download another source.")
    }

    /// The report behind Copy Details for a download that stopped.
    @MainActor
    static func report(_ d: OfflineDownload, location: String = "Downloads") -> ErrorReport {
        let p = of(d)
        let debrid: String? = d.source.hash.isEmpty ? nil : (RealDebrid.isTunnel ? "Vela Tunnel" : "Real-Debrid")
        let server = d.stream?.server ?? debrid
        return ErrorReport(
            title: p.title, message: p.message, location: location,
            doing: d.state == .waiting ? "Waiting to carry on downloading" : "Downloading",
            item: DownloadText.itemLine(d), server: server,
            details: p.details + [
                "State: \(d.state.rawValue)",
                "Progress: \(d.bytes) of \(d.total > 0 ? String(d.total) : "?") bytes",
                "File: \(d.source.release.isEmpty ? d.source.name : d.source.release)",
            ])
    }
}

/// How the Downloads screens write things: "S1 · E2 · Pilot", "1h 20m", "12m left", "Stream 1".
@MainActor
enum DownloadText {
    static func isAnime(_ d: OfflineDownload) -> Bool { d.title.tmdbId.hasPrefix(MediaItem.animeCatalogPrefix) }

    /// "S1 · E2 · Pilot", or "Episode 2 · Pilot" for anime.
    static func episodeLine(_ d: OfflineDownload) -> String {
        guard let e = d.episode else { return "" }
        let name = e.name.isEmpty ? "" : " · \(e.name)"
        return isAnime(d) ? "Episode \(e.episode)\(name)" : "S\(e.season) · E\(e.episode)\(name)"
    }

    /// The line under a title: its episode, or "2020 · Movie".
    static func subtitle(_ d: OfflineDownload) -> String {
        d.episode != nil ? episodeLine(d) : [d.title.year, "Movie"].filter { !$0.isEmpty }.joined(separator: " · ")
    }

    /// "Reacher · S1 · E3", or the movie's name, for confirmations.
    static func what(_ d: OfflineDownload) -> String {
        guard let e = d.episode else { return d.title.title }
        return isAnime(d) ? "\(d.title.title) · Episode \(e.episode)" : "\(d.title.title) · S\(e.season) · E\(e.episode)"
    }

    static func itemLine(_ d: OfflineDownload) -> String {
        ErrorReport.itemLine(title: d.title.title, type: d.title.type.rawValue, id: d.title.tmdbId,
                             season: isAnime(d) ? nil : d.episode?.season, episode: d.episode?.episode)
    }

    /// "1h 20m", "45m".
    static func minutes(_ m: Int) -> String {
        m >= 60 ? (m % 60 == 0 ? "\(m / 60)h" : "\(m / 60)h \(m % 60)m") : "\(m)m"
    }

    /// "12m left", "Under a minute left".
    static func left(_ seconds: Double?) -> String? {
        OfflineStore.roughTime(seconds).map { "\($0) left" }
    }

    /// A stream's name as the viewer sees it: "Server1" reads "Stream 1" (desktop `sourceName`).
    static func streamName(_ name: String) -> String {
        let t = name.trimmingCharacters(in: .whitespaces)
        guard t.range(of: #"^server\s*\d+$"#, options: [.regularExpression, .caseInsensitive]) != nil else { return t }
        return "Stream \(t.filter(\.isNumber))"
    }

    /// For a saved stream: its name on the server, without the server's name in front.
    static func streamPart(_ d: OfflineDownload) -> String? {
        guard let recipe = d.stream else { return nil }
        let prefix = "\(recipe.server) · "
        return d.source.name.hasPrefix(prefix) ? String(d.source.name.dropFirst(prefix.count)) : d.source.name
    }

    /// "1080p", when the source says.
    static func quality(_ d: OfflineDownload) -> String? {
        let facts = SourceRating.parse(streamPart(d) ?? d.source.name)
        return facts.height > 0 ? facts.resolution : nil
    }

    /// The stream it came from, when that isn't a resolution: "Stream 1".
    static func streamSource(_ d: OfflineDownload) -> String? {
        guard let part = streamPart(d), quality(d) == nil, !part.isEmpty else { return nil }
        return streamName(part)
    }

    /// Waiting, Downloading, Paused, Downloaded, Couldn’t Download.
    static func stateName(_ d: OfflineDownload) -> String {
        switch d.state {
        case .queued, .waiting: return "Waiting"
        case .downloading: return "Downloading"
        case .paused: return "Paused"
        case .failed: return "Couldn’t Download"
        case .done: return "Downloaded"
        }
    }
}

/// What went wrong with a download, what to do, and Copy Details (once it has stopped).
struct DownloadProblemView: View {
    let download: OfflineDownload
    var location = "Downloads"

    var body: some View {
        let p = DownloadProblem.of(download)
        HStack(alignment: .top, spacing: 10) {
            Image(systemName: download.state == .waiting ? "wifi.exclamationmark" : "exclamationmark.triangle")
                .font(.subheadline)
                .foregroundStyle(download.state == .waiting ? VixTheme.warning : VixTheme.danger)
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 4) {
                Text(p.title).font(.subheadline.weight(.semibold)).foregroundStyle(VixTheme.primaryText)
                Text(p.message).font(.footnote).foregroundStyle(VixTheme.secondaryText)
                if download.state == .failed {
                    CopyDetailsButton(report: DownloadProblem.report(download, location: location))
                        .buttonStyle(.bordered)
                        .controlSize(.small)
                        .tint(.white)
                        .padding(.top, 4)
                }
            }
            Spacer(minLength: 0)
        }
        .accessibilityElement(children: .contain)
    }
}

// MARK: - Setup

struct DownloadSetupSheet: View {
    let request: DownloadSetupRequest
    @Environment(\.dismiss) private var dismiss
    @State private var sources: [Torrentio.Source] = []
    @State private var chosen: Int?
    @State private var openSubs: [Torrentio.OpenSubtitle] = []
    @State private var subdl: [SubDL.Candidate] = []
    @State private var captionsLoaded = false
    @State private var caption: Int?
    @State private var minutes: Int?
    @State private var imdb: String?
    @State private var error: DownloadProblem?
    @State private var starting = false
    @State private var started = false
    @State private var attempt = 0

    private var item: MediaItem { request.item }
    private var source: Torrentio.Source? { chosen.flatMap { sources.indices.contains($0) ? sources[$0] : nil } }
    private var captions: [ExternalSubtitle] {
        guard let source else { return [] }
        return Torrentio.subdlSubtitles(subdl, for: source.release) + Torrentio.subtitles(openSubs, for: source.release)
    }
    private var free: Int64? { OfflineStore.freeBytes() }
    private var tooBig: Bool { if let size = source?.sizeBytes, let free { return size > free } else { return false } }

    private func report(_ p: DownloadProblem) -> ErrorReport {
        ErrorReport(title: p.title, message: p.message, location: "Download", doing: "Getting a download ready",
                    item: ErrorReport.itemLine(title: item.title, type: item.type.rawValue, id: item.tmdbId,
                                               season: request.episode?.season, episode: request.episode?.episode),
                    server: RealDebrid.isTunnel ? "Vela Tunnel" : "Real-Debrid", details: p.details)
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 22) {
                    header
                    Text("Saved on this iPhone to watch without a connection. Find it in Downloads.")
                        .font(.footnote).foregroundStyle(VixTheme.secondaryText)
                    if let error {
                        VStack(alignment: .leading, spacing: 6) {
                            Text(error.title).font(.subheadline.weight(.semibold)).foregroundStyle(VixTheme.primaryText)
                            Text(error.message).font(.footnote).foregroundStyle(VixTheme.secondaryText)
                            HStack(spacing: 10) {
                                Button("Try Again") { self.error = nil; attempt += 1 }
                                CopyDetailsButton(report: report(error))
                            }
                            .buttonStyle(.bordered)
                            .controlSize(.small)
                            .tint(.white)
                            .padding(.top, 6)
                        }
                        .padding(16).frame(maxWidth: .infinity, alignment: .leading)
                        .background(VixTheme.surface, in: RoundedRectangle(cornerRadius: VixTheme.Radius.medium, style: .continuous))
                    } else if sources.isEmpty {
                        HStack(spacing: 10) { ProgressView(); Text("Finding files…").foregroundStyle(VixTheme.secondaryText) }
                            .padding(16).frame(maxWidth: .infinity, alignment: .leading)
                            .background(VixTheme.surface, in: RoundedRectangle(cornerRadius: VixTheme.Radius.medium, style: .continuous))
                    } else {
                        group("Source", footer: "Bigger files look better and take longer to download.") {
                            ForEach(sources.indices, id: \.self) { i in
                                choiceRow(selected: chosen == i, action: { chosen = i; caption = nil }) { sourceRow(sources[i]) }
                                if i < sources.count - 1 { Divider().overlay(VixTheme.edge) }
                            }
                        }
                        group("Captions", footer: "Captions inside the file are always kept.") {
                            choiceRow(selected: caption == nil, action: { caption = nil }) { Text("None").font(.subheadline.weight(.medium)) }
                            if !captionsLoaded {
                                Divider().overlay(VixTheme.edge)
                                HStack(spacing: 8) { ProgressView().controlSize(.small); Text("Finding caption tracks…").font(.footnote).foregroundStyle(VixTheme.secondaryText) }
                                    .padding(.vertical, 12).padding(.horizontal, 14)
                            } else if captions.isEmpty {
                                Divider().overlay(VixTheme.edge)
                                Text("No other caption tracks were found for this file.")
                                    .font(.footnote).foregroundStyle(VixTheme.secondaryText)
                                    .frame(maxWidth: .infinity, alignment: .leading)
                                    .padding(.vertical, 12).padding(.horizontal, 14)
                            }
                            ForEach(captions.indices, id: \.self) { i in
                                Divider().overlay(VixTheme.edge)
                                choiceRow(selected: caption == i, action: { caption = i }) { Text(captions[i].label).font(.subheadline.weight(.medium)) }
                            }
                        }
                    }
                }
                .padding(20)
            }
            .safeAreaInset(edge: .bottom) { footer }
            .background(VixTheme.background.ignoresSafeArea())
            .navigationTitle("Download")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .topBarTrailing) { Button("Cancel") { dismiss() } } }
        }
        .preferredColorScheme(.dark)
        .task(id: attempt) { await load() }
    }

    private var header: some View {
        HStack(spacing: 14) {
            AsyncImage(url: item.posterURL) { phase in
                if let image = phase.image { image.resizable().aspectRatio(contentMode: .fill) } else { VixTheme.surface }
            }
            .frame(width: 54, height: 81)
            .clipShape(RoundedRectangle(cornerRadius: VixTheme.Radius.small, style: .continuous))
            VStack(alignment: .leading, spacing: 4) {
                Text(item.title).font(.title3.weight(.bold)).lineLimit(2)
                if let e = request.episode {
                    Text("S\(e.season) · E\(e.episode)\(e.name.isEmpty ? "" : " · \(e.name)")").font(.subheadline).foregroundStyle(VixTheme.secondaryText).lineLimit(1)
                } else if !item.year.isEmpty {
                    Text("\(item.year) · Movie").font(.subheadline).foregroundStyle(VixTheme.secondaryText)
                }
            }
        }
    }

    private var footer: some View {
        VStack(spacing: 8) {
            HStack {
                if let size = source?.sizeBytes { Label(OfflineStore.format(size), systemImage: "arrow.down.circle") }
                Spacer()
                if let free {
                    Text(tooBig ? "Only \(OfflineStore.format(free)) free on this iPhone" : "\(OfflineStore.format(free)) free")
                        .foregroundStyle(tooBig ? VixTheme.danger : VixTheme.secondaryText)
                }
            }
            .font(.caption.weight(.semibold))
            .foregroundStyle(VixTheme.secondaryText)
            Button {
                begin()
            } label: {
                Label(starting ? "Starting…" : "Download", systemImage: "arrow.down.circle.fill")
            }
            .buttonStyle(DownloadButtonStyle(kind: .primary))
            .disabled(source == nil || starting || tooBig)
        }
        .padding(.horizontal, 20).padding(.top, 10).padding(.bottom, 6)
        .background(.ultraThinMaterial)
    }

    /// A source as the player lists it: its resolution, then its size, and how good the picture is.
    private func sourceRow(_ s: Torrentio.Source) -> some View {
        let facts = SourceRating.parse(s.name)
        let rating = SourceRating.rateQuality(facts, mbps: Torrentio.megabitsPerSecond(bytes: s.sizeBytes, minutes: minutes))
        let size = s.sizeBytes.map { OfflineStore.format($0) } ?? facts.size
        let detail = [size, facts.multiLanguage ? "Several languages" : nil].compactMap { $0 }.joined(separator: " · ")
        let word = SourceRating.qualityWords[max(0, min(SourceRating.qualityWords.count - 1, rating.level - 1))]
        return HStack(alignment: .firstTextBaseline, spacing: 8) {
            VStack(alignment: .leading, spacing: 3) {
                Text(facts.resolution).font(.subheadline.weight(.semibold)).lineLimit(1)
                if !detail.isEmpty { Text(detail).font(.caption).foregroundStyle(VixTheme.secondaryText).lineLimit(1) }
            }
            Spacer(minLength: 8)
            Text(word).font(.caption.weight(.semibold)).foregroundStyle(VixTheme.secondaryText)
                .accessibilityLabel("Picture quality: \(word)")
        }
    }

    private func group<Content: View>(_ title: String, footer: String, @ViewBuilder content: () -> Content) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(title).font(.subheadline.weight(.semibold)).foregroundStyle(VixTheme.secondaryText).padding(.leading, 4)
                .accessibilityAddTraits(.isHeader)
            VStack(spacing: 0) { content() }
                .background(VixTheme.surface, in: RoundedRectangle(cornerRadius: VixTheme.Radius.medium, style: .continuous))
            Text(footer).font(.caption).foregroundStyle(VixTheme.secondaryText).padding(.horizontal, 4)
        }
    }

    private func choiceRow<Label: View>(selected: Bool, action: @escaping () -> Void, @ViewBuilder label: () -> Label) -> some View {
        Button(action: action) {
            HStack(spacing: 12) {
                Image(systemName: selected ? "checkmark.circle.fill" : "circle")
                    .font(.title3).foregroundStyle(selected ? Color.white : VixTheme.tertiaryText)
                label().frame(maxWidth: .infinity, alignment: .leading)
            }
            .padding(.vertical, 12).padding(.horizontal, 14)
            .frame(minHeight: 44)
            .background(selected ? Color.white.opacity(0.06) : Color.clear)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(selected ? .isSelected : [])
    }

    /// Raw text in the viewer's words, with the text itself kept for Copy Details.
    private func problem(raw: String) -> DownloadProblem {
        var p = DownloadProblem.of(state: .failed, error: raw)
        if p.title == "Couldn’t download" { p.title = "Couldn’t get this ready to download" }
        return p
    }

    private func problem(error: Error) -> DownloadProblem {
        var p = problem(raw: error.localizedDescription)
        p.details = ErrorReport.describe(error)
        return p
    }

    private func load() async {
        if let raw = await OfflineStore.downloadProblem() { error = problem(raw: raw); return }
        guard let token = RealDebrid.token() else {
            error = problem(raw: "Connect Real-Debrid or Vela Tunnel in Settings › Servers to download.")
            return
        }
        guard let id = await request.imdbID() else {
            error = DownloadProblem(title: "This title can’t be downloaded", message: "There’s no file for it on this server yet.",
                                    details: ["The catalogue has no IMDb id for this title"])
            return
        }
        imdb = id
        let e = request.episode
        do {
            async let found = Torrentio.sources(imdbId: id, season: e?.season, episode: e?.episode, token: token)
            async let runtime = request.runtime()
            let list = try await found
            minutes = await runtime
            guard !list.isEmpty else {
                error = DownloadProblem(title: "No file for this \(e == nil ? "movie" : "episode") yet",
                                        message: e == nil ? "Try again later, or choose another server." : "Try another episode, or try again later.",
                                        details: ["No Real-Debrid files"])
                return
            }
            sources = list
            // First pick: the file closest to the one last watched for this title, else the best-ranked one.
            if let pref = SourcePreferences.load(item.id), pref.server == SourcePreferences.serverKey(Torrentio.base) {
                let scores = list.map { SourcePreferences.similarity(name: $0.name, release: $0.release, to: pref) }
                chosen = scores.max().flatMap { best in best > 0 ? scores.firstIndex(of: best) : nil } ?? 0
            } else {
                chosen = 0
            }
        } catch {
            self.error = problem(error: error)
            return
        }
        async let o = Torrentio.openSubtitles(imdbId: id, season: e?.season, episode: e?.episode)
        async let s = SubDL.search(imdbId: id, season: e?.season, episode: e?.episode)
        (openSubs, subdl) = await (o, s)
        captionsLoaded = true
    }

    private func begin() {
        guard let source, let imdb else { return }
        starting = true
        let title = OfflineTitle(tmdbId: item.tmdbId, type: item.type, title: item.title, overview: item.description, year: item.year,
                                 rating: item.rating, posterPath: item.posterPath, backdropPath: item.backdropPath, genres: "", imdbId: imdb)
        do {
            try OfflineStore.shared.start(title: title, episode: request.episode, source: source, caption: caption.flatMap { captions.indices.contains($0) ? captions[$0] : nil })
            // Remembered like a played file, so the next episode starts from the same release.
            SourcePreferences.save(SourcePreference(server: SourcePreferences.serverKey(Torrentio.base), name: source.name, release: source.release), for: item.id)
            started = true
            Haptics.success()
            dismiss()
        } catch {
            self.error = problem(error: error)
            starting = false
        }
    }
}

// MARK: - Confirmations

/// The words of a delete or cancel confirmation for one download.
@MainActor
private enum DeleteWords {
    static func title(_ d: OfflineDownload) -> String { d.state == .done ? "Delete this download?" : "Cancel this download?" }
    static func button(_ d: OfflineDownload) -> String { d.state == .done ? "Delete Download" : "Cancel Download" }
    static func message(_ d: OfflineDownload) -> String {
        d.state == .done
            ? "\(DownloadText.what(d)) will be deleted from this iPhone. You can download it again later."
            : "\(DownloadText.what(d)) stops downloading, and what’s downloaded so far is deleted."
    }
    static func keep(_ d: OfflineDownload) -> String { d.state == .done ? "Cancel" : "Keep Downloading" }
}

// MARK: - One download in detail

struct DownloadDetailSheet: View {
    let id: String
    @Environment(\.dismiss) private var dismiss
    @State private var confirmDelete = false
    @State private var deletions = 0
    private var store: OfflineStore { OfflineStore.shared }

    var body: some View {
        NavigationStack {
            Group {
                if let d = store.download(id) { content(d) } else { Color.clear.onAppear { dismiss() } }
            }
            .background(VixTheme.background.ignoresSafeArea())
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .topBarTrailing) { Button("Done") { dismiss() } } }
        }
        .preferredColorScheme(.dark)
        .sensoryFeedback(.impact(weight: .medium), trigger: deletions)
    }

    private func content(_ d: OfflineDownload) -> some View {
        let fraction = store.shownFraction(d)
        let speed = store.speed[d.id] ?? 0
        let left = OfflineStore.roughTime(store.eta[d.id])
        return ScrollView {
            VStack(alignment: .leading, spacing: 20) {
                HStack(spacing: 14) {
                    OfflineArt(file: store.posterURL(d.title), remote: TMDBImage.url(path: d.title.posterPath, size: .w500))
                        .frame(width: 54, height: 81).clipShape(RoundedRectangle(cornerRadius: VixTheme.Radius.small, style: .continuous))
                    VStack(alignment: .leading, spacing: 4) {
                        Text(d.title.title).font(.title3.weight(.bold)).lineLimit(2)
                        Text(DownloadText.subtitle(d)).font(.subheadline).foregroundStyle(VixTheme.secondaryText).lineLimit(1)
                    }
                }
                VStack(alignment: .leading, spacing: 14) {
                    HStack(alignment: .lastTextBaseline) {
                        (Text("\(Int((fraction * 100).rounded(.down)))").font(.largeTitle.weight(.bold)).monospacedDigit()
                            + Text("%").font(.title3.weight(.semibold)).foregroundStyle(VixTheme.secondaryText))
                            .fontDesign(.rounded)
                        Spacer()
                        HStack(spacing: 4) {
                            Label(DownloadText.stateName(d), systemImage: statusIcon(d))
                                .foregroundStyle(d.state == .failed ? VixTheme.danger : d.state == .waiting ? VixTheme.warning : VixTheme.primaryText)
                            if d.state == .downloading, let left {
                                Text("· \(left) left").foregroundStyle(VixTheme.secondaryText)
                            }
                        }
                        .font(.subheadline.weight(.semibold))
                    }
                    OfflineProgressBar(fraction: fraction, state: d.state, height: 8)
                    if d.state == .failed || d.state == .waiting {
                        DownloadProblemView(download: d, location: "Downloads › Download Details")
                    }
                }
                .padding(18)
                .background(VixTheme.surface, in: RoundedRectangle(cornerRadius: VixTheme.Radius.large, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: VixTheme.Radius.large, style: .continuous).stroke(VixTheme.edge, lineWidth: 1))

                LazyVGrid(columns: [GridItem(.flexible(), spacing: 10), GridItem(.flexible(), spacing: 10)], spacing: 10) {
                    stat("Speed", d.state == .downloading && speed > 0 ? "\(OfflineStore.format(Int64(speed)))/s" : "—")
                    stat("Time Left", d.state == .done ? "Done" : d.state == .downloading ? (left ?? "—") : "—")
                    stat("Downloaded", OfflineStore.format(store.shownBytes(d)))
                    stat("Size", d.total > 0 ? OfflineStore.format(d.total) : d.source.sizeBytes.map { "About \(OfflineStore.format($0))" } ?? "—")
                }

                VStack(spacing: 0) {
                    if let server = d.stream?.server {
                        row("Server", server)
                        Divider().overlay(VixTheme.edge)
                    }
                    if let quality = DownloadText.quality(d) {
                        row("Quality", quality)
                        Divider().overlay(VixTheme.edge)
                    } else if let stream = DownloadText.streamSource(d) {
                        row("Source", stream)
                        Divider().overlay(VixTheme.edge)
                    }
                    row("Captions", d.caption.map { $0.saved ? $0.label : "\($0.label) (not saved yet)" } ?? "Only those in the file")
                    Divider().overlay(VixTheme.edge)
                    row("Started", d.createdAt.formatted(date: .abbreviated, time: .shortened))
                }
                .background(VixTheme.surface, in: RoundedRectangle(cornerRadius: VixTheme.Radius.medium, style: .continuous))

                VStack(spacing: 10) {
                    switch d.state {
                    case .done: EmptyView()
                    case .paused, .failed:
                        Button { store.resume(d.id) } label: {
                            Label(d.state == .failed ? "Try Again" : "Resume", systemImage: d.state == .failed ? "arrow.clockwise" : "play.fill")
                        }
                        .buttonStyle(DownloadButtonStyle(kind: .primary))
                    default:
                        Button { store.pause(d.id) } label: { Label("Pause", systemImage: "pause.fill") }
                            .buttonStyle(DownloadButtonStyle())
                    }
                    Button(role: .destructive) { confirmDelete = true } label: {
                        Label(DeleteWords.button(d), systemImage: "trash")
                    }
                    .buttonStyle(DownloadButtonStyle(kind: .destructive))
                }
            }
            .padding(20)
        }
        .confirmationDialog(DeleteWords.title(d), isPresented: $confirmDelete, titleVisibility: .visible) {
            Button(DeleteWords.button(d), role: .destructive) { store.remove(d.id); Haptics.delete(); dismiss() }
            Button(DeleteWords.keep(d), role: .cancel) {}
        } message: {
            Text(DeleteWords.message(d))
        }
    }

    private func statusIcon(_ d: OfflineDownload) -> String {
        switch d.state {
        case .downloading: return "arrow.down.circle"
        case .queued: return "clock"
        case .paused: return "pause.circle"
        case .waiting: return "wifi.exclamationmark"
        case .failed: return "exclamationmark.triangle"
        case .done: return "checkmark.circle.fill"
        }
    }

    private func stat(_ label: String, _ value: String) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(label).font(.caption).foregroundStyle(VixTheme.secondaryText)
            Text(value).font(.headline).monospacedDigit().lineLimit(1).minimumScaleFactor(0.7)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(14)
        .background(VixTheme.surface, in: RoundedRectangle(cornerRadius: VixTheme.Radius.medium, style: .continuous))
        .accessibilityElement(children: .combine)
    }

    private func row(_ label: String, _ value: String) -> some View {
        HStack(alignment: .firstTextBaseline) {
            Text(label).font(.subheadline)
            Spacer(minLength: 16)
            Text(value).font(.subheadline).foregroundStyle(VixTheme.secondaryText).multilineTextAlignment(.trailing).lineLimit(2)
        }
        .padding(.vertical, 12).padding(.horizontal, 14)
        .frame(minHeight: 44)
    }
}

// MARK: - Manage

struct ManageDownloadSheet: View {
    let titleKey: String
    let credential: String
    @Environment(\.dismiss) private var dismiss
    @State private var online = ConnectionMonitor.shared.isOnline
    @State private var confirm: OfflineDownload?
    @State private var confirmAll = false
    @State private var detail: String?
    @State private var deletions = 0
    private var store: OfflineStore { OfflineStore.shared }

    var body: some View {
        NavigationStack {
            let mine = store.downloads(of: titleKey)
            ScrollView {
                if let first = mine.first {
                    VStack(alignment: .leading, spacing: 20) {
                        HStack(spacing: 14) {
                            OfflineArt(file: store.posterURL(first.title), remote: TMDBImage.url(path: first.title.posterPath, size: .w500))
                                .frame(width: 54, height: 81).clipShape(RoundedRectangle(cornerRadius: VixTheme.Radius.small, style: .continuous))
                            VStack(alignment: .leading, spacing: 4) {
                                Text(first.title.title).font(.title3.weight(.bold)).lineLimit(2)
                                Text("\(OfflineStore.format(mine.reduce(Int64(0)) { $0 + store.shownBytes($1) })) on this iPhone")
                                    .font(.subheadline).foregroundStyle(VixTheme.secondaryText)
                            }
                        }
                        if first.title.type == .movie {
                            VStack(spacing: 0) {
                                if let quality = DownloadText.quality(first) {
                                    infoRow("Quality", quality)
                                    Divider().overlay(VixTheme.edge)
                                }
                                infoRow("Size", OfflineStore.format(first.total > 0 ? first.total : first.bytes))
                                Divider().overlay(VixTheme.edge)
                                infoRow("Captions", first.caption?.label ?? "Only those in the file")
                                if let completed = first.completedAt {
                                    Divider().overlay(VixTheme.edge)
                                    infoRow("Downloaded", completed.formatted(date: .abbreviated, time: .omitted))
                                }
                            }
                            .background(VixTheme.surface, in: RoundedRectangle(cornerRadius: VixTheme.Radius.medium, style: .continuous))
                            Button(role: .destructive) { confirm = first } label: {
                                Label(DeleteWords.button(first), systemImage: "trash")
                            }
                            .buttonStyle(DownloadButtonStyle(kind: .destructive))
                        } else {
                            episodeList(mine)
                            if mine.count > 1 {
                                Button(role: .destructive) { confirmAll = true } label: { Label("Delete All", systemImage: "trash") }
                                    .buttonStyle(DownloadButtonStyle(kind: .destructive))
                            }
                            MoreEpisodesSection(base: mine.first { $0.state == .done } ?? first, have: mine, online: online, credential: credential)
                        }
                    }
                    .padding(20)
                } else {
                    Color.clear.onAppear { dismiss() }
                }
            }
            .background(VixTheme.background.ignoresSafeArea())
            .navigationTitle("Manage Download")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .topBarTrailing) { Button("Done") { dismiss() } } }
            .onReceive(NotificationCenter.default.publisher(for: ConnectionMonitor.changed)) { _ in
                Task { @MainActor in online = ConnectionMonitor.shared.isOnline }
            }
            .confirmationDialog(confirm.map { DeleteWords.title($0) } ?? "", isPresented: Binding(get: { confirm != nil }, set: { if !$0 { confirm = nil } }),
                                titleVisibility: .visible, presenting: confirm) { d in
                Button(DeleteWords.button(d), role: .destructive) { store.remove(d.id); deletions += 1; confirm = nil }
                Button(DeleteWords.keep(d), role: .cancel) { confirm = nil }
            } message: { d in
                Text(DeleteWords.message(d))
            }
            .confirmationDialog("Delete every download of this show?", isPresented: $confirmAll, titleVisibility: .visible) {
                Button("Delete \(mine.count) Downloads", role: .destructive) {
                    for d in mine { store.remove(d.id) }
                    Haptics.delete()
                    dismiss()
                }
            } message: {
                Text("All \(mine.count) episodes of \(mine.first?.title.title ?? "this show") will be deleted from this iPhone, and the ones still downloading stop.")
            }
            .sheet(item: Binding(get: { detail.map { DetailID(id: $0) } }, set: { detail = $0?.id })) { DownloadDetailSheet(id: $0.id) }
        }
        .preferredColorScheme(.dark)
        .sensoryFeedback(.impact(weight: .medium), trigger: deletions)
    }

    private func episodeList(_ mine: [OfflineDownload]) -> some View {
        let seasons = Array(Set(mine.compactMap { $0.episode?.season })).sorted()
        return ForEach(seasons, id: \.self) { s in
            VStack(alignment: .leading, spacing: 8) {
                if !(mine.first.map { DownloadText.isAnime($0) } ?? false) {
                    Text("Season \(s)").font(.subheadline.weight(.semibold)).foregroundStyle(VixTheme.secondaryText).padding(.leading, 4)
                        .accessibilityAddTraits(.isHeader)
                }
                VStack(spacing: 0) {
                    let list = mine.filter { $0.episode?.season == s }
                    ForEach(list) { d in
                        HStack(spacing: 8) {
                            Text("E\(d.episode?.episode ?? 0)").font(.subheadline.weight(.bold)).monospacedDigit().foregroundStyle(VixTheme.secondaryText).frame(width: 34, alignment: .leading)
                            VStack(alignment: .leading, spacing: 2) {
                                Text(d.episode?.name.isEmpty == false ? d.episode!.name : "Episode \(d.episode?.episode ?? 0)").font(.subheadline).lineLimit(1)
                                Text(subline(d)).font(.caption).foregroundStyle(d.state == .failed ? VixTheme.danger : VixTheme.secondaryText).lineLimit(1)
                            }
                            Spacer()
                            if d.state != .done {
                                Button { detail = d.id } label: {
                                    Image(systemName: "info.circle").frame(width: 44, height: 44).contentShape(Rectangle())
                                }
                                .buttonStyle(.plain).foregroundStyle(VixTheme.secondaryText)
                                .accessibilityLabel("Details")
                            }
                            Button { confirm = d } label: {
                                Image(systemName: "trash").frame(width: 44, height: 44).contentShape(Rectangle())
                            }
                            .buttonStyle(.plain).foregroundStyle(VixTheme.danger)
                            .accessibilityLabel("Delete episode \(d.episode?.episode ?? 0)")
                        }
                        .padding(.vertical, 2).padding(.leading, 14).padding(.trailing, 4)
                        if d.id != list.last?.id { Divider().overlay(VixTheme.edge) }
                    }
                }
                .background(VixTheme.surface, in: RoundedRectangle(cornerRadius: VixTheme.Radius.medium, style: .continuous))
            }
        }
    }

    private func subline(_ d: OfflineDownload) -> String {
        switch d.state {
        case .done: return OfflineStore.format(d.total)
        case .failed, .waiting: return store.stateLine(d)
        default:
            let total = d.total > 0 ? OfflineStore.format(d.total) : "…"
            return "\(store.stateLine(d)) · \(OfflineStore.format(store.shownBytes(d))) of \(total)"
        }
    }

    private func infoRow(_ label: String, _ value: String) -> some View {
        HStack(alignment: .firstTextBaseline) {
            Text(label).font(.subheadline)
            Spacer(minLength: 16)
            Text(value).font(.subheadline).foregroundStyle(VixTheme.secondaryText).multilineTextAlignment(.trailing).lineLimit(2)
        }
        .padding(.vertical, 12).padding(.horizontal, 14)
        .frame(minHeight: 44)
    }
}

private struct DetailID: Identifiable { let id: String }

/// With a connection: the show's other episodes, each downloaded with the file closest to the ones already saved.
private struct MoreEpisodesSection: View {
    let base: OfflineDownload
    let have: [OfflineDownload]
    let online: Bool
    let credential: String
    @State private var seasons: [Int] = []
    @State private var season: Int
    @State private var episodes: [Episode]?
    @State private var picked: Set<Int> = []
    @State private var busy = false
    @State private var problem: DownloadProblem?
    @State private var startedCount = 0

    init(base: OfflineDownload, have: [OfflineDownload], online: Bool, credential: String) {
        self.base = base
        self.have = have
        self.online = online
        self.credential = credential
        _season = State(initialValue: base.episode?.season ?? 1)
    }

    private func saved(_ e: Int) -> Bool { have.contains { $0.episode?.season == season && $0.episode?.episode == e && $0.state != .failed } }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("More Episodes").font(.subheadline.weight(.semibold)).foregroundStyle(VixTheme.secondaryText).padding(.leading, 4)
                .accessibilityAddTraits(.isHeader)
            VStack(alignment: .leading, spacing: 0) {
                if !online {
                    Label("Connect to the internet to download more episodes.", systemImage: "wifi.slash")
                        .font(.subheadline).foregroundStyle(VixTheme.secondaryText).padding(14)
                } else {
                    if seasons.count > 1 {
                        Picker("Season", selection: $season) { ForEach(seasons, id: \.self) { Text("Season \($0)").tag($0) } }
                            .pickerStyle(.menu).tint(.white).padding(.horizontal, 8).padding(.vertical, 4)
                        Divider().overlay(VixTheme.edge)
                    }
                    if let episodes {
                        let missing = episodes.filter { !saved($0.episodeNumber) }
                        if missing.isEmpty {
                            Text("Every episode of season \(season) is downloaded.").font(.subheadline).foregroundStyle(VixTheme.secondaryText).padding(14)
                        } else {
                            ForEach(missing) { e in
                                let on = picked.contains(e.episodeNumber)
                                Button {
                                    if on { picked.remove(e.episodeNumber) } else { picked.insert(e.episodeNumber) }
                                } label: {
                                    HStack(spacing: 12) {
                                        Image(systemName: on ? "checkmark.circle.fill" : "circle")
                                            .font(.title3).foregroundStyle(on ? Color.white : VixTheme.tertiaryText)
                                        Text("E\(e.episodeNumber)").font(.subheadline.weight(.bold)).monospacedDigit().foregroundStyle(VixTheme.secondaryText)
                                        Text(e.name ?? "Episode \(e.episodeNumber)").font(.subheadline).lineLimit(1)
                                        Spacer()
                                        if let r = e.runtime { Text(DownloadText.minutes(r)).font(.caption).foregroundStyle(VixTheme.secondaryText) }
                                    }
                                    .padding(.vertical, 10).padding(.horizontal, 14).frame(minHeight: 44).contentShape(Rectangle())
                                }
                                .buttonStyle(.plain)
                                .accessibilityAddTraits(on ? .isSelected : [])
                            }
                            Divider().overlay(VixTheme.edge)
                            HStack {
                                Button(picked.count == missing.count ? "Select None" : "Select All") {
                                    picked = picked.count == missing.count ? [] : Set(missing.map(\.episodeNumber))
                                }
                                .font(.subheadline.weight(.semibold))
                                .tint(.white)
                                Spacer()
                                Button {
                                    Task { await download(missing.filter { picked.contains($0.episodeNumber) }) }
                                } label: {
                                    Label(busy ? "Starting…" : picked.isEmpty ? "Download" : "Download \(picked.count) \(picked.count == 1 ? "Episode" : "Episodes")",
                                          systemImage: "arrow.down.circle.fill")
                                        .font(.subheadline.weight(.semibold))
                                }
                                .tint(.white)
                                .disabled(picked.isEmpty || busy)
                            }
                            .padding(14)
                        }
                    } else {
                        HStack(spacing: 8) { ProgressView().controlSize(.small); Text("Loading episodes…").font(.footnote).foregroundStyle(VixTheme.secondaryText) }.padding(14)
                    }
                    if let problem {
                        VStack(alignment: .leading, spacing: 4) {
                            Text(problem.title).font(.subheadline.weight(.semibold))
                            Text(problem.message).font(.footnote).foregroundStyle(VixTheme.secondaryText)
                            CopyDetailsButton(report: ErrorReport(
                                title: problem.title, message: problem.message, location: "Downloads › Manage", doing: "Downloading more episodes",
                                item: ErrorReport.itemLine(title: base.title.title, type: base.title.type.rawValue, id: base.title.tmdbId, season: season),
                                server: RealDebrid.isTunnel ? "Vela Tunnel" : "Real-Debrid", details: problem.details))
                                .buttonStyle(.bordered).controlSize(.small).tint(.white).padding(.top, 4)
                        }
                        .padding([.horizontal, .bottom], 14)
                    }
                }
            }
            .background(VixTheme.surface, in: RoundedRectangle(cornerRadius: VixTheme.Radius.medium, style: .continuous))
            Text("New episodes download in the same quality as the ones you have.")
                .font(.caption).foregroundStyle(VixTheme.secondaryText).padding(.horizontal, 4)
        }
        .sensoryFeedback(.success, trigger: startedCount)
        .task(id: online) { await loadSeasons() }
        .task(id: "\(season)-\(online)") { await loadEpisodes() }
    }

    private func loadSeasons() async {
        guard online, seasons.isEmpty else { return }
        if let details = try? await TMDBClient().tvDetails(id: base.title.tmdbId, credential: credential) {
            seasons = details.usableSeasons.map(\.seasonNumber).filter { $0 > 0 }
        }
    }

    private func loadEpisodes() async {
        guard online else { return }
        episodes = nil
        picked = []
        let details = try? await TMDBClient().tvDetails(id: base.title.tmdbId, credential: credential)
        let list = (try? await TMDBClient().season(tvId: base.title.tmdbId, seasonNumber: season, credential: credential, schedule: details?.schedule))?.episodes ?? []
        episodes = list.sorted { $0.episodeNumber < $1.episodeNumber }
    }

    private func download(_ chosen: [Episode]) async {
        guard !chosen.isEmpty else { return }
        busy = true
        problem = nil
        let list = chosen.map { OfflineEpisode(season: season, episode: $0.episodeNumber, name: $0.name ?? "", overview: $0.overview ?? "", runtime: $0.runtime, stillPath: $0.stillPath) }
        let result = await OfflineStore.shared.more(base: base, episodes: list)
        if result.started > 0 { startedCount += result.started }
        if !result.missing.isEmpty {
            let names = result.missing.joined(separator: ", ")
            problem = DownloadProblem(title: "No file found for \(names)",
                                      message: "Try those again later, or download them one at a time with another source.",
                                      details: ["Missing: \(names)"])
        }
        picked = []
        busy = false
    }
}

// MARK: - The episodes of a downloaded show, in the player

struct OfflineEpisodeSection: View {
    @Bindable var viewModel: CatalogViewModel
    @State private var season: Int?
    @State private var detail: String?
    @State private var deleting: OfflineDownload?
    @State private var deletions = 0
    private var store: OfflineStore { OfflineStore.shared }

    var body: some View {
        if let current = viewModel.offlineDownload, current.episode != nil {
            let all = store.downloads(of: current.titleKey)
            let seasons = Array(Set(all.compactMap { $0.episode?.season })).sorted()
            let shown = season ?? current.episode?.season ?? seasons.first ?? 1
            VStack(alignment: .leading, spacing: 12) {
                HStack {
                    Text("Episodes").font(.title3.weight(.bold))
                    Spacer()
                    if seasons.count > 1 {
                        Menu {
                            ForEach(seasons, id: \.self) { s in Button("Season \(s)") { season = s } }
                        } label: {
                            Label("Season \(shown)", systemImage: "chevron.up.chevron.down").font(.subheadline.weight(.semibold))
                        }
                        .tint(.white)
                    } else if !DownloadText.isAnime(current) {
                        Text("Season \(shown)").font(.subheadline.weight(.semibold)).foregroundStyle(VixTheme.secondaryText)
                    }
                }
                ForEach(all.filter { $0.episode?.season == shown }) { d in
                    Button {
                        if d.state == .done { viewModel.playOffline(d) } else { detail = d.id }
                    } label: { row(d, playing: d.id == current.id) }
                    .buttonStyle(.plain)
                    .contextMenu {
                        if d.state == .done {
                            Button { viewModel.playOffline(d) } label: { Label("Play", systemImage: "play.fill") }
                        } else {
                            Button { detail = d.id } label: { Label("Details", systemImage: "info.circle") }
                            if d.state == .paused || d.state == .failed {
                                Button { store.resume(d.id) } label: {
                                    Label(d.state == .failed ? "Try Again" : "Resume", systemImage: d.state == .failed ? "arrow.clockwise" : "play.fill")
                                }
                            } else {
                                Button { store.pause(d.id) } label: { Label("Pause", systemImage: "pause.fill") }
                            }
                        }
                        Divider()
                        Button(role: .destructive) { deleting = d } label: {
                            Label(DeleteWords.button(d), systemImage: "trash")
                        }
                    }
                }
            }
            .sheet(item: Binding(get: { detail.map { DetailID(id: $0) } }, set: { detail = $0?.id })) { DownloadDetailSheet(id: $0.id) }
            .confirmationDialog(deleting.map { DeleteWords.title($0) } ?? "", isPresented: Binding(get: { deleting != nil }, set: { if !$0 { deleting = nil } }),
                                titleVisibility: .visible, presenting: deleting) { d in
                Button(DeleteWords.button(d), role: .destructive) { store.remove(d.id); deletions += 1; deleting = nil }
                Button(DeleteWords.keep(d), role: .cancel) { deleting = nil }
            } message: { d in
                Text(DeleteWords.message(d))
            }
            .sensoryFeedback(.impact(weight: .medium), trigger: deletions)
        }
    }

    private func row(_ d: OfflineDownload, playing: Bool) -> some View {
        let e = d.episode!
        let number = DownloadText.isAnime(d) ? "Episode \(e.episode)" : "S\(e.season) · E\(e.episode)"
        return HStack(spacing: 12) {
            ZStack(alignment: .bottom) {
                OfflineArt(file: store.stillURL(d), remote: TMDBImage.url(path: e.stillPath, size: .w500))
                    .frame(width: 128, height: 72)
                    .opacity(d.state == .done ? 1 : 0.55)
                Image(systemName: d.state == .done ? "play.fill" : "arrow.down")
                    .font(.caption.weight(.bold)).foregroundStyle(.white)
                    .frame(width: 30, height: 30).background(.black.opacity(0.45), in: Circle())
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                if d.state != .done { OfflineProgressBar(fraction: store.shownFraction(d), state: d.state, height: 3).padding(6) }
            }
            .frame(width: 128, height: 72)
            .clipShape(RoundedRectangle(cornerRadius: VixTheme.Radius.small, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: VixTheme.Radius.small, style: .continuous)
                .stroke(playing ? Color.white : VixTheme.edge, lineWidth: playing ? 2 : 1))
            VStack(alignment: .leading, spacing: 3) {
                Text("\(number)\(e.runtime.map { " · \(DownloadText.minutes($0))" } ?? "")").font(.caption.weight(.semibold)).foregroundStyle(VixTheme.secondaryText)
                Text(e.name.isEmpty ? "Episode \(e.episode)" : e.name).font(.subheadline.weight(.semibold)).lineLimit(1)
                Text(d.state == .done ? e.overview : store.stateLine(d)).font(.caption)
                    .foregroundStyle(d.state == .failed ? VixTheme.danger : VixTheme.secondaryText).lineLimit(2)
            }
            Spacer(minLength: 0)
        }
        .contentShape(Rectangle())
        .accessibilityAddTraits(playing ? .isSelected : [])
    }
}

// MARK: - The Downloads tab

struct DownloadsTabView: View {
    @Environment(AppStore.self) private var store
    @State private var viewModel: CatalogViewModel?
    @State private var detail: String?
    @State private var managing: String?
    @State private var online = ConnectionMonitor.shared.isOnline
    /// Downloads waiting for the viewer to confirm they go.
    @State private var deleting: [OfflineDownload] = []
    @State private var deletions = 0
    private var offline: OfflineStore { OfflineStore.shared }
    private var columns: [GridItem] { [GridItem(.adaptive(minimum: 140, maximum: 220), spacing: 14)] }

    var body: some View {
        NavigationStack {
            Group {
                if offline.items.isEmpty {
                    ContentUnavailableView("Nothing Downloaded Yet", systemImage: "arrow.down.circle",
                                           description: Text("Open a movie or show and choose Download to watch it without a connection."))
                } else {
                    ScrollView {
                        summary.padding(.horizontal, 20).padding(.top, 4)
                        if !online {
                            Label("You’re offline. Everything downloaded still plays.", systemImage: "wifi.slash")
                                .font(.footnote).foregroundStyle(VixTheme.secondaryText)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .padding(12)
                                .background(VixTheme.surface, in: RoundedRectangle(cornerRadius: VixTheme.Radius.medium, style: .continuous))
                                .padding(.horizontal, 20).padding(.top, 12)
                        }
                        downloadingList.padding(.horizontal, 20).padding(.top, 14)
                        let library = offline.titles.filter { $0.items.contains { $0.state == .done } }
                        if !library.isEmpty, offline.items.contains(where: { $0.state != .done }) {
                            HStack(alignment: .firstTextBaseline, spacing: 6) {
                                Text("Downloaded").font(.title3.weight(.bold))
                                Text("\(library.count)").font(.subheadline.weight(.bold)).foregroundStyle(VixTheme.secondaryText).monospacedDigit()
                            }
                            .accessibilityElement(children: .combine)
                            .accessibilityAddTraits(.isHeader)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .padding(.horizontal, 20).padding(.top, 20)
                        }
                        LazyVGrid(columns: columns, spacing: 18) {
                            // The library: titles with something to watch (the rest are in Downloading above).
                            ForEach(library) { entry in
                                card(entry.title, entry.items)
                            }
                        }
                        .padding(20)
                    }
                }
            }
            .background(VixTheme.background.ignoresSafeArea())
            .navigationTitle("Downloads")
            .navigationBarTitleDisplayMode(.large)
        }
        .task { if viewModel == nil { viewModel = CatalogViewModel(store: store) } }
        .onReceive(NotificationCenter.default.publisher(for: ConnectionMonitor.changed)) { _ in
            Task { @MainActor in online = ConnectionMonitor.shared.isOnline }
        }
        .sheet(isPresented: Binding(get: { viewModel?.isPlayerPresented ?? false }, set: { viewModel?.isPlayerPresented = $0 })) {
            if let viewModel { PlayerSheet(viewModel: viewModel) }
        }
        .sheet(item: Binding(get: { detail.map { DetailID(id: $0) } }, set: { detail = $0?.id })) { DownloadDetailSheet(id: $0.id) }
        .sheet(item: Binding(get: { managing.map { DetailID(id: $0) } }, set: { managing = $0?.id })) { ManageDownloadSheet(titleKey: $0.id, credential: store.credential) }
        .confirmationDialog(deleteTitle, isPresented: Binding(get: { !deleting.isEmpty }, set: { if !$0 { deleting = [] } }), titleVisibility: .visible) {
            Button(deleteButton, role: .destructive) {
                for d in deleting { offline.remove(d.id) }
                deleting = []
                deletions += 1
            }
            if let one = deleting.first, deleting.count == 1 {
                Button(DeleteWords.keep(one), role: .cancel) { deleting = [] }
            }
        } message: {
            Text(deleteMessage)
        }
        .sensoryFeedback(.impact(weight: .medium), trigger: deletions)
    }

    private var deleteTitle: String {
        if deleting.count > 1 { return "Delete every download of this show?" }
        return deleting.first.map { DeleteWords.title($0) } ?? ""
    }
    private var deleteButton: String {
        if deleting.count > 1 { return "Delete \(deleting.count) Downloads" }
        return deleting.first.map { DeleteWords.button($0) } ?? "Delete Download"
    }
    private var deleteMessage: String {
        if deleting.count > 1, let first = deleting.first {
            return "All \(deleting.count) episodes of \(first.title.title) will be deleted from this iPhone, and the ones still downloading stop."
        }
        return deleting.first.map { DeleteWords.message($0) } ?? ""
    }

    /// Press and hold on a download on its way: details, pause or carry on, manage, cancel.
    @ViewBuilder private func rowMenu(_ d: OfflineDownload) -> some View {
        Button { detail = d.id } label: { Label("Details", systemImage: "info.circle") }
        if d.state == .paused || d.state == .failed {
            Button { offline.resume(d.id) } label: {
                Label(d.state == .failed ? "Try Again" : "Resume", systemImage: d.state == .failed ? "arrow.clockwise" : "play.fill")
            }
        } else {
            Button { offline.pause(d.id) } label: { Label("Pause", systemImage: "pause.fill") }
        }
        Button { managing = d.titleKey } label: { Label("Manage Download", systemImage: "slider.horizontal.3") }
        Divider()
        Button(role: .destructive) { deleting = [d] } label: { Label("Cancel Download", systemImage: "xmark.circle") }
    }

    /// Press and hold on a poster: play, manage, favourite, delete.
    @ViewBuilder private func titleMenu(_ title: OfflineTitle, _ items: [OfflineDownload]) -> some View {
        if let pick = items.first(where: { $0.state == .done }) {
            Button { play(pick) } label: { Label("Play", systemImage: "play.fill") }
        }
        Button { managing = items.first?.titleKey } label: { Label("Manage Download", systemImage: "slider.horizontal.3") }
        let favorite = store.isFavorite(title.mediaItem)
        Button { store.toggleFavorite(title.mediaItem) } label: {
            Label(favorite ? "Remove from Favourites" : "Add to Favourites", systemImage: favorite ? "heart.slash" : "heart")
        }
        Divider()
        Button(role: .destructive) { deleting = items } label: {
            Label(items.count > 1 ? "Delete All \(items.count) Downloads" : "Delete Download", systemImage: "trash")
        }
    }

    private func play(_ d: OfflineDownload) {
        Task {
            if viewModel == nil { viewModel = CatalogViewModel(store: store) }
            await viewModel?.openOffline(d)
        }
    }

    /// Every download on its way, one row each (a show with several episodes going shows them all).
    @ViewBuilder private var downloadingList: some View {
        let going = offline.items.filter { $0.state != .done }.sorted { $0.createdAt < $1.createdAt }
        if !going.isEmpty {
            VStack(alignment: .leading, spacing: 10) {
                HStack(alignment: .firstTextBaseline, spacing: 6) {
                    Text("Downloading").font(.title3.weight(.bold))
                    Text("\(going.count)").font(.subheadline.weight(.bold)).foregroundStyle(VixTheme.secondaryText).monospacedDigit()
                }
                .accessibilityElement(children: .combine)
                .accessibilityAddTraits(.isHeader)
                ForEach(going) { d in
                    Button { detail = d.id } label: { downloadingRow(d) }
                        .buttonStyle(.plain)
                        .contextMenu { rowMenu(d) }
                }
            }
        }
    }

    private func downloadingRow(_ d: OfflineDownload) -> some View {
        let fraction = offline.shownFraction(d)
        return HStack(spacing: 12) {
            OfflineArt(file: d.episode != nil ? offline.stillURL(d) : offline.posterURL(d.title),
                       remote: TMDBImage.url(path: d.episode?.stillPath ?? d.title.posterPath, size: .w500))
                .frame(width: 88, height: 50)
                .clipShape(RoundedRectangle(cornerRadius: VixTheme.Radius.small, style: .continuous))
            VStack(alignment: .leading, spacing: 6) {
                VStack(alignment: .leading, spacing: 1) {
                    Text(d.title.title).font(.subheadline.weight(.semibold)).lineLimit(1)
                    if d.episode != nil {
                        Text(DownloadText.episodeLine(d)).font(.caption).foregroundStyle(VixTheme.secondaryText).lineLimit(1)
                    }
                }
                OfflineProgressBar(fraction: fraction, state: d.state)
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    Text(d.state == .downloading ? (d.total > 0 ? "\(OfflineStore.format(offline.shownBytes(d))) of \(OfflineStore.format(d.total))" : "Starting…") : offline.stateLine(d))
                        .foregroundStyle(d.state == .failed ? VixTheme.danger : d.state == .waiting ? VixTheme.warning : VixTheme.secondaryText)
                        .lineLimit(1).truncationMode(.tail)
                    Spacer(minLength: 4)
                    Text(figures(d, fraction)).fontWeight(.semibold).monospacedDigit()
                        .foregroundStyle(d.state == .failed ? VixTheme.danger : d.state == .downloading ? VixTheme.primaryText : VixTheme.secondaryText)
                        .lineLimit(1).layoutPriority(1)
                }
                .font(.caption2)
            }
        }
        .padding(10)
        .background(VixTheme.surface, in: RoundedRectangle(cornerRadius: VixTheme.Radius.medium, style: .continuous))
        .contentShape(Rectangle())
        .accessibilityElement(children: .combine)
    }

    /// Percent, then speed and time left while it runs.
    private func figures(_ d: OfflineDownload, _ fraction: Double) -> String {
        var parts = ["\(Int((fraction * 100).rounded()))%"]
        if d.state == .downloading, let speed = offline.speed[d.id], speed > 0 { parts.append("\(OfflineStore.format(Int64(speed)))/s") }
        if d.state == .downloading, let left = DownloadText.left(offline.eta[d.id]) { parts.append(String(left.prefix(1)).lowercased() + String(left.dropFirst())) }
        return parts.joined(separator: " · ")
    }

    private var summary: some View {
        let used = offline.items.reduce(Int64(0)) { $0 + offline.shownBytes($1) }
        let count = offline.titles.filter { $0.items.contains { $0.state == .done } }.count
        return HStack(spacing: 10) {
            Text("\(count) \(count == 1 ? "title" : "titles") · \(OfflineStore.format(used)) on this iPhone")
            if let free = OfflineStore.freeBytes() {
                Spacer()
                Text("\(OfflineStore.format(free)) free").foregroundStyle(VixTheme.secondaryText)
            }
        }
        .font(.footnote.weight(.semibold))
        .foregroundStyle(VixTheme.secondaryText)
        .monospacedDigit()
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func card(_ title: OfflineTitle, _ items: [OfflineDownload]) -> some View {
        let active = items.filter { $0.state != .done }
        let done = items.filter { $0.state == .done }
        let busy = !active.isEmpty
        let total = active.reduce(Int64(0)) { $0 + ($1.total > 0 ? $1.total : $1.source.sizeBytes ?? 0) }
        let got = active.reduce(Int64(0)) { $0 + offline.shownBytes($1) }
        let fraction = active.count == 1 ? offline.shownFraction(active[0]) : total > 0 ? Double(got) / Double(total) : 0
        let state: OfflineState = active.contains { $0.state == .downloading } ? .downloading : active.first?.state ?? .done
        let line = active.count == 1 ? offline.stateLine(active[0])
            : DownloadText.left(active.compactMap { offline.eta[$0.id] }.max()) ?? "\(Int((fraction * 100).rounded()))%"
        let bytes = items.reduce(Int64(0)) { $0 + offline.shownBytes($1) }
        let meta = title.type == .movie ? [title.year, OfflineStore.format(bytes)].filter { !$0.isEmpty }.joined(separator: " · ")
            : ["\(done.count) episode\(done.count == 1 ? "" : "s")", OfflineStore.format(bytes), busy ? "\(active.count) downloading" : ""]
                .filter { !$0.isEmpty }.joined(separator: " · ")
        return Button {
            if done.isEmpty { detail = active.first?.id; return }
            let recent = store.recents.first { $0.id == "\(title.type.rawValue):\(title.tmdbId)" }
            let pick = done.first { $0.episode?.season == recent?.resumeSeason && $0.episode?.episode == recent?.resumeEpisode } ?? done[0]
            Task {
                if viewModel == nil { viewModel = CatalogViewModel(store: store) }
                await viewModel?.openOffline(pick)
            }
        } label: {
            VStack(alignment: .leading, spacing: 8) {
                ZStack(alignment: .bottom) {
                    OfflineArt(file: offline.posterURL(title), remote: TMDBImage.url(path: title.posterPath, size: .w500))
                        .aspectRatio(2.0 / 3.0, contentMode: .fit)
                        .brightness(busy ? -0.15 : 0)
                    if busy {
                        VStack(alignment: .leading, spacing: 6) {
                            Text(line).font(.caption2.weight(.semibold)).monospacedDigit()
                                .foregroundStyle(state == .failed ? VixTheme.danger : VixTheme.primaryText).lineLimit(1)
                            OfflineProgressBar(fraction: fraction, state: state)
                        }
                        .padding(10)
                        .padding(.top, 26)
                        .background(LinearGradient(colors: [.clear, .black.opacity(0.85)], startPoint: .top, endPoint: .bottom))
                    } else {
                        Image(systemName: "checkmark")
                            .font(.caption2.weight(.heavy)).foregroundStyle(.black)
                            .frame(width: 20, height: 20).background(.white, in: Circle())
                            .shadow(color: .black.opacity(0.4), radius: 4)
                            .frame(maxWidth: .infinity, alignment: .trailing)
                            .padding(8)
                            .accessibilityHidden(true)
                    }
                }
                .clipShape(RoundedRectangle(cornerRadius: VixTheme.Radius.medium, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: VixTheme.Radius.medium, style: .continuous).stroke(VixTheme.edge, lineWidth: 1))
                Text(title.title).font(.subheadline.weight(.semibold)).lineLimit(1)
                Text(meta).font(.caption).foregroundStyle(VixTheme.secondaryText).lineLimit(1)
            }
        }
        .buttonStyle(.plain)
        .contextMenu { titleMenu(title, items) }
        .accessibilityLabel("\(title.title), \(meta)")
    }
}
