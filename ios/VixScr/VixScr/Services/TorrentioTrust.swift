import Foundation

/// How Vela reaches torrentio.strem.fun, and what happens on a network that
/// swaps its security certificate for its own (some school, work, hotel and
/// mobile networks do this to inspect traffic). By default such a connection
/// is refused, like everywhere else on iOS. The viewer can choose "Connect
/// anyway" for the rest of the session: then, for this one host only, the
/// certificate is accepted whatever it is.
///
/// This lets whoever runs that network read what's sent to Torrentio, which
/// includes the Real-Debrid key, so it's never on by itself, never remembered
/// between launches, and the player says so before offering it.
final class TorrentioTrust: NSObject, URLSessionDelegate, @unchecked Sendable {
    static let shared = TorrentioTrust()
    static let host = "torrentio.strem.fun"

    private let lock = NSLock()
    private var allowed = false

    /// Whether the viewer chose "Connect anyway" in this session.
    var allowsInsecure: Bool {
        get {
            lock.lock()
            defer { lock.unlock() }
            return allowed
        }
        set {
            lock.lock()
            allowed = newValue
            lock.unlock()
        }
    }

    /// The session every request to Torrentio goes through.
    private(set) lazy var session = URLSession(configuration: .default, delegate: self, delegateQueue: nil)

    /// Errors that mean the network, not Torrentio, is the problem with the secure connection.
    static func isCertificateProblem(_ error: Error) -> Bool {
        guard let urlError = error as? URLError else { return false }
        return [.serverCertificateUntrusted, .serverCertificateHasBadDate, .serverCertificateHasUnknownRoot,
                .serverCertificateNotYetValid, .secureConnectionFailed].contains(urlError.code)
    }

    static let explanation = "This network is swapping Torrentio’s security certificate for its own, so the connection isn’t private. Some school, work, hotel and mobile networks do this."

    func urlSession(_ session: URLSession, didReceive challenge: URLAuthenticationChallenge,
                    completionHandler: @escaping @Sendable (URLSession.AuthChallengeDisposition, URLCredential?) -> Void) {
        let space = challenge.protectionSpace
        guard space.authenticationMethod == NSURLAuthenticationMethodServerTrust,
              space.host == Self.host, allowsInsecure, let trust = space.serverTrust else {
            completionHandler(.performDefaultHandling, nil)
            return
        }
        completionHandler(.useCredential, URLCredential(trust: trust))
    }
}
