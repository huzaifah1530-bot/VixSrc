import Foundation

/// One stream playing through the local server, so what the player buffers is kept on disk.
///
/// The player is pointed at `http://127.0.0.1:<port>/<secret>/<id>/m.m3u8`. Every playlist and segment it asks for
/// is fetched from the host (with the headers the stream needs), written to the entry's folder, and handed over.
/// When the same episode is played again, the files are served from disk and the host is only asked for what isn't
/// there. In *instant* mode that happens before the host has even been found: the stream's address arrives later
/// (`attachOrigin`) and playback carries on without a restart.
///
/// Only complete (VOD) HLS is handled. Anything else (live, byte ranges, encryption other than AES-128) makes the
/// session fail, and the player plays the stream directly instead.
final class HLSCacheSession: @unchecked Sendable {
    struct Fetched: Sendable {
        let data: Data
        let type: String
    }

    let id: String
    let key: String
    /// Started from what was saved, before the stream's address was known.
    let isInstant: Bool

    private let store = ResumeCacheStore.shared
    private let urlSession: URLSession
    private let lock = NSLock()

    // Guarded by `lock`.
    private var entry: ResumeCacheEntry
    private var manifest: ResumeCacheManifest
    private var folder: URL
    private var originURL: URL?
    private var headers: [String: String] = [:]
    private var cookies: [HTTPCookie] = []
    /// Name → the host's address for it, learned from the host's playlists in this session.
    private var urls: [String: URL] = [:]
    private var learned: Set<String> = []
    private var inflight: [String: Task<Fetched?, Never>] = [:]
    /// Playlist stem ("v0") → segment number → file name, for pruning.
    private var segmentFiles: [String: [Int: String]] = [:]
    /// Playlist stems ("r1") that carry subtitles: served, never written to disk.
    private var subtitleStems: Set<String> = []
    private var failure: String?
    private var closed = false
    /// Deleted from Settings while playing: it carries on playing, and saves nothing.
    private var forgotten = false
    private var lastPrune = Date.distantPast
    private var lastCheckpoint = Date.distantPast
    private var playhead = 0.0
    private var fromCache = 0
    private var fromHost = 0
    private var misses = 0
    /// Started from the saved copy: where its segments reach, unbroken from the viewer, and their bitrate.
    private var savedSpan: (from: Double, until: Double, bps: Double, next: Int)?
    /// The segments fetched after the saved ones once the stream was found, to tell whether it keeps up.
    private var prefetched: (bytes: Int, firstAt: Date?, lastAt: Date?) = (0, nil, nil)

    /// `source`: which source is being played (see `ResumeCacheManifest.source`). A new session for another source drops
    /// what was saved for this episode.
    init(key: String, instant: Bool, position: Double, origin: URL?, headers: [String: String], cookies: [HTTPCookie], source: String? = nil) {
        self.id = UUID().uuidString.replacingOccurrences(of: "-", with: "").lowercased()
        self.key = key
        self.isInstant = instant
        self.originURL = origin
        self.headers = headers
        self.cookies = cookies
        let opened = ResumeCacheStore.shared.open(key: key, position: position)
        entry = opened
        folder = ResumeCacheStore.shared.folder(opened)
        manifest = ResumeCacheStore.shared.manifest(for: opened) ?? ResumeCacheManifest()
        let config = URLSessionConfiguration.ephemeral
        config.timeoutIntervalForRequest = 30
        config.timeoutIntervalForResource = 180
        config.httpMaximumConnectionsPerHost = 6
        config.waitsForConnectivity = false
        config.urlCache = nil
        urlSession = URLSession(configuration: config)
        scanFolder()
        if instant {
            savedSpan = computeSavedSpan(position)
        } else if let source {
            // Another source's segments (another server, Sub instead of Dub, another quality) aren't this one's. A copy
            // saved before sources were recorded can't be told apart, so it goes too.
            let (saved, hasSegments) = locked { (manifest.source, !segmentFiles.isEmpty) }
            if saved != source, hasSegments { stale("another source", instant: false) }
            locked { manifest.source = source }
            writeManifest()
        }
    }

