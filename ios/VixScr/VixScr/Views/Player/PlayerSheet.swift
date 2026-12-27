import SwiftUI

struct PlayerSheet: View {
    @Bindable var viewModel: CatalogViewModel
    @Environment(\.glassFidelity) private var fidelity
    @State private var showSourcePicker = false
    @State private var setupRequest: DownloadSetupRequest?
    @State private var managing: String?
    @State private var downloadDetail: String?
    /// Download is offered: Real-Debrid is connected, through a key or a tunnel password that may download.
    @State private var downloadAllowed = false

    var body: some View {
        NavigationStack {
            portraitLayout
                .background(VixTheme.background.ignoresSafeArea())
            .navigationTitle(viewModel.selected?.title ?? "")
            .navigationBarTitleDisplayMode(.inline)
            .toolbarBackground(.hidden, for: .navigationBar)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    HStack(spacing: 8) {
                        PlaybackTargetMenu { viewModel.startPlaybackForCurrentSelection() }
                        PartyButton(host: viewModel)
                    }
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button {
                        // Shrinks into the mini player while a video plays.
                        viewModel.leavePlayer()
                    } label: {
                        Image(systemName: "xmark")
                            .font(.body.weight(.bold))
                            .foregroundStyle(.white)
                            .frame(width: 44, height: 44)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Close")
                }
            }
        }
        // The sheet covers Home's toast, so the player shows its own.
        .overlay(alignment: .bottom) {
            if let toast = viewModel.toastMessage {
                ToastView(message: toast)
                    .padding(.bottom, 24)
                    .transition(.move(edge: .bottom).combined(with: .opacity))
            }
        }
        .animation(.easeOut(duration: 0.25), value: viewModel.toastMessage)
        .sheet(item: $setupRequest) { request in
            DownloadSetupSheet(request: request)
        }
        .sheet(item: Binding(get: { managing.map { SheetID(id: $0) } }, set: { managing = $0?.id })) { key in
            ManageDownloadSheet(titleKey: key.id, credential: viewModel.store.credential)
        }
        .sheet(item: Binding(get: { downloadDetail.map { SheetID(id: $0) } }, set: { downloadDetail = $0?.id })) { d in
            DownloadDetailSheet(id: d.id)
        }
        // A downloaded copy of what was opened, with no connection or only mobile data.
        .alert(viewModel.offlinePrompt?.offline == true ? "You’re offline" : "You’re on mobile data",
               isPresented: Binding(get: { viewModel.offlinePrompt != nil }, set: { if !$0 { viewModel.offlinePrompt = nil } }),
               presenting: viewModel.offlinePrompt) { prompt in
            Button("Play Download") { Task { await viewModel.answerOfflinePrompt(playDownload: true) } }
            if !prompt.offline {
                Button("Stream Anyway") { Task { await viewModel.answerOfflinePrompt(playDownload: false) } }
            }
            Button("Cancel", role: .cancel) {}
        } message: { prompt in
            Text(prompt.offline
                 ? "This is downloaded, so you can still watch it."
                 : "Streaming uses your data. This is downloaded, so it can play from this iPhone instead.")
        }
        .task(id: viewModel.isOnTorrentio) {
            guard viewModel.isOnTorrentio, RealDebrid.token() != nil else { downloadAllowed = false; return }
            guard RealDebrid.isTunnel else { downloadAllowed = true; return }
            let info = try? await VelaTunnel.info()
            downloadAllowed = info?.allowDownloads ?? true
        }
        // Link prompts must come from the front-most presentation.
        .deviceLinkPrompts()
        .overlay(alignment: .top) { PartyBanner() }
        .partyPrompts()
        .partyLeaveConfirmation(.sheet)
        .onAppear {
            // Attach first, so closing another player's mini doesn't end the room's media.
            if PartySession.shared.active { PartySession.shared.attach(viewModel) }
            viewModel.playerSheetAppeared()
        }
        // Swipe-down (wherever the sheet is presented from) minimizes or closes.
        .onDisappear { viewModel.playerSheetDisappeared() }
        // Keep the episode list in step with what the computer is playing.
        .onChange(of: DeviceLink.shared.remote) { _, state in
            guard DeviceLink.shared.routesPlayback, DeviceLink.shared.shouldFollowRemote, let state else { return }
            Task { await viewModel.followRemote(state) }
        }
        .preferredColorScheme(.dark)
    }

    // MARK: - Subviews

    private var portraitLayout: some View {
        ScrollView {
            if viewModel.isOffline { offlineLayout } else { streamingLayout }
        }
    }

    /// A download playing from the iPhone: no server, source or cast. Reload, Favourites and Movie / Show Settings move
    /// up where the server and source were, then Manage Download, the description and the downloaded episodes.
    private var offlineLayout: some View {
        VStack(alignment: .leading, spacing: 20) {
            playerFrame
                .padding(.horizontal, 20)
            nextEpisodeButton
                .padding(.horizontal, 20)
            actionRow
                .padding(.horizontal, 20)
            titleSettings
                .padding(.horizontal, 20)
            Button {
                managing = viewModel.offlineDownload?.titleKey
            } label: {
                Label("Manage Download", systemImage: "arrow.down.circle")
            }
            .buttonStyle(CapsuleGlassButtonStyle(fidelity: fidelity))
            .padding(.horizontal, 20)
            descriptionView
                .padding(.horizontal, 20)
            OfflineEpisodeSection(viewModel: viewModel)
                .padding(.horizontal, 20)
        }
        .padding(.vertical, 20)
    }

    private var streamingLayout: some View {
            VStack(alignment: .leading, spacing: 20) {
                playerFrame
                    .padding(.horizontal, 20)
                nextEpisodeButton
                    .padding(.horizontal, 20)
                serverSelectorView
                    .padding(.horizontal, 20)
                if DeviceLink.shared.routesPlayback {
                    RemoteOptionsView()
                        .padding(.horizontal, 20)
                }
                nativeSourceSelectorView
                    .padding(.horizontal, 20)
                actionRow
                    .padding(.horizontal, 20)
                titleSettings
                    .padding(.horizontal, 20)
                descriptionView
                    .padding(.horizontal, 20)
                metaLine
                    .padding(.horizontal, 20)
                creditsView
                    .padding(.horizontal, 20)
                // CastRow manages its own horizontal padding internally
                // so it can scroll edge-to-edge without being clipped.
                castSection
                episodeSection
                    .padding(.horizontal, 20)
            }
            .padding(.vertical, 20)
    }

    @ViewBuilder private var nextEpisodeButton: some View {
        if viewModel.selected?.type == .tv, let label = viewModel.nextEpisodeLabel {
            NextEpisodeButton(label: label) {
                Task { await viewModel.playNextEpisode() }
            }
        }
    }

    @ViewBuilder private var serverSelectorView: some View {
        if viewModel.shownServerIndices.count > 1 {
            ServerSelector(viewModel: viewModel)
        }
    }

    /// The playing source as the Source row shows it: "1080p · 3.7 GB" for a Real-Debrid file, "Stream 1" for a site's.
    private var selectedSourceTitle: String {
        let sources = viewModel.nativeSources
        guard sources.indices.contains(viewModel.selectedNativeSourceIndex) else { return "Choose" }
        let source = sources[viewModel.selectedNativeSourceIndex]
        // Only Real-Debrid's files say whether Apple's player takes them (see `SourceMenu.entries`).
        guard sources.contains(where: { $0.appleCompatible != nil }) else { return SourceMenu.shownName(source.name) }
        let facts = SourceRating.parse(source.name)
        return [facts.resolution, SourceMenu.sizeText(facts.size)].compactMap { $0 }.joined(separator: " · ")
    }

    // A sheet with a list, not a `Menu`: a Menu is rebuilt every time the
    // player redraws (several times a second while playing), which jumps a
    // long list (Real-Debrid's 25 files) back to the top mid-scroll.
    @ViewBuilder private var nativeSourceSelectorView: some View {
        if viewModel.nativeSources.count > 1 {
            HStack {
                Label("Source", systemImage: "antenna.radiowaves.left.and.right")
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(.secondary)
                Spacer()
                Button {
                    showSourcePicker = true
                } label: {
                    Label(viewModel.recommendedMode ? "Recommended" : selectedSourceTitle,
                          systemImage: "chevron.up.chevron.down")
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(VixTheme.primaryText)
                        .lineLimit(1)
                        .frame(minHeight: 44)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 4)
            .background(Color.white.opacity(0.06), in: RoundedRectangle(cornerRadius: VixTheme.Radius.medium, style: .continuous))
            .sheet(isPresented: $showSourcePicker) {
                SourcePickerSheet(
                    entries: viewModel.sourceMenuEntries,
                    selectedIndex: viewModel.selectedNativeSourceIndex,
                    recommendedSelected: viewModel.recommendedMode,
                    onSelect: { viewModel.switchNativeSource(to: $0, recommended: $1) },
                    detail: { viewModel.sourceDetail(for: $0) },
                    unavailableMessage: viewModel.capMessage
                )
            }
        }
    }

    @ViewBuilder private var descriptionView: some View {
        if let description = viewModel.selected?.description {
            Text(description)
                .font(.subheadline)
                .foregroundStyle(.secondary)
                .lineLimit(3)
        }
    }

    @ViewBuilder private var castSection: some View {
        if !viewModel.cast.isEmpty {
            CastRow(cast: viewModel.cast)
        }
    }

    @ViewBuilder private var episodeSection: some View {
        if viewModel.selected?.type == .tv {
            EpisodeHub(viewModel: viewModel)
        }
    }

    // MARK: - Player frame

    /// Nothing would play: what happened, Try Again and Copy Details, and on a network that swaps the server's
    /// certificate, Connect Anyway. Not held to 16:9, so the message and buttons always fit.
    private var showsStreamError: Bool {
        !DeviceLink.shared.routesPlayback && viewModel.currentNativeVideoURL == nil && !viewModel.playerManager.wantsFullscreen
            && viewModel.streamErrorReport != nil
    }

    @ViewBuilder
    private var playerFrame: some View {
        if showsStreamError, let report = viewModel.streamErrorReport {
            ZStack {
                Color.clear.aspectRatio(16.0 / 9.0, contentMode: .fit)
                streamErrorView(report)
            }
            .frame(maxWidth: .infinity)
            .background(Color.black)
            .clipShape(RoundedRectangle(cornerRadius: VixTheme.Radius.large, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: VixTheme.Radius.large, style: .continuous)
                    .stroke(Color.white.opacity(0.2), lineWidth: 1)
            )
        } else {
            playerArea
        }
    }

    @ViewBuilder
    private func streamErrorView(_ report: ErrorReport) -> some View {
        VStack(spacing: 0) {
            if viewModel.streamErrorIsCertificate {
                // Trying again fails the same way on this network, so Connect Anyway takes its place.
                ErrorStateView(report: report, retry: nil) {
                    Button("Connect Anyway") { viewModel.connectToTorrentioAnyway() }
                }
                Text("Connecting anyway lets this network see your Real-Debrid key until you close Vela.")
                    .font(.caption)
                    .foregroundStyle(VixTheme.tertiaryText)
                    .multilineTextAlignment(.center)
                    .padding(.horizontal, 24)
                    .padding(.bottom, 20)
                    .padding(.top, -8)
            } else {
                ErrorStateView(report: report, retry: { viewModel.startPlaybackForCurrentSelection() })
            }
        }
        .frame(maxWidth: .infinity)
    }

    @ViewBuilder
    private var playerArea: some View {
        ZStack {
            Group {
                if DeviceLink.shared.routesPlayback {
                    RemotePlayerView(poster: viewModel.selected?.backdropURL ?? viewModel.selected?.posterURL) {
                        viewModel.startPlaybackForCurrentSelection()
                    }
                } else if viewModel.currentNativeVideoURL != nil || viewModel.playerManager.wantsFullscreen {
                    NativeVideoPlayerView(
                        playerManager: viewModel.playerManager,
                        onPlaybackFailure: {
                            if let failedURL = viewModel.currentNativeVideoURL {
                                viewModel.rejectNativeStream(failedURL)
                            }
                        },
                        options: playerOptions
                    )
                } else if viewModel.streamErrorDismissed {
                    // The viewer closed the error: leave the picture area quiet, with a way to try again.
                    Color.black
                    Button("Try Again") { viewModel.startPlaybackForCurrentSelection() }
                        .buttonStyle(.bordered)
                        .tint(.white)
                } else if viewModel.currentStreamIsProvider {
                    // Provider servers never load a web page; wait for streams.
                    Color.black
                    ProgressView().tint(.white)
                } else if let url = viewModel.currentStreamURL {
                    StreamWebView(
                        url: url,
                        resumePosition: viewModel.playbackResumePosition,
                        onNativeStreamFound: { streamURL, cookies in
                            guard viewModel.currentStreamURL == url else { return }
                            viewModel.adoptNativeStream(streamURL, cookies: cookies)
                        },
                        onProgress: { position, duration, isPlaying in
                            guard viewModel.currentStreamURL == url else { return }
                            viewModel.updateWebPlaybackPosition(position, duration: duration, isPlaying: isPlaying)
                            viewModel.recordPlaybackProgress(position: position, duration: duration)
                        }
                    )
                } else {
                    Color.black
                    ProgressView().tint(.white)
                }
            }
        }
        .aspectRatio(16.0 / 9.0, contentMode: .fit)
        .clipShape(RoundedRectangle(cornerRadius: VixTheme.Radius.large, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: VixTheme.Radius.large, style: .continuous)
                .stroke(Color.white.opacity(0.2), lineWidth: 1)
        )
    }

    private var playerOptions: PlayerOptions {
        var options = PlayerOptions()
        options.sources = viewModel.sourceMenuEntries.map {
            PlayerOptions.Choice(id: $0.id, index: $0.index, title: $0.title, section: $0.section, trailing: nil,
                                 unavailable: $0.unavailable, entry: $0.isPlain ? nil : $0)
        }
        options.selectedSource = viewModel.selectedNativeSourceIndex
        options.recommendedSelected = viewModel.recommendedMode
        options.sourceLabel = "Source"
        options.unavailableMessage = viewModel.capMessage
        options.onSelectSource = { viewModel.switchNativeSource(to: $0) }
        options.onSelectRecommended = { viewModel.switchNativeSource(to: $0, recommended: true) }
        options.sourceDetail = { viewModel.sourceDetail(for: $0) }
        // Only the servers the viewer sees; the menu's positions map back to the stored list.
        let shown = viewModel.shownServerIndices
        // A download plays from the phone: no servers to pick.
        options.servers = viewModel.isOffline ? [] : shown.map { viewModel.store.servers[$0].shownName }
        options.selectedServer = shown.firstIndex(of: viewModel.currentServerIndex) ?? 0
        options.onSelectServer = { position in
            if shown.indices.contains(position) { viewModel.switchServer(to: shown[position]) }
        }
        options.isAnime = viewModel.selected?.isAnime == true
        if viewModel.selected?.type == .tv {
            options.nextEpisodeLabel = viewModel.nextEpisodeLabel
            options.onNextEpisode = { Task { await viewModel.playNextEpisode() } }
        }
        return options
    }

    /// Show / Movie Settings: captions, audio and skipping for this title.
    @ViewBuilder private var titleSettings: some View {
        if let item = viewModel.selected {
            TitleSettingsCard(item: item) { viewModel.titleContext() }
        }
    }

    // MARK: - Action row

    /// Two glass buttons, Reload and Favourites, and on Real-Debrid a full-width Download under them.
    private var actionRow: some View {
        VStack(spacing: 10) {
            reloadAndSave
            if !viewModel.isOffline { downloadButton }
        }
    }

    /// The download of the movie or episode on screen, if there is one.
    private var currentDownload: OfflineDownload? {
        guard let item = viewModel.selected else { return nil }
        if item.type == .movie { return OfflineStore.shared.download("movie-\(item.tmdbId)") }
        guard let s = viewModel.selectedSeason?.seasonNumber, let e = viewModel.selectedEpisode?.episodeNumber else { return nil }
        return OfflineStore.shared.download("tv-\(item.tmdbId)-s\(s)e\(e)")
    }

    @ViewBuilder private var downloadButton: some View {
        if !viewModel.isOnTorrentio, viewModel.selected != nil, viewModel.canSaveStream || currentDownload != nil {
            // A server that only streams: what's playing is saved.
            StreamDownloadButton(id: viewModel.offlineID, enabled: viewModel.canSaveStream) { Task { await viewModel.saveStream() } }
        } else if viewModel.isOnTorrentio, downloadAllowed, viewModel.selected != nil {
            let d = currentDownload
            let done = d?.state == .done
            Button {
                if let d, d.state == .done { managing = d.titleKey }
                else if let d, d.state != .failed { downloadDetail = d.id }
                else { setupRequest = viewModel.downloadSetupRequest() }
            } label: {
                if let d, d.state == .done {
                    Label("Downloaded", systemImage: "checkmark.circle.fill")
                } else if let d, d.state != .failed {
                    Label("Downloading · \(Int((OfflineStore.shared.shownFraction(d) * 100).rounded()))%", systemImage: "arrow.down.circle")
                } else {
                    Label(viewModel.selected?.type == .tv ? "Download Episode" : "Download", systemImage: "arrow.down.circle")
                }
            }
            .buttonStyle(CapsuleGlassButtonStyle(isActive: done, fidelity: fidelity))
            .disabled(viewModel.selected?.type == .tv && viewModel.selectedEpisode == nil)
        }
    }

    private var reloadAndSave: some View {
        let isFav = viewModel.selected.map(viewModel.store.isFavorite) == true

        return HStack(spacing: 10) {
            Button {
                viewModel.reloadPlayer()
            } label: {
                Label("Reload", systemImage: "arrow.counterclockwise")
            }
            .buttonStyle(CapsuleGlassButtonStyle(fidelity: fidelity))

            Button {
                viewModel.toggleFavoriteOnSelected()
            } label: {
                Label(isFav ? "In Favourites" : "Add to Favourites", systemImage: isFav ? "heart.fill" : "heart")
                    .lineLimit(1)
                    .minimumScaleFactor(0.85)
            }
            .buttonStyle(CapsuleGlassButtonStyle(isActive: isFav, fidelity: fidelity))
            .accessibilityAddTraits(isFav ? .isSelected : [])
            .sensoryFeedback(.selection, trigger: isFav)
        }
    }

    // MARK: - Meta and credits

    /// "TV · 2022 · ★ 8.1", as on the desktop's details page.
    @ViewBuilder
    private var metaLine: some View {
        if let item = viewModel.selected {
            let parts = [item.typeLabel, item.year.isEmpty ? nil : item.year,
                         item.rating.flatMap { $0 > 0 ? "★ \(String(format: "%.1f", $0))" : nil }]
            Text(parts.compactMap { $0 }.joined(separator: " · "))
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(VixTheme.secondaryText)
        }
    }

    /// Who's in it, and for a show how many seasons and when it first aired (the desktop's credits).
    private var credits: [(label: String, value: String)] {
        guard let item = viewModel.selected else { return [] }
        var rows: [(label: String, value: String)] = []
        if !viewModel.cast.isEmpty {
            rows.append(("Starring", viewModel.cast.prefix(3).map(\.name).joined(separator: ", ")))
        }
        if item.type == .tv, let details = viewModel.tvDetails {
            let seasons = details.usableSeasons.count
            if seasons > 0 { rows.append(("Seasons", String(seasons))) }
            if let aired = details.firstAirDate.flatMap(Self.dateText) { rows.append(("First Aired", aired)) }
        }
        return rows
    }

    @ViewBuilder
    private var creditsView: some View {
        let rows = credits
        if !rows.isEmpty {
            VStack(alignment: .leading, spacing: 6) {
                ForEach(Array(rows.enumerated()), id: \.offset) { _, row in
                    HStack(alignment: .firstTextBaseline, spacing: 12) {
                        Text(row.label)
                            .foregroundStyle(VixTheme.tertiaryText)
                            .frame(minWidth: 84, alignment: .leading)
                        Text(row.value)
                            .foregroundStyle(VixTheme.secondaryText)
                            .lineLimit(2)
                    }
                    .font(.subheadline)
                    .accessibilityElement(children: .combine)
                }
            }
        }
    }

    /// TMDB's "2022-02-04" as "4 February 2022" (in the viewer's own date style).
    private static func dateText(_ iso: String) -> String? {
        let parser = DateFormatter()
        parser.locale = Locale(identifier: "en_US_POSIX")
        parser.dateFormat = "yyyy-MM-dd"
        guard let date = parser.date(from: iso) else { return nil }
        return date.formatted(date: .long, time: .omitted)
    }
}

