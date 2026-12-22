import Foundation
import Network

/// Which kind of network the phone is on right now: Wi-Fi, mobile data (a personal hotspot counts), or Low Data Mode.
/// Started with the app; until the first report it assumes mobile data, the cautious answer.
final class ConnectionMonitor: @unchecked Sendable {
    static let shared = ConnectionMonitor()

    private let monitor = NWPathMonitor()
    private let queue = DispatchQueue(label: "vela.connection.monitor")
    private let lock = NSLock()
    private var latest: ConnectionKind = .cellular
    private var started = false

    func start() {
        lock.lock()
        let already = started
        started = true
        lock.unlock()
        guard !already else { return }
        monitor.pathUpdateHandler = { [weak self] path in
            let kind: ConnectionKind = path.isConstrained ? .lowData
                : (path.isExpensive || path.usesInterfaceType(.cellular)) ? .cellular : .wifi
            self?.lock.lock()
            self?.latest = kind
            self?.lock.unlock()
        }
        monitor.start(queue: queue)
    }

    var kind: ConnectionKind {
        start()
        lock.lock()
        defer { lock.unlock() }
        return latest
    }
}

/// What this phone's connection has been seen to deliver while a Torrentio file played, kept apart for each network
/// type and for the tunnel and a direct Real-Debrid link (a tunnel can't be faster than the home upload behind it).
/// The source list uses it to pick the recommended file; until something has played it assumes a typical figure for
/// the network type (`SourceRating.defaultMbps`). Stays on this phone.
enum Bandwidth {
    enum Route: String, Sendable { case tunnel, direct }

    /// What the source list needs to know about the connection, at one moment.
    struct Snapshot: Equatable, Sendable {
        var kind: ConnectionKind
        var route: Route
        /// What playback has measured on this network and route, or nil.
        var measured: Double?
        /// Mbps of file bitrate (peak included) this connection can carry.
        var usable: Double
    }

    private struct Entry: Codable {
        var mbps: Double
        var at: Double
    }

    private static let storageKey = "vela_bandwidth"
    /// A measurement this old no longer says much about the connection.
    private static let maxAge: Double = 30 * 24 * 3600
    /// How much of a new sample goes into the running figure.
    private static let weight = 0.3
    /// Samples outside this range are noise (a stalled read, a cached chunk).
    private static let minMbps = 0.3
    private static let maxMbps = 2000.0
    private static let lock = NSLock()

    static var route: Route { RealDebrid.isTunnel ? .tunnel : .direct }

    private static func key(_ kind: ConnectionKind, _ route: Route) -> String { "\(kind.rawValue)|\(route.rawValue)" }

    private static func load() -> [String: Entry] {
        guard let data = UserDefaults.standard.data(forKey: storageKey),
              let value = try? JSONDecoder().decode([String: Entry].self, from: data) else { return [:] }
        return value
    }

    static func measured(_ kind: ConnectionKind, _ route: Route) -> Double? {
        lock.lock()
        defer { lock.unlock() }
        guard let entry = load()[key(kind, route)], Date().timeIntervalSince1970 - entry.at < maxAge else { return nil }
        return entry.mbps
    }

    /// One reading of how fast the file arrived, on the network and route in use now.
    static func record(mbps: Double) {
        guard mbps.isFinite, mbps >= minMbps, mbps <= maxMbps else { return }
        let kind = ConnectionMonitor.shared.kind
        let route = route
        lock.lock()
        defer { lock.unlock() }
        var all = load()
        let now = Date().timeIntervalSince1970
        let k = key(kind, route)
        if let old = all[k], now - old.at < maxAge {
            all[k] = Entry(mbps: old.mbps * (1 - weight) + mbps * weight, at: now)
        } else {
            all[k] = Entry(mbps: mbps, at: now)
        }
        if let data = try? JSONEncoder().encode(all) { UserDefaults.standard.set(data, forKey: storageKey) }
    }

    static func snapshot() -> Snapshot {
        let kind = ConnectionMonitor.shared.kind
        let route = route
        let measured = measured(kind, route)
        return Snapshot(kind: kind, route: route, measured: measured, usable: SourceRating.usableMbps(kind, measured: measured))
    }
}
