import Foundation

/// One row of the source list.
struct SourceMenuEntry: Identifiable, Equatable {
    /// Unique in the list: a file can be listed twice (as Recommended, and among all files).
    let id: String
    /// Index in the view model's `nativeSources`.
    let index: Int
    /// The file's whole label ("1080p · BluRay · HEVC · 3.67 GB").
    let name: String
    /// The first line of a Torrentio row: the resolution ("1080p"). For other servers' sources, the whole name.
    let title: String
    /// The second line: the size, and "Several languages" when the file has them ("3.7 GB"). Codecs, release type
    /// and bitrate are only on the source's own page, under Technical Details.
    let detail: String
    /// The file's bitrate ("8.4 Mbps"). Not shown in the list; kept for the source page's Technical Details.
    let mbpsText: String?
    let mbps: Double?
    let quality: Int
    let qualityEstimated: Bool
    /// Nil when the bitrate isn't known.
    let speed: Int?
    /// Whether the viewer's recorded segments can be found in this file.
    let segments: Bool
    let section: String
    /// Other servers' sources: just the name, no ratings.
    var isPlain = false
    /// The Recommended row: picking it keeps the title on whatever is recommended.
    var isRecommendedRow = false
    /// A file the viewer's Vela Tunnel password is capped below: shown, but it only explains why it can't play.
    var unavailable = false
}

/// Entries under one heading.
struct SourceMenuGroup: Identifiable {
    let title: String
    var rows: [SourceMenuEntry]
    var id: String { title }
}

/// How Torrentio's files are listed: the recommended file for this connection, the one the viewer last used (or the
/// closest to it), then every file from most to least recommended, then the ones a capped tunnel password rules
/// out. Other servers' sources are one plain list.
enum SourceMenu {
    static let plain = "Source"
    static let recommended = "Recommended"
    static let lastUsed = "Last Used"
    static let closestMatch = "Closest Match"
    static let allFiles = "All Sources"
    /// Files above a capped Vela Tunnel password's bandwidth. Always last.
    static let unavailable = "Unavailable"

    /// A source's name as the viewer sees it: sites call their alternative streams "Server1", "Server2", which beside
    /// the Server setting reads as a second list of servers, so they're shown as "Stream 1", "Stream 2".
    static func shownName(_ name: String) -> String {
        let trimmed = name.trimmingCharacters(in: .whitespaces)
        guard trimmed.lowercased().hasPrefix("server") else { return name }
        let number = trimmed.dropFirst("server".count).trimmingCharacters(in: .whitespaces)
        guard !number.isEmpty, number.allSatisfy(\.isNumber) else { return name }
        return "Stream \(number)"
    }

    /// A size with one decimal at most: "3.67 GB" becomes "3.7 GB", "12.4 GB" becomes "12 GB".
    static func sizeText(_ raw: String?) -> String? {
        guard let raw else { return nil }
        let parts = raw.split(separator: " ")
        guard parts.count == 2, let value = Double(parts[0]), value.isFinite, value > 0 else { return raw }
        let unit = String(parts[1])
        if value >= 10 { return "\(Int(value.rounded())) \(unit)" }
        let text = String(format: "%.1f", value)
        return (text.hasSuffix(".0") ? String(text.dropLast(2)) : text) + " " + unit
    }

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

    /// What `SourceRating.recommendedOrder` needs to know about each file.
    static func rankInputs(_ sources: [StreamURLExtractor.ResolvedStream]) -> [RankInput] {
        sources.map { RankInput(name: $0.name, mbps: $0.bitrateMbps, capped: $0.capped, preferred: segmentsSupported($0)) }
    }

    /// Indexes of `sources`, most recommended first; files over a tunnel password's cap are left out.
    static func recommendedOrder(_ sources: [StreamURLExtractor.ResolvedStream], connection: StreamConnection) -> [Int] {
        SourceRating.recommendedOrder(rankInputs(sources), kind: connection.kind, hdrDisplay: connection.hdrDisplay)
    }

    /// The file recommended for this connection, if any file can be played.
    static func recommendedIndex(in sources: [StreamURLExtractor.ResolvedStream], connection: StreamConnection) -> Int? {
        recommendedOrder(sources, connection: connection).first
    }

    /// `remembered`: the source last chosen for this title on this server, if any.
    static func entries(for sources: [StreamURLExtractor.ResolvedStream], remembered: SourcePreference?,
                        connection: StreamConnection) -> [SourceMenuEntry] {
        func make(_ index: Int, section: String, row: String, recommendedRow: Bool = false, plain: Bool = false) -> SourceMenuEntry {
            let source = sources[index]
            let facts = SourceRating.parse(source.name)
            let quality = SourceRating.rateQuality(facts, mbps: source.bitrateMbps)
            let detail = [sizeText(facts.size), facts.multiLanguage ? "Several languages" : nil]
                .compactMap { $0 }.joined(separator: " · ")
            return SourceMenuEntry(id: row, index: index, name: source.name, title: plain ? shownName(source.name) : facts.resolution, detail: detail,
                                   mbpsText: bitrateText(source.bitrateMbps), mbps: source.bitrateMbps,
                                   quality: quality.level, qualityEstimated: quality.estimated,
                                   speed: SourceRating.rateSpeed(source.bitrateMbps, kind: connection.kind), segments: segmentsSupported(source),
                                   section: section, isRecommendedRow: recommendedRow, unavailable: source.capped)
        }
        // Only Torrentio's files know whether Apple's player takes them.
        guard sources.contains(where: { $0.appleCompatible != nil }) else {
            return sources.indices.map { index in
                var entry = make(index, section: plain, row: "plain-\(index)", plain: true)
                entry.isPlain = true
                return entry
            }
        }
        var result: [SourceMenuEntry] = []
        let order = recommendedOrder(sources, connection: connection)
        if let top = order.first { result.append(make(top, section: recommended, row: "recommended", recommendedRow: true)) }
        if remembered?.recommended != true,
           let remembered, let index = SourcePreferences.closest(in: sources, to: remembered), !sources[index].capped {
            let same = SourcePreferences.similarity(name: sources[index].name, release: sources[index].release, to: remembered) >= 1000
            result.append(make(index, section: same ? lastUsed : closestMatch, row: "last"))
        }
        result += order.map { make($0, section: allFiles, row: "all-\($0)") }
        result += sources.indices.filter { sources[$0].capped }.map { make($0, section: unavailable, row: "capped-\($0)") }
        return result
    }
}
