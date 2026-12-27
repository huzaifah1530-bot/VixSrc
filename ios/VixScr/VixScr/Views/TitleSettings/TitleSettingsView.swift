import SwiftUI

/// Show / Movie / Anime Settings: defaults for one title. Every option has
/// its own switch; while it's off, the app's normal behaviour applies. The
/// first visit runs the setup walkthrough (`TitleSetupFlow`).
struct TitleSettingsView: View {
    let context: TitleContext
    @Environment(AppStore.self) private var store
    @State private var settings: TitleSettings
    @State private var showSetup = false
    @State private var recorder: RecorderRequest?
    @State private var confirmReset = false

    init(context: TitleContext) {
        self.context = context
        _settings = State(initialValue: TitleSettings(title: context.title, kind: context.kind))
    }

    private var kind: TitleKind { context.kind }

    var body: some View {
        Form {
            headerSection
            captionsSection
            timingSection
            audioSection
            skippingSection
            nextEpisodeSection
            manageSection
        }
        .navigationTitle(kind.settingsTitle)
        .navigationBarTitleDisplayMode(.inline)
        .onAppear {
            settings = store.settings(forTitle: context.key, title: context.title, kind: kind)
            if !settings.setupCompleted { showSetup = true }
        }
        // Matches, suggestions and segments saved elsewhere (the video keeps
        // playing, season pages save directly). Every edit here is saved at
        // once, so the stored copy is always the newest.
        .onChange(of: store.titleSettings[context.key]) { _, saved in
            if let saved { settings = saved }
        }
        .fullScreenCover(isPresented: $showSetup) {
            TitleSetupFlow(context: context, initial: settings) { result, wantsRecording in
                settings = result
                settings.setupCompleted = true
                commit()
                showSetup = false
                if wantsRecording {
                    // Let the walkthrough slide away first.
                    Task { @MainActor in
                        try? await Task.sleep(nanoseconds: 450_000_000)
                        recorder = RecorderRequest(replacing: nil, season: nil)
                    }
                }
            }
        }
        .fullScreenCover(item: $recorder) { request in
            SegmentRecorderView(context: context, request: request) { segment in
                RecordedSegmentSaver.save(segment, request: request, context: context, store: store)
            }
        }
        .confirmationDialog("Reset \(kind.settingsTitle)?", isPresented: $confirmReset, titleVisibility: .visible) {
            Button("Reset Settings", role: .destructive) {
                store.resetTitleSettings(key: context.key)
                settings = TitleSettings(title: context.title, kind: kind)
                context.apply()
            }
        } message: {
            Text("Turns every option off and deletes this title’s recorded segments.")
        }
    }

    // MARK: Sections

    private var headerSection: some View {
        Section {
            HStack(spacing: 14) {
                AsyncImage(url: context.item.posterURL) { phase in
                    if let image = phase.image {
                        image.resizable().scaledToFill()
                    } else {
                        Image(systemName: kind.symbol).font(.title2).foregroundStyle(VixTheme.secondaryText)
                    }
                }
                .frame(width: 54, height: 80)
                .background(VixTheme.surfaceRaised)
                .clipShape(RoundedRectangle(cornerRadius: VixTheme.Radius.small, style: .continuous))
                .accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 4) {
                    Text(context.title).font(.headline).lineLimit(2)
                    Text("Applies to \(kind.scopePhrase). Options that are off use your app-wide settings.")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
            }
            .padding(.vertical, 4)
        }
    }

    private var captionsSection: some View {
        Section {
            Toggle("Default Captions", isOn: binding(\.caption.enabled))
            if settings.caption.enabled {
                NavigationLink {
                    Form {
                        ChoiceList(sections: TitleChoices.captions(for: context),
                                   selection: binding(\.caption.choice),
                                   title: { $0.title })
                    }
                    .navigationTitle("Default Captions")
                    .navigationBarTitleDisplayMode(.inline)
                } label: {
                    LabeledContent("Captions", value: settings.caption.choice.title)
                }
                if case .language = settings.caption.choice {
                    CaptionConfidenceControl(value: binding(\.caption.minimumConfidence))
                    if context.playerManager.hasPlayback {
                        LabeledContent("This Episode", value: captionMatchSummary)
                    }
                }
            }
        } header: {
            Text("Captions")
        } footer: {
            Text(settings.caption.enabled
                 ? "Turned on for every episode, even if you change captions while watching."
                 : "Off: captions follow your last choice in the player.")
        }
    }

