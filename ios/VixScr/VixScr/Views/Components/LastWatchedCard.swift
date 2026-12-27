import SwiftUI

/// A compact "Continue watching" card just below the banner: the most recently watched title with its poster,
/// where the viewer stopped, and a one-tap resume. It sits on the page's ambient wash as a veil (DESIGN.md, Depth
/// and life), with a lit top edge and a soft shadow.
struct LastWatchedCard: View {
    let item: MediaItem
    let isFavorite: Bool
    let watchProgress: WatchProgress?
    var onContinue: () -> Void
    var onFavorite: () -> Void

    @Environment(\.glassFidelity) private var fidelity

    private var shape: RoundedRectangle {
        RoundedRectangle(cornerRadius: VixTheme.Radius.large, style: .continuous)
    }

    private var detail: String { CardText.line(item, progress: watchProgress) }

    var body: some View {
        Button(action: onContinue) {
            HStack(spacing: 14) {
                posterThumb

                VStack(alignment: .leading, spacing: 3) {
                    Text("Continue watching")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(VixTheme.tertiaryText)

                    Text(item.title)
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(VixTheme.primaryText)
                        .lineLimit(1)

                    Text(detail)
                        .font(.caption.weight(.medium))
                        .foregroundStyle(VixTheme.secondaryText)
                        .lineLimit(1)

                    if let watchProgress, watchProgress.progress > 0 {
                        ProgressOverlay(progress: watchProgress.progress)
                            .frame(height: 3)
                            .padding(.top, 5)
                    }
                }

                Spacer(minLength: 0)

                Image(systemName: "play.fill")
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(VixTheme.primaryText.opacity(0.8))
                    .frame(width: 44, height: 44)
                    .accessibilityHidden(true)
            }
            .padding(.leading, 12)
            .padding(.trailing, 6)
            .padding(.vertical, 12)
            .frame(maxWidth: .infinity)
            .background { cardBackground }
            .contentShape(shape)
        }
        .buttonStyle(CardPressStyle())
        .accessibilityLabel(Text("Continue watching \(item.title), \(detail)"))
    }

    // MARK: - Poster thumbnail

    private var posterThumb: some View {
        RoundedRectangle(cornerRadius: VixTheme.Radius.small, style: .continuous)
            .fill(VixTheme.surfaceRaised)
            .frame(width: 52, height: 78)
            .overlay {
                if let url = item.posterURL {
                    AsyncImage(url: url, transaction: Transaction(animation: .easeOut(duration: VixTheme.Motion.slow))) { phase in
                        if let image = phase.image {
                            image.resizable().scaledToFill().transition(.opacity)
                        }
                    }
                } else {
                    Image(systemName: "photo")
                        .foregroundStyle(VixTheme.tertiaryText)
                }
            }
            .clipShape(RoundedRectangle(cornerRadius: VixTheme.Radius.small, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: VixTheme.Radius.small, style: .continuous)
                    .strokeBorder(VixTheme.ring, lineWidth: 1)
            )
            .accessibilityHidden(true)
    }

    // MARK: - Background

    /// A veil over the wash (the wash is already blurred, so no glass is needed); solid in Ultra performance mode.
    private var cardBackground: some View {
        shape
            .fill(fidelity == .opaque ? VixTheme.surface : VixTheme.surfaceVeil)
            .vixEdge(cornerRadius: VixTheme.Radius.large)
            .vixShadow(.small)
    }
}

// MARK: - Reusable press style

/// Kept for existing callers: the same press as `CardPressStyle` (down to 97%, settling back with a spring).
struct SpringPressButtonStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        CardPressBody(configuration: configuration)
    }
}
