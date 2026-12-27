import Foundation

/// How a saved copy is doing, for the slow-connection warning (HLS streams and files alike).
struct ResumeStatus: Sendable {
    /// Where the saved part starts and ends (seconds).
    let savedFrom: Double
    let savedUntil: Double
    /// The real stream has been found and is the same one.
    let attached: Bool
    /// Seconds of video the real stream downloads per second; nil until measured.
    let rate: Double?
    let failed: String?
    /// Nothing is left to download after the saved part (it reaches the end of the video): no warning is needed.
    var complete = false
}

/// What is kept with a saved file: enough to start it again before its link is known.
struct FileCacheMeta: Codable, Sendable {
    var size: Int64
    var type: String?
    /// Torrentio: the file's release name, to pick the same file out of the list.
    var release: String
    /// Which player read it: "mpv", "apple" (made into segments on the phone), or "direct" (AVPlayer, a server's file).
    var player: String
    /// Where the viewer left, and how far (seconds) the saved bytes reach.
    var position: Double
    var savedUntil: Double
    /// Bytes per second of video over the saved part, for the speed check.
    var bps: Double
    /// The first byte after the saved run: where the stream carries on.
    var runEnd: Int64
}

/// The player's side of one request to the local server: the response head, then the body as it comes.
protocol ByteResponse: AnyObject, Sendable {
    func head(status: Int, headers: [(String, String)]) async -> Bool
    func write(_ data: Data) async -> Bool
    /// `complete`: the whole body was sent, so the connection can take the next request.
    func finish(complete: Bool)
}

/// One request to the real file, as a stream of data. Stops reading while the data waits to be used, so a player that
/// has stopped reading never makes the phone download (or hold) more than a few MB ahead of it.
final class OriginFetch: NSObject, URLSessionDataDelegate, @unchecked Sendable {
    private let lock = NSLock()
    private var queue: [Data] = []
    private var queued = 0
    private var finished = false
    private var dataWaiter: CheckedContinuation<Data?, Never>?
    private var responseWaiter: CheckedContinuation<HTTPURLResponse?, Never>?
    private var response: HTTPURLResponse?
    private var responded = false
    private var suspended = false
    private var task: URLSessionDataTask?
    private var session: URLSession?
    private static let pauseAbove = 8 * 1024 * 1024
    private static let resumeBelow = 2 * 1024 * 1024

    init(request: URLRequest) {
        super.init()
        let config = URLSessionConfiguration.ephemeral
        config.timeoutIntervalForRequest = 30
        config.urlCache = nil
        config.requestCachePolicy = .reloadIgnoringLocalCacheData
        let session = URLSession(configuration: config, delegate: self, delegateQueue: nil)
        let task = session.dataTask(with: request)
        lock.lock()
        self.session = session
        self.task = task
        lock.unlock()
        task.resume()
    }

    /// The response head, or nil if the request failed.
    func waitResponse() async -> HTTPURLResponse? {
        await withCheckedContinuation { (cont: CheckedContinuation<HTTPURLResponse?, Never>) in
            lock.lock()
            if responded {
                let r = response
                lock.unlock()
                cont.resume(returning: r)
                return
            }
            responseWaiter = cont
            lock.unlock()
        }
    }

    /// The next piece of the body, or nil at the end.
    func next() async -> Data? {
        await withCheckedContinuation { (cont: CheckedContinuation<Data?, Never>) in
            lock.lock()
            if !queue.isEmpty {
                let data = queue.removeFirst()
                queued -= data.count
                let wake = suspended && queued < Self.resumeBelow
                if wake { suspended = false }
                let task = self.task
                lock.unlock()
                if wake { task?.resume() }
                cont.resume(returning: data)
                return
            }
            if finished {
                lock.unlock()
                cont.resume(returning: nil)
                return
            }
            dataWaiter = cont
            lock.unlock()
        }
    }

    func cancel() {
        lock.lock()
        let task = self.task
        lock.unlock()
        task?.cancel()
        end()
    }

    private func setResponse(_ r: HTTPURLResponse?) {
        lock.lock()
        guard !responded else { lock.unlock(); return }
        responded = true
        response = r
        let waiter = responseWaiter
        responseWaiter = nil
        lock.unlock()
        waiter?.resume(returning: r)
    }

