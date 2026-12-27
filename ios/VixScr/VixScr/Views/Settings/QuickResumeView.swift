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

/// Settings › Playback › Quick Resume › Quick Resume Videos: the total, then every saved copy.
struct QuickResumeView: View {
    @State private var copies: [SavedCopy] = []
    @State private var loaded = false
    @State private var confirming = false
    /// Bumped on every delete, for its haptic.
    @State private var deletions = 0

    private var total: Int64 { copies.reduce(0) { $0 + $1.bytes } }

    var body: some View {
        List {
            Section {
                HStack {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(QuickResume.size(total))
                            .font(.title2.weight(.bold))
                            .monospacedDigit()
                        Text(copies.count == 1 ? "1 video" : "\(copies.count) videos")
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
                    Text("Nothing here yet. Titles you stop part-way through appear here.")
                        .foregroundStyle(.secondary)
                }
            } else {
                Section {
                    ForEach(copies) { row($0) }
                }
            }
        }
        .navigationTitle("Quick Resume Videos")
        .navigationBarTitleDisplayMode(.inline)
        .confirmationDialog("Delete all Quick Resume videos?", isPresented: $confirming, titleVisibility: .visible) {
            Button("Delete All", role: .destructive) {
                Task {
                    await QuickResume.deleteAll()
                    deletions += 1
                    await reload()
                }
            }
        } message: {
            Text("These titles load from the server again next time, instead of starting at once.")
        }
        .sensoryFeedback(.impact(weight: .medium), trigger: deletions)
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
                        VixTheme.surfaceRaised
                        Image(systemName: "film").foregroundStyle(.secondary)
                    }
                }
            }
            .frame(width: 44, height: 66)
            .clipShape(RoundedRectangle(cornerRadius: VixTheme.Radius.small, style: .continuous))
            .accessibilityHidden(true)

            VStack(alignment: .leading, spacing: 3) {
                Text(copy.title.isEmpty ? "Untitled" : copy.title)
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
                    deletions += 1
                    await reload()
                }
            } label: {
                Image(systemName: "trash")
                    .frame(minWidth: 44, minHeight: 44)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.borderless)
            .accessibilityLabel("Delete \(copy.title.isEmpty ? "this video" : copy.title)")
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
                LabeledContent("Quick Resume Videos", value: enabled ? QuickResume.size(total) : "")
            }
            .disabled(!enabled)
        } header: {
            Text("Quick Resume")
        } footer: {
            Text("Keeps what’s already loaded when you stop watching, so the title starts at once next time.")
        }
        .task {
            guard enabled else { return }
            total = await QuickResume.saved().reduce(0) { $0 + $1.bytes }
        }
    }
}
