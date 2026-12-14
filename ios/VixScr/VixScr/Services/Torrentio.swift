import Foundation

/// Torrentio (torrentio.strem.fun) through Real-Debrid. With the Real-Debrid
/// token in its config path, Torrentio lists only files Real-Debrid already
/// has cached. Each comes with a /resolve/ link that redirects to the direct
/// download, which Real-Debrid then converts to HLS for AVPlayer.
/// Mirrors desktop/src/main/resolvers/torrentio.ts.
enum Torrentio {
    struct Source: Sendable {
        let name: String
        /// Torrentio /resolve/ link. It contains the token: keep it in memory only.
        let url: URL
        /// H.264 (or untagged, usually H.264) video: Real-Debrid can stream
        /// it without re-encoding, so it starts quickly.
        var passthrough = true
        /// File extension of the release ("mkv", "mp4"…).
        var fileExtension = ""

        /// HEVC / AV1 MKV: Real-Debrid has to re-encode it for iPhone, which
        /// takes a minute or two to start.
        var needsReencode: Bool { !passthrough && !Torrentio.playsAsFile.contains(fileExtension) }
    }

    /// Containers AVPlayer opens directly (H.264 or HEVC video, AAC or Dolby audio).
    static let playsAsFile: Set<String> = ["mp4", "m4v", "mov"]

    static let base = "https://torrentio.strem.fun"
    // Remuxes are huge, Dolby Vision-only and 3D don't play properly, cam
    // copies aren't worth it. Uncached files are hidden.
    private static let options = "sort=qualitysize|qualityfilter=brremux,dolbyvision,threed,scr,cam|debridoptions=nodownloadlinks,nocatalog"
    private static let maxSources = 25
    private static let unplayable: Set<String> = ["avi", "wmv", "flv", "ts", "m2ts", "iso", "rar", "zip"]
    /// Release-name tags for dubbed or multi-language files, whose default
    /// audio track is often not English.
    private static let foreignTags = "\\b(MULTi|DUAL|ITA|iTALiAN|FRENCH|TRUEFRENCH|VFF|VFQ|VOSTFR|GERMAN|RUS|UKR|HINDI|TAMIL|TELUGU|LATINO|SPANISH|ESP|CASTELLANO|POLISH|PLDUB|DUBBED|KOREAN|CZECH|TURKISH|ARABIC|PORTUGUESE|BRAZILIAN|NORDIC)\\b"

    static func isResolveLink(_ url: URL) -> Bool {
        url.absoluteString.hasPrefix(base + "/resolve/")
    }

    // MARK: Listing

    private struct Response: Decodable { let streams: [Stream]? }
    private struct Stream: Decodable {
        let name: String?
        let title: String?
        let url: String?
        let behaviorHints: Hints?
    }
    private struct Hints: Decodable { let filename: String? }
    private struct Candidate {
        let source: Source
        let foreign: Bool
        let rank: Double
        let order: Int
    }

    /// Cached files for a movie, or for an episode when season and episode are set.
    /// English-only releases are preferred; dubbed / multi-language ones are
    /// only listed when there's nothing else.
    static func sources(imdbId: String, season: Int?, episode: Int?, token: String) async throws -> [Source] {
        guard imdbId.range(of: "^tt\\d{5,10}$", options: .regularExpression) != nil else {
            throw UserFacingError("This title has no IMDb id, which Torrentio needs.")
        }
        let path: String
        if let season, let episode { path = "series/\(imdbId):\(season):\(episode)" } else { path = "movie/\(imdbId)" }
        let config = (options + "|realdebrid=" + token).replacingOccurrences(of: "|", with: "%7C")
        // (Torrentio keeps 1080p remuxes despite `brremux`; `describe` drops them.)
        guard let url = URL(string: "\(base)/\(config)/stream/\(path).json") else {
            throw UserFacingError("Invalid Torrentio request.")
        }
        var request = URLRequest(url: url, timeoutInterval: 25)
        request.setValue(StreamURLExtractor.userAgent, forHTTPHeaderField: "User-Agent")
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        let (data, response) = try await URLSession.shared.data(for: request)
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        guard status == 200 else { throw UserFacingError("Torrentio returned HTTP \(status).") }

        let streams = (try? JSONDecoder().decode(Response.self, from: data))?.streams ?? []
        let all = streams.enumerated().compactMap { describe($0.element, order: $0.offset) }
        let english = all.filter { !$0.foreign }
        var seen = Set<String>()
        return (english.isEmpty ? all : english)
            .sorted { ($0.rank, $0.order) < ($1.rank, $1.order) }
            // Re-uploads of one release look identical in the menu.
            .filter { seen.insert($0.source.name).inserted }
            .prefix(maxSources)
            .map(\.source)
    }

