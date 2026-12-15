import Compression
import Foundation
import Security

/// SubDL (subdl.com) subtitles for Torrentio files. The API needs the
/// viewer's own free key (subdl.com account panel), kept in this iPhone's
/// Keychain like the Real-Debrid token. Downloads are zip files (or single
/// files from season packs), unpacked here. Mirrors the desktop app's
/// main/subtitles/subdl.ts.
enum SubDL {
    /// One subtitle SubDL has for the episode or movie.
    struct Candidate: Sendable, Hashable {
        /// Release names it was made for, to match the playing file.
        let releases: [String]
        let hearingImpaired: Bool
        /// Path on dl.subdl.com: a zip, or one file inside a pack.
        let path: String
        /// Pick this episode out of a season pack.
        let season: Int?
        let episode: Int?
    }

    /// Side-loaded subtitles with this scheme are downloaded through `text(for:)`.
    static let scheme = "vela-subdl"

    private static let service = "com.vixscr.app.subdl"
    private static let account = "key"

    // MARK: Keychain

    static func key() -> String? {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
            kSecReturnData as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne
        ]
        var result: AnyObject?
        guard SecItemCopyMatching(query as CFDictionary, &result) == errSecSuccess,
              let data = result as? Data, let key = String(data: data, encoding: .utf8), !key.isEmpty else { return nil }
        return key
    }

    @discardableResult
    static func saveKey(_ key: String) -> Bool {
        let base: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account
        ]
        let update: [String: Any] = [
            kSecValueData as String: Data(key.utf8),
            kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        ]
        let status = SecItemUpdate(base as CFDictionary, update as CFDictionary)
        if status == errSecItemNotFound {
            return SecItemAdd(base.merging(update) { $1 } as CFDictionary, nil) == errSecSuccess
        }
        return status == errSecSuccess
    }

    static func clearKey() {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account
        ]
        SecItemDelete(query as CFDictionary)
    }

    static func looksLikeKey(_ key: String) -> Bool {
        key.range(of: "^[A-Za-z0-9_-]{10,100}$", options: .regularExpression) != nil
    }

    // MARK: API

    private static func api(_ path: String, _ params: [String: String], key: String) async throws -> [String: Any] {
        var components = URLComponents(string: "https://api.subdl.com/api/v1/" + path)
        components?.queryItems = (params.merging(["api_key": key]) { $1 }).map { URLQueryItem(name: $0.key, value: $0.value) }
        guard let url = components?.url else { throw UserFacingError("Invalid SubDL request.") }
        var request = URLRequest(url: url, timeoutInterval: 12)
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        request.setValue(StreamURLExtractor.userAgent, forHTTPHeaderField: "User-Agent")
        let (data, response) = try await URLSession.shared.data(for: request)
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        if status == 401 || status == 403 { throw UserFacingError("SubDL rejected this API key.") }
        guard (200..<300).contains(status),
              let json = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else {
            throw UserFacingError("SubDL returned HTTP \(status).")
        }
        // "No subtitles found" also comes back as status false; only key problems are errors.
        if json["status"] as? Bool == false, let message = json["error"] as? String, message.lowercased().contains("key") {
            throw UserFacingError(message)
        }
        return json
    }

    /// Checks a key with SubDL.
    static func check(key: String) async throws {
        _ = try await api("me", [:], key: key)
    }

    /// English subtitles for a movie, or an episode when both numbers are set.
    /// Empty without a key or on any failure.
    static func search(imdbId: String, season: Int?, episode: Int?) async -> [Candidate] {
        guard let key = key() else { return [] }
        var params = ["imdb_id": imdbId, "languages": "EN", "subs_per_page": "30", "releases": "1", "unpack": "1",
                      "client": "custom_integration", "type": "movie"]
        if let season, let episode {
            params["type"] = "tv"
            params["season_number"] = String(season)
            params["episode_number"] = String(episode)
        }
        guard let json = try? await api("subtitles", params, key: key),
              let subtitles = json["subtitles"] as? [[String: Any]] else { return [] }
        var out: [Candidate] = []
        for sub in subtitles {
            guard let url = sub["url"] as? String, url.hasPrefix("/subtitle/") else { continue }
            let releases = ((sub["releases"] as? [String]) ?? []) + [sub["release_name"] as? String, sub["name"] as? String].compactMap { $0 }
            let hi = sub["hi"] as? Bool ?? false
            if let season, let episode {
                let from = sub["episode_from"] as? Int, end = sub["episode_end"] as? Int
                let pack = sub["full_season"] as? Bool == true || (from != nil && end != nil && from != end)
                if pack {
                    // A season pack: take this episode's own file when SubDL lists it.
                    let files = sub["unpack_files"] as? [[String: Any]] ?? []
                    if let file = files.first(where: { isEpisodeFile($0, season: season, episode: episode) }),
                       let fileURL = file["url"] as? String {
                        let names = [file["release_name"] as? String, file["name"] as? String].compactMap { $0 } + releases
                        out.append(Candidate(releases: names, hearingImpaired: file["hi"] as? Bool ?? hi, path: fileURL,
                                             season: nil, episode: nil))
                    } else {
                        out.append(Candidate(releases: releases, hearingImpaired: hi, path: url, season: season, episode: episode))
                    }
                    continue
                }
                if let number = sub["episode"] as? Int, number != episode { continue }
            }
            out.append(Candidate(releases: releases, hearingImpaired: hi, path: url, season: nil, episode: nil))
        }
        return out
    }

    /// A season pack's own file for this episode, in SRT or WebVTT.
    private static func isEpisodeFile(_ file: [String: Any], season: Int, episode: Int) -> Bool {
        guard (file["episode"] as? Int) == episode else { return false }
        guard ((file["season"] as? Int) ?? season) == season else { return false }
        guard let url = file["url"] as? String, url.hasPrefix("/subtitle/") else { return false }
        let format = ((file["format"] as? String) ?? (file["name"] as? String) ?? "").lowercased()
        return format.contains("srt") || format.contains("vtt")
    }

    // MARK: Side-loading

    /// A `vela-subdl://` URL the player resolves through `text(for:)`.
    static func url(for candidate: Candidate) -> URL? {
        var components = URLComponents()
        components.scheme = scheme
        components.host = "dl"
        components.path = candidate.path
        var items: [URLQueryItem] = []
        if let season = candidate.season { items.append(URLQueryItem(name: "s", value: String(season))) }
        if let episode = candidate.episode { items.append(URLQueryItem(name: "e", value: String(episode))) }
        components.queryItems = items.isEmpty ? nil : items
        return components.url
    }

    /// Downloads a `vela-subdl://` subtitle and returns its SRT / WebVTT text.
    static func text(for url: URL) async throws -> String {
        guard url.scheme == scheme, url.path.hasPrefix("/subtitle/"),
              let download = URL(string: "https://dl.subdl.com" + url.path) else { throw UserFacingError("Invalid SubDL link.") }
        let query = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []
        let season = query.first { $0.name == "s" }?.value.flatMap(Int.init)
        let episode = query.first { $0.name == "e" }?.value.flatMap(Int.init)
        var request = URLRequest(url: download, timeoutInterval: 15)
        request.setValue(StreamURLExtractor.userAgent, forHTTPHeaderField: "User-Agent")
        let (data, response) = try await URLSession.shared.data(for: request)
        guard (response as? HTTPURLResponse)?.statusCode == 200 else { throw UserFacingError("SubDL download failed.") }
        guard data.starts(with: [0x50, 0x4b, 0x03, 0x04]) else { return decode(data) }
        let files = unzip(data).filter { ($0.name.lowercased().hasSuffix(".srt") || $0.name.lowercased().hasSuffix(".vtt")) && !$0.data.isEmpty }
        guard !files.isEmpty else { throw UserFacingError("This SubDL download has no SRT subtitles.") }
        if let season, let episode {
            let pattern = "s0*\(season)[ ._-]*e0*\(episode)(?!\\d)|\\b0*\(season)x0*\(episode)(?!\\d)"
            guard let file = files.first(where: { $0.name.range(of: pattern, options: [.regularExpression, .caseInsensitive]) != nil }) else {
                throw UserFacingError("This SubDL pack doesn’t have the episode.")
            }
            return decode(file.data)
        }
        return decode(files.max { $0.data.count < $1.data.count }!.data)
    }

    /// UTF-8, falling back to Windows-1252 for older files.
    private static func decode(_ data: Data) -> String {
        if let text = String(data: data, encoding: .utf8) {
            return text.hasPrefix("\u{FEFF}") ? String(text.dropFirst()) : text
        }
        return String(data: data, encoding: .windowsCP1252) ?? String(decoding: data, as: UTF8.self)
    }

    /// Entries of a zip archive (stored or deflated).
    private static func unzip(_ data: Data) -> [(name: String, data: Data)] {
        let bytes = [UInt8](data)
        func u16(_ at: Int) -> Int { at + 1 < bytes.count ? Int(bytes[at]) | Int(bytes[at + 1]) << 8 : 0 }
        func u32(_ at: Int) -> Int { at + 3 < bytes.count ? u16(at) | u16(at + 2) << 16 : 0 }
        // End of central directory record.
        var eocd = -1
        var i = bytes.count - 22
        while i >= max(0, bytes.count - 65_557) {
            if u32(i) == 0x06054b50 { eocd = i; break }
            i -= 1
        }
        guard eocd >= 0 else { return [] }
        let count = u16(eocd + 10)
        var at = u32(eocd + 16)
        var out: [(name: String, data: Data)] = []
        for _ in 0..<count {
            guard at + 46 <= bytes.count, u32(at) == 0x02014b50 else { break }
            let method = u16(at + 10)
            let compressed = u32(at + 20), size = u32(at + 24)
            let nameLength = u16(at + 28), extraLength = u16(at + 30), commentLength = u16(at + 32)
            let local = u32(at + 42)
            let name = String(decoding: bytes[(at + 46)..<min(bytes.count, at + 46 + nameLength)], as: UTF8.self)
            at += 46 + nameLength + extraLength + commentLength
            guard u32(local) == 0x04034b50, size <= 20 * 1024 * 1024 else { continue }
            let start = local + 30 + u16(local + 26) + u16(local + 28)
            guard start + compressed <= bytes.count else { continue }
            let raw = Data(bytes[start..<(start + compressed)])
            if method == 0 {
                out.append((name, raw))
            } else if method == 8, size > 0, compressed > 0 {
                // Raw DEFLATE: Apple's COMPRESSION_ZLIB decoder.
                var buffer = [UInt8](repeating: 0, count: size)
                let written = raw.withUnsafeBytes { source in
                    compression_decode_buffer(&buffer, size, source.bindMemory(to: UInt8.self).baseAddress!, compressed,
                                              nil, COMPRESSION_ZLIB)
                }
                if written > 0 { out.append((name, Data(buffer[0..<written]))) }
            }
        }
        return out
    }
}
