import SwiftUI
import UIKit

// The Downloads screens: the setup page (choose the file and a caption track), the Downloads tab, one download in
// detail, Manage, and the episode list a downloaded show shows in the player. Mirrors desktop's features/offline.

/// What the download setup page needs for one movie or episode.
struct DownloadSetupRequest: Identifiable {
    let id = UUID()
    let item: MediaItem
    let episode: OfflineEpisode?
    let imdbID: @Sendable () async -> String?
    let runtime: @Sendable () async -> Int?
}

/// A picture saved with a download, else TMDB's (with a connection).
struct OfflineArt: View {
    let file: URL
    var remote: URL?
    var contentMode: ContentMode = .fill
    @State private var image: UIImage?

    var body: some View {
        ZStack {
            Color.white.opacity(0.06)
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

/// The main action of a download sheet: white text on a solid blue capsule, the same shape as the glass buttons.
struct ProminentCapsuleButtonStyle: ButtonStyle {
    @Environment(\.isEnabled) private var isEnabled

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.subheadline.weight(.semibold))
            .foregroundStyle(.white)
            .padding(.horizontal, 16)
            .padding(.vertical, 12)
            .frame(maxWidth: .infinity)
            .background(Capsule().fill(Color.blue.opacity(isEnabled ? 1 : 0.4)))
            .overlay(Capsule().stroke(Color.white.opacity(0.18), lineWidth: 1))
            .opacity(configuration.isPressed ? 0.75 : 1)
            .animation(.easeOut(duration: 0.1), value: configuration.isPressed)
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
                Capsule().fill(Color.white.opacity(0.18))
                Capsule()
                    .fill(state == .failed ? AnyShapeStyle(Color.red) : state == .paused ? AnyShapeStyle(Color.white.opacity(0.6))
                          : AnyShapeStyle(LinearGradient(colors: [Color(red: 0.35, green: 0.78, blue: 0.98), .blue], startPoint: .leading, endPoint: .trailing)))
                    .frame(width: max(state == .downloading ? 4 : 0, geo.size.width * fraction))
                    .shadow(color: state == .downloading ? .blue.opacity(0.6) : .clear, radius: 5)
                    .animation(.easeOut(duration: 0.6), value: fraction)
            }
        }
        .frame(height: height)
        .accessibilityElement()
        .accessibilityLabel("\(Int((fraction * 100).rounded())) percent downloaded")
    }
}

// MARK: - Setup

struct DownloadSetupSheet: View {
    let request: DownloadSetupRequest
    @Environment(\.dismiss) private var dismiss
    @Environment(\.glassFidelity) private var fidelity
    @State private var sources: [Torrentio.Source] = []
    @State private var chosen: Int?
    @State private var openSubs: [Torrentio.OpenSubtitle] = []
    @State private var subdl: [SubDL.Candidate] = []
    @State private var captionsLoaded = false
    @State private var caption: Int?
    @State private var minutes: Int?
    @State private var imdb: String?
    @State private var error: String?
    @State private var starting = false
    @State private var attempt = 0

