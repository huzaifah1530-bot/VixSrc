import Foundation
import CryptoKit

/// Settings › Playback › Quick Resume. On unless the viewer turns it off.
enum ResumeCacheSetting {
    static let key = "vela_resume_cache"
    static var enabled: Bool {
        UserDefaults.standard.object(forKey: key) == nil ? true : UserDefaults.standard.bool(forKey: key)
    }
}

/// One episode or movie that can be resumed from disk: where it is kept and when it was last used.
struct ResumeCacheEntry: Codable, Sendable {
    /// The watch-progress id: "movie:<tmdb>" or "tv:<tmdb>:<season>:<episode>" (anime uses season 1).
    var key: String
    /// Folder name under the cache root.
    var dir: String
    var created: Date
    /// When it was saved or last played. Entries unused for three days are deleted.
    var lastUsed: Date
    /// Where the viewer left, in seconds.
    var position: Double
    var bytes: Int64
    /// When what is in it was last written down (the time Settings shows).
    var savedAt: Date? = nil
    /// "hls" (also what an entry without this field is) or "remux" (a Torrentio file made into segments on the phone).
    var kind: String?
}

/// One Quick Resume copy, as Settings lists it.
struct SavedCopy: Identifiable, Sendable {
    let key: String
    /// Empty when the title isn't known (saved by an older version).
    let title: String
    let art: URL?
    let savedAt: Date
    let bytes: Int64
    var id: String { key }

    /// "S2 · E4" for an episode, nil for a movie.
    var episode: String? {
        let parts = key.split(separator: ":")
        guard parts.count == 4, parts[0] == "tv" else { return nil }
        return "S\(parts[2]) · E\(parts[3])"
    }
}

/// The title and picture of what was saved, kept apart from the entries: a playback names the title before (and
/// however) its entry is made.
private struct TitleInfo: Codable {
    var title: String
    var art: URL?
    var at: Date
}

/// What a cached stream is made of, kept next to its files.
struct ResumeCacheManifest: Codable, Sendable {
    /// The playlist the player starts from ("m.m3u8").
    var master = "m.m3u8"
    /// File name → Content-Type the origin sent (some hosts disguise segments, so the extension isn't enough).
    var types: [String: String] = [:]
    /// Media playlist name → length of each of its segments in seconds, to find the segment at a position.
    var durations: [String: [Double]] = [:]
    /// The media playlist the player last took segments from ("v1.m3u8"): the quality the viewer was watching.
    var played: String?
    /// Each variant's bandwidth and size when saved ("5000000|1920x1080"), to tell the same stream from another one.
    var variantInfo: [String: String] = [:]
    /// Which source the segments came from (server, source name, Sub/Dub, quality). Segments are stored by position,
    /// so another source's would play as if they were this one's. Not the address: tokens change on every resolve,
    /// and a reload must still reuse what was saved. Nil for copies saved before it was recorded.
    var source: String?
}

/// The resume cache on disk: what the player had buffered when the viewer left, so the same episode starts at once
/// next time. Segments are HLS segments exactly as the host sent them. Subtitles are not kept.
///
/// - One entry per episode or movie; playing it again replaces it.
/// - An entry nobody has watched for three days is deleted, and so is one whose title is removed from the
///   watch history.
/// - Lives in the Caches folder, so iOS may also clear it when it needs the space.
final class ResumeCacheStore: @unchecked Sendable {
    static let shared = ResumeCacheStore()

    static let maxAge: TimeInterval = 3 * 24 * 3600
    /// Over this much, the least recently used entries go.
    static let maxTotalBytes: Int64 = 600 * 1024 * 1024

    private let lock = NSLock()
    private let root: URL
    private var index: [String: ResumeCacheEntry] = [:]
    private var info: [String: TitleInfo] = [:]

    private init() {
        let base = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first
            ?? URL(fileURLWithPath: NSTemporaryDirectory())
        root = base.appendingPathComponent("ResumeCache", isDirectory: true)
        try? FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        if let data = try? Data(contentsOf: indexURL), let list = try? JSONDecoder().decode([ResumeCacheEntry].self, from: data) {
            index = Dictionary(list.map { ($0.key, $0) }, uniquingKeysWith: { a, _ in a })
        }
        if let data = try? Data(contentsOf: infoURL), let saved = try? JSONDecoder().decode([String: TitleInfo].self, from: data) {
            info = saved
        }
    }