// MARK: - Next Episode button

/// Prominent full-width "Next Episode" row shown above the episode list.
/// Handles season boundary: if we're on the last episode of a season and
/// a next season exists, it shows "S2 · E1" and switches season on tap.
struct NextEpisodeButton: View {
    let label: String
    let onTap: () -> Void

    init(episode: Episode, onTap: @escaping () -> Void) {
        self.label = "S\(episode.seasonNumber ?? 0) · E\(episode.episodeNumber)" + (episode.name.map { " · \($0)" } ?? "")
        self.onTap = onTap
    }

    init(label: String, onTap: @escaping () -> Void) {
        self.label = label
        self.onTap = onTap
    }

    @Environment(\.glassFidelity) private var fidelity

    var body: some View {
        Button(action: onTap) {
            HStack(spacing: 14) {
                Image(systemName: "play.circle.fill")
                    .font(.largeTitle)
                    .foregroundStyle(.white)
                    .accessibilityHidden(true)

                VStack(alignment: .leading, spacing: 2) {
                    Text("Next Episode")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(VixTheme.secondaryText)
                    Text(label)
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(.white)
                        .lineLimit(1)
                }

                Spacer()
            }
            .padding(.horizontal, 18)
            .padding(.vertical, 14)
            .frame(maxWidth: .infinity)
            .background { nextEpBackground }
        }
        .buttonStyle(.plain)
    }

