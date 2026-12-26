import Foundation
import Observation
import UIKit

// Downloads: movies and episodes saved on the phone so they play with no connection. Only Torrentio files (through a
// Real-Debrid token or a Vela Tunnel) can be downloaded. Mirrors desktop/src/main/offline/downloads.ts.
//
// Each download is a folder in Application Support/Downloads (kept out of iCloud backups) with the video under a plain
// name (FFmpeg's file reader doesn't decode %20), the caption track chosen with it and a picture of the episode; a
// title's poster and backdrop are in a folder of their own. downloads.json lists them all.
//
// The file comes down in 32 MB pieces, one background download task each, so it carries on while the app is away and
// after it is closed. Each piece is added to the end of the partial file when it arrives. A piece asks for a range
// of the file, so a new link (the old one expired) simply serves the next piece. Through a tunnel the link is a
// download link (`?dl=1`): the tunnel checks the password may download, and gives downloads what streams leave.

struct OfflineTitle: Codable, Hashable, Sendable {
    var tmdbId: String
    var type: MediaItem.MediaType
    var title: String
    var overview: String
    var year: String
    var rating: Double?
    var posterPath: String?
    var backdropPath: String?
    var genres: String
    var imdbId: String

    var mediaItem: MediaItem {
        MediaItem(tmdbId: tmdbId, type: type, title: title, description: overview, posterPath: posterPath,
                  backdropPath: backdropPath, rating: rating, year: year, popularity: 0)
    }
    /// `movie-603` or `tv-1399`: the folder its pictures are in.
    var key: String { "\(type.rawValue)-\(tmdbId)" }
}

struct OfflineEpisode: Codable, Hashable, Sendable {
    var season: Int
    var episode: Int
    var name: String
    var overview: String
    var runtime: Int?
    var stillPath: String?
}

/// queued: waiting its turn · downloading · paused (by the viewer) · waiting: for a connection or a retry ·
/// failed: stopped, with `error` · done: saved, plays with no connection.
enum OfflineState: String, Codable, Sendable {
    case queued, downloading, paused, waiting, failed, done
}

struct OfflineDownload: Codable, Identifiable, Hashable, Sendable {
    struct Source: Codable, Hashable, Sendable {
        /// "1080p · WEB-DL · H.264 · 3.6 GB"
        var name: String
        var release: String
        var hash: String
        var filename: String
        var sizeBytes: Int64?
    }
    struct Caption: Codable, Hashable, Sendable {
        var label: String
        var saved: Bool
    }

    /// `movie-<tmdb>` or `tv-<tmdb>-s<season>e<episode>`
    var id: String
    var title: OfflineTitle
    var episode: OfflineEpisode?
    var source: Source
    var caption: Caption?
    var state: OfflineState
    var error: String?
    /// Bytes on the phone, and the file's size (0 until known).
    var bytes: Int64
    var total: Int64
    var createdAt: Date
    var completedAt: Date?
    /// The video's name in its folder: `<uuid>.mkv`.
    var fileName: String

    var fraction: Double { state == .done ? 1 : total > 0 ? min(1, Double(bytes) / Double(total)) : 0 }
    var isActive: Bool { state == .downloading || state == .queued || state == .waiting }
    /// The watch-progress id it plays under, the same as streaming it.
    var progressID: String {
        if let episode { return "tv:\(title.tmdbId):\(episode.season):\(episode.episode)" }
        return "movie:\(title.tmdbId)"
    }
    var titleKey: String { "\(title.type.rawValue):\(title.tmdbId)" }
}

@MainActor
@Observable
final class OfflineStore {
    static let shared = OfflineStore()

    /// Every download, newest first.
    private(set) var items: [OfflineDownload] = []
    /// While downloading: bytes a second over the last few seconds, and seconds left at that speed.
    private(set) var speed: [String: Double] = [:]
    private(set) var eta: [String: Double] = [:]