    private var infoURL: URL { root.appendingPathComponent("info.json") }

    private func saveInfoLocked() {
        guard let data = try? JSONEncoder().encode(info) else { return }
        try? data.write(to: infoURL, options: .atomic)
    }

    // MARK: Settings

    /// Names a title for the list in Settings.
    func describe(key: String, title: String, art: URL?) {
        lock.lock()
        defer { lock.unlock() }
        info[key] = TitleInfo(title: title, art: art ?? info[key]?.art, at: Date())
        saveInfoLocked()
    }

    /// Every copy that can be played from, newest first.
    func list() -> [SavedCopy] {
        lock.lock()
        let entries = Array(index.values)
        let names = info
        lock.unlock()
        var out: [SavedCopy] = []
        for entry in entries {
            let folder = folder(entry)
            if entry.kind == "file" {
                guard FileManager.default.fileExists(atPath: folder.appendingPathComponent("file.json").path) else { continue }
            } else {
                guard manifest(for: entry)?.played != nil else { continue }
            }
            out.append(SavedCopy(key: entry.key, title: names[entry.key]?.title ?? "", art: names[entry.key]?.art,
                                 savedAt: entry.savedAt ?? entry.lastUsed, bytes: Self.size(of: folder)))
        }
        return out.sorted { $0.savedAt > $1.savedAt }
    }

    /// The viewer deleted this one: the copy and its name.
    func delete(key: String) {
        lock.lock()
        defer { lock.unlock() }
        removeLocked(key)
        info[key] = nil
        saveInfoLocked()
    }

    private var indexURL: URL { root.appendingPathComponent("index.json") }

    // MARK: Lookup

    /// The entry for `key`, unless it has expired or its files are gone.
    func entry(for key: String) -> ResumeCacheEntry? {
        lock.lock()
        defer { lock.unlock() }
        guard let entry = index[key] else { return nil }
        if Date().timeIntervalSince(entry.lastUsed) > Self.maxAge || !FileManager.default.fileExists(atPath: folder(entry).path) {
            removeLocked(key)
            return nil
        }
        return entry
    }

    func folder(_ entry: ResumeCacheEntry) -> URL { root.appendingPathComponent(entry.dir, isDirectory: true) }

    /// The entry for `key`, made (with an empty folder) when there is none. Marks it as used now.
    func open(key: String, kind: String = "hls", position: Double) -> ResumeCacheEntry {
        lock.lock()
        defer { lock.unlock() }
        // An entry of the other kind (the same episode through a different server) is replaced, not mixed.
        if let existing = index[key], (existing.kind ?? "hls") != kind {
            try? FileManager.default.removeItem(at: folder(existing))
            index[key] = nil
        }
        var entry = index[key] ?? ResumeCacheEntry(key: key, dir: Self.folderName(for: key) + "-" + String(UUID().uuidString.prefix(8)), created: Date(), lastUsed: Date(),
                                                  position: position, bytes: 0, kind: kind)
        entry.lastUsed = Date()
        entry.position = position
        try? FileManager.default.createDirectory(at: folder(entry), withIntermediateDirectories: true)
        index[key] = entry
        saveIndexLocked()
        return entry
    }

    func update(_ entry: ResumeCacheEntry) {
        lock.lock()
        defer { lock.unlock() }
        // Only while it is still the episode's entry: a newer session may have replaced it.
        guard index[entry.key]?.dir == entry.dir else { return }
        var saved = entry
        saved.savedAt = Date()
        index[entry.key] = saved
        saveIndexLocked()
    }

    // MARK: Manifest

    func manifest(for entry: ResumeCacheEntry) -> ResumeCacheManifest? {
        guard let data = try? Data(contentsOf: folder(entry).appendingPathComponent("manifest.json")) else { return nil }
        return try? JSONDecoder().decode(ResumeCacheManifest.self, from: data)
    }

    func saveManifest(_ manifest: ResumeCacheManifest, for entry: ResumeCacheEntry) {
        guard let data = try? JSONEncoder().encode(manifest) else { return }
        try? data.write(to: folder(entry).appendingPathComponent("manifest.json"), options: .atomic)
    }

