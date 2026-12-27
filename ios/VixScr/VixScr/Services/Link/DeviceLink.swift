import Foundation
import Network
import CryptoKit
import Observation
import UIKit

/// Pairs with Vela on a computer over the local network and keeps an
/// encrypted connection to it: remote playback (commands out, live state
/// in) and optional saved-data sync. No servers involved — the desktop
/// advertises `_vixscr._tcp` over Bonjour and listens while it's open.
///
/// iOS suspends us in the background, so instead of keeping a listener
/// alive we drop the connection when backgrounded and reconnect when the
/// app becomes active again. Commands are never queued across a
/// disconnect; only a fresh "play this" intent waits briefly for a connect.
@MainActor
@Observable
final class DeviceLink {
    static let shared = DeviceLink()

    enum Phase: Equatable {
        case idle
        case connecting(String)
        case connected
        case failed(String)
    }

    struct Discovered: Identifiable, Hashable {
        var id: String { deskId ?? name }
        var deskId: String?
        var name: String
        var endpoint: NWEndpoint
    }

    struct Offer: Identifiable {
        var id: String { deskId }
        var deskId: String
        var name: String
        var doc: SyncDoc?
    }

    // MARK: Observable state
    private(set) var paired: [PairedDesktop] = []
    private(set) var discovered: [Discovered] = []
    private(set) var isBrowsing = false
    private(set) var browseError: String?
    private(set) var phase: Phase = .idle
    private(set) var connectedDeskId: String?
    /// The computer's clock minus this iPhone's, in ms (measured by the computer on connect).
    /// The computer's timestamps are shifted by this before merging.
    private var clockDelta: Double = 0
    private(set) var remote: RemoteState?
    /// Set when the desktop says it's showing a QR code for us.
    private(set) var qrShownBy: String?
    var toastMessage: String?
    /// Asked once, right after the first pairing.
    var syncPrompt: PairedDesktop?
    /// The desktop wants to replace this iPhone's data.
    var offer: Offer?
    /// Set when the connected computer runs a different Vela version.
    var versionMismatch: VersionMismatch?
    /// Desktops already warned about this launch, keyed by deskId + version.
    @ObservationIgnored private var warnedVersions = Set<String>()

    struct VersionMismatch: Identifiable {
        var id: String { deskId + desktopVersion }
        let deskId: String
        let deskName: String
        /// Empty when the computer is too old to report its version.
        let desktopVersion: String
    }
    private(set) var playbackTargetId: String?

    // MARK: Internals
    private enum Mode {
        case hello(desk: PairedDesktop, auto: Bool, code: Data?)
        case pairRequest(name: String)
    }

    @ObservationIgnored private var identity: LinkKeychain.Stored
    private let privateKey: Curve25519.KeyAgreement.PrivateKey
    @ObservationIgnored private var connection: NWConnection?
    @ObservationIgnored private var generation = 0
    @ObservationIgnored private var mode: Mode?
    @ObservationIgnored private var reader = LinkFrameReader()
    @ObservationIgnored private var cipher: LinkCipher?
    @ObservationIgnored private var ephemeral: Curve25519.KeyAgreement.PrivateKey?
    @ObservationIgnored private var helloNonce = Data()
    @ObservationIgnored private var browser: NWBrowser?
    @ObservationIgnored private var sync: SyncEngine?
    @ObservationIgnored private var pendingReplaceUntil: Date?
    @ObservationIgnored private var pendingPlay: (command: [String: Any], until: Date)?
    @ObservationIgnored private var keepAliveTask: Task<Void, Never>?
    @ObservationIgnored private var connectTimeoutTask: Task<Void, Never>?
    @ObservationIgnored private var lastReceived = Date()
    @ObservationIgnored private var suppressReconnect = false
    @ObservationIgnored private var toastTask: Task<Void, Never>?
    @ObservationIgnored private var hostIndex = 0
    @ObservationIgnored private var bonjourEndpoint: NWEndpoint?
    @ObservationIgnored private var lastPlayRequest = Date.distantPast

    /// Whether the phone should adopt the computer's episode. False for a
    /// few seconds after we asked for a title, so the computer's previous
    /// episode can't overwrite the one the user just picked.
    var shouldFollowRemote: Bool { Date().timeIntervalSince(lastPlayRequest) > 5 }

    private static let targetKey = "vela_link_playback_target"
    private static let lastDeskKey = "vela_link_last_desk"

    private init() {
        if let stored = LinkKeychain.load(),
           let key = try? Curve25519.KeyAgreement.PrivateKey(rawRepresentation: stored.privateKey) {
            identity = stored
            privateKey = key
        } else {
            let key = Curve25519.KeyAgreement.PrivateKey()
            identity = .init(deviceId: UUID().uuidString, privateKey: key.rawRepresentation, desktops: [])
            privateKey = key
            LinkKeychain.save(identity)
        }
        paired = identity.desktops
        let target = UserDefaults.standard.string(forKey: Self.targetKey)
        playbackTargetId = paired.contains { $0.deskId == target } ? target : nil
    }