    /// Pieces asked for at once per download.
    static let piece: Int64 = 32 * 1024 * 1024
    private static let maxActive = 2
    private static let backoff: [UInt64] = [2, 5, 10, 20, 30, 60]
    private static let maxFailures = 8
    /// Kept free on the phone on top of what a download needs.
    private static let spare: Int64 = 512 * 1024 * 1024

    @ObservationIgnored private var links: [String: (url: URL, at: Date)] = [:]
    @ObservationIgnored private var failures: [String: Int] = [:]
    @ObservationIgnored private var relinks: [String: Int] = [:]
    /// Downloads with a piece being fetched right now.
    @ObservationIgnored private var inFlight: Set<String> = []
    /// Bytes of the piece in flight that have arrived so far, for the progress shown.
    @ObservationIgnored private var pieceBytes: [String: Int64] = [:]
    @ObservationIgnored private var samples: [String: [(Date, Int64)]] = [:]
    @ObservationIgnored private var pendingCaptions: [String: ExternalSubtitle] = [:]
    @ObservationIgnored private var started = false
    @ObservationIgnored private let session: URLSession
    /// iOS's completion handler for background events, called once they've been handled.
    @ObservationIgnored var backgroundCompletion: (() -> Void)?
    /// Bumped when a picture is saved, so what shows it reads it again.
    private(set) var artVersion = 0

    private init() {
        let config = URLSessionConfiguration.background(withIdentifier: OfflineSessionDelegate.identifier)
        config.sessionSendsLaunchEvents = true
        config.isDiscretionary = false
        config.allowsCellularAccess = true
        config.httpMaximumConnectionsPerHost = 4
        session = URLSession(configuration: config, delegate: OfflineSessionDelegate(), delegateQueue: nil)
    }

    // MARK: Files

    nonisolated static var root: URL {
        let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
        return base.appendingPathComponent("Downloads", isDirectory: true)
    }
    nonisolated static func folder(_ id: String) -> URL { root.appendingPathComponent(id, isDirectory: true) }
    nonisolated static func partURL(id: String, fileName: String) -> URL { folder(id).appendingPathComponent(fileName + ".part") }
    func videoURL(_ d: OfflineDownload) -> URL { Self.folder(d.id).appendingPathComponent(d.fileName) }
    func captionURL(_ d: OfflineDownload) -> URL { Self.folder(d.id).appendingPathComponent("caption.vtt") }
    func posterURL(_ t: OfflineTitle) -> URL { Self.folder(t.key).appendingPathComponent("poster.jpg") }
    func backdropURL(_ t: OfflineTitle) -> URL { Self.folder(t.key).appendingPathComponent("backdrop.jpg") }
    func stillURL(_ d: OfflineDownload) -> URL { Self.folder(d.id).appendingPathComponent("still.jpg") }
    private static var indexURL: URL { root.appendingPathComponent("downloads.json") }

    private static func ensureRoot() {
        var url = root
        try? FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        // Downloads can be big and can be fetched again: keep them out of iCloud backups.
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try? url.setResourceValues(values)
    }

    nonisolated static func size(of url: URL) -> Int64 {
        ((try? FileManager.default.attributesOfItem(atPath: url.path))?[.size] as? NSNumber)?.int64Value ?? 0
    }

    static func freeBytes() -> Int64? {
        ensureRoot()
        let values = try? root.resourceValues(forKeys: [.volumeAvailableCapacityForImportantUsageKey])
        return values?.volumeAvailableCapacityForImportantUsage
    }

    private func save() {
        Self.ensureRoot()
        guard let data = try? JSONEncoder().encode(items) else { return }
        try? data.write(to: Self.indexURL, options: .atomic)
    }

    private func load() {
        guard let data = try? Data(contentsOf: Self.indexURL), var list = try? JSONDecoder().decode([OfflineDownload].self, from: data) else { return }
        for i in list.indices {
            // What was running when the app was closed carries on.
            if list[i].state == .downloading || list[i].state == .waiting { list[i].state = .queued }
            if list[i].state == .done, !FileManager.default.fileExists(atPath: videoURL(list[i]).path) {
                list[i].state = .failed
                list[i].error = "The saved file is missing. Download it again."
                list[i].bytes = 0
            }
            if list[i].state != .done { list[i].bytes = Self.size(of: Self.partURL(id: list[i].id, fileName: list[i].fileName)) }
        }
        items = list.sorted { $0.createdAt > $1.createdAt }
    }