    // MARK: Deleting

    /// Removes `entry`, unless a newer session has already replaced it (then only its own folder goes).
    func remove(_ entry: ResumeCacheEntry) {
        lock.lock()
        defer { lock.unlock() }
        if index[entry.key]?.dir == entry.dir {
            removeLocked(entry.key)
        } else {
            try? FileManager.default.removeItem(at: folder(entry))
        }
    }

    func remove(key: String) {
        lock.lock()
        removeLocked(key)
        lock.unlock()
    }

    /// Everything under a show ("tv:<tmdb>:"), for when it is taken out of the watch history.
    func remove(prefix: String) {
        lock.lock()
        for key in index.keys where key.hasPrefix(prefix) { removeLocked(key) }
        lock.unlock()
    }

    func removeAll() {
        lock.lock()
        for key in Array(index.keys) { removeLocked(key) }
        // Anything in the folder that the index doesn't know about (a crash while it was being made).
        if let leftovers = try? FileManager.default.contentsOfDirectory(at: root, includingPropertiesForKeys: nil) {
            for url in leftovers where url.lastPathComponent != "index.json" { try? FileManager.default.removeItem(at: url) }
        }
        info.removeAll()
        lock.unlock()
    }

    /// Entries not used for three days, folders no entry owns, and the oldest entries once over the size limit.
    func purge() {
        lock.lock()
        defer { lock.unlock() }
        let now = Date()
        for (key, entry) in index where now.timeIntervalSince(entry.lastUsed) > Self.maxAge { removeLocked(key) }
        if let folders = try? FileManager.default.contentsOfDirectory(at: root, includingPropertiesForKeys: nil) {
            let owned = Set(index.values.map(\.dir))
            for url in folders where url.lastPathComponent != "index.json" && url.lastPathComponent != "info.json" && !owned.contains(url.lastPathComponent) {
                try? FileManager.default.removeItem(at: url)
            }
        }
        // Names of titles with nothing saved, once older than any copy could be.
        let stale = info.filter { index[$0.key] == nil && now.timeIntervalSince($0.value.at) > Self.maxAge }
        if !stale.isEmpty {
            for key in stale.keys { info[key] = nil }
            saveInfoLocked()
        }
        trimToSizeLocked(keeping: nil)
    }

    /// After an entry was saved: the least recently used go until the total fits.
    func trimToSize(keeping key: String) {
        lock.lock()
        trimToSizeLocked(keeping: key)
        lock.unlock()
    }

    var totalBytes: Int64 {
        lock.lock()
        defer { lock.unlock() }
        return index.values.reduce(0) { $0 + Self.size(of: folder($1)) }
    }

    var isEmpty: Bool {
        lock.lock()
        defer { lock.unlock() }
        return index.isEmpty
    }

    // MARK: Private (call with `lock` held)

    private func removeLocked(_ key: String) {
        if let entry = index.removeValue(forKey: key) {
            try? FileManager.default.removeItem(at: folder(entry))
            saveIndexLocked()
        }
    }

    private func trimToSizeLocked(keeping key: String?) {
        var sizes = index.mapValues { Self.size(of: folder($0)) }
        var total = sizes.values.reduce(0, +)
        guard total > Self.maxTotalBytes else { return }
        for entry in index.values.sorted(by: { $0.lastUsed < $1.lastUsed }) where entry.key != key {
            guard total > Self.maxTotalBytes else { break }
            total -= sizes[entry.key] ?? 0
            sizes[entry.key] = nil
            removeLocked(entry.key)
        }
    }

    private func saveIndexLocked() {
        guard let data = try? JSONEncoder().encode(Array(index.values)) else { return }
        try? data.write(to: indexURL, options: .atomic)
    }

    static func size(of folder: URL) -> Int64 {
        guard let files = FileManager.default.enumerator(at: folder, includingPropertiesForKeys: [.fileSizeKey]) else { return 0 }
        var total: Int64 = 0
        for case let url as URL in files {
            total += Int64((try? url.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? 0)
        }
        return total
    }

    private static func folderName(for key: String) -> String {
        SHA256.hash(data: Data(key.utf8)).prefix(10).map { String(format: "%02x", $0) }.joined()
    }
}
