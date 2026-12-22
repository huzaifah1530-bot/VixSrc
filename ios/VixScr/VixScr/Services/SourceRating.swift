import Foundation

/// How a Torrentio file is rated and ranked in the source list. Mirrors desktop/src/shared/sourceRating.ts;
/// ios/ParityTests checks both give the same answers (desktop/scripts/parity-vectors.ts). Foundation only, so the
/// parity package can compile this file on its own.
///
///   Quality 1-4   how much picture the file keeps for its resolution (resolution and bitrate, so how hard it was compressed)
///   Speed 1-4     how light the file is to stream: the lower its bitrate, the higher the rating
///   Usable        Mbps the viewer can count on, from the network type and what playback has measured
///   Recommended   the file that fits the usable speed and looks best

/// What the device is on. `lowData` is Low Data Mode or a constrained network.
enum ConnectionKind: String, Sendable, Codable {
    case wifi, cellular, lowData = "lowdata"
}

/// A source label read back into its parts ("1080p · BluRay · HEVC · DDP · 3.67 GB · Multi-language").
struct SourceFacts: Equatable, Sendable {
    var resolution: String
    /// 480, 720, 1080, 2160, or 0 when unknown.
    var height: Int
    var hdr: Bool
    var release: String?
    var codec: String?
    var audio: String?
    var size: String?
    var multiLanguage: Bool
}

struct QualityRating: Equatable, Sendable {
    var level: Int
    /// No bitrate to go on: rated from the resolution and release alone.
    var estimated: Bool
    /// The bitrate as H.264 would need it.
    var equivalentMbps: Double?
    /// Bitrate over what a good encode of this resolution takes.
    var ratio: Double?
}

/// One file to rank.
struct RankInput: Sendable {
    var name: String
    var mbps: Double?
    /// Above a Vela Tunnel password's cap: never recommended.
    var capped = false
    /// Plays in the player the viewer uses and has its segments found: wins ties.
    var preferred = false
}

enum SourceRating {
    static let qualityWords = ["Low", "Fair", "Good", "Excellent"]
    static let speedWords = ["Heavy", "Moderate", "Fast", "Very fast"]

    private static let releases: Set<String> = ["BluRay", "BRRip", "WEB-DL", "WEBRip", "WEB", "HDTV", "DVDRip"]
    private static let codecs: Set<String> = ["H.264", "HEVC", "AV1"]
    /// What a good encode of each resolution takes, in Mbps of H.264.
    private static let referenceMbps: [Int: Double] = [480: 2, 720: 4, 1080: 8, 2160: 25]
    /// HEVC and AV1 keep the same picture at a lower bitrate, so their bitrate counts for more.
    private static let codecFactor: [String: Double] = ["H.264": 1, "HEVC": 1.4, "AV1": 1.7]

    /// What a connection is assumed to give before anything has been measured.
    static func defaultMbps(_ kind: ConnectionKind) -> Double {
        switch kind {
        case .wifi: return 50
        case .cellular: return 10
        case .lowData: return 4
        }
    }
    /// The share of the connection one stream may count on: mobile data and Low Data Mode swing more than Wi-Fi.
    static func share(_ kind: ConnectionKind) -> Double { kind == .wifi ? 0.8 : 0.6 }
    /// A file's average bitrate understates its busy scenes.
    static let peakFactor = 1.5

    private static func matches(_ pattern: String, _ text: String) -> Bool {
        text.range(of: pattern, options: [.regularExpression, .caseInsensitive]) != nil
    }

    static func parse(_ name: String) -> SourceFacts {
        let parts = name.components(separatedBy: " · ").map { $0.trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty }
        let resolution = parts.first ?? "Unknown quality"
        var facts = SourceFacts(
            resolution: resolution,
            height: matches("4K|2160", resolution) ? 2160 : matches("1080", resolution) ? 1080
                : matches("720", resolution) ? 720 : matches("480", resolution) ? 480 : 0,
            hdr: matches("HDR|\\bDV\\b", resolution),
            release: nil, codec: nil, audio: nil, size: nil, multiLanguage: false)
        for part in parts.dropFirst() {
            if releases.contains(part) {
                if facts.release == nil { facts.release = part }
            } else if codecs.contains(part) {
                if facts.codec == nil { facts.codec = part }
            } else if matches("^[\\d.]+\\s*[KMGT]B$", part) {
                if facts.size == nil { facts.size = part }
            } else if part == "Multi-language" {
                facts.multiLanguage = true
            } else if facts.audio == nil {
                facts.audio = part
            }
        }
        return facts
    }