    @ViewBuilder
    private var nextEpBackground: some View {
        #if compiler(>=6.2)
        if #available(iOS 26.0, *), fidelity == .full {
            RoundedRectangle(cornerRadius: 18, style: .continuous)
                .glassEffect(.regular.tint(Color.white.opacity(0.07)).interactive(),
                             in: .rect(cornerRadius: 18))
        } else {
            fallbackBg
        }
        #else
        fallbackBg
        #endif
    }

    private var fallbackBg: some View {
        RoundedRectangle(cornerRadius: 18, style: .continuous)
            .fill(Color.white.opacity(0.08))
            .overlay(
                RoundedRectangle(cornerRadius: 18, style: .continuous)
                    .stroke(Color.white.opacity(0.15), lineWidth: 1)
            )
    }
}

// MARK: - Source picker

/// Scrollable list of a title's sources. Its rows only change when the
/// sources do, so it keeps its scroll position while the video plays.
struct SourcePickerSheet: View {
    let entries: [SourceMenuEntry]
    let selectedIndex: Int
    /// The title is on "Recommended": that row is the selected one, not the file it happens to play.
    var recommendedSelected = false
    /// The file to play and whether the Recommended row was the one picked.
    let onSelect: (Int, Bool) -> Void
    /// The page about one file, for the info button.
    var detail: (Int) -> SourceDetailModel? = { _ in nil }
    /// Why the "Unavailable" files can't be played (a Vela Tunnel password's cap).
    var unavailableMessage: String?
    @Environment(\.dismiss) private var dismiss
    @State private var showUnavailable = false
    @State private var shownDetail: SourceDetailModel?

