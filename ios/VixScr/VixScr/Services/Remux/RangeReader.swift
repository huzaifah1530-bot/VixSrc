import Foundation

/// Reads one remote file for libav through bounded HTTP range requests and a block cache, instead of libav's own
/// HTTP client.
///
/// libav's client sends an open-ended `Range: bytes=N-` for every seek. Opening a Matroska file takes about seven
/// of them (header, tail elements, index, the jump to the resume point), and each one makes the server start
/// sending the rest of the file (16 to 18 MB) until libav closes the connection. Here every request has an end:
/// the blocks read are kept, so going back to the header after the index costs nothing, and only a few MB past the
/// read position are fetched ahead.
///
/// `read` and `seek` block the calling (worker) thread. Network callbacks run on the session's own queue.
final class RangeReader: NSObject, URLSessionDataDelegate, @unchecked Sendable {
    enum ReaderError: Error, LocalizedError {
        case unsupported(String)

        var errorDescription: String? {
            switch self {
            case .unsupported(let reason): return reason
            }
        }
    }

    /// The unit of caching and of the first request. A request always starts on a block boundary.
    static let blockSize = 256 * 1024
    /// How far past the read position blocks are fetched ahead (6 MB: about 10 s of a 5 Mbps stream).
    private static let readAheadBlocks = 24
    /// Most blocks one request asks for (8 MB).
    private static let maxRunBlocks = 32
    private static let maxFlights = 3
    /// The first and last blocks of the file (headers, index) are never dropped for space.
    private static let pinnedHead = 4
    private static let pinnedTail = 4

    // AVERROR_EOF, AVERROR(EIO), and the libav seek flags that aren't seeks.
    static let errorEOF: Int32 = -541_478_725
    static let errorIO: Int32 = -5
    private static let seekSize: Int32 = 0x10000
    private static let seekForce: Int32 = 0x20000

    /// One range request in progress.
    private final class Flight {
        let task: URLSessionDataTask
        let firstBlock: Int
        /// Exclusive.
        let endBlock: Int
        /// The next block this request will complete.
        var nextBlock: Int
        var buffer = Data()
        var lastData = Date()
        var status = 0
        var cancelled = false

        init(task: URLSessionDataTask, firstBlock: Int, endBlock: Int) {
            self.task = task
            self.firstBlock = firstBlock
            self.endBlock = endBlock
            self.nextBlock = firstBlock
        }
    }

    private let url: URL
    private let userAgent: String
    private let memoryBudget: Int
    private var session: URLSession!

    // Everything below is guarded by `cond`.
    private let cond = NSCondition()
    private var size: Int64 = -1
    private var position: Int64 = 0
    private var blocks: [Int: Data] = [:]
    private var flights: [Int: Flight] = [:]
    private var attempts: [Int: Int] = [:]
    private var closed = false
    private var openFailure: String?
    private var lastError: String?
    private var requests = 0
    private var fetchedBytes: Int64 = 0

    init(url: URL, userAgent: String, memoryBudget: Int = 48 * 1024 * 1024) {
        self.url = url
        self.userAgent = userAgent
        self.memoryBudget = memoryBudget
        super.init()
        let config = URLSessionConfiguration.ephemeral
        config.httpMaximumConnectionsPerHost = 4
        config.timeoutIntervalForRequest = 15
        config.waitsForConnectivity = false
        config.urlCache = nil
        config.requestCachePolicy = .reloadIgnoringLocalCacheData
        let queue = OperationQueue()
        queue.maxConcurrentOperationCount = 1
        queue.qualityOfService = .userInitiated
        session = URLSession(configuration: config, delegate: self, delegateQueue: queue)
    }

    /// Requests made and megabytes received so far (for the Player log).
    var summary: String {
        cond.lock()
        defer { cond.unlock() }
        return String(format: "%ld requests, %.1f MB fetched", requests, Double(fetchedBytes) / 1_048_576)
    }

    /// Asks for the first blocks, which tells whether the server does byte ranges and how big the file is.
    func open() throws {
        cond.lock()
        startFlightLocked(first: 0, end: 8)
        let began = Date()
        while size < 0, openFailure == nil, !closed, Date().timeIntervalSince(began) < 20 {
            _ = cond.wait(until: Date().addingTimeInterval(0.5))
        }
        let known = size
        let failure = openFailure
        cond.unlock()
        guard known > 0 else { throw ReaderError.unsupported(failure ?? "no answer from the server") }
    }

    func close() {
        cond.lock()
        if closed {
            cond.unlock()
            return
        }
        closed = true
        for flight in flights.values {
            flight.cancelled = true
            flight.task.cancel()
        }
        blocks.removeAll()
        cond.broadcast()
        cond.unlock()
        session.invalidateAndCancel()
    }