    private static func describe(_ stream: Stream, order: Int) -> Candidate? {
        guard let raw = stream.url, raw.hasPrefix(base + "/resolve/"), let url = URL(string: raw) else { return nil }
        let lines = (stream.title ?? "").components(separatedBy: "\n")
            .map { $0.trimmingCharacters(in: .whitespaces) }
            .filter { !$0.isEmpty }
        let infoAt = lines.firstIndex { $0.contains("💾") || $0.contains("👤") }
        let release = (infoAt.map { Array(lines[..<$0]) } ?? lines).joined(separator: " ")
        let info = infoAt.map { lines[$0] } ?? ""
        let languages = infoAt.map { lines[($0 + 1)...].joined(separator: " ") } ?? ""
        var filename = stream.behaviorHints?.filename ?? ""
        if filename.isEmpty { filename = url.lastPathComponent }
        let ext = (filename as NSString).pathExtension.lowercased()
        guard !unplayable.contains(ext) else { return nil }
        let text = release + " " + filename

        let nameLines = (stream.name ?? "").components(separatedBy: "\n")
        var resolution = nameLines.count > 1 ? nameLines[1].trimmingCharacters(in: .whitespaces) : ""
        if resolution.lowercased().hasPrefix("4k") { resolution = "4K" + String(resolution.dropFirst(2)) }
        let sourceTag = capture("\\b(WEB-?DL|WEB-?Rip|Blu-?Ray|BDRip|BRRip|HDTV|DVDRip|HDRip)\\b", in: text)
        let codec: String? = matches("\\b(x265|h\\.?265|HEVC)\\b", text) ? "HEVC"
            : matches("\\bAV1\\b", text) ? "AV1"
            : matches("\\b(x264|h\\.?264|AVC)\\b", text) ? "H.264" : nil
        let audio = (capture("\\b(DDP|DD\\+|E-?AC-?3|AC-?3|DTS|TrueHD|Atmos|AAC|Opus|FLAC)", in: text))?.uppercased()
        let size = capture("💾\\s*([\\d.]+\\s*[KMGT]B)", in: info)
        let foreign = isForeign(text: text, languages: languages)

        // Remuxes (untouched Blu-ray, 20–40 GB per film) stall on mobile data.
        if matches("\\bREMUX\\b", text) { return nil }
        var rank: Double = matches("1080", resolution) ? 0 : matches("720", resolution) ? 1
            : matches("4K|2160", resolution) ? 2 : matches("480", resolution) ? 3 : 4
        if matches("HDR|DV", resolution) { rank += 0.5 } // washed out on SDR screens
        // H.264 starts at once through Real-Debrid; HEVC MP4 plays as a file;
        // HEVC / AV1 MKV has to be re-encoded, which is slow to start.
        let passthrough = codec == nil || codec == "H.264"
        if !passthrough { rank += playsAsFile.contains(ext) ? 2 : 5 }
        let parts: [String?] = [resolution.isEmpty ? "Unknown quality" : resolution, sourceTag, codec, audio, size,
                                foreign ? "Multi-language" : nil]
        let label = parts.compactMap { $0 }.joined(separator: " · ")
        return Candidate(source: Source(name: label, url: url, passthrough: passthrough, fileExtension: ext),
                         foreign: foreign, rank: rank, order: order)
    }