    /// The entries in their groups (they arrive ordered by group).
    private var groups: [SourceMenuGroup] {
        var result: [SourceMenuGroup] = []
        for entry in entries {
            if let last = result.indices.last, result[last].title == entry.section {
                result[last].rows.append(entry)
            } else {
                result.append(SourceMenuGroup(title: entry.section, rows: [entry]))
            }
        }
        return result
    }

    /// The Recommended row is selected when the title is on it; otherwise the rows of the playing file are.
    private func isSelected(_ entry: SourceMenuEntry) -> Bool {
        entry.isRecommendedRow ? recommendedSelected : (!recommendedSelected && entry.index == selectedIndex)
    }

    var body: some View {
        NavigationStack {
            ScrollViewReader { proxy in
                List {
                    ForEach(groups) { group in
                        Section {
                            ForEach(group.rows) { entry in
                                row(entry)
                                    .id(entry.id)
                            }
                        } header: {
                            if groups.count > 1 { Text(group.title) }
                        }
                    }
                }
                .onAppear {
                    if let target = entries.first(where: isSelected) { proxy.scrollTo(target.id, anchor: .center) }
                }
            }
            .navigationTitle("Source")
            .navigationBarTitleDisplayMode(.inline)
            .alert("Unavailable", isPresented: $showUnavailable) {
                Button("OK", role: .cancel) {}
            } message: {
                Text(unavailableMessage ?? "This source is above your Vela Tunnel password\u{2019}s streaming limit.")
            }
            .fullScreenCover(item: $shownDetail) { model in
                SourceDetailView(model: model, onPlayed: { dismiss() })
            }
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button("Done") { dismiss() }
                }
            }
        }
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
        .preferredColorScheme(.dark)
    }

    @ViewBuilder private func row(_ entry: SourceMenuEntry) -> some View {
        let tap = {
            if entry.unavailable {
                showUnavailable = true
                return
            }
            // The Recommended row counts as a change when the title wasn't on it, even for the file already playing.
            let changes = entry.isRecommendedRow ? !recommendedSelected : (recommendedSelected || entry.index != selectedIndex)
            if changes { onSelect(entry.index, entry.isRecommendedRow) }
            dismiss()
        }
        if entry.isPlain {
            Button(action: tap) {
                HStack(spacing: 12) {
                    Image(systemName: "checkmark")
                        .font(.subheadline.weight(.bold))
                        .foregroundStyle(VixTheme.primaryText)
                        .opacity(isSelected(entry) ? 1 : 0)
                        .frame(width: 20)
                    SourceRowLabel(title: entry.title, trailing: nil)
                        .foregroundStyle(.primary)
                }
                .contentShape(Rectangle())
            }
            .opacity(entry.unavailable ? 0.45 : 1)
            .accessibilityAddTraits(isSelected(entry) ? .isSelected : [])
        } else {
            SourceListRow(entry: entry, selected: isSelected(entry), onTap: tap, onInfo: { shownDetail = detail(entry.index) })
        }
    }
}

