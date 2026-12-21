import Foundation
import Observation

/// Whether Real-Debrid is linked on this iPhone, and how: with an API token, or through a Vela Tunnel. Only the
/// screens use this. The Torrentio server stays in the settings as it is (its address, its stored name, its place
/// in the list); until something is linked it simply isn't shown, and once it is, it's shown as "Real Debrid" or
/// "Vela Server". Settings calls `refresh()` after connecting or disconnecting, so every screen updates.
@MainActor
@Observable
final class DebridLink {
    static let shared = DebridLink()

    /// A token or a tunnel is saved.
    private(set) var linked = false
    /// It's a tunnel.
    private(set) var viaTunnel = false

    private init() {
        refresh()
    }

    func refresh() {
        linked = RealDebrid.token() != nil
        viaTunnel = linked && RealDebrid.isTunnel
    }
}

extension StreamServer {
    /// The name the viewer sees: the Torrentio server is "Real Debrid", or "Vela Server" through a tunnel.
    @MainActor var shownName: String {
        guard isTorrentio else { return name }
        return DebridLink.shared.viaTunnel ? "Vela Server" : "Real Debrid"
    }
}

extension Array where Element == StreamServer {
    /// Positions of the servers that are shown: the Torrentio server only once something is linked.
    @MainActor var shownIndices: [Int] {
        let linked = DebridLink.shared.linked
        return indices.filter { !self[$0].isTorrentio || linked }
    }
}