    /// Hooks saved-data sync up to the app's store. Call once at launch.
    func attach(store: AppStore) {
        guard sync == nil else { return }
        let engine = SyncEngine(store: store)
        engine.onLocalChange = { [weak self] in
            self?.pushLocalChanges()
            CloudAccount.shared.scheduleSync()
        }
        sync = engine
        CloudAccount.shared.attach(sync: engine, store: store)
        startRefreshLoop()
    }

    // MARK: - Derived

    var connectedDesktop: PairedDesktop? { paired.first { $0.deskId == connectedDeskId } }
    var playbackTarget: PairedDesktop? { paired.first { $0.deskId == playbackTargetId } }
    /// True when playback should go to a computer instead of this iPhone.
    var routesPlayback: Bool { playbackTarget != nil }
    var isConnected: Bool { phase == .connected && cipher != nil }

    func isConnected(to deskId: String) -> Bool { isConnected && connectedDeskId == deskId }

    func statusText(for desk: PairedDesktop) -> String {
        if isConnected(to: desk.deskId) { return "Connected" }
        if case .connecting(let id) = phase, id == desk.deskId { return "Connecting…" }
        if let seen = desk.lastSeen { return "Last seen " + seen.formatted(.relative(presentation: .named)) }
        return "Not connected"
    }

    // MARK: - Persistence

    private func savePairs() {
        identity.desktops = paired
        LinkKeychain.save(identity)
    }

    private func updatePair(_ deskId: String, _ change: (inout PairedDesktop) -> Void) {
        guard let i = paired.firstIndex(where: { $0.deskId == deskId }) else { return }
        change(&paired[i])
        savePairs()
    }

    func setPlaybackTarget(_ deskId: String?) {
        // Switching away from a computer that is playing: stop it there, so
        // it does not keep playing while this iPhone takes over.
        if let old = playbackTarget, old.deskId != deskId, isConnected(to: old.deskId),
           remote?.open == true, remote?.playing == true {
            command("pause")
        }
        playbackTargetId = deskId
        UserDefaults.standard.set(deskId, forKey: Self.targetKey)
        updateLockScreen()
        if let deskId, !isConnected(to: deskId) { connect(deskId, auto: false) }
    }

    // MARK: - Discovery

    func startBrowsing() {
        guard browser == nil, !bonjourUnavailable else { return }
        browseError = nil
        let params = NWParameters.tcp
        params.includePeerToPeer = false
        let browser = NWBrowser(for: .bonjourWithTXTRecord(type: "_vixscr._tcp", domain: nil), using: params)
        browser.browseResultsChangedHandler = { [weak self] results, _ in
            MainActor.assumeIsolated { self?.updateDiscovered(results) }
        }
        browser.stateUpdateHandler = { [weak self] state in
            MainActor.assumeIsolated {
                guard let self else { return }
                switch state {
                case .failed(let error), .waiting(let error):
                    self.browseError = Self.describe(browseError: error)
                    if case .dns(let code) = error, code == -65555 {
                        self.bonjourUnavailable = true
                        self.stopBrowsing()
                    }
                case .ready:
                    self.browseError = nil
                default: break
                }
            }
        }
        browser.start(queue: .main)
        self.browser = browser
        isBrowsing = true
    }

    func stopBrowsing() {
        browser?.cancel()
        browser = nil
        isBrowsing = false
    }

    /// True when iOS won't let this process browse Bonjour at all (e.g. when
    /// run inside LiveContainer, whose Info.plist doesn't declare our
    /// service). Pairing then goes straight to the QR code, which carries
    /// the computer's address.
    private(set) var bonjourUnavailable = false

    private static func describe(browseError error: NWError) -> String {
        if case .dns(let code) = error, code == -65570 /* kDNSServiceErr_PolicyDenied */ {
            return "Vela needs Local Network access. Turn it on in Settings › Privacy & Security › Local Network."
        }
        if case .dns(let code) = error, code == -65555 /* kDNSServiceErr_NoAuth */ {
            return "Vela can’t look for computers in this install. Scan the code on your computer instead."
        }
        // The sentence first; the system's own words after it go in Copy Details (see LinkMessage).
        return "Couldn’t search your network. Choose Scan Code instead.\n\(error.localizedDescription)"
    }

    private func updateDiscovered(_ results: Set<NWBrowser.Result>) {
        discovered = results.compactMap { result in
            guard case let .service(name, _, _, _) = result.endpoint else { return nil }
            var deskId: String?
            var display = name
            if case let .bonjour(txt) = result.metadata {
                deskId = txt.dictionary["id"]
                if let n = txt.dictionary["n"], !n.isEmpty { display = n }
            }
            return Discovered(deskId: deskId, name: display, endpoint: result.endpoint)
        }
        .sorted { $0.name < $1.name }
        reconnectIfTargetAppeared()
    }