    private func end() {
        setResponse(nil)
        lock.lock()
        finished = true
        let waiter = dataWaiter
        dataWaiter = nil
        let session = self.session
        self.session = nil
        lock.unlock()
        waiter?.resume(returning: nil)
        session?.finishTasksAndInvalidate()
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse,
                    completionHandler: @escaping @Sendable (URLSession.ResponseDisposition) -> Void) {
        setResponse(response as? HTTPURLResponse)
        completionHandler(.allow)
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        lock.lock()
        if let waiter = dataWaiter {
            dataWaiter = nil
            lock.unlock()
            waiter.resume(returning: data)
            return
        }
        queue.append(data)
        queued += data.count
        let pause = !suspended && queued > Self.pauseAbove
        if pause { suspended = true }
        lock.unlock()
        if pause { dataTask.suspend() }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        end()
    }
}

/// The resume cache for whole files: a pass-through between the player (mpv, AVPlayer, or the phone's own converter)
/// and the file. It forwards the player's byte-range requests, passes the bytes on, and writes them to disk as they go
/// by. It never asks for anything the player didn't, with one exception: when a saved copy is playing and the real file
/// has been found, it reads on from where the saved bytes end, which is what the player asks for next, so the stream is
/// running by the time the saved part is used up. (Port of the desktop app's fileCache.ts.)
///
/// What is kept when the viewer leaves: what the player read while opening the file (the first 16 MB, and small reads
/// like an index at the end of the file), and one unbroken run from a little behind the viewer's position to where the
/// download had got: what was downloaded and not yet played. Played again, those bytes come from disk, so it starts at
/// once; anything else waits for the real file, and the request carries on from it without the player noticing.
actor FileCacheSession {
    private static let mib: Int64 = 1024 * 1024
    /// A piece on disk grows to this size, then the next one starts. Bytes are written as they arrive.
    private static let piece: Int64 = 256 * 1024
    /// A request starting this close after a run's end carries on that run (a pause, a reconnect, the next piece).
    private static let runGap: Int64 = 2 * 1024 * 1024
    /// A run this big is playback, not a look at the header or index.
    private static let indexMax: Int64 = 24 * 1024 * 1024
    /// Always kept: the start of the file (headers; an MP4's index when it comes first).
    private static let headKeep: Int64 = 16 * 1024 * 1024
    /// Whoever reads ahead asks for several pieces at once, so one can land before the piece in front of it.
    private static let outOfOrder: Int64 = 64 * 1024 * 1024
    private static let savedIndex = -1
    private static let savedRun = -2

    private struct Chunk { var start: Int64; var end: Int64; var file: String; var run: Int }
    private struct Mark { var e: Double; var end: Int64 }
    private struct Run { var start: Int64; var end: Int64; var reach: Int64; var first: Mark?; var latest: Mark? }
    private final class Pull: @unchecked Sendable {
        let start: Int64
        var cur: Int64
        let end: Int64
        var fetch: OriginFetch?
        init(start: Int64, end: Int64) { self.start = start; self.cur = start; self.end = end }
    }

    nonisolated let id: String
    nonisolated let key: String
    nonisolated let instant: Bool
    private let store = ResumeCacheStore.shared
    private var entry: ResumeCacheEntry
    private let folder: URL
    private var origin: URL?
    private var headers: [String: String]
    var release: String
    var player: String
    private var size: Int64 = -1
    private var type: String?
    private var chunks: [Chunk] = []
    private var runs: [Int: Run] = [:]
    private var nextRun = 1
    private var main: Int?
    private var pulls: [ObjectIdentifier: Pull] = [:]
    private var waiters: [UUID: CheckedContinuation<Void, Never>] = [:]
    private var failure: String?
    private var closed = false
    /// Deleted from Settings while playing: it carries on playing, and saves nothing.
    private var forgotten = false
    private var last: (t: Double, e: Double, fw: Int64?) = (0, 0, nil)
    private var lastPrune = Date.distantPast
    private(set) var saved: FileCacheMeta?
    private var prefetch: (bytes: Int64, firstAt: Date?, lastAt: Date?, done: Bool) = (0, nil, nil, false)
    private(set) var lastPosition: Double
    /// Where playback started (the resume point, for a saved copy).
    private let startPosition: Double

    init(key: String, instant: Bool, position: Double, origin: URL?, headers: [String: String], release: String, player: String) {
        self.id = UUID().uuidString.replacingOccurrences(of: "-", with: "").lowercased()
        self.key = key
        self.instant = instant
        self.origin = origin
        self.headers = headers
        self.release = release
        self.player = player
        self.lastPosition = position
        self.startPosition = position
        let store = ResumeCacheStore.shared
        var meta: FileCacheMeta?
        if instant, let old = store.entry(for: key), old.kind == "file" {
            meta = Self.readMeta(store.folder(old))
        } else if !instant, store.entry(for: key) != nil {
            // A new stream: whatever was saved for this episode before is replaced.
            store.remove(key: key)
        }
        let opened = store.open(key: key, kind: "file", position: position)
        entry = opened
        folder = store.folder(opened)
        if let meta {
            saved = meta
            size = meta.size
            type = meta.type
            self.release = meta.release
            self.player = meta.player
            chunks = Self.loadChunks(folder)
        }
    }

    static func readMeta(_ folder: URL) -> FileCacheMeta? {
        guard let data = try? Data(contentsOf: folder.appendingPathComponent("file.json")) else { return nil }
        return try? JSONDecoder().decode(FileCacheMeta.self, from: data)
    }

    /// The saved copy of `key`, when it reaches past `position`.
    static func savedMeta(key: String, position: Double) -> FileCacheMeta? {
        guard ResumeCacheSetting.enabled, let entry = ResumeCacheStore.shared.entry(for: key), entry.kind == "file",
              let meta = readMeta(ResumeCacheStore.shared.folder(entry)), meta.size > 0, meta.savedUntil >= position + 2 else { return nil }
        return meta
    }

    private static func loadChunks(_ folder: URL) -> [Chunk] {
        let names = (try? FileManager.default.contentsOfDirectory(atPath: folder.path)) ?? []
        var list: [Chunk] = []
        for name in names where name.hasSuffix(".bin") {
            let kind = name.first
            // A piece written but not yet named for what it is (the app was closed while playing): its size says its end.
            if kind == "n", let s = Int64(name.dropFirst().dropLast(4)),
               let bytes = (try? folder.appendingPathComponent(name).resourceValues(forKeys: [.fileSizeKey]))?.fileSize, bytes > 0 {
                list.append(Chunk(start: s, end: s + Int64(bytes), file: name, run: s < headKeep ? savedIndex : savedRun))
                continue
            }
            guard kind == "o" || kind == "c" else { continue }
            let parts = name.dropFirst().dropLast(4).split(separator: "-")
            guard parts.count == 2, let s = Int64(parts[0]), let e = Int64(parts[1]), e > s else { continue }
            list.append(Chunk(start: s, end: e, file: name, run: kind == "o" ? savedIndex : savedRun))
        }
        return list.sorted { $0.start < $1.start }
    }

    var failureReason: String? { failure }
    var hasOrigin: Bool { origin != nil }

    // MARK: Pieces on disk

    private func find(_ pos: Int64) -> Int? {
        var lo = 0, hi = chunks.count - 1
        while lo <= hi {
            let mid = (lo + hi) / 2
            if pos < chunks[mid].start { hi = mid - 1 } else if pos >= chunks[mid].end { lo = mid + 1 } else { return mid }
        }
        return nil
    }

    private func nextStart(after pos: Int64) -> Int64? {
        chunks.first { $0.start > pos }?.start
    }

    /// Writes `data` (starting at `start`) to disk at once, onto piece `into` when it carries on from it. Returns the
    /// piece's start, or nil when the bytes are already there.
    private func append(into: Int64?, start: Int64, data: Data, run: Int) -> Int64? {
        guard !data.isEmpty, !closed else { return into }
        var data = data
        if let next = nextStart(after: start), next < start + Int64(data.count) { data = data.prefix(Int(max(0, next - start))) }
        guard !data.isEmpty, find(start) == nil else { return nil }
        if let into, let i = chunks.firstIndex(where: { $0.start == into }), chunks[i].end == start, chunks[i].end - chunks[i].start < Self.piece {
            guard let handle = try? FileHandle(forWritingTo: folder.appendingPathComponent(chunks[i].file)) else { return nil }
            defer { try? handle.close() }
            do {
                try handle.seekToEnd()
                try handle.write(contentsOf: data)
            } catch { return nil }
            chunks[i].end += Int64(data.count)
            wake()
            return into
        }
        let name = "n\(start).bin"
        guard (try? data.write(to: folder.appendingPathComponent(name))) != nil else { return nil }
        let chunk = Chunk(start: start, end: start + Int64(data.count), file: name, run: run)
        if let at = chunks.firstIndex(where: { $0.start > start }) { chunks.insert(chunk, at: at) } else { chunks.append(chunk) }
        wake()
        return start
    }

    private func read(_ c: Chunk) -> Data? {
        try? Data(contentsOf: folder.appendingPathComponent(c.file))
    }

    private func drop(at index: Int) {
        try? FileManager.default.removeItem(at: folder.appendingPathComponent(chunks[index].file))
        chunks.remove(at: index)
    }

    // MARK: Waiting

    private func wake() {
        let all = waiters
        waiters.removeAll()
        for c in all.values { c.resume() }
    }

    private func waitChange(_ seconds: Double) async {
        let token = UUID()
        await withCheckedContinuation { (cont: CheckedContinuation<Void, Never>) in
            waiters[token] = cont
            Task { [weak self] in
                try? await Task.sleep(nanoseconds: UInt64(seconds * 1_000_000_000))
                await self?.fire(token)
            }
        }
    }

    private func fire(_ token: UUID) {
        waiters.removeValue(forKey: token)?.resume()
    }

    /// Waits for the real file. False if it doesn't come within 45 s, or the session ends.
    private func waitOrigin() async -> Bool {
        let until = Date().addingTimeInterval(45)
        while origin == nil, !closed, failure == nil, Date() < until { await waitChange(0.5) }
        return origin != nil && !closed && failure == nil
    }

    // MARK: Runs

    private func runFor(from: Int64, to: Int64) -> Int {
        for (id, r) in runs where from >= r.start && from <= max(r.end, r.reach) + Self.runGap {
            runs[id]?.reach = max(r.reach, to + 1)
            return id
        }
        let id = nextRun
        nextRun += 1
        runs[id] = Run(start: from, end: from, reach: to + 1, first: nil, latest: nil)
        return id
    }

    private func delivered(_ id: Int, upTo: Int64) {
        guard var r = runs[id] else { return }
        r.end = max(r.end, upTo)
        runs[id] = r
        // The run the player plays from: the latest one that is more than a look at a header or index.
        if r.end - r.start > Self.indexMax { main = id }
    }

    /// The run to keep: the one being played, else (a short watch) the biggest past the header.
    private var playingRunID: Int? {
        if let main { return main }
        return runs.filter { $0.value.start >= Self.headKeep }.max { ($0.value.end - $0.value.start) < ($1.value.end - $1.value.start) }?.key
    }

    // MARK: Serving the player

    func serve(method: String, range: String?, response: any ByteResponse) async {
        guard !closed, failure == nil else {
            _ = await response.head(status: 502, headers: [("Content-Length", "0")])
            response.finish(complete: true)
            return
        }
        var start: Int64 = 0
        var end: Int64 = -1
        var suffix: Int64?
        var bounded = false
        if let range, range.hasPrefix("bytes=") {
            let spec = range.dropFirst(6).split(separator: "-", maxSplits: 1, omittingEmptySubsequences: false)
            if spec.count == 2 {
                if let s = Int64(spec[0]) {
                    start = s
                    if let e = Int64(spec[1]) { end = e; bounded = true }
                } else if let n = Int64(spec[1]) {
                    suffix = n
                }
            }
        }

        // A new stream doesn't know the file's size yet: the player's own request tells it.
        var opened: OriginFetch?
        if size < 0 {
            guard await waitOrigin() else { await fail502(response); return }
            if suffix != nil {
                guard let probe = await request(from: 0, to: 0) else { await fail502(response); return }
                probe.cancel()
            } else {
                guard let first = await request(from: start, to: end >= 0 ? end : nil) else { await fail502(response); return }
                opened = first
            }
        }
        if let suffix { start = max(0, size - suffix); end = size - 1 }
        if end < 0 || end >= size { end = size - 1 }
        if start >= size || start > end {
            opened?.cancel()
            _ = await response.head(status: 416, headers: [("Content-Range", "bytes */\(size)"), ("Content-Length", "0")])
            response.finish(complete: true)
            return
        }
        var head: [(String, String)] = [("Content-Type", type ?? "application/octet-stream"), ("Accept-Ranges", "bytes"),
                                        ("Content-Length", String(end - start + 1))]
        if range != nil { head.append(("Content-Range", "bytes \(start)-\(end)/\(size)")) }
        guard await response.head(status: range != nil ? 206 : 200, headers: head) else { opened?.cancel(); response.finish(complete: false); return }
        if method == "HEAD" { opened?.cancel(); response.finish(complete: true); return }

        let run = runFor(from: start, to: bounded ? end : start)
        var pos = start
        var gone = false
        if let opened {
            let pull = claim(start, end)
            let (reached, ok) = await pipe(opened, pull: pull, response: response, run: run)
            pos = reached
            gone = !ok
        }
        while pos <= end, !gone, !closed {
            if let i = find(pos) {
                let c = chunks[i]
                guard let data = read(c) else { drop(at: i); continue }
                let from = Int(pos - c.start)
                let upTo = Int(min(c.end, end + 1) - c.start)
                guard from < data.count else { drop(at: i); continue }
                let slice = data.subdata(in: from..<min(upTo, data.count))
                guard await response.write(slice) else { gone = true; break }
                pos += Int64(slice.count)
                delivered(run, upTo: pos)
                continue
            }
            // Another request is bringing these bytes (or has them and is writing them down): wait for it.
            if pulls.values.contains(where: { pos >= $0.start && pos < $0.end && pos - $0.cur < 16 * Self.mib }) {
                await waitChange(2)
                continue
            }
            if origin == nil {
                guard await waitOrigin() else { break }
                continue
            }
            if failure != nil { break }
            let stop = min(end, (nextStart(after: pos) ?? size) - 1)
            let pull = claim(pos, stop)
            guard let fetch = await request(from: pos, to: stop) else { unclaim(pull); break }
            let (reached, ok) = await pipe(fetch, pull: pull, response: response, run: run)
            if !ok { gone = true }
            if reached <= pos { break }
            pos = reached
        }
        response.finish(complete: pos > end)
    }

    private func fail502(_ response: any ByteResponse) async {
        _ = await response.head(status: 502, headers: [("Content-Length", "0")])
        response.finish(complete: true)
    }

    private func claim(_ from: Int64, _ to: Int64) -> Pull {
        let pull = Pull(start: from, end: to + 1)
        pulls[ObjectIdentifier(pull)] = pull
        return pull
    }

    private func unclaim(_ pull: Pull) {
        pulls[ObjectIdentifier(pull)] = nil
        wake()
    }

    /// Opens the real file at `from` (to `to`, or the end). Nil if it can't be had.
    private func request(from: Int64, to: Int64?) async -> OriginFetch? {
        guard let origin else { return nil }
        var req = URLRequest(url: origin, timeoutInterval: 30)
        req.setValue(StreamURLExtractor.userAgent, forHTTPHeaderField: "User-Agent")
        for (name, value) in headers { req.setValue(value, forHTTPHeaderField: name) }
        req.setValue("bytes=\(from)-\(to.map(String.init) ?? "")", forHTTPHeaderField: "Range")
        req.setValue("identity", forHTTPHeaderField: "Accept-Encoding")
        let fetch = OriginFetch(request: req)
        guard let http = await fetch.waitResponse() else { fetch.cancel(); return nil }
        guard http.statusCode == 206 else {
            fetch.cancel()
            if http.statusCode >= 400 { RemuxLog.shared.add("quick resume: the file answered \(http.statusCode)") } else { fail("the server ignores byte ranges") }
            return nil
        }
        let total = (http.value(forHTTPHeaderField: "Content-Range")?.split(separator: "/").last).flatMap { Int64($0.trimmingCharacters(in: .whitespaces)) }
        guard let total, total > 0 else { fetch.cancel(); fail("the server didn’t say how big the file is"); return nil }
        if size < 0 {
            size = total
            type = http.value(forHTTPHeaderField: "Content-Type")
        } else if total != size {
            fetch.cancel()
            fail("the saved copy isn’t this file (\(total) bytes, saved \(size))")
            return nil
        }
        return fetch
    }

    /// Passes the response's bytes to the player (when there is one) and writes them to disk as they come. Returns the
    /// next byte position, and false when the player went away (what arrived until then is kept; nothing more is fetched).
    private func pipe(_ fetch: OriginFetch, pull: Pull, response: (any ByteResponse)?, run: Int) async -> (Int64, Bool) {
        pull.fetch = fetch
        var piece: Int64?
        var stored = true
        var ok = true
        while !closed {
            guard var data = await fetch.next() else { break }
            if pull.cur + Int64(data.count) > pull.end { data = data.prefix(Int(pull.end - pull.cur)) }
            if data.isEmpty { break }
            // On disk first: whatever happens next (the viewer leaves, the app is closed), these bytes are kept.
            if stored { piece = append(into: piece, start: pull.cur, data: data, run: run); stored = piece != nil }
            pull.cur += Int64(data.count)
            if let response {
                guard await response.write(data) else { ok = false; break }
                delivered(run, upTo: pull.cur)
            } else {
                measure(data.count)
                if var r = runs[run] { r.end = max(r.end, pull.cur); runs[run] = r }
                if !stored { break }
            }
            if pull.cur >= pull.end { break }
        }
        fetch.cancel()
        if response == nil { prefetch.done = true }
        unclaim(pull)
        return (pull.cur, ok)
    }

    private func measure(_ bytes: Int) {
        let now = Date()
        if prefetch.firstAt == nil { prefetch.firstAt = now }
        prefetch.bytes += Int64(bytes)
        prefetch.lastAt = now
    }

    // MARK: The real file

    /// The real file, found while the saved copy plays (or given at the start for a new stream).
    func attachOrigin(_ url: URL, headers: [String: String]) {
        origin = url
        self.headers = headers
        wake()
        guard instant, let saved else { return }
        RemuxLog.shared.add("quick resume: file found while the saved copy plays")
        // The stream carries on where the saved bytes end: it's what the player asks for next. This also measures
        // whether the connection can keep up.
        let from = saved.runEnd
        guard from > 0, from < size else { return }
        let window = max(32 * Self.mib, Int64(60 * max(saved.bps, 1_048_576)))
        let to = min(size - 1, from + window - 1, (nextStart(after: from) ?? Int64.max) - 1)
        let run = runFor(from: from, to: to)
        let pull = claim(from, to)
        Task {
            guard let fetch = await self.request(from: from, to: to) else { await self.unclaimLater(pull); return }
            _ = await self.pipe(fetch, pull: pull, response: nil, run: run)
        }
    }

    private func unclaimLater(_ pull: Pull) { unclaim(pull) }

    func status() -> ResumeStatus {
        let s = saved
        let p = prefetch
        var rate: Double?
        if let s, s.bps > 0, let first = p.firstAt, let lastAt = p.lastAt {
            // Judged after a second of downloading, or 4 s of video (a fast connection gets there sooner), or the whole window.
            let seconds = max(0.05, lastAt.timeIntervalSince(first))
            let enough = Double(p.bytes) >= max(512 * 1024, 4 * s.bps) && (seconds >= 1 || p.done || Double(p.bytes) >= 4 * s.bps)
            if enough { rate = Double(p.bytes) / seconds / s.bps }
        }
        // The saved run reaches the end of the file, so `attachOrigin` fetches nothing and there's nothing to measure.
        let complete = s.map { size > 0 && $0.runEnd >= size } ?? false
        return ResumeStatus(savedFrom: s?.position ?? 0, savedUntil: s?.savedUntil ?? 0, attached: origin != nil && failure == nil,
                            rate: rate, failed: failure, complete: complete)
    }

    private func fail(_ reason: String) {
        guard failure == nil else { return }
        failure = reason
        RemuxLog.shared.add("quick resume: \(reason)")
        for pull in pulls.values { pull.fetch?.cancel() }
        wake()
    }

    // MARK: Where the viewer is

    /// `t`: the playhead; `e`: how far the player (or the phone's converter) has the video; `fw`: bytes held ahead
    /// of the playhead, when the player can say (mpv).
    func note(t: Double, e: Double, fw: Int64?) {
        guard t.isFinite, t >= 0 else { return }
        last = (t, max(e.isFinite ? e : t, t), fw)
        lastPosition = t
        if let id = playingRunID, var r = runs[id], r.end > r.start {
            let mark = Mark(e: last.e, end: r.end)
            // A report that went backwards (a seek inside the run) starts the reckoning again.
            if r.first == nil || mark.e < r.first!.e || mark.end < r.first!.end { r.first = mark }
            r.latest = mark
            runs[id] = r
        }
        if main != nil, Date().timeIntervalSince(lastPrune) > 10 {
            lastPrune = Date()
            prune(t, ahead: Self.outOfOrder)
        }
    }

    private static func bps(_ r: Run) -> Double {
        guard let first = r.first, let latest = r.latest, latest.e - first.e >= 5, latest.end > first.end else { return 0 }
        return Double(latest.end - first.end) / (latest.e - first.e)
    }

    /// The first byte to keep for playing from `t`: a little behind it (back far enough for the keyframe a seek lands
    /// on), never before the run's start.
    private func keepFrom(_ t: Double) -> Int64? {
        guard let id = playingRunID, let r = runs[id] else { return nil }
        let bps = Self.bps(r)
        let margin = max(Double(24 * Self.mib), 30 * bps)
        // Pieces that arrived out of order count as separate runs, but on disk they are one stretch: never cut at
        // where this run began. (What was at its start may be gone already: then from the first byte still here.)
        let held = chunks.contains { $0.start <= r.start && $0.end > r.start }
        let low = stretchStart(held ? r.start : chunks.first { $0.start > r.start }?.start ?? r.start)
        if let fw = last.fw { return max(low, Int64(Double(r.end - fw) - margin)) }
        if bps > 0, let latest = r.latest { return max(low, Int64(Double(latest.end) - (latest.e - t) * bps - margin)) }
        return low
    }

    /// The unbroken stretch of saved bytes that reaches `to`: its start.
    private func stretchStart(_ to: Int64) -> Int64 {
        var start = to
        for c in chunks.reversed() where c.start < start {
            if c.end < start { break }
            start = c.start
        }
        return start
    }

    /// The unbroken stretch of saved bytes from `from` on: its end, or -1.
    private func stretchEnd(_ from: Int64) -> Int64 {
        var end: Int64 = -1
        for c in chunks {
            if c.end <= from { continue }
            if end < 0 {
                if c.start > from { break }
                end = c.end
                continue
            }
            if c.start > end { break }
            end = max(end, c.end)
        }
        return end
    }

    private func isIndex(_ c: Chunk) -> Bool {
        if c.start < Self.headKeep || c.run == Self.savedIndex { return true }
        if c.run == Self.savedRun { return false }
        guard let r = runs[c.run] else { return false }
        return c.run != playingRunID && r.end - r.start <= Self.indexMax
    }

    /// Deletes what the viewer has passed, and runs nobody is playing from (old seeks).
    private func prune(_ t: Double, ahead: Int64 = 0) {
        guard let from = keepFrom(t) else { return }
        let end = stretchEnd(from)
        var i = 0
        while i < chunks.count {
            let c = chunks[i]
            let inKept = end > 0 && c.end > from && c.start < end + ahead
            let busy = pulls.values.contains { c.end >= $0.start && c.start <= $0.cur }
            if isIndex(c) || inKept || busy { i += 1; continue }
            drop(at: i)
        }
    }

    // MARK: Leaving

    func forget() { forgotten = true }

    /// Writes down what is saved so far, while playing: the app can be closed at any moment without another chance.
    func checkpoint(position: Double) {
        guard !closed, !forgotten, failure == nil, size > 0, let from = keepFrom(position) else { return }
        let runEnd = stretchEnd(from)
        guard runEnd > 0, last.e >= position + 2 else { return }
        let bps = playingRunID.flatMap { runs[$0] }.map(Self.bps) ?? 0
        let meta = FileCacheMeta(size: size, type: type, release: release, player: player, position: position, savedUntil: last.e,
                                 bps: bps > 0 ? bps : (saved?.bps ?? 0), runEnd: runEnd)
        guard let data = try? JSONEncoder().encode(meta) else { return }
        try? data.write(to: folder.appendingPathComponent("file.json"), options: .atomic)
        entry.position = position
        entry.lastUsed = Date()
        store.update(entry)
    }

    func finish(position: Double, duration: Double) {
        guard !closed else { return }
        closed = true
        for pull in pulls.values { pull.fetch?.cancel() }
        pulls.removeAll()
        wake()
        if forgotten { return }
        // Started from the saved copy and left before anything played (the list failed, another file was
        // picked, or the viewer backed out at once): what was saved is still good. The player reports the resume
        // point itself as soon as it opens, so "nothing played" is "not past where it started".
        if instant, failure == nil, (last.t == 0 && last.e == 0) || position <= startPosition + 1 { return }
        if duration > 0, position >= duration * 0.95 {
            store.remove(entry)
            RemuxLog.shared.add("quick resume: finished, nothing kept")
            return
        }
        guard size > 0, failure == nil else { store.remove(entry); return }
        prune(position)
        let from = keepFrom(position)
        let runEnd = from.map { stretchEnd($0) } ?? -1
        let savedUntil = last.e
        guard let from, runEnd > 0, savedUntil >= position + 2 else {
            store.remove(entry)
            RemuxLog.shared.add("quick resume: nothing buffered ahead, nothing kept")
            return
        }
        // Mark what each piece is, for next time.
        for i in chunks.indices {
            let c = chunks[i]
            let kind = isIndex(c) && !(c.end > from && c.start < runEnd) ? "o" : "c"
            let name = "\(kind)\(c.start)-\(c.end).bin"
            if name != c.file, (try? FileManager.default.moveItem(at: folder.appendingPathComponent(c.file), to: folder.appendingPathComponent(name))) != nil {
                chunks[i].file = name
            }
        }
        let bps = playingRunID.flatMap { runs[$0] }.map(Self.bps) ?? 0
        let meta = FileCacheMeta(size: size, type: type, release: release, player: player, position: position, savedUntil: savedUntil,
                                 bps: bps > 0 ? bps : (saved?.bps ?? 0), runEnd: runEnd)
        guard let data = try? JSONEncoder().encode(meta), (try? data.write(to: folder.appendingPathComponent("file.json"), options: .atomic)) != nil else {
            store.remove(entry)
            return
        }
        entry.position = position
        entry.lastUsed = Date()
        entry.bytes = ResumeCacheStore.size(of: folder)
        store.update(entry)
        store.trimToSize(keeping: key)
        RemuxLog.shared.add(String(format: "quick resume: kept %.1f MB of the file, %.0f s ahead of %.0f s",
                                   Double(entry.bytes) / 1_048_576, savedUntil - position, position))
    }

    func discard() {
        closed = true
        for pull in pulls.values { pull.fetch?.cancel() }
        pulls.removeAll()
        wake()
        store.remove(entry)
    }
}

