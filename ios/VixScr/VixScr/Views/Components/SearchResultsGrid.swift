import SwiftUI

/// Search results as a grid that fills the width, the same layout as Favourites.
struct SearchResultsGrid: View {
    let items: [MediaItem]
    let store: AppStore
    let onSelect: (MediaItem) -> Void

    private var columns: [GridItem] {
        [GridItem(.adaptive(minimum: 140, maximum: 220), spacing: 14)]
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            Text("Search Results")
                .font(.title3.weight(.bold))
                .foregroundStyle(VixTheme.primaryText)
                .accessibilityAddTraits(.isHeader)
                .padding(.horizontal, 20)

            LazyVGrid(columns: columns, spacing: 14) {
                ForEach(items) { item in
                    // The card takes the column's width, so two or more columns fill the screen evenly.
                    GeometryReader { geometry in
                        PosterCard(
                            item: item,
                            isFavorite: store.isFavorite(item),
                            compact: false,
                            watchProgress: store.progress(for: item),
                            widthOverride: geometry.size.width,
                            canRemoveFromHistory: store.recents.contains { $0.id == item.id } || store.progress(for: item) != nil,
                            onTap: { onSelect(item) },
                            onToggleFavorite: { store.toggleFavorite(item) },
                            onRemoveFromHistory: { store.removeFromHistory(item) }
                        )
                    }
                    // The aspect ratio gives the GeometryReader its height.
                    .aspectRatio(2.0 / 3.0, contentMode: .fit)
                }
            }
            .padding(.horizontal, 20)
        }
    }
}