    // MARK: Starting up

    /// Reads the list and reconnects to the background downloads still running. Call once, at launch.
    func start() {
        guard !started else { return }
        started = true
        load()
        session.getAllTasks { tasks in
            let running = Set(tasks.filter { $0.state == .running || $0.state == .suspended }.compactMap { OfflineSessionDelegate.parse($0.taskDescription)?.id })
            Task { @MainActor in
                OfflineStore.shared.inFlight.formUnion(running)
                for i in OfflineStore.shared.items.indices where running.contains(OfflineStore.shared.items[i].id) {
                    OfflineStore.shared.items[i].state = .downloading
                }
                OfflineStore.shared.pump()
            }
        }
    }

    /// The app came back: carry on with anything that was waiting.
    func appBecameActive() {
        guard started else { return }
        for i in items.indices where items[i].state == .waiting && !inFlight.contains(items[i].id) { items[i].state = .queued }
        pump()
    }

    // MARK: Lookups

    func download(_ id: String) -> OfflineDownload? { items.first { $0.id == id } }

    /// A title's downloads (a movie's one, or a show's episodes in order).
    func downloads(of titleKey: String) -> [OfflineDownload] {
        items.filter { $0.titleKey == titleKey }
            .sorted { ($0.episode?.season ?? 0, $0.episode?.episode ?? 0) < ($1.episode?.season ?? 0, $1.episode?.episode ?? 0) }
    }

    struct TitleGroup: Identifiable {
        let id: String
        let title: OfflineTitle
        let items: [OfflineDownload]
    }

    /// One entry per title, newest first.
    var titles: [TitleGroup] {
        var order: [String] = []
        var groups: [String: [OfflineDownload]] = [:]
        for d in items {
            if groups[d.titleKey] == nil { order.append(d.titleKey) }
            groups[d.titleKey, default: []].append(d)
        }
        return order.compactMap { key in
            guard let first = groups[key]?.first else { return nil }
            return TitleGroup(id: key, title: first.title, items: downloads(of: key))
        }
    }

    func finished(_ item: MediaItem, season: Int?, episode: Int?) -> OfflineDownload? {
        items.first {
            $0.state == .done && $0.title.tmdbId == item.tmdbId && $0.title.type == item.type
                && (item.type == .movie || ($0.episode?.season == season && $0.episode?.episode == episode))
        }
    }

    /// Bytes on the phone, counting the piece arriving now.
    func shownBytes(_ d: OfflineDownload) -> Int64 { d.state == .done ? d.total : d.bytes + (pieceBytes[d.id] ?? 0) }
    func shownFraction(_ d: OfflineDownload) -> Double {
        d.state == .done ? 1 : d.total > 0 ? min(1, Double(shownBytes(d)) / Double(d.total)) : 0
    }

    // MARK: Starting downloads

    /// Through a tunnel: it must be new enough to hand out download links, and the password must be allowed to.
    static func downloadProblem() async -> String? {
        guard RealDebrid.token() != nil else { return "Connect Real-Debrid or a Vela Tunnel in Settings › Servers to download." }
        guard RealDebrid.isTunnel else { return nil }
        do {
            guard let info = try await VelaTunnel.info() else { return nil }
            if !info.offlineDownloads { return "This Vela Tunnel needs an update before it can download. Install the latest tunnel on the laptop." }
            if !info.allowDownloads { return "This tunnel password can’t download. The tunnel’s owner can allow it in the admin page." }
            return nil
        } catch {
            return error.localizedDescription
        }
    }

    private static func id(for title: OfflineTitle, episode: OfflineEpisode?) -> String {
        if let episode { return "\(title.key)-s\(episode.season)e\(episode.episode)" }
        return title.key
    }

