import Foundation

/// What Real-Debrid can't say about a download: which title it's for. Real-Debrid lists the torrent itself (its
/// name, progress, speed); this is kept by the torrent's hash, on this iPhone and through Vela Cloud (`SyncEngine`),
/// so every device shows the same title, poster and season.
struct DownloadInfo: Codable, Equatable, Sendable {
    /// "movie" or "tv".
    var type: String
    var tmdbId: String
    var title: String
    /// TMDB poster path ("/abc.jpg"), or "".
    var poster: String
    var season: Int?
    var episodes: [Int]
    /// The chosen file's description ("1080p · WEB-DL · H.264 · 3.6 GB"), shown until Real-Debrid lists the torrent.
    var name: String

    var posterURL: URL? { TMDBImage.url(path: poster.isEmpty ? nil : poster, size: .w500) }

    /// "Season 2 · 10 episodes", "Season 2 · Episode 3", or nil for a movie.
    var detail: String? {
        guard type == "tv", let season else { return nil }
        if episodes.count == 1, let only = episodes.first { return "Season \(season) · Episode \(only)" }
        if episodes.count > 1 { return "Season \(season) · \(episodes.count) episodes" }
        return "Season \(season)"
    }
}

/// Downloads started through Vela, by torrent hash (lower case). Stored in UserDefaults, which `SyncEngine`
/// watches, so a change here is synced without anything else to call.
enum DownloadLibrary {
    private static let storageKey = "vela_downloads"
    /// Same cap as the desktop (MAX_DOWNLOADS).
    private static let maxEntries = 500

    private struct Stored: Codable {
        var entries: [String: DownloadInfo] = [:]
        /// Oldest first, so the list can be trimmed.
        var order: [String] = []
    }

    private static func stored() -> Stored {
        guard let data = UserDefaults.standard.data(forKey: storageKey),
              let value = try? JSONDecoder().decode(Stored.self, from: data) else { return Stored() }
        return value
    }

    private static func write(_ value: Stored) {
        if let data = try? JSONEncoder().encode(value) { UserDefaults.standard.set(data, forKey: storageKey) }
    }

    static func all() -> [String: DownloadInfo] { stored().entries }

    /// Adds or updates one download. A torrent asked for again (another episode from the same season pack) keeps
    /// the episodes it already had.
    static func save(_ info: DownloadInfo, hash: String) {
        var value = stored()
        var merged = info
        if let old = value.entries[hash], old.type == info.type, old.tmdbId == info.tmdbId, old.season == info.season {
            merged.episodes = Array(Set(old.episodes + info.episodes)).sorted()
        }
        value.entries[hash] = merged
        value.order.removeAll { $0 == hash }
        value.order.append(hash)
        while value.order.count > maxEntries { value.entries[value.order.removeFirst()] = nil }
        write(value)
    }

    static func remove(_ hash: String) {
        var value = stored()
        guard value.entries[hash] != nil else { return }
        value.entries[hash] = nil
        value.order.removeAll { $0 == hash }
        write(value)
    }

    /// Replaces them all (from sync), oldest first.
    static func replaceAll(_ list: [(String, DownloadInfo)]) {
        var value = Stored()
        for (hash, info) in list.suffix(maxEntries) {
            value.entries[hash] = info
            value.order.removeAll { $0 == hash }
            value.order.append(hash)
        }
        guard value.entries != stored().entries else { return }
        write(value)
    }
}

/// Adds torrents to Real-Debrid and picks the files to fetch.
enum DownloadStarter {
    /// One torrent to add: its hash, the files wanted from it (by name), and what to remember about it.
    struct Item: Sendable {
        let hash: String
        let filenames: [String]
        let info: DownloadInfo
    }

    private static let videoExtensions: Set<String> = ["mkv", "mp4", "m4v", "avi", "webm", "mov", "ts", "wmv"]

    /// Adds each torrent (or reuses it when it's already in the account), starts its files and remembers it.
    /// Torrents Real-Debrid blocks are skipped and returned, and the rest carry on; any other failure stops there
    /// (the ones before it have started and are remembered).
    @discardableResult
    static func start(_ items: [Item], token: String) async throws -> (started: Set<String>, blocked: Set<String>) {
        let existing = (try? await RealDebrid.torrents(token: token)) ?? []
        var started = Set<String>(), blocked = Set<String>()
        for item in items {
            do {
                if let torrent = existing.first(where: { $0.hash == item.hash && !$0.isFailed }) {
                    // Already there (played before, or asked for twice): only a torrent still waiting needs its files.
                    if torrent.status == "waiting_files_selection" {
                        try await chooseFiles(id: torrent.id, wanted: item.filenames, token: token)
                    }
                } else {
                    let id = try await RealDebrid.addMagnet(hash: item.hash, token: token)
                    try await chooseFiles(id: id, wanted: item.filenames, token: token)
                }
            } catch is RealDebrid.Blocked {
                blocked.insert(item.hash)
                continue
            }
            DownloadLibrary.save(item.info, hash: item.hash)
            started.insert(item.hash)
        }
        return (started, blocked)
    }