    private var item: MediaItem { request.item }
    private var source: Torrentio.Source? { chosen.flatMap { sources.indices.contains($0) ? sources[$0] : nil } }
    private var captions: [ExternalSubtitle] {
        guard let source else { return [] }
        return Torrentio.subdlSubtitles(subdl, for: source.release) + Torrentio.subtitles(openSubs, for: source.release)
    }
    private var free: Int64? { OfflineStore.freeBytes() }
    private var tooBig: Bool { if let size = source?.sizeBytes, let free { return size > free } else { return false } }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 22) {
                    header
                    Text("Saved on this phone, so it plays with no connection or data. It shows up in the Downloads tab.")
                        .font(.footnote).foregroundStyle(.secondary)
                    if let error {
                        VStack(alignment: .leading, spacing: 10) {
                            Label(error, systemImage: "exclamationmark.triangle.fill").font(.subheadline).foregroundStyle(.orange)
                            Button("Try again") { self.error = nil; attempt += 1 }.buttonStyle(.bordered).tint(.white)
                        }
                        .padding(16).frame(maxWidth: .infinity, alignment: .leading)
                        .background(Color.white.opacity(0.06), in: RoundedRectangle(cornerRadius: 16, style: .continuous))
                    } else if sources.isEmpty {
                        HStack(spacing: 10) { ProgressView(); Text("Finding files on Real-Debrid…").foregroundStyle(.secondary) }
                            .padding(16).frame(maxWidth: .infinity, alignment: .leading)
                            .background(Color.white.opacity(0.06), in: RoundedRectangle(cornerRadius: 16, style: .continuous))
                    } else {
                        group("File", footer: "The same files the player lists. Bigger files look better and take longer to download.") {
                            ForEach(sources.indices, id: \.self) { i in
                                choiceRow(selected: chosen == i, action: { chosen = i; caption = nil }) {
                                    VStack(alignment: .leading, spacing: 3) {
                                        Text(sources[i].name).font(.subheadline.weight(.semibold)).lineLimit(2)
                                        if let mbps = Torrentio.megabitsPerSecond(bytes: sources[i].sizeBytes, minutes: minutes) {
                                            Text(String(format: mbps < 10 ? "%.1f Mbps" : "%.0f Mbps", mbps)).font(.caption).foregroundStyle(.secondary)
                                        }
                                    }
                                }
                                if i < sources.count - 1 { Divider().overlay(Color.white.opacity(0.08)) }
                            }
                        }
                        group("Captions", footer: "Subtitles inside the file are always kept. With a connection, every other track can still be chosen while it plays.") {
                            choiceRow(selected: caption == nil, action: { caption = nil }) { Text("None").font(.subheadline.weight(.medium)) }
                            if !captionsLoaded {
                                Divider().overlay(Color.white.opacity(0.08))
                                HStack(spacing: 8) { ProgressView().controlSize(.small); Text("Finding caption tracks…").font(.footnote).foregroundStyle(.secondary) }
                                    .padding(.vertical, 12).padding(.horizontal, 14)
                            }
                            ForEach(captions.indices, id: \.self) { i in
                                Divider().overlay(Color.white.opacity(0.08))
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
                if let image = phase.image { image.resizable().aspectRatio(contentMode: .fill) } else { Color.white.opacity(0.08) }
            }
            .frame(width: 54, height: 81)
            .clipShape(RoundedRectangle(cornerRadius: 9, style: .continuous))
            VStack(alignment: .leading, spacing: 4) {
                Text(item.title).font(.title3.weight(.bold)).lineLimit(2)
                if let e = request.episode {
                    Text("S\(e.season) · E\(e.episode)\(e.name.isEmpty ? "" : " · \(e.name)")").font(.subheadline).foregroundStyle(.secondary).lineLimit(1)
                } else if !item.year.isEmpty {
                    Text("Movie · \(item.year)").font(.subheadline).foregroundStyle(.secondary)
                }
            }
        }
    }

    private var footer: some View {
        VStack(spacing: 8) {
            HStack {
                if let size = source?.sizeBytes { Label(OfflineStore.format(size), systemImage: "arrow.down.circle") }
                Spacer()
                if let free { Text("\(OfflineStore.format(free)) free").foregroundStyle(tooBig ? .red : .secondary) }
            }
            .font(.caption.weight(.semibold))
            .foregroundStyle(.secondary)
            Button {
                begin()
            } label: {
                Label(starting ? "Starting…" : "Download", systemImage: "arrow.down.circle.fill")
            }
            .buttonStyle(ProminentCapsuleButtonStyle())
            .disabled(source == nil || starting || tooBig)
        }
        .padding(.horizontal, 20).padding(.top, 10).padding(.bottom, 6)
        .background(.ultraThinMaterial)
    }

    private func group<Content: View>(_ title: String, footer: String, @ViewBuilder content: () -> Content) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(title.uppercased()).font(.caption.weight(.bold)).foregroundStyle(.secondary).padding(.leading, 4)
            VStack(spacing: 0) { content() }
                .background(Color.white.opacity(0.06), in: RoundedRectangle(cornerRadius: 16, style: .continuous))
            Text(footer).font(.caption).foregroundStyle(.secondary).padding(.horizontal, 4)
        }
    }

    private func choiceRow<Label: View>(selected: Bool, action: @escaping () -> Void, @ViewBuilder label: () -> Label) -> some View {
        Button(action: action) {
            HStack(spacing: 12) {
                Image(systemName: selected ? "checkmark.circle.fill" : "circle")
                    .font(.system(size: 20)).foregroundStyle(selected ? Color.blue : Color.white.opacity(0.35))
                label().frame(maxWidth: .infinity, alignment: .leading)
            }
            .padding(.vertical, 12).padding(.horizontal, 14)
            .background(selected ? Color.blue.opacity(0.12) : Color.clear)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    private func load() async {
        if let problem = await OfflineStore.downloadProblem() { error = problem; return }
        guard let token = RealDebrid.token() else { error = "Connect Real-Debrid or a Vela Tunnel in Settings › Servers to download."; return }
        guard let id = await request.imdbID() else { error = "TMDB has no IMDb id for this title, which Torrentio needs."; return }
        imdb = id
        let e = request.episode
        do {
            async let found = Torrentio.sources(imdbId: id, season: e?.season, episode: e?.episode, token: token)
            async let runtime = request.runtime()
            let list = try await found
            minutes = await runtime
            guard !list.isEmpty else { error = "Real-Debrid has no file for this \(e == nil ? "movie" : "episode") yet. Try again later."; return }
            sources = list
            // First pick: the file closest to the one last watched for this title, else the best-ranked one.
            if let pref = SourcePreferences.load(item.id), pref.server == SourcePreferences.serverKey(Torrentio.base) {
                let scores = list.map { SourcePreferences.similarity(name: $0.name, release: $0.release, to: pref) }
                chosen = scores.max().flatMap { best in best > 0 ? scores.firstIndex(of: best) : nil } ?? 0
            } else {
                chosen = 0
            }
        } catch {
            self.error = error.localizedDescription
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
            dismiss()
        } catch {
            self.error = error.localizedDescription
            starting = false
        }
    }
}

// MARK: - One download in detail

struct DownloadDetailSheet: View {
    let id: String
    @Environment(\.dismiss) private var dismiss
    @Environment(\.glassFidelity) private var fidelity
    @State private var confirmDelete = false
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
    }

    private func content(_ d: OfflineDownload) -> some View {
        let fraction = store.shownFraction(d)
        let speed = store.speed[d.id] ?? 0
        return ScrollView {
            VStack(alignment: .leading, spacing: 20) {
                HStack(spacing: 14) {
                    OfflineArt(file: store.posterURL(d.title), remote: TMDBImage.url(path: d.title.posterPath, size: .w500))
                        .frame(width: 54, height: 81).clipShape(RoundedRectangle(cornerRadius: 9, style: .continuous))
                    VStack(alignment: .leading, spacing: 4) {
                        Text(d.title.title).font(.title3.weight(.bold)).lineLimit(2)
                        Text(d.episode.map { "S\($0.season) · E\($0.episode)\($0.name.isEmpty ? "" : " · \($0.name)")" } ?? "Movie · \(d.title.year)")
                            .font(.subheadline).foregroundStyle(.secondary).lineLimit(1)
                    }
                }
                VStack(alignment: .leading, spacing: 14) {
                    HStack(alignment: .lastTextBaseline) {
                        Text("\(Int((fraction * 100).rounded(.down)))").font(.system(size: 52, weight: .bold, design: .rounded)).monospacedDigit()
                            + Text("%").font(.system(size: 22, weight: .semibold, design: .rounded)).foregroundColor(.secondary)
                        Spacer()
                        Label(statusText(d), systemImage: statusIcon(d)).font(.subheadline.weight(.semibold))
                            .foregroundStyle(d.state == .failed ? .red : d.state == .waiting ? .orange : .white)
                    }
                    OfflineProgressBar(fraction: fraction, state: d.state, height: 8)
                    if let error = d.error, d.state == .failed || d.state == .waiting {
                        Text(error).font(.footnote).foregroundStyle(d.state == .failed ? .red : .orange)
                    }
                }
                .padding(18)
                .background(
                    RadialGradient(colors: [(d.state == .done ? Color.green : d.state == .failed ? Color.red : Color.blue).opacity(0.22), .clear],
                                   center: .topLeading, startRadius: 0, endRadius: 320),
                    in: RoundedRectangle(cornerRadius: 20, style: .continuous))
                .background(Color.white.opacity(0.05), in: RoundedRectangle(cornerRadius: 20, style: .continuous))

                LazyVGrid(columns: [GridItem(.flexible(), spacing: 10), GridItem(.flexible(), spacing: 10)], spacing: 10) {
                    stat("Speed", d.state == .downloading && speed > 0 ? "\(OfflineStore.format(Int64(speed)))/s" : "—",
                         d.state == .downloading && speed > 0 ? String(format: "%.1f Mbps", speed * 8 / 1_000_000) : nil)
                    stat("Time left", d.state == .done ? "Done" : d.state == .downloading ? (OfflineStore.roughTime(store.eta[d.id])?.replacingOccurrences(of: "About ", with: "") ?? "—") : "—", nil)
                    stat("Downloaded", OfflineStore.format(store.shownBytes(d)), nil)
                    stat("Size", d.total > 0 ? OfflineStore.format(d.total) : d.source.sizeBytes.map { "About \(OfflineStore.format($0))" } ?? "—", nil)
                }

                VStack(spacing: 0) {
                    row("File", d.source.name)
                    Divider().overlay(Color.white.opacity(0.08))
                    row("Captions", d.caption.map { $0.saved ? $0.label : "\($0.label) (not saved yet)" } ?? "Only the ones in the file")
                    Divider().overlay(Color.white.opacity(0.08))
                    row("Started", d.createdAt.formatted(date: .abbreviated, time: .shortened))
                }
                .background(Color.white.opacity(0.06), in: RoundedRectangle(cornerRadius: 16, style: .continuous))

                VStack(spacing: 10) {
                    switch d.state {
                    case .done: EmptyView()
                    case .paused, .failed:
                        Button { store.resume(d.id) } label: { Label(d.state == .failed ? "Try again" : "Resume", systemImage: "play.fill") }
                            .buttonStyle(ProminentCapsuleButtonStyle())
                    default:
                        Button { store.pause(d.id) } label: { Label("Pause", systemImage: "pause.fill") }
                            .buttonStyle(CapsuleGlassButtonStyle(fidelity: fidelity))
                    }
                    Button(role: .destructive) { confirmDelete = true } label: {
                        Label(d.state == .done ? "Delete download" : "Cancel download", systemImage: "trash").foregroundStyle(.red)
                    }
                    .buttonStyle(CapsuleGlassButtonStyle(fidelity: fidelity))
                }
            }
            .padding(20)
        }
        .confirmationDialog(d.state == .done ? "Delete this download?" : "Cancel this download?", isPresented: $confirmDelete, titleVisibility: .visible) {
            Button(d.state == .done ? "Delete" : "Cancel download", role: .destructive) { store.remove(d.id); dismiss() }
        } message: {
            Text(d.state == .done ? "It will be removed from this phone. You can download it again later." : "What was saved of it is deleted.")
        }
    }

    private func statusText(_ d: OfflineDownload) -> String {
        switch d.state {
        case .downloading: return OfflineStore.roughTime(store.eta[d.id]).map { "\($0) left" } ?? "Downloading"
        case .queued: return "Waiting its turn"
        case .paused: return "Paused"
        case .waiting: return "Waiting"
        case .failed: return "Stopped"
        case .done: return "Downloaded"
        }
    }

    private func statusIcon(_ d: OfflineDownload) -> String {
        switch d.state {
        case .downloading: return "arrow.down.circle"
        case .queued: return "clock"
        case .paused: return "pause.circle"
        case .waiting: return "wifi.exclamationmark"
        case .failed: return "exclamationmark.octagon"
        case .done: return "checkmark.circle.fill"
        }
    }

    private func stat(_ label: String, _ value: String, _ hint: String?) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(label.uppercased()).font(.caption2.weight(.bold)).foregroundStyle(.secondary)
            Text(value).font(.headline).monospacedDigit().lineLimit(1).minimumScaleFactor(0.7)
            if let hint { Text(hint).font(.caption2).foregroundStyle(.secondary).monospacedDigit() }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(14)
        .background(Color.white.opacity(0.06), in: RoundedRectangle(cornerRadius: 14, style: .continuous))
    }

    private func row(_ label: String, _ value: String) -> some View {
        HStack(alignment: .firstTextBaseline) {
            Text(label).font(.subheadline)
            Spacer(minLength: 16)
            Text(value).font(.subheadline).foregroundStyle(.secondary).multilineTextAlignment(.trailing).lineLimit(2)
        }
        .padding(.vertical, 12).padding(.horizontal, 14)
    }
}

