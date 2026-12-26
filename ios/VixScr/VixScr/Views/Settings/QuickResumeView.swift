import SwiftUI

/// Deleting saved copies. Whatever is playing one carries on, but saves nothing more, so it doesn't come back when
/// the player closes.
enum QuickResume {
    static func delete(matching match: @escaping @Sendable (String) -> Bool) async {
        ResumeCacheService.shared.forget(where: match)
        await FileCacheService.shared.forget(where: match)
        for copy in ResumeCacheStore.shared.list() where match(copy.key) { ResumeCacheStore.shared.delete(key: copy.key) }
    }

    /// Delete All, and turning Quick Resume off.
    static func deleteAll() async {
        ResumeCacheService.shared.forget(where: { _ in true })
        await FileCacheService.shared.forget(where: { _ in true })
        ResumeCacheStore.shared.removeAll()
    }

    static func size(_ bytes: Int64) -> String {
        ByteCountFormatter.string(fromByteCount: bytes, countStyle: .file)
    }

    /// The list, read off the main thread (it adds up the size of every file).
    static func saved() async -> [SavedCopy] {
        await Task.detached(priority: .userInitiated) { ResumeCacheStore.shared.list() }.value
    }
}

/// Settings › Playback › Quick Resume › Saved Videos: the total, then every saved copy.
struct QuickResumeView: View {
    @State private var copies: [SavedCopy] = []
    @State private var loaded = false
    @State private var confirming = false

    private var total: Int64 { copies.reduce(0) { $0 + $1.bytes } }

    var body: some View {
        List {
            Section {
                HStack {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(QuickResume.size(total))
                            .font(.title2.weight(.bold))
                            .monospacedDigit()
                        Text(copies.count == 1 ? "1 saved video" : "\(copies.count) saved videos")
                            .font(.footnote)
                            .foregroundStyle(.secondary)
                    }
                    Spacer()
                    Button("Delete All", role: .destructive) { confirming = true }
                        .buttonStyle(.borderless)
                        .disabled(copies.isEmpty)
                }
            }
            if copies.isEmpty {
                if loaded {
                    Text("Nothing saved yet. What you leave part-way through shows up here.")
                        .foregroundStyle(.secondary)
                }
            } else {
                Section {
                    ForEach(copies) { row($0) }
                }
            }
        }
        .navigationTitle("Saved Videos")
        .navigationBarTitleDisplayMode(.inline)
        .confirmationDialog("Delete every saved video?", isPresented: $confirming, titleVisibility: .visible) {
            Button("Delete All", role: .destructive) {
                Task {
                    await QuickResume.deleteAll()
                    await reload()
                }
            }
        }
        .task { await reload() }
        .refreshable { await reload() }
    }

    private func row(_ copy: SavedCopy) -> some View {
        HStack(spacing: 12) {
            AsyncImage(url: copy.art) { phase in
                if let image = phase.image {
                    image.resizable().scaledToFill()
                } else {
                    ZStack {
                        Color.secondary.opacity(0.18)
                        Image(systemName: "film").foregroundStyle(.secondary)
                    }
                }
            }
            .frame(width: 44, height: 66)
            .clipShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
            .accessibilityHidden(true)

            VStack(alignment: .leading, spacing: 3) {
                Text(copy.title.isEmpty ? "Unknown title" : copy.title)
                    .font(.body.weight(.bold))
                    .foregroundStyle(.primary)
                    .lineLimit(2)
                Text([copy.episode, copy.savedAt.formatted(.dateTime.day().month(.abbreviated).hour().minute())]
                    .compactMap { $0 }.joined(separator: " · "))
                    .font(.footnote)
                    .foregroundStyle(.secondary)
            }
            Spacer(minLength: 8)
            Text(QuickResume.size(copy.bytes))
                .font(.footnote)
                .monospacedDigit()
                .foregroundStyle(.secondary)
            Button(role: .destructive) {
                Task {
                    let key = copy.key
                    await QuickResume.delete(matching: { $0 == key })
                    await reload()
                }
            } label: {
                Image(systemName: "trash")
            }
            .buttonStyle(.borderless)
            .accessibilityLabel("Delete \(copy.title.isEmpty ? "saved video" : copy.title)")
        }
    }

    private func reload() async {
        copies = await QuickResume.saved()
        loaded = true
    }
}

/// The Quick Resume rows in Settings: the switch, and the way to the list (greyed out while it's off).
struct QuickResumeSection: View {
    @AppStorage(ResumeCacheSetting.key) private var enabled = true
    @State private var total: Int64 = 0

    var body: some View {
        Section {
            Toggle("Quick Resume", isOn: $enabled)
                .onChange(of: enabled) { _, on in
                    guard !on else { return }
                    total = 0
                    Task { await QuickResume.deleteAll() }
                }
            NavigationLink {
                QuickResumeView()
            } label: {
                LabeledContent("Saved Videos", value: enabled ? QuickResume.size(total) : "")
            }
            .disabled(!enabled)
        } header: {
            Text("Quick Resume")
        } footer: {
            Text("Keeps what had downloaded but not yet played when you leave a movie, episode or anime, so it starts at once next time while the stream starts behind it. Nothing extra is downloaded, and subtitles aren't kept. A copy is replaced when you watch it again, and deleted when the title is removed from your history or three days pass without watching it. Turning this off deletes every copy.")
        }
        .task {
            guard enabled else { return }
            total = await QuickResume.saved().reduce(0) { $0 + $1.bytes }
        }
    }
}
