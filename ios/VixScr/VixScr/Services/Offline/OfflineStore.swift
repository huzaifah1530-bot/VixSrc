import Foundation
import Observation
import UIKit

// Downloads: movies and episodes saved on the phone so they play with no connection. Mirrors
// desktop/src/main/offline/downloads.ts.
//
// Each download is a folder in Application Support/Downloads (kept out of iCloud backups) with the video under a plain
// name (FFmpeg's file reader doesn't decode %20), the caption track chosen with it and a picture of the episode; a
// title's poster and backdrop are in a folder of their own. downloads.json lists them all.
//
// Everything comes down through one background session, so it carries on while the app is away and after it is
// closed. iOS only hands a background download over once all of it has arrived, so nothing is fetched in big pieces:
//
// - A Torrentio file comes down in 8 MB pieces, two at a time, each saved beside the partial file and added to it in
//   order. Pausing lets the pieces on their way finish (nothing that arrived is thrown away), and a piece that comes
//   back wrong is dropped on its own and asked for again.
// - A stream (VixSrc, the anime sites, which have no download links) is saved segment by segment, with the playlists
//   written under local names (`HLSPlaylist`), so the folder plays as it is. A segment that stops partway carries on
//   from iOS's resume data; when the stream's signed addresses expire, the stream is found again and only the missing
//   segments are fetched.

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
    /// Empty for the anime catalogue (Torrentio needs one; streams don't).
    var imdbId: String

    var mediaItem: MediaItem {
        MediaItem(tmdbId: tmdbId, type: type, title: title, description: overview, posterPath: posterPath,
                  backdropPath: backdropPath, rating: rating, year: year, popularity: 0,
                  anime: tmdbId.hasPrefix(MediaItem.animeCatalogPrefix) ? true : nil)
    }
    /// `movie-603`, `tv-1399`, `tv-kai-<slug>`: the folder its pictures are in.
    var key: String {
        let raw = "\(type.rawValue)-\(tmdbId)".lowercased()
        return String(raw.map { $0.isLetter || $0.isNumber || $0 == "-" ? $0 : "-" }.prefix(60))
    }
}

struct OfflineEpisode: Codable, Hashable, Sendable {
    var season: Int
    var episode: Int
    var name: String
    var overview: String
    var runtime: Int?
    var stillPath: String?
}

/// How a server that only streams finds its stream again (its addresses expire).
enum OfflineStreamRecipe: Codable, Hashable, Sendable {
    /// A web server's page for the movie or episode, and the stream's name there.
    case web(server: String, page: URL, name: String)
    /// An anime site's episode, with the sound and quality chosen.
    case anime(server: String, base: String, episodeIds: String, audio: String?, quality: String?)

    var server: String {
        switch self {
        case .web(let server, _, _), .anime(let server, _, _, _, _): return server
        }
    }
}

/// queued: waiting its turn · downloading · paused (by the viewer) · waiting: for a connection or a retry ·
/// failed: stopped, with `error` · done: saved, plays with no connection.
enum OfflineState: String, Codable, Sendable {
    case queued, downloading, paused, waiting, failed, done
}

struct OfflineDownload: Codable, Identifiable, Hashable, Sendable {
    struct Source: Codable, Hashable, Sendable {
        /// "1080p · WEB-DL · H.264 · 3.6 GB", or "VixSrc · 1080p" for a stream.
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
    /// Bytes on the phone, and the file's size (0 until known; for a stream, worked out from the segments so far).
    var bytes: Int64
    var total: Int64
    var createdAt: Date
    var completedAt: Date?
    /// The video's name in its folder: `<uuid>.mkv` (a stream: `hls/m.m3u8`).
    var fileName: String
    /// A saved stream rather than a Torrentio file, and how to find it again.
    var stream: OfflineStreamRecipe?
    /// Labels of the subtitle tracks that came with the stream, saved as subs/<n>.vtt.
    var subtitles: [String]?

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
    /// Bumped when a picture is saved, so what shows it reads it again.
    private(set) var artVersion = 0

    /// A Torrentio file's pieces, and how many are on their way at once.
    nonisolated static let piece: Int64 = 8 * 1024 * 1024
    private static let piecesAtOnce = 2
    /// A stream's segments on their way at once.
    private static let segmentsAtOnce = 4
    /// With the app away, iOS delays every download it is handed more each time it has to wake the app, so it is handed
    /// a big batch at once instead: this many pieces (512 MB) of a file, and every segment a stream is missing. iOS
    /// still fetches only a few at a time.
    private static let piecesInBackground = 64
    /// The app is away (or iOS launched it in the background for the session's events).
    @ObservationIgnored private var inBackground = false
    /// After a 429 (too many requests): nothing more goes out for that download until this time, and from then on it
    /// fetches fewer at once.
    @ObservationIgnored private var holdUntil: [String: Date] = [:]
    @ObservationIgnored private var limit: [String: Int] = [:]
    private static let maxActive = 2
    private static let backoff: [UInt64] = [2, 5, 10, 20, 30, 60]
    private static let maxFailures = 8
    /// Kept free on the phone on top of what a download needs.
    private static let spare: Int64 = 512 * 1024 * 1024

    @ObservationIgnored private var links: [String: (url: URL, at: Date)] = [:]
    @ObservationIgnored private var failures: [String: Int] = [:]
    @ObservationIgnored private var relinks: [String: Int] = [:]
    /// Torrentio pieces on their way, by download: the first byte of each.
    @ObservationIgnored private var pieces: [String: Set<Int64>] = [:]
    /// Bytes of the pieces on their way that have arrived so far, for the progress shown.
    @ObservationIgnored private var arriving: [String: [String: Int64]] = [:]
    /// A stream being saved: its headers, the files still missing and the ones on their way.
    @ObservationIgnored private var streams: [String: StreamWork] = [:]
    /// iOS's resume data for a segment that stopped partway, by download and file name.
    @ObservationIgnored private var resumeData: [String: Data] = [:]
    @ObservationIgnored private var samples: [String: [(Date, Int64)]] = [:]
    @ObservationIgnored private var pendingCaptions: [String: ExternalSubtitle] = [:]
    @ObservationIgnored private var started = false
    @ObservationIgnored private let session: URLSession
    /// iOS's completion handler for background events, called once they've been handled.
    @ObservationIgnored var backgroundCompletion: (() -> Void)?

