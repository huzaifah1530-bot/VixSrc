import Foundation

/// Plays Torrentio's Real-Debrid files through AVPlayer instead of mpv, by
/// repackaging them on the phone (see `RemuxSession`). One file at a time.
final class RemuxService: @unchecked Sendable {
    static let shared = RemuxService()

    /// Settings › Servers › Torrentio player. Off by default while the Apple-player path is new.
    static let enabledKey = "vela_torrentio_avplayer"
    static var enabled: Bool { UserDefaults.standard.bool(forKey: enabledKey) }

    struct Opened: Sendable {
        struct Subtitle: Sendable {
            let label: String
            let url: URL
        }
        let id: String
        let playlist: URL
        let plan: RemuxPlan
        /// The file's own text subtitle tracks, served as WebVTT as their lines are read.
        let subtitles: [Subtitle]
    }

    private let lock = NSLock()
    private var sessions: [String: RemuxSession] = [:]

    /// Opens `url` and returns the local playlist for AVPlayer. Throws when the
    /// file can't be played this way; callers then use mpv.
    func open(url: URL, preferredLanguages: [String], startPosition: Double = 0) async throws -> Opened {
        let port = try await LocalHLSServer.shared.start()
        let session = try await RemuxSession.open(url: url, preferredLanguages: preferredLanguages, startPosition: startPosition)
        // One playback at a time.
        for stale in replaceSessions(with: session) { stale.close() }
        let base = "http://127.0.0.1:\(port)/\(LocalHLSServer.shared.secret)/\(session.id)"
        guard let playlist = URL(string: "\(base)/index.m3u8") else {
            session.close()
            throw RemuxError.open("bad local address")
        }
        let subtitles = session.plan.subtitles.compactMap { track in
            URL(string: "\(base)/sub\(track.ordinal).vtt").map { Opened.Subtitle(label: track.label, url: $0) }
        }
        RemuxLog.shared.add("ready: \(session.plan.segments.count) segments, \(subtitles.count) subtitle tracks")
        return Opened(id: session.id, playlist: playlist, plan: session.plan, subtitles: subtitles)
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