/// The file sessions playing, by the id in their address.
final class FileCacheService: @unchecked Sendable {
    static let shared = FileCacheService()
    private let lock = NSLock()
    private var sessions: [String: FileCacheSession] = [:]

    func session(id: String) -> FileCacheSession? {
        lock.lock()
        defer { lock.unlock() }
        return sessions[id]
    }

    private func register(_ s: FileCacheSession) {
        lock.lock()
        sessions[s.id] = s
        lock.unlock()
    }

    private func unregister(_ id: String) -> FileCacheSession? {
        lock.lock()
        defer { lock.unlock() }
        return sessions.removeValue(forKey: id)
    }

    private func openSessions(for key: String) -> [FileCacheSession] {
        lock.lock()
        defer { lock.unlock() }
        return sessions.values.filter { $0.key == key }
    }

    private static func address(_ id: String, ext: String) -> URL? {
        let port = LocalHLSServer.shared.port
        guard port != 0 else { return nil }
        return URL(string: "http://127.0.0.1:\(port)/\(LocalHLSServer.shared.secret)/f/\(id)/video.\(ext)")
    }

    private static func ext(of url: URL) -> String {
        let e = url.pathExtension.lowercased()
        return ["mkv", "mp4", "m4v", "mov", "webm", "avi", "ts"].contains(e) ? e : "mkv"
    }

