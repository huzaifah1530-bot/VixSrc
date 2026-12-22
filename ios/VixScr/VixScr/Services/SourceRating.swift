import Foundation

/// How a Torrentio file is rated and ranked in the source list. Mirrors desktop/src/shared/sourceRating.ts;
/// ios/ParityTests checks both give the same answers (desktop/scripts/parity-vectors.ts). Foundation only, so the
/// parity package can compile this file on its own.
///
///   Quality 1-4   how much picture the file keeps for its resolution (resolution and bitrate, so how hard it was compressed)
///   Speed 1-4     how light the file is to stream: the lower its bitrate, the higher the rating, judged against the network
///                 type (the same file is lighter on Wi-Fi than on mobile data)
///   Recommended   the best-looking file within a fixed budget for the network type (about 10 Mbps on Wi-Fi, 2 on mobile data)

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
    static let speedWords = ["Heavy", "Regular", "Fast", "Very fast"]

    private static let releases: Set<String> = ["BluRay", "BRRip", "WEB-DL", "WEBRip", "WEB", "HDTV", "DVDRip"]
    private static let codecs: Set<String> = ["H.264", "HEVC", "AV1"]
    /// What a good encode of each resolution takes, in Mbps of H.264.
    private static let referenceMbps: [Int: Double] = [480: 2, 720: 4, 1080: 8, 2160: 25]
    /// HEVC and AV1 keep the same picture at a lower bitrate, so their bitrate counts for more.
    private static let codecFactor: [String: Double] = ["H.264": 1, "HEVC": 1.4, "AV1": 1.7]

    /// The most Mbps a file can have to reach each speed level: very fast (4), fast (3) and regular (2); heavier is 1.
    /// Mobile data and Low Data Mode are judged much harder than Wi-Fi, since the file has to arrive over a slow,
    /// costly link.
    static func speedLimits(_ kind: ConnectionKind) -> (veryFast: Double, fast: Double, regular: Double) {
        switch kind {
        case .wifi: return (5, 10, 30)
        case .cellular, .lowData: return (1.5, 3, 10)
        }
    }
    /// The biggest average bitrate worth recommending, in Mbps: about 10 on Wi-Fi, and 2 on mobile data or Low Data
    /// Mode, where every megabyte costs something. Files above it are only picked when nothing is under it.
    static func budget(_ kind: ConnectionKind) -> Double {
        switch kind {
        case .wifi: return 10
        case .cellular, .lowData: return 2
        }
    }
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

    /// 4 = very fast, 3 = fast, 2 = regular, 1 = heavy, for the network the file is watched on (see `speedLimits`).
    /// Nil when the bitrate isn't known.
    static func rateSpeed(_ mbps: Double?, kind: ConnectionKind) -> Int? {
        guard let mbps = known(mbps) else { return nil }
        let limits = speedLimits(kind)
        return mbps <= limits.veryFast ? 4 : mbps <= limits.fast ? 3 : mbps <= limits.regular ? 2 : 1
    }
    /// Whether a file with this average bitrate is within the budget. Unknown bitrates get the benefit of the doubt.
    static func fits(_ mbps: Double?, kind: ConnectionKind) -> Bool {
        guard let mbps = known(mbps) else { return true }
        return mbps <= budget(kind)
    }
    private static let heightSteps = [480, 720, 1080, 2160]
    /// The resolution a file counts as: HDR on a screen that can't show it looks washed out, so it counts one step lower.
    static func effectiveHeight(_ facts: SourceFacts, hdrDisplay: Bool) -> Int {
        guard facts.hdr, !hdrDisplay, let step = heightSteps.firstIndex(of: facts.height), step > 0 else { return facts.height }
        return heightSteps[step - 1]
    }
    /// Indexes of `items`, most recommended first (capped files left out): the best picture that stays within the
    /// connection's budget. Files within it come first, the biggest picture first (4K above 1080p and so on, with HDR
    /// on a screen without HDR counted a step lower), then the better rated, then the one that suits the player, then
    /// the lighter file. AV1 goes last: many devices decode it in software. Files over the budget follow, the lightest first.
    static func recommendedOrder(_ items: [RankInput], kind: ConnectionKind, hdrDisplay: Bool) -> [Int] {
        struct Row {
            let index: Int
            let quality: Int
            let fits: Bool
            let height: Int
            let washedOut: Bool
            let avoid: Bool
            let mbps: Double
            let preferred: Bool
        }
        let rows = items.enumerated().compactMap { index, item -> Row? in
            guard !item.capped else { return nil }
            let facts = parse(item.name)
            return Row(index: index, quality: rateQuality(facts, mbps: item.mbps).level,
                       fits: fits(item.mbps, kind: kind),
                       height: effectiveHeight(facts, hdrDisplay: hdrDisplay),
                       washedOut: facts.hdr && !hdrDisplay, avoid: facts.codec == "AV1",
                       mbps: known(item.mbps) ?? .infinity, preferred: item.preferred)
        }
        return rows.sorted { a, b in
            if a.avoid != b.avoid { return !a.avoid }
            if a.fits != b.fits { return a.fits }
            if !a.fits { return a.mbps != b.mbps ? a.mbps < b.mbps : a.index < b.index }
            if a.height != b.height { return a.height > b.height }
            if a.quality != b.quality { return a.quality > b.quality }
            if a.washedOut != b.washedOut { return !a.washedOut }
            if a.preferred != b.preferred { return a.preferred }
            if a.mbps != b.mbps { return a.mbps < b.mbps }
            return a.index < b.index
        }.map(\.index)
    }
}