// MARK: - Server selector

struct ServerSelector: View {
    let names: [String]
    let selectedIndex: Int
    let onSelect: (Int) -> Void
    @Environment(\.glassFidelity) private var fidelity

    init(viewModel: CatalogViewModel) {
        let shown = viewModel.shownServerIndices
        names = shown.map { viewModel.store.servers[$0].shownName }
        selectedIndex = shown.firstIndex(of: viewModel.currentServerIndex) ?? 0
        onSelect = { position in
            if shown.indices.contains(position) { viewModel.switchServer(to: shown[position]) }
        }
    }

    init(names: [String], selectedIndex: Int, onSelect: @escaping (Int) -> Void) {
        self.names = names
        self.selectedIndex = selectedIndex
        self.onSelect = onSelect
    }

    var body: some View {
        HStack {
            Text("Server")
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(.secondary)
            Spacer()
            Menu {
                ForEach(Array(names.enumerated()), id: \.offset) { index, name in
                    Button {
                        onSelect(index)
                    } label: {
                        if index == selectedIndex {
                            Label(name, systemImage: "checkmark")
                        } else {
                            Text(name)
                        }
                    }
                }
            } label: {
                Label(names.indices.contains(selectedIndex) ? names[selectedIndex] : "Choose",
                      systemImage: "chevron.up.chevron.down")
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(VixTheme.primaryText)
                    .frame(minHeight: 44)
                    .contentShape(Rectangle())
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 4)
        .background { selectorBackground }
    }

    @ViewBuilder
    private var selectorBackground: some View {
        #if compiler(>=6.2)
        if #available(iOS 26.0, *), fidelity == .full {
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .glassEffect(.regular.tint(Color.white.opacity(0.06)),
                             in: .rect(cornerRadius: 14))
        } else {
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .fill(Color.white.opacity(0.06))
                .overlay(
                    RoundedRectangle(cornerRadius: 14, style: .continuous)
                        .stroke(Color.white.opacity(0.12), lineWidth: 1)
                )
        }
        #else
        RoundedRectangle(cornerRadius: 14, style: .continuous)
            .fill(Color.white.opacity(0.06))
        #endif
    }
}