    /// Starts keeping a file as it is read: the player is given the returned address instead of `url`. Nil (play it
    /// directly) when the cache is off or the local server isn't running.
    func beginNow(key: String, url: URL, headers: [String: String] = [:], position: Double, release: String, player: String) -> (id: String, url: URL)? {
        guard ResumeCacheSetting.enabled, url.scheme == "http" || url.scheme == "https", url.host != "127.0.0.1", LocalHLSServer.shared.port != 0 else { return nil }
        for old in openSessions(for: key) { finishLater(old.id, position: position, duration: 0) }
        let session = FileCacheSession(key: key, instant: false, position: position, origin: url, headers: headers, release: release, player: player)
        guard let local = Self.address(session.id, ext: Self.ext(of: url)) else { return nil }
        register(session)
        return (session.id, local)
    }

    /// The saved copy of `key`'s file, playing at once from `position` before its link is known.
    func instantNow(key: String, position: Double) -> (id: String, url: URL, meta: FileCacheMeta)? {
        guard LocalHLSServer.shared.port != 0, let meta = FileCacheSession.savedMeta(key: key, position: position) else { return nil }
        for old in openSessions(for: key) { finishLater(old.id, position: position, duration: 0) }
        let session = FileCacheSession(key: key, instant: true, position: position, origin: nil, headers: [:], release: meta.release, player: meta.player)
        guard let local = Self.address(session.id, ext: "mkv") else { return nil }
        register(session)
        RemuxLog.shared.add("quick resume: starting \(key) from the saved file at \(Int(position)) s (saved to \(Int(meta.savedUntil)) s)")
        return (session.id, local, meta)
    }

