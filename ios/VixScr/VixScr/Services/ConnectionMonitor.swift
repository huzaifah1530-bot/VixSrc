import Foundation
import Network
import UIKit

/// Which kind of network the phone is on right now: Wi-Fi, mobile data (a personal hotspot counts), or Low Data Mode.
/// Started with the app; until the first report it assumes mobile data, the cautious answer.
final class ConnectionMonitor: @unchecked Sendable {
    static let shared = ConnectionMonitor()

    private let monitor = NWPathMonitor()
    private let queue = DispatchQueue(label: "vela.connection.monitor")
    private let lock = NSLock()
    private var latest: ConnectionKind = .cellular
    private var online = true
    private var started = false
    /// Posted when the phone gets or loses a connection.
    static let changed = Notification.Name("vela.connectionChanged")

    func start() {
        lock.lock()
        let already = started
        started = true
        lock.unlock()
        guard !already else { return }
        monitor.pathUpdateHandler = { [weak self] path in
            let kind: ConnectionKind = path.isConstrained ? .lowData
                : (path.isExpensive || path.usesInterfaceType(.cellular)) ? .cellular : .wifi
            let satisfied = path.status == .satisfied
            self?.lock.lock()
            self?.latest = kind
            let was = self?.online
            self?.online = satisfied
            self?.lock.unlock()
            if was != satisfied { NotificationCenter.default.post(name: ConnectionMonitor.changed, object: nil) }
        }
        monitor.start(queue: queue)
    }

    var kind: ConnectionKind {
        start()
        lock.lock()
        defer { lock.unlock() }
        return latest
    }

    /// Whether there is any connection at all (`kind` says what sort it would be).
    var isOnline: Bool {
        start()
        lock.lock()
        defer { lock.unlock() }
        return online
    }
}

/// What the source list needs to know about the connection right now. Nothing is measured: the recommendation and the
/// speed ratings follow the kind of network (about 10 Mbps on Wi-Fi, 2 on mobile data; see `SourceRating`).
struct StreamConnection: Equatable, Sendable {
    var kind: ConnectionKind
    /// The screen can show HDR properly (an HDR-capable display reports room above standard white).
    var hdrDisplay: Bool
    @MainActor static func current() -> StreamConnection {
        StreamConnection(kind: ConnectionMonitor.shared.kind, hdrDisplay: UIScreen.main.potentialEDRHeadroom > 1)
    }
}