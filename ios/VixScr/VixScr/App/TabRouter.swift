import Foundation
import Observation

/// The app's top-level destinations, one per native tab.
enum AppTab: Hashable {
    case home
    case anime
    case favorites
    /// Shown once something is downloaded.
    case downloads
    case settings
}

/// Lets any view request a tab switch without threading a closure through
/// every intermediate view. Tapping the already-active Home tab fires
/// `.velaClearSearch` — the standard Apple "re-tap to return to root" pattern.
@Observable
final class TabRouter {
    @ObservationIgnored private var _selection: AppTab = TabRouter.launchTab

    /// Debug builds only: `-VelaStartTab settings` (a launch argument) opens on that tab, so screenshots of each
    /// tab can be taken from the command line (`xcrun simctl launch … -VelaStartTab anime`).
    private static var launchTab: AppTab {
        #if DEBUG
        switch UserDefaults.standard.string(forKey: "VelaStartTab") {
        case "anime": return .anime
        case "favorites", "favourites": return .favorites
        case "downloads": return .downloads
        case "settings": return .settings
        default: return .home
        }
        #else
        return .home
        #endif
    }

    var selection: AppTab {
        get {
            access(keyPath: \.selection)
            return _selection
        }
        set {
            let old = _selection
            withMutation(keyPath: \.selection) {
                _selection = newValue
            }
            // Re-tapping the active Home tab = clear search / go to root.
            if newValue == .home, old == .home {
                NotificationCenter.default.post(name: .velaClearSearch, object: nil)
            }
            if newValue == .anime, old == .anime {
                NotificationCenter.default.post(name: .velaClearAnimeSearch, object: nil)
            }
        }
    }
}

extension Notification.Name {
    static let velaClearSearch = Notification.Name("vela.clearSearch")
    static let velaClearAnimeSearch = Notification.Name("vela.clearAnimeSearch")
}