    func checkpoint(_ id: String, position: Double) {
        guard let s = session(id: id) else { return }
        Task { await s.checkpoint(position: position) }
    }

    func attach(_ id: String, url: URL, headers: [String: String] = [:]) {
        guard let s = session(id: id) else { return }
        Task { await s.attachOrigin(url, headers: headers) }
    }

    func note(_ id: String, t: Double, e: Double, fw: Int64?) {
        guard let s = session(id: id) else { return }
        Task { await s.note(t: t, e: e, fw: fw) }
    }

    /// Copies being deleted: whatever is playing them carries on, and saves nothing more.
    func forget(where match: @Sendable (String) -> Bool) async {
        for session in matching(match) { await session.forget() }
    }

    // (Locking stays out of async functions.)
    private func matching(_ match: (String) -> Bool) -> [FileCacheSession] {
        lock.lock()
        defer { lock.unlock() }
        return sessions.values.filter { match($0.key) }
    }

    func status(_ id: String) async -> ResumeStatus? {
        guard let s = session(id: id) else { return nil }
        return await s.status()
    }

    func failure(_ id: String) async -> String? {
        guard let s = session(id: id) else { return nil }
        return await s.failureReason
    }

    func finish(_ id: String, position: Double, duration: Double) async {
        guard let s = unregister(id) else { return }
        await s.finish(position: position, duration: duration)
    }

    /// From code that can't wait (cleanup): finishes in the background. `e` / `fw`: the player's last reading, given
    /// in the same step so it counts.
    func finishLater(_ id: String, position: Double, duration: Double, e: Double? = nil, fw: Int64? = nil) {
        guard let s = unregister(id) else { return }
        Task {
            if let e { await s.note(t: position, e: e, fw: fw) }
            await s.finish(position: position, duration: duration)
        }
    }

    func discard(_ id: String) {
        guard let s = unregister(id) else { return }
        Task { await s.discard() }
    }
}