    private var timingSection: some View {
        let sync = context.playerManager.captionSync
        return Section {
            // What automatic syncing did to the captions playing now (captions from the web, on Torrentio), as on
            // desktop. The adjustment below is added on top.
            if let sync {
                LabeledContent("Automatic Sync") {
                    Text(Self.syncValue(sync, offset: settings.captionTiming.enabled ? settings.captionTiming.offset : 0,
                                        eta: context.playerManager.captionSyncETA))
                        .foregroundStyle(VixTheme.secondaryText)
                        .contentTransition(.opacity)
                }
                .animation(.easeOut(duration: VixTheme.Motion.base), value: sync)
            }
            Toggle("Adjust Caption Timing", isOn: binding(\.captionTiming.enabled))
            if settings.captionTiming.enabled {
                CaptionOffsetControl(offset: binding(\.captionTiming.offset))
            }
        } footer: {
            if let sync, sync != .listening {
                Text(PlayerSettingsPanel.syncNote(sync))
            } else {
                Text(settings.captionTiming.enabled
                     ? "Changes apply to the playing video straight away."
                     : "For captions that run ahead of or behind the dialogue.")
            }
        }
    }

    /// "Syncing · about 20 s", "Synced", "Synced, then 0.5 s later", "Not synced": the desktop's words.
    static func syncValue(_ sync: SubtitleSync.Status, offset: Double, eta: Double?) -> String {
        let adjusted = abs(offset) >= 0.05 ? CaptionTiming.describe(offset).lowercased() : nil
        switch sync {
        case .listening:
            return eta.map { "Syncing · \(CaptionSyncNotice.etaText($0))" } ?? "Syncing…"
        case .synced:
            return adjusted.map { "Synced, then \($0)" } ?? "Synced"
        case .unsure:
            return adjusted.map { "Not synced, \($0)" } ?? "Not synced"
        }
    }

    private var audioSection: some View {
        Section {
            Toggle(kind == .anime ? "Default Sub or Dub" : "Default Audio", isOn: binding(\.audio.enabled))
            if settings.audio.enabled {
                if kind == .anime {
                    Picker("Version", selection: binding(\.audio.choice)) {
                        Text("Subtitled").tag(AudioChoice.animeTrack("Sub"))
                        Text("Dubbed").tag(AudioChoice.animeTrack("Dub"))
                    }
                    .pickerStyle(.segmented)
                } else {
                    NavigationLink {
                        Form {
                            ChoiceList(sections: TitleChoices.audio(for: context),
                                       selection: binding(\.audio.choice),
                                       title: { $0.title })
                        }
                        .navigationTitle("Default Audio")
                        .navigationBarTitleDisplayMode(.inline)
                    } label: {
                        LabeledContent("Language", value: settings.audio.choice.title)
                    }
                }
            }
        } header: {
            Text(kind == .anime ? "Sub or Dub" : "Audio")
        } footer: {
            Text(kind == .anime
                 ? "Picks the subtitled or dubbed version whenever an episode has it."
                 : "Picks this audio language when the server offers several.")
        }
    }

