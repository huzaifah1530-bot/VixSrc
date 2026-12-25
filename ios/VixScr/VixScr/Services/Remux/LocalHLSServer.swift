import Foundation
import Network

/// A tiny HTTP server on the loopback interface that hands AVPlayer the
/// playlist and segments of the current `RemuxSession`. Only this app can
/// reach it: it listens on the loopback interface, answers only requests for
/// a random secret path, and checks the Host header.
final class LocalHLSServer: @unchecked Sendable {
    static let shared = LocalHLSServer()

    let secret: String = {
        let letters = Array("abcdefghijklmnopqrstuvwxyz0123456789")
        return String((0..<24).map { _ in letters.randomElement() ?? "x" })
    }()

    private let queue = DispatchQueue(label: "vela.remux.http")
    private let lock = NSLock()
    private var listenerBox: ListenerBox?
    private var boundPort: UInt16 = 0

    private final class ListenerBox: @unchecked Sendable {
        let listener: NWListener
        init(_ listener: NWListener) { self.listener = listener }
    }

    private final class ConnectionBox: @unchecked Sendable {
        let connection: NWConnection
        init(_ connection: NWConnection) { self.connection = connection }
    }

    /// A response sent as it comes (the resume cache's files): the head, then the body in pieces.
    private final class StreamResponse: ByteResponse, @unchecked Sendable {
        private let box: ConnectionBox
        private let keepAlive: Bool
        private let next: @Sendable () -> Void
        private let lock = NSLock()
        private var gone = false
        private var finished = false

        init(box: ConnectionBox, keepAlive: Bool, next: @escaping @Sendable () -> Void) {
            self.box = box
            self.keepAlive = keepAlive
            self.next = next
        }

        func head(status: Int, headers: [(String, String)]) async -> Bool {
            let reason: String
            switch status {
            case 200: reason = "OK"
            case 206: reason = "Partial Content"
            case 416: reason = "Range Not Satisfiable"
            case 502: reason = "Bad Gateway"
            default: reason = "Error"
            }
            var text = "HTTP/1.1 \(status) \(reason)\r\n"
            for (name, value) in headers { text += "\(name): \(value)\r\n" }
            text += "Cache-Control: no-store\r\n"
            text += keepAlive ? "Connection: keep-alive\r\n\r\n" : "Connection: close\r\n\r\n"
            return await send(Data(text.utf8))
        }

        func write(_ data: Data) async -> Bool { await send(data) }

        private func send(_ data: Data) async -> Bool {
            if isGone() { return false }
            let connection = box.connection
            return await withCheckedContinuation { (cont: CheckedContinuation<Bool, Never>) in
                connection.send(content: data, completion: .contentProcessed { [weak self] error in
                    if error != nil { self?.markGone() }
                    cont.resume(returning: error == nil)
                })
            }
        }

        // (Locking has to stay out of async functions.)
        private func isGone() -> Bool {
            lock.lock()
            defer { lock.unlock() }
            return gone
        }

        private func markGone() {
            lock.lock()
            gone = true
            lock.unlock()
        }

        func finish(complete: Bool) {
            lock.lock()
            let already = finished
            finished = true
            let isGone = gone
            lock.unlock()
            guard !already else { return }
            if complete && keepAlive && !isGone { next() } else { box.connection.cancel() }
        }
    }

    private final class Once: @unchecked Sendable {
        private let lock = NSLock()
        private var taken = false
        func take() -> Bool {
            lock.lock()
            defer { lock.unlock() }
            if taken { return false }
            taken = true
            return true
        }
    }

    var port: UInt16 {
        lock.lock()
        defer { lock.unlock() }
        return boundPort
    }

    /// Starts listening (once) and returns the port.
    /// The port of a running listener, if there is one. (Locking has to stay out of async code.)
    private func runningPort() -> UInt16? {
        lock.lock()
        defer { lock.unlock() }
        return listenerBox != nil && boundPort != 0 ? boundPort : nil
    }

    private func remember(_ box: ListenerBox, port: UInt16) {
        lock.lock()
        listenerBox = box
        boundPort = port
        loggedRequests = 0
        lock.unlock()
    }