    private static func known(_ mbps: Double?) -> Double? {
        guard let mbps, mbps.isFinite, mbps > 0 else { return nil }
        return mbps
    }

    static func rateQuality(_ facts: SourceFacts, mbps: Double?) -> QualityRating {
        let ceiling = facts.height == 480 ? 2 : facts.height == 720 ? 3 : 4
        let lowRelease = facts.release == "HDTV" || facts.release == "DVDRip"
        func cap(_ level: Int) -> Int { max(1, min(level, ceiling, lowRelease ? 2 : 4)) }
        guard let mbps = known(mbps) else {
            return QualityRating(level: cap(3), estimated: true, equivalentMbps: nil, ratio: nil)
        }
        let equivalent = mbps * (facts.codec.flatMap { codecFactor[$0] } ?? 1)
        let ratio = equivalent / (referenceMbps[facts.height] ?? referenceMbps[720] ?? 4)
        let level = ratio >= 1 ? 4 : ratio >= 0.6 ? 3 : ratio >= 0.35 ? 2 : 1
        return QualityRating(level: cap(level), estimated: false, equivalentMbps: equivalent, ratio: ratio)
    }

    /// 4 = light (4 Mbps or less), 3 = up to 8, 2 = up to 15, 1 = heavier. Nil when the bitrate isn't known.
    static func rateSpeed(_ mbps: Double?) -> Int? {
        guard let mbps = known(mbps) else { return nil }
        return mbps <= 4 ? 4 : mbps <= 8 ? 3 : mbps <= 15 ? 2 : 1
    }

    /// Mbps of file bitrate (peak included) the connection can carry. `measured` is what playback saw, if anything.
    static func usableMbps(_ kind: ConnectionKind, measured: Double? = nil) -> Double {
        (known(measured) ?? defaultMbps(kind)) * share(kind)
    }

    /// Whether a file with this average bitrate is expected to play without stalling. Unknown bitrates get the benefit of the doubt.
    static func fits(_ mbps: Double?, usable: Double) -> Bool {
        guard let mbps = known(mbps) else { return true }
        return mbps * peakFactor <= usable
    }

    /// Indexes of `items`, most recommended first (capped files left out). Files that fit the connection come first,
    /// the biggest picture first (4K above 1080p and so on), then the better-rated one, then the one that suits the
    /// player, then the lighter file. Files that don't fit follow, the nearest to fitting first.
    static func recommendedOrder(_ items: [RankInput], usable: Double) -> [Int] {
        struct Row {
            let index: Int
            let facts: SourceFacts
            let quality: Int
            let fits: Bool
            let mbps: Double
            let preferred: Bool
        }
        let rows = items.enumerated().compactMap { index, item -> Row? in
            guard !item.capped else { return nil }
            let facts = parse(item.name)
            return Row(index: index, facts: facts, quality: rateQuality(facts, mbps: item.mbps).level,
                       fits: fits(item.mbps, usable: usable), mbps: known(item.mbps) ?? .infinity, preferred: item.preferred)
        }
        return rows.sorted { a, b in
            if a.fits != b.fits { return a.fits }
            if !a.fits { return a.mbps != b.mbps ? a.mbps < b.mbps : a.index < b.index }
            if a.facts.height != b.facts.height { return a.facts.height > b.facts.height }
            if a.quality != b.quality { return a.quality > b.quality }
            if a.facts.hdr != b.facts.hdr { return !a.facts.hdr }
            if a.preferred != b.preferred { return a.preferred }
            if a.mbps != b.mbps { return a.mbps < b.mbps }
            return a.index < b.index
        }.map(\.index)
    }
}