// MARK: - Manage

struct ManageDownloadSheet: View {
    let titleKey: String
    let credential: String
    @Environment(\.dismiss) private var dismiss
    @Environment(\.glassFidelity) private var fidelity
    @State private var online = ConnectionMonitor.shared.isOnline
    @State private var confirm: OfflineDownload?
    @State private var confirmAll = false
    @State private var detail: String?
    private var store: OfflineStore { OfflineStore.shared }

    var body: some View {
        NavigationStack {
            let mine = store.downloads(of: titleKey)
            ScrollView {
                if let first = mine.first {
                    VStack(alignment: .leading, spacing: 20) {
                        HStack(spacing: 14) {
                            OfflineArt(file: store.posterURL(first.title), remote: TMDBImage.url(path: first.title.posterPath, size: .w500))
                                .frame(width: 54, height: 81).clipShape(RoundedRectangle(cornerRadius: 9, style: .continuous))
                            VStack(alignment: .leading, spacing: 4) {
                                Text(first.title.title).font(.title3.weight(.bold)).lineLimit(2)
                                Text("\(OfflineStore.format(mine.reduce(0) { $0 + store.shownBytes($1) })) on this phone").font(.subheadline).foregroundStyle(.secondary)
                            }
                        }
                        if first.title.type == .movie {
                            VStack(spacing: 0) {
                                infoRow("File", first.source.name)
                                Divider().overlay(Color.white.opacity(0.08))
                                infoRow("Size", OfflineStore.format(first.total > 0 ? first.total : first.bytes))
                                Divider().overlay(Color.white.opacity(0.08))
                                infoRow("Captions", first.caption?.label ?? "Only the ones in the file")
                            }
                            .background(Color.white.opacity(0.06), in: RoundedRectangle(cornerRadius: 16, style: .continuous))
                            Button(role: .destructive) { confirm = first } label: {
                                Label(first.state == .done ? "Delete download" : "Cancel download", systemImage: "trash").foregroundStyle(.red)
                            }
                            .buttonStyle(CapsuleGlassButtonStyle(fidelity: fidelity))
                        } else {
                            episodeList(mine)
                            if mine.count > 1 {
                                Button(role: .destructive) { confirmAll = true } label: { Label("Delete all", systemImage: "trash").foregroundStyle(.red) }
                                    .buttonStyle(CapsuleGlassButtonStyle(fidelity: fidelity))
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
            .navigationTitle("Manage download")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .topBarTrailing) { Button("Done") { dismiss() } } }
            .onReceive(NotificationCenter.default.publisher(for: ConnectionMonitor.changed)) { _ in
                Task { @MainActor in online = ConnectionMonitor.shared.isOnline }
            }
            .confirmationDialog("Delete this download?", isPresented: Binding(get: { confirm != nil }, set: { if !$0 { confirm = nil } }), titleVisibility: .visible) {
                Button("Delete", role: .destructive) { if let d = confirm { store.remove(d.id) }; confirm = nil }
            } message: { Text("It will be removed from this phone. You can download it again later.") }
            .confirmationDialog("Delete every downloaded episode?", isPresented: $confirmAll, titleVisibility: .visible) {
                Button("Delete all", role: .destructive) { for d in mine { store.remove(d.id) }; dismiss() }
            }
            .sheet(item: Binding(get: { detail.map { DetailID(id: $0) } }, set: { detail = $0?.id })) { DownloadDetailSheet(id: $0.id) }
        }
        .preferredColorScheme(.dark)
    }

    private func episodeList(_ mine: [OfflineDownload]) -> some View {
        let seasons = Array(Set(mine.compactMap { $0.episode?.season })).sorted()
        return ForEach(seasons, id: \.self) { s in
            VStack(alignment: .leading, spacing: 8) {
                Text("SEASON \(s)").font(.caption.weight(.bold)).foregroundStyle(.secondary).padding(.leading, 4)
                VStack(spacing: 0) {
                    let list = mine.filter { $0.episode?.season == s }
                    ForEach(list) { d in
                        HStack(spacing: 12) {
                            Text("E\(d.episode?.episode ?? 0)").font(.subheadline.weight(.bold)).monospacedDigit().foregroundStyle(.secondary).frame(width: 34, alignment: .leading)
                            VStack(alignment: .leading, spacing: 2) {
                                Text(d.episode?.name.isEmpty == false ? d.episode!.name : "Episode \(d.episode?.episode ?? 0)").font(.subheadline).lineLimit(1)
                                Text(d.state == .done ? OfflineStore.format(d.total) : store.stateLine(d)).font(.caption).foregroundStyle(d.state == .failed ? .red : .secondary).lineLimit(1)
                            }
                            Spacer()
                            if d.state != .done {
                                Button { detail = d.id } label: { Image(systemName: "info.circle") }.buttonStyle(.plain).foregroundStyle(.blue)
                            }
                            Button { confirm = d } label: { Image(systemName: "trash") }.buttonStyle(.plain).foregroundStyle(.red)
                                .accessibilityLabel("Delete episode \(d.episode?.episode ?? 0)")
                        }
                        .padding(.vertical, 11).padding(.horizontal, 14)
                        if d.id != list.last?.id { Divider().overlay(Color.white.opacity(0.08)) }
                    }
                }
                .background(Color.white.opacity(0.06), in: RoundedRectangle(cornerRadius: 16, style: .continuous))
            }
        }
    }

    private func infoRow(_ label: String, _ value: String) -> some View {
        HStack(alignment: .firstTextBaseline) {
            Text(label).font(.subheadline)
            Spacer(minLength: 16)
            Text(value).font(.subheadline).foregroundStyle(.secondary).multilineTextAlignment(.trailing).lineLimit(2)
        }
        .padding(.vertical, 12).padding(.horizontal, 14)
    }
}

private struct DetailID: Identifiable { let id: String }

/// With a connection: the show's other episodes, each downloaded with the file closest to the ones already saved.
private struct MoreEpisodesSection: View {
    let base: OfflineDownload
    let have: [OfflineDownload]
    let online: Bool
    let credential: String
    @Environment(\.glassFidelity) private var fidelity
    @State private var seasons: [Int] = []
    @State private var season: Int
    @State private var episodes: [Episode]?
    @State private var picked: Set<Int> = []
    @State private var busy = false
    @State private var message: String?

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
            Text("MORE EPISODES").font(.caption.weight(.bold)).foregroundStyle(.secondary).padding(.leading, 4)
            VStack(alignment: .leading, spacing: 0) {
                if !online {
                    Label("Connect to Wi‑Fi or mobile data to download more episodes.", systemImage: "wifi.slash")
                        .font(.subheadline).foregroundStyle(.secondary).padding(14)
                } else {
                    if seasons.count > 1 {
                        Picker("Season", selection: $season) { ForEach(seasons, id: \.self) { Text("Season \($0)").tag($0) } }
                            .pickerStyle(.menu).padding(.horizontal, 8).padding(.vertical, 4)
                        Divider().overlay(Color.white.opacity(0.08))
                    }
                    if let episodes {
                        let missing = episodes.filter { !saved($0.episodeNumber) }
                        if missing.isEmpty {
                            Text("Every episode of season \(season) is downloaded.").font(.subheadline).foregroundStyle(.secondary).padding(14)
                        } else {
                            ForEach(missing) { e in
                                Button {
                                    if picked.contains(e.episodeNumber) { picked.remove(e.episodeNumber) } else { picked.insert(e.episodeNumber) }
                                } label: {
                                    HStack(spacing: 12) {
                                        Image(systemName: picked.contains(e.episodeNumber) ? "checkmark.circle.fill" : "circle")
                                            .foregroundStyle(picked.contains(e.episodeNumber) ? Color.blue : Color.white.opacity(0.35)).font(.system(size: 20))
                                        Text("E\(e.episodeNumber)").font(.subheadline.weight(.bold)).monospacedDigit().foregroundStyle(.secondary)
                                        Text(e.name ?? "Episode \(e.episodeNumber)").font(.subheadline).lineLimit(1)
                                        Spacer()
                                        if let r = e.runtime { Text("\(r)m").font(.caption).foregroundStyle(.secondary) }
                                    }
                                    .padding(.vertical, 10).padding(.horizontal, 14).contentShape(Rectangle())
                                }
                                .buttonStyle(.plain)
                            }
                            Divider().overlay(Color.white.opacity(0.08))
                            HStack {
                                Button(picked.count == missing.count ? "None" : "All") {
                                    picked = picked.count == missing.count ? [] : Set(missing.map(\.episodeNumber))
                                }
                                .font(.subheadline.weight(.semibold))
                                Spacer()
                                Button {
                                    Task { await download(missing.filter { picked.contains($0.episodeNumber) }) }
                                } label: {
                                    Label(busy ? "Starting…" : "Download \(picked.count)", systemImage: "arrow.down.circle.fill").font(.subheadline.weight(.semibold))
                                }
                                .disabled(picked.isEmpty || busy)
                            }
                            .padding(14)
                        }
                    } else {
                        HStack(spacing: 8) { ProgressView().controlSize(.small); Text("Loading episodes…").font(.footnote).foregroundStyle(.secondary) }.padding(14)
                    }
                    if let message { Text(message).font(.footnote).foregroundStyle(.orange).padding([.horizontal, .bottom], 14) }
                }
            }
            .background(Color.white.opacity(0.06), in: RoundedRectangle(cornerRadius: 16, style: .continuous))
            Text("Each one gets the file closest to the episodes you already have, and the same kind of caption track.")
                .font(.caption).foregroundStyle(.secondary).padding(.horizontal, 4)
        }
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
        message = nil
        let list = chosen.map { OfflineEpisode(season: season, episode: $0.episodeNumber, name: $0.name ?? "", overview: $0.overview ?? "", runtime: $0.runtime, stillPath: $0.stillPath) }
        let result = await OfflineStore.shared.more(base: base, episodes: list)
        if !result.missing.isEmpty { message = "Real-Debrid has no file for \(result.missing.joined(separator: ", "))." }
        picked = []
        busy = false
    }
}

// MARK: - The episodes of a downloaded show, in the player

struct OfflineEpisodeSection: View {
    @Bindable var viewModel: CatalogViewModel
    @State private var season: Int?
    @State private var detail: String?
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
                    } else {
                        Text("Season \(shown)").font(.subheadline.weight(.semibold)).foregroundStyle(.secondary)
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
                                Button { store.resume(d.id) } label: { Label(d.state == .failed ? "Try again" : "Resume", systemImage: "play.fill") }
                            } else {
                                Button { store.pause(d.id) } label: { Label("Pause", systemImage: "pause.fill") }
                            }
                        }
                        Divider()
                        Button(role: .destructive) { store.remove(d.id) } label: {
                            Label(d.state == .done ? "Delete episode" : "Cancel download", systemImage: "trash")
                        }
                    }
                }
            }
            .sheet(item: Binding(get: { detail.map { DetailID(id: $0) } }, set: { detail = $0?.id })) { DownloadDetailSheet(id: $0.id) }
        }
    }

    private func row(_ d: OfflineDownload, playing: Bool) -> some View {
        let e = d.episode!
        return HStack(spacing: 12) {
            ZStack(alignment: .bottom) {
                OfflineArt(file: store.stillURL(d), remote: TMDBImage.url(path: e.stillPath, size: .w500))
                    .frame(width: 128, height: 72)
                    .opacity(d.state == .done ? 1 : 0.55)
                Image(systemName: d.state == .done ? "play.fill" : "arrow.down")
                    .font(.system(size: 13, weight: .bold)).foregroundStyle(.white)
                    .frame(width: 30, height: 30).background(.black.opacity(0.45), in: Circle())
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                if d.state != .done { OfflineProgressBar(fraction: store.shownFraction(d), state: d.state, height: 3).padding(6) }
            }
            .frame(width: 128, height: 72)
            .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).stroke(playing ? Color.blue : Color.white.opacity(0.1), lineWidth: playing ? 2 : 1))
            VStack(alignment: .leading, spacing: 3) {
                Text("Episode \(e.episode)\(e.runtime.map { " · \($0)m" } ?? "")").font(.caption.weight(.semibold)).foregroundStyle(.secondary)
                Text(e.name.isEmpty ? "Episode \(e.episode)" : e.name).font(.subheadline.weight(.semibold)).lineLimit(1)
                Text(d.state == .done ? e.overview : store.stateLine(d)).font(.caption).foregroundStyle(d.state == .failed ? .red : .secondary).lineLimit(2)
            }
            Spacer(minLength: 0)
        }
        .contentShape(Rectangle())
    }
}

