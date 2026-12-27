import Foundation
import Observation

/// Whether Real-Debrid is linked on this iPhone, and how: with an API token, or through a Vela Tunnel. Only the
/// screens use this. The Torrentio server stays in the settings as it is (its address, its stored name, its place
/// in the list); until something is linked it simply isn't shown, and once it is, it's shown as "Real-Debrid" or
/// "Vela Tunnel". Settings calls `refresh()` after connecting or disconnecting, so every screen updates.
@MainActor
@Observable
final class DebridLink {
    static let shared = DebridLink()

    /// A token or a tunnel is saved.
    private(set) var linked = false
    /// It's a tunnel.
    private(set) var viaTunnel = false
    /// The tunnel's address, like https://home.duckdns.org:8000, when it's a tunnel.
    private(set) var tunnelAddress: String?

    private init() {
        refresh()
    }

    func refresh() {
        linked = RealDebrid.token() != nil
        tunnelAddress = linked ? RealDebrid.tunnelAddress() : nil
        viaTunnel = tunnelAddress != nil
    }
}

extension StreamServer {
    /// The name the viewer sees: the Torrentio server is "Real-Debrid", or "Vela Tunnel" through a tunnel.
    @MainActor var shownName: String {
        guard isTorrentio else { return name }
        return DebridLink.shared.viaTunnel ? "Vela Tunnel" : "Real-Debrid"
    }
}

extension StreamServer {
    /// What the viewer sees under the name: a server's address, or for the Torrentio server how it's reached (the
    /// tunnel's address carries a port, which stays off the screen).
    @MainActor var shownAddress: String {
        guard isTorrentio else { return base }
        return DebridLink.shared.viaTunnel ? "Through your Vela Tunnel" : "Your Real-Debrid account"
    }
}

extension Array where Element == StreamServer {
    /// Positions of the servers that are shown: the Torrentio server only once something is linked.
    @MainActor var shownIndices: [Int] {
        let linked = DebridLink.shared.linked
        return indices.filter { !self[$0].isTorrentio || linked }
    }
}
