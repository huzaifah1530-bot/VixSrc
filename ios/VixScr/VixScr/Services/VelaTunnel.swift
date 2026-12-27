import Foundation

/// Vela Tunnel: a program on a laptop at home that Real-Debrid traffic goes through, so it always comes from the
/// home network (see PLAN-vela-tunnel.md). It answers Torrentio's and Real-Debrid's own calls, so the rest of the
/// app makes the same requests as always: only the address changes, and the tunnel's password goes where the
/// Real-Debrid token would be. A password can be capped to some megabits a second of streaming.
/// Mirrors desktop/src/shared/tunnel.ts and desktop/src/main/resolvers/tunnel.ts.
enum VelaTunnel {
    /// The tunnel listens on this port only, so it's what an address without a port means.
    static let port = 8000
    // MARK: Cap

    /// Whether a file's average bitrate is too high for the password's cap. A file of unknown bitrate is allowed.
    static func exceedsCap(mbps: Double?, cap: Double?) -> Bool {
        guard let cap, cap > 0, let mbps, mbps.isFinite else { return false }
        return mbps > cap
    }

    /// What the viewer is told about a password with a max file bitrate (it doesn’t slow anything down). The same
    /// words as desktop's `capMessage`; the figure goes in a copied report (`capDetail`). Keeps "password can", which
    /// `PlainError.playback` looks for.
    static func capMessage(_ cap: Double) -> String {
        "This tunnel password can’t play the highest-quality files."
    }

    /// The cap in figures, for a copied error report.
    static func capDetail(_ cap: Double) -> String {
        "Password limit: \(number(cap)) Mbps"
    }

    /// The tunnel answered, but has no Real-Debrid account to use yet.
    static let noAccountMessage = "The tunnel has no Real-Debrid account yet. Add one in the tunnel app."

    private static func number(_ value: Double) -> String {
        value == value.rounded() ? String(Int(value)) : String(format: "%.1f", value)
    }

    // MARK: Address

    /// A bare IP address or home-network name: there's no certificate to check for those, so they stay on plain http.
    private static func isHomeHost(_ host: String) -> Bool {
        host.range(of: "^\\d{1,3}(\\.\\d{1,3}){3}$", options: .regularExpression) != nil || host.contains(":")
            || host == "localhost" || !host.contains(".") || host.hasSuffix(".local") || host.hasSuffix(".lan") || host.hasSuffix(".home.arpa")
    }

    /// What someone typed as the tunnel's address (`name.duckdns.org`, `1.2.3.4:8000`, `https://name.duckdns.org`) as an
    /// origin like `https://name.duckdns.org:8000`. A name without a scheme is https (the tunnel has a certificate for it
    /// once HTTPS is set up there; type `http://` to use it without one). An IP address stays http. Nil when it isn't an address.
    static func origin(from raw: String) -> String? {
        let text = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty, text.count <= 300 else { return nil }
        let explicit = text.range(of: "^[A-Za-z][A-Za-z0-9+.-]*://", options: .regularExpression) != nil
        guard let parts = URLComponents(string: explicit ? text : "http://" + text),
              let given = parts.scheme?.lowercased(), given == "http" || given == "https",
              let rawHost = parts.host?.lowercased(), parts.user == nil, parts.password == nil else { return nil }
        let host = rawHost.trimmingCharacters(in: CharacterSet(charactersIn: "[]"))
        guard !host.isEmpty else { return nil }
        let scheme = explicit ? given : (isHomeHost(host) ? "http" : "https")
        let shown = host.contains(":") ? "[\(host)]" : host
        return "\(scheme)://\(shown):\(parts.port ?? port)"
    }
    // MARK: Talking to the tunnel

    struct Info: Sendable {
        let address: String
        /// The password's nickname on the tunnel.
        let nickname: String?
        /// Megabits a second the password may stream; nil is unlimited.
        let capMbps: Double?
        /// Whether the password may download files to the phone.
        let allowDownloads: Bool
        /// The tunnel hands out download links (version 0.3.0 and later).
        let offlineDownloads: Bool
        /// The Real-Debrid account behind the tunnel, when it has one and it could be checked.
        let account: RealDebrid.Account?
        /// Why the account couldn't be read (the tunnel has no key yet, or Real-Debrid refused it).
        let accountProblem: String?
    }

