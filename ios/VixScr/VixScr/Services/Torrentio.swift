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
        /// Release name and file name, for matching subtitles to this file.
        var release = ""
        /// The file's size in bytes, from Torrentio's listing.
        var sizeBytes: Int64?
        /// Whether Apple's player can take this file, judged from its release name (the file itself is only
        /// known once it's opened): H.264 or HEVC, and not 10-bit H.264.
        var appleCompatible = false
        /// The torrent's info hash (lower case), from the /resolve/ link. Downloads add it to Real-Debrid.
        var hash: String?
        /// The file's own name inside the torrent, used to pick it out of a season pack.
        var filename = ""
        /// People sharing the torrent, as Torrentio reports it. A download with none never finishes.
        var seeders: Int?
        /// Real-Debrid already has the file ("RD+"): it plays at once, and downloading it is instant.
        var cached = true
    }

    static let base = "https://torrentio.strem.fun"
    /// Where Torrentio's list and `/resolve/` links live: Torrentio itself, or the Vela Tunnel that stands in for it.
    static var origin: String { RealDebrid.tunnelAddress() ?? base }
    /// Torrentio's own servers get the certificate-trust handling; the tunnel is an ordinary connection.
    private static var session: URLSession { RealDebrid.isTunnel ? URLSession.shared : TorrentioTrust.shared.session }

    // Remuxes are huge, Dolby Vision-only and 3D don't play properly, cam
    // copies aren't worth it. Uncached files are hidden.
    private static let options = "sort=qualitysize|qualityfilter=brremux,dolbyvision,threed,scr,cam|debridoptions=nodownloadlinks,nocatalog"
    private static let maxSources = 25
    private static let unplayable: Set<String> = ["avi", "wmv", "flv", "ts", "m2ts", "iso", "rar", "zip"]
    /// Release-name tags for dubbed or multi-language files, whose default
    /// audio track is often not English.
    private static let foreignTags = "\\b(MULTi|DUAL|ITA|iTALiAN|FRENCH|TRUEFRENCH|VFF|VFQ|VOSTFR|GERMAN|RUS|UKR|HINDI|TAMIL|TELUGU|LATINO|SPANISH|ESP|CASTELLANO|POLISH|PLDUB|DUBBED|KOREAN|CZECH|TURKISH|ARABIC|PORTUGUESE|BRAZILIAN|NORDIC)\\b"

    static func isResolveLink(_ url: URL) -> Bool {
        sameOrigin(url.absoluteString, origin) && url.path.hasPrefix("/resolve/")
    }

    /// An address's scheme, host and port, with a scheme's own port (443, 80) left out, as the tunnel writes the
    /// links it hands out. The saved tunnel address always has a port, so comparing text alone fails on :443.
    static func originKey(_ text: String) -> String? {
        guard let parts = URLComponents(string: text), let scheme = parts.scheme?.lowercased(), let host = parts.host?.lowercased() else { return nil }
        let port = parts.port.flatMap { (scheme == "https" && $0 == 443) || (scheme == "http" && $0 == 80) ? nil : $0 }
        return "\(scheme)://\(host)" + (port.map { ":\($0)" } ?? "")
    }

    static func sameOrigin(_ a: String, _ b: String) -> Bool {
        guard let x = originKey(a), let y = originKey(b) else { return false }
        return x == y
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
        /// Resolution, then release type (BluRay > WEB-DL > WEBRip > HDTV), then codec.
        let rank: (resolution: Double, tier: Double, codec: Double)
        let order: Int
    }

    /// How a release was made, best first (remuxes are dropped, cam /
    /// telesync copies filtered by Torrentio). Same as the desktop app.
    private static let sourceTiers: [(pattern: String, label: String, tier: Double)] = [
        ("\\b(Blu-?Ray|BDRip)\\b", "BluRay", 0),
        ("\\bBRRip\\b", "BRRip", 0.5),
        ("\\bWEB-?DL\\b", "WEB-DL", 1),
        ("\\bWEB-?Rip\\b", "WEBRip", 2),
        // Scene "WEB" releases are untouched streaming-service downloads.
        ("[\\s.\\[(_-]WEB[\\s.\\])_-]", "WEB", 1),
        ("\\bHDTV\\b", "HDTV", 3),
        ("\\b(DVDRip|HDRip)\\b", "DVDRip", 3.5)
    ]
    private static let untaggedTier = 2.5

    /// Cached files for a movie, or for an episode when season and episode are set.
    /// English-only releases are preferred; dubbed / multi-language ones are
    /// only listed when there's nothing else.
    static func sources(imdbId: String, season: Int?, episode: Int?, token: String) async throws -> [Source] {
        let all = try await listing(imdbId: imdbId, season: season, episode: episode, token: token, options: options)
        let english = all.filter { !$0.foreign }
        var seen = Set<String>()
        return (english.isEmpty ? all : english)
            .sorted { ($0.rank.resolution, $0.rank.tier, $0.rank.codec, $0.order) < ($1.rank.resolution, $1.rank.tier, $1.rank.codec, $1.order) }
            // Re-uploads of one release look identical in the menu.
            .filter { seen.insert($0.source.name).inserted }
            .prefix(maxSources)
            .map(\.source)
    }

    private static func listing(imdbId: String, season: Int?, episode: Int?, token: String, options: String) async throws -> [Candidate] {
        guard imdbId.range(of: "^tt\\d{5,10}$", options: .regularExpression) != nil else {
            throw UserFacingError("This title has no IMDb id, which Torrentio needs.")
        }
        let path: String
        if let season, let episode { path = "series/\(imdbId):\(season):\(episode)" } else { path = "movie/\(imdbId)" }
        let config = (options + "|realdebrid=" + token).replacingOccurrences(of: "|", with: "%7C")
        // (Torrentio keeps 1080p remuxes despite `brremux`; `describe` drops them.)
        guard let url = URL(string: "\(origin)/\(config)/stream/\(path).json") else {
            throw UserFacingError("Invalid Torrentio request.")
        }
        var request = URLRequest(url: url, timeoutInterval: 25)
        if RealDebrid.isTunnel { request.setValue(DeviceInfo.header(), forHTTPHeaderField: "X-Vela-Device") }
        request.setValue(StreamURLExtractor.userAgent, forHTTPHeaderField: "User-Agent")
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        let data: Data
        let response: URLResponse
        do {
            (data, response) = try await session.data(for: request)
        } catch {
            throw VelaTunnel.unreachableError(for: error) ?? error
        }
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        guard status == 200 else {
            // The tunnel says why (wrong or turned-off password, downloads not allowed, no key saved).
            if RealDebrid.isTunnel, let reason = VelaTunnel.message(in: data) {
                VelaTunnel.forget()
                throw UserFacingError(reason)
            }
            throw UserFacingError("Torrentio returned HTTP \(status).")
        }

        let streams = (try? JSONDecoder().decode(Response.self, from: data))?.streams ?? []
        return streams.enumerated().compactMap { describe($0.element, order: $0.offset) }
    }

    private static func describe(_ stream: Stream, order: Int) -> Candidate? {
        guard let raw = stream.url, let url = URL(string: raw), isResolveLink(url) else { return nil }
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
        let tier = sourceTiers.first { matches($0.pattern, text) }
        let sourceTag = tier?.label
        let codec: String? = matches("\\b(x265|h\\.?265|HEVC)\\b", text) ? "HEVC"
            : matches("\\bAV1\\b", text) ? "AV1"
            : matches("\\b(x264|h\\.?264|AVC)\\b", text) ? "H.264" : nil
        let audio = (capture("\\b(DDP|DD\\+|E-?AC-?3|AC-?3|DTS|TrueHD|Atmos|AAC|Opus|FLAC)", in: text))?.uppercased()
        let size = capture("💾\\s*([\\d.]+\\s*[KMGT]B)", in: info)
        let foreign = isForeign(text: text, languages: languages)

        // Remuxes (untouched Blu-ray, 20–40 GB per film) stall on mobile data.
        if matches("\\bREMUX\\b", text) { return nil }
        var resolutionRank: Double = matches("1080", resolution) ? 0 : matches("720", resolution) ? 1
            : matches("4K|2160", resolution) ? 2 : matches("480", resolution) ? 3 : 4
        if matches("HDR|DV", resolution) { resolutionRank += 0.5 } // washed out on SDR screens
        // mpv plays every file as it is. HEVC uses a little more battery;
        // AV1 has no hardware decoder before iPhone 15 Pro, so it's decoded
        // in software and can drop frames on older phones: it goes below
        // the next resolution down.
        if codec == "AV1" { resolutionRank += 1.25 }
        let codecRank: Double = codec == "HEVC" ? 0.25 : 0
        let rank = (resolution: resolutionRank, tier: tier?.tier ?? untaggedTier, codec: codecRank)
        let parts: [String?] = [resolution.isEmpty ? "Unknown quality" : resolution, sourceTag, codec, audio, size,
                                foreign ? "Multi-language" : nil]
        let label = parts.compactMap { $0 }.joined(separator: " · ")
        let tenBit = matches("\\b(10[\\s._-]?bit|Hi10P?)\\b", text)
        let appleCompatible = codec == "HEVC" || (codec == "H.264" && !tenBit)
        // /resolve/realdebrid/<token>/<hash>/…: the 40-character info hash.
        let hash = capture("/([a-fA-F0-9]{40})(?:/|$)", in: url.path)?.lowercased()
        let seeders = capture("👤\\s*(\\d+)", in: info).flatMap { Int($0) }
        // "[RD+] Torrentio" is a file Real-Debrid has; "[RD download] Torrentio" one it would have to fetch.
        let cached = (stream.name ?? "").contains("RD+")
        return Candidate(source: Source(name: label, url: url, release: text, sizeBytes: size.flatMap(bytes(of:)),
                                        appleCompatible: appleCompatible, hash: hash, filename: filename,
                                        seeders: seeders, cached: cached),
                         foreign: foreign, rank: rank, order: order)
    }

    /// "3.67 GB" → bytes (Torrentio counts in powers of 1024).
    static func bytes(of size: String) -> Int64? {
        let text = size.trimmingCharacters(in: .whitespaces).uppercased()
        let number = text.filter { $0.isNumber || $0 == "." }
        let powers: [Character: Double] = ["K": 1, "M": 2, "G": 3, "T": 4]
        guard let value = Double(number), let unit = text.first(where: { $0.isLetter }) else { return nil }
        let bytes = value * pow(1024, powers[unit] ?? 0)
        return bytes.isFinite && bytes > 0 ? Int64(bytes) : nil
    }
    /// Average bitrate of the file in megabits a second, for a title that runs `minutes`.
    static func megabitsPerSecond(bytes: Int64?, minutes: Int?) -> Double? {
        guard let bytes, let minutes, minutes > 0 else { return nil }
        return Double(bytes) * 8 / (Double(minutes) * 60) / 1_000_000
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

    /// The Real-Debrid file itself, which mpv plays whatever its container
    /// or audio. (Real-Debrid's own HLS conversion can't start partway
    /// through a file, so resuming and seeking hung.)
    static func playableURL(for source: Source) async throws -> URL {
        try await redirectTarget(of: source.url)
    }

    /// The link for saving the file on the phone. Through a tunnel it is a download link (`?dl=1`), which needs the
    /// password's permission and draws on what streams leave of the tunnel's bandwidth.
    static func playableURL(for source: Source, download: Bool) async throws -> URL {
        guard download, RealDebrid.isTunnel, var parts = URLComponents(url: source.url, resolvingAgainstBaseURL: false) else {
            return try await redirectTarget(of: source.url)
        }
        parts.percentEncodedQuery = [parts.percentEncodedQuery, "dl=1"].compactMap { $0 }.joined(separator: "&")
        return try await redirectTarget(of: parts.url ?? source.url)
    }

    // MARK: Subtitles (OpenSubtitles, through Stremio's addon)

    struct OpenSubtitle: Decodable, Sendable {
        let url: String?
        let lang: String?
        let movieReleaseName: String?
        let subtitleFileName: String?
        let releaseGroup: String?
    }
    private struct SubtitlesResponse: Decodable { let subtitles: [OpenSubtitle]? }

    /// English subtitles for a movie or episode; empty on any failure.
    static func openSubtitles(imdbId: String, season: Int?, episode: Int?) async -> [OpenSubtitle] {
        let path: String
        if let season, let episode { path = "series/\(imdbId):\(season):\(episode)" } else { path = "movie/\(imdbId)" }
        guard let url = URL(string: "https://opensubtitles-v3.strem.io/subtitles/\(path).json") else { return [] }
        var request = URLRequest(url: url, timeoutInterval: 10)
        request.setValue(StreamURLExtractor.userAgent, forHTTPHeaderField: "User-Agent")
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        guard let (data, _) = try? await URLSession.shared.data(for: request),
              let list = (try? JSONDecoder().decode(SubtitlesResponse.self, from: data))?.subtitles else { return [] }
        return list.filter { $0.lang == "eng" && ($0.url?.hasPrefix("https://") ?? false) }
    }

    /// Up to six of `list`, the best match for the release `release` first
    /// (same release group: timed for this file), labelled for the menu.
    /// Same ranking as the desktop app (byRelease in torrentio.ts).
    static func subtitles(_ list: [OpenSubtitle], for release: String) -> [ExternalSubtitle] {
        let mine = words(release)
        let myGroup = group(release.split(separator: " ").last.map(String.init) ?? release)
        var seen = Set<String>()
        let scored = list.enumerated().compactMap { index, sub -> (sub: OpenSubtitle, index: Int, score: Int, same: Bool)? in
            guard let url = sub.url, seen.insert(url).inserted else { return nil }
            let names = [sub.movieReleaseName ?? "", sub.subtitleFileName ?? "", sub.releaseGroup ?? ""]
            let score = words(names.joined(separator: " ")).intersection(mine).count
            let same = myGroup != nil && names.contains { group($0) == myGroup || $0.lowercased() == myGroup }
            return (sub, index, score + (same ? 10 : 0), same)
        }
        return scored
            .sorted { $0.score != $1.score ? $0.score > $1.score : $0.index < $1.index }
            .prefix(6)
            .enumerated()
            .compactMap { position, item in
                guard let url = URL(string: item.sub.url ?? "") else { return nil }
                return ExternalSubtitle(label: "English · OpenSubtitles \(position + 1)\(item.same ? " (this release)" : "")",
                                        url: url, referer: "", thirdParty: true)
            }
    }

    /// Up to six SubDL subtitles, the best match for `release` first. Listed
    /// before OpenSubtitles (better coverage of new releases).
    static func subdlSubtitles(_ list: [SubDL.Candidate], for release: String) -> [ExternalSubtitle] {
        let mine = words(release)
        let myGroup = group(release.split(separator: " ").last.map(String.init) ?? release)
        let scored = list.enumerated().map { index, candidate -> (candidate: SubDL.Candidate, index: Int, score: Int, same: Bool) in
            let score = words(candidate.releases.joined(separator: " ")).intersection(mine).count
            let same = myGroup != nil && candidate.releases.contains { group($0) == myGroup || $0.lowercased() == myGroup }
            return (candidate, index, score + (same ? 10 : 0), same)
        }
        return scored
            .sorted { $0.score != $1.score ? $0.score > $1.score : $0.index < $1.index }
            .prefix(6)
            .enumerated()
            .compactMap { position, item in
                guard let url = SubDL.url(for: item.candidate) else { return nil }
                let label = "English · SubDL \(position + 1)\(item.same ? " (this release)" : "")\(item.candidate.hearingImpaired ? " · SDH" : "")"
                return ExternalSubtitle(label: label, url: url, referer: "", thirdParty: true)
            }
    }

    private static func words(_ text: String) -> Set<String> {
        let stop: Set<String> = ["the", "and", "mkv", "mp4", "srt", "zip"]
        return Set(text.lowercased().split { !$0.isLetter && !$0.isNumber }.map(String.init).filter { $0.count >= 3 && !stop.contains($0) })
    }

    /// Release group: "…WEB.H264-CAKES[EZTVx.to].mkv" → "cakes".
    private static func group(_ text: String) -> String? {
        let pattern = "-([a-z0-9]+)(?:\\[[^\\]]*\\])?(?:\\.[a-z0-9]{2,4})?\\s*$"
        return capture(pattern, in: text.trimmingCharacters(in: .whitespaces))?.lowercased()
    }

    private final class NoRedirect: NSObject, URLSessionTaskDelegate, Sendable {
        func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                        newRequest request: URLRequest) async -> URLRequest? { nil }
    }

    /// Where Torrentio's /resolve/ link points. Torrentio adds the torrent to
    /// Real-Debrid on this request, so it can take a few seconds.
    private static func redirectTarget(of url: URL) async throws -> URL {
        var request = URLRequest(url: url, timeoutInterval: 45)
        if RealDebrid.isTunnel { request.setValue(DeviceInfo.header(), forHTTPHeaderField: "X-Vela-Device") }
        request.setValue(StreamURLExtractor.userAgent, forHTTPHeaderField: "User-Agent")
        let body: Data
        let response: URLResponse
        do {
            (body, response) = try await session.data(for: request, delegate: NoRedirect())
        } catch {
            throw VelaTunnel.unreachableError(for: error) ?? error
        }
        // The tunnel says why it refused (wrong or turned-off password, no key saved); Torrentio only has a status.
        if RealDebrid.isTunnel, let refused = response as? HTTPURLResponse, refused.statusCode >= 400, let reason = VelaTunnel.message(in: body) {
            VelaTunnel.forget()
            throw UserFacingError(reason)
        }
        guard let http = response as? HTTPURLResponse, (300..<400).contains(http.statusCode),
              let location = http.value(forHTTPHeaderField: "Location"),
              let target = URL(string: location, relativeTo: url)?.absoluteURL else {
            let status = (response as? HTTPURLResponse)?.statusCode ?? 0
            throw UserFacingError("Real-Debrid couldn’t prepare this file (HTTP \(status)).")
        }
        // Torrentio redirects to one of its own short videos when it can't give a link.
        if target.host?.hasSuffix("strem.fun") == true { throw UserFacingError(placeholderMessage(target.path)) }
        if RealDebrid.isTunnel {
            // The file is on the tunnel itself (plain http until it has https).
            guard sameOrigin(target.absoluteString, origin) else { throw UserFacingError("The tunnel sent a link that isn’t its own.") }
        } else {
            guard target.scheme == "https" else { throw UserFacingError("Real-Debrid returned an insecure link.") }
        }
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
