import SwiftUI

/// The Anime tab: Home's layout (hero, continue watching, shelves, search)
/// fed entirely by the anime site's own catalogue instead of TMDB.
struct AnimeView: View {
    @Environment(AppStore.self) private var store
    @Environment(TabRouter.self) private var router
    @Bindable var viewModel: AnimeViewModel
    @State private var searchText = ""
    @State private var isSearchActive = false
    @State private var showSearchOverlay = false

    var body: some View {
        NavigationStack {
            content
                .background(VixTheme.background.ignoresSafeArea())
                .navigationTitle("Anime")
                .navigationBarTitleDisplayMode(.large)
        }
        // Always shown, the same as Home.
        .searchable(text: $searchText, isPresented: $isSearchActive,
                    placement: .navigationBarDrawer(displayMode: .always), prompt: "Search anime")
        .onChange(of: searchText) { _, newValue in
            viewModel.debounceSearch(newValue)
            let shouldShow = isSearchActive && newValue.trimmingCharacters(in: .whitespaces).isEmpty
            if shouldShow != showSearchOverlay {
                withAnimation(.easeInOut(duration: 0.22)) { showSearchOverlay = shouldShow }
            }
        }
        .onChange(of: isSearchActive) { _, active in
            let shouldShow = active && searchText.trimmingCharacters(in: .whitespaces).isEmpty
            withAnimation(.easeInOut(duration: 0.22)) { showSearchOverlay = shouldShow }
        }
        // Only put the keyboard away; see HomeView.
        .onSubmit(of: .search) { UIApplication.shared.dismissKeyboard() }
        .task {
            if !viewModel.homeLoaded { await viewModel.loadHome() }
        }
        // Reload if the catalogue server changes in Settings.
        .onChange(of: store.animeServers.first?.base) { _, _ in
            Task { await viewModel.loadHome() }
        }
        .onReceive(NotificationCenter.default.publisher(for: .velaPartyOpen)) { notification in
            guard let media = notification.object as? PartyMedia, media.kind == "anime" else { return }
            guard store.animeEnabled else { PartySession.shared.show("Turn on Anime in Settings to join this watch party"); return }
            router.selection = .anime
            PartySession.shared.attach(viewModel)
            Task { await viewModel.loadPartyMedia(media) }
        }
        .onReceive(NotificationCenter.default.publisher(for: .velaClearAnimeSearch)) { _ in
            withAnimation(.easeInOut(duration: 0.22)) {
                searchText = ""
                isSearchActive = false
                showSearchOverlay = false
            }
            viewModel.debounceSearch("")
        }
        // Swipe-down shrinks a playing video into the mini player; it only
        // closes when there's nothing to keep playing (no-op if already handled).
        .sheet(isPresented: $viewModel.isPlayerPresented, onDismiss: { viewModel.playerSheetDisappeared() }) {
            AnimePlayerSheet(viewModel: viewModel)
        }
    }

    private var isSearching: Bool { !searchText.trimmingCharacters(in: .whitespaces).isEmpty }

    private var content: some View {
        ZStack {
            feed
            if showSearchOverlay {
                searchHistoryOverlay.transition(.opacity)
            }
        }
        .overlay(alignment: .bottom) {
            if let toast = viewModel.toastMessage {
                ToastView(message: toast)
                    .padding(.bottom, 24)
                    .transition(.move(edge: .bottom).combined(with: .opacity))
            }
        }
    }