    @ViewBuilder private var skippingSection: some View {
        Section {
            Toggle("Custom Skipping", isOn: binding(\.skipping.enabled))
            if settings.skipping.enabled {
                sourceRow(.online, title: "Found Online",
                          detail: "Intros, recaps and credits other viewers have marked.",
                          symbol: "globe")
                sourceRow(.recorded, title: "My Segments",
                          detail: "Mark a part once; Vela finds it in every episode by picture or sound.",
                          symbol: "waveform.and.magnifyingglass")
            }
            if !settings.skipping.enabled || settings.skipping.source == .online {
                LabeledContent(context.kind.hasEpisodes ? "This Episode" : "Found", value: foundOnlineSummary)
            }
        } header: {
            Text("Skipping")
        } footer: {
            if !settings.skipping.enabled {
                Text("Off: Skip buttons use the skips found online.")
            }
        }

        if settings.skipping.enabled && settings.skipping.source == .recorded {
            Section {
                Toggle("Use My Segments as a Fallback", isOn: binding(\.skipping.segmentsAsFallback))
            } footer: {
                Text(settings.skipping.segmentsAsFallback
                     ? "Online skips come first. Your segments fill the gaps, and replace them where you’ve set them to."
                     : "Your segments replace online skips for this \(kind.noun.lowercased()).")
            }
            if kind == .show {
                Section {
                    Picker("Segments Apply To", selection: binding(\.skipping.scope)) {
                        Text("Entire Show").tag(SegmentScope.show)
                        Text("Each Season").tag(SegmentScope.season)
                    }
                } footer: {
                    Text(settings.skipping.scope == .show
                         ? "The same segments are looked for in every season."
                         : "Each season has its own, for shows whose opening changes.")
                }
            }
            if kind == .show && settings.skipping.scope == .season {
                seasonListSection
            } else {
                showSegmentsSection
            }
        }
    }

    private var showSegmentsSection: some View {
        Section {
            ForEach(settings.skipping.segments) { segment in
                NavigationLink {
                    SegmentDetailView(context: context, segmentID: segment.id) {
                        recorder = RecorderRequest(replacing: segment.id, season: nil)
                    }
                } label: {
                    SegmentRow(segment: segment, manager: context.playerManager)
                }
            }
            Button {
                recorder = RecorderRequest(replacing: nil, season: nil)
            } label: {
                Label(settings.skipping.segments.isEmpty ? "Record a Segment" : "Record Another Segment",
                      systemImage: "plus.circle.fill")
            }
        } header: {
            Text("My Segments")
        } footer: {
            Text("Each segment gets its own Skip button.")
        }
    }

    private var seasonListSection: some View {
        Section {
            if context.seasons.isEmpty {
                Text("Loading seasons…").foregroundStyle(VixTheme.secondaryText)
            }
            ForEach(context.seasons, id: \.self) { season in
                NavigationLink {
                    SeasonSegmentsView(context: context, season: season)
                } label: {
                    SeasonStatusRow(season: season, skipping: settings.skipping,
                                    scanning: SeasonSuggestionFinder.shared.isScanning(titleKey: context.key, season: season))
                }
            }
        } header: {
            Text("My Segments by Season")
        } footer: {
            Text("A recorded segment is looked for in the other seasons. A warning means one was found to check.")
        }
    }

    /// The track the default caption picked in the playing episode.
    private var captionMatchSummary: String {
        guard let match = context.playerManager.titleCaptionMatch else { return "No track matched" }
        return match.confidence >= 0.9 ? match.label : "\(match.label) (close match)"
    }

    @ViewBuilder private var nextEpisodeSection: some View {
        if kind.hasEpisodes {
            Section {
                Toggle("Custom Next Episode", isOn: binding(\.nextEpisode.enabled))
            } header: {
                Text("Next Episode")
            } footer: {
                if !settings.nextEpisode.enabled {
                    Text("Off: Next Episode appears five minutes before the end.")
                }
            }
            if settings.nextEpisode.enabled {
                Section {
                    Picker("Show Button", selection: binding(\.nextEpisode.trigger)) {
                        Text("Before the End").tag(NextEpisodeTiming.Trigger.beforeEnd)
                        Text("When Credits Start").tag(NextEpisodeTiming.Trigger.onlineCredits)
                        ForEach(settings.skipping.segmentNames, id: \.self) { name in
                            Text("When “\(name.isEmpty ? "Skip" : name)” Starts").tag(NextEpisodeTiming.Trigger.segment(name: name))
                        }
                    }
                    Stepper(value: binding(\.nextEpisode.secondsBeforeEnd), in: NextEpisodeTiming.range,
                            step: settings.nextEpisode.secondsBeforeEnd < 120 ? 10 : 30) {
                        LabeledContent(settings.nextEpisode.trigger == .beforeEnd ? "Before the End" : "Otherwise",
                                       value: durationString(settings.nextEpisode.secondsBeforeEnd))
                    }
                } footer: {
                    Text(triggerFooter)
                }
                Section {
                    Toggle("Play Next Automatically", isOn: binding(\.nextEpisode.autoPlay))
                    if settings.nextEpisode.autoPlay {
                        Stepper(value: binding(\.nextEpisode.countdown), in: NextEpisodeTiming.countdownRange) {
                            LabeledContent("Countdown", value: "\(settings.nextEpisode.countdown)s")
                        }
                    }
                } footer: {
                    Text(settings.nextEpisode.autoPlay
                         ? "When the button appears, a countdown starts. Tap Cancel to stay on the episode."
                         : "Off: the next episode only starts when you tap the button.")
                }
            }
        }
    }

