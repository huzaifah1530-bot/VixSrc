import Foundation

/// How a Torrentio file is rated and ranked in the source list. Mirrors desktop/src/shared/sourceRating.ts;
/// ios/ParityTests checks both give the same answers (desktop/scripts/parity-vectors.ts). Foundation only, so the
/// parity package can compile this file on its own.
///
///   Quality 1-4   how much picture the file keeps for its resolution (resolution and bitrate, so how hard it was compressed)
///   Speed 1-4     how light the file is to stream: the lower its bitrate, the higher the rating
///   Usable        Mbps the viewer can count on, from the network type and what playback has measured
///   Recommended   the file that fits the usable speed and looks best

/// How the file reaches the phone: through the user's Vela Tunnel, or straight from Real-Debrid.
enum StreamRoute: String, Sendable { case tunnel, direct }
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

    /// What a connection is assumed to give before anything has been measured. Through a Vela Tunnel the limit is the
    /// upload speed at home, which is often modest, so less is assumed there.
    static func defaultMbps(_ kind: ConnectionKind, route: StreamRoute = .direct) -> Double {
        let base: Double
        switch kind {
        case .wifi: base = 50
        case .cellular: base = 10
        case .lowData: base = 4
        }
        return route == .tunnel ? min(base, tunnelDefaultMbps) : base
    }
    static let tunnelDefaultMbps = 20.0
    /// The share of the connection one stream may count on: mobile data and Low Data Mode swing more than Wi-Fi.
    static func share(_ kind: ConnectionKind) -> Double { kind == .wifi ? 0.8 : 0.6 }
    /// A file's average bitrate understates its busy scenes.
    static let peakFactor = 1.5
    /// The most average bitrate worth recommending where data costs something: a 25 Mbps file is over 11 GB an hour.
    static func dataCap(_ kind: ConnectionKind) -> Double {
        switch kind {
        case .wifi: return .infinity
        case .cellular: return 6
        case .lowData: return 3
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

    /// 4 = light (4 Mbps or less), 3 = up to 8, 2 = up to 15, 1 = heavier. Nil when the bitrate isn't known.
    static func rateSpeed(_ mbps: Double?) -> Int? {
        guard let mbps = known(mbps) else { return nil }
        return mbps <= 4 ? 4 : mbps <= 8 ? 3 : mbps <= 15 ? 2 : 1
    }

    /// Mbps of file bitrate (busy scenes included) the connection can carry. `measured` is what a test download saw, if anything.
    static func usableMbps(_ kind: ConnectionKind, measured: Double? = nil, route: StreamRoute = .direct) -> Double {
        (known(measured) ?? defaultMbps(kind, route: route)) * share(kind)
    }
    /// The biggest average bitrate that is recommended: what the connection carries smoothly, and no more than data is worth spending on.
    static func budget(_ kind: ConnectionKind, usable: Double) -> Double {
        min(usable / peakFactor, dataCap(kind))
    }
    /// Whether a file with this average bitrate is within the budget. Unknown bitrates get the benefit of the doubt.
    static func fits(_ mbps: Double?, usable: Double, kind: ConnectionKind) -> Bool {
        guard let mbps = known(mbps) else { return true }
        return mbps <= budget(kind, usable: usable)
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
    static func recommendedOrder(_ items: [RankInput], usable: Double, kind: ConnectionKind, hdrDisplay: Bool) -> [Int] {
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
                       fits: fits(item.mbps, usable: usable, kind: kind),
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
    /// Bytes received so far, `ms` after the request was made. One entry for each piece of data that arrived.
    struct ThroughputSample: Equatable, Sendable {
        var ms: Double
        var bytes: Double
    }
    /// Time given to the connection to get up to speed, which is left out of the figure.
    static let rampMs = 500.0
    /// A download that finished faster than this is counted as if it had taken this long (it was at least that fast).
    static let minSpanMs = 200.0
    static let maxMeasuredMbps = 2000.0
    /// The speed the connection kept up, in Mbps, or nil when too little arrived to say. The first piece (and the first
    /// half second after it) is left out, since it only shows how long the server took to answer and the ramp-up. A
    /// download that came in under 1.5 seconds counts from its first piece.
    static func sustainedMbps(_ samples: [ThroughputSample]) -> Double? {
        guard samples.count >= 2, let first = samples.first, let last = samples.last else { return nil }
        var from = first
        if last.ms - first.ms >= 3 * rampMs {
            from = samples.first { $0.ms >= first.ms + rampMs } ?? first
        }
        let bytes = last.bytes - from.bytes
        guard bytes > 0 else { return nil }
        let ms = max(last.ms - from.ms, minSpanMs)
        return min(maxMeasuredMbps, bytes * 8 / 1_000_000 / (ms / 1000))
    }
}