import SwiftUI

/// Settings › Torrentio › Downloads: what Real-Debrid is fetching, with progress, speed and time left, and what's
/// ready. The torrents come from Real-Debrid itself; which title each one is for comes from `DownloadLibrary`
/// (synced), so a download started on the computer shows its poster here too.
struct DownloadsView: View {
    /// Set when the page opens right after starting a download, for a short confirmation.
    var justStarted: String? = nil

    @State private var torrents: [RealDebrid.Torrent]?
    @State private var library = DownloadLibrary.all()
    @State private var errorMessage: String?
    @State private var removing: RealDebrid.Torrent?
    @State private var removeError: String?

    private var active: [RealDebrid.Torrent] { (torrents ?? []).filter { !$0.isFinished } }
    /// Finished torrents started through Vela. (Real-Debrid also keeps every file played on Torrentio; those aren't downloads.)
    private var ready: [RealDebrid.Torrent] { (torrents ?? []).filter { $0.isFinished && library[$0.hash] != nil } }
    private struct Saved: Identifiable {
        let id: String
        let info: DownloadInfo
    }

    /// What's remembered when Real-Debrid can't be reached.
    private var saved: [Saved] {
        library.map { Saved(id: $0.key, info: $0.value) }.sorted { $0.info.title < $1.info.title }
    }

    var body: some View {
        List {
            if let justStarted {
                Section {
                    Label("\(justStarted) was added. Real-Debrid is fetching it now.", systemImage: "checkmark.circle.fill")
                        .foregroundStyle(.green)
                }
            }
            if let errorMessage {
                Section {
                    Label(errorMessage, systemImage: "exclamationmark.triangle").foregroundStyle(.orange)
                }
                if !saved.isEmpty {
                    Section {
                        ForEach(saved) { entry in
                            DownloadRow(info: entry.info, torrent: nil, fallbackName: entry.info.name)
                        }
                    } header: {
                        Text("Your downloads")
                    } footer: {
                        Text("Progress shows again once Real-Debrid answers.")
                    }
                }
            } else if torrents == nil {
                Section { HStack(spacing: 10) { ProgressView(); Text("Asking Real-Debrid…").foregroundStyle(.secondary) } }
            } else if active.isEmpty, ready.isEmpty {
                Section {
                    VStack(spacing: 8) {
                        Image(systemName: "arrow.down.circle").font(.largeTitle).foregroundStyle(.secondary)
                        Text("No downloads").font(.headline)
                        Text("Open a movie or show on the Torrentio server and tap Download when Real-Debrid doesn’t have it yet.")
                            .font(.subheadline)
                            .foregroundStyle(.secondary)
                            .multilineTextAlignment(.center)
                    }
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 20)
                }
            } else {
                if !active.isEmpty {
                    Section("Downloading") {
                        ForEach(active) { torrent in row(torrent) }
                    }
                }
                if !ready.isEmpty {
                    Section {
                        ForEach(ready) { torrent in row(torrent) }
                    } header: {
                        Text("Ready")
                    } footer: {
                        Text("Ready files play from the title’s page on the Torrentio server.")
                    }
                }
            }
            if let removeError {
                Section { Text(removeError).font(.footnote).foregroundStyle(.red) }
            }
        }
        .navigationTitle("Downloads")
        .navigationBarTitleDisplayMode(.inline)
        .refreshable { await refresh() }
        .task {
            // Every few seconds while something is downloading, less often otherwise.
            while !Task.isCancelled {
                await refresh()
                try? await Task.sleep(for: .seconds(active.isEmpty ? 15 : 3))
            }
        }
        .confirmationDialog("Remove this download?", isPresented: Binding(get: { removing != nil }, set: { if !$0 { removing = nil } }),
                            titleVisibility: .visible, presenting: removing) { torrent in
            Button("Remove from Real-Debrid", role: .destructive) { Task { await remove(torrent) } }
        } message: { torrent in
            Text(torrent.isFinished
                 ? "The file is deleted from your Real-Debrid account. You can download it again later."
                 : "Real-Debrid stops fetching it and deletes what it has so far.")
        }
    }

    private func row(_ torrent: RealDebrid.Torrent) -> some View {
        DownloadRow(info: library[torrent.hash], torrent: torrent, fallbackName: torrent.filename)
            .swipeActions {
                Button("Remove", role: .destructive) { removing = torrent }
            }
            .contextMenu {
                Button("Remove from Real-Debrid", systemImage: "trash", role: .destructive) { removing = torrent }
            }
    }

    private func refresh() async {
        library = DownloadLibrary.all()
        guard let token = RealDebrid.token() else {
            errorMessage = "Connect Real-Debrid in Settings › Servers."
            return
        }
        do {
            torrents = try await RealDebrid.torrents(token: token)
            errorMessage = nil
        } catch {
            errorMessage = "Couldn’t reach Real-Debrid (\(error.localizedDescription))"
        }
    }

    private func remove(_ torrent: RealDebrid.Torrent) async {
        removing = nil
        guard let token = RealDebrid.token() else { return }
        do {
            try await RealDebrid.deleteTorrent(id: torrent.id, token: token)
            DownloadLibrary.remove(torrent.hash)
            removeError = nil
            await refresh()
        } catch {
            removeError = error.localizedDescription
        }
    }
}

/// One download: poster, title (or Real-Debrid's name for it), and its progress.
private struct DownloadRow: View {
    let info: DownloadInfo?
    let torrent: RealDebrid.Torrent?
    let fallbackName: String

    var body: some View {
        HStack(alignment: .top, spacing: 12) {
            AsyncImage(url: info?.posterURL) { phase in
                if let image = phase.image {
                    image.resizable().scaledToFill()
                } else {
                    Image(systemName: info?.type == "tv" ? "tv" : "film").foregroundStyle(.secondary)
                }
            }
            .frame(width: 40, height: 60)
            .background(Color.white.opacity(0.08))
            .clipShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
            .accessibilityHidden(true)

            VStack(alignment: .leading, spacing: 4) {
                Text(info?.title ?? fallbackName).font(.subheadline.weight(.semibold)).lineLimit(2)
                if let detail = info?.detail {
                    Text(detail).font(.caption).foregroundStyle(.secondary)
                } else if info != nil, let name = torrent?.filename, !name.isEmpty {
                    Text(name).font(.caption).foregroundStyle(.secondary).lineLimit(1)
                }
                if let torrent {
                    if torrent.isFinished {
                        Label("Ready to play", systemImage: "checkmark.circle.fill").font(.caption).foregroundStyle(.green)
                    } else if torrent.isFailed {
                        Label(DownloadText.status(torrent), systemImage: "xmark.octagon.fill").font(.caption).foregroundStyle(.red)
                    } else {
                        ProgressView(value: min(1, max(0, torrent.progress / 100)))
                            .tint(.blue)
                        Text(torrent.status == "downloading" ? DownloadText.progressLine(torrent) : DownloadText.status(torrent))
                            .font(.caption.monospacedDigit())
                            .foregroundStyle(.secondary)
                    }
                } else {
                    Text(fallbackName).font(.caption).foregroundStyle(.secondary).lineLimit(1)
                }
            }
        }
        .padding(.vertical, 2)
        .accessibilityElement(children: .combine)
    }
}