    func start() async throws -> UInt16 {
        // Every new file logs its first requests again.
        resetRequestLog()
        if let existing = runningPort() {
            // A listener iOS has quietly taken away (app in the background, a network change) still looks
            // alive from here, and the player would then wait on a stream that never answers. Ask it.
            if await answers(on: existing) {
                RemuxLog.shared.add("local server reused on port \(existing)")
                return existing
            }
            RemuxLog.shared.add("local server on port \(existing) didn’t answer; starting a new one")
            dropRunning()
        }

        let parameters = NWParameters.tcp
        parameters.requiredInterfaceType = .loopback
        let listener = try NWListener(using: parameters)
        let box = ListenerBox(listener)
        listener.newConnectionHandler = { [weak self] connection in self?.accept(connection) }
        let serverQueue = self.queue
        let port: UInt16 = try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<UInt16, Error>) in
            let once = Once()
            listener.stateUpdateHandler = { state in
                switch state {
                case .ready:
                    if once.take() { continuation.resume(returning: box.listener.port?.rawValue ?? 0) }
                case .failed(let error):
                    if once.take() { continuation.resume(throwing: error) }
                case .cancelled:
                    if once.take() { continuation.resume(throwing: CancellationError()) }
                default:
                    break
                }
            }
            listener.start(queue: serverQueue)
        }
        guard port != 0 else {
            listener.cancel()
            throw RemuxError.open("the local server got no port")
        }
        // After startup, a failed or cancelled listener (iOS can take it away in the background) is dropped so
        // the next start makes a new one.
        listener.stateUpdateHandler = { [weak self] state in
            switch state {
            case .failed(let error):
                RemuxLog.shared.add("local server stopped: \(error.localizedDescription)")
                self?.reset(box)
            case .cancelled:
                self?.reset(box)
            case .waiting(let error):
                RemuxLog.shared.add("local server waiting: \(error.localizedDescription)")
            default:
                break
            }
        }
        remember(box, port: port)
        RemuxLog.shared.add("local server on port \(port)")
        return port
    }

    /// Whether the running listener answers a request of its own. (Locking stays out of async code: this only
    /// awaits the network call.)
    private func answers(on port: UInt16) async -> Bool {
        guard let url = URL(string: "http://127.0.0.1:\(port)/\(secret)/ping") else { return false }
        var request = URLRequest(url: url)
        request.timeoutInterval = 2
        request.cachePolicy = .reloadIgnoringLocalCacheData
        guard let (_, response) = try? await URLSession.shared.data(for: request),
              (response as? HTTPURLResponse)?.statusCode == 200 else { return false }
        return true
    }

    /// Whether the server is running and answers a request of its own. iOS can take a listener away while the app is
    /// in the background without telling anyone; a player asking a port that no longer answers just sits there.
    func isAnswering() async -> Bool {
        guard let port = runningPort() else { return false }
        return await answers(on: port)
    }

    private func dropRunning() {
        lock.lock()
        let box = listenerBox
        listenerBox = nil
        boundPort = 0
        lock.unlock()
        box?.listener.cancel()
    }

    private func reset(_ box: ListenerBox) {
        lock.lock()
        if listenerBox === box {
            listenerBox = nil
            boundPort = 0
        }
        lock.unlock()
        box.listener.cancel()
    }

    // MARK: Connections

    private func accept(_ connection: NWConnection) {
        let box = ConnectionBox(connection)
        connection.start(queue: queue)
        receive(box, buffered: Data())
    }

    private func receive(_ box: ConnectionBox, buffered: Data) {
        box.connection.receive(minimumIncompleteLength: 1, maximumLength: 16 * 1024) { [weak self] data, _, isComplete, error in
            guard let self else { return }
            var buffer = buffered
            if let data { buffer.append(data) }
            if let end = buffer.range(of: Data("\r\n\r\n".utf8)) {
                let head = String(decoding: buffer[buffer.startIndex..<end.lowerBound], as: UTF8.self)
                let rest = Data(buffer[end.upperBound...])
                self.handle(head: head, box: box) { [weak self] in self?.receive(box, buffered: rest) }
            } else if error != nil || isComplete || buffer.count > 64 * 1024 {
                box.connection.cancel()
            } else {
                self.receive(box, buffered: buffer)
            }
        }
    }

    private func handle(head: String, box: ConnectionBox, next: @escaping @Sendable () -> Void) {
        let lines = head.components(separatedBy: "\r\n")
        let requestLine = (lines.first ?? "").split(separator: " ")
        guard requestLine.count >= 2 else {
            respond(box, status: 400, body: Data(), method: "GET", range: nil, closeAfter: true, next: next)
            return
        }
        let method = String(requestLine[0])
        let target = String(requestLine[1])
        var headers: [String: String] = [:]
        for line in lines.dropFirst() {
            guard let colon = line.firstIndex(of: ":") else { continue }
            headers[line[line.startIndex..<colon].lowercased()] = line[line.index(after: colon)...].trimmingCharacters(in: .whitespaces)
        }
        let close = headers["connection"]?.lowercased() == "close"
        let port = self.port
        if let host = headers["host"], host != "127.0.0.1:\(port)", host != "localhost:\(port)" {
            respond(box, status: 403, body: Data(), method: method, range: nil, closeAfter: true, next: next)
            return
        }
        guard method == "GET" || method == "HEAD" else {
            respond(box, status: 405, body: Data(), method: method, range: nil, closeAfter: true, next: next)
            return
        }
        let path = target.split(separator: "?", maxSplits: 1).first.map(String.init) ?? target
        let parts = path.split(separator: "/").map(String.init)
        // The server checking on itself before a new file is opened (see `start`).
        if parts.count == 2, parts[0] == secret, parts[1] == "ping" {
            respond(box, status: 200, type: "text/plain", body: Data("ok".utf8), method: method, range: nil, closeAfter: true, next: next)
            return
        }
        // A file playing through the resume cache, by byte range: /<secret>/f/<id>/video.mkv
        if parts.count >= 3, parts[0] == secret, parts[1] == "f", let file = FileCacheService.shared.session(id: parts[2]) {
            let response = StreamResponse(box: box, keepAlive: !close, next: next)
            let range = headers["range"]
            Task { await file.serve(method: method, range: range, response: response) }
            return
        }
        // A stream playing through the resume cache (playlists and segments by local name).
        if parts.count == 3, parts[0] == secret, let cached = ResumeCacheService.shared.session(id: parts[1]) {
            let name = parts[2]
            let range = headers["range"]
            Task { [weak self] in
                let fetched = await cached.resource(name)
                guard let self else { return }
                self.queue.async {
                    if let fetched {
                        self.respond(box, status: 200, type: fetched.type, body: fetched.data, method: method, range: range,
                                     closeAfter: close, next: next)
                    } else {
                        self.respond(box, status: 502, body: Data(), method: method, range: nil, closeAfter: close, next: next)
                    }
                }
            }
            return
        }
        guard parts.count == 3, parts[0] == secret, let session = RemuxService.shared.session(id: parts[1]) else {
            respond(box, status: 404, body: Data(), method: method, range: nil, closeAfter: close, next: next)
            return
        }
        let range = headers["range"]
        logRequest("\(method) \(parts[2])")
        // HEVC: the sound-only stream the sound reader uses (audio.m3u8, a0.ts, a1.ts…).
        if parts[2] == "audio.m3u8" {
            respond(box, status: 200, type: "application/vnd.apple.mpegurl", body: Data(session.soundPlaylist().utf8),
                    method: method, range: range, closeAfter: close, next: next)
            return
        }
        if parts[2].hasPrefix("a"), parts[2].hasSuffix(".ts"), let number = Int(parts[2].dropFirst().dropLast(3)) {
            session.soundSegment(number) { [weak self] data in
                guard let self else { return }
                self.queue.async {
                    if let data {
                        self.respond(box, status: 200, type: "video/mp2t", body: data, method: method, range: range, closeAfter: close, next: next)
                    } else {
                        self.respond(box, status: 503, body: Data(), method: method, range: nil, closeAfter: close, next: next)
                    }
                }
            }
            return
        }
        if parts[2] == "index.m3u8" {
            respond(box, status: 200, type: "application/vnd.apple.mpegurl", body: Data(session.playlist().utf8),
                    method: method, range: range, closeAfter: close, next: next)
            return
        }
        // Subtitle lines read from the file so far: sub0.vtt, sub1.vtt…
        if parts[2].hasPrefix("sub"), parts[2].hasSuffix(".vtt"), let track = Int(parts[2].dropFirst(3).dropLast(4)) {
            respond(box, status: 200, type: "text/vtt; charset=utf-8", body: Data(session.webVTT(track: track).utf8),
                    method: method, range: nil, closeAfter: close, next: next)
            return
        }
        // HEVC: the init segment shared by every fragment.
        if parts[2] == "init.mp4" {
            session.initSegment { [weak self] data in
                guard let self else { return }
                self.queue.async {
                    if let data {
                        self.respond(box, status: 200, type: "video/mp4", body: data, method: method, range: range, closeAfter: close, next: next)
                    } else {
                        self.respond(box, status: 503, body: Data(), method: method, range: nil, closeAfter: close, next: next)
                    }
                }
            }
            return
        }
        let isTransportStream = parts[2].hasSuffix(".ts")
        guard isTransportStream || parts[2].hasSuffix(".m4s"), let number = Int(parts[2].dropLast(isTransportStream ? 3 : 4)) else {
            respond(box, status: 404, body: Data(), method: method, range: nil, closeAfter: close, next: next)
            return
        }
        session.segment(number) { [weak self] data in
            guard let self else { return }
            self.queue.async {
                if let data {
                    self.logServed("\(parts[2]) (\(data.count / 1024) KB)")
                    self.respond(box, status: 200, type: isTransportStream ? "video/mp2t" : "video/mp4", body: data,
                                 method: method, range: range, closeAfter: close, next: next)
                } else {
                    self.respond(box, status: 503, body: Data(), method: method, range: nil, closeAfter: close, next: next)
                }
            }
        }
    }

    /// The first requests after the server (re)starts go in the Player log, so a stream that never starts can
    /// be told apart from one that was never asked for.
    private var loggedRequests = 0
    /// (Locking has to stay out of async functions.)
    private func resetRequestLog() {
        lock.lock()
        loggedRequests = 0
        lock.unlock()
    }

    private func logRequest(_ text: String) {
        lock.lock()
        loggedRequests += 1
        let count = loggedRequests
        lock.unlock()
        if count <= 14 { RemuxLog.shared.add("player asked: \(text)") }
    }

    /// A segment going to the player, for the first few requests only (the gap to "player asked" is the wait).
    private func logServed(_ text: String) {
        lock.lock()
        let count = loggedRequests
        lock.unlock()
        if count <= 14 { RemuxLog.shared.add("serving \(text)") }
    }

    private func respond(_ box: ConnectionBox, status: Int, type: String? = nil, body: Data, method: String,
                         range: String?, closeAfter: Bool, next: @escaping @Sendable () -> Void) {
        if status >= 400 { RemuxLog.shared.add("local server answered \(status) (\(method))") }
        var status = status
        var payload = body
        var extra = ""
        // A single byte range, as AVPlayer sometimes asks for.
        if status == 200, let range, range.hasPrefix("bytes="), !body.isEmpty {
            let spec = range.dropFirst(6).split(separator: "-", maxSplits: 1, omittingEmptySubsequences: false)
            if spec.count == 2 {
                let total = body.count
                var first = Int(spec[0])
                var last = Int(spec[1])
                if first == nil, let suffix = last {          // "-N": the last N bytes
                    first = max(0, total - suffix)
                    last = total - 1
                }
                let from = first ?? 0
                let to = min(last ?? (total - 1), total - 1)
                if from <= to, from < total {
                    payload = body.subdata(in: from..<(to + 1))
                    status = 206
                    extra = "Content-Range: bytes \(from)-\(to)/\(total)\r\n"
                } else {
                    payload = Data()
                    status = 416
                    extra = "Content-Range: bytes */\(total)\r\n"
                }
            }
        }
        let reason: String
        switch status {
        case 200: reason = "OK"
        case 206: reason = "Partial Content"
        case 400: reason = "Bad Request"
        case 403: reason = "Forbidden"
        case 404: reason = "Not Found"
        case 405: reason = "Method Not Allowed"
        case 416: reason = "Range Not Satisfiable"
        case 502: reason = "Bad Gateway"
        default: reason = "Service Unavailable"
        }
        var head = "HTTP/1.1 \(status) \(reason)\r\n"
        if let type { head += "Content-Type: \(type)\r\n" }
        head += "Content-Length: \(payload.count)\r\nAccept-Ranges: bytes\r\nCache-Control: no-store\r\n\(extra)"
        head += closeAfter ? "Connection: close\r\n\r\n" : "Connection: keep-alive\r\n\r\n"
        var out = Data(head.utf8)
        if method != "HEAD" { out.append(payload) }
        box.connection.send(content: out, completion: .contentProcessed { _ in
            if closeAfter { box.connection.cancel() } else { next() }
        })
    }
}