    /// Waits (up to 30 s) for Real-Debrid to read the torrent, then starts the wanted files.
    private static func chooseFiles(id: String, wanted: [String], token: String) async throws {
        for _ in 0..<30 {
            let (status, files) = try await RealDebrid.torrentFiles(id: id, token: token)
            if status == "waiting_files_selection", !files.isEmpty {
                try await RealDebrid.selectFiles(id: id, files: pick(files, wanted: wanted), token: token)
                return
            }
            // Files already chosen (Real-Debrid did it itself, or it's cached): nothing to do.
            if ["queued", "downloading", "downloaded", "compressing", "uploading"].contains(status) { return }
            if ["error", "virus", "dead", "magnet_error"].contains(status) {
                throw UserFacingError("Real-Debrid couldn’t read this torrent (\(status)).")
            }
            try await Task.sleep(for: .seconds(1))
        }
        throw UserFacingError("Real-Debrid is still reading this torrent. Check Downloads in a minute.")
    }

    /// The wanted files by name; else every video file (no samples); else everything.
    static func pick(_ files: [RealDebrid.TorrentFile], wanted: [String]) -> String {
        let names = Set(wanted.map { $0.lowercased() })
        let named = files.filter { names.contains(($0.path as NSString).lastPathComponent.lowercased()) }
        if !named.isEmpty { return named.map { String($0.id) }.joined(separator: ",") }
        let videos = files.filter { file in
            let path = file.path.lowercased()
            return videoExtensions.contains((path as NSString).pathExtension) && file.bytes >= 30_000_000 && !path.contains("sample")
        }
        if !videos.isEmpty { return videos.map { String($0.id) }.joined(separator: ",") }
        return "all"
    }
}

/// Words for a torrent's state and progress, for the Downloads page.
enum DownloadText {
    static func status(_ torrent: RealDebrid.Torrent) -> String {
        switch torrent.status {
        case "magnet_conversion": return "Reading the torrent…"
        case "waiting_files_selection": return "Waiting for files to be chosen"
        case "queued": return "Queued on Real-Debrid"
        case "downloading": return "Downloading"
        case "compressing", "uploading": return "Finishing up…"
        case "downloaded": return "Ready to play"
        case "dead": return "Failed: nobody is sharing it"
        case "virus": return "Failed: Real-Debrid flagged it"
        case "error", "magnet_error": return "Failed"
        default: return torrent.status.capitalized
        }
    }

    /// "45 % · 3.2 MB/s · 12 min left · 24 seeders" (the parts that are known).
    static func progressLine(_ torrent: RealDebrid.Torrent) -> String {
        var parts = ["\(Int(torrent.progress.rounded(.down))) %"]
        if let speed = torrent.speed, speed > 0 {
            parts.append(speed >= 1_048_576 ? String(format: "%.1f MB/s", speed / 1_048_576) : String(format: "%.0f KB/s", speed / 1024))
            let remaining = Double(torrent.bytes) * max(0, 1 - torrent.progress / 100)
            if let left = timeLeft(remaining / speed) { parts.append("\(left) left") }
        }
        if let seeders = torrent.seeders { parts.append(seeders == 1 ? "1 seeder" : "\(seeders) seeders") }
        return parts.joined(separator: " · ")
    }

    static func timeLeft(_ seconds: Double) -> String? {
        guard seconds.isFinite, seconds > 0 else { return nil }
        let formatter = DateComponentsFormatter()
        formatter.unitsStyle = .abbreviated
        formatter.allowedUnits = seconds >= 3600 ? [.hour, .minute] : seconds >= 60 ? [.minute] : [.second]
        formatter.maximumUnitCount = 2
        return formatter.string(from: seconds)
    }

    /// For a file on the Download page: "Ready", "24 seeders", "No seeders".
    static func availability(_ source: Torrentio.Source) -> (text: String, good: Bool) {
        if source.cached { return ("On Real-Debrid", true) }
        guard let seeders = source.seeders else { return ("Seeders unknown", true) }
        if seeders == 0 { return ("No seeders", false) }
        return (seeders == 1 ? "1 seeder" : "\(seeders) seeders", seeders >= 3)
    }
}