// MARK: - Cast row

struct CastRow: View {
    let cast: [CastMember]

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text("Cast")
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(.secondary)
                // Header has the same left indent as the scroll content's first item
                .padding(.horizontal, 20)

            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 16) {
                    ForEach(cast) { actor in
                        Link(destination: actor.tmdbPersonURL) {
                            VStack(spacing: 6) {
                                ZStack {
                                    Circle().fill(Color.white.opacity(0.1))
                                    if let url = actor.profileURL {
                                        AsyncImage(url: url) { phase in
                                            if let image = phase.image {
                                                image.resizable().scaledToFill().clipShape(Circle())
                                            }
                                        }
                                    } else {
                                        Text(actor.initials)
                                            .font(.caption.weight(.bold))
                                            .foregroundStyle(.white.opacity(0.6))
                                    }
                                }
                                .frame(width: 64, height: 64)
                                .overlay(Circle().stroke(Color.white.opacity(0.2), lineWidth: 1))

                                Text(actor.name)
                                    .font(.caption.weight(.semibold))
                                    .foregroundStyle(.primary)
                                    .lineLimit(1)
                                Text(actor.character ?? "")
                                    .font(.caption2)
                                    .foregroundStyle(.secondary)
                                    .lineLimit(1)
                            }
                            .frame(width: 80)
                        }
                        .buttonStyle(.plain)
                    }
                }
                // Horizontal padding on the HStack, not the outer container,
                // so the scroll view bleeds edge-to-edge without black clipping.
                .padding(.horizontal, 20)
            }
        }
        // Remove horizontal padding here — the header and HStack each carry
        // their own 20pt indent so nothing clips at the screen edge.
    }
}

/// Identifies a sheet shown for a download or a title (its id, or the title's key).
private struct SheetID: Identifiable { let id: String }
