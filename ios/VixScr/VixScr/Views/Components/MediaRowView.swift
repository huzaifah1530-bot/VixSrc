import SwiftUI

/// A titled horizontal row of posters.
struct MediaRowView: View {
    let row: MediaRow
    let store: AppStore
    let onSelect: (MediaItem) -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            // The row's title says what it is; its subtitle isn't shown (as on desktop).
            Text(row.title)
                .font(.title3.weight(.bold))
                .foregroundStyle(VixTheme.primaryText)
                .accessibilityAddTraits(.isHeader)
                .padding(.horizontal, 20)

            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 14) {
                    ForEach(row.items) { item in
                        PosterCard(
                            item: item,
                            isFavorite: store.isFavorite(item),
                            compact: store.cardSize == .compact,
                            watchProgress: store.progress(for: item),
                            canRemoveFromHistory: store.recents.contains { $0.id == item.id } || store.progress(for: item) != nil,
                            onTap: { onSelect(item) },
                            onToggleFavorite: { store.toggleFavorite(item) },
                            onRemoveFromHistory: { store.removeFromHistory(item) }
                        )
                    }
                }
                .padding(.horizontal, 20)
                // Room for the cards' shadows, which the scroll view would otherwise cut off.
                .padding(.vertical, 8)
            }
        }
    }
}
