import Foundation

/// Plays Torrentio's Real-Debrid files through AVPlayer instead of mpv, by
/// repackaging them on the phone (see `RemuxSession`). One file for playback
/// and one for the segment recorder can be open at once.
final class RemuxService: @unchecked Sendable {
    static let shared = RemuxService()

    /// Settings › Torrentio › Torrentio player. Off by default while the Apple-player path is new.
    static let enabledKey = "vela_torrentio_avplayer"
    static var enabled: Bool { UserDefaults.standard.bool(forKey: enabledKey) }

    /// What a session is for. Opening one replaces the previous session of the same kind only, so opening
    /// the recorder doesn't stop the episode that's playing.
    enum Role: Sendable {
        case playback
        case recorder
        /// Reads a stretch of the file for segment search while another player plays it.
        case scanner
    }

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
        /// HEVC files: the sound-only stream for the sound reader (segment detection, auto captions,
        /// the recorder). Nil when the playlist itself can be read (H.264, MPEG-TS).
        let soundPlaylist: URL?
    }

    private let lock = NSLock()
    private var sessions: [String: (session: RemuxSession, role: Role)] = [:]
    private var playheadSeconds = 0.0

    /// Opens `url` and returns the local playlist for AVPlayer. Throws when the
    /// file can't be played this way; callers then use mpv (or another server).
    ///
    /// `cacheKey` / `release`: the episode and file, so the resume cache can keep this session's segments.
    /// `attachTo`: a session restored from the resume cache that is already playing; `url` is given to it instead of
    /// opening a new session, and this throws when the file isn't the one the saved segments came from.
    func open(url: URL, preferredLanguages: [String], startPosition: Double = 0, role: Role = .playback,
              cacheKey: String? = nil, release: String = "", attachTo restoredID: String? = nil) async throws -> Opened {
        let port = try await LocalHLSServer.shared.start()
        if role == .playback { notePlayhead(startPosition) }
        if let restoredID, role == .playback, let existing = session(id: restoredID) {
            try await existing.attachFile(url: url)
            guard let opened = makeOpened(existing, port: port) else { throw RemuxError.open("bad local address") }
            RemuxLog.shared.add("ready (saved segments, file attached): \(existing.plan.segments.count) segments")
            return opened
        }
        let session = try await RemuxSession.open(url: url, preferredLanguages: preferredLanguages, startPosition: startPosition,
                                                   scanOnly: role == .scanner, cacheKey: role == .playback ? cacheKey : nil,
                                                   release: release)
        for stale in replaceSessions(role, with: session) { stale.close() }
        guard let opened = makeOpened(session, port: port) else {
            close(session.id)
            throw RemuxError.open("bad local address")
        }
        RemuxLog.shared.add("ready\(role == .recorder ? " for the recorder" : role == .scanner ? " for segment search" : ""): \(session.plan.segments.count) segments, \(opened.subtitles.count) subtitle tracks")
        return opened
    }

    /// Resume cache: a session made from the segments saved for `key`, playable at once, before the file has been
    /// looked up. The file is given later through `open(…, attachTo:)`. Nil when nothing usable is saved.
    func openRestored(key: String, preferredLanguages: [String], startPosition: Double) -> (opened: Opened, release: String)? {
        let port = LocalHLSServer.shared.port
        guard port != 0, let saved = RemuxResumeCache.load(key: key, position: startPosition) else { return nil }
        let session = RemuxSession.restored(saved, key: key, preferredLanguages: preferredLanguages, startPosition: startPosition)
        notePlayhead(startPosition)
        for stale in replaceSessions(.playback, with: session) { stale.close() }
        guard let opened = makeOpened(session, port: UInt16(port)) else {
            close(session.id)
            return nil
        }
        RemuxLog.shared.add("resume cache: file segments restored (\(saved.segments.count) of \(saved.plan.segments.count)), playing before the file is opened")
        return (opened, saved.snapshot.release)
    }

    private func makeOpened(_ session: RemuxSession, port: UInt16) -> Opened? {
        let base = "http://127.0.0.1:\(port)/\(LocalHLSServer.shared.secret)/\(session.id)"
        guard let playlist = URL(string: "\(base)/index.m3u8") else { return nil }
        let subtitles = session.plan.subtitles.compactMap { track in
            URL(string: "\(base)/sub\(track.ordinal).vtt").map { Opened.Subtitle(label: track.label, url: $0) }
        }
        let sound = session.plan.hasSoundStream ? URL(string: "\(base)/audio.m3u8") : nil
        return Opened(id: session.id, playlist: playlist, plan: session.plan, subtitles: subtitles, soundPlaylist: sound)
    }

    /// Makes `session` the only one of its kind and returns the ones it replaced. (Locking has to stay out of async code.)
    private func replaceSessions(_ role: Role, with session: RemuxSession) -> [RemuxSession] {
        lock.lock()
        defer { lock.unlock() }
        let old = sessions.values.filter { $0.role == role }.map { $0.session }
        for stale in old { sessions[stale.id] = nil }
        sessions[session.id] = (session, role)
        return old
    }

    func session(id: String) -> RemuxSession? {
        lock.lock()
        defer { lock.unlock() }
        return sessions[id]?.session
    }

    /// Bytes the session has read from the network so far, or nil when it is closed.
    func downloadedBytes(_ id: String) -> Int64? {
        session(id: id)?.downloadedBytes
    }

    // MARK: Resume cache

    /// Where the viewer is in the playing file (the player reports it as it plays).
    func notePlayhead(_ seconds: Double) {
        lock.lock()
        playheadSeconds = seconds
        lock.unlock()
    }

    private var playhead: Double {
        lock.lock()
        defer { lock.unlock() }
        return playheadSeconds
    }

    /// Keeps what the playing session has made, in case the app is closed from here.
    func checkpoint() {
        lock.lock()
        let playing = sessions.values.filter { $0.role == .playback }.map { $0.session }
        lock.unlock()
        for session in playing { saveForResume(session) }
    }

    private func saveForResume(_ session: RemuxSession) {
        guard ResumeCacheSetting.enabled, let key = session.cacheKey, let snapshot = session.cacheSnapshot() else { return }
        RemuxResumeCache.save(key: key, release: session.cacheRelease, plan: snapshot.plan, position: playhead,
                              ready: snapshot.ready, sound: snapshot.sound, initData: snapshot.initData)
    }

    func close(_ id: String) {
        lock.lock()
        let entry = sessions.removeValue(forKey: id)
        lock.unlock()
        if let entry {
            if entry.role == .playback { saveForResume(entry.session) }
            entry.session.close()
            RemuxLog.shared.add(entry.role == .recorder ? "recorder closed" : entry.role == .scanner ? "segment search closed" : "closed")
        }
    }
}