    /// The computer was opened after this iPhone: its Bonjour advert shows up
    /// here, so connect straight away instead of waiting for the retry timer.
    private func reconnectIfTargetAppeared() {
        guard UIApplication.shared.applicationState == .active, !isConnected else { return }
        if case .connecting = phase { return }
        let id = playbackTargetId ?? UserDefaults.standard.string(forKey: Self.lastDeskKey)
        guard let id, discovered.contains(where: { $0.deskId == id }),
              paired.contains(where: { $0.deskId == id && $0.autoReconnect }) else { return }
        connect(id, auto: true)
    }

    // MARK: - Connecting

    /// Connects to a paired computer, preferring its Bonjour endpoint and
    /// falling back to the addresses remembered from the QR code.
    func connect(_ deskId: String, auto: Bool) {
        guard let desk = paired.first(where: { $0.deskId == deskId }) else { return }
        if isConnected(to: deskId) { return }
        if case .connecting(let id) = phase, id == deskId { return }
        if auto && !desk.autoReconnect { return }
        suppressReconnect = false
        startBrowsing()
        phase = .connecting(deskId)
        Task { @MainActor [weak self] in
            // Give Bonjour a moment to resolve before using stored addresses.
            for _ in 0..<15 {
                if self?.bonjourUnavailable == true { break }
                if self?.discovered.contains(where: { $0.deskId == deskId }) == true { break }
                try? await Task.sleep(nanoseconds: 100_000_000)
            }
            guard let self, case .connecting(let id) = self.phase, id == deskId else { return }
            self.hostIndex = 0
            self.bonjourEndpoint = self.discovered.first(where: { $0.deskId == deskId })?.endpoint
            self.open(desk: desk, auto: auto, code: nil)
        }
    }

    private func endpoint(for desk: PairedDesktop) -> NWEndpoint? {
        if hostIndex == 0, let bonjourEndpoint { return bonjourEndpoint }
        let addressIndex = hostIndex - (bonjourEndpoint == nil ? 0 : 1)
        guard desk.hosts.indices.contains(addressIndex),
              let port = NWEndpoint.Port(rawValue: UInt16(clamping: desk.port)) else { return nil }
        return .hostPort(host: NWEndpoint.Host(desk.hosts[addressIndex]), port: port)
    }

    private func open(desk: PairedDesktop, auto: Bool, code: Data?) {
        guard let endpoint = endpoint(for: desk) else {
            fail("Couldn’t find \(desk.name). Check that Vela is open on it and both are on the same Wi-Fi.")
            return
        }
        start(endpoint: endpoint, mode: .hello(desk: desk, auto: auto, code: code))
    }

    /// Scanned QR code: pair with the computer it describes.
    func pair(with invite: PairingInvite) {
        let desk = PairedDesktop(deskId: invite.deskId, name: invite.name, publicKey: invite.publicKey,
                                 hosts: invite.hosts, port: invite.port, syncEnabled: false, autoReconnect: true,
                                 pairedAt: Date(), lastSeen: nil, lastSync: nil)
        qrShownBy = nil
        suppressReconnect = false
        hostIndex = 0
        bonjourEndpoint = discovered.first(where: { $0.deskId == invite.deskId })?.endpoint
        phase = .connecting(invite.deskId)
        open(desk: desk, auto: false, code: invite.code)
    }

    /// Asks an unpaired computer found over Bonjour to show its QR code.
    func requestPairing(_ found: Discovered) {
        qrShownBy = nil
        suppressReconnect = true
        start(endpoint: found.endpoint, mode: .pairRequest(name: found.name))
    }