    private var feed: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 0) {
                if !isSearching, let hero = viewModel.hero {
                    HeroView(
                        item: hero,
                        hasCredential: true,
                        onPlay: { if let hero = viewModel.hero { viewModel.open(hero) } },
                        onSetup: {},
                        onToggleFavorite: { viewModel.toggleFavoriteOnHero() },
                        isFavorite: store.isFavorite(hero)
                    )
                }
                if !isSearching {
                    if let last = store.animeRecents.first, last.id != viewModel.hero?.id {
                        LastWatchedCard(
                            item: last,
                            isFavorite: store.isFavorite(last),
                            watchProgress: store.progress(for: last),
                            onContinue: { viewModel.open(last) },
                            onFavorite: { store.toggleFavorite(last) }
                        )
                        .padding(.horizontal, 16)
                        .padding(.top, 12)
                        .transition(.opacity.combined(with: .scale(scale: 0.96, anchor: .top)))
                    }
                }

                LazyVStack(alignment: .leading, spacing: 22) {
                    rows
                }
                .padding(.top, 20)
            }
            .padding(.bottom, 40)
            .padding(.top, 12)
            .animation(.spring(response: 0.5, dampingFraction: 0.82),
                       value: (viewModel.hero?.id ?? "") + (store.animeRecents.first?.id ?? ""))
        }
        // The banner's poster, blurred, tints the page; it stays put while the rows scroll over it.
        .background {
            AmbientWash(item: isSearching ? nil : viewModel.hero, isEnabled: !store.ultraPerformanceMode)
                .ignoresSafeArea()
        }
        .refreshable { await viewModel.loadHome() }
    }

    @ViewBuilder
    private var rows: some View {
        if store.animeServers.isEmpty {
            status(systemImage: "server.rack", title: "No anime servers",
                   message: "Add an anime server in Settings to browse anime.",
                   actionTitle: "Open Settings") { router.selection = .settings }
        } else if viewModel.isLoadingHome && viewModel.displayedRows.isEmpty {
            HStack {
                Spacer()
                ProgressView("Loading…").tint(VixTheme.primaryText).padding(.top, 60)
                Spacer()
            }
        } else if let report = viewModel.homeErrorReport, viewModel.displayedRows.isEmpty {
            ErrorStateView(report: report, retry: { Task { await viewModel.loadHome() } }) {
                Button("Open Settings") { router.selection = .settings }
            }
            .frame(maxWidth: .infinity)
            .padding(.top, 40)
        } else if isSearching && viewModel.searchItems.isEmpty {
            if viewModel.isSearching {
                HStack { Spacer(); ProgressView().tint(VixTheme.primaryText).padding(.top, 60); Spacer() }
            } else {
                status(systemImage: "magnifyingglass", title: "No results for \u{201c}\(searchText)\u{201d}",
                       message: "Try the English or the Japanese title.", actionTitle: nil, action: nil)
            }
        } else {
            ForEach(viewModel.displayedRows) { row in
                if row.title == "Search results" {
                    SearchResultsGrid(items: row.items, store: store) { viewModel.open($0) }
                } else if row.title == "Continue watching" {
                    ContinueWatchingRowView(title: row.title, subtitle: row.subtitle, sourceItems: row.items, store: store) {
                        viewModel.open($0)
                    }
                } else {
                    MediaRowView(row: row, store: store) { viewModel.open($0) }
                }
            }
        }
    }

    private var searchHistoryOverlay: some View {
        Group {
            if store.animeSearchHistory.isEmpty {
                VStack(spacing: 10) {
                    Image(systemName: "magnifyingglass")
                        .font(.largeTitle)
                        .foregroundStyle(VixTheme.tertiaryText)
                        .accessibilityHidden(true)
                    Text("Search anime")
                        .font(.title3.weight(.semibold))
                        .foregroundStyle(VixTheme.primaryText)
                    Text("Find any series or film by its English or Japanese title.")
                        .font(.subheadline)
                        .foregroundStyle(VixTheme.secondaryText)
                        .multilineTextAlignment(.center)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .padding(40)
            } else {
                List {
                    Section {
                        ForEach(store.animeSearchHistory, id: \.self) { query in
                            Button {
                                searchText = query
                            } label: {
                                Label(query, systemImage: "clock.arrow.circlepath")
                                    .foregroundStyle(.primary)
                            }
                            .swipeActions(edge: .trailing, allowsFullSwipe: true) {
                                Button(role: .destructive) {
                                    store.animeSearchHistory.removeAll { $0 == query }
                                } label: {
                                    Label("Delete", systemImage: "trash")
                                }
                            }
                        }
                    } header: {
                        HStack {
                            Text("Recent Searches")
                            Spacer()
                            Button("Clear All") { store.animeSearchHistory = [] }
                                .font(.footnote.weight(.semibold))
                                .foregroundStyle(VixTheme.primaryText)
                                .textCase(nil)
                        }
                    }
                }
                .listStyle(.insetGrouped)
                .scrollContentBackground(.hidden)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(Color.black.ignoresSafeArea())
    }

    /// An empty state: an SF Symbol, what's going on, one sentence of what to do, and at most one button.
    private func status(systemImage: String, title: String, message: String,
                        actionTitle: String?, action: (() -> Void)?) -> some View {
        VStack(spacing: 12) {
            Image(systemName: systemImage)
                .font(.title)
                .foregroundStyle(VixTheme.secondaryText)
                .accessibilityHidden(true)
            Text(title)
                .font(.headline)
                .foregroundStyle(VixTheme.primaryText)
            Text(message)
                .font(.subheadline)
                .foregroundStyle(VixTheme.secondaryText)
            if let actionTitle, let action {
                Button(actionTitle, action: action)
                    .buttonStyle(.borderedProminent)
                    .tint(.white)
                    .foregroundStyle(.black)
                    .padding(.top, 6)
            }
        }
        .frame(maxWidth: .infinity)
        .multilineTextAlignment(.center)
        .padding(28)
        .padding(.horizontal, 20)
        .padding(.top, 40)
        .accessibilityElement(children: .contain)
    }
}
