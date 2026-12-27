import SwiftUI

/// A poster in a row or grid: the artwork, the title and one line under it ("Movie · 2024", or on something being
/// watched "S1 · E2 · 45m left"), a heart when it's a favourite, and how much has been watched. It presses down a
/// little and settles back, and stands on the page with a soft shadow (DESIGN.md, Depth and life). No rating badge:
/// cards being watched show progress instead.
struct PosterCard: View {
    let item: MediaItem
    var isFavorite: Bool
    var compact: Bool
    var watchProgress: WatchProgress?
    var widthOverride: CGFloat?
    var onTap: () -> Void
    var onToggleFavorite: (() -> Void)?
    var onRemoveFromHistory: (() -> Void)?
    var canRemoveFromHistory: Bool

    @State private var confirmingRemove = false

    private var width: CGFloat { widthOverride ?? (compact ? 124 : 154) }
    private var cornerRadius: CGFloat { VixTheme.Radius.medium }
    private var shape: RoundedRectangle { RoundedRectangle(cornerRadius: cornerRadius, style: .continuous) }
    private var line: String { CardText.line(item, progress: watchProgress, compact: compact) }

    var body: some View {
        Button(action: onTap) {
            ZStack(alignment: .bottom) {
                // Pin the image to the card; scaledToFill otherwise widens
                // the ZStack and pushes text and badges off-card.
                posterImage
                    .frame(width: width, height: width * 1.5)
                    .clipped()

                // Keeps the title readable on any poster.
                LinearGradient(colors: [.black.opacity(0.9), .black.opacity(0.4), .clear], startPoint: .bottom, endPoint: .top)
                    .frame(height: 110)

                VStack(alignment: .leading, spacing: 2) {
                    Text(item.title)
                        .font(.footnote.weight(.semibold))
                        .lineLimit(2)
                        .foregroundStyle(VixTheme.primaryText)
                    Text(line)
                        .font(.caption2.weight(.medium))
                        .lineLimit(1)
                        .foregroundStyle(VixTheme.secondaryText)
                    if let watchProgress, watchProgress.progress > 0 {
                        ProgressOverlay(progress: watchProgress.progress)
                            .frame(height: 3)
                            .padding(.top, 6)
                    }
                }
                .padding(12)
                .frame(maxWidth: .infinity, alignment: .leading)

                if isFavorite {
                    Image(systemName: "heart.fill")
                        .font(.caption2.weight(.bold))
                        .foregroundStyle(VixTheme.primaryText)
                        .frame(width: 24, height: 24)
                        .background(VixTheme.scrim, in: Circle())
                        .padding(8)
                        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topTrailing)
                        .accessibilityHidden(true)
                }
            }
            .frame(width: width, height: width * 1.5)
            .clipShape(shape)
            .overlay { shape.strokeBorder(VixTheme.ring, lineWidth: 1) }
            // The shadow is cast by a plain shape behind the card, which is much cheaper than shadowing the artwork.
            .background { shape.fill(VixTheme.surfaceRaised).vixShadow(.small) }
            .contentShape(shape)
        }
        .buttonStyle(CardPressStyle())
        .accessibilityLabel(Text(accessibilityText))
        .contextMenu {
            Button(action: onTap) {
                Label(item.resumeSeason != nil || watchProgress != nil ? "Resume" : "Play", systemImage: "play.fill")
            }
            if let onToggleFavorite {
                Button(action: onToggleFavorite) {
                    Label(isFavorite ? "Remove from Favourites" : "Add to Favourites",
                          systemImage: isFavorite ? "heart.slash" : "heart")
                }
            }
            if canRemoveFromHistory, onRemoveFromHistory != nil {
                Button(role: .destructive) {
                    confirmingRemove = true
                } label: {
                    Label("Remove from Continue Watching", systemImage: "clock.arrow.circlepath")
                }
            }
        }
        .confirmationDialog("Remove from Continue Watching?", isPresented: $confirmingRemove, titleVisibility: .visible) {
            Button("Remove from Continue Watching", role: .destructive) { onRemoveFromHistory?() }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text("Vela forgets where you stopped in \u{201c}\(item.title)\u{201d}.")
        }
    }

    init(item: MediaItem, isFavorite: Bool, compact: Bool, watchProgress: WatchProgress? = nil, widthOverride: CGFloat? = nil, canRemoveFromHistory: Bool = false, onTap: @escaping () -> Void, onToggleFavorite: (() -> Void)? = nil, onRemoveFromHistory: (() -> Void)? = nil) {
        self.item = item
        self.isFavorite = isFavorite
        self.compact = compact
        self.watchProgress = watchProgress
        self.widthOverride = widthOverride
        self.onTap = onTap
        self.onToggleFavorite = onToggleFavorite
        self.onRemoveFromHistory = onRemoveFromHistory
        self.canRemoveFromHistory = canRemoveFromHistory
    }

    private var accessibilityText: String {
        var parts = [item.title, line]
        if isFavorite { parts.append("Favourite") }
        if let watchProgress, watchProgress.progress > 0 {
            parts.append("\(Int((watchProgress.progress * 100).rounded()))% watched")
        }
        return parts.joined(separator: ", ")
    }

    @ViewBuilder
    private var posterImage: some View {
        if let url = item.posterURL {
            AsyncImage(url: url, transaction: Transaction(animation: .easeOut(duration: VixTheme.Motion.slow))) { phase in
                if let image = phase.image {
                    image.resizable().scaledToFill().transition(.opacity)
                } else {
                    placeholder
                }
            }
        } else {
            placeholder
        }
    }

    private var placeholder: some View {
        Rectangle()
            .fill(VixTheme.surfaceRaised)
            .overlay(
                Image(systemName: "photo")
                    .font(.title3)
                    .foregroundStyle(VixTheme.tertiaryText)
            )
    }
}