    // MARK: libav side

    /// Copies up to `count` bytes at the read position into `destination`. Returns the number of bytes,
    /// `AVERROR_EOF` at the end of the file, or a negative error.
    func read(into destination: UnsafeMutablePointer<UInt8>, count: Int) -> Int32 {
        cond.lock()
        defer { cond.unlock() }
        let blockLength = Int64(Self.blockSize)
        let began = Date()
        while true {
            if closed { return Self.errorIO }
            if size >= 0, position >= size { return Self.errorEOF }
            let index = Int(position / blockLength)
            if let block = blocks[index] {
                let offset = Int(position - Int64(index) * blockLength)
                guard offset < block.count else { return Self.errorEOF }
                let n = min(count, block.count - offset)
                block.withUnsafeBytes { raw in
                    if let base = raw.baseAddress { memcpy(destination, base + offset, n) }
                }
                position += Int64(n)
                topUpLocked()
                return Int32(n)
            }
            if !isCoveredLocked(index) {
                let tries = attempts[index, default: 0]
                if tries >= 3 { return Self.errorIO }
                attempts[index] = tries + 1
                cancelFarthestIfFullLocked()
                fetchRunLocked(first: index, windowEnd: index + Self.readAheadBlocks)
            }
            _ = cond.wait(until: Date().addingTimeInterval(1))
            // A request that has sent nothing for 10 s is dropped; the next pass asks again.
            for flight in flights.values where !flight.cancelled && flight.nextBlock <= index && index < flight.endBlock
                && Date().timeIntervalSince(flight.lastData) > (url.host == "127.0.0.1" ? 50 : 10) {
                flight.cancelled = true
                flight.task.cancel()
            }
            if Date().timeIntervalSince(began) > (url.host == "127.0.0.1" ? 60 : 45) { return Self.errorIO }
        }
    }

    /// libav's seek callback: also answers the "how big is the file" question (`AVSEEK_SIZE`).
    func seek(to offset: Int64, whence: Int32) -> Int64 {
        cond.lock()
        defer { cond.unlock() }
        let mode = whence & ~Self.seekForce
        if mode == Self.seekSize { return size }
        var target: Int64
        switch mode {
        case 0: target = offset
        case 1: target = position + offset
        case 2:
            guard size >= 0 else { return -1 }
            target = size + offset
        default: return -1
        }
        guard target >= 0 else { return -1 }
        position = target
        cancelOutsideWindowLocked()
        topUpLocked()
        return target
    }

    // MARK: Fetching (all called with `cond` locked)

    /// The index of the file's last block (a large number until the size is known, so nothing is clamped).
    private var lastBlock: Int { size > 0 ? Int((size - 1) / Int64(Self.blockSize)) : Int.max / 2 }

    /// Whether a live request will deliver this block.
    private func isCoveredLocked(_ block: Int) -> Bool {
        flights.values.contains { !$0.cancelled && $0.nextBlock <= block && block < $0.endBlock }
    }

    private func startFlightLocked(first: Int, end: Int) {
        let length = Int64(Self.blockSize)
        let from = Int64(first) * length
        var to = Int64(end) * length - 1
        if size > 0 { to = min(to, size - 1) }
        var request = URLRequest(url: url)
        request.setValue("bytes=\(from)-\(to)", forHTTPHeaderField: "Range")
        request.setValue(userAgent, forHTTPHeaderField: "User-Agent")
        // A compressed body would not match the byte ranges.
        request.setValue("identity", forHTTPHeaderField: "Accept-Encoding")
        request.cachePolicy = .reloadIgnoringLocalCacheData
        let task = session.dataTask(with: request)
        flights[task.taskIdentifier] = Flight(task: task, firstBlock: first, endBlock: end)
        requests += 1
        task.resume()
    }

    /// Asks for the run of missing blocks that starts at `first`, up to `windowEnd`.
    private func fetchRunLocked(first: Int, windowEnd: Int) {
        guard flights.values.filter({ !$0.cancelled }).count < Self.maxFlights else { return }
        let limit = min(windowEnd, lastBlock)
        var end = first
        while end <= limit, end - first < Self.maxRunBlocks, blocks[end] == nil, !isCoveredLocked(end) { end += 1 }
        if end == first { end = first + 1 }
        startFlightLocked(first: first, end: min(end, lastBlock + 1))
    }

