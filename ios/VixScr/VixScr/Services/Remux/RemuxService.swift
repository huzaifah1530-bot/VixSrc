import Foundation

/// Plays Torrentio's Real-Debrid files through AVPlayer instead of mpv, by
/// repackaging them on the phone (see `RemuxSession`). One file for playback
/// and one for the segment recorder can be open at once.
final class RemuxService: @unchecked Sendable {
    static let shared = RemuxService()

    /// Settings › Torrentio › Torrentio player. On by default (still marked experimental). Someone who turned it off
    /// has `false` stored and keeps it off; `bool(forKey:)` alone would read a missing value as off.
    static let enabledKey = "vela_torrentio_avplayer"
    static let enabledByDefault = true
    static var enabled: Bool { UserDefaults.standard.object(forKey: enabledKey) as? Bool ?? enabledByDefault }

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

    /// Opens `url` and returns the local playlist for AVPlayer. Throws when the
    /// file can't be played this way; callers then use mpv (or another server).
    func open(url: URL, preferredLanguages: [String], startPosition: Double = 0, role: Role = .playback) async throws -> Opened {
        let port = try await LocalHLSServer.shared.start()
        let session = try await RemuxSession.open(url: url, preferredLanguages: preferredLanguages, startPosition: startPosition,
                                                   scanOnly: role == .scanner)
        for stale in replaceSessions(role, with: session) { stale.close() }
        let base = "http://127.0.0.1:\(port)/\(LocalHLSServer.shared.secret)/\(session.id)"
        guard let playlist = URL(string: "\(base)/index.m3u8") else {
            close(session.id)
            throw RemuxError.open("bad local address")
        }
        let subtitles = session.plan.subtitles.compactMap { track in
            URL(string: "\(base)/sub\(track.ordinal).vtt").map { Opened.Subtitle(label: track.label, url: $0) }
        }
        RemuxLog.shared.add("ready\(role == .recorder ? " for the recorder" : role == .scanner ? " for segment search" : ""): \(session.plan.segments.count) segments, \(subtitles.count) subtitle tracks")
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

    /// Resume cache: how far (seconds) the playing file has been made ahead of `t`, or nil when nothing is playing.
    func playbackMadeUntil(_ t: Double) -> Double? {
        lock.lock()
        let playing = sessions.values.first { $0.role == .playback }?.session
        lock.unlock()
        return playing?.madeUntil(t)
    }

    /// How many seconds ahead the stream being played can be read without its converter dropping unread segments.
    func playbackAffordableSeconds() -> Double? {
        lock.lock()
        let playing = sessions.values.first { $0.role == .playback }?.session
        lock.unlock()
        return playing?.affordableSeconds()
    }

    /// The viewer seeked to `seconds` in the stream being played (not the recorder's or the scanner's).
    func noteSeek(_ seconds: Double) {
        lock.lock()
        let playing = sessions.values.first { $0.role == .playback }?.session
        lock.unlock()
        playing?.noteSeek(to: seconds)
    }

    func close(_ id: String) {
        lock.lock()
        let entry = sessions.removeValue(forKey: id)
        lock.unlock()
        if let entry {
            entry.session.close()
            RemuxLog.shared.add(entry.role == .recorder ? "recorder closed" : entry.role == .scanner ? "segment search closed" : "closed")
        }
    }
}
