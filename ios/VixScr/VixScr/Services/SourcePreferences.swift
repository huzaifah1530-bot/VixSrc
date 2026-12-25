import Foundation

/// The source a viewer last chose for a movie or show.
struct SourcePreference: Codable, Equatable, Sendable {
    /// Address of the server the source belongs to (`SourcePreferences.serverKey`).
    /// Not its id: ids differ between devices until they first sync.
    let server: String
    /// The source's menu label, e.g. "1080p · WEB · H.264 · DDP · 3.67 GB".
    let name: String
    /// Release and file name (Torrentio), or "".
    let release: String
    /// Always play what is recommended for this connection, not one particular file. `name` and `release` stay as the
    /// file that was playing. Nil for the usual "this file".
    var recommended: Bool? = nil
}

/// Remembered sources: one per movie or show, not per episode. Each episode
/// has its own list of files, so the player picks the one closest to that
/// choice: the same release group first (same encoder, same settings), then
/// the same resolution, source (BluRay, WEB-DL…), codec and audio.
/// Mirrors the desktop app (shared/sourceMatch.ts). Synced with the
/// computer and Vela Cloud through `SyncEngine`.
enum SourcePreferences {
    private static let storageKey = "vela_source_prefs"
    /// Same cap as the desktop: the cloud document has a size limit.
    private static let maxEntries = 200

    /// A server's address as both apps compare it.
    static func serverKey(_ base: String) -> String {
        var key = base.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        while key.hasSuffix("/") { key.removeLast() }
        return key
    }

    /// Every remembered source, by title key.
    static func all() -> [String: SourcePreference] { stored().entries }

    /// Replaces them all (from sync), oldest first.
    static func replaceAll(_ list: [(String, SourcePreference)]) {
        var value = Stored()
        for (key, preference) in list.suffix(maxEntries) {
            value.entries[key] = preference
            value.order.removeAll { $0 == key }
            value.order.append(key)
        }
        guard value.entries != stored().entries else { return }
        if let data = try? JSONEncoder().encode(value) { UserDefaults.standard.set(data, forKey: storageKey) }
    }

    private struct Stored: Codable {
        var entries: [String: SourcePreference] = [:]
        /// Oldest first, so the list can be trimmed.
        var order: [String] = []
    }

    private static func stored() -> Stored {
        guard let data = UserDefaults.standard.data(forKey: storageKey),
              let value = try? JSONDecoder().decode(Stored.self, from: data) else { return Stored() }
        return value
    }

    /// `titleKey` is "movie:<tmdbId>" or "tv:<tmdbId>".
    static func load(_ titleKey: String) -> SourcePreference? {
        stored().entries[titleKey]
    }

    static func save(_ preference: SourcePreference, for titleKey: String) {
        var value = stored()
        value.entries[titleKey] = preference
        value.order.removeAll { $0 == titleKey }
        value.order.append(titleKey)
        while value.order.count > maxEntries { value.entries[value.order.removeFirst()] = nil }
        if let data = try? JSONEncoder().encode(value) { UserDefaults.standard.set(data, forKey: storageKey) }
    }

    /// Release group: "…WEB.H264-CAKES[EZTVx.to].mkv" → "cakes".
    static func releaseGroup(_ release: String) -> String? {
        let last = release.split(whereSeparator: \.isWhitespace).last.map(String.init) ?? ""
        guard let regex = try? NSRegularExpression(pattern: "-([a-z0-9]+)(?:\\[[^\\]]*\\])?(?:\\.[a-z0-9]{2,4})?$",
                                                   options: [.caseInsensitive]),
              let match = regex.firstMatch(in: last, range: NSRange(last.startIndex..., in: last)),
              let range = Range(match.range(at: 1), in: last) else { return nil }
        return last[range].lowercased()
    }

    /// Label parts that describe the encode ("1080p", "WEB-DL", "H.264", "DDP"), not the size.
    private static func traits(_ name: String) -> [String] {
        name.components(separatedBy: " · ")
            .map { $0.trimmingCharacters(in: .whitespaces).lowercased() }
            .filter { !$0.isEmpty && $0.range(of: "^[\\d.]+\\s*[kmgt]b$", options: .regularExpression) == nil }
    }

    /// How much a source resembles `preference`; 0 means not at all.
    static func similarity(name: String, release: String, to preference: SourcePreference) -> Int {
        if !preference.release.isEmpty, preference.release == release { return 1000 }
        var score = 0
        if !preference.release.isEmpty, let group = releaseGroup(preference.release),
           !release.isEmpty, releaseGroup(release) == group { score += 100 }
        let mine = traits(preference.name), theirs = traits(name)
        if let first = mine.first, first == theirs.first { score += 30 } // resolution
        for trait in theirs.dropFirst() where mine.dropFirst().contains(trait) { score += 5 }
        if preference.name == name { score += 10 }
        return score
    }

    /// Index of the source closest to `preference` (the better-ranked one on
    /// a tie), or nil when none resembles it.
    static func closest(in sources: [StreamURLExtractor.ResolvedStream], to preference: SourcePreference?) -> Int? {
        guard let preference else { return nil }
        var best: Int?
        var bestScore = 0
        for (index, source) in sources.enumerated() {
            let score = similarity(name: source.name, release: source.release, to: preference)
            if score > bestScore { best = index; bestScore = score }
        }
        return best
    }
}