    private var triggerFooter: String {
        switch settings.nextEpisode.trigger {
        case .beforeEnd:
            return "Appears this long before the end."
        case .onlineCredits:
            return "Uses the credits found online. Episodes without them use the time above."
        case .segment(let name):
            return "Appears when Vela finds your “\(name.isEmpty ? "Skip" : name)” segment. Episodes where it isn’t found use the time above."
        }
    }

    /// What the online sources found for the playing episode.
    private var foundOnlineSummary: String {
        let found = context.playerManager.skipSegments.filter { $0.source != .recorded }
        guard !found.isEmpty else { return context.playerManager.hasPlayback ? "Nothing found" : "Not playing" }
        return found.map { "\($0.kind.rawValue.capitalized) \(clockString($0.start))–\(clockString($0.end))" }
            .joined(separator: ", ")
    }

    private func sourceRow(_ source: SkipSource, title: String, detail: String, symbol: String) -> some View {
        Button {
            settings.skipping.source = source
            commit()
        } label: {
            HStack(spacing: 12) {
                Image(systemName: symbol)
                    .font(.body.weight(.semibold))
                    .frame(width: 26)
                    .foregroundStyle(VixTheme.primaryText)
                VStack(alignment: .leading, spacing: 2) {
                    Text(title).foregroundStyle(VixTheme.primaryText)
                    Text(detail).font(.caption).foregroundStyle(VixTheme.secondaryText)
                }
                Spacer()
                if settings.skipping.source == source {
                    Image(systemName: "checkmark").font(.body.weight(.semibold)).foregroundStyle(VixTheme.primaryText)
                }
            }
            .contentShape(Rectangle())
        }
        .accessibilityAddTraits(settings.skipping.source == source ? .isSelected : [])
    }

    private var manageSection: some View {
        Section {
            Button("Run Setup Again") { showSetup = true }
            Button("Reset \(kind.settingsTitle)", role: .destructive) { confirmReset = true }
                .disabled(!settings.isCustomised && settings.skipping.allSegments.isEmpty)
        }
    }

    // MARK: Saving

    /// A binding into the settings that saves and applies every change.
    private func binding<Value>(_ keyPath: WritableKeyPath<TitleSettings, Value>) -> Binding<Value> {
        Binding(
            get: { settings[keyPath: keyPath] },
            set: { value in
                settings[keyPath: keyPath] = value
                commit()
            }
        )
    }

    private func commit() {
        // Keep matches recorded meanwhile; the page may hold an older copy.
        if let saved = store.titleSettings[context.key] {
            settings.skipping.adoptMatches(from: saved.skipping)
            settings.skipping.suggestions = saved.skipping.suggestions
        }
        store.saveTitleSettings(settings, key: context.key)
        context.apply()
    }
}

/// What the recorder is for: a new segment or "Record Again", in a season
/// or the whole title, optionally starting from a suggestion.
struct RecorderRequest: Identifiable {
    let id = UUID()
    let replacing: UUID?
    let season: Int?
    var suggestion: SegmentSuggestion? = nil
}

