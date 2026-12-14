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

    /// Real-Debrid's own HLS conversion of a download, which AVPlayer can
    /// play whatever the file's container and codecs (MKV, HEVC, AC3, DTS…).
    static func appleStream(downloadURL: URL, token: String) async throws -> URL {
        // Download links look like https://…download.real-debrid.com/d/<id>/<file>.
        let parts = downloadURL.pathComponents
        if let i = parts.firstIndex(of: "d"), parts.indices.contains(i + 1),
           let url = try? await transcode(id: parts[i + 1], token: token) {
            return url
        }
        // Otherwise find the id in the account's recent downloads.
        let data = try await get("downloads?limit=50", token: token)
        let list = (try? JSONSerialization.jsonObject(with: data)) as? [[String: Any]] ?? []
        guard let id = list.first(where: { ($0["download"] as? String) == downloadURL.absoluteString })?["id"] as? String else {
            throw UserFacingError("Real-Debrid couldn’t find this download.")
        }
        return try await transcode(id: id, token: token)
    }

    private static func transcode(id: String, token: String) async throws -> URL {
        guard id.range(of: "^[A-Za-z0-9]+$", options: .regularExpression) != nil else {
            throw UserFacingError("Invalid Real-Debrid download id.")
        }
        let data = try await get("streaming/transcode/\(id)", token: token)
        let json = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] ?? [:]
        let apple = json["apple"] as? [String: String] ?? [:]
        // "full" is the original resolution; otherwise take the highest one.
        let height = { (key: String) in Int(key.filter(\.isNumber)) ?? 0 }
        let key: String? = apple["full"] != nil ? "full" : apple.keys.max { height($0) < height($1) }
        guard let key, let raw = apple[key], let url = URL(string: raw), url.scheme == "https" else {
            throw UserFacingError("Real-Debrid can’t convert this file for iPhone.")
        }
        return url
    }
}