    private struct StreamWork {
        var headers: [String: String]
        var missing: [HLSPlaylist.Ref]
        var onTheWay: Set<String> = []
        var total: Int
        var done: Int
        var estimate: Int64
        /// The server refused an address: the stream is found again before anything more goes out.
        var replan = false
    }
    /// Streams being found again right now (so two don't plan at once).
    @ObservationIgnored private var planning: Set<String> = []
    /// Every file of a stream by name, as last planned (to put one back that stopped).
    @ObservationIgnored private var lastRefs: [String: [String: HLSPlaylist.Ref]] = [:]

    private init() {
        let config = URLSessionConfiguration.background(withIdentifier: OfflineSessionDelegate.identifier)
        config.sessionSendsLaunchEvents = true
        config.isDiscretionary = false
        config.allowsCellularAccess = true
        config.httpMaximumConnectionsPerHost = 6
        session = URLSession(configuration: config, delegate: OfflineSessionDelegate(), delegateQueue: nil)
    }

    // MARK: Files

    nonisolated static var root: URL {
        let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
        return base.appendingPathComponent("Downloads", isDirectory: true)
    }
    nonisolated static func folder(_ id: String) -> URL { root.appendingPathComponent(id, isDirectory: true) }
    nonisolated static func partURL(id: String, fileName: String) -> URL { folder(id).appendingPathComponent(fileName + ".part") }
    /// A piece that arrived before the ones ahead of it: `p<start>.bin`, added to the file once they have.
    nonisolated static func pieceURL(id: String, start: Int64) -> URL { folder(id).appendingPathComponent("p\(start).bin") }
    nonisolated static func streamFolder(_ id: String) -> URL { folder(id).appendingPathComponent("hls", isDirectory: true) }
    func videoURL(_ d: OfflineDownload) -> URL {
        d.stream != nil ? Self.streamFolder(d.id).appendingPathComponent(HLSPlaylist.masterName) : Self.folder(d.id).appendingPathComponent(d.fileName)
    }
    func captionURL(_ d: OfflineDownload) -> URL { Self.folder(d.id).appendingPathComponent("caption.vtt") }
    func subtitleURL(_ d: OfflineDownload, _ n: Int) -> URL { Self.folder(d.id).appendingPathComponent("subs/\(n).vtt") }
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

    /// Bytes of the files in a folder (a saved stream).
    nonisolated static func folderSize(_ url: URL) -> Int64 {
        guard let names = try? FileManager.default.contentsOfDirectory(atPath: url.path) else { return 0 }
        return names.reduce(0) { $0 + size(of: url.appendingPathComponent($1)) }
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
            let present = list[i].stream != nil
                ? FileManager.default.fileExists(atPath: Self.streamFolder(list[i].id).appendingPathComponent("complete").path)
                : FileManager.default.fileExists(atPath: videoURL(list[i]).path)
            if list[i].state == .done, !present {
                list[i].state = .failed
                list[i].error = "The saved file is missing. Download it again."
                list[i].bytes = 0
            }
            if list[i].state != .done {
                list[i].bytes = list[i].stream != nil ? Self.folderSize(Self.streamFolder(list[i].id))
                    : Self.size(of: Self.partURL(id: list[i].id, fileName: list[i].fileName))
            }
        }
        items = list.sorted { $0.createdAt > $1.createdAt }
    }

    // MARK: Starting up

    /// Reads the list and reconnects to the background downloads still running. Call once, at launch.
    func start() {
        guard !started else { return }
        started = true
        inBackground = UIApplication.shared.applicationState == .background
        load()
        session.getAllTasks { tasks in
            let running = tasks.filter { $0.state == .running || $0.state == .suspended }.compactMap { OfflineSessionDelegate.parse($0.taskDescription) }
            Task { @MainActor in OfflineStore.shared.reconnect(running) }
        }
    }

    private func reconnect(_ running: [OfflineSessionDelegate.Job]) {
        for job in running {
            switch job {
            case .piece(let id, _, let start, _): pieces[id, default: []].insert(start)
            case .segment(let id, let name):
                // Kept, so the plan that follows doesn't ask for it again.
                var work = streams[id] ?? StreamWork(headers: [:], missing: [], total: 0, done: 0, estimate: 0, replan: true)
                work.onTheWay.insert(name)
                streams[id] = work
            }
            if let i = items.firstIndex(where: { $0.id == job.id }), items[i].state == .queued { items[i].state = .downloading }
        }
        pump()
    }

