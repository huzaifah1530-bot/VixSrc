import Foundation

/// Reads an HLS playlist and rewrites it so every file it points at goes through the local cache server, under a name
/// that depends only on where the file sits in the playlist (not on its address). The same episode therefore has the
/// same names every time, even when the host hands out new signed addresses.
///
///   m.m3u8            the playlist the player starts from (master or media)
///   v<i>.m3u8         the i-th variant of a master;  r<j>.m3u8  the j-th audio/subtitle rendition
///   <stem>-s<n>.<ext> the n-th segment of the playlist <stem>;  <stem>-map<k>.<ext> init segments;  <stem>-key<k>.key keys
enum HLSPlaylist {
    enum Kind: Sendable { case playlist, segment, key, map }

    struct Ref: Sendable {
        let name: String
        let url: URL
        let kind: Kind
    }

    struct Parsed: Sendable {
        /// The playlist with local names in place of addresses.
        var text = ""
        var refs: [Ref] = []
        var isMaster = false
        /// A media playlist that ends (`#EXT-X-ENDLIST`). Live playlists aren't cached.
        var isComplete = false
        /// Media playlists: the length of each segment.
        var durations: [Double] = []
        /// Masters: the renditions that are subtitles or captions ("r1.m3u8"). They pass through but are never kept.
        var subtitleRenditions: Set<String> = []
        /// Masters: each variant's bandwidth and size ("5000000|1920x1080"), to tell whether it is the one that was saved.
        var variantInfo: [String: String] = [:]
        /// Why this playlist can't go through the cache, if it can't.
        var unsupported: String?
    }

    static let masterName = "m.m3u8"

    static func stem(of playlist: String) -> String {
        playlist.hasSuffix(".m3u8") ? String(playlist.dropLast(5)) : playlist
    }

    /// The playlist that lists a file: "v0-s12.ts" → "v0.m3u8"; the variants and renditions → the master.
    static func owner(of name: String) -> String {
        if name.hasSuffix(".m3u8") { return masterName }
        return String(name.prefix { $0 != "-" }) + ".m3u8"
    }

    static func parse(_ source: String, base: URL, name: String) -> Parsed {
        var result = Parsed()
        let fileStem = stem(of: name)
        let lines = source.replacingOccurrences(of: "\r\n", with: "\n").components(separatedBy: "\n")
        result.isMaster = lines.contains { $0.hasPrefix("#EXT-X-STREAM-INF") }
        guard lines.first?.hasPrefix("#EXTM3U") == true else {
            result.unsupported = "not a playlist"
            return result
        }

        var out: [String] = []
        var variants = 0, renditions = 0, segments = 0, maps = 0, keys = 0
        var expectVariant = false
        var expectSegment = false
        var pendingInfo = ""

        func resolve(_ reference: String) -> URL? { URL(string: reference, relativeTo: base)?.absoluteURL }

        for raw in lines {
            let line = raw.trimmingCharacters(in: .whitespaces)
            if line.isEmpty { continue }
            if !line.hasPrefix("#") {
                // An address line: a variant, or a segment.
                guard let url = resolve(line) else { result.unsupported = "bad address"; return result }
                if expectVariant {
                    let local = "v\(variants).m3u8"
                    variants += 1
                    result.variantInfo[local] = pendingInfo
                    result.refs.append(Ref(name: local, url: url, kind: .playlist))
                    out.append(local)
                    expectVariant = false
                } else if expectSegment {
                    let local = "\(fileStem)-s\(segments).\(fileExtension(of: url, fallback: "ts"))"
                    segments += 1
                    result.refs.append(Ref(name: local, url: url, kind: .segment))
                    out.append(local)
                    expectSegment = false
                } else {
                    result.unsupported = "an address with no tag"
                    return result
                }
                continue
            }

            if line.hasPrefix("#EXT-X-STREAM-INF") {
                expectVariant = true
                pendingInfo = (attribute("BANDWIDTH", in: line) ?? "") + "|" + (attribute("RESOLUTION", in: line) ?? "")
                out.append(line)
            } else if line.hasPrefix("#EXTINF") {
                expectSegment = true
                result.durations.append(duration(of: line))
                out.append(line)
            } else if line.hasPrefix("#EXT-X-ENDLIST") {
                result.isComplete = true
                out.append(line)
            } else if line.hasPrefix("#EXT-X-BYTERANGE") || line.hasPrefix("#EXT-X-PART") || line.hasPrefix("#EXT-X-PRELOAD-HINT")
                        || line.hasPrefix("#EXT-X-I-FRAMES-ONLY") || line.hasPrefix("#EXT-X-DEFINE") {
                result.unsupported = String(line.prefix(24))
                return result
            } else if line.hasPrefix("#EXT-X-I-FRAME-STREAM-INF") || line.hasPrefix("#EXT-X-SESSION-KEY") {
                // Trick-play playlists and session keys aren't needed to play.
                continue
            } else if line.hasPrefix("#EXT-X-MEDIA:") {
                if let uri = attribute("URI", in: line) {
                    guard let url = resolve(uri) else { result.unsupported = "bad address"; return result }
                    let local = "r\(renditions).m3u8"
                    renditions += 1
                    let type = attribute("TYPE", in: line)
                    if type == "SUBTITLES" || type == "CLOSED-CAPTIONS" { result.subtitleRenditions.insert(local) }
                    result.refs.append(Ref(name: local, url: url, kind: .playlist))
                    out.append(replacing(attribute: "URI", in: line, with: local))
                } else {
                    out.append(line)
                }
            } else if line.hasPrefix("#EXT-X-KEY:") {
                let method = attribute("METHOD", in: line) ?? "NONE"
                if method == "NONE" {
                    out.append(line)
                } else if method == "AES-128", let uri = attribute("URI", in: line), let url = resolve(uri),
                          url.scheme == "http" || url.scheme == "https" {
                    let local = "\(fileStem)-key\(keys).key"
                    keys += 1
                    result.refs.append(Ref(name: local, url: url, kind: .key))
                    out.append(replacing(attribute: "URI", in: line, with: local))
                } else {
                    result.unsupported = "encryption \(method)"
                    return result
                }
            } else if line.hasPrefix("#EXT-X-MAP:") {
                guard let uri = attribute("URI", in: line), let url = resolve(uri) else {
                    result.unsupported = "bad init segment"
                    return result
                }
                guard attribute("BYTERANGE", in: line) == nil else { result.unsupported = "init segment byte range"; return result }
                let local = "\(fileStem)-map\(maps).\(fileExtension(of: url, fallback: "mp4"))"
                maps += 1
                result.refs.append(Ref(name: local, url: url, kind: .map))
                out.append(replacing(attribute: "URI", in: line, with: local))
            } else {
                out.append(line)
            }
        }
        result.text = out.joined(separator: "\n") + "\n"
        return result
    }