    /// The tunnel's own errors are `{ "error": { "code": …, "message": … } }`.
    static func message(in data: Data) -> String? {
        let json = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
        return (json?["error"] as? [String: Any])?["message"] as? String
    }

    /// Asks the tunnel who this password belongs to: its nickname, cap and the Real-Debrid account.
    static func hello(address: String, password: String) async throws -> Info {
        guard let url = URL(string: address + "/v1/hello") else { throw UserFacingError("That doesn’t look like an address.") }
        var request = URLRequest(url: url, timeoutInterval: 15)
        request.setValue("Bearer \(password)", forHTTPHeaderField: "Authorization")
        request.setValue(DeviceInfo.header(), forHTTPHeaderField: "X-Vela-Device")
        let data: Data
        let response: URLResponse
        do {
            (data, response) = try await URLSession.shared.data(for: request)
        } catch {
            if error is CancellationError || (error as? URLError)?.code == .cancelled { throw error }
            throw unreachable(address)
        }
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        guard (200..<300).contains(status) else {
            throw UserFacingError(message(in: data) ?? "The tunnel returned HTTP \(status).")
        }
        let json = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
        guard json?["app"] as? String == "vela-tunnel" else {
            throw UserFacingError("That address answered, but it isn’t a Vela Tunnel.")
        }
        let debrid = json?["realDebrid"] as? [String: Any]
        var account: RealDebrid.Account?
        var problem: String?
        if debrid?["connected"] as? Bool == false {
            problem = noAccountMessage
        } else if let error = debrid?["error"] as? String {
            problem = error
        } else if debrid != nil {
            account = RealDebrid.Account(username: debrid?["username"] as? String,
                                         premium: debrid?["premium"] as? Bool ?? false,
                                         expiration: (debrid?["expiration"] as? String).flatMap(RealDebrid.parseDate))
        }
        return Info(address: address, nickname: json?["nickname"] as? String,
                    capMbps: (json?["capMbps"] as? NSNumber)?.doubleValue,
                    allowDownloads: json?["allowDownloads"] as? Bool ?? false,
                    offlineDownloads: json?["offlineDownloads"] as? Bool ?? false,
                    account: account, accountProblem: problem)
    }

    static func unreachable(_ address: String) -> UserFacingError {
        // Screens show their own sentence and put this in Copy Details, so the address and port stay here for the
        // tunnel's owner.
        UserFacingError("Couldn’t reach the tunnel at \(address). Is the laptop on, and is port 8000 forwarded to it?"
                        + (address.hasPrefix("https:") ? " If HTTPS isn’t set up on the tunnel yet, type http:// in front of the address." : ""))
    }

    /// For a request that failed: the tunnel-specific error, or nil when it was cancelled (or isn't tunnel traffic).
    static func unreachableError(for error: Error) -> UserFacingError? {
        guard let address = RealDebrid.tunnelAddress() else { return nil }
        if error is CancellationError || (error as? URLError)?.code == .cancelled { return nil }
        return unreachable(address)
    }

    // MARK: Saved tunnel

    /// The saved tunnel's `hello`, reused for 30 seconds.
    private final class Cache: @unchecked Sendable {
        static let shared = Cache()
        private let lock = NSLock()
        private var entry: (info: Info, at: Date)?

        func get(for address: String) -> Info? {
            lock.lock(); defer { lock.unlock() }
            guard let entry, entry.info.address == address, Date().timeIntervalSince(entry.at) < 30 else { return nil }
            return entry.info
        }

        func set(_ info: Info?) {
            lock.lock(); defer { lock.unlock() }
            entry = info.map { ($0, Date()) }
        }
    }

    /// The saved tunnel's answer (nil when no tunnel is saved).
    static func info(force: Bool = false) async throws -> Info? {
        guard let address = RealDebrid.tunnelAddress(), let password = RealDebrid.token() else { return nil }
        if !force, let cached = Cache.shared.get(for: address) { return cached }
        let info = try await hello(address: address, password: password)
        Cache.shared.set(info)
        return info
    }

    static func remember(_ info: Info) { Cache.shared.set(info) }
    static func forget() { Cache.shared.set(nil) }

    /// The saved password's cap, or nil with no tunnel, no cap, or a tunnel that can't be reached right now.
    static func currentCap() async -> Double? {
        (try? await info())?.capMbps
    }
}