    /// Starts downloading `source` (a Torrentio file the setup page listed), with `caption` saved alongside.
    @discardableResult
    func start(title: OfflineTitle, episode: OfflineEpisode?, source: Torrentio.Source, caption: ExternalSubtitle?) throws -> OfflineDownload {
        start()
        let id = Self.id(for: title, episode: episode)
        if let existing = download(id), existing.state != .failed {
            throw UserFacingError(existing.state == .done ? "This is already downloaded." : "This is already downloading.")
        }
        guard let hash = source.hash else { throw UserFacingError("This file can’t be downloaded.") }
        if let size = source.sizeBytes, let free = Self.freeBytes(), free < size + Self.spare {
            throw UserFacingError("Not enough space: this needs \(Self.format(size)) and the phone has \(Self.format(free)) free.")
        }
        if download(id) != nil { removeFiles(id) ; items.removeAll { $0.id == id } }
        let ext = (source.filename as NSString).pathExtension.lowercased()
        let fileName = UUID().uuidString.lowercased() + "." + (["mkv", "mp4", "m4v", "webm", "mov"].contains(ext) ? ext : "mkv")
        let d = OfflineDownload(
            id: id, title: title, episode: episode,
            source: .init(name: source.name, release: source.release, hash: hash, filename: source.filename, sizeBytes: source.sizeBytes),
            caption: caption.map { .init(label: $0.label, saved: false) },
            state: .queued, error: nil, bytes: 0, total: 0, createdAt: Date(), completedAt: nil, fileName: fileName)
        Self.ensureRoot()
        try? FileManager.default.createDirectory(at: Self.folder(id), withIntermediateDirectories: true)
        items.insert(d, at: 0)
        save()
        saveArt(d)
        if let caption { Task { await saveCaption(id, caption) } }
        pump()
        return d
    }

    /// More episodes of a show (Manage): each gets the file closest to the one `base` has (the same torrent first, for
    /// a season pack), and the best-matching caption track when `base` has one.
    func more(base: OfflineDownload, episodes: [OfflineEpisode]) async -> (started: Int, missing: [String]) {
        guard let token = RealDebrid.token() else { return (0, episodes.map { "S\($0.season) · E\($0.episode)" }) }
        var started = 0
        var missing: [String] = []
        let pref = SourcePreference(server: "", name: base.source.name, release: base.source.release)
        for episode in episodes {
            let label = "S\(episode.season) · E\(episode.episode)"
            if let existing = download(Self.id(for: base.title, episode: episode)), existing.state != .failed { continue }
            do {
                let files = try await Torrentio.sources(imdbId: base.title.imdbId, season: episode.season, episode: episode.episode, token: token)
                let best = files.first { $0.hash == base.source.hash }
                    ?? files.max { SourcePreferences.similarity(name: $0.name, release: $0.release, to: pref) < SourcePreferences.similarity(name: $1.name, release: $1.release, to: pref) }
                guard let best else { missing.append(label); continue }
                var caption: ExternalSubtitle?
                if base.caption != nil {
                    async let open = Torrentio.openSubtitles(imdbId: base.title.imdbId, season: episode.season, episode: episode.episode)
                    async let subdl = SubDL.search(imdbId: base.title.imdbId, season: episode.season, episode: episode.episode)
                    let (o, s) = await (open, subdl)
                    caption = (Torrentio.subdlSubtitles(s, for: best.release) + Torrentio.subtitles(o, for: best.release)).first
                }
                try start(title: base.title, episode: episode, source: best, caption: caption)
                started += 1
            } catch {
                missing.append(label)
            }
        }
        return (started, missing)
    }

