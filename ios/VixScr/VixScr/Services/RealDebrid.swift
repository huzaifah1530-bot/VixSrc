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
}