    static func isForeign(text: String, languages: String) -> Bool {
        if matches("multi audio", languages) { return true }
        // Torrentio lists audio languages as flags; English-only releases have none.
        let flags = languages.replacingOccurrences(of: "🇬🇧", with: "")
        if flags.unicodeScalars.contains(where: { (0x1F1E6...0x1F1FF).contains($0.value) }) { return true }
        if text.unicodeScalars.contains(where: { (0x0400...0x04FF).contains($0.value) }) { return true } // Cyrillic titles
        return matches(foreignTags, text)
    }

    // MARK: Playback

    /// Turns a source into something AVPlayer can play:
    /// - H.264: Real-Debrid's "original" HLS (same video, AAC audio), fast;
    /// - HEVC / AV1 in MP4: the file itself;
    /// - HEVC / AV1 in MKV: Real-Debrid's re-encoded HLS (slow to start).
    static func playableURL(for source: Source, token: String) async throws -> URL {
        let download = try await redirectTarget(of: source.url)
        let isFile = playsAsFile.contains(download.pathExtension.lowercased())
        if !source.passthrough, isFile { return download }
        do {
            return try await RealDebrid.appleStream(downloadURL: download, token: token, passthrough: source.passthrough)
        } catch {
            if isFile { return download }
            throw error
        }
    }

    private final class NoRedirect: NSObject, URLSessionTaskDelegate, Sendable {
        func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                        newRequest request: URLRequest) async -> URLRequest? { nil }
    }

    /// Where Torrentio's /resolve/ link points. Torrentio adds the torrent to
    /// Real-Debrid on this request, so it can take a few seconds.
    private static func redirectTarget(of url: URL) async throws -> URL {
        var request = URLRequest(url: url, timeoutInterval: 45)
        request.setValue(StreamURLExtractor.userAgent, forHTTPHeaderField: "User-Agent")
        let (_, response) = try await URLSession.shared.data(for: request, delegate: NoRedirect())
        guard let http = response as? HTTPURLResponse, (300..<400).contains(http.statusCode),
              let location = http.value(forHTTPHeaderField: "Location"),
              let target = URL(string: location, relativeTo: url)?.absoluteURL else {
            let status = (response as? HTTPURLResponse)?.statusCode ?? 0
            throw UserFacingError("Real-Debrid couldn’t prepare this file (HTTP \(status)).")
        }
        // Torrentio redirects to one of its own short videos when it can't give a link.
        if target.host?.hasSuffix("strem.fun") == true { throw UserFacingError(placeholderMessage(target.path)) }
        guard target.scheme == "https" else { throw UserFacingError("Real-Debrid returned an insecure link.") }
        return target
    }

    private static func placeholderMessage(_ path: String) -> String {
        if matches("downloading", path) { return "Real-Debrid is still downloading this file." }
        if matches("infringement", path) { return "Real-Debrid has blocked this file." }
        if matches("limit", path) { return "Your Real-Debrid download limit has been reached." }
        if matches("access|premium", path) { return "Real-Debrid refused access. Check that your account has premium time." }
        return "Real-Debrid couldn’t prepare this file."
    }

    // MARK: Regex helpers

    private static func matches(_ pattern: String, _ text: String) -> Bool {
        text.range(of: pattern, options: [.regularExpression, .caseInsensitive]) != nil
    }

    private static func capture(_ pattern: String, in text: String) -> String? {
        guard let regex = try? NSRegularExpression(pattern: pattern, options: [.caseInsensitive]),
              let match = regex.firstMatch(in: text, range: NSRange(text.startIndex..., in: text)),
              match.numberOfRanges > 1, let range = Range(match.range(at: 1), in: text) else { return nil }
        return String(text[range])
    }
}