    private func saveArt(_ d: OfflineDownload) {
        try? FileManager.default.createDirectory(at: Self.folder(d.title.key), withIntermediateDirectories: true)
        let jobs: [(URL, String?, String)] = [
            (posterURL(d.title), d.title.posterPath, "w500"), (backdropURL(d.title), d.title.backdropPath, "w1280"),
            (stillURL(d), d.episode?.stillPath, "w500")
        ]
        for (target, path, size) in jobs {
            guard let path, path.hasPrefix("/"), !FileManager.default.fileExists(atPath: target.path),
                  let url = URL(string: "https://image.tmdb.org/t/p/\(size)\(path)") else { continue }
            Task {
                guard let (data, response) = try? await URLSession.shared.data(from: url),
                      (response as? HTTPURLResponse)?.statusCode == 200 else { return }
                try? data.write(to: target, options: .atomic)
                OfflineStore.shared.artVersion += 1
            }
        }
    }

    private func saveCaption(_ id: String, _ caption: ExternalSubtitle) async {
        do {
            let text: String
            if caption.url.scheme == "vela-subdl" {
                text = try await SubDL.text(for: caption.url)
            } else {
                let (data, response) = try await URLSession.shared.data(from: caption.url)
                guard (response as? HTTPURLResponse)?.statusCode == 200 else { throw UserFacingError("The caption track couldn’t be fetched.") }
                text = String(decoding: data, as: UTF8.self)
            }
            guard text.contains("-->"), let d = download(id) else { throw UserFacingError("Not subtitles.") }
            try text.write(to: captionURL(d), atomically: true, encoding: .utf8)
            if let i = items.firstIndex(where: { $0.id == id }) { items[i].caption?.saved = true }
            pendingCaptions[id] = nil
            save()
        } catch {
            pendingCaptions[id] = caption
        }
    }

    // MARK: The queue

    private func update(_ id: String, _ change: (inout OfflineDownload) -> Void) {
        guard let i = items.firstIndex(where: { $0.id == id }) else { return }
        change(&items[i])
    }

    private func set(_ id: String, _ state: OfflineState, error: String? = nil) {
        update(id) { $0.state = state; $0.error = error }
        if state != .downloading { speed[id] = nil; eta[id] = nil; samples[id] = nil }
        save()
    }

    func pump() {
        let running = items.filter { $0.state == .downloading }.count
        var free = Self.maxActive - running
        for d in items.sorted(by: { $0.createdAt < $1.createdAt }) where d.state == .queued {
            guard free > 0 else { break }
            free -= 1
            set(d.id, .downloading)
            Task { await self.next(d.id) }
        }
        // Downloads marked as running with nothing in flight (after a restart).
        for d in items where d.state == .downloading && !inFlight.contains(d.id) {
            Task { await self.next(d.id) }
        }
    }

    /// Asks Torrentio for the same file again, and its link through the tunnel or from Real-Debrid.
    private func resolve(_ d: OfflineDownload) async throws -> URL {
        guard let token = RealDebrid.token() else { throw Fatal("Connect Real-Debrid or a Vela Tunnel in Settings › Servers to download.") }
        if let problem = await Self.downloadProblem() {
            if RealDebrid.isTunnel, (try? await VelaTunnel.info()) != nil { throw Fatal(problem) }
            throw UserFacingError(problem)
        }
        let files = try await Torrentio.sources(imdbId: d.title.imdbId, season: d.episode?.season, episode: d.episode?.episode, token: token)
        guard let match = files.first(where: { $0.hash == d.source.hash && $0.filename == d.source.filename }) ?? files.first(where: { $0.hash == d.source.hash }) else {
            throw Fatal("Real-Debrid no longer has this file. Delete it and download another.")
        }
        return try await Torrentio.playableURL(for: match, download: true)
    }

