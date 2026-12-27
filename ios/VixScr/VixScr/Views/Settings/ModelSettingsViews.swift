import SwiftUI

/// Settings › Playback › Split by Speaker: which speaker model splits auto
/// captions, or none, and at which precision.
struct SpeakerModelSettingsView: View {
    @AppStorage(SpeakerModelChoice.key) private var choiceRaw = SpeakerModelChoice.current.rawValue
    @AppStorage(SpeakerModelChoice.precisionKey) private var precision = "full"

    private var choice: SpeakerModelChoice { SpeakerModelChoice(rawValue: choiceRaw) ?? .balanced }

    var body: some View {
        Form {
            Section {
                ForEach(SpeakerModelChoice.allCases) { option in
                    Button {
                        choiceRaw = option.rawValue
                    } label: {
                        HStack {
                            VStack(alignment: .leading, spacing: 2) {
                                Text(option.title).foregroundStyle(.primary)
                                Text(option.detail).font(.caption).foregroundStyle(.secondary)
                            }
                            Spacer()
                            if option == choice {
                                Image(systemName: "checkmark").font(.body.weight(.semibold)).foregroundStyle(VixTheme.primaryText)
                            }
                        }
                        .contentShape(Rectangle())
                    }
                    .accessibilityAddTraits(option == choice ? .isSelected : [])
                }
            } footer: {
                Text("Starts a new auto-caption line when someone else speaks, from the next time auto captions start.")
            }

            if choice != .off {
                Section {
                    Picker("Precision", selection: $precision) {
                        Text("Full").tag("full")
                        Text("Compressed").tag("compressed")
                    }
                    .pickerStyle(.segmented)
                } footer: {
                    Text(precisionFooter)
                }
            }
        }
        .navigationTitle("Split by Speaker")
        .navigationBarTitleDisplayMode(.inline)
    }

    private var precisionFooter: String {
        if choice == .highContext && precision == "full" && !SpeakerModelChoice.deviceFitsFullHighContext {
            return "This iPhone doesn’t have enough memory for Full, so Vela uses Compressed."
        }
        return "Compressed is smaller and uses less memory, and is very slightly less accurate."
    }
}

/// Settings › Models: downloaded models and how much space they take.
struct ModelsSettingsView: View {
    @State private var entries: [ModelStore.Entry] = []
    @State private var pendingDelete: ModelStore.Entry?
    /// Bumped on every delete, for its haptic.
    @State private var deletions = 0

    var body: some View {
        Form {
            Section {
                if entries.isEmpty {
                    Text("No models downloaded").foregroundStyle(.secondary)
                }
                ForEach(entries) { entry in
                    HStack {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(entry.title)
                            Text(entry.inUse ? "\(entry.detail) · In use" : entry.detail)
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        }
                        Spacer()
                        Text(ByteCountFormatter.string(fromByteCount: entry.bytes, countStyle: .file))
                            .font(.subheadline.monospacedDigit())
                            .foregroundStyle(.secondary)
                    }
                    .swipeActions(edge: .trailing) {
                        Button(role: .destructive) { pendingDelete = entry } label: {
                            Label("Delete", systemImage: "trash")
                        }
                    }
                    .contextMenu {
                        Button(role: .destructive) { pendingDelete = entry } label: {
                            Label("Delete", systemImage: "trash")
                        }
                    }
                }
            } header: {
                Text("Downloaded")
            } footer: {
                Text("A deleted model downloads again the next time it’s needed.")
            }
            if !entries.isEmpty {
                Section {
                    LabeledContent("Total", value: ByteCountFormatter.string(fromByteCount: entries.reduce(0) { $0 + $1.bytes }, countStyle: .file))
                }
            }
        }
        .navigationTitle("Models")
        .navigationBarTitleDisplayMode(.inline)
        .onAppear { entries = ModelStore.entries() }
        .sensoryFeedback(.impact(weight: .medium), trigger: deletions)
        .confirmationDialog("Delete \(pendingDelete?.title ?? "this model")?",
                            isPresented: Binding(get: { pendingDelete != nil }, set: { if !$0 { pendingDelete = nil } }),
                            titleVisibility: .visible) {
            Button("Delete Model", role: .destructive) {
                if let entry = pendingDelete { ModelStore.delete(entry) }
                pendingDelete = nil
                entries = ModelStore.entries()
                deletions += 1
            }
        } message: {
            Text(pendingDelete?.inUse == true
                 ? "Split by Speaker uses it, so it downloads again the next time auto captions start."
                 : "Frees \(ByteCountFormatter.string(fromByteCount: pendingDelete?.bytes ?? 0, countStyle: .file)).")
        }
    }
}