    /// The app came back: carry on with anything that was waiting.
    func appBecameActive() {
        inBackground = false
        guard started else { return }
        for i in items.indices where items[i].state == .waiting { items[i].state = .queued }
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

    /// Bytes on the phone, counting the pieces arriving now.
    func shownBytes(_ d: OfflineDownload) -> Int64 {
        d.state == .done ? d.total : d.bytes + (arriving[d.id]?.values.reduce(0, +) ?? 0)
    }
    func shownFraction(_ d: OfflineDownload) -> Double {
        d.state == .done ? 1 : d.total > 0 ? min(1, Double(shownBytes(d)) / Double(d.total)) : 0
    }

    // MARK: Starting downloads

    /// Through a tunnel: it must be new enough to hand out download links, and the password must be allowed to.
    static func downloadProblem() async -> String? {
        guard RealDebrid.token() != nil else { return "Connect Real-Debrid or Vela Tunnel in Settings › Servers to download." }
        guard RealDebrid.isTunnel else { return nil }
        do {
            guard let info = try await VelaTunnel.info() else { return nil }
            if !info.offlineDownloads { return "This Vela Tunnel needs an update before it can download. Install the latest Vela Tunnel on the computer it runs on." }
            if !info.allowDownloads { return "This Vela Tunnel password can’t download. Ask the tunnel’s owner to allow downloads for it." }
            return nil
        } catch {
            return error.localizedDescription
        }
    }

    private static func id(for title: OfflineTitle, episode: OfflineEpisode?) -> String {
        if let episode { return "\(title.key)-s\(episode.season)e\(episode.episode)" }
        return title.key
    }

    /// A download of the same movie or episode from any source: it can't be started twice (a failed one is replaced).
    private func clearSlot(_ id: String) throws {
        guard let existing = download(id) else { return }
        guard existing.state == .failed else {
            throw UserFacingError(existing.state == .done ? "This is already downloaded." : "This is already downloading.")
        }
        removeFiles(id)
        items.removeAll { $0.id == id }
    }

    /// Starts downloading `source` (a Torrentio file the setup page listed), with `caption` saved alongside.
    @discardableResult
    func start(title: OfflineTitle, episode: OfflineEpisode?, source: Torrentio.Source, caption: ExternalSubtitle?) throws -> OfflineDownload {
        start()
        let id = Self.id(for: title, episode: episode)
        guard let hash = source.hash else { throw UserFacingError("This file can’t be downloaded.") }
        if let size = source.sizeBytes, let free = Self.freeBytes(), free < size + Self.spare {
            throw UserFacingError("Not enough space. This needs \(Self.format(size)) and this iPhone has \(Self.format(free)) free.")
        }
        try clearSlot(id)
        let ext = (source.filename as NSString).pathExtension.lowercased()
        let fileName = UUID().uuidString.lowercased() + "." + (["mkv", "mp4", "m4v", "webm", "mov"].contains(ext) ? ext : "mkv")
        let d = OfflineDownload(
            id: id, title: title, episode: episode,
            source: .init(name: source.name, release: source.release, hash: hash, filename: source.filename, sizeBytes: source.sizeBytes),
            caption: caption.map { .init(label: $0.label, saved: false) },
            state: .queued, error: nil, bytes: 0, total: 0, createdAt: Date(), completedAt: nil, fileName: fileName)
        add(d, caption: caption, subtitles: [])
        return d
    }

    /// Starts saving the stream of a server that only streams (VixSrc, an anime site): `name` is the stream's name
    /// there; `subtitles`, its own tracks (all saved); `caption`, another track to save with it.
    @discardableResult
    func startStream(title: OfflineTitle, episode: OfflineEpisode?, recipe: OfflineStreamRecipe, name: String,
                     subtitles: [ExternalSubtitle], caption: ExternalSubtitle?) throws -> OfflineDownload {
        start()
        let id = Self.id(for: title, episode: episode)
        try clearSlot(id)
        let d = OfflineDownload(
            id: id, title: title, episode: episode,
            source: .init(name: "\(recipe.server) · \(name)", release: "", hash: "", filename: ""),
            caption: caption.map { .init(label: $0.label, saved: false) },
            state: .queued, error: nil, bytes: 0, total: 0, createdAt: Date(), completedAt: nil, fileName: "hls/\(HLSPlaylist.masterName)",
            stream: recipe, subtitles: subtitles.isEmpty ? nil : subtitles.map(\.label))
        add(d, caption: caption, subtitles: subtitles)
        return d
    }

    private func add(_ d: OfflineDownload, caption: ExternalSubtitle?, subtitles: [ExternalSubtitle]) {
        Self.ensureRoot()
        try? FileManager.default.createDirectory(at: Self.folder(d.id), withIntermediateDirectories: true)
        items.insert(d, at: 0)
        save()
        saveArt(d)
        if let caption { Task { await saveCaption(d.id, caption) } }
        if !subtitles.isEmpty {
            let folder = Self.folder(d.id).appendingPathComponent("subs", isDirectory: true)
            try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
            for (n, track) in subtitles.enumerated() {
                Task {
                    guard let text = try? await Self.text(of: track) else { return }
                    try? text.write(to: folder.appendingPathComponent("\(n).vtt"), atomically: true, encoding: .utf8)
                }
            }
        }
        pump()
    }

    /// More episodes of a show (Manage): each gets the file closest to the one `base` has (the same torrent first, for
    /// a season pack), and the best-matching caption track when `base` has one.
    func more(base: OfflineDownload, episodes: [OfflineEpisode]) async -> (started: Int, missing: [String]) {
        guard let token = RealDebrid.token(), !base.title.imdbId.isEmpty, base.stream == nil else {
            return (0, episodes.map { "S\($0.season) · E\($0.episode)" })
        }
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
            guard let path, !FileManager.default.fileExists(atPath: target.path) else { continue }
            // TMDB's pictures are paths; the anime catalogue's are full addresses.
            let address = path.hasPrefix("https://") ? path : path.hasPrefix("/") ? "https://image.tmdb.org/t/p/\(size)\(path)" : ""
            guard let url = URL(string: address) else { continue }
            Task {
                guard let (data, response) = try? await URLSession.shared.data(from: url),
                      (response as? HTTPURLResponse)?.statusCode == 200 else { return }
                try? data.write(to: target, options: .atomic)
                OfflineStore.shared.artVersion += 1
            }
        }
    }

    private static func text(of track: ExternalSubtitle) async throws -> String {
        if track.url.scheme == "vela-subdl" { return try await SubDL.text(for: track.url) }
        if track.url.isFileURL { return try String(contentsOf: track.url, encoding: .utf8) }
        var request = URLRequest(url: track.url, timeoutInterval: 20)
        if !track.referer.isEmpty { request.setValue(track.referer, forHTTPHeaderField: "Referer") }
        let (data, response) = try await URLSession.shared.data(for: request)
        guard (response as? HTTPURLResponse)?.statusCode == 200 else { throw UserFacingError("The caption track couldn’t be fetched.") }
        let text = String(decoding: data, as: UTF8.self)
        guard text.contains("-->") else { throw UserFacingError("Not subtitles.") }
        return text
    }

    private func saveCaption(_ id: String, _ caption: ExternalSubtitle) async {
        do {
            let text = try await Self.text(of: caption)
            guard let d = download(id) else { return }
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
        }
        for d in items where d.state == .downloading {
            Task { await self.next(d.id) }
        }
    }

