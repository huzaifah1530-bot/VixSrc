import SwiftUI

/// App entry point. Mirrors `main.js` app lifecycle concerns that are
/// relevant on iOS:
///   - `createWindow()` / `loadFile('index.html')`      -> RootView
///   - `loading.html` shown briefly before the real UI    -> LaunchView
///   - `vela://<id>` deep link / second-instance handoff -> onOpenURL
///     below, which is the iOS equivalent of Electron's custom protocol
///     registration (`app.setAsDefaultProtocolClient`) combined with
///     `open-url` / `second-instance`.
///
/// Auto-update via GitHub raw files (main.js's UPDATE_MANIFEST_URL /
/// UPDATE_EXE_BASE_URL flow, which swaps the running portable .exe) has no
/// iOS equivalent — the App Store (or TestFlight) owns app updates on iOS,
/// so that mechanism is intentionally NOT ported.
@main
struct VelaApp: App {
    /// Supplies the orientation mask the player narrows to rotate on command.
    @UIApplicationDelegateAdaptor(VelaAppDelegate.self) private var appDelegate
    @State private var store: AppStore
    @State private var animeViewModel: AnimeViewModel
    @State private var router = TabRouter()

    init() {
        let store = AppStore()
        // The source list's recommended file depends on the network type, so start watching it now.
        ConnectionMonitor.shared.start()
        // Downloads carry on (and reconnect to the ones iOS kept running in the background).
        OfflineStore.shared.start()
        // Resume cache: what nobody has watched for three days goes. (The local server it plays through starts when
        // the app becomes active.)
        Task.detached(priority: .utility) { ResumeCacheService.shared.purge() }
        DeviceLink.shared.attach(store: store)
        _store = State(initialValue: store)
        _animeViewModel = State(initialValue: AnimeViewModel(store: store))
    }
    /// True only on cold start — the very first time this process renders.
    /// Set to false after the fade completes and never set back to true,
    /// so returning from background (warm resume from RAM) shows nothing.
    @State private var isLaunching = !VelaApp.hasLaunchedThisProcess

    /// Process-lifetime flag. False on cold start (first access), true
    /// for every subsequent scene activation within the same process.
    private static var hasLaunchedThisProcess: Bool = {
        // This runs once when the type is first accessed — i.e. at cold
        // start. We flip it to true immediately so any subsequent read
        // (background → foreground) sees true and skips the splash.
        let already = _hasLaunched
        _hasLaunched = true
        return already
    }()
    private static var _hasLaunched = false

    var body: some Scene {
        WindowGroup {
            ZStack {
                RootView()
                    .environment(store)
                    .environment(animeViewModel)
                    .environment(router)

                if isLaunching {
                    LaunchView()
                }
            }
            // Drive the launch fade entirely from the view tree.
            // withAnimation() inside a .task on an App struct is not
            // reliable — SwiftUI does not guarantee animated @State
            // propagation from App-level tasks into child views.
            // .animation(value:) on the ZStack is the correct pattern:
            // when isLaunching flips to false, SwiftUI evaluates the ZStack
            // body inside that animation context, LaunchView is removed, and
            // its implicit .opacity transition fires cleanly.
            .animation(.easeOut(duration: 0.5), value: isLaunching)
            // Propagates Performance / Ultra Performance mode to every glass
            // surface, the iOS analogue of toggling `body.perf-mode` /
            // `body.ultra-perf-mode` in index.html.
            .vixGlassFidelity(
                performanceMode: store.performanceMode,
                ultraPerformanceMode: store.ultraPerformanceMode
            )
            .task {
                // What a Vela Tunnel is told about this device (see DeviceInfo): read once the app is on screen.
                await MainActor.run { DeviceInfo.prepare() }
            }
            .task {
                guard isLaunching else { return }
                // Wait for the first render pass to settle before fading out.
                try? await Task.sleep(nanoseconds: 400_000_000)
                // Plain assignment — the ZStack's .animation(value:) above
                // handles the easeOut transition automatically.
                isLaunching = false
            }
            .onOpenURL { url in
                // vela://party/<room>#<key> from a watch party invite.
                if url.host?.lowercased() == "party" {
                    PartySession.shared.join(url.absoluteString)
                    return
                }
                handleDeepLink(url)
            }
        }
    }

