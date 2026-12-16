import Foundation

/// Plays Torrentio's Real-Debrid files through AVPlayer instead of mpv, by
/// repackaging them on the phone (see `RemuxSession`). One file at a time.
final class RemuxService: @unchecked Sendable {
    static let shared = RemuxService()

    /// Settings › Servers › Torrentio player. Off by default while the Apple-player path is new.
    static let enabledKey = "vela_torrentio_avplayer"
    static var enabled: Bool { UserDefaults.standard.bool(forKey: enabledKey) }

    struct Opened: Sendable {
        let id: String
        let playlist: URL
        let plan: RemuxPlan
    }

    private let lock = NSLock()
    private var sessions: [String: RemuxSession] = [:]

    /// Opens `url` and returns the local playlist for AVPlayer. Throws when the
    /// file can't be played this way; callers then use mpv.
    func open(url: URL, preferredLanguages: [String]) async throws -> Opened {
        let port = try await LocalHLSServer.shared.start()
        let session = try await RemuxSession.open(url: url, preferredLanguages: preferredLanguages)
        // One playback at a time.
        for stale in replaceSessions(with: session) { stale.close() }
        guard let playlist = URL(string: "http://127.0.0.1:\(port)/\(LocalHLSServer.shared.secret)/\(session.id)/index.m3u8") else {
            session.close()
            throw RemuxError.open("bad local address")
        }
        RemuxLog.shared.add("ready: \(session.plan.segments.count) segments")
        return Opened(id: session.id, playlist: playlist, plan: session.plan)
    }

    /// Makes `session` the only one and returns the ones it replaced. (Locking has to stay out of async code.)
    private func replaceSessions(with session: RemuxSession) -> [RemuxSession] {
        lock.lock()
        defer { lock.unlock() }
        let old = Array(sessions.values)
        sessions = [session.id: session]
        return old
    }

    func session(id: String) -> RemuxSession? {
        lock.lock()
        defer { lock.unlock() }
        return sessions[id]
    }

    func close(_ id: String) {
        lock.lock()
        let session = sessions.removeValue(forKey: id)
        lock.unlock()
        if let session {
            session.close()
            RemuxLog.shared.add("closed")
        }
    }
}