    private func next(_ id: String) async {
        guard let d = download(id), d.state == .downloading, (holdUntil[id] ?? .distantPast) <= Date() else { return }
        if d.stream != nil { await nextSegments(id) } else { await nextPieces(id) }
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

    private func noteProgress(_ id: String) {
        guard let d = download(id), d.state == .downloading else { return }
        let now = Date()
        let shown = shownBytes(d)
        var list = samples[id] ?? []
        list.append((now, shown))
        list.removeAll { now.timeIntervalSince($0.0) > 8 }
        samples[id] = list
        if let first = list.first, now.timeIntervalSince(first.0) >= 1 {
            let rate = Double(shown - first.1) / now.timeIntervalSince(first.0)
            speed[id] = rate
            eta[id] = rate > 0 && d.total > 0 ? Double(max(0, d.total - shown)) / rate : nil
        }
    }

    // MARK: Torrentio files

    /// Asks Torrentio for the same file again, and its link through the tunnel or from Real-Debrid.
    private func resolve(_ d: OfflineDownload) async throws -> URL {
        guard let token = RealDebrid.token() else { throw Fatal("Connect Real-Debrid or Vela Tunnel in Settings › Servers to download.") }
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

    /// The pieces saved beside the file, by their first byte.
    private func storedPieces(_ id: String) -> [Int64: URL] {
        let folder = Self.folder(id)
        guard let names = try? FileManager.default.contentsOfDirectory(atPath: folder.path) else { return [:] }
        var out: [Int64: URL] = [:]
        for name in names where name.hasPrefix("p") && name.hasSuffix(".bin") {
            if let start = Int64(name.dropFirst().dropLast(4)) { out[start] = folder.appendingPathComponent(name) }
        }
        return out
    }

    /// Adds the pieces that now follow on from the end of the file to it, in order.
    private func appendPieces(_ id: String) {
        guard let d = download(id) else { return }
        let part = Self.partURL(id: id, fileName: d.fileName)
        var stored = storedPieces(id)
        var have = Self.size(of: part)
        while let piece = stored[have] {
            do {
                if !FileManager.default.fileExists(atPath: part.path) { FileManager.default.createFile(atPath: part.path, contents: nil) }
                let out = try FileHandle(forWritingTo: part)
                defer { try? out.close() }
                try out.seekToEnd()
                let input = try FileHandle(forReadingFrom: piece)
                defer { try? input.close() }
                while let chunk = try input.read(upToCount: 2 * 1024 * 1024), !chunk.isEmpty { try out.write(contentsOf: chunk) }
            } catch {
                set(id, .failed, error: "This iPhone is full, or the download couldn’t be saved. Free some space, then try again.")
                return
            }
            try? FileManager.default.removeItem(at: piece)
            stored[have] = nil
            have = Self.size(of: part)
        }
        update(id) { $0.bytes = have }
        // Pieces saved for the bytes that are now in the file (an old run's leftovers) aren't needed.
        for (start, url) in stored where start < have { try? FileManager.default.removeItem(at: url) }
    }

    /// Asks for the next pieces of a Torrentio file (two on their way at once).
    private func nextPieces(_ id: String) async {
        appendPieces(id)
        guard let d = download(id), d.state == .downloading else { return }
        let have = d.bytes
        if d.total > 0, have >= d.total { finish(id); return }
        var onTheWay = pieces[id] ?? []
        // After a 429 it stays at its lowered count, in the background too.
        let atOnce = limit[id] ?? (inBackground ? Self.piecesInBackground : Self.piecesAtOnce)
        guard onTheWay.count < atOnce else { return }
        do {
            var link = links[id]
            if link == nil || Date().timeIntervalSince(link!.at) > 6 * 24 * 3600 {
                link = (try await resolve(d), Date())
                links[id] = link
            }
            guard let current = download(id), current.state == .downloading, let url = link?.url else { return }
            onTheWay = pieces[id] ?? []
            let stored = Set(storedPieces(id).keys)
            var start = have
            while onTheWay.count < atOnce {
                while onTheWay.contains(start) || stored.contains(start) { start += Self.piece }
                if current.total > 0, start >= current.total { break }
                // Until the size is known (the first answer), only one piece goes out.
                if current.total == 0, !onTheWay.isEmpty { break }
                var end = start + Self.piece - 1
                if current.total > 0 { end = min(end, current.total - 1) }
                var request = URLRequest(url: url)
                request.setValue("bytes=\(start)-\(end)", forHTTPHeaderField: "Range")
                request.setValue(StreamURLExtractor.userAgent, forHTTPHeaderField: "User-Agent")
                request.setValue("download", forHTTPHeaderField: "X-Vela-Purpose")
                if RealDebrid.isTunnel { request.setValue(DeviceInfo.header(), forHTTPHeaderField: "X-Vela-Device") }
                let task = session.downloadTask(with: request)
                task.taskDescription = OfflineSessionDelegate.describe(.piece(id: id, fileName: current.fileName, start: start, end: end))
                onTheWay.insert(start)
                pieces[id] = onTheWay
                task.resume()
            }
        } catch {
            failed(id, error)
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
        completed(id)
    }

    private func completed(_ id: String) {
        arriving[id] = nil
        failures[id] = nil
        relinks[id] = nil
        links[id] = nil
        pieces[id] = nil
        streams[id] = nil
        set(id, .done)
        if let caption = pendingCaptions[id] { Task { await saveCaption(id, caption) } }
        pump()
    }

    // MARK: Streams (VixSrc, anime)

    /// The stream a recipe leads to now: its address and the headers it needs.
    private static func findStream(_ recipe: OfflineStreamRecipe) async throws -> (url: URL, headers: [String: String]) {
        switch recipe {
        case .web(let server, let page, let name):
            let found = await StreamURLExtractor.resolveStreams(for: page)
            guard let pick = found.first(where: { $0.name == name }) ?? found.first else { throw UserFacingError("\(server) has no stream for this right now.") }
            return (pick.url, pick.requestHeaders)
        case .anime(let server, let base, let ids, let audio, let quality):
            let found: [StreamURLExtractor.ResolvedStream]
            do {
                found = try await AnimeKaiClient.streams(base: base, episodeIds: ids)
            } catch let limited as AnimeKaiClient.RateLimited {
                // Too many requests while the episode's stream is looked up: wait and carry on, like a segment.
                throw Limited(seconds: limited.seconds)
            }
            let same = found.filter { audio == nil || $0.audio == audio }
            guard let pick = same.first(where: { $0.quality == quality }) ?? same.first ?? found.first else {
                throw UserFacingError("\(server) has no stream for this episode right now.")
            }
            return (pick.url, pick.requestHeaders)
        }
    }

    private static func fetchText(_ url: URL, headers: [String: String]) async throws -> String {
        var request = URLRequest(url: url, timeoutInterval: 30)
        for (k, v) in headers { request.setValue(v, forHTTPHeaderField: k) }
        let (data, response) = try await URLSession.shared.data(for: request)
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        if status == 429 { throw Limited(seconds: waitFor(response as? HTTPURLResponse)) }
        if [401, 403, 404, 410].contains(status) { throw Expired() }
        guard (200..<300).contains(status) else { throw UserFacingError("The stream answered HTTP \(status).") }
        return String(decoding: data, as: UTF8.self)
    }

    private struct Expired: Error {}
    /// A 429 while reading the stream's playlists.
    private struct Limited: Error { let seconds: Double }

    /// Retry-After, in seconds (a number or a date), and never less than 10.
    nonisolated static func waitFor(_ response: HTTPURLResponse?) -> Double {
        let raw = response?.value(forHTTPHeaderField: "Retry-After")?.trimmingCharacters(in: .whitespaces) ?? ""
        var seconds = Double(raw) ?? 0
        if seconds == 0, !raw.isEmpty {
            let f = DateFormatter()
            f.locale = Locale(identifier: "en_US_POSIX")
            f.dateFormat = "EEE, dd MMM yyyy HH:mm:ss zzz"
            if let date = f.date(from: raw) { seconds = date.timeIntervalSinceNow }
        }
        return min(300, max(10, seconds))
    }

    /// Too many requests: everything of this download waits (10 s at least), fetches one fewer at once from then on,
    /// and carries on by itself. Never counted as a failure.
    private func hold(_ id: String, seconds: Double) {
        let until = Date().addingTimeInterval(seconds)
        let first = (holdUntil[id] ?? .distantPast) <= Date()
        holdUntil[id] = max(holdUntil[id] ?? until, until)
        limit[id] = max(1, (limit[id] ?? (download(id)?.stream != nil ? Self.segmentsAtOnce : Self.piecesAtOnce)) - 1)
        guard first, download(id)?.state == .downloading else { return }
        set(id, .waiting, error: "Server busy. Carrying on in \(Int(seconds))s.")
        Task {
            try? await Task.sleep(nanoseconds: UInt64(seconds * 1_000_000_000))
            guard let d = self.download(id), d.state == .waiting else { return }
            self.holdUntil[id] = nil
            self.set(id, .downloading)
            await self.next(id)
        }
    }

    /// Segment names FFmpeg's HLS reader accepts; anything else (some hosts disguise segments as pictures) is saved as .ts.
    private static let segmentExtensions: Set<String> = ["ts", "m4s", "mp4", "m4v", "m4a", "aac", "mp3", "vtt", "webvtt", "key"]

    private static func localName(_ ref: HLSPlaylist.Ref) -> String {
        guard ref.kind == .segment || ref.kind == .map else { return ref.name }
        let ext = (ref.name as NSString).pathExtension.lowercased()
        return segmentExtensions.contains(ext) ? ref.name : (ref.name as NSString).deletingPathExtension + ".ts"
    }

    /// Reads the stream's playlists and writes them under local names: the master with the best variant (and its sound
    /// and subtitle renditions), and each media playlist. Returns every file and how big the stream should be.
    private static func planStream(_ target: (url: URL, headers: [String: String]), into folder: URL) async throws -> (files: [HLSPlaylist.Ref], estimate: Int64) {
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        let top = HLSPlaylist.parse(try await fetchText(target.url, headers: target.headers), base: target.url, name: HLSPlaylist.masterName)
        if let why = top.unsupported { throw Fatal("This stream can’t be downloaded (\(why)).") }
        var media: [(name: String, url: URL)] = []
        var bandwidth: Int64 = 0
        if top.isMaster {
            let score: (String) -> Int64 = { name in
                let parts = (top.variantInfo[name] ?? "").split(separator: "|", omittingEmptySubsequences: false)
                let bw = Int64(parts.first ?? "") ?? 0
                let width = Int64((parts.count > 1 ? parts[1] : "").split(separator: "x").first ?? "") ?? 0
                return bw + width
            }
            guard let best = top.refs.filter({ $0.kind == .playlist && $0.name.hasPrefix("v") }).max(by: { score($0.name) < score($1.name) }) else {
                throw Fatal("This stream has nothing to download.")
            }
            bandwidth = Int64((top.variantInfo[best.name] ?? "").split(separator: "|").first ?? "") ?? 0
            // The renditions that variant uses: its sound group and its subtitle group.
            let lines = top.text.components(separatedBy: "\n")
            let info = lines.indices.first { $0 > 0 && lines[$0] == best.name && lines[$0 - 1].hasPrefix("#EXT-X-STREAM-INF") }.map { lines[$0 - 1] } ?? ""
            let groups = Set([HLSPlaylist.attribute("AUDIO", in: info), HLSPlaylist.attribute("SUBTITLES", in: info)].compactMap { $0 })
            var keep: Set<String> = [best.name]
            // Sound: only the rendition the player would pick (English, else the default, else the first). Each extra
            // language would cost about as much again as the sound itself. Subtitles are tiny: all of them are kept.
            var sounds: [(uri: String, line: String)] = []
            for line in lines where line.hasPrefix("#EXT-X-MEDIA:") {
                guard let uri = HLSPlaylist.attribute("URI", in: line), let group = HLSPlaylist.attribute("GROUP-ID", in: line),
                      groups.contains(group) else { continue }
                if HLSPlaylist.attribute("TYPE", in: line) == "AUDIO" { sounds.append((uri, line)) } else { keep.insert(uri) }
            }
            let english: (String) -> Bool = { line in
                let language = (HLSPlaylist.attribute("LANGUAGE", in: line) ?? "").lowercased()
                return language == "en" || language.hasPrefix("en-") || (HLSPlaylist.attribute("NAME", in: line) ?? "").lowercased().hasPrefix("english")
            }
            let sound = sounds.first { english($0.line) } ?? sounds.first { HLSPlaylist.attribute("DEFAULT", in: $0.line) == "YES" } ?? sounds.first
            if let sound { keep.insert(sound.uri) }
            media = top.refs.filter { keep.contains($0.name) }.map { ($0.name, $0.url) }
            try HLSPlaylist.master(top.text, keeping: best.name, available: { keep.contains($0) })
                .write(to: folder.appendingPathComponent(HLSPlaylist.masterName), atomically: true, encoding: .utf8)
        } else {
            media = [(HLSPlaylist.masterName, target.url)]
        }
        var files: [HLSPlaylist.Ref] = []
        var seconds = 0.0
        for m in media {
            let parsed = m.name == HLSPlaylist.masterName && !top.isMaster ? top
                : HLSPlaylist.parse(try await fetchText(m.url, headers: target.headers), base: m.url, name: m.name)
            if let why = parsed.unsupported { throw Fatal("This stream can’t be downloaded (\(why)).") }
            guard parsed.isComplete else { throw Fatal("This is a live stream, which can’t be downloaded.") }
            var text = parsed.text
            for ref in parsed.refs where localName(ref) != ref.name { text = text.replacingOccurrences(of: ref.name, with: localName(ref)) }
            try text.write(to: folder.appendingPathComponent(m.name), atomically: true, encoding: .utf8)
            files += parsed.refs.map { HLSPlaylist.Ref(name: localName($0), url: $0.url, kind: $0.kind) }
            seconds = max(seconds, parsed.durations.reduce(0, +))
        }
        return (files, bandwidth > 0 ? Int64(Double(bandwidth) / 8 * seconds) : 0)
    }

    /// Finds the stream (again), writes its playlists, and lists the files it hasn't got.
    private func planStream(_ id: String) async throws {
        guard let d = download(id), let recipe = d.stream else { return }
        let folder = Self.streamFolder(id)
        let target = try await Self.findStream(recipe)
        let plan = try await Self.planStream(target, into: folder)
        let missing = plan.files.filter { !FileManager.default.fileExists(atPath: folder.appendingPathComponent($0.name).path) }
        lastRefs[id] = Dictionary(plan.files.map { ($0.name, $0) }, uniquingKeysWith: { a, _ in a })
        // Read after the awaits: what went out meanwhile isn't asked for again.
        let onTheWay = streams[id]?.onTheWay ?? []
        streams[id] = StreamWork(headers: target.headers, missing: missing.filter { !onTheWay.contains($0.name) }, onTheWay: onTheWay,
                                 total: plan.files.count, done: plan.files.count - missing.count, estimate: plan.estimate)
    }

    private func nextSegments(_ id: String) async {
        guard let d = download(id), d.state == .downloading, !planning.contains(id) else { return }
        if streams[id] == nil || streams[id]?.replan == true {
            planning.insert(id)
            do {
                try await planStream(id)
                planning.remove(id)
            } catch is Expired {
                planning.remove(id)
                failed(id, UserFacingError("The server refused the stream."))
                return
            } catch let limited as Limited {
                planning.remove(id)
                hold(id, seconds: limited.seconds)
                return
            } catch {
                planning.remove(id)
                failed(id, error)
                return
            }
        }
        guard var work = streams[id], let current = download(id), current.state == .downloading else { return }
        if work.missing.isEmpty && work.onTheWay.isEmpty {
            try? "\(Date().timeIntervalSince1970)".write(to: Self.streamFolder(id).appendingPathComponent("complete"), atomically: true, encoding: .utf8)
            let size = Self.folderSize(Self.streamFolder(id))
            update(id) { $0.bytes = size; $0.total = size; $0.completedAt = Date() }
            completed(id)
            return
        }
        let atOnce = limit[id] ?? (inBackground ? Int.max : Self.segmentsAtOnce)
        while work.onTheWay.count < atOnce, !work.missing.isEmpty {
            let ref = work.missing.removeFirst()
            let key = "\(id)/\(ref.name)"
            let task: URLSessionDownloadTask
            if let data = resumeData.removeValue(forKey: key) {
                // It stopped partway before: carry on from what arrived.
                task = session.downloadTask(withResumeData: data)
            } else {
                var request = URLRequest(url: ref.url)
                for (k, v) in work.headers { request.setValue(v, forHTTPHeaderField: k) }
                task = session.downloadTask(with: request)
            }
            task.taskDescription = OfflineSessionDelegate.describe(.segment(id: id, name: ref.name))
            work.onTheWay.insert(ref.name)
            task.resume()
        }
        streams[id] = work
        // The size shown: what is saved, scaled up from the share of files saved (or the stream's bandwidth).
        let saved = Self.folderSize(Self.streamFolder(id))
        update(id) { d in
            d.bytes = saved
            d.total = work.done > 0 && work.total > 0 ? max(saved, saved * Int64(work.total) / Int64(work.done)) : work.estimate
        }
    }

    // MARK: What the session reports

    func progress(_ job: OfflineSessionDelegate.Job, written: Int64) {
        arriving[job.id, default: [:]][job.slot] = written
        noteProgress(job.id)
    }

    enum TransferResult: Sendable {
        /// Saved where it belongs; `total` is the file's size (a Torrentio piece).
        case saved(total: Int64)
        case relink
        case refused(String)
        /// A piece that wasn't the part asked for: only it is dropped.
        case wrongPart
        /// The range asked for is past the end of the file.
        case pastEnd(total: Int64)
        /// It stopped partway; `resume` carries on from what arrived.
        case stopped(String, resume: Data?)
        /// Too many requests (429): wait this long, then ask again.
        case limited(seconds: Double)
    }

    func finished(_ job: OfflineSessionDelegate.Job, result: TransferResult) {
        let id = job.id
        arriving[id]?[job.slot] = nil
        switch job {
        case .piece(_, _, let start, _): pieces[id]?.remove(start)
        case .segment(_, let name):
            streams[id]?.onTheWay.remove(name)
            if case .saved = result { streams[id]?.done += 1 }
        }
        guard let d = download(id) else { return }
        switch result {
        case .saved(let total):
            failures[id] = nil
            relinks[id] = nil
            if case .piece = job, total > 0, d.total != total { update(id) { $0.total = total } }
            if case .piece = job { appendPieces(id) }
            save()
        case .relink:
            links[id] = nil
            // A stream finds its stream again and fetches only what's missing (the refused file among it). Only the
            // first refusal of a round counts: the others on their way had the same old addresses.
            let firstOfRound = d.stream == nil || streams[id]?.replan != true
            if d.stream != nil { streams[id]?.replan = true }
            let count = (relinks[id] ?? 0) + (firstOfRound ? 1 : 0)
            relinks[id] = count
            if count > 5 { set(id, .failed, error: d.stream != nil ? "The server keeps refusing this stream. Try again later." : "Real-Debrid no longer has this file. Delete it and download another."); pump(); return }
        case .refused(let message):
            set(id, .failed, error: message)
            pump()
            return
        case .wrongPart:
            if case .segment(_, let name) = job { requeue(id, name) }
            failed(id, UserFacingError("The server sent the wrong part of the file."))
            return
        case .pastEnd(let total):
            if total > 0, d.total != total { update(id) { $0.total = total } }
        case .stopped(let message, let data):
            if case .segment(_, let name) = job {
                if let data { resumeData["\(id)/\(name)"] = data }
                requeue(id, name)
            }
            failed(id, UserFacingError(message))
            return
        case .limited(let seconds):
            if case .segment(_, let name) = job { requeue(id, name) }
            hold(id, seconds: seconds)
            return
        }
        guard let now = download(id), now.state == .downloading else {
            // Paused: once the pieces on their way have landed, nothing more goes out.
            return
        }
        Task { await next(id) }
    }

    /// Puts a segment that stopped back at the front of the stream's list.
    private func requeue(_ id: String, _ name: String) {
        guard var work = streams[id], let ref = lastRefs[id]?[name], !work.missing.contains(where: { $0.name == name }) else { return }
        work.missing.insert(ref, at: 0)
        streams[id] = work
    }

    // MARK: Managing

    private func cancelTasks(_ id: String) async {
        await withCheckedContinuation { (done: CheckedContinuation<Void, Never>) in
            session.getAllTasks { tasks in
                for task in tasks where OfflineSessionDelegate.parse(task.taskDescription)?.id == id { task.cancel() }
                done.resume()
            }
        }
        pieces[id] = nil
        arriving[id] = nil
        streams[id] = nil
    }

    /// The app went away: hand iOS a big batch of every running download, so it carries on without waking the app.
    func appEnteredBackground() {
        inBackground = true
        guard started else { return }
        for d in items where d.state == .downloading { Task { await next(d.id) } }
    }

    /// Stops asking for more. What has started arriving still lands and is kept, so nothing that arrived is fetched
    /// again; what was queued but hasn't started is called off.
    func pause(_ id: String) {
        guard let d = download(id), d.state != .done, d.state != .failed, d.state != .paused else { return }
        set(id, .paused)
        session.getAllTasks { tasks in
            var called: [OfflineSessionDelegate.Job] = []
            for task in tasks where task.countOfBytesReceived == 0 {
                guard let job = OfflineSessionDelegate.parse(task.taskDescription), job.id == id else { continue }
                task.cancel()
                called.append(job)
            }
            Task { @MainActor in OfflineStore.shared.calledOff(called) }
        }
        pump()
    }

    /// Queued pieces and segments that were cancelled before any of them arrived: they are asked for again on resume.
    private func calledOff(_ jobs: [OfflineSessionDelegate.Job]) {
        for job in jobs {
            arriving[job.id]?[job.slot] = nil
            switch job {
            case .piece(let id, _, let start, _): pieces[id]?.remove(start)
            case .segment(let id, let name):
                streams[id]?.onTheWay.remove(name)
                requeue(id, name)
            }
        }
    }

    /// Carries on with a paused download, or tries a failed one again.
    func resume(_ id: String) {
        guard let d = download(id), d.state == .paused || d.state == .failed else { return }
        holdUntil[id] = nil
        failures[id] = nil
        relinks[id] = nil
        set(id, .queued)
        pump()
    }

    private func removeFiles(_ id: String) {
        try? FileManager.default.removeItem(at: Self.folder(id))
        pendingCaptions[id] = nil
        resumeData = resumeData.filter { !$0.key.hasPrefix("\(id)/") }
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

    /// Sizes with one decimal at most: "4.2 GB", "12 GB", "850 MB".
    static func format(_ bytes: Int64) -> String {
        guard bytes > 0 else { return "0 MB" }
        func shown(_ value: Double, _ unit: String) -> String {
            if value >= 10 { return "\(Int(value.rounded())) \(unit)" }
            let text = String(format: "%.1f", value)
            return "\(text.hasSuffix(".0") ? String(text.dropLast(2)) : text) \(unit)"
        }
        let gb = Double(bytes) / 1_000_000_000
        if gb >= 1 { return shown(gb, "GB") }
        let mb = Double(bytes) / 1_000_000
        // Under 0.1 MB (a slow moment's speed, a tiny caption file): kilobytes, so it doesn't read "0 MB".
        return mb >= 0.1 ? shown(mb, "MB") : shown(max(1, Double(bytes) / 1_000), "KB")
    }

    /// Time left, as the rest of the app writes it: "1h 20m", "12m", "Under a minute".
    static func roughTime(_ seconds: Double?) -> String? {
        guard let seconds, seconds.isFinite else { return nil }
        if seconds < 60 { return "Under a minute" }
        let minutes = Int((seconds / 60).rounded())
        guard minutes >= 60 else { return "\(minutes)m" }
        return minutes % 60 == 0 ? "\(minutes / 60)h" : "\(minutes / 60)h \(minutes % 60)m"
    }

    /// One line for a download that isn't finished: where it's at, in the viewer's words (`DownloadProblem`).
    func stateLine(_ d: OfflineDownload) -> String {
        let percent = Int((shownFraction(d) * 100).rounded())
        switch d.state {
        case .queued: return d.bytes > 0 ? "Waiting · \(percent)%" : "Waiting"
        case .paused: return "Paused · \(percent)%"
        case .waiting, .failed: return DownloadProblem.of(d).title
        case .done: return "Downloaded"
        case .downloading:
            if let left = Self.roughTime(eta[d.id]) { return "\(left) left" }
            return d.total > 0 ? "\(percent)%" : "Starting…"
        }
    }
}

/// Receives what the background session does, on its own queue: each piece or segment is moved where it belongs here,
/// before iOS deletes its temporary file, and the store hears how it went.
final class OfflineSessionDelegate: NSObject, URLSessionDownloadDelegate, @unchecked Sendable {
    static let identifier = "com.vela.downloads"

    enum Job: Sendable {
        case piece(id: String, fileName: String, start: Int64, end: Int64)
        case segment(id: String, name: String)

        var id: String {
            switch self {
            case .piece(let id, _, _, _), .segment(let id, _): return id
            }
        }
        /// Which of a download's transfers this is.
        var slot: String {
            switch self {
            case .piece(_, _, let start, _): return "p\(start)"
            case .segment(_, let name): return name
            }
        }
    }

    static func describe(_ job: Job) -> String {
        switch job {
        case .piece(let id, let fileName, let start, let end): return "p|\(id)|\(fileName)|\(start)|\(end)"
        case .segment(let id, let name): return "s|\(id)|\(name)"
        }
    }

    static func parse(_ text: String?) -> Job? {
        let parts = (text ?? "").split(separator: "|", omittingEmptySubsequences: false).map(String.init)
        if parts.count == 5, parts[0] == "p", let start = Int64(parts[3]), let end = Int64(parts[4]) {
            return .piece(id: parts[1], fileName: parts[2], start: start, end: end)
        }
        if parts.count == 3, parts[0] == "s" { return .segment(id: parts[1], name: parts[2]) }
        return nil
    }

    private func report(_ job: Job, _ result: OfflineStore.TransferResult) {
        Task { @MainActor in OfflineStore.shared.finished(job, result: result) }
    }

    func urlSession(_ session: URLSession, downloadTask: URLSessionDownloadTask, didWriteData bytesWritten: Int64,
                    totalBytesWritten: Int64, totalBytesExpectedToWrite: Int64) {
        guard let job = Self.parse(downloadTask.taskDescription) else { return }
        Task { @MainActor in OfflineStore.shared.progress(job, written: totalBytesWritten) }
    }

    func urlSession(_ session: URLSession, downloadTask: URLSessionDownloadTask, didFinishDownloadingTo location: URL) {
        guard let job = Self.parse(downloadTask.taskDescription) else { return }
        let http = downloadTask.response as? HTTPURLResponse
        let status = http?.statusCode ?? 0
        let fm = FileManager.default
        switch job {
        case .piece(let id, _, let start, let end):
            switch status {
            case 206:
                let range = http?.value(forHTTPHeaderField: "Content-Range") ?? ""
                let numbers = range.replacingOccurrences(of: "bytes ", with: "").split(whereSeparator: { $0 == "-" || $0 == "/" }).compactMap { Int64($0) }
                // Only exactly the part asked for (or less, at the end of the file) is kept.
                guard numbers.count == 3, numbers[0] == start, numbers[1] <= end, OfflineStore.size(of: location) == numbers[1] - start + 1 else {
                    report(job, .wrongPart); return
                }
                let target = OfflineStore.pieceURL(id: id, start: start)
                try? fm.removeItem(at: target)
                do { try fm.moveItem(at: location, to: target); report(job, .saved(total: numbers[2])) } catch {
                    report(job, .refused("This iPhone is full, or the download couldn’t be saved. Free some space, then try again."))
                }
            case 200 where start == 0:
                // The whole file at once (a server that ignored the range): it is the first and only piece.
                let target = OfflineStore.pieceURL(id: id, start: 0)
                try? fm.removeItem(at: target)
                let size = OfflineStore.size(of: location)
                do { try fm.moveItem(at: location, to: target); report(job, .saved(total: size)) } catch { report(job, .refused("The download couldn’t be saved.")) }
            case 200:
                report(job, .wrongPart)
            case 429:
                report(job, .limited(seconds: OfflineStore.waitFor(http)))
            case 404, 410:
                report(job, .relink)
            case 401, 403:
                let message = (try? Data(contentsOf: location)).flatMap(VelaTunnel.message(in:)) ?? "Real-Debrid refused this file."
                report(job, .refused(message))
            case 416:
                let total = Int64((http?.value(forHTTPHeaderField: "Content-Range") ?? "").split(separator: "/").last ?? "") ?? 0
                report(job, .pastEnd(total: total))
            default:
                report(job, .stopped("Real-Debrid returned HTTP \(status).", resume: nil))
            }
        case .segment(let id, let name):
            switch status {
            case 200, 206:
                let target = OfflineStore.streamFolder(id).appendingPathComponent(name)
                try? fm.createDirectory(at: OfflineStore.streamFolder(id), withIntermediateDirectories: true)
                try? fm.removeItem(at: target)
                do { try fm.moveItem(at: location, to: target); report(job, .saved(total: 0)) } catch {
                    report(job, .refused("This iPhone is full, or the download couldn’t be saved. Free some space, then try again."))
                }
            case 429:
                report(job, .limited(seconds: OfflineStore.waitFor(http)))
            case 401, 403, 404, 410:
                report(job, .relink)
            default:
                report(job, .stopped("The stream answered HTTP \(status).", resume: nil))
            }
        }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        guard let error, let job = Self.parse(task.taskDescription) else { return }
        // Cancelled by the app (a deleted download): nothing to report.
        if (error as? URLError)?.code == .cancelled { return }
        let resume = (error as NSError).userInfo[NSURLSessionDownloadTaskResumeData] as? Data
        report(job, .stopped(error.localizedDescription, resume: resume))
    }

    func urlSessionDidFinishEvents(forBackgroundURLSession session: URLSession) {
        Task { @MainActor in
            let done = OfflineStore.shared.backgroundCompletion
            OfflineStore.shared.backgroundCompletion = nil
            done?()
        }
    }
}