// MARK: - The Downloads tab

struct DownloadsTabView: View {
    @Environment(AppStore.self) private var store
    @State private var viewModel: CatalogViewModel?
    @State private var detail: String?
    @State private var managing: String?
    /// Downloads waiting for the viewer to confirm they go.
    @State private var deleting: [OfflineDownload] = []
    private var offline: OfflineStore { OfflineStore.shared }
    private var columns: [GridItem] { [GridItem(.adaptive(minimum: 140, maximum: 220), spacing: 14)] }

    var body: some View {
        NavigationStack {
            Group {
                if offline.items.isEmpty {
                    ContentUnavailableView("Nothing Downloaded", systemImage: "arrow.down.circle",
                                           description: Text("Open a movie or show on the Torrentio server and tap Download. It’s saved on this phone, so it plays with no connection."))
                } else {
                    ScrollView {
                        summary.padding(.horizontal, 20).padding(.top, 4)
                        downloadingList.padding(.horizontal, 20).padding(.top, 14)
                        LazyVGrid(columns: columns, spacing: 18) {
                            // The library: titles with something to watch (the rest are in Downloading above).
                            ForEach(offline.titles.filter { $0.items.contains { $0.state == .done } }) { entry in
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
        .sheet(isPresented: Binding(get: { viewModel?.isPlayerPresented ?? false }, set: { viewModel?.isPlayerPresented = $0 })) {
            if let viewModel { PlayerSheet(viewModel: viewModel) }
        }
        .sheet(item: Binding(get: { detail.map { DetailID(id: $0) } }, set: { detail = $0?.id })) { DownloadDetailSheet(id: $0.id) }
        .sheet(item: Binding(get: { managing.map { DetailID(id: $0) } }, set: { managing = $0?.id })) { ManageDownloadSheet(titleKey: $0.id, credential: store.credential) }
        .confirmationDialog(deleting.count > 1 ? "Delete all \(deleting.count) downloads?" : deleting.first?.state == .done ? "Delete this download?" : "Cancel this download?",
                            isPresented: Binding(get: { !deleting.isEmpty }, set: { if !$0 { deleting = [] } }), titleVisibility: .visible) {
            Button(deleting.count > 1 ? "Delete all" : deleting.first?.state == .done ? "Delete" : "Cancel download", role: .destructive) {
                for d in deleting { offline.remove(d.id) }
                deleting = []
            }
        } message: {
            Text("It’s removed from this phone. You can download it again later.")
        }
    }

    /// Press and hold on a download on its way: details, pause or carry on, manage, cancel.
    @ViewBuilder private func rowMenu(_ d: OfflineDownload) -> some View {
        Button { detail = d.id } label: { Label("Details", systemImage: "info.circle") }
        if d.state == .paused || d.state == .failed {
            Button { offline.resume(d.id) } label: { Label(d.state == .failed ? "Try again" : "Resume", systemImage: "play.fill") }
        } else {
            Button { offline.pause(d.id) } label: { Label("Pause", systemImage: "pause.fill") }
        }
        Button { managing = d.titleKey } label: { Label("Manage download", systemImage: "slider.horizontal.3") }
        Divider()
        Button(role: .destructive) { deleting = [d] } label: { Label("Cancel download", systemImage: "xmark.circle") }
    }

    /// Press and hold on a poster: play, manage, favourite, delete.
    @ViewBuilder private func titleMenu(_ title: OfflineTitle, _ items: [OfflineDownload]) -> some View {
        if let pick = items.first(where: { $0.state == .done }) {
            Button { play(pick) } label: { Label("Play", systemImage: "play.fill") }
        }
        Button { managing = items.first?.titleKey } label: { Label("Manage download", systemImage: "slider.horizontal.3") }
        let favorite = store.isFavorite(title.mediaItem)
        Button { store.toggleFavorite(title.mediaItem) } label: {
            Label(favorite ? "Remove from Favourites" : "Add to Favourites", systemImage: favorite ? "heart.slash" : "heart")
        }
        Divider()
        Button(role: .destructive) { deleting = items } label: {
            Label(items.count > 1 ? "Delete all \(items.count)" : "Delete download", systemImage: "trash")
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
                    Text("\(going.count)").font(.subheadline.weight(.bold)).foregroundStyle(.secondary).monospacedDigit()
                }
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
                .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
            VStack(alignment: .leading, spacing: 6) {
                VStack(alignment: .leading, spacing: 1) {
                    Text(d.title.title).font(.subheadline.weight(.semibold)).lineLimit(1)
                    if let e = d.episode {
                        Text("S\(e.season) · E\(e.episode)\(e.name.isEmpty ? "" : " · \(e.name)")").font(.caption).foregroundStyle(.secondary).lineLimit(1)
                    }
                }
                OfflineProgressBar(fraction: fraction, state: d.state)
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    Text(d.state == .downloading ? (d.total > 0 ? "\(OfflineStore.format(offline.shownBytes(d))) of \(OfflineStore.format(d.total))" : "Starting…") : offline.stateLine(d))
                        .foregroundStyle(d.state == .failed ? .red : d.state == .waiting ? .orange : .secondary)
                        .lineLimit(1).truncationMode(.tail)
                    Spacer(minLength: 4)
                    Text(figures(d, fraction)).fontWeight(.bold).monospacedDigit()
                        .foregroundStyle(d.state == .failed ? .red : d.state == .downloading ? .white : .secondary)
                        .lineLimit(1).layoutPriority(1)
                }
                .font(.caption2)
            }
        }
        .padding(10)
        .background(Color.white.opacity(0.06), in: RoundedRectangle(cornerRadius: 14, style: .continuous))
        .contentShape(Rectangle())
    }

    /// Percent, then speed and time left while it runs.
    private func figures(_ d: OfflineDownload, _ fraction: Double) -> String {
        var parts = ["\(Int((fraction * 100).rounded()))%"]
        if d.state == .downloading, let speed = offline.speed[d.id], speed > 0 { parts.append("\(OfflineStore.format(Int64(speed)))/s") }
        if d.state == .downloading, let left = OfflineStore.roughTime(offline.eta[d.id]) { parts.append("\(left.replacingOccurrences(of: "About ", with: "")) left") }
        return parts.joined(separator: " · ")
    }

    private var summary: some View {
        let used = offline.items.reduce(Int64(0)) { $0 + offline.shownBytes($1) }
        let running = offline.items.filter { $0.state == .downloading }.count
        return HStack(spacing: 10) {
            Text("\(offline.titles.count) \(offline.titles.count == 1 ? "title" : "titles")")
            Text("·").foregroundStyle(.secondary)
            Text("\(OfflineStore.format(used)) used")
            if running > 0 {
                Text("·").foregroundStyle(.secondary)
                Label("\(running) downloading", systemImage: "arrow.down.circle.fill").foregroundStyle(.blue)
            }
            if let free = OfflineStore.freeBytes() {
                Spacer()
                Text("\(OfflineStore.format(free)) free").foregroundStyle(.secondary)
            }
        }
        .font(.footnote.weight(.semibold))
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
            : active.compactMap { offline.eta[$0.id] }.max().flatMap(OfflineStore.roughTime).map { "\($0) left" } ?? "\(Int((fraction * 100).rounded()))%"
        let bytes = items.reduce(Int64(0)) { $0 + offline.shownBytes($1) }
        let meta = title.type == .movie ? [title.year, OfflineStore.format(bytes)].filter { !$0.isEmpty }.joined(separator: " · ")
            : "\(done.count) episode\(done.count == 1 ? "" : "s")\(busy ? " · \(active.count) more coming" : "") · \(OfflineStore.format(bytes))"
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
                            Text(line).font(.caption2.weight(.semibold)).monospacedDigit().foregroundStyle(state == .failed ? .red : .white).lineLimit(1)
                            OfflineProgressBar(fraction: fraction, state: state)
                        }
                        .padding(10)
                        .padding(.top, 26)
                        .background(LinearGradient(colors: [.clear, .black.opacity(0.85)], startPoint: .top, endPoint: .bottom))
                    } else {
                        Image(systemName: "checkmark")
                            .font(.system(size: 10, weight: .heavy)).foregroundStyle(.black)
                            .frame(width: 20, height: 20).background(.white, in: Circle())
                            .shadow(radius: 4)
                            .frame(maxWidth: .infinity, alignment: .trailing)
                            .padding(8)
                    }
                }
                .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: 14, style: .continuous).stroke(Color.white.opacity(0.12), lineWidth: 1))
                Text(title.title).font(.subheadline.weight(.semibold)).lineLimit(1)
                Text(meta).font(.caption).foregroundStyle(.secondary).lineLimit(1)
            }
        }
        .buttonStyle(.plain)
        .contextMenu { titleMenu(title, items) }
        .accessibilityLabel("\(title.title), \(meta)")
    }
}