    /// The source the saved segments came from, when known.
    var savedSource: String? { locked { manifest.source } }

    /// The saved segments of the quality being watched, unbroken from `position`: where they end, and their bitrate.
    private func computeSavedSpan(_ position: Double) -> (from: Double, until: Double, bps: Double, next: Int)? {
        let (played, durations, files, base) = locked { (manifest.played, manifest.durations, segmentFiles, folder) }
        guard let played, let lengths = durations[played], !lengths.isEmpty,
              let list = files[HLSPlaylist.stem(of: played)] else { return nil }
        let first = HLSPlaylist.segment(at: position, in: lengths)
        let segStart = lengths.prefix(first).reduce(0, +)
        var n = first
        var until = segStart
        var bytes: Int64 = 0
        while n < lengths.count, let file = list[n] {
            bytes += Int64((try? base.appendingPathComponent(file).resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? 0)
            until += lengths[n]
            n += 1
        }
        guard until > position else { return nil }
        return (position, until, Double(bytes) / max(1, until - segStart), n)
    }

    /// What the slow-connection warning needs.
    func status() -> ResumeStatus {
        let (span, stats, attached, failed, lengths) = locked {
            (savedSpan, prefetched, originURL != nil, failure, manifest.played.flatMap { manifest.durations[$0] })
        }
        var rate: Double?
        if let span, span.bps > 0, let first = stats.firstAt, let last = stats.lastAt, stats.bytes >= 256 * 1024 {
            rate = Double(stats.bytes) / max(0.05, last.timeIntervalSince(first)) / span.bps
        }
        // The saved segments reach the end of the stream: nothing is left to fetch, so there's nothing to warn about.
        let complete = span.map { span in lengths.map { span.next >= $0.count } ?? false } ?? false
        return ResumeStatus(savedFrom: span?.from ?? 0, savedUntil: span?.until ?? 0, attached: attached && failed == nil,
                            rate: rate, failed: failed, complete: complete)
    }

    /// The segments after the saved ones (about 30 s): what the player asks for next, so the stream is going when it
    /// does; and how fast they come is how the warning knows whether the connection keeps up.
    private func prefetchAfterSaved() async {
        guard let played = locked({ manifest.played }), let span = locked({ savedSpan }),
              let lengths = locked({ manifest.durations[played] }) else { return }
        let stem = HLSPlaylist.stem(of: played)
        var seconds = 0.0
        var n = span.next
        while n < lengths.count, seconds < 30, !locked({ closed || failure != nil }) {
            let prefix = "\(stem)-s\(n)."
            guard let name = locked({ urls.keys.first { $0.hasPrefix(prefix) } }) else { break }
            let started = Date()
            guard let got = await resource(name) else { break }
            locked {
                if prefetched.firstAt == nil { prefetched.firstAt = started }
                prefetched.bytes += got.data.count
                prefetched.lastAt = Date()
            }
            seconds += lengths[n]
            n += 1
        }
    }

    deinit { urlSession.invalidateAndCancel() }

    // MARK: Addresses

    /// What the player is given to play.
    var entryURL: URL? {
        let port = LocalHLSServer.shared.port
        guard port != 0 else { return nil }
        let master = locked { manifest.master }
        return URL(string: "http://127.0.0.1:\(port)/\(LocalHLSServer.shared.secret)/\(id)/\(master)")
    }

    var hasOrigin: Bool { locked { originURL != nil } }
    var failureReason: String? { locked { failure } }

    /// The stream's real address, found while it was already playing from the saved copy.
    func attachOrigin(url: URL, headers: [String: String], cookies: [HTTPCookie], source: String? = nil) {
        locked {
            originURL = url
            self.headers = headers
            self.cookies = cookies
        }
        RemuxLog.shared.add("quick resume: stream found (\(url.host ?? "?")) while playing from the saved copy")
        guard isInstant else { return }
        // The player only hands over the saved source's own stream (see `VideoPlayerManager.load`); if another one was
        // attached anyway, its segments differ.
        if let source, let saved = savedSource, source != saved { stale("another source", instant: true); return }
        // Read the host's playlists now, so a stream that isn't the saved one shows up at once, not at the first miss.
        Task { [self] in
            guard await learn(HLSPlaylist.masterName) else { return }
            if let played = locked({ manifest.played }), played != HLSPlaylist.masterName, !(await learn(played)) { return }
            // The stream carries on where the saved segments end; this also measures whether it can keep up.
            await prefetchAfterSaved()
        }
    }

    // MARK: Serving

    /// A playlist or file by its local name; nil when it can't be had (the server answers 502).
    func resource(_ name: String) async -> Fetched? {
        if locked({ failure != nil || closed }) { return nil }
        if let hit = cachedCopy(name) {
            locked { fromCache += 1 }
            return hit
        }
        let (task, owner) = locked { () -> (Task<Fetched?, Never>, Bool) in
            if let running = inflight[name] { return (running, false) }
            let created = Task { [self] in await produce(name) }
            inflight[name] = created
            return (created, true)
        }
        let result = await task.value
        if owner { locked { inflight[name] = nil } }
        if result != nil {
            locked { fromHost += 1 }
        } else if locked({ () -> Bool in
            misses += 1
            return misses <= 6 && !closed
        }) {
            RemuxLog.shared.add("quick resume: couldn’t get \(name)")
        }
        return result
    }

    private func cachedCopy(_ name: String) -> Fetched? {
        let (base, instant, snapshot) = locked { (folder, isInstant, manifest) }
        let isPlaylist = name.hasSuffix(".m3u8")
        // A stream being played from the host reads its playlists fresh; only an instant start trusts the saved ones.
        if isPlaylist && !instant { return nil }
        guard let data = try? Data(contentsOf: base.appendingPathComponent(name)) else { return nil }
        var body = data
        if name == snapshot.master, instant, let played = snapshot.played, let text = String(data: data, encoding: .utf8) {
            let reduced = HLSPlaylist.master(text, keeping: played) { FileManager.default.fileExists(atPath: base.appendingPathComponent($0).path) }
            // A master that is really a media playlist has no variants to choose from.
            if text.contains("#EXT-X-STREAM-INF") { body = Data(reduced.utf8) }
        }
        return Fetched(data: body, type: snapshot.types[name] ?? HLSPlaylist.contentType(forName: name))
    }

    private func produce(_ name: String) async -> Fetched? {
        name.hasSuffix(".m3u8") ? await producePlaylist(name) : await produceFile(name)
    }

    private func producePlaylist(_ name: String) async -> Fetched? {
        guard let parsed = await fetchAndParse(name) else { return nil }
        let type = HLSPlaylist.contentType(forName: name)
        let data = Data(parsed.text.utf8)
        if isSubtitle(name) { return Fetched(data: data, type: type) }
        let base = locked { folder }
        try? data.write(to: base.appendingPathComponent(name), options: .atomic)
        locked { manifest.types[name] = type }
        writeManifest()
        return Fetched(data: data, type: type)
    }

    private func produceFile(_ name: String) async -> Fetched? {
        guard let url = await address(of: name), let (data, hostType) = await download(url) else { return nil }
        let type = hostType ?? HLSPlaylist.contentType(forName: name)
        if isSubtitle(name) { return Fetched(data: data, type: type) }
        let base = locked { folder }
        try? data.write(to: base.appendingPathComponent(name), options: .atomic)
        locked {
            manifest.types[name] = type
            noteFile(name)
            // The quality being watched: the playlist the player took a segment from last (not the sound or subtitles).
            let owner = HLSPlaylist.owner(of: name)
            if name.contains("-s"), owner.hasPrefix("v") || owner == manifest.master { manifest.played = owner }
        }
        return Fetched(data: data, type: type)
    }

    // MARK: Learning the host's playlists

    /// Reads the host's version of `name` and remembers where each file in it lives.
    private func learn(_ name: String) async -> Bool {
        if locked({ learned.contains(name) }) { return true }
        return await fetchAndParse(name) != nil
    }

    private func fetchAndParse(_ name: String) async -> HLSPlaylist.Parsed? {
        guard let url = await address(of: name), let (data, _) = await download(url) else { return nil }
        let text = String(data: data, encoding: .utf8) ?? String(decoding: data, as: UTF8.self)
        let parsed = HLSPlaylist.parse(text, base: url, name: name)
        if let reason = parsed.unsupported {
            fail("this stream can’t be cached (\(reason))")
            return nil
        }
        if !parsed.isMaster && !parsed.isComplete {
            fail("this stream is live")
            return nil
        }
        locked {
            for ref in parsed.refs { urls[ref.name] = ref.url }
            for rendition in parsed.subtitleRenditions { subtitleStems.insert(HLSPlaylist.stem(of: rendition)) }
            learned.insert(name)
        }
        if parsed.isMaster { checkVariants(parsed) } else { checkShape(of: name, durations: parsed.durations) }
        return failureReason == nil ? parsed : nil
    }

    /// The host's address for a local name, reading the playlist that lists it when needed.
    private func address(of name: String) async -> URL? {
        if name == locked({ manifest.master }) { return await waitForOrigin() }
        if let known = locked({ urls[name] }) { return known }
        let parent = HLSPlaylist.owner(of: name)
        guard parent != name, await learn(parent) else { return nil }
        return locked { urls[name] }
    }

    private func waitForOrigin() async -> URL? {
        for _ in 0..<250 {
            if let url = locked({ originURL }) { return url }
            if locked({ closed || failure != nil }) { return nil }
            try? await Task.sleep(nanoseconds: 100_000_000)
        }
        fail("the stream’s address never arrived")
        return nil
    }

    /// Whether the variant that was saved is still what the host calls that variant.
    private func checkVariants(_ parsed: HLSPlaylist.Parsed) {
        let (saved, played, instant) = locked { (manifest.variantInfo, manifest.played, isInstant) }
        if saved.isEmpty {
            locked { manifest.variantInfo = parsed.variantInfo }
            return
        }
        guard let played, let was = saved[played] else {
            locked { manifest.variantInfo = parsed.variantInfo }
            return
        }
        if let now = parsed.variantInfo[played], now == was {
            locked { manifest.variantInfo = parsed.variantInfo }
            return
        }
        stale("quality \(played) changed", instant: instant)
        locked { manifest.variantInfo = parsed.variantInfo }
    }

    /// Whether a media playlist has the same shape as the saved one. If not, the saved files are another encode.
    private func checkShape(of name: String, durations: [Double]) {
        let (old, instant) = locked { (manifest.durations[name], isInstant) }
        locked { manifest.durations[name] = durations }
        guard let old, !old.isEmpty else { return }
        let same = old.count == durations.count && abs(old.reduce(0, +) - durations.reduce(0, +)) < 2
        if !same { stale("\(name) has a different length", instant: instant) }
    }

    /// What was saved isn't this stream. Its files go; an instant start (which already handed the player the saved
    /// playlists) can't carry on and fails so the player starts the stream directly.
    private func stale(_ reason: String, instant: Bool) {
        RemuxLog.shared.add("quick resume: the saved copy isn’t this stream (\(reason)); dropping it")
        let base = locked { folder }
        if let files = try? FileManager.default.contentsOfDirectory(at: base, includingPropertiesForKeys: nil) {
            // Segments, keys and init segments; the playlists are read fresh and replaced as they are fetched.
            for file in files where file.lastPathComponent != "manifest.json" && file.pathExtension != "m3u8" {
                try? FileManager.default.removeItem(at: file)
            }
        }
        locked {
            segmentFiles.removeAll()
            manifest.types.removeAll()
            manifest.played = nil
        }
        if instant { fail("the saved copy isn’t this stream") }
    }

    private func fail(_ reason: String) {
        let first = locked { () -> Bool in
            guard failure == nil else { return false }
            failure = reason
            return true
        }
        if first { RemuxLog.shared.add("quick resume: \(reason)") }
    }

    // MARK: Downloading

    private func download(_ url: URL) async -> (Data, String?)? {
        let (fields, jar) = locked { (headers, cookies) }
        var request = URLRequest(url: url)
        request.timeoutInterval = 30
        // The player always sent a browser User-Agent (see `VideoPlayerManager.asset`); hosts that refuse unknown
        // clients would answer 403 to the proxy's default one.
        request.setValue(StreamURLExtractor.userAgent, forHTTPHeaderField: "User-Agent")
        for (name, value) in fields { request.setValue(value, forHTTPHeaderField: name) }
        if !jar.isEmpty {
            let host = url.host ?? ""
            let matching = jar.filter { cookie in
                let domain = cookie.domain.hasPrefix(".") ? String(cookie.domain.dropFirst()) : cookie.domain
                return host == domain || host.hasSuffix("." + domain)
            }
            if let cookie = HTTPCookie.requestHeaderFields(with: matching)["Cookie"] { request.setValue(cookie, forHTTPHeaderField: "Cookie") }
            request.httpShouldHandleCookies = false
        }
        for attempt in 0..<3 {
            if locked({ closed }) { return nil }
            do {
                let (data, response) = try await urlSession.data(for: request)
                if let http = response as? HTTPURLResponse {
                    if (200..<300).contains(http.statusCode) { return (data, http.value(forHTTPHeaderField: "Content-Type")) }
                    // Not found, forbidden, expired: asking again won't change it.
                    if http.statusCode >= 400, http.statusCode < 500, http.statusCode != 429 {
                        RemuxLog.shared.add("quick resume: host answered \(http.statusCode) for \(url.lastPathComponent)")
                        return nil
                    }
                }
            } catch {
                if Task.isCancelled || locked({ closed }) { return nil }
            }
            try? await Task.sleep(nanoseconds: UInt64(400_000_000 * (attempt + 1)))
        }
        return nil
    }

    // MARK: Disk

    private func scanFolder() {
        let base = folder
        guard let files = try? FileManager.default.contentsOfDirectory(atPath: base.path) else { return }
        for file in files { noteFile(file) }
    }

    /// Records a segment file under its playlist. Called with `lock` held, or from `init`.
    private func noteFile(_ file: String) {
        guard let dash = file.firstIndex(of: "-"), file[file.index(after: dash)...].hasPrefix("s") else { return }
        let stem = String(file[file.startIndex..<dash])
        let digits = file[file.index(dash, offsetBy: 2)...].prefix { $0.isNumber }
        guard let number = Int(digits) else { return }
        segmentFiles[stem, default: [:]][number] = file
    }

    private func writeManifest() {
        let (saved, snapshot) = locked { (entry, manifest) }
        store.saveManifest(snapshot, for: saved)
    }

    /// Deletes the segments the viewer has watched past (a couple behind the playhead are kept).
    private func prune(before seconds: Double, keepBehind: Int) {
        let (base, files, durations) = locked { (folder, segmentFiles, manifest.durations) }
        var removed: [String: [Int]] = [:]
        for (stem, list) in files {
            guard let lengths = durations[stem + ".m3u8"], !lengths.isEmpty else { continue }
            let first = max(0, HLSPlaylist.segment(at: seconds, in: lengths) - keepBehind)
            for (number, file) in list where number < first {
                try? FileManager.default.removeItem(at: base.appendingPathComponent(file))
                removed[stem, default: []].append(number)
            }
        }
        guard !removed.isEmpty else { return }
        locked {
            for (stem, numbers) in removed { for number in numbers { segmentFiles[stem]?[number] = nil } }
        }
    }

    // MARK: Playback progress

    /// Called as the video plays: segments well behind the playhead are deleted so the cache stays small.
    func noteTime(_ seconds: Double) {
        let due = locked { () -> Bool in
            playhead = seconds
            guard !closed, Date().timeIntervalSince(lastPrune) > 8 else { return false }
            lastPrune = Date()
            return true
        }
        guard due, seconds > 0 else { return }
        prune(before: seconds, keepBehind: 3)
    }

    func forget() { locked { forgotten = true } }

    /// Saves where the viewer is, in case the app is killed before it can close the session.
    func checkpoint(position: Double, force: Bool = false) {
        let due = locked { () -> Bool in
            guard !closed, !forgotten, force || Date().timeIntervalSince(lastCheckpoint) > 15 else { return false }
            entry.position = position
            entry.lastUsed = Date()
            lastCheckpoint = Date()
            return true
        }
        guard due else { return }
        let saved = locked { entry }
        store.update(saved)
        writeManifest()
    }

    /// The viewer left. Whatever is behind them goes; what is ahead stays for next time.
    func finish(position: Double, duration: Double) {
        let wasClosed = locked { () -> Bool in
            let already = closed
            closed = true
            for task in inflight.values { task.cancel() }
            inflight.removeAll()
            return already
        }
        if wasClosed || locked({ forgotten }) { return }
        // Played to the end: nothing to resume.
        if duration > 0, position >= duration * 0.95 {
            store.remove(key: key)
            RemuxLog.shared.add("quick resume: finished, nothing kept")
            return
        }
        if position > 0 { prune(before: position, keepBehind: 0) }
        let (played, lengths, files, base) = locked { (manifest.played, manifest.durations, segmentFiles, folder) }
        guard let played, let list = lengths[played], !list.isEmpty else {
            store.remove(key: key)
            return
        }
        let first = HLSPlaylist.segment(at: max(0, position), in: list)
        let ahead = (files[HLSPlaylist.stem(of: played)] ?? [:]).keys.filter { $0 >= first }.count
        guard ahead > 0 else {
            store.remove(key: key)
            RemuxLog.shared.add("quick resume: nothing buffered ahead, nothing kept")
            return
        }
        var saved = locked { entry }
        saved.position = position
        saved.lastUsed = Date()
        saved.bytes = ResumeCacheStore.size(of: base)
        store.update(saved)
        writeManifest()
        store.trimToSize(keeping: key)
        RemuxLog.shared.add(String(format: "quick resume: kept %ld segments (%.1f MB) from %.0f s; %ld from the saved copy, %ld from the host",
                                   ahead, Double(saved.bytes) / 1_048_576, position, locked { fromCache }, locked { fromHost }))
    }

    /// The saved copy is no good (it failed to play): delete it.
    func discard() {
        locked {
            closed = true
            for task in inflight.values { task.cancel() }
            inflight.removeAll()
        }
        store.remove(key: key)
    }

    // MARK: Helpers

    /// Whether `name` ("r1.m3u8", "r1-s4.vtt") belongs to a subtitle track.
    private func isSubtitle(_ name: String) -> Bool {
        let stem = String(name.prefix { $0 != "-" && $0 != "." })
        return locked { subtitleStems.contains(stem) }
    }

    @discardableResult
    private func locked<T>(_ body: () -> T) -> T {
        lock.lock()
        defer { lock.unlock() }
        return body()
    }
}

/// The sessions that are playing, by the id in their address, and the rules for starting one.
final class ResumeCacheService: @unchecked Sendable {
    static let shared = ResumeCacheService()