    private func start(endpoint: NWEndpoint, mode: Mode) {
        teardown()
        generation += 1
        let gen = generation
        self.mode = mode
        reader = LinkFrameReader()
        cipher = nil
        let options = NWProtocolTCP.Options()
        options.connectionTimeout = 6
        options.enableKeepalive = true
        let conn = NWConnection(to: endpoint, using: NWParameters(tls: nil, tcp: options))
        conn.stateUpdateHandler = { [weak self] state in
            MainActor.assumeIsolated { self?.connectionState(state, generation: gen) }
        }
        connection = conn
        conn.start(queue: .main)
        receive(on: conn, generation: gen)
        // Network.framework can remain in .preparing while resolving Bonjour,
        // despite TCP's connectionTimeout. Continue to the QR's IP addresses.
        connectTimeoutTask?.cancel()
        connectTimeoutTask = Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: 10_000_000_000)
            guard let self, !Task.isCancelled, self.generation == gen, !self.isConnected else { return }
            self.closed(reason: "Connection timed out (guest Wi-Fi can keep devices apart)")
        }
    }

    private func connectionState(_ state: NWConnection.State, generation gen: Int) {
        guard gen == generation else { return }
        switch state {
        case .ready:
            sendHandshake()
        case .waiting(let error), .failed(let error):
            closed(reason: error.localizedDescription)
        case .cancelled:
            break
        default:
            break
        }
    }

    private func receive(on conn: NWConnection, generation gen: Int) {
        conn.receive(minimumIncompleteLength: 1, maximumLength: 65_536) { [weak self] data, _, isComplete, error in
            MainActor.assumeIsolated {
                guard let self, gen == self.generation else { return }
                if let data, !data.isEmpty { self.received(data) }
                if isComplete || error != nil {
                    self.closed(reason: error?.localizedDescription)
                } else if gen == self.generation, let conn = self.connection {
                    self.receive(on: conn, generation: gen)
                }
            }
        }
    }

    private func sendHandshake() {
        guard let mode else { return }
        switch mode {
        case .pairRequest:
            sendPlain(["t": "pair-request", "name": UIDevice.current.name])
        case .hello(let desk, let auto, let code):
            let eph = Curve25519.KeyAgreement.PrivateKey()
            ephemeral = eph
            helloNonce = LinkCrypto.randomBytes(16)
            let pub = privateKey.publicKey.rawRepresentation
            var hello: [String: Any] = [
                "t": "hello", "v": 1, "deviceId": identity.deviceId, "name": UIDevice.current.name,
                "pub": pub.base64EncodedString(), "eph": eph.publicKey.rawRepresentation.base64EncodedString(),
                "nonce": helloNonce.base64EncodedString(), "auto": auto, "deskId": desk.deskId,
                "appVersion": UpdateChecker.currentVersion
            ]
            if let code {
                hello["proof"] = LinkCrypto.pairingProof(code: code, phonePub: pub, phoneEph: eph.publicKey.rawRepresentation, phoneNonce: helloNonce).base64EncodedString()
            }
            sendPlain(hello)
        }
    }

    private func received(_ data: Data) {
        lastReceived = Date()
        let frames: [Data]
        do { frames = try reader.push(data) } catch { closed(reason: "Unreadable data from the computer"); return }
        for frame in frames {
            do {
                if cipher != nil {
                    guard let plain = try cipher?.open(frame),
                          let msg = try JSONSerialization.jsonObject(with: plain) as? [String: Any] else { continue }
                    handle(msg)
                } else {
                    guard let msg = try JSONSerialization.jsonObject(with: frame) as? [String: Any] else { continue }
                    handleHandshake(msg)
                }
            } catch {
                closed(reason: "The connection couldn't be verified")
                return
            }
        }
    }

    private func handleHandshake(_ msg: [String: Any]) {
        switch (msg["t"] as? String, mode) {
        case ("pair-shown", .pairRequest(let name)?):
            qrShownBy = name
            teardown()
            phase = .idle
        case ("hello-ok", .hello(let desk, _, _)?):
            guard msg["deskId"] as? String == desk.deskId,
                  let ephB64 = msg["eph"] as? String, let deskEph = Data(base64Encoded: ephB64),
                  let nonceB64 = msg["nonce"] as? String, let deskNonce = Data(base64Encoded: nonceB64), deskNonce.count == 16,
                  let eph = ephemeral,
                  let deskStatic = try? Curve25519.KeyAgreement.PublicKey(rawRepresentation: desk.publicKey),
                  let deskEphKey = try? Curve25519.KeyAgreement.PublicKey(rawRepresentation: deskEph),
                  let staticShared = try? privateKey.sharedSecretFromKeyAgreement(with: deskStatic),
                  let ephShared = try? eph.sharedSecretFromKeyAgreement(with: deskEphKey) else {
                closed(reason: "That computer didn't identify itself correctly")
                return
            }
            let keys = LinkCrypto.sessionKeys(staticShared: staticShared, ephemeralShared: ephShared, phoneNonce: helloNonce, deskNonce: deskNonce)
            cipher = LinkCipher(send: keys.send, receive: keys.receive)
            ephemeral = nil
            // The next frame (welcome) only decrypts if the computer holds
            // the private key matching the pinned public key.
        case ("error", .hello(let desk, _, let code)?):
            let reason = msg["code"] as? String ?? "error"
            suppressReconnect = true
            teardown()
            switch reason {
            case "unpaired":
                if code == nil && paired.contains(where: { $0.deskId == desk.deskId }) {
                    removePair(desk.deskId)
                    fail("\(desk.name) no longer knows this iPhone. Scan its code to pair again.")
                } else {
                    fail("Choose Connect an iPhone on \(desk.name), then scan the code.")
                }
            case "bad-proof": fail("That code didn’t match. Show a new code on \(desk.name) and scan it again.")
            case "code-expired": fail("That code has expired. Show a new code on \(desk.name).")
            case "auto-disabled": phase = .idle
            case "wrong-desktop": fail("A different computer answered. Try again.")
            default: fail("\(desk.name) didn’t accept the connection. Try again.\n\(reason)")
            }
        default:
            closed(reason: "Unexpected reply from the computer")
        }
    }

    // MARK: - Messages

    private func handle(_ msg: [String: Any]) {
        guard let type = msg["t"] as? String else { return }
        switch type {
        case "welcome": welcomed(msg)
        case "state":
            if let object = msg["s"], let data = try? JSONSerialization.data(withJSONObject: object),
               let state = try? JSONDecoder().decode(RemoteState.self, from: data) {
                // TCP keeps order, so the newest frame is the current state.
                remote = state
                updateLockScreen()
            }
        case "got":
            if let id = msg["id"] as? String { pending[id]?.received = true }
        case "ack":
            if let id = msg["id"] as? String { pending[id] = nil; pendingCount = pending.count }
            if msg["ok"] as? Bool == false, let error = msg["error"] as? String, error != "duplicate" {
                // The computer's reason is technical ("invalid item", "missing episode"): the toast says what happened.
                showToast(error == "stale" ? "That’s no longer playing" : "\(connectedDesktop?.name ?? "The computer") couldn’t do that")
            }
        case "pong": break
        case "clock":
            // The computer is measuring the difference between our clocks.
            if let c = msg["c"] as? Double { send(["t": "clock-reply", "c": c, "s": Date().timeIntervalSince1970 * 1000]) }
        case "clock-offset":
            // The computer's clock minus ours, in ms.
            if let d = msg["d"] as? Double, d.isFinite { clockDelta = d }
        case "sync-config":
            if let enabled = msg["enabled"] as? Bool, let id = connectedDeskId {
                updatePair(id) { $0.syncEnabled = enabled }
            }
        case "sync-doc": receivedDoc(msg)
        case "sync-request":
            if msg["mode"] as? String == "replace" { sendDoc(mode: "replace", reply: false) }
        case "fresh-copy-offer":
            if let id = connectedDeskId {
                offer = Offer(deskId: id, name: connectedDesktop?.name ?? "Computer", doc: SyncDoc.validated(msg["doc"])?.shifted(by: -clockDelta))
            }
        case "fresh-copy-result":
            if msg["ok"] as? Bool == true, let id = connectedDeskId {
                updatePair(id) { $0.syncEnabled = true; $0.lastSync = Date() }
                showToast("\(connectedDesktop?.name ?? "Computer") now matches this iPhone")
            } else {
                showToast("Copy was cancelled on the computer")
            }
        case "revoke":
            if let id = connectedDeskId {
                let name = connectedDesktop?.name ?? "The computer"
                suppressReconnect = true
                removePair(id)
                teardown()
                phase = .idle
                showToast("\(name) removed this iPhone")
            }
        case "bye":
            suppressReconnect = true
            teardown()
            phase = .idle
        default: break
        }
    }

    private func welcomed(_ msg: [String: Any]) {
        guard case .hello(var desk, _, _)? = mode else { return }
        let first = msg["firstPairing"] as? Bool == true
        desk.syncEnabled = msg["syncEnabled"] as? Bool ?? desk.syncEnabled
        if let name = msg["deskName"] as? String, !name.isEmpty { desk.name = name }
        desk.lastSeen = Date()
        if let i = paired.firstIndex(where: { $0.deskId == desk.deskId }) {
            desk.lastSync = paired[i].lastSync
            desk.autoReconnect = paired[i].autoReconnect
            paired[i] = desk
        } else {
            paired.append(desk)
        }
        savePairs()
        connectedDeskId = desk.deskId
        UserDefaults.standard.set(desk.deskId, forKey: Self.lastDeskKey)
        phase = .connected
        remote = nil
        startKeepAlive()
        send(["t": "state-request"])
        let deskVersion = (msg["appVersion"] as? String) ?? ""
        if UpdateChecker.compare(deskVersion, UpdateChecker.currentVersion) != 0 || deskVersion.isEmpty {
            // Reconnects happen often; warn once per computer and version per launch.
            if warnedVersions.insert(desk.deskId + deskVersion).inserted {
                let mismatch = VersionMismatch(deskId: desk.deskId, deskName: desk.name, desktopVersion: deskVersion)
                Task { @MainActor [weak self] in
                    // After the sync prompt / connect sheet has had a chance to settle.
                    try? await Task.sleep(nanoseconds: first ? 1_600_000_000 : 300_000_000)
                    self?.versionMismatch = mismatch
                }
            }
        }
        if first {
            showToast("Paired with \(desk.name)")
            // Let the connect sheet finish dismissing before asking.
            Task { @MainActor [weak self] in
                try? await Task.sleep(nanoseconds: 900_000_000)
                self?.syncPrompt = desk
            }
        } else if desk.syncEnabled {
            sendDoc(mode: "merge", reply: true)
        }
        if let pending = pendingPlay, pending.until > Date() { send(pending.command) }
        pendingPlay = nil
    }

    private func receivedDoc(_ msg: [String: Any]) {
        guard let id = connectedDeskId, let sync else { return }
        guard let valid = SyncDoc.validated(msg["doc"]) else {
            showToast("Couldn’t read the data from \(connectedDesktop?.name ?? "the computer")")
            return
        }
        // Convert the computer's timestamps to this iPhone's clock.
        let doc = valid.shifted(by: -clockDelta)
        if msg["mode"] as? String == "replace" {
            guard let until = pendingReplaceUntil, until > Date() else { return } // we never asked
            pendingReplaceUntil = nil
            sync.replaceFromRemote(doc)
            updatePair(id) { $0.syncEnabled = true; $0.lastSync = Date() }
            send(["t": "sync-config", "enabled": true])
            sendDoc(mode: "merge", reply: false)
            showToast("Copied from \(connectedDesktop?.name ?? "your computer")")
            return
        }
        guard connectedDesktop?.syncEnabled == true else { return }
        sync.mergeRemote(doc)
        updatePair(id) { $0.lastSync = Date() }
        if msg["reply"] as? Bool == true { sendDoc(mode: "merge", reply: false) }
    }

    private func sendDoc(mode: String, reply: Bool) {
        guard let doc = sync?.current.compactedIfHuge().jsonObject else { return }
        send(["t": "sync-doc", "mode": mode, "reply": reply, "doc": doc])
    }

    private func pushLocalChanges() {
        guard isConnected, connectedDesktop?.syncEnabled == true else { return }
        sendDoc(mode: "merge", reply: false)
    }

    // MARK: - Sending

    private func sendPlain(_ msg: [String: Any]) {
        guard let conn = connection, let data = try? JSONSerialization.data(withJSONObject: msg) else { return }
        conn.send(content: LinkFrameReader.encode(data), completion: .contentProcessed { _ in })
    }

    @discardableResult
    private func send(_ msg: [String: Any]) -> Bool {
        guard let conn = connection, cipher != nil,
              let data = try? JSONSerialization.data(withJSONObject: msg),
              let sealed = try? cipher?.seal(data) else { return false }
        conn.send(content: LinkFrameReader.encode(sealed), completion: .contentProcessed { _ in })
        return true
    }

    // MARK: - Remote playback commands

    /// Transport and selection commands apply to whatever is playing on the
    /// computer right now; the desktop drops them if that has changed.
    @discardableResult
    func command(_ action: String, _ args: [String: Any] = [:]) -> Bool {
        guard isConnected else {
            showToast("Not connected to \(playbackTarget?.name ?? "your computer")")
            return false
        }
        var msg = args
        let id = UUID().uuidString
        msg["t"] = "cmd"
        msg["id"] = id
        msg["action"] = action
        msg["session"] = remote?.session ?? ""
        // A newer seek/skip replaces older ones still waiting; only the
        // latest position matters, so stale ones aren't retried.
        if ["seek", "skip"].contains(action) {
            for (key, p) in pending where ["seek", "skip"].contains(p.action) { pending[key] = nil }
        }
        pending[id] = PendingCommand(msg: msg, action: action, sentAt: Date(), attempts: 1, received: false)
        pendingCount = pending.count
        startCommandWatch()
        return send(msg)
    }

    // MARK: - Command delivery
    //
    // Each command gets two replies: "got" when the computer receives it and
    // "ack" once its player has actually done it (the computer checks, e.g.
    // that the video really moved to the new time). No "got" within 2s means
    // the message was lost, so it's resent with the same id — the computer
    // runs each id only once and replays its answer. No "ack" means it
    // arrived but didn't take effect, which is reported.

    private struct PendingCommand {
        var msg: [String: Any]
        var action: String
        var sentAt: Date
        var attempts: Int
        var received: Bool
    }

    @ObservationIgnored private var pending: [String: PendingCommand] = [:]
    @ObservationIgnored private var watchTask: Task<Void, Never>?
    /// Commands sent but not yet confirmed (drives a small "sending" spinner).
    private(set) var pendingCount = 0

    private func startCommandWatch() {
        guard watchTask == nil else { return }
        watchTask = Task { @MainActor [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(nanoseconds: 500_000_000)
                guard let self else { return }
                if self.pending.isEmpty { self.watchTask = nil; return }
                self.checkPending()
            }
        }
    }

    private func checkPending() {
        let now = Date()
        for (id, var p) in pending {
            let age = now.timeIntervalSince(p.sentAt)
            if !p.received && age > 2 {
                if p.attempts < 3 && isConnected {
                    p.attempts += 1
                    p.sentAt = now
                    pending[id] = p
                    send(p.msg)
                } else {
                    pending[id] = nil
                    showToast("\(playbackTarget?.name ?? "Your computer") didn’t get that. Reconnecting…")
                    // The connection is likely dead even if TCP hasn't noticed.
                    if let desk = connectedDeskId { closed(reason: nil); connect(desk, auto: false) }
                }
            } else if p.received && age > 10 {
                pending[id] = nil
                showToast("\(playbackTarget?.name ?? "Your computer") got that but didn’t confirm it worked")
            }
        }
        pendingCount = pending.count
    }

    // MARK: - Periodic refresh
    //
    // While the app is running (foreground, or background with the lock
    // screen remote): every 10s when something is playing on the computer,
    // otherwise every 60s — reconnect if needed, refresh playback state and,
    // with sync on, merge saved data.

    @ObservationIgnored private var refreshLoop: Task<Void, Never>?

    private func startRefreshLoop() {
        guard refreshLoop == nil else { return }
        refreshLoop = Task { @MainActor [weak self] in
            var last = Date.distantPast
            while !Task.isCancelled {
                try? await Task.sleep(nanoseconds: 1_000_000_000)
                guard let self else { return }
                let playing = self.remote?.open == true && self.remote?.playing == true
                // Disconnected: retry often, in case Bonjour misses the computer coming up.
                let interval: TimeInterval = !self.isConnected ? 8 : (playing ? 10 : 60)
                guard Date().timeIntervalSince(last) >= interval else { continue }
                last = Date()
                self.periodicRefresh()
            }
        }
    }

    private func periodicRefresh() {
        let active = UIApplication.shared.applicationState == .active
        guard active || RemoteNowPlaying.shared.isActive else { return }
        if isConnected {
            send(["t": "state-request"])
            if connectedDesktop?.syncEnabled == true { sendDoc(mode: "merge", reply: true) }
            return
        }
        if case .connecting = phase { return }
        let id = playbackTargetId ?? UserDefaults.standard.string(forKey: Self.lastDeskKey)
        if let id, paired.contains(where: { $0.deskId == id }) { connect(id, auto: true) }
    }

    private func itemObject(_ item: MediaItem) -> Any? {
        guard let data = try? JSONEncoder().encode(SyncEngine.item(item)) else { return nil }
        return try? JSONSerialization.jsonObject(with: data)
    }

    /// Starts a title on the computer. If it isn't connected yet, the
    /// request waits up to 10 seconds for the connection, then is dropped.
    func playOnDesktop(_ action: String, item: MediaItem, extra: [String: Any]) {
        guard let target = playbackTarget, let itemObject = itemObject(item) else { return }
        var msg = extra
        msg["t"] = "cmd"
        msg["id"] = UUID().uuidString
        msg["action"] = action
        msg["item"] = itemObject
        lastPlayRequest = Date()
        if isConnected(to: target.deskId) {
            send(msg)
        } else {
            pendingPlay = (msg, Date().addingTimeInterval(10))
            connect(target.deskId, auto: false)
        }
    }

    // MARK: - Settings actions

    func setSync(_ deskId: String, enabled: Bool) {
        updatePair(deskId) { $0.syncEnabled = enabled }
        guard isConnected(to: deskId) else { return }
        send(["t": "sync-config", "enabled": enabled])
        if enabled { sendDoc(mode: "merge", reply: true) }
    }

    func setAutoReconnect(_ deskId: String, enabled: Bool) {
        updatePair(deskId) { $0.autoReconnect = enabled }
        if isConnected(to: deskId) { send(["t": "set-auto", "enabled": enabled]) }
    }

    func syncNow(_ deskId: String) {
        guard isConnected(to: deskId) else { connect(deskId, auto: false); return }
        sendDoc(mode: "merge", reply: true)
        showToast("Syncing…")
    }

    /// This iPhone → computer. The computer asks its user to confirm.
    func copyToDesktop(_ deskId: String) {
        guard isConnected(to: deskId), let doc = sync?.current.compactedIfHuge().jsonObject else { return }
        send(["t": "fresh-copy-offer", "doc": doc])
        showToast("Confirm on \(connectedDesktop?.name ?? "your computer")")
    }

    /// Computer → this iPhone. Only call after the user confirmed here.
    func copyFromDesktop(_ deskId: String) {
        guard isConnected(to: deskId) else { return }
        pendingReplaceUntil = Date().addingTimeInterval(60)
        send(["t": "sync-request", "mode": "replace"])
    }

    func resolveOffer(accept: Bool) {
        guard let offer else { return }
        self.offer = nil
        guard isConnected(to: offer.deskId) else { return }
        if accept, let doc = offer.doc {
            sync?.replaceFromRemote(doc)
            updatePair(offer.deskId) { $0.syncEnabled = true; $0.lastSync = Date() }
            send(["t": "sync-config", "enabled": true])
            showToast("This iPhone now matches \(offer.name)")
        }
        send(["t": "fresh-copy-result", "ok": accept && offer.doc != nil])
    }

    enum SyncChoice { case none, fromPhone, fromDesktop }

    func answerSyncPrompt(_ choice: SyncChoice) {
        guard let desk = syncPrompt else { return }
        syncPrompt = nil
        switch choice {
        case .none: setSync(desk.deskId, enabled: false)
        case .fromPhone: copyToDesktop(desk.deskId)
        case .fromDesktop: copyFromDesktop(desk.deskId)
        }
    }

    func disconnect() {
        suppressReconnect = true
        send(["t": "bye"])
        teardown()
        phase = .idle
    }

    /// Forgets the pairing; the computer will need to show a new code.
    /// Data already copied to this iPhone stays.
    func forget(_ deskId: String) {
        if isConnected(to: deskId) {
            suppressReconnect = true
            send(["t": "revoke"])
            // Let the revoke go out before closing.
            let gen = generation
            Task { @MainActor [weak self] in
                try? await Task.sleep(nanoseconds: 300_000_000)
                guard let self, self.generation == gen else { return }
                self.teardown()
            }
            phase = .idle
        }
        removePair(deskId)
    }

    private func removePair(_ deskId: String) {
        paired.removeAll { $0.deskId == deskId }
        savePairs()
        if playbackTargetId == deskId { setPlaybackTarget(nil) }
        if connectedDeskId == deskId { connectedDeskId = nil; remote = nil }
    }

    // MARK: - Lifecycle

    func appBecameActive() {
        let id = playbackTargetId ?? UserDefaults.standard.string(forKey: Self.lastDeskKey)
        guard let id, paired.contains(where: { $0.deskId == id }), !isConnected(to: id) else { return }
        connect(id, auto: true)
    }

    /// Keeps the lock screen player in step with the computer.
    private func updateLockScreen() {
        RemoteNowPlaying.shared.update(remote, connected: isConnected, enabled: routesPlayback)
    }

    func appEnteredBackground() {
        // While mirroring the computer on the lock screen, the silent audio
        // keeps us running, so the connection stays up and in sync.
        if RemoteNowPlaying.shared.isActive && isConnected { stopBrowsing(); return }
        // Otherwise iOS suspends us shortly; close cleanly and reconnect on return.
        suppressReconnect = true
        teardown()
        phase = .idle
        stopBrowsing()
    }

    private func startKeepAlive() {
        keepAliveTask?.cancel()
        keepAliveTask = Task { @MainActor [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(nanoseconds: 15_000_000_000)
                guard let self, !Task.isCancelled, self.isConnected else { return }
                if Date().timeIntervalSince(self.lastReceived) > 45 {
                    self.closed(reason: "The computer stopped responding")
                    return
                }
                self.send(["t": "ping"])
            }
        }
    }

    private func teardown() {
        RemoteNowPlaying.shared.stop()
        // Commands never carry over to a new connection.
        pending.removeAll()
        pendingCount = 0
        generation += 1
        keepAliveTask?.cancel()
        connectTimeoutTask?.cancel()
        connection?.cancel()
        connection = nil
        cipher = nil
        ephemeral = nil
    }

    private func closed(reason: String?) {
        let wasConnected = isConnected
        let deskId = connectedDeskId
        let attempt = mode
        teardown()
        if wasConnected, let deskId {
            updatePair(deskId) { $0.lastSeen = Date() }
            phase = .idle
            // Desktop playback carries on; try to come back once.
            if !suppressReconnect, UIApplication.shared.applicationState == .active {
                Task { @MainActor [weak self] in
                    try? await Task.sleep(nanoseconds: 2_000_000_000)
                    self?.connect(deskId, auto: true)
                }
            }
            return
        }
        // Not connected yet: try QR addresses after Bonjour, then give up.
        if case .hello(let desk, let auto, let code)? = attempt, !suppressReconnect,
           hostIndex + 1 < desk.hosts.count + (bonjourEndpoint == nil ? 0 : 1) {
            hostIndex += 1
            open(desk: desk, auto: auto, code: code)
            return
        }
        if case .pairRequest? = attempt {
            // The sentence first; the reason after it goes in Copy Details (see LinkMessage).
            fail("Couldn’t reach the computer. Check that Vela is open on it and both are on the same Wi-Fi."
                 + (reason.map { "\n" + $0 } ?? ""))
            return
        }
        if case .connecting = phase {
            fail("Couldn’t connect to the computer. Check that Vela is open on it and both are on the same Wi-Fi."
                 + (reason.map { "\n" + $0 } ?? ""))
        }
    }

    private func fail(_ message: String) {
        phase = .failed(message)
        pendingPlay = nil
    }

    func showToast(_ message: String) {
        toastTask?.cancel()
        toastMessage = message
        toastTask = Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: 2_200_000_000)
            guard !Task.isCancelled else { return }
            self?.toastMessage = nil
        }
    }
}