    /// Requests the next piece of a download that is running.
    private func next(_ id: String) async {
        guard let d = download(id), d.state == .downloading, !inFlight.contains(id) else { return }
        inFlight.insert(id)
        let have = Self.size(of: Self.partURL(id: id, fileName: d.fileName))
        if d.total > 0, have >= d.total { inFlight.remove(id); finish(id); return }
        do {
            var link = links[id]
            if link == nil || Date().timeIntervalSince(link!.at) > 6 * 24 * 3600 {
                link = (try await resolve(d), Date())
                links[id] = link
            }
            guard let current = download(id), current.state == .downloading, let url = link?.url else { inFlight.remove(id); return }
            var end = have + Self.piece - 1
            if current.total > 0 { end = min(end, current.total - 1) }
            var request = URLRequest(url: url)
            request.setValue("bytes=\(have)-\(end)", forHTTPHeaderField: "Range")
            request.setValue(StreamURLExtractor.userAgent, forHTTPHeaderField: "User-Agent")
            request.setValue("download", forHTTPHeaderField: "X-Vela-Purpose")
            if RealDebrid.isTunnel { request.setValue(DeviceInfo.header(), forHTTPHeaderField: "X-Vela-Device") }
            let task = session.downloadTask(with: request)
            task.taskDescription = OfflineSessionDelegate.describe(id: id, fileName: current.fileName, start: have)
            pieceBytes[id] = 0
            task.resume()
        } catch {
            inFlight.remove(id)
            failed(id, error)
        }
    }

    private struct Fatal: LocalizedError {
        let message: String
        init(_ message: String) { self.message = message }
        var errorDescription: String? { message }
    }

    private func failed(_ id: String, _ error: Error) {
        guard let d = download(id), d.state == .downloading || d.state == .waiting else { return }
        if let fatal = error as? Fatal { set(id, .failed, error: fatal.message); pump(); return }
        let count = (failures[id] ?? 0) + 1
        failures[id] = count
        let online = ConnectionMonitor.shared.isOnline
        if online && count >= Self.maxFailures { set(id, .failed, error: error.localizedDescription); pump(); return }
        set(id, .waiting, error: online ? "\(error.localizedDescription) Trying again…" : "Waiting for a connection…")
        let wait = Self.backoff[min(count, Self.backoff.count - 1)]
        Task {
            try? await Task.sleep(nanoseconds: wait * 1_000_000_000)
            guard let again = self.download(id), again.state == .waiting else { return }
            self.set(id, .downloading)
            await self.next(id)
        }
    }

    private func finish(_ id: String) {
        guard let d = download(id) else { return }
        let part = Self.partURL(id: id, fileName: d.fileName)
        let size = Self.size(of: part)
        if d.total > 0, size != d.total { set(id, .failed, error: "The download didn’t come out the right size. Try again."); pump(); return }
        try? FileManager.default.removeItem(at: videoURL(d))
        do { try FileManager.default.moveItem(at: part, to: videoURL(d)) } catch {
            set(id, .failed, error: "The download couldn’t be saved."); pump(); return
        }
        update(id) { $0.bytes = size; $0.total = size; $0.completedAt = Date() }
        pieceBytes[id] = nil
        failures[id] = nil
        relinks[id] = nil
        links[id] = nil
        set(id, .done)
        if let caption = pendingCaptions[id] { Task { await saveCaption(id, caption) } }
        pump()
    }

    // MARK: What the session reports

    func pieceProgress(_ id: String, written: Int64) {
        guard let d = download(id), d.state == .downloading else { return }
        pieceBytes[id] = written
        let now = Date()
        let shown = d.bytes + written
        var list = samples[id] ?? []
        list.append((now, shown))
        list.removeAll { now.timeIntervalSince($0.0) > 8 }
        samples[id] = list
        if let first = list.first, now.timeIntervalSince(first.0) >= 1 {
            let rate = Double(shown - first.1) / now.timeIntervalSince(first.0)
            speed[id] = rate
            eta[id] = rate > 0 && d.total > 0 ? Double(d.total - shown) / rate : nil
        }
    }

    enum PieceResult: Sendable {
        /// Added to the file; `total` is the file's size.
        case added(total: Int64)
        /// The whole file came at once (the server ignored the range).
        case whole(total: Int64)
        case relink
        case refused(String)
        case wrongPart
        case failed(String)
    }