    /// The master with only one variant: what the viewer was watching, so the player doesn't pick a quality that
    /// was never saved. Renditions (separate sound, subtitles) stay when `available` says they were saved.
    static func master(_ text: String, keeping variant: String, available: (String) -> Bool) -> String {
        var kept: [String] = []
        var pending: String?
        var subtitleGroups = 0
        for line in text.components(separatedBy: "\n") {
            if line.hasPrefix("#EXT-X-STREAM-INF") {
                pending = line
            } else if let info = pending, !line.hasPrefix("#"), !line.isEmpty {
                if line == variant { kept.append(info); kept.append(line) }
                pending = nil
            } else if line.hasPrefix("#EXT-X-MEDIA:"), let uri = attribute("URI", in: line), !available(uri) {
                continue
            } else {
                if line.hasPrefix("#EXT-X-MEDIA:"), attribute("TYPE", in: line) == "SUBTITLES" { subtitleGroups += 1 }
                kept.append(line)
            }
        }
        // A variant may not name a subtitle group that no longer has members.
        if subtitleGroups == 0 {
            kept = kept.map { $0.hasPrefix("#EXT-X-STREAM-INF") ? removing(attribute: "SUBTITLES", from: $0) : $0 }
        }
        return kept.joined(separator: "\n")
    }
    /// The index of the segment that holds `seconds`, from the segment lengths.
    static func segment(at seconds: Double, in durations: [Double]) -> Int {
        var total = 0.0
        for (index, length) in durations.enumerated() {
            total += length
            if seconds < total { return index }
        }
        return max(0, durations.count - 1)
    }

    static func contentType(forName name: String) -> String {
        switch (name as NSString).pathExtension.lowercased() {
        case "m3u8": return "application/vnd.apple.mpegurl"
        case "ts": return "video/mp2t"
        case "m4s", "mp4", "m4v": return "video/mp4"
        case "m4a", "aac": return "audio/aac"
        case "vtt", "webvtt": return "text/vtt"
        default: return "application/octet-stream"
        }
    }

    // MARK: Helpers

    private static func fileExtension(of url: URL, fallback: String) -> String {
        let ext = url.pathExtension.lowercased()
        guard !ext.isEmpty, ext.count <= 5, ext.allSatisfy({ $0.isLetter || $0.isNumber }) else { return fallback }
        return ext
    }

    /// `#EXTINF:9.009,title` → 9.009
    private static func duration(of line: String) -> Double {
        guard let colon = line.firstIndex(of: ":") else { return 0 }
        let rest = line[line.index(after: colon)...]
        let number = rest.prefix { $0 != "," && !$0.isWhitespace }
        return Double(number) ?? 0
    }

    /// Where `KEY=value` or `KEY="value"` sits in a tag line: the start of the name, the value, and the end of the
    /// attribute. The name must start the list or follow a comma (so BANDWIDTH doesn't match AVERAGE-BANDWIDTH).
    private static func locate(_ key: String, in line: String) -> (start: String.Index, value: Range<String.Index>, end: String.Index, quoted: Bool)? {
        var from = line.startIndex
        while let found = line.range(of: key + "=", range: from..<line.endIndex) {
            from = found.upperBound
            if found.lowerBound > line.startIndex {
                let before = line[line.index(before: found.lowerBound)]
                if before != "," && before != ":" { continue }
            }
            let rest = line[found.upperBound...]
            if rest.hasPrefix("\"") {
                let inner = line.index(after: found.upperBound)
                guard let close = line[inner...].firstIndex(of: "\"") else { return nil }
                return (found.lowerBound, inner..<close, line.index(after: close), true)
            }
            let end = rest.firstIndex(of: ",") ?? line.endIndex
            return (found.lowerBound, found.upperBound..<end, end, false)
        }
        return nil
    }

    private static func attribute(_ key: String, in line: String) -> String? {
        locate(key, in: line).map { String(line[$0.value]) }
    }

    private static func replacing(attribute key: String, in line: String, with value: String) -> String {
        guard let spot = locate(key, in: line) else { return line }
        return String(line[line.startIndex..<spot.start]) + key + "=\"" + value + "\"" + String(line[spot.end...])
    }

    private static func removing(attribute key: String, from line: String) -> String {
        guard let spot = locate(key, in: line) else { return line }
        var head = String(line[line.startIndex..<spot.start])
        var tail = String(line[spot.end...])
        if tail.hasPrefix(",") { tail.removeFirst() } else if head.hasSuffix(",") { head.removeLast() }
        return head + tail
    }
}