/// Saves a finished recording where it belongs, and for per-season shows
/// looks for it in the other seasons.
@MainActor
enum RecordedSegmentSaver {
    static func save(_ segment: RecordedSegment, request: RecorderRequest, context: TitleContext, store: AppStore) {
        var settings = store.settings(forTitle: context.key, title: context.title, kind: context.kind)
        var updated = segment
        if let id = request.replacing { updated.id = id }
        settings.skipping.put(updated, season: request.season)
        if let suggestion = request.suggestion {
            for key in settings.skipping.suggestions.keys {
                settings.skipping.suggestions[key]?.removeAll { $0.id == suggestion.id }
            }
        }
        settings.skipping.enabled = true
        settings.skipping.source = .recorded
        settings.setupCompleted = true
        store.saveTitleSettings(settings, key: context.key)
        context.apply()
        if let season = request.season, settings.skipping.scope == .season, context.kind == .show {
            SeasonSuggestionFinder.shared.findOthers(for: updated, from: season, context: context, store: store)
        }
    }
}

/// A season in the per-season list: set up, suggested, or empty.
private struct SeasonStatusRow: View {
    let season: Int
    let skipping: SkipSettings
    let scanning: Bool

    var body: some View {
        let segments = skipping.segments(season: season)
        let suggestions = skipping.suggestions(season: season)
        HStack(spacing: 12) {
            VStack(alignment: .leading, spacing: 2) {
                Text("Season \(season)")
                if !segments.isEmpty || !suggestions.isEmpty {
                    Text(detail(segments: segments.count, suggestions: suggestions.count))
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
            }
            Spacer()
            if scanning {
                ProgressView().controlSize(.small)
            }
            if !suggestions.isEmpty {
                Image(systemName: "exclamationmark.triangle.fill")
                    .foregroundStyle(VixTheme.warning)
                    .accessibilityLabel("Suggested segments to check")
            }
            if !segments.isEmpty {
                Image(systemName: "checkmark.circle.fill")
                    .foregroundStyle(VixTheme.success)
                    .accessibilityLabel("Set up")
            }
        }
    }

    private func detail(segments: Int, suggestions: Int) -> String {
        var parts: [String] = []
        if segments > 0 { parts.append(segments == 1 ? "1 segment" : "\(segments) segments") }
        if suggestions > 0 { parts.append(suggestions == 1 ? "1 suggestion" : "\(suggestions) suggestions") }
        return parts.joined(separator: " · ")
    }
}

/// One recorded segment in a list.
struct SegmentRow: View {
    let segment: RecordedSegment
    @Bindable var manager: VideoPlayerManager

    private var status: (text: String, color: Color)? {
        if !segment.isEnabled { return ("Off", VixTheme.secondaryText) }
        if let start = manager.foundSegmentStarts[segment.id] { return ("Found at \(clockString(start))", VixTheme.success) }
        if manager.searchingSegmentIDs.contains(segment.id) { return ("Looking…", VixTheme.warning) }
        if segment.effectiveDetection == nil { return ("Record again: nothing could be recognised", VixTheme.danger) }
        if !SegmentLibrary.exists(segment.id) { return ("Record again on this iPhone", VixTheme.danger) }
        return nil
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 8) {
                Text(segment.buttonTitle)
                    .font(.body.weight(.semibold))
                    .foregroundStyle(segment.isEnabled ? VixTheme.primaryText : VixTheme.secondaryText)
                if segment.autoSkip {
                    Text("Skips Automatically")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(VixTheme.secondaryText)
                        .padding(.horizontal, 6).padding(.vertical, 1)
                        .background(Color.white.opacity(0.1), in: RoundedRectangle(cornerRadius: 4, style: .continuous))
                }
            }
            Text("\(durationString(segment.duration)) · from \(segment.sourceLabel.isEmpty ? "an episode" : segment.sourceLabel) · \(segment.detection.title)")
                .font(.caption)
                .foregroundStyle(VixTheme.secondaryText)
            if let status {
                Text(status.text).font(.caption.weight(.semibold)).foregroundStyle(status.color)
            }
        }
        .padding(.vertical, 2)
    }
}