    private let lock = NSLock()
    private var sessions: [String: HLSCacheSession] = [:]

    func session(id: String) -> HLSCacheSession? {
        lock.lock()
        defer { lock.unlock() }
        return sessions[id]
    }

    /// Starts keeping `origin` as it plays. Nil (play it directly) when the cache is off, the stream isn't HLS, or the
    /// local server isn't running.
    func begin(key: String, origin: URL, headers: [String: String], cookies: [HTTPCookie], position: Double, source: String? = nil) -> HLSCacheSession? {
        guard ResumeCacheSetting.enabled, LocalHLSServer.shared.port != 0, Self.looksLikeHLS(origin) else { return nil }
        let session = HLSCacheSession(key: key, instant: false, position: position, origin: origin, headers: headers, cookies: cookies,
                                      source: source)
        register(session)
        return session
    }

    /// The saved copy of `key`, when it can start playing at `position` without the network.
    func instant(key: String, position: Double) -> HLSCacheSession? {
        guard ResumeCacheSetting.enabled, LocalHLSServer.shared.port != 0,
              let entry = ResumeCacheStore.shared.entry(for: key), (entry.kind ?? "hls") == "hls",
              let manifest = ResumeCacheStore.shared.manifest(for: entry),
              let played = manifest.played, let lengths = manifest.durations[played], !lengths.isEmpty else { return nil }
        let folder = ResumeCacheStore.shared.folder(entry)
        func has(_ name: String) -> Bool { FileManager.default.fileExists(atPath: folder.appendingPathComponent(name).path) }
        func hasSegment(_ stem: String, _ number: Int) -> Bool {
            guard let files = try? FileManager.default.contentsOfDirectory(atPath: folder.path) else { return false }
            return files.contains { $0.hasPrefix("\(stem)-s\(number).") }
        }
        // The playlists, and the segment the viewer is in (and the next) for the picture and for any separate sound.
        guard has(manifest.master), has(played) else { return nil }
        let stems = ([HLSPlaylist.stem(of: played)] + manifest.durations.keys.filter { $0.hasPrefix("r") }.map { HLSPlaylist.stem(of: $0) })
        for stem in stems {
            guard let list = manifest.durations[stem + ".m3u8"], !list.isEmpty,
                  hasSegment(stem, HLSPlaylist.segment(at: position, in: list)) else { return nil }
        }
        let session = HLSCacheSession(key: key, instant: true, position: position, origin: nil, headers: [:], cookies: [])
        register(session)
        return session
    }