    func pieceFinished(_ id: String, result: PieceResult) {
        inFlight.remove(id)
        pieceBytes[id] = nil
        guard let d = download(id) else { return }
        update(id) { $0.bytes = Self.size(of: Self.partURL(id: id, fileName: d.fileName)) }
        switch result {
        case .added(let total), .whole(let total):
            failures[id] = nil
            relinks[id] = nil
            if total > 0 { update(id) { $0.total = total } }
            save()
            guard let now = download(id) else { return }
            if now.total > 0 && now.bytes >= now.total { finish(id); return }
            if now.state == .downloading { Task { await next(id) } }
        case .relink:
            links[id] = nil
            let count = (relinks[id] ?? 0) + 1
            relinks[id] = count
            if count > 3 { set(id, .failed, error: "Real-Debrid no longer has this file. Delete it and download another."); pump(); return }
            if d.state == .downloading { Task { await next(id) } }
        case .refused(let message):
            set(id, .failed, error: message)
            pump()
        case .wrongPart:
            // What is on the phone doesn't fit the file: start again.
            try? FileManager.default.removeItem(at: Self.partURL(id: id, fileName: d.fileName))
            update(id) { $0.bytes = 0 }
            failed(id, UserFacingError("Real-Debrid sent the wrong part of the file."))
        case .failed(let message):
            failed(id, UserFacingError(message))
        }
    }

    // MARK: Managing

    private func cancelTasks(_ id: String) async {
        await withCheckedContinuation { (done: CheckedContinuation<Void, Never>) in
            session.getAllTasks { tasks in
                for task in tasks where OfflineSessionDelegate.parse(task.taskDescription)?.id == id { task.cancel() }
                done.resume()
            }
        }
        inFlight.remove(id)
        pieceBytes[id] = nil
    }

    func pause(_ id: String) {
        guard let d = download(id), d.state != .done, d.state != .failed, d.state != .paused else { return }
        set(id, .paused)
        Task { await cancelTasks(id); pump() }
    }

    /// Carries on with a paused download, or tries a failed one again.
    func resume(_ id: String) {
        guard let d = download(id), d.state == .paused || d.state == .failed else { return }
        failures[id] = nil
        relinks[id] = nil
        set(id, .queued)
        pump()
    }

    private func removeFiles(_ id: String) {
        try? FileManager.default.removeItem(at: Self.folder(id))
        pendingCaptions[id] = nil
    }

    func remove(_ id: String) {
        guard let d = download(id) else { return }
        items.removeAll { $0.id == id }
        speed[id] = nil; eta[id] = nil; samples[id] = nil; links[id] = nil
        save()
        Task {
            await cancelTasks(id)
            removeFiles(id)
            // The title's pictures go with its last download.
            if !items.contains(where: { $0.title.key == d.title.key }) { try? FileManager.default.removeItem(at: Self.folder(d.title.key)) }
            pump()
        }
    }

    static func format(_ bytes: Int64) -> String {
        ByteCountFormatter.string(fromByteCount: max(0, bytes), countStyle: .file)
    }

    /// A rough time left: "About 12 min", "About 1 h 20 min", "Less than a minute".
    static func roughTime(_ seconds: Double?) -> String? {
        guard let seconds, seconds.isFinite else { return nil }
        if seconds < 60 { return "Less than a minute" }
        let minutes = Int((seconds / 60).rounded())
        return minutes >= 60 ? "About \(minutes / 60) h \(minutes % 60) min" : "About \(minutes) min"
    }

    /// One line for a download that isn't finished: where it's at.
    func stateLine(_ d: OfflineDownload) -> String {
        let percent = Int((shownFraction(d) * 100).rounded())
        switch d.state {
        case .queued: return d.bytes > 0 ? "Queued · \(percent)%" : "Queued"
        case .paused: return "Paused · \(percent)%"
        case .waiting: return d.error ?? "Waiting…"
        case .failed: return d.error ?? "Stopped"
        case .done: return "Downloaded"
        case .downloading:
            if let left = Self.roughTime(eta[d.id]) { return "\(left) left" }
            return d.total > 0 ? "\(percent)%" : "Starting…"
        }
    }
}

