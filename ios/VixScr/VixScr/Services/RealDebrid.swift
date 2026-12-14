import Foundation
import Security

/// Error with a message that can be shown to the user as-is.
struct UserFacingError: LocalizedError, Sendable {
    let message: String
    init(_ message: String) { self.message = message }
    var errorDescription: String? { message }
}

/// The Real-Debrid account used by the Torrentio server. The API token lives
/// in this iPhone's Keychain only: it isn't synced, backed up or shown again.
enum RealDebrid {
    struct Account: Sendable {
        let username: String?
        let premium: Bool
        let expiration: Date?
    }

    private static let api = "https://api.real-debrid.com/rest/1.0/"
    private static let service = "com.vixscr.app.realdebrid"
    private static let account = "token"

    // MARK: Keychain

    static func token() -> String? {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
            kSecReturnData as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne
        ]
        var result: AnyObject?
        guard SecItemCopyMatching(query as CFDictionary, &result) == errSecSuccess,
              let data = result as? Data, let token = String(data: data, encoding: .utf8), !token.isEmpty else { return nil }
        return token
    }

    @discardableResult
    static func saveToken(_ token: String) -> Bool {
        let base: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account
        ]
        let update: [String: Any] = [
            kSecValueData as String: Data(token.utf8),
            kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        ]
        let status = SecItemUpdate(base as CFDictionary, update as CFDictionary)
        if status == errSecItemNotFound {
            return SecItemAdd(base.merging(update) { $1 } as CFDictionary, nil) == errSecSuccess
        }
        return status == errSecSuccess
    }

    static func clearToken() {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account
        ]
        SecItemDelete(query as CFDictionary)
    }

    static func looksLikeToken(_ token: String) -> Bool {
        token.range(of: "^[A-Za-z0-9]{20,100}$", options: .regularExpression) != nil
    }

    // MARK: API

    private static func get(_ path: String, token: String) async throws -> Data {
        guard let url = URL(string: api + path) else { throw UserFacingError("Invalid Real-Debrid request.") }
        var request = URLRequest(url: url, timeoutInterval: 20)
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        let (data, response) = try await URLSession.shared.data(for: request)
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        switch status {
        case 200..<300: return data
        case 401: throw UserFacingError("Real-Debrid rejected this token.")
        case 403: throw UserFacingError("Real-Debrid refused this request. Check that your account has premium time.")
        default: throw UserFacingError("Real-Debrid returned HTTP \(status).")
        }
    }

    /// Checks the token and returns who it belongs to.
    static func account(token: String) async throws -> Account {
        let data = try await get("user", token: token)
        let json = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] ?? [:]
        let expiration = (json["expiration"] as? String).flatMap(parseDate)
        return Account(username: json["username"] as? String,
                       premium: (json["type"] as? String) == "premium",
                       expiration: expiration)
    }

    private static func parseDate(_ text: String) -> Date? {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        if let date = formatter.date(from: text) { return date }
        formatter.formatOptions = [.withInternetDateTime]
        return formatter.date(from: text)
    }

    /// Real-Debrid's HLS version of a download, which AVPlayer can play
    /// whatever the file's container (MKV) or audio (AC3, DTS…).
    ///
    /// `passthrough`: the video is H.264, so use Real-Debrid's "original"
    /// stream (same video, English audio converted to AAC), which starts in
    /// a couple of seconds. Otherwise the video has to be re-encoded
    /// ("high", 1080p H.264); Real-Debrid starts that on the first request,
    /// which can take a minute, so wait for it before AVPlayer gives up.
    static func appleStream(downloadURL: URL, token: String, passthrough: Bool) async throws -> URL {
        // Download links look like https://…download.real-debrid.com/d/<id>/<file>.
        let parts = downloadURL.pathComponents
        var streams: [String: URL]?
        if let i = parts.firstIndex(of: "d"), parts.indices.contains(i + 1) {
            streams = try? await transcode(id: parts[i + 1], token: token)
        }
        if streams == nil {
            // Otherwise find the id in the account's recent downloads.
            let data = try await get("downloads?limit=50", token: token)
            let list = (try? JSONSerialization.jsonObject(with: data)) as? [[String: Any]] ?? []
            guard let found = list.first(where: { ($0["download"] as? String) == downloadURL.absoluteString })?["id"] as? String else {
                throw UserFacingError("Real-Debrid couldn’t find this download.")
            }
            streams = try await transcode(id: found, token: token)
        }
        let apple = streams ?? [:]
        if passthrough, let url = apple["original"] { return url }
        for key in ["high", "high_low", "medium", "original"] {
            guard let url = apple[key] else { continue }
            if key != "original" { try await waitForConversion(of: url) }
            return url
        }
        throw UserFacingError("Real-Debrid can’t convert this file for iPhone.")
    }

    /// The "apple" streams: "original", "high", "high_low", "medium", … → playlist URL.
    private static func transcode(id: String, token: String) async throws -> [String: URL] {
        guard id.range(of: "^[A-Za-z0-9]+$", options: .regularExpression) != nil else {
            throw UserFacingError("Invalid Real-Debrid download id.")
        }
        let data = try await get("streaming/transcode/\(id)", token: token)
        let json = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] ?? [:]
        let apple = json["apple"] as? [String: String] ?? [:]
        let urls = apple.compactMapValues { raw -> URL? in
            guard let url = URL(string: raw), url.scheme == "https" else { return nil }
            return url
        }
        guard !urls.isEmpty else { throw UserFacingError("Real-Debrid can’t convert this file for iPhone.") }
        return urls
    }

    /// Asks for the first segment until Real-Debrid sends real video (an
    /// empty reply means the conversion is still starting).
    private static func waitForConversion(of playlist: URL) async throws {
        let (data, _) = try await URLSession.shared.data(for: URLRequest(url: playlist, timeoutInterval: 30))
        let text = String(decoding: data, as: UTF8.self)
        guard let line = text.split(whereSeparator: \.isNewline).first(where: { !$0.hasPrefix("#") && !$0.isEmpty }),
              let segment = URL(string: String(line), relativeTo: playlist)?.absoluteURL else {
            throw UserFacingError("Real-Debrid sent an empty playlist.")
        }
        for attempt in 0..<4 {
            if attempt > 0 { try await Task.sleep(nanoseconds: 3_000_000_000) }
            guard let (bytes, response) = try? await URLSession.shared.data(for: URLRequest(url: segment, timeoutInterval: 90)) else { continue }
            if (response as? HTTPURLResponse)?.statusCode == 200, bytes.count > 1024 { return }
        }
        throw UserFacingError("Real-Debrid is still converting this file. Try again in a minute.")
    }
}