    /// Keeps the blocks just ahead of the read position fetched, in requests of at least 2 MB (or at once when the
    /// next block is close).
    private func topUpLocked() {
        guard size > 0 else { return }
        let current = Int(position / Int64(Self.blockSize))
        let windowEnd = min(lastBlock, current + Self.readAheadBlocks)
        var first = current
        while first <= windowEnd, blocks[first] != nil || isCoveredLocked(first) { first += 1 }
        guard first <= windowEnd else { return }
        var run = first
        while run <= windowEnd, blocks[run] == nil, !isCoveredLocked(run) { run += 1 }
        if first - current <= 4 || run - first >= 8 || windowEnd == lastBlock {
            fetchRunLocked(first: first, windowEnd: windowEnd)
        }
    }

    /// After a jump: requests that are nowhere near the new position stop, so they don't keep the connection busy.
    private func cancelOutsideWindowLocked() {
        let current = Int(position / Int64(Self.blockSize))
        let windowEnd = current + Self.readAheadBlocks + 8
        for flight in flights.values where !flight.cancelled && (flight.endBlock <= current || flight.nextBlock > windowEnd) {
            flight.cancelled = true
            flight.task.cancel()
        }
    }

    /// Makes room for a request the reader is waiting on.
    private func cancelFarthestIfFullLocked() {
        let live = flights.values.filter { !$0.cancelled }
        guard live.count >= Self.maxFlights else { return }
        let current = Int(position / Int64(Self.blockSize))
        if let far = live.max(by: { abs($0.nextBlock - current) < abs($1.nextBlock - current) }) {
            far.cancelled = true
            far.task.cancel()
        }
    }

    /// Drops the blocks farthest from the read position (the ones behind it count double) once over the budget.
    private func trimLocked() {
        let limit = max(8, memoryBudget / Self.blockSize)
        guard blocks.count > limit else { return }
        let current = Int(position / Int64(Self.blockSize))
        let tail = lastBlock
        func weight(_ block: Int) -> Int { block >= current ? block - current : (current - block) * 2 }
        let droppable = blocks.keys
            .filter { $0 >= Self.pinnedHead && $0 < tail - Self.pinnedTail }
            .sorted { weight($0) > weight($1) }
        for block in droppable.prefix(blocks.count - limit) { blocks[block] = nil }
    }

    // MARK: URLSession

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse,
                    completionHandler: @escaping @Sendable (URLSession.ResponseDisposition) -> Void) {
        cond.lock()
        var allow = false
        if let http = response as? HTTPURLResponse {
            flights[dataTask.taskIdentifier]?.status = http.statusCode
            if http.statusCode == 206 {
                if size < 0, let total = Self.totalLength(of: http) { size = total }
                allow = size > 0
                if !allow { openFailure = "the server didn’t say how big the file is" }
            } else {
                let reason = http.statusCode == 200 ? "the server ignores byte ranges" : "HTTP \(http.statusCode)"
                lastError = reason
                if size < 0 { openFailure = reason }
            }
        }
        cond.broadcast()
        cond.unlock()
        completionHandler(allow ? .allow : .cancel)
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        cond.lock()
        defer { cond.unlock() }
        guard !closed, let flight = flights[dataTask.taskIdentifier] else { return }
        flight.buffer.append(data)
        flight.lastData = Date()
        fetchedBytes += Int64(data.count)
        let length = Self.blockSize
        while flight.buffer.count >= length, flight.nextBlock < flight.endBlock {
            blocks[flight.nextBlock] = Data(flight.buffer.prefix(length))
            attempts[flight.nextBlock] = nil
            flight.buffer.removeFirst(length)
            flight.nextBlock += 1
        }
        trimLocked()
        cond.broadcast()
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        cond.lock()
        defer { cond.unlock() }
        if let flight = flights.removeValue(forKey: task.taskIdentifier) {
            if error == nil, flight.status == 206, !flight.buffer.isEmpty, flight.nextBlock == lastBlock, !closed {
                // The file's last block is shorter than a block. (A request that ended early on any other block
                // is not stored: a short block would be read as the real one.)
                blocks[flight.nextBlock] = Data(flight.buffer)
                attempts[flight.nextBlock] = nil
            }
            if let error, !flight.cancelled {
                lastError = error.localizedDescription
                if size < 0 { openFailure = error.localizedDescription }
            }
        }
        cond.broadcast()
    }

    /// The file's size from `Content-Range: bytes 0-2097151/123456789`.
    private static func totalLength(of response: HTTPURLResponse) -> Int64? {
        guard let value = response.value(forHTTPHeaderField: "Content-Range"),
              let slash = value.lastIndex(of: "/") else { return nil }
        return Int64(value[value.index(after: slash)...].trimmingCharacters(in: .whitespaces))
    }
}
