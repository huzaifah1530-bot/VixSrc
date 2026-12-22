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

/// What this phone's connection has been measured to deliver, kept apart for each network type and for the tunnel and
/// a direct Real-Debrid link (a tunnel can't be faster than the home upload behind it). The source list uses it to
/// pick the recommended file; until a measurement exists it assumes a typical figure for the network type
/// (`SourceRating.defaultMbps`). Stays on this phone.
///
/// A measurement is a short test download of the file that is playing (`probe`), started a few seconds after
/// playback begins. The player's own buffer can't say: while a video plays, the player only tops up what was watched,
/// so how fast the buffer grows is the file's own bitrate, whatever the connection could do.
enum Bandwidth {
    typealias Route = StreamRoute
    /// What the source list needs to know about the connection, at one moment.
    struct Snapshot: Equatable, Sendable {
        var kind: ConnectionKind
        var route: Route
        /// What a test download measured on this network and route, or nil.
        var measured: Double?
        /// Mbps of file bitrate (busy scenes included) this connection can carry.
        var usable: Double
        /// The biggest average bitrate that is recommended: `usable` with room for busy scenes, and no more than data is worth spending on.
        var budget: Double
        /// The screen can show HDR properly.
        var hdrDisplay: Bool
    }
    private struct Entry: Codable {
        var mbps: Double
        var at: Double
    }
    /// The first version stored what the player's buffer grew by, which is not the connection's speed.
    private static let storageKey = "vela_bandwidth_v2"
    /// A measurement this old no longer says much about the connection.
    private static let maxAge: Double = 30 * 24 * 3600
    /// How soon a network and route are measured again.
    private static let remeasureAfter: Double = 10 * 60
    /// How much of a new measurement goes into the running figure.
    private static let weight = 0.5
    /// Measurements outside this range are noise (a stalled read, a cached chunk).
    private static let minMbps = 0.3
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
    /// Seconds since this network and route were measured, or nil if never (or long ago).
    private static func ageOf(_ kind: ConnectionKind, _ route: Route) -> Double? {
        lock.lock()
        defer { lock.unlock() }
        guard let entry = load()[key(kind, route)] else { return nil }
        let age = Date().timeIntervalSince1970 - entry.at
        return age < maxAge ? age : nil
    }
    /// One measurement of the connection, on the network and route it was taken on.
    static func record(mbps: Double, kind: ConnectionKind, route: Route) {
        guard mbps.isFinite, mbps >= minMbps, mbps <= SourceRating.maxMeasuredMbps else { return }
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
    /// Whether the screen can show HDR properly (an HDR-capable display reports room above standard white).
    @MainActor static var hdrDisplay: Bool {
        UIScreen.main.potentialEDRHeadroom > 1
    }
    @MainActor static func snapshot() -> Snapshot {
        let kind = ConnectionMonitor.shared.kind
        let route = route
        let measured = measured(kind, route)
        let usable = SourceRating.usableMbps(kind, measured: measured, route: route)
        return Snapshot(kind: kind, route: route, measured: measured, usable: usable,
                        budget: SourceRating.budget(kind, usable: usable), hdrDisplay: hdrDisplay)
    }
    // MARK: Test download
    /// Measures the connection with a test download of `url` unless this network and route were measured in the last
    /// ten minutes, and keeps the result. Quiet on any failure.
    static func measureIfStale(url: URL, headers: [String: String]) async {
        let kind = ConnectionMonitor.shared.kind
        let route = route
        if let age = ageOf(kind, route), age < remeasureAfter { return }
        guard let mbps = await probe(url: url, headers: headers) else { return }
        // The phone may have changed network while it downloaded.
        guard ConnectionMonitor.shared.kind == kind, Bandwidth.route == route else { return }
        record(mbps: mbps, kind: kind, route: route)
    }
    private static let probeOffset: Int64 = 20_000_000
    private static let probeBytes: Int64 = 8_000_000
    /// Downloads about 8 MB from the middle of the file and returns the speed it sustained, in Mbps (nil if too little arrived).
    static func probe(url: URL, headers: [String: String]) async -> Double? {
        if let mbps = await download(url: url, headers: headers, offset: probeOffset) { return mbps }
        // A file shorter than the offset: try from the start.
        return await download(url: url, headers: headers, offset: 0)
    }
    private static func download(url: URL, headers: [String: String], offset: Int64) async -> Double? {
        var request = URLRequest(url: url)
        request.cachePolicy = .reloadIgnoringLocalCacheData
        request.timeoutInterval = 8
        for (name, value) in headers { request.setValue(value, forHTTPHeaderField: name) }
        request.setValue("bytes=\(offset)-\(offset + probeBytes - 1)", forHTTPHeaderField: "Range")
        if RealDebrid.isTunnel { request.setValue(DeviceInfo.header(), forHTTPHeaderField: "X-Vela-Device") }
        let collector = ProbeCollector(limit: Double(probeBytes))
        let configuration = URLSessionConfiguration.ephemeral
        configuration.urlCache = nil
        configuration.timeoutIntervalForRequest = 8
        let session = URLSession(configuration: configuration, delegate: collector, delegateQueue: nil)
        defer { session.invalidateAndCancel() }
        let task = session.dataTask(with: request)
        // Seven seconds of reading at most: a slow connection still shows how slow it is.
        let timer = DispatchWorkItem { task.cancel() }
        DispatchQueue.global().asyncAfter(deadline: .now() + 7, execute: timer)
        defer { timer.cancel() }
        return await withTaskCancellationHandler {
            await withCheckedContinuation { (continuation: CheckedContinuation<Double?, Never>) in
                collector.onFinish = { continuation.resume(returning: $0) }
                task.resume()
            }
        } onCancel: {
            task.cancel()
        }
    }
    /// Receives the test download, noting how many bytes had arrived at each point in time.
    private final class ProbeCollector: NSObject, URLSessionDataDelegate, @unchecked Sendable {
        private let lock = NSLock()
        private let limit: Double
        private let started = DispatchTime.now().uptimeNanoseconds
        private var samples: [SourceRating.ThroughputSample] = []
        private var total = 0.0
        private var okStatus = false
        private var finished = false
        var onFinish: (@Sendable (Double?) -> Void)?
        init(limit: Double) { self.limit = limit }
        func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse,
                        completionHandler: @escaping @Sendable (URLSession.ResponseDisposition) -> Void) {
            let status = (response as? HTTPURLResponse)?.statusCode ?? 0
            let ok = status == 200 || status == 206
            lock.lock()
            okStatus = ok
            lock.unlock()
            completionHandler(ok ? .allow : .cancel)
        }
        func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
            let ms = Double(DispatchTime.now().uptimeNanoseconds - started) / 1_000_000
            lock.lock()
            total += Double(data.count)
            samples.append(SourceRating.ThroughputSample(ms: ms, bytes: total))
            let done = total >= limit
            lock.unlock()
            if done { dataTask.cancel() }
        }
        func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
            lock.lock()
            guard !finished else { lock.unlock(); return }
            finished = true
            // A cancelled task still delivered what arrived before it was cut off; that counts.
            let result = okStatus ? SourceRating.sustainedMbps(samples) : nil
            lock.unlock()
            onFinish?(result)
        }
    }
}