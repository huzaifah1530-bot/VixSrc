import SwiftUI

/// Season picker + episode search + episode list.
struct EpisodeHub: View {
    @Bindable var viewModel: CatalogViewModel

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            // Header row: "Episodes" title + season picker
            HStack {
                Text("Episodes")
                    .font(.title3.weight(.bold))
                    .foregroundStyle(.primary)
                Spacer()
                if let details = viewModel.tvDetails,
                   let selectedSeason = viewModel.selectedSeason {
                    Menu {
                        ForEach(details.usableSeasons) { season in
                            Button {
                                Task { await viewModel.selectSeason(season.seasonNumber) }
                            } label: {
                                if season.seasonNumber == selectedSeason.seasonNumber {
                                    Label("Season \(season.seasonNumber)", systemImage: "checkmark")
                                } else {
                                    Text("Season \(season.seasonNumber)")
                                }
                            }
                        }
                    } label: {
                        Label("Season \(selectedSeason.seasonNumber)", systemImage: "chevron.up.chevron.down")
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(VixTheme.primaryText)
                            .frame(minHeight: 44)
                            .contentShape(Rectangle())
                    }
                }
            }

            // Episode search field
            HStack(spacing: 8) {
                Image(systemName: "magnifyingglass").foregroundStyle(.secondary)
                TextField("Find an Episode", text: $viewModel.episodeQuery)
                    .font(.subheadline)
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 11)
            .background(Color.white.opacity(0.08),
                        in: RoundedRectangle(cornerRadius: VixTheme.Radius.medium, style: .continuous))

            // Episode list
            if viewModel.isLoadingEpisodes {
                HStack { Spacer(); ProgressView("Loading episodes…").tint(.white); Spacer() }
                    .padding(.vertical, 20)
            } else if let report = viewModel.episodeErrorReport {
                HStack {
                    Spacer(minLength: 0)
                    ErrorStateView(report: report, retry: { retryEpisodes() })
                    Spacer(minLength: 0)
                }
            } else if viewModel.filteredEpisodes.isEmpty {
                if viewModel.episodeQuery.trimmingCharacters(in: .whitespaces).isEmpty {
                    ContentUnavailableView("No Episodes Yet", systemImage: "tv")
                } else {
                    ContentUnavailableView.search(text: viewModel.episodeQuery)
                }
            } else {
                VStack(spacing: 10) {
                    ForEach(viewModel.filteredEpisodes) { episode in
                        EpisodeRow(
                            episode: episode,
                            isActive: viewModel.selectedEpisode?.episodeNumber == episode.episodeNumber,
                            timeLeft: timeLeft(for: episode)
                        ) {
                            Task { await viewModel.selectEpisode(episode) }
                        }
                    }
                }
            }
        }
    }

    /// Loads the season again, or the whole show when even its seasons didn't arrive.
    private func retryEpisodes() {
        if let season = viewModel.selectedSeason, viewModel.tvDetails != nil {
            Task { await viewModel.selectSeason(season.seasonNumber, preferredEpisode: viewModel.selectedEpisode?.episodeNumber,
                                                leaveAction: nil) }
        } else if let item = viewModel.selected {
            Task { await viewModel.open(item, askAboutDownload: false) }
        }
    }

    /// "12m left" for an episode watched partway, from its saved position.
    private func timeLeft(for episode: Episode) -> String? {
        guard let item = viewModel.selected, let season = episode.seasonNumber ?? viewModel.selectedSeason?.seasonNumber,
              let watched = viewModel.store.progress(for: "tv:\(item.tmdbId):\(season):\(episode.episodeNumber)"),
              watched.position > 0, watched.duration > 0, watched.progress < 0.95 else { return nil }
        return EpisodeRow.minutesText(max(1, Int(((watched.duration - watched.position) / 60).rounded()))) + " left"
    }
}

// MARK: - Episode row

private struct EpisodeRow: View {
    let episode: Episode
    let isActive: Bool
    /// "12m left" when the episode was watched partway; otherwise its runtime is shown.
    var timeLeft: String?
    let onTap: () -> Void

    /// Minutes as "1h 20m", "1h" or "45m".
    static func minutesText(_ minutes: Int) -> String {
        let m = max(0, minutes)
        if m < 60 { return "\(m)m" }
        return m % 60 == 0 ? "\(m / 60)h" : "\(m / 60)h \(m % 60)m"
    }

    private var durationText: String? {
        if let timeLeft { return timeLeft }
        guard let runtime = episode.runtime, runtime > 0 else { return nil }
        return Self.minutesText(runtime)
    }

    var body: some View {
        Button(action: onTap) {
            HStack(spacing: 14) {
                // Thumbnail — wider, no clipping
                stillImage

                // Text — episode number + runtime on one line, title large, no description
                VStack(alignment: .leading, spacing: 5) {
                    HStack(alignment: .firstTextBaseline) {
                        Text("Episode \(episode.episodeNumber)")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(isActive ? Color.black.opacity(0.55) : .secondary)
                        Spacer()
                        if let durationText {
                            Text(durationText)
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(isActive ? Color.black.opacity(0.55) : .secondary)
                        }
                    }

                    Text(episode.name ?? "Episode \(episode.episodeNumber)")
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(isActive ? .black : .primary)
                        .lineLimit(1)

                    // One line only — no one reads the full synopsis in a list
                    if let overview = episode.overview, !overview.isEmpty {
                        Text(overview)
                            .font(.caption)
                            .foregroundStyle(isActive ? Color.black.opacity(0.55) : .secondary)
                            .lineLimit(1)
                    }
                }
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 12)
            .background(
                isActive ? Color.white : Color.white.opacity(0.07),
                in: RoundedRectangle(cornerRadius: VixTheme.Radius.large, style: .continuous)
            )
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Episode \(episode.episodeNumber), \(episode.name ?? "")" + (durationText.map { ", \($0)" } ?? ""))
        .accessibilityAddTraits(isActive ? .isSelected : [])
    }

    @ViewBuilder
    private var stillImage: some View {
        RoundedRectangle(cornerRadius: VixTheme.Radius.small, style: .continuous)
            .fill(Color.white.opacity(0.1))
            .frame(width: 108, height: 72)
            .overlay {
                if let url = episode.stillURL {
                    AsyncImage(url: url) { phase in
                        if let image = phase.image {
                            image.resizable()
                                .scaledToFill()
                                .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
                        }
                    }
                } else {
                    Image(systemName: "photo")
                        .foregroundStyle(.tertiary)
                }
            }
            // Clip the container so nothing bleeds outside the rounded rect
            .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
    }
}