    /// Accepts `vela://<id>` or `vela://open/<id>`, matching
    /// `extractTmdbId()` in main.js (`/^vixscr:\/\/(?:open\/)?(\d+)/i`).
    ///
    /// Note the host must be validated as numeric: for `vela://open/1726`
    /// `url.host` is `"open"`, not the id, so taking the host unconditionally
    /// would request `/movie/open` and 404.
    private func handleDeepLink(_ url: URL) {
        guard url.scheme?.lowercased() == "vela" else { return }

        let candidates = [url.host].compactMap { $0 } + url.pathComponents
        guard let id = candidates.first(where: { component in
            !component.isEmpty && component.allSatisfy(\.isNumber)
        }) else { return }

        router.selection = .home
        NotificationCenter.default.post(name: .velaOpenTMDBId, object: id)
    }
}

extension Notification.Name {
    static let velaOpenTMDBId = Notification.Name("vela.openTMDBId")
}

/// Native `TabView` root — Home / Favourites / Settings — instead of a
/// single scrolling screen with a hand-rolled pill nav bar. `TabView` gets
/// the real system tab bar for free: the iOS 26 Liquid Glass floating bar
/// on capable OS/device combinations, and the standard opaque/blurred bar
/// on iOS 17-25, with no extra drawing code from us either way.
struct RootView: View {
    @Environment(TabRouter.self) private var router
    @Environment(AnimeViewModel.self) private var animeViewModel
    @Environment(AppStore.self) private var store
    @Environment(\.glassFidelity) private var glassFidelity
    @Environment(\.scenePhase) private var scenePhase

    var body: some View {
        @Bindable var router = router
        let tabs: some View = Group {
            if #available(iOS 18.0, *) {
                // The `Tab(value:)` initialiser and `.sidebarAdaptable` style are
                // iOS 18+ only (the latter is what lets the bar collapse into a
                // sidebar on iPad and, on iOS 26, adopt the floating glass tab
                // bar treatment). Older OSes fall through to the classic
                // `.tag()`-based TabView below, which has worked since iOS 13.
                TabView(selection: $router.selection) {
                    Tab("Home", systemImage: "house.fill", value: AppTab.home) {
                        HomeView()
                    }
                    if store.animeEnabled {
                        Tab("Anime", systemImage: "play.tv.fill", value: AppTab.anime) {
                            AnimeView(viewModel: animeViewModel)
                        }
                    }
                    Tab("Favourites", systemImage: "heart.fill", value: AppTab.favorites) {
                        FavoritesView()
                    }
                    // Only once something is downloaded (or downloading).
                    if !OfflineStore.shared.items.isEmpty {
                        Tab("Downloads", systemImage: "arrow.down.circle.fill", value: AppTab.downloads) {
                            DownloadsTabView()
                        }
                        // How many are on their way (a tab bar only takes a symbol, so a badge stands in for a ring).
                        .badge(OfflineStore.shared.items.filter(\.isActive).count)
                    }
                    Tab("Settings", systemImage: "gearshape.fill", value: AppTab.settings) {
                        SettingsView()
                    }
                }
                .tabViewStyle(.sidebarAdaptable)
            } else {
                TabView(selection: $router.selection) {
                    HomeView()
                        .tabItem { Label("Home", systemImage: "house.fill") }
                        .tag(AppTab.home)
                    if store.animeEnabled {
                        AnimeView(viewModel: animeViewModel)
                            .tabItem { Label("Anime", systemImage: "play.tv.fill") }
                            .tag(AppTab.anime)
                    }
                    FavoritesView()
                        .tabItem { Label("Favourites", systemImage: "heart.fill") }
                        .tag(AppTab.favorites)
                    if !OfflineStore.shared.items.isEmpty {
                        DownloadsTabView()
                            .tabItem { Label("Downloads", systemImage: "arrow.down.circle.fill") }
                            .badge(OfflineStore.shared.items.filter(\.isActive).count)
                            .tag(AppTab.downloads)
                    }
                    SettingsView()
                        .tabItem { Label("Settings", systemImage: "gearshape.fill") }
                        .tag(AppTab.settings)
                }
            }
        }