    /// The viewer left (or the stream was replaced).
    func end(_ session: HLSCacheSession, position: Double, duration: Double) {
        session.finish(position: position, duration: duration)
        unregister(session)
    }

    func discard(_ session: HLSCacheSession) {
        session.discard()
        unregister(session)
    }

    /// Copies being deleted: whatever is playing them carries on, and saves nothing more.
    func forget(where match: (String) -> Bool) {
        lock.lock()
        let playing = sessions.values.filter { match($0.key) }
        lock.unlock()
        for session in playing { session.forget() }
    }

    /// App launch: three-day expiry and stray folders.
    func purge() {
        ResumeCacheStore.shared.purge()
    }

    private func register(_ session: HLSCacheSession) {
        lock.lock()
        sessions[session.id] = session
        lock.unlock()
    }

    private func unregister(_ session: HLSCacheSession) {
        lock.lock()
        sessions[session.id] = nil
        lock.unlock()
    }

    /// HLS by its address: ".m3u8" anywhere, or VixSrc's /playlist/ links (which carry no extension).
    static func looksLikeHLS(_ url: URL) -> Bool {
        if url.scheme != "http" && url.scheme != "https" { return false }
        if url.host == "127.0.0.1" { return false }
        let text = url.absoluteString.lowercased()
        if text.contains(".m3u8") { return true }
        return url.host?.lowercased().contains("vixsrc") == true && url.path.hasPrefix("/playlist")
    }
}