/// Receives what the background session does, on its own queue: each piece is added to its partial file here, before
/// iOS deletes the piece's temporary file, and the store hears how it went.
final class OfflineSessionDelegate: NSObject, URLSessionDownloadDelegate, @unchecked Sendable {
    static let identifier = "com.vela.downloads"
    static func describe(id: String, fileName: String, start: Int64) -> String { "\(id)|\(fileName)|\(start)" }
    static func parse(_ text: String?) -> (id: String, fileName: String, start: Int64)? {
        let parts = (text ?? "").split(separator: "|").map(String.init)
        guard parts.count == 3, let start = Int64(parts[2]) else { return nil }
        return (parts[0], parts[1], start)
    }

    private func report(_ id: String, _ result: OfflineStore.PieceResult) {
        Task { @MainActor in OfflineStore.shared.pieceFinished(id, result: result) }
    }

    func urlSession(_ session: URLSession, downloadTask: URLSessionDownloadTask, didWriteData bytesWritten: Int64,
                    totalBytesWritten: Int64, totalBytesExpectedToWrite: Int64) {
        guard let piece = Self.parse(downloadTask.taskDescription) else { return }
        Task { @MainActor in OfflineStore.shared.pieceProgress(piece.id, written: totalBytesWritten) }
    }

    func urlSession(_ session: URLSession, downloadTask: URLSessionDownloadTask, didFinishDownloadingTo location: URL) {
        guard let piece = Self.parse(downloadTask.taskDescription) else { return }
        let http = downloadTask.response as? HTTPURLResponse
        let status = http?.statusCode ?? 0
        let part = OfflineStore.partURL(id: piece.id, fileName: piece.fileName)
        switch status {
        case 206:
            let range = http?.value(forHTTPHeaderField: "Content-Range") ?? ""
            let numbers = range.replacingOccurrences(of: "bytes ", with: "").split(whereSeparator: { $0 == "-" || $0 == "/" }).compactMap { Int64($0) }
            let have = OfflineStore.size(of: part)
            guard numbers.count == 3, numbers[0] == piece.start, have == piece.start else { report(piece.id, .wrongPart); return }
            do {
                if !FileManager.default.fileExists(atPath: part.path) { FileManager.default.createFile(atPath: part.path, contents: nil) }
                let out = try FileHandle(forWritingTo: part)
                defer { try? out.close() }
                try out.seekToEnd()
                let input = try FileHandle(forReadingFrom: location)
                defer { try? input.close() }
                while let chunk = try input.read(upToCount: 4 * 1024 * 1024), !chunk.isEmpty { try out.write(contentsOf: chunk) }
                report(piece.id, .added(total: numbers[2]))
            } catch {
                report(piece.id, .refused("The phone is full, or the download couldn’t be saved. Free some space, then try again."))
            }
        case 200:
            // The whole file (a server that ignored the range): it replaces what was there.
            guard piece.start == 0 else { report(piece.id, .wrongPart); return }
            try? FileManager.default.removeItem(at: part)
            do {
                try FileManager.default.moveItem(at: location, to: part)
                report(piece.id, .whole(total: OfflineStore.size(of: part)))
            } catch { report(piece.id, .failed("The download couldn’t be saved.")) }
        case 404, 410:
            report(piece.id, .relink)
        case 401, 403:
            let message = (try? Data(contentsOf: location)).flatMap(VelaTunnel.message(in:)) ?? "Real-Debrid refused this file."
            report(piece.id, .refused(message))
        case 416:
            report(piece.id, .wrongPart)
        default:
            report(piece.id, .failed("Real-Debrid returned HTTP \(status)."))
        }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        guard let error, let piece = Self.parse(task.taskDescription) else { return }
        // Cancelled by the app (pause, delete): nothing to report.
        if (error as? URLError)?.code == .cancelled { return }
        report(piece.id, .failed(error.localizedDescription))
    }

    func urlSessionDidFinishEvents(forBackgroundURLSession session: URLSession) {
        Task { @MainActor in
            let done = OfflineStore.shared.backgroundCompletion
            OfflineStore.shared.backgroundCompletion = nil
            done?()
        }
    }
}
