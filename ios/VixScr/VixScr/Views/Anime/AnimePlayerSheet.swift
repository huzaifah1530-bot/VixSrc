import SwiftUI

/// Player for the Anime tab. Same layout and styling as `PlayerSheet`, with
/// anime servers, a Sub / Dub quality picker and the site's episode list.
struct AnimePlayerSheet: View {
    @Bindable var viewModel: AnimeViewModel
    @Environment(\.glassFidelity) private var fidelity

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 20) {
                    playerFrame
                    if let next = viewModel.nextEpisode {
                        NextEpisodeButton(label: next.title.isEmpty || next.title == "Episode \(next.number)"
                                          ? "Episode \(next.number)" : "Episode \(next.number) · \(next.title)") {
                            viewModel.chooseEpisode(next, action: "Playing the next episode")
                        }
                    }
                    if viewModel.store.animeServers.count > 1 {
                        ServerSelector(
                            names: viewModel.store.animeServers.map(\.name),
                            selectedIndex: viewModel.currentServerIndex,
                            onSelect: { viewModel.switchServer(to: $0) }
                        )
                    }
                    if DeviceLink.shared.routesPlayback {
                        RemoteOptionsView()
                    } else {
                        qualitySelector
                    }
                    actionRow
                    if let item = viewModel.selected {
                        TitleSettingsCard(item: item) { viewModel.titleContext() }
                    }
                    if let item = viewModel.selected {
                        Text(item.description)
                            .font(.subheadline)
                            .foregroundStyle(.secondary)
                            .lineLimit(4)
                    }
                    metaLine
                    episodeSection
                }
                .padding(20)
            }
            .background(VixTheme.background.ignoresSafeArea())
            .navigationTitle(viewModel.selected?.title ?? "")
            .navigationBarTitleDisplayMode(.inline)
            .toolbarBackground(.hidden, for: .navigationBar)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    HStack(spacing: 8) {
                        PlaybackTargetMenu { viewModel.replayOnCurrentTarget() }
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
        .overlay(alignment: .bottom) {
            if let toast = viewModel.toastMessage {
                ToastView(message: toast)
                    .padding(.bottom, 24)
                    .transition(.move(edge: .bottom).combined(with: .opacity))
            }
        }
        .animation(.easeOut(duration: 0.25), value: viewModel.toastMessage)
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
        // Swipe-down minimizes or closes (AnimeView's onDismiss does the same; first wins).
        .onDisappear { viewModel.playerSheetDisappeared() }
        .onChange(of: DeviceLink.shared.remote) { _, state in
            guard DeviceLink.shared.routesPlayback, DeviceLink.shared.shouldFollowRemote, let state else { return }
            viewModel.followRemote(state)
        }
        .preferredColorScheme(.dark)
    }

    // MARK: - Player

    /// Nothing to play, or the episode wouldn't play: the error, not held to 16:9 so its buttons always fit.
    private var showsPlaybackError: Bool {
        !DeviceLink.shared.routesPlayback && viewModel.currentNativeVideoURL == nil && !viewModel.playerManager.wantsFullscreen
            && viewModel.playbackErrorReport != nil
    }

    @ViewBuilder
    private var playerFrame: some View {
        if showsPlaybackError, let report = viewModel.playbackErrorReport {
            ZStack {
                Color.clear.aspectRatio(16.0 / 9.0, contentMode: .fit)
                ErrorStateView(report: report, retry: { viewModel.retry() })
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

    private var playerArea: some View {
        ZStack {
            if DeviceLink.shared.routesPlayback {
                RemotePlayerView(poster: viewModel.selected?.posterURL) { viewModel.replayOnCurrentTarget() }
            } else if viewModel.currentNativeVideoURL != nil || viewModel.playerManager.wantsFullscreen {
                NativeVideoPlayerView(
                    playerManager: viewModel.playerManager,
                    onPlaybackFailure: { viewModel.rejectCurrentSource() },
                    options: playerOptions
                )
            } else if !viewModel.isLoadingDetails, let report = viewModel.detailsErrorReport {
                // The episode list says what went wrong and how to fix it; the picture area just names it.
                Color.black
                VStack(spacing: 8) {
                    Image(systemName: "exclamationmark.triangle")
                        .font(.title2)
                        .foregroundStyle(VixTheme.secondaryText)
                        .accessibilityHidden(true)
                    Text(report.title)
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(VixTheme.primaryText)
                        .multilineTextAlignment(.center)
                }
                .padding(.horizontal, 24)
            } else {
                Color.black
                VStack(spacing: 10) {
                    ProgressView().tint(.white)
                    if let status = viewModel.statusMessage {
                        Text(status)
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(VixTheme.secondaryText)
                            .multilineTextAlignment(.center)
                            .padding(.horizontal, 24)
                    }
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
        options.sources = viewModel.nativeSources.enumerated().map {
            PlayerOptions.Choice(id: String($0.offset), index: $0.offset, title: $0.element.quality ?? SourceMenu.shownName($0.element.name),
                                 section: $0.element.audio == "Dub" ? "Dubbed" : "Subtitled")
        }
        options.selectedSource = viewModel.selectedNativeSourceIndex
        options.onSelectSource = { viewModel.switchSource(to: $0) }
        options.servers = viewModel.store.animeServers.map(\.name)
        options.selectedServer = viewModel.currentServerIndex
        options.onSelectServer = { viewModel.switchServer(to: $0) }
        options.isAnime = true
        if let next = viewModel.nextEpisode {
            options.nextEpisodeLabel = "E\(next.number)"
            options.onNextEpisode = { viewModel.chooseEpisode(next, action: "Playing the next episode") }
        }
        return options
    }

    // MARK: - Quality (Sub / Dub)

    /// "1080p · Sub", or the stream's name when it has no quality ("Stream 1").
    private var selectedQualityTitle: String {
        let sources = viewModel.nativeSources
        guard sources.indices.contains(viewModel.selectedNativeSourceIndex) else { return "Choose" }
        let source = sources[viewModel.selectedNativeSourceIndex]
        guard let quality = source.quality else { return SourceMenu.shownName(source.name) }
        return [quality, source.audio].compactMap { $0 }.joined(separator: " · ")
    }

    @ViewBuilder private var qualitySelector: some View {
        if !viewModel.nativeSources.isEmpty {
            HStack {
                Label("Quality", systemImage: "slider.horizontal.3")
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(.secondary)
                Spacer()
                Menu {
                    // Grouped by audio so the viewer can hop between e.g.
                    // 1080p Sub and 1080p Dub.
                    ForEach(["Sub", "Dub"], id: \.self) { audio in
                        let entries = Array(viewModel.nativeSources.enumerated()).filter { $0.element.audio == audio }
                        if !entries.isEmpty {
                            Section(audio == "Sub" ? "Subtitled" : "Dubbed") {
                                ForEach(entries, id: \.offset) { index, source in
                                    Button {
                                        viewModel.switchSource(to: index)
                                    } label: {
                                        if index == viewModel.selectedNativeSourceIndex {
                                            Label(source.quality ?? SourceMenu.shownName(source.name), systemImage: "checkmark")
                                        } else {
                                            Text(source.quality ?? SourceMenu.shownName(source.name))
                                        }
                                    }
                                }
                            }
                        }
                    }
                } label: {
                    Label(selectedQualityTitle, systemImage: "chevron.up.chevron.down")
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(VixTheme.primaryText)
                        .frame(minHeight: 44)
                        .contentShape(Rectangle())
                }
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 4)
            .background(Color.white.opacity(0.06), in: RoundedRectangle(cornerRadius: VixTheme.Radius.medium, style: .continuous))
        }
    }

    // MARK: - Actions + meta

    /// Reload and Favourites, and a full-width Download under them (the episode's stream is saved).
    private var actionRow: some View {
        VStack(spacing: 10) {
            reloadAndSave
            if viewModel.canSaveStream || viewModel.offlineID.flatMap({ OfflineStore.shared.download($0) }) != nil {
                StreamDownloadButton(id: viewModel.offlineID, enabled: viewModel.canSaveStream) { viewModel.saveStream() }
            }
        }
    }

    private var reloadAndSave: some View {
        let isFav = viewModel.selected.map(viewModel.store.isFavorite) == true
        return HStack(spacing: 10) {
            Button { viewModel.reload() } label: {
                Label("Reload", systemImage: "arrow.counterclockwise")
            }
            .buttonStyle(CapsuleGlassButtonStyle(fidelity: fidelity))

            Button { viewModel.toggleFavoriteOnSelected() } label: {
                Label(isFav ? "In Favourites" : "Add to Favourites", systemImage: isFav ? "heart.fill" : "heart")
                    .lineLimit(1)
                    .minimumScaleFactor(0.85)
            }
            .buttonStyle(CapsuleGlassButtonStyle(isActive: isFav, fidelity: fidelity))
            .accessibilityAddTraits(isFav ? .isSelected : [])
            .sensoryFeedback(.selection, trigger: isFav)
        }
    }

    /// "Anime · TV · 24 episodes · Sub 24 · Dub 12".
    @ViewBuilder private var metaLine: some View {
        if let details = viewModel.details {
            let count = details.episodes.count
            let parts: [String?] = [
                "Anime",
                details.show.kind.isEmpty ? nil : details.show.kind,
                count == 1 ? "1 episode" : "\(count) episodes",
                details.show.subCount.flatMap { $0 > 0 ? "Sub \($0)" : nil },
                details.show.dubCount.flatMap { $0 > 0 ? "Dub \($0)" : nil }
            ]
            Text(parts.compactMap { $0 }.joined(separator: " · "))
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(VixTheme.secondaryText)
        }
    }

    // MARK: - Episodes

    private var episodeSection: some View {
        VStack(alignment: .leading, spacing: 16) {
            Text("Episodes")
                .font(.title3.weight(.bold))

            HStack(spacing: 8) {
                Image(systemName: "magnifyingglass").foregroundStyle(.secondary)
                TextField("Find an Episode", text: $viewModel.episodeQuery)
                    .font(.subheadline)
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 11)
            .background(Color.white.opacity(0.08), in: RoundedRectangle(cornerRadius: VixTheme.Radius.medium, style: .continuous))

            if viewModel.isLoadingDetails {
                HStack { Spacer(); ProgressView("Loading episodes…").tint(.white); Spacer() }
                    .padding(.vertical, 20)
            } else if let report = viewModel.detailsErrorReport {
                HStack {
                    Spacer(minLength: 0)
                    // Not on this server: trying again finds nothing new, so only another server helps.
                    if viewModel.detailsErrorMessage?.range(of: "find this title on", options: .caseInsensitive) != nil {
                        ErrorStateView(report: report)
                    } else {
                        ErrorStateView(report: report, retry: { viewModel.retry() })
                    }
                    Spacer(minLength: 0)
                }
            } else if viewModel.filteredEpisodes.isEmpty {
                if viewModel.episodeQuery.trimmingCharacters(in: .whitespaces).isEmpty {
                    ContentUnavailableView("No Episodes Yet", systemImage: "tv")
                } else {
                    ContentUnavailableView.search(text: viewModel.episodeQuery)
                }
            } else {
                LazyVStack(spacing: 10) {
                    ForEach(viewModel.filteredEpisodes) { episode in
                        AnimeEpisodeRow(
                            episode: episode,
                            isActive: viewModel.selectedEpisode?.number == episode.number,
                            progress: viewModel.selected.flatMap {
                                viewModel.store.progress(for: "tv:\($0.tmdbId):1:\(episode.intNumber)")?.progress
                            }
                        ) {
                            viewModel.chooseEpisode(episode)
                        }
                    }
                }
            }
        }
    }
}

private struct AnimeEpisodeRow: View {
    let episode: AnimeKaiClient.EpisodeInfo
    let isActive: Bool
    let progress: Double?
    let onTap: () -> Void

    var body: some View {
        Button(action: onTap) {
            HStack(spacing: 14) {
                Text(episode.number)
                    .font(.headline.monospacedDigit())
                    .foregroundStyle(isActive ? .black : .primary)
                    .frame(width: 52, height: 52)
                    .background(isActive ? Color.black.opacity(0.08) : Color.white.opacity(0.1),
                                in: RoundedRectangle(cornerRadius: VixTheme.Radius.small, style: .continuous))

                VStack(alignment: .leading, spacing: 5) {
                    Text(episode.title)
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(isActive ? .black : .primary)
                        .lineLimit(1)
                    HStack(spacing: 6) {
                        if episode.hasSub { tag("Sub") }
                        if episode.hasDub { tag("Dub") }
                    }
                    if let progress, progress > 0 {
                        ProgressOverlay(progress: progress, tint: isActive ? .black : VixTheme.primaryText)
                            .frame(height: 3)
                            .clipShape(Capsule())
                    }
                }
                Spacer(minLength: 0)
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 12)
            .background(isActive ? Color.white : Color.white.opacity(0.07),
                        in: RoundedRectangle(cornerRadius: VixTheme.Radius.large, style: .continuous))
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Episode \(episode.number), \(episode.title)")
        .accessibilityAddTraits(isActive ? .isSelected : [])
    }

    private func tag(_ text: String) -> some View {
        Text(text)
            .font(.caption2.weight(.bold))
            .foregroundStyle(isActive ? Color.black.opacity(0.6) : .secondary)
            .padding(.horizontal, 7)
            .padding(.vertical, 2)
            .background(isActive ? Color.black.opacity(0.08) : Color.white.opacity(0.1),
                        in: RoundedRectangle(cornerRadius: 4, style: .continuous))
    }
}
