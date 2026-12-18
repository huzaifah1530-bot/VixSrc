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
        try await send(path, method: "GET", form: nil, token: token)
    }

    /// `form`: sent as application/x-www-form-urlencoded (Real-Debrid's POST bodies).
    private static func send(_ path: String, method: String, form: [String: String]?, token: String) async throws -> Data {
        guard let url = URL(string: api + path) else { throw UserFacingError("Invalid Real-Debrid request.") }
        var request = URLRequest(url: url, timeoutInterval: 20)
        request.httpMethod = method
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        if let form {
            var allowed = CharacterSet.alphanumerics
            allowed.insert(charactersIn: "-._~")
            let body = form.map { key, value in
                "\(key)=\(value.addingPercentEncoding(withAllowedCharacters: allowed) ?? value)"
            }.joined(separator: "&")
            request.httpBody = Data(body.utf8)
            request.setValue("application/x-www-form-urlencoded", forHTTPHeaderField: "Content-Type")
        }
        let (data, response) = try await URLSession.shared.data(for: request)
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        switch status {
        case 200..<300: return data
        case 401: throw UserFacingError("Real-Debrid rejected this token.")
        case 403: throw UserFacingError("Real-Debrid refused this request. Check that your account has premium time.")
        // Real-Debrid's filename filter ("infringing_file"): it won't fetch this torrent at all.
        case 451: throw Blocked()
        default:
            // Real-Debrid explains itself in `error` ("too_many_active_downloads", "infringing_file", …).
            let json = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
            if let reason = json?["error"] as? String {
                throw UserFacingError("Real-Debrid: \(reason.replacingOccurrences(of: "_", with: " ")) (HTTP \(status)).")
            }
            throw UserFacingError("Real-Debrid returned HTTP \(status).")
        }
    }

    /// Real-Debrid won't download this torrent (HTTP 451, "infringing_file").
    struct Blocked: LocalizedError, Sendable {
        var errorDescription: String? { "Real-Debrid blocks this file, so it can’t be downloaded. Pick another one." }
    }

    // MARK: Torrents (downloads)

    /// One torrent in the Real-Debrid account, as its Torrents page lists it.
    struct Torrent: Identifiable, Sendable, Equatable {
        let id: String
        let filename: String
        /// Lower case.
        let hash: String
        /// Size of the files being downloaded.
        let bytes: Int64
        /// 0…100.
        let progress: Double
        /// magnet_conversion, waiting_files_selection, queued, downloading, downloaded, error, virus, compressing,
        /// uploading, dead.
        let status: String
        /// Bytes a second, while downloading.
        let speed: Double?
        let seeders: Int?
        let added: Date?

        var isFinished: Bool { status == "downloaded" }
        var isFailed: Bool { ["error", "virus", "dead", "magnet_error"].contains(status) }
    }

    struct TorrentFile: Sendable {
        let id: Int
        let path: String
        let bytes: Int64
    }

    /// The account's newest torrents (Real-Debrid returns at most 100 a page).
    static func torrents(token: String) async throws -> [Torrent] {
        let data = try await get("torrents?limit=100", token: token)
        let list = (try? JSONSerialization.jsonObject(with: data)) as? [[String: Any]] ?? []
        return list.compactMap { row in
            guard let id = row["id"] as? String else { return nil }
            func number(_ key: String) -> Double? { (row[key] as? NSNumber)?.doubleValue }
            return Torrent(id: id, filename: row["filename"] as? String ?? "",
                           hash: (row["hash"] as? String ?? "").lowercased(),
                           bytes: Int64(number("bytes") ?? 0), progress: number("progress") ?? 0,
                           status: row["status"] as? String ?? "", speed: number("speed"),
                           seeders: number("seeders").map { Int($0) },
                           added: (row["added"] as? String).flatMap(parseDate))
        }
    }

    /// Adds a torrent by its info hash and returns Real-Debrid's id for it.
    static func addMagnet(hash: String, token: String) async throws -> String {
        let data = try await send("torrents/addMagnet", method: "POST", form: ["magnet": "magnet:?xt=urn:btih:\(hash)"], token: token)
        guard let id = ((try? JSONSerialization.jsonObject(with: data)) as? [String: Any])?["id"] as? String else {
            throw UserFacingError("Real-Debrid didn’t accept this torrent.")
        }
        return id
    }

    /// The torrent's status and the files in it (empty until Real-Debrid has read the torrent).
    static func torrentFiles(id: String, token: String) async throws -> (status: String, files: [TorrentFile]) {
        let data = try await get("torrents/info/\(id)", token: token)
        let json = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] ?? [:]
        let files = (json["files"] as? [[String: Any]] ?? []).compactMap { file -> TorrentFile? in
            guard let fileID = (file["id"] as? NSNumber)?.intValue else { return nil }
            return TorrentFile(id: fileID, path: file["path"] as? String ?? "",
                               bytes: (file["bytes"] as? NSNumber)?.int64Value ?? 0)
        }
        return (json["status"] as? String ?? "", files)
    }

    /// Starts the download of these files ("all" for every file).
    static func selectFiles(id: String, files: String, token: String) async throws {
        _ = try await send("torrents/selectFiles/\(id)", method: "POST", form: ["files": files], token: token)
    }

    static func deleteTorrent(id: String, token: String) async throws {
        _ = try await send("torrents/delete/\(id)", method: "DELETE", form: nil, token: token)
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