        return tabs
            // Apply UIKit appearance overrides so the system nav bar and tab
            // bar chrome respects Performance Mode. SwiftUI's .toolbarBackground
            // only controls the content fill — it cannot remove the floating
            // Liquid Glass shell that iOS 26 draws around NavigationStack chrome.
            // UINavigationBarAppearance.configureWithOpaqueBackground() is the
            // only API that forces the bar back to a flat, opaque surface on
            // iOS 26, same as it does on iOS 17-25.
            .onChange(of: glassFidelity, initial: true) { _, fidelity in
                applyBarAppearance(fidelity: fidelity)
            }
            .onAppear {
                PartySession.shared.animeFallback = animeViewModel
                PartySession.shared.router = router
            }
            // iOS suspends background apps, so the computer link closes when
            // we leave and reconnects when we come back.
            .onChange(of: scenePhase, initial: true) { _, phase in
                switch phase {
                case .active:
                    // The resume cache plays through the local server: start it (iOS can also take it away in the
                    // background, and `start` checks that the running one still answers).
                    if ResumeCacheSetting.enabled { Task { _ = try? await LocalHLSServer.shared.start() } }
                    OfflineStore.shared.appBecameActive()
                    DeviceLink.shared.appBecameActive()
                    PartySession.shared.appBecameActive()
                    // Coming back to the app is when people look for fresh
                    // data, so this sync shows the status pill.
                    CloudAccount.shared.syncNow(visible: true)
                    CloudAccount.shared.startPolling()
                    Task { await CloudAccount.shared.refreshSession() }
                case .background:
                    // Downloads carry on with the app away: iOS is handed a big batch of each.
                    OfflineStore.shared.appEnteredBackground()
                    DeviceLink.shared.appEnteredBackground()
                    CloudAccount.shared.stopPolling()
                default: break
                }
            }
            .deviceLinkPrompts()
            .updatePrompt()
            .partyPrompts(root: true)
            .overlay(alignment: .bottom) { PartyDock() }
            .overlay(alignment: .bottomTrailing) { MiniPlayerOverlay() }
            .overlay(alignment: .top) { PartyPasteBanner() }
            .statusPillHost()
            // Leave the Downloads tab when the last download is deleted.
            .onChange(of: OfflineStore.shared.items.isEmpty) { _, empty in
                if empty, router.selection == .downloads { router.selection = .home }
            }
            // Leave the Anime tab if it is switched off.
            .onChange(of: store.animeEnabled) { _, enabled in
                if !enabled {
                    if router.selection == .anime { router.selection = .home }
                    animeViewModel.closePlayer()
                }
            }
    }

    private func applyBarAppearance(fidelity: GlassFidelity) {
        let navAppearance = UINavigationBarAppearance()
        let tabAppearance = UITabBarAppearance()

        switch fidelity {
        case .full:
            // Let the system decide — on iOS 26 this gives Liquid Glass,
            // on iOS 17-25 it gives the standard blurred bar.
            navAppearance.configureWithDefaultBackground()
            tabAppearance.configureWithDefaultBackground()

        case .flat:
            // Opaque dark bar — matches the flat/translucent glass fallback
            // used by every other surface in the app under Performance Mode.
            navAppearance.configureWithOpaqueBackground()
            navAppearance.backgroundColor = UIColor(white: 0.06, alpha: 1)
            navAppearance.shadowColor = UIColor(white: 1, alpha: 0.08)
            navAppearance.titleTextAttributes = [.foregroundColor: UIColor.white]
            navAppearance.largeTitleTextAttributes = [.foregroundColor: UIColor.white]
            tabAppearance.configureWithOpaqueBackground()
            tabAppearance.backgroundColor = UIColor(white: 0.06, alpha: 1)

        case .opaque:
            // Fully opaque black bar — matches Ultra Performance Mode
            // where even gradients and backdrop images are stripped.
            navAppearance.configureWithOpaqueBackground()
            navAppearance.backgroundColor = .black
            navAppearance.shadowColor = UIColor(white: 1, alpha: 0.12)
            navAppearance.titleTextAttributes = [.foregroundColor: UIColor.white]
            navAppearance.largeTitleTextAttributes = [.foregroundColor: UIColor.white]
            tabAppearance.configureWithOpaqueBackground()
            tabAppearance.backgroundColor = .black
        }

        UINavigationBar.appearance().standardAppearance = navAppearance
        UINavigationBar.appearance().scrollEdgeAppearance = navAppearance
        UINavigationBar.appearance().compactAppearance = navAppearance
        UITabBar.appearance().standardAppearance = tabAppearance
        UITabBar.appearance().scrollEdgeAppearance = tabAppearance
    }
}
