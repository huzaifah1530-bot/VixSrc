import Foundation

/// One row of the source list.
struct SourceMenuEntry: Identifiable, Equatable {
    /// Index in the view model's `nativeSources`.
    let id: Int
    let title: String
    /// The file's bitrate ("8.4 Mbps"), kept apart from the title so it stays in view while a long title scrolls.
    let trailing: String?
    let section: String
    /// A file the viewer's Vela Tunnel password is capped below: shown, but it only explains why it can't play.
    var unavailable = false
}

/// Entries under one heading.
struct SourceMenuGroup: Identifiable {
    let title: String
    var rows: [SourceMenuEntry]
    var id: String { title }
}

/// How Torrentio's files are listed: the one the viewer last used (or the closest to it), then the files
/// segments can be found in, then the ones they can't. Other servers' sources are one plain list.
enum SourceMenu {
    static let plain = "Source"
    static let lastUsed = "Last used"
    static let closestMatch = "Closest match"
    static let supported = "Segments supported"
    static let unsupported = "Segments not supported"
    /// Files above a capped Vela Tunnel password's bandwidth. Always last.
    static let unavailable = "Unavailable"

    static func bitrateText(_ mbps: Double?) -> String? {
        guard let mbps, mbps.isFinite, mbps > 0 else { return nil }
        return mbps < 10 ? String(format: "%.1f Mbps", mbps) : String(format: "%.0f Mbps", mbps)
    }

    /// Whether the viewer's recorded segments can be found in this file as things stand: in Apple's player
    /// for a codec it takes, and otherwise (mpv) by reading the file a second time, which works for any file
    /// with sound unless "Find segments in mpv" is off. (Segments recorded by picture alone can't be found
    /// in a file whose picture can't be read, which is only known once the file is open.)
    static func segmentsSupported(_ source: StreamURLExtractor.ResolvedStream) -> Bool {
        if RemuxService.enabled, source.appleCompatible == true { return true }
        return SegmentScanSetting.current != .off
    }

    /// `remembered`: the source last chosen for this title on this server, if any.
    static func entries(for sources: [StreamURLExtractor.ResolvedStream], remembered: SourcePreference?) -> [SourceMenuEntry] {
        func entry(_ index: Int, _ section: String) -> SourceMenuEntry {
            SourceMenuEntry(id: index, title: sources[index].name, trailing: bitrateText(sources[index].bitrateMbps), section: section, unavailable: sources[index].capped)
        }
        // Only Torrentio's files know whether Apple's player takes them.
        guard sources.contains(where: { $0.appleCompatible != nil }) else {
            return sources.indices.map { entry($0, plain) }
        }
        var result: [SourceMenuEntry] = []
        var featured: Int?
        if let remembered, let index = SourcePreferences.closest(in: sources, to: remembered), !sources[index].capped {
            let same = SourcePreferences.similarity(name: sources[index].name, release: sources[index].release, to: remembered) >= 1000
            featured = index
            result.append(entry(index, same ? lastUsed : closestMatch))
        }
        let rest = sources.indices.filter { $0 != featured && !sources[$0].capped }
        result += rest.filter { segmentsSupported(sources[$0]) }.map { entry($0, supported) }
        result += rest.filter { !segmentsSupported(sources[$0]) }.map { entry($0, unsupported) }
        result += sources.indices.filter { sources[$0].capped }.map { entry($0, unavailable) }
        return result
    }
}
