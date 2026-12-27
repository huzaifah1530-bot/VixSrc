import Foundation
import Libavformat
import Libavcodec
import Libavutil

// Values libav defines as macros, which Swift doesn't import.
private let averrorEOF: Int32 = -541_478_725      // AVERROR_EOF
private let noPTS: Int64 = Int64.min              // AV_NOPTS_VALUE
private let seekBackward: Int32 = 1               // AVSEEK_FLAG_BACKWARD
private let fmtFlagCustomIO: Int32 = 0x0080       // AVFMT_FLAG_CUSTOM_IO
private let dispositionDefault = 0x0001           // AV_DISPOSITION_DEFAULT
private let dispositionAttachedPic = 0x0400       // AV_DISPOSITION_ATTACHED_PIC
/// MPEG-TS can't carry negative timestamps (a B-frame video starts a little
/// before 0), so every timestamp moves 1.4 s later. FFmpeg's own HLS output
/// starts at the same offset, and the player starts its timeline at 0 anyway.
private let timestampShift = 1.4

/// What the Apple-player path found out about a file.
struct RemuxPlan: Sendable {
    struct Segment: Sendable {
        let start: Double
        let end: Double
    }
    var duration: Double = 0
    var segments: [Segment] = []
    var container = ""
    var videoCodec = ""
    var width = 0
    var height = 0
    /// Frames per second of the picture, when the file says (not kept by the resume cache).
    var fps: Double?
    var audioCodec: String?
    var audioLanguage: String?
    var audioChannels = 0
    /// The sound isn't something Apple's player plays, so it's re-encoded to AAC.
    var audioConverted = false
    /// Text subtitle tracks in the file, English first.
    var subtitles: [RemuxSubtitleTrack] = []
    /// HEVC goes out as fragmented MP4 (init segment + .m4s); H.264 as MPEG-TS.
    var fragmentedMP4 = false
    /// Segment search only: the picture can't be read (AV1, VP9, 10-bit H.264, Dolby Vision profile 5), so the
    /// segments hold the sound alone.
    var soundOnly = false
    /// HEVC files with sound also get a sound-only MPEG-TS copy of every segment (`audio.m3u8`), which is
    /// what the sound reader behind segment detection and auto captions reads. No extra download: it's the
    /// same AAC the segments carry.
    var hasSoundStream: Bool { fragmentedMP4 && audioCodec != nil }
}

enum RemuxError: Error, LocalizedError, Sendable {
    case open(String)
    case unsupported(String)
    case noIndex

    var errorDescription: String? {
        switch self {
        case .open(let message): return "Couldn’t open the file (\(message))."
        case .unsupported(let what): return "The Apple player can’t play this file (\(what))."
        case .noIndex: return "The file has no seek index."
        }
    }
}

/// A readable trail of what the remuxer did, shown in Settings so a failure
/// on the phone can be read without a Mac.
final class RemuxLog: @unchecked Sendable {
    static let shared = RemuxLog()
    private let lock = NSLock()
    private var lines: [String] = []
    /// Kept on disk too, so what happened before the app was closed (a stream that wouldn't start, then a
    /// restart) is still there to read afterwards.
    private let fileURL = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first?
        .appendingPathComponent("player-log.txt")

    private init() {
        guard let fileURL, let data = try? Data(contentsOf: fileURL), let saved = String(data: data, encoding: .utf8) else { return }
        let previous = saved.split(separator: "\n", omittingEmptySubsequences: true).suffix(120).map(String.init)
        guard !previous.isEmpty else { return }
        lines = previous + ["———— app started ————"]
        save()
    }

    /// Called with `lock` held (or from `init`).
    private func save() {
        guard let fileURL else { return }
        try? Data(lines.joined(separator: "\n").utf8).write(to: fileURL, options: .atomic)
    }

    func add(_ text: String) {
        NSLog("[remux] %@", text)
        let stamp = String(format: "%.1f", ProcessInfo.processInfo.systemUptime.truncatingRemainder(dividingBy: 100_000))
        lock.lock()
        lines.append("\(stamp)  \(text)")
        if lines.count > 160 { lines.removeFirst(lines.count - 160) }
        save()
        lock.unlock()
    }

    var text: String {
        lock.lock()
        defer { lock.unlock() }
        return lines.isEmpty ? "Nothing yet. Play a Real-Debrid source with Apple’s player turned on." : lines.joined(separator: "\n")
    }

    func clear() {
        lock.lock()
        lines.removeAll()
        save()
        lock.unlock()
    }
}

/// One caller waiting for a segment; answered once, by the worker or by a timeout.
final class RemuxWaiter: @unchecked Sendable {
    private let lock = NSLock()
    private var completion: (@Sendable (Data?) -> Void)?

    init(_ completion: @escaping @Sendable (Data?) -> Void) { self.completion = completion }

    /// Still waiting for an answer (not served, timed out or cancelled).
    var isPending: Bool {
        lock.lock()
        defer { lock.unlock() }
        return completion != nil
    }

    func fire(_ data: Data?) {
        lock.lock()
        let done = completion
        completion = nil
        lock.unlock()
        done?(data)
    }
}

/// A Real-Debrid file repackaged on the phone into HLS for AVPlayer.
///
/// One worker thread reads the file through libav (range requests), copies the
/// video untouched, passes the sound through, and muxes MPEG-TS segments cut on
/// the file's own keyframes. Segments are kept in memory and served by
/// `LocalHLSServer`. Nothing is decoded and nothing is written to storage.
/// The worker produces segments in order a little ahead of what the player has
/// asked for, and starts again at the right keyframe when the player jumps.
final class RemuxSession: @unchecked Sendable {
    let id: String
    let url: URL
    private let preferredLanguages: [String]

    /// Most pictures read past a segment's end while waiting for the last of its sound (about 4 s at 24 fps,
    /// and fewer than a segment holds, so the held pictures never include the next keyframe).
    private static let maxHeldPictures = 90
    /// Segment length: cut on the first keyframe at least this far on.
    private static let targetSegment = 4.0
    /// Segments made beyond the one the player last asked for.
    private static let lookahead = 14
    private static let cellularLookahead = 6
    /// A request this many segments ahead of the worker is waited for; further away, the worker jumps.
    /// Wide enough that the sound reader, which runs about 45 s ahead of the player, doesn't pull it back and forth.
    private static let reseekDistance = 16
    /// What the sound reader needs as "time 0": the first sound timestamp in segment 0, which this session
    /// always places `timestampShift` seconds in (90 kHz ticks).
    static let timelineBase = UInt64((timestampShift * 90_000).rounded())
    private static let byteBudget = 110 * 1024 * 1024
    private static let segmentTimeout: TimeInterval = 90
    /// A reader (the player, the sound reader) that hasn't asked for anything this long is no longer counted.
    private static let readerTimeout: TimeInterval = 30
    /// A request this close to where a reader last asked is that reader moving on.
    private static let readerStep = 4
    /// A request this far (seconds) from every reader is a seek: the readers start again from it.
    private static let readerSeekSeconds = 120.0
    /// Most readers kept track of (the player and the sound reader, plus room for a short overlap after a seek).
    private static let maxReaders = 4

    // Guarded by `cond`.
    private let cond = NSCondition()
    private var ready: [Int: Data] = [:]
    private var readyBytes = 0
    private var waiters: [Int: [RemuxWaiter]] = [:]
    private var wanted: Int?
    private var latest = 0
    /// Segments asked for in the last minute and a half. Anything from the oldest of these on is kept: the
    /// player and the sound reader are at different places.
    private var recentRequests: [(index: Int, at: Date)] = []
    /// Where each reader of this session last asked. Segments from the one furthest behind to the lookahead past the
    /// one furthest ahead are still to be read, so space is never made by dropping them (see `trimLocked`).
    private var readers: [(index: Int, at: Date)] = []
    /// For the Player log: segments made again (already made), and segments dropped before a reader got to them.
    private var remadeSegments = 0
    private var droppedUnread = 0
    /// HEVC: the sound-only copy of each segment made (small: about 100–200 KB each), dropped with it.
    private var soundReady: [Int: Data] = [:]
    /// HEVC: the part every segment shares, taken from the first one made.
    private var initData: Data?
    private var initWaiters: [RemuxWaiter] = []
    /// Where playback is expected to begin, so work starts before the player asks.
    private var startSegment = 0
    private var closed = false

    /// Set once, before `open` returns.
    private(set) var plan = RemuxPlan()

    // Used by the worker thread only.
    private var input: UnsafeMutablePointer<AVFormatContext>?
    private var scratch: UnsafeMutablePointer<AVPacket>?
    /// Picture packets read past the end of a segment (its next keyframe, and what follows it while the last of
    /// the sound owed to the segment was being read), kept for the next segment.
    private var heldVideo: [UnsafeMutablePointer<AVPacket>] = []
    private var carry: [UnsafeMutablePointer<AVPacket>] = []
    private var videoIndex: Int32 = -1
    private var audioIndex: Int32 = -1
    private var videoTimeBase = AVRational(num: 1, den: 1000)
    /// Time base of the sound packets as they're routed into segments: the file's own, or the AAC encoder's.
    private var audioTimeBase = AVRational(num: 1, den: 1000)
    /// Time base of the audio stream in the file.
    private var audioInputTimeBase = AVRational(num: 1, den: 1000)
    private var convertsAudio = false
    private var converter: AudioConverter?
    /// Text subtitle streams by index in the file; filled while preparing, read by the worker.
    private var subtitleStreams: [Int32: (ordinal: Int, codec: String, timeBase: AVRational)] = [:]
    private let cueStore = RemuxCueStore()
    private var seekTimestamps: [Int64] = []
    /// Last timestamp written per track: video, audio, and the sound-only copy (HEVC).
    private var lastDTS: [Int64?] = [nil, nil, nil]
    /// First timestamp written to each stream of the segment being made (for fragmented MP4).
    private var firstDTS: [Int64?] = [nil, nil, nil]
    /// The slot the sound-only copy uses in `lastDTS`.
    private static let soundSlot = 2
    private var madeSegments = 0

    /// Set before the worker starts.
    private var startPosition = 0.0
    /// Made for segment search, not playback: MPEG-TS even for HEVC (so HLSStreamReader can read picture and
    /// sound), no subtitles, and little made ahead of what is asked for.
    private var scanOnly = false
    /// On mobile data less is made ahead: every segment is a download that may never be watched.
    private var lookaheadSegments: Int {
        if scanOnly { return 2 }
        return ConnectionMonitor.shared.kind == .wifi ? Self.lookahead : Self.cellularLookahead
    }
    private var budgetBytes: Int { scanOnly ? 40 * 1024 * 1024 : Self.byteBudget }
    /// Segments still to be read are kept past the budget, up to this.
    private var hardLimitBytes: Int { budgetBytes + budgetBytes / 2 }

    private init(url: URL, preferredLanguages: [String]) {
        self.id = UUID().uuidString.replacingOccurrences(of: "-", with: "").lowercased()
        self.url = url
        self.preferredLanguages = preferredLanguages
    }

    // MARK: Opening

    /// Opens `url`, works out the segments, and starts the worker. Throws when
    /// the Apple player can't play the file; the caller then falls back to mpv.
    static func open(url: URL, preferredLanguages: [String], startPosition: Double = 0, scanOnly: Bool = false) async throws -> RemuxSession {
        let session = RemuxSession(url: url, preferredLanguages: preferredLanguages)
        session.startPosition = startPosition
        session.scanOnly = scanOnly
        try await session.startWorker()
        return session
    }

    /// Runs `prepare` and then the worker on its own thread; returns when `prepare` has finished.
    private func startWorker() async throws {
        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
            let thread = Thread { self.run(continuation) }
            thread.name = "vela.remux"
            thread.qualityOfService = .userInitiated
            thread.stackSize = 2 << 20
            thread.start()
        }
    }

    private func run(_ continuation: CheckedContinuation<Void, Error>) {
        do {
            try prepare()
        } catch {
            RemuxLog.shared.add("can’t use the Apple player: \(error.localizedDescription)")
            teardown()
            continuation.resume(throwing: error)
            return
        }
        continuation.resume()
        serve()
        teardown()
    }

    /// The Dolby Vision profile a video stream declares, or nil when it isn't Dolby Vision.
    private static func dolbyVisionProfile(of parameters: UnsafeMutablePointer<AVCodecParameters>) -> Int? {
        let count = Int(parameters.pointee.nb_coded_side_data)
        guard count > 0, let list = parameters.pointee.coded_side_data else { return nil }
        for i in 0..<count {
            let entry = list[i]
            guard entry.type == AV_PKT_DATA_DOVI_CONF, let data = entry.data else { continue }
            return data.withMemoryRebound(to: AVDOVIDecoderConfigurationRecord.self, capacity: 1) { Int($0.pointee.dv_profile) }
        }
        return nil
    }

    private static func message(_ code: Int32) -> String {
        var buffer = [CChar](repeating: 0, count: 128)
        av_strerror(code, &buffer, buffer.count)
        let bytes = buffer.prefix { $0 != 0 }.map { UInt8(bitPattern: $0) }
        return String(decoding: bytes, as: UTF8.self)
    }

    /// When `prepare` began; start-up steps are logged relative to it, with what had been downloaded by then.
    private var preparedAt = Date()

    private func milestone(_ text: String) {
        var detail = String(format: " (+%.1f s, %.1f MB read", Date().timeIntervalSince(preparedAt),
                            Double(bytesRead()) / 1_048_576)
        if let reader { detail += ", \(reader.summary)" }
        RemuxLog.shared.add(text + detail + ")")
    }

    /// Reads through `RangeReader` (bounded range requests and a block cache) instead of libav's own HTTP client.
    /// On by default; the libav client is still used when the server can't do byte ranges.
    static let rangeReaderKey = "vela_range_reader"
    private static var usesRangeReader: Bool {
        UserDefaults.standard.object(forKey: rangeReaderKey) == nil ? true : UserDefaults.standard.bool(forKey: rangeReaderKey)
    }

    /// The reader libav is reading through, and the I/O context that wraps it. Set by the worker in `prepare`;
    /// `readerLock` lets `close()` stop a read that is waiting on the network.
    private var reader: RangeReader?
    private var customIO: UnsafeMutablePointer<AVIOContext>?
    private let readerLock = NSLock()

    private func adopt(_ reader: RangeReader) {
        readerLock.lock()
        self.reader = reader
        readerLock.unlock()
        cond.lock()
        let alreadyClosed = closed
        cond.unlock()
        if alreadyClosed { reader.close() }
    }

    /// Wraps `reader` for libav: it reads and seeks through the reader's block cache.
    private static func makeIO(for reader: RangeReader) -> UnsafeMutablePointer<AVIOContext>? {
        let bufferSize = 128 * 1024
        guard let raw = av_malloc(bufferSize) else { return nil }
        let buffer = raw.assumingMemoryBound(to: UInt8.self)
        let opaque = Unmanaged.passUnretained(reader).toOpaque()
        guard let io = avio_alloc_context(buffer, Int32(bufferSize), 0, opaque,
            { opaque, buffer, size in
                guard let opaque, let buffer else { return RangeReader.errorIO }
                return Unmanaged<RangeReader>.fromOpaque(opaque).takeUnretainedValue().read(into: buffer, count: Int(size))
            },
            nil,
            { opaque, offset, whence in
                guard let opaque else { return -1 }
                return Unmanaged<RangeReader>.fromOpaque(opaque).takeUnretainedValue().seek(to: offset, whence: whence)
            }) else {
            av_free(raw)
            return nil
        }
        return io
    }

    /// libav may have swapped the buffer for a bigger one, so the current one is freed, not the first.
    private static func freeIO(_ io: UnsafeMutablePointer<AVIOContext>) {
        av_free(io.pointee.buffer)
        var toFree: UnsafeMutablePointer<AVIOContext>? = io
        avio_context_free(&toFree)
    }

    private func probeOptions() -> OpaquePointer? {
        var options: OpaquePointer? = nil
        av_dict_set(&options, "probesize", "3000000", 0)
        av_dict_set(&options, "analyzeduration", "3000000", 0)
        return options
    }

    /// Opens the file through the range reader. Nil (with the reason in the log) when the server can't do ranges
    /// or libav can't make sense of what it reads.
    private func openWithReader() -> UnsafeMutablePointer<AVFormatContext>? {
        guard Self.usesRangeReader, let scheme = url.scheme?.lowercased(), scheme == "http" || scheme == "https" else { return nil }
        let candidate = RangeReader(url: url, userAgent: StreamURLExtractor.userAgent)
        adopt(candidate)
        do {
            try candidate.open()
        } catch {
            RemuxLog.shared.add("range reader: \(error.localizedDescription); using libav’s own client")
            candidate.close()
            return nil
        }
        milestone("server answered")
        guard let io = Self.makeIO(for: candidate), let allocated = avformat_alloc_context() else {
            candidate.close()
            return nil
        }
        allocated.pointee.pb = io
        allocated.pointee.flags |= fmtFlagCustomIO
        var created: UnsafeMutablePointer<AVFormatContext>? = allocated
        var options = probeOptions()
        let result = avformat_open_input(&created, nil, nil, &options)
        av_dict_free(&options)
        guard result >= 0, let context = created else {
            RemuxLog.shared.add("range reader: libav couldn’t open the file (\(Self.message(result))); using its own client")
            Self.freeIO(io)
            candidate.close()
            return nil
        }
        customIO = io
        return context
    }

    private func prepare() throws {
        preparedAt = Date()
        RemuxLog.shared.add("opening \(url.host ?? "file")…")
        var opened: UnsafeMutablePointer<AVFormatContext>? = openWithReader()
        if opened == nil {
            var options: OpaquePointer? = nil
            av_dict_set(&options, "user_agent", StreamURLExtractor.userAgent, 0)
            av_dict_set(&options, "reconnect", "1", 0)
            av_dict_set(&options, "reconnect_streamed", "1", 0)
            av_dict_set(&options, "reconnect_on_network_error", "1", 0)
            av_dict_set(&options, "reconnect_delay_max", "5", 0)
            // A connection that went quiet (the phone was locked, the network changed) is given up on after 10 s and
            // opened again by the reconnect options above. Files that can't be read in this much fall back to mpv.
            av_dict_set(&options, "rw_timeout", "10000000", 0)
            av_dict_set(&options, "probesize", "3000000", 0)
            av_dict_set(&options, "analyzeduration", "3000000", 0)
            defer { av_dict_free(&options) }
            let openResult = avformat_open_input(&opened, url.absoluteString, nil, &options)
            guard openResult >= 0 else { throw RemuxError.open(Self.message(openResult)) }
        }
        guard let context = opened else { throw RemuxError.open("no file") }
        input = context
        milestone(customIO != nil ? "file opened (range reader)" : "file opened")
        let infoResult = avformat_find_stream_info(context, nil)
        if infoResult < 0 { throw RemuxError.open(Self.message(infoResult)) }
        milestone("streams probed")

        var plan = RemuxPlan()
        if let format = context.pointee.iformat, let name = format.pointee.name { plan.container = String(cString: name) }

        // Streams: the first real video, and the audio in the wanted language.
        struct AudioCandidate { let index: Int32; let codec: String; let language: String; let channels: Int; let isDefault: Bool }
        var audio: [AudioCandidate] = []
        var video: (index: Int32, codec: String, bits: Int)?
        for i in 0..<Int(context.pointee.nb_streams) {
            guard let stream = context.pointee.streams[i], let parameters = stream.pointee.codecpar else { continue }
            let codec = avcodec_get_name(parameters.pointee.codec_id).map { String(cString: $0) } ?? "?"
            let disposition = Int(stream.pointee.disposition)
            if parameters.pointee.codec_type == AVMEDIA_TYPE_VIDEO {
                guard video == nil, disposition & dispositionAttachedPic == 0 else { continue }
                video = (Int32(i), codec, Int(parameters.pointee.bits_per_raw_sample))
                plan.width = Int(parameters.pointee.width)
                plan.height = Int(parameters.pointee.height)
                let rate = stream.pointee.avg_frame_rate
                if rate.num > 0, rate.den > 0 { plan.fps = Double(rate.num) / Double(rate.den) }
                videoTimeBase = stream.pointee.time_base
            } else if parameters.pointee.codec_type == AVMEDIA_TYPE_AUDIO {
                var language = ""
                if let entry = av_dict_get(stream.pointee.metadata, "language", nil, 0), let value = entry.pointee.value {
                    language = String(cString: value)
                }
                audio.append(AudioCandidate(index: Int32(i), codec: codec, language: language,
                                            channels: Int(parameters.pointee.ch_layout.nb_channels),
                                            isDefault: disposition & dispositionDefault != 0))
            }
        }
        guard let video else { throw RemuxError.unsupported("no picture") }
        // Which pictures can be handed on (to Apple's player, or to the picture reader behind segment search).
        var unreadable: String?
        if video.codec == "h264" {
            if video.bits > 8 { unreadable = "10-bit H.264" }
        } else if video.codec == "hevc" {
            // Profile 5 Dolby Vision has no HDR10 fallback: shown as plain HEVC it comes out purple and green.
            if let videoStream = context.pointee.streams[Int(video.index)], let parameters = videoStream.pointee.codecpar,
               let profile = Self.dolbyVisionProfile(of: parameters), profile == 5 {
                unreadable = "Dolby Vision profile 5"
            } else {
                plan.fragmentedMP4 = !scanOnly
            }
        } else {
            unreadable = "video \(video.codec)"
        }
        if let unreadable {
            // Playback can't use such a file. A segment search still can: it reads the sound only (the video is
            // read past, to find where to cut, and not written).
            guard scanOnly else { throw RemuxError.unsupported(unreadable) }
            plan.soundOnly = true
            RemuxLog.shared.add("segment search: \(unreadable), so sound only")
        }
        videoIndex = video.index
        plan.videoCodec = video.codec

        let wantedLanguages = preferredLanguages.map { MediaLanguage.normalize($0) }
        let chosen = audio.first { wantedLanguages.contains(MediaLanguage.normalize($0.language)) }
            ?? audio.first { $0.isDefault }
            ?? audio.first
        if let chosen {
            guard let stream = context.pointee.streams[Int(chosen.index)], let parameters = stream.pointee.codecpar else {
                throw RemuxError.unsupported("sound track")
            }
            audioIndex = chosen.index
            plan.audioCodec = chosen.codec
            plan.audioLanguage = chosen.language
            plan.audioChannels = chosen.channels
            audioInputTimeBase = stream.pointee.time_base
            audioTimeBase = audioInputTimeBase
            if chosen.codec != "aac" {
                // Everything but AAC (Dolby, DTS, TrueHD, Opus, FLAC…) is re-encoded as AAC. The sound
                // reader behind segment detection and auto captions only reads AAC, and Apple's player
                // plays AAC surround.
                guard let made = AudioConverter(source: parameters, sourceTimeBase: audioInputTimeBase) else {
                    throw RemuxError.unsupported("sound \(chosen.codec)")
                }
                converter = made
                convertsAudio = true
                audioTimeBase = made.outputTimeBase
                plan.audioConverted = true
                plan.audioCodec = "\(chosen.codec) to \(made.summary)"
            }
        }

        if plan.soundOnly, audioIndex < 0 { throw RemuxError.unsupported("no sound track to search") }

        // Text subtitle tracks, English first. Their lines are collected from the packets the
        // segment maker passes over anyway.
        struct SubtitleCandidate { let streamIndex: Int32; let codec: String; let timeBase: AVRational; let label: String; let english: Bool }
        var subtitleCandidates: [SubtitleCandidate] = []
        for i in 0..<Int(context.pointee.nb_streams) {
            guard let stream = context.pointee.streams[i], let parameters = stream.pointee.codecpar,
                  parameters.pointee.codec_type == AVMEDIA_TYPE_SUBTITLE else { continue }
            let codec = avcodec_get_name(parameters.pointee.codec_id).map { String(cString: $0) } ?? "?"
            guard RemuxSubtitleText.textCodecs.contains(codec) else { continue }
            func tag(_ key: String) -> String {
                if let entry = av_dict_get(stream.pointee.metadata, key, nil, 0), let value = entry.pointee.value { return String(cString: value) }
                return ""
            }
            let disposition = Int(stream.pointee.disposition)
            let language = tag("language")
            let label = RemuxSubtitleText.label(language: language, title: tag("title"),
                                                forced: disposition & 0x40 != 0, hearingImpaired: disposition & 0x80 != 0)
            subtitleCandidates.append(SubtitleCandidate(streamIndex: Int32(i), codec: codec, timeBase: stream.pointee.time_base,
                                                        label: label, english: MediaLanguage.normalize(language) == "en"))
        }
        // Stable sort: English tracks first, otherwise the file's order.
        let orderedSubtitles = subtitleCandidates.enumerated()
            .sorted { ($0.element.english ? 0 : 1, $0.offset) < ($1.element.english ? 0 : 1, $1.offset) }
            .map { $0.element }
            .prefix(scanOnly ? 0 : 12)
        for (ordinal, candidate) in orderedSubtitles.enumerated() {
            subtitleStreams[candidate.streamIndex] = (ordinal, candidate.codec, candidate.timeBase)
            plan.subtitles.append(RemuxSubtitleTrack(ordinal: ordinal, label: candidate.label))
        }

        // Length.
        let rawDuration = context.pointee.duration
        guard rawDuration != noPTS, rawDuration > 0 else { throw RemuxError.unsupported("unknown length") }
        plan.duration = Double(rawDuration) / 1_000_000
        guard plan.duration > 8 else { throw RemuxError.unsupported("too short") }

        // Keyframes, from libav's own index. A seek makes the Matroska demuxer
        // read its Cues; MP4 files have the index from the start.
        guard let videoStream = context.pointee.streams[Int(videoIndex)] else { throw RemuxError.noIndex }
        _ = av_seek_frame(context, videoIndex, 0, seekBackward)
        let entryCount = Int(avformat_index_get_entries_count(videoStream))
        let secondsPerTick = Double(videoTimeBase.num) / Double(max(1, videoTimeBase.den))
        var keys: [(ts: Int64, time: Double)] = []
        keys.reserveCapacity(min(entryCount, 20_000))
        for i in 0..<entryCount {
            guard let entry = avformat_index_get_entry(videoStream, Int32(i)) else { continue }
            if Int(entry.pointee.flags) & 1 != 0 {
                keys.append((entry.pointee.timestamp, Double(entry.pointee.timestamp) * secondsPerTick))
            }
        }
        keys.sort { $0.ts < $1.ts }
        guard keys.count >= 2 else { throw RemuxError.noIndex }
        milestone("index read")

        // Cut points: the first keyframe at least `targetSegment` after the last cut.
        let totalDuration = plan.duration
        var starts: [(ts: Int64, time: Double)] = [(keys[0].ts, 0.0)]
        var lastCut = 0.0
        for key in keys.dropFirst() {
            guard key.time - lastCut >= Self.targetSegment, totalDuration - key.time > 1 else { continue }
            starts.append(key)
            lastCut = key.time
        }
        seekTimestamps = starts.map { $0.ts }
        var segments: [RemuxPlan.Segment] = []
        for (index, cut) in starts.enumerated() {
            let end = index + 1 < starts.count ? starts[index + 1].time : totalDuration
            segments.append(RemuxPlan.Segment(start: cut.time, end: end))
        }
        plan.segments = segments
        self.plan = plan
        // Start making the segment playback will begin at, before the player asks for it.
        let first = segments.lastIndex { $0.start <= startPosition } ?? 0
        cond.lock()
        startSegment = first
        latest = first
        wanted = first
        cond.unlock()
        scratch = av_packet_alloc()
        guard scratch != nil else { throw RemuxError.open("out of memory") }

        RemuxLog.shared.add("\(plan.container) \(plan.width)x\(plan.height) \(plan.videoCodec), "
            + "sound \(plan.audioCodec ?? "none") \(plan.audioLanguage ?? "") \(plan.audioChannels)ch, "
            + "\(Int(plan.duration / 60)) min, \(keys.count) keyframes, \(plan.segments.count) segments")
    }

    // MARK: Requests

    /// The playlist: the whole file from the start, so the length and seek bar are right at once.
    func playlist() -> String {
        let longest = Int((plan.segments.map { $0.end - $0.start }.max() ?? 6).rounded(.up))
        let fragmented = plan.fragmentedMP4
        // Resuming: tell the player where to begin, so it starts there instead of at 0 and jumping (which asked
        // for segment 0 first, and made the worker go there before the resume point).
        let begin = !scanOnly && startPosition >= 5 && startPosition < plan.duration - 10
        let version = begin ? max(fragmented ? 7 : 3, 6) : (fragmented ? 7 : 3)
        var lines = ["#EXTM3U", "#EXT-X-VERSION:\(version)", "#EXT-X-PLAYLIST-TYPE:VOD", "#EXT-X-TARGETDURATION:\(longest)",
                     "#EXT-X-MEDIA-SEQUENCE:0", "#EXT-X-INDEPENDENT-SEGMENTS"]
        if begin { lines.append(String(format: "#EXT-X-START:TIME-OFFSET=%.3f,PRECISE=YES", startPosition)) }
        if fragmented { lines.append("#EXT-X-MAP:URI=\"init.mp4\"") }
        for (index, segment) in plan.segments.enumerated() {
            lines.append(String(format: "#EXTINF:%.3f,", segment.end - segment.start))
            lines.append("\(index).\(fragmented ? "m4s" : "ts")")
        }
        lines.append("#EXT-X-ENDLIST")
        return lines.joined(separator: "\n") + "\n"
    }

    /// Calls `completion` with segment `n`, now or when the worker has made it; nil if it can't be made.
    func segment(_ n: Int, completion: @escaping @Sendable (Data?) -> Void) {
        guard n >= 0, n < plan.segments.count else { completion(nil); return }
        cond.lock()
        if closed {
            cond.unlock()
            completion(nil)
            return
        }
        latest = n
        let now = Date()
        recentRequests.append((n, now))
        recentRequests.removeAll { now.timeIntervalSince($0.at) > 90 }
        noteReaderLocked(n, at: now)
        if let data = ready[n] {
            trimLocked()
            cond.broadcast()
            cond.unlock()
            completion(data)
            return
        }
        let waiter = RemuxWaiter(completion)
        waiters[n, default: []].append(waiter)
        wanted = n
        cond.broadcast()
        cond.unlock()
        DispatchQueue.global().asyncAfter(deadline: .now() + Self.segmentTimeout) { waiter.fire(nil) }
    }

    /// How far (seconds) the segments made reach, unbroken, from the one holding `t`: what has been downloaded ahead of
    /// the viewer (the resume cache keeps it).
    func madeUntil(_ t: Double) -> Double {
        let segments = plan.segments
        guard !segments.isEmpty else { return t }
        var n = segments.lastIndex { $0.start <= t } ?? 0
        cond.lock()
        while n < segments.count, ready[n] != nil { n += 1 }
        cond.unlock()
        return n > 0 ? max(t, segments[n - 1].end) : t
    }

    /// HEVC: the init segment, available once the first segment has been made.
    func initSegment(completion: @escaping @Sendable (Data?) -> Void) {
        cond.lock()
        if closed {
            cond.unlock()
            completion(nil)
            return
        }
        if let data = initData {
            cond.unlock()
            completion(data)
            return
        }
        let waiter = RemuxWaiter(completion)
        initWaiters.append(waiter)
        // Make sure something is being made, whichever segment the player ends up asking for first.
        if wanted == nil { wanted = latest }
        cond.broadcast()
        cond.unlock()
        DispatchQueue.global().asyncAfter(deadline: .now() + Self.segmentTimeout) { waiter.fire(nil) }
    }

    func close() {
        cond.lock()
        if closed {
            cond.unlock()
            return
        }
        closed = true
        let pending = waiters.values.flatMap { $0 } + initWaiters
        waiters.removeAll()
        initWaiters.removeAll()
        ready.removeAll()
        soundReady.removeAll()
        readyBytes = 0
        cond.broadcast()
        cond.unlock()
        // A read waiting on the network stops now, so the worker can finish instead of waiting for data.
        readerLock.lock()
        let active = reader
        readerLock.unlock()
        active?.close()
        for waiter in pending { waiter.fire(nil) }
    }

    // MARK: Sound-only stream (HEVC)

    /// The sound-only playlist: the same segments, as small MPEG-TS files with only the sound.
    func soundPlaylist() -> String {
        let longest = Int((plan.segments.map { $0.end - $0.start }.max() ?? 6).rounded(.up))
        var lines = ["#EXTM3U", "#EXT-X-VERSION:3", "#EXT-X-PLAYLIST-TYPE:VOD", "#EXT-X-TARGETDURATION:\(longest)",
                     "#EXT-X-MEDIA-SEQUENCE:0"]
        for (index, segment) in plan.segments.enumerated() {
            lines.append(String(format: "#EXTINF:%.3f,", segment.end - segment.start))
            lines.append("a\(index).ts")
        }
        lines.append("#EXT-X-ENDLIST")
        return lines.joined(separator: "\n") + "\n"
    }

    /// The sound-only copy of segment `n`, made along with the segment itself (asking for it makes it).
    func soundSegment(_ n: Int, completion: @escaping @Sendable (Data?) -> Void) {
        if let data = soundData(n) {
            completion(data)
            return
        }
        segment(n) { [weak self] video in
            completion(video == nil ? nil : self?.soundData(n))
        }
    }

    private func soundData(_ n: Int) -> Data? {
        cond.lock()
        defer { cond.unlock() }
        return soundReady[n]
    }

    // MARK: Worker

    private enum Outcome { case completed, endOfFile, aborted, failed }

    /// Which segment to make next, or nil to wait. Called with `cond` locked.
    private func nextTarget(position: Int) -> Int? {
        let count = plan.segments.count
        // Everything somebody is waiting for gets made, nearest first. (Only following the latest request left
        // an earlier one, say the player's first look at segment 0 before it jumps to the resume point,
        // waiting until it timed out.)
        let waitingFor = pendingSegmentsLocked()
        if !waitingFor.isEmpty {
            if position >= 0, waitingFor.contains(where: { $0 >= position && $0 <= position + Self.reseekDistance }) { return position }
            let from = max(0, position)
            return waitingFor.min { (abs($0 - from), -$0) < (abs($1 - from), -$1) }
        }
        if let w = wanted {
            if position < 0 || w < position || w > position + Self.reseekDistance { return w }
            return position
        }
        // Only what is still to be read counts against the budget: watched segments make way for new ones (see
        // `trimLocked`). Counting everything made the worker run ahead into a full budget, and each segment it
        // made pushed out the one before it, downloaded again once the player got there.
        if position >= 0, position < count, position <= latest + lookaheadSegments, unreadBytesLocked() < budgetBytes { return position }
        return nil
    }

    // MARK: Readers

    /// The player seeked to `seconds`: the readers start again from there. Without this, a seek under 120 s keeps the
    /// old place among the readers for up to 30 s, and everything between it and the new place counts as still to be
    /// read, which can fill the budget and slow buffering after the seek. (The 120 s rule in `noteReaderLocked` stays,
    /// for seeks nobody reports.)
    func noteSeek(to seconds: Double) {
        cond.lock()
        let n = plan.segments.lastIndex { $0.start <= seconds } ?? 0
        readers = [(n, Date())]
        cond.broadcast()
        cond.unlock()
    }

    /// Moves the reader that asked for `n` (the one just behind it), or adds one. Readers only move forward here, so
    /// the sound reader running ahead never carries the player's place with it. Called with `cond` locked.
    private func noteReaderLocked(_ n: Int, at now: Date) {
        readers.removeAll { now.timeIntervalSince($0.at) > Self.readerTimeout }
        let near = readers.indices.filter { n >= readers[$0].index && n - readers[$0].index <= Self.readerStep }
        if let i = near.max(by: { readers[$0].index < readers[$1].index }) {
            readers[i] = (n, now)
        } else {
            let segments = plan.segments
            let at = segments.indices.contains(n) ? segments[n].start : 0
            // Far from every reader: a seek, and the readers will follow it.
            if readers.allSatisfy({ segments.indices.contains($0.index) && abs(segments[$0.index].start - at) > Self.readerSeekSeconds }) {
                readers.removeAll()
            }
            readers.append((n, now))
            if readers.count > Self.maxReaders {
                if let stale = readers.indices.min(by: { readers[$0].at < readers[$1].at }) { readers.remove(at: stale) }
            }
        }
        var seen = Set<Int>()
        readers = readers.filter { seen.insert($0.index).inserted }
    }

    /// The segments still to be read: from the reader furthest behind to the lookahead past the one furthest ahead.
    /// Called with `cond` locked.
    private func unreadRangeLocked() -> ClosedRange<Int> {
        let indexes = readers.map { $0.index }
        let low = indexes.min() ?? latest
        var high = (indexes.max() ?? latest) + lookaheadSegments
        // Segments made, unbroken, ahead of the reader furthest behind are still to be read too, even once the reader
        // that asked for them (the sound reader, running ahead while caption timing listens) has gone quiet: the player
        // gets to them next. Otherwise they'd be dropped to make room and downloaded a second time.
        var made = low
        while ready[made] != nil { made += 1 }
        high = max(high, made - 1)
        return low...max(low, high)
    }

    /// How many seconds past the playhead the converter can hold made segments without going over its budget, judged
    /// from the segments made so far (nil until there are enough to judge). The sound reader reads no further ahead
    /// than this while caption timing listens, so nothing it makes early is dropped and downloaded again. Any thread.
    func holdableSeconds() -> Double? {
        cond.lock()
        defer { cond.unlock() }
        var bytes = 0, seconds = 0.0
        for (k, data) in ready where plan.segments.indices.contains(k) {
            bytes += data.count + (soundReady[k]?.count ?? 0)
            seconds += plan.segments[k].end - plan.segments[k].start
        }
        guard seconds >= 20, bytes > 0 else { return nil }
        // A margin for the player's own buffer and for segments larger than these.
        return 0.7 * Double(budgetBytes) / (Double(bytes) / seconds)
    }

    /// Bytes held of segments still to be read. Called with `cond` locked.
    private func unreadBytesLocked() -> Int {
        let range = unreadRangeLocked()
        return ready.reduce(0) { range.contains($1.key) ? $0 + $1.value.count : $0 }
    }

    private func serve() {
        var position = -1
        while true {
            cond.lock()
            var target: Int?
            while !closed {
                target = nextTarget(position: position)
                if target != nil { break }
                cond.wait()
            }
            let isClosed = closed
            cond.unlock()
            guard !isClosed, let k = target else { return }

            let mustSeek = position != k
            switch produce(k, seek: mustSeek) {
            case .completed:
                position = k + 1
            case .endOfFile:
                // The file ended: anything planned beyond this point can't be made.
                let count = plan.segments.count
                position = count
                if k + 1 < count { for n in (k + 1)..<count { failWaiters(for: n) } }
            case .aborted:
                position = -1
            case .failed:
                position = -1
                failWaiters(for: k)
            }
        }
    }

    private let statLock = NSLock()
    private var bytesSnapshot: Int64 = 0

    /// Bytes read from the network so far, as of the worker's last look (safe to read from any thread). The view
    /// model uses it to tell a slow start from one that is going nowhere.
    var downloadedBytes: Int64 {
        statLock.lock()
        defer { statLock.unlock() }
        return bytesSnapshot
    }

    /// Worker only.
    private func noteBytes() {
        let now = bytesRead()
        statLock.lock()
        bytesSnapshot = now
        statLock.unlock()
    }

    /// Bytes read from the network so far.
    private func bytesRead() -> Int64 {
        guard let input, let pb = input.pointee.pb else { return 0 }
        return pb.pointee.bytes_read
    }

    /// Whether the segment being made should be dropped for something the player asked for, or the session closing.
    private func shouldAbort(_ k: Int) -> Bool {
        cond.lock()
        defer { cond.unlock() }
        if closed { return true }
        let waitingFor = pendingSegmentsLocked()
        if !waitingFor.isEmpty {
            // Carry on while someone waits for this segment or one just after it; otherwise go to where they are.
            return !waitingFor.contains { $0 >= k && $0 <= k + Self.reseekDistance }
        }
        if let w = wanted, w < k || w > k + Self.reseekDistance { return true }
        return false
    }

    /// Segments with at least one caller still waiting. Called with `cond` locked.
    private func pendingSegmentsLocked() -> [Int] {
        waiters.compactMap { key, list in list.contains { $0.isPending } ? key : nil }
    }

    private func seconds(of packet: UnsafeMutablePointer<AVPacket>, _ timeBase: AVRational) -> Double? {
        let ticks = packet.pointee.pts != noPTS ? packet.pointee.pts : packet.pointee.dts
        guard ticks != noPTS, timeBase.den != 0 else { return nil }
        return Double(ticks) * Double(timeBase.num) / Double(timeBase.den)
    }

    private func produce(_ k: Int, seek: Bool) -> Outcome {
        guard let input, let scratch else { return .failed }
        let segments = plan.segments
        guard segments.indices.contains(k) else { return .failed }

        if seek {
            releaseHeld()
            releaseCarry()
            lastDTS = [nil, nil, nil]
            let result = av_seek_frame(input, videoIndex, seekTimestamps[k], seekBackward)
            if result < 0 {
                RemuxLog.shared.add("seek to segment \(k) failed: \(Self.message(result))")
                return .failed
            }
            if convertsAudio {
                // Decoder, resampler and encoder all hold sound from before the jump: start them again.
                converter = nil
                guard let stream = input.pointee.streams[Int(audioIndex)], let parameters = stream.pointee.codecpar,
                      let fresh = AudioConverter(source: parameters, sourceTimeBase: audioInputTimeBase) else {
                    RemuxLog.shared.add("couldn’t restart the sound converter")
                    return .failed
                }
                converter = fresh
            }
        }
        guard let output = openOutput(soundOnly: plan.soundOnly) else {
            RemuxLog.shared.add("couldn’t start segment \(k)")
            return .failed
        }
        // HEVC: the same sound, also written to its own MPEG-TS for the sound reader.
        soundCopy = plan.hasSoundStream ? openOutput(soundOnly: true) : nil
        if plan.hasSoundStream, soundCopy == nil { RemuxLog.shared.add("couldn’t start the sound copy of segment \(k)") }

        let segmentStart = segments[k].start
        let nextStart: Double? = k + 1 < segments.count ? segments[k + 1].start : nil
        var started = false
        var outcome = Outcome.completed

        // Sound that belonged to this segment but was read before the last one ended.
        for packet in carry {
            writeAudio(packet, output: output)
            var toFree: UnsafeMutablePointer<AVPacket>? = packet
            av_packet_free(&toFree)
        }
        carry.removeAll()

        // The picture of this segment ends at the next segment's first keyframe in the file. The sound that
        // belongs to it can come later than that: after the keyframe in the file (muxers interleave by decode
        // time, and the picture is ahead of its display time), and out of the converter, which works in whole
        // frames and lags what it is fed. Dropping it made a gap in the sound at every segment boundary. So once
        // the keyframe is read, reading goes on ("closing"), holding the picture for the next segment, until a
        // sound packet that belongs to the next segment turns up.
        var closing = false
        var sinceCheck = 0
        readLoop: while true {
            sinceCheck += 1
            if sinceCheck >= 24 {
                sinceCheck = 0
                noteBytes()
                if shouldAbort(k) { outcome = .aborted; break readLoop }
            }
            if !closing, !heldVideo.isEmpty {
                let heldPacket = heldVideo.removeFirst()
                av_packet_move_ref(scratch, heldPacket)
                var toFree: UnsafeMutablePointer<AVPacket>? = heldPacket
                av_packet_free(&toFree)
            } else {
                let result = av_read_frame(input, scratch)
                if result < 0 {
                    if closing {
                        // The file ended while waiting for the last of the sound: this segment is complete.
                    } else if result == averrorEOF {
                        outcome = .endOfFile
                    } else {
                        RemuxLog.shared.add("read failed in segment \(k): \(Self.message(result))")
                        outcome = .failed
                    }
                    break readLoop
                }
            }

            let streamIndex = scratch.pointee.stream_index
            if streamIndex == videoIndex {
                if closing {
                    // Picture past the end of this segment: kept for the next one.
                    if let copy = av_packet_alloc() {
                        av_packet_move_ref(copy, scratch)
                        heldVideo.append(copy)
                    } else {
                        av_packet_unref(scratch)
                    }
                    if heldVideo.count >= Self.maxHeldPictures {
                        closingGaveUp += 1
                        break readLoop
                    }
                    continue
                }
                guard let time = seconds(of: scratch, videoTimeBase) else { av_packet_unref(scratch); continue }
                let isKey = Int(scratch.pointee.flags) & 1 != 0
                if started, isKey, let nextStart, time >= nextStart - 0.003 {
                    // The keyframe that starts the next segment: keep it for that one (in front of any picture
                    // already held, which follows it in the file).
                    if let copy = av_packet_alloc() {
                        av_packet_move_ref(copy, scratch)
                        heldVideo.insert(copy, at: 0)
                    } else {
                        av_packet_unref(scratch)
                    }
                    outcome = .completed
                    if output.hasAudio {
                        closing = true
                        continue
                    }
                    break readLoop
                }
                if !started {
                    if isKey && time >= segmentStart - 0.003 {
                        started = true
                    } else {
                        if time > segmentStart + 20 { outcome = .failed; RemuxLog.shared.add("no keyframe at segment \(k)"); break readLoop }
                        av_packet_unref(scratch)
                        continue
                    }
                }
                if plan.soundOnly { av_packet_unref(scratch) } else { emit(scratch, output: output, timeBase: videoTimeBase, outIndex: 0) }
            } else if streamIndex == audioIndex, output.hasAudio {
                var keptForNext = false
                if convertsAudio {
                    let converted = converter?.feed(scratch)
                    av_packet_unref(scratch)
                    for packet in converted ?? [] {
                        if routeAudio(packet, owned: true, output: output, segmentStart: segmentStart, nextStart: nextStart) {
                            keptForNext = true
                        }
                    }
                } else {
                    keptForNext = routeAudio(scratch, owned: false, output: output, segmentStart: segmentStart, nextStart: nextStart)
                }
                // Sound from the next segment has turned up: everything this segment is owed has been read.
                if closing, keptForNext { break readLoop }
            } else if let track = subtitleStreams[streamIndex] {
                collectSubtitle(scratch, track: track)
                av_packet_unref(scratch)
            } else {
                av_packet_unref(scratch)
            }
        }
        av_packet_unref(scratch)
        // At the very end of the file, the sound still inside the converter belongs to this last segment.
        if outcome == .endOfFile, convertsAudio, output.hasAudio {
            for packet in converter?.flush() ?? [] {
                routeAudio(packet, owned: true, output: output, segmentStart: segmentStart, nextStart: nextStart)
            }
        }

        let copy = soundCopy
        soundCopy = nil
        switch outcome {
        case .completed, .endOfFile:
            var data = finish(output)
            let sound = copy.map { finish($0) }
            guard started, !data.isEmpty else {
                RemuxLog.shared.add("segment \(k) came out empty")
                return .failed
            }
            if plan.fragmentedMP4 {
                // Fragmented MP4: the init part is kept once, the media part gets this segment's place in the file.
                guard let parts = FragmentedMP4.split(data) else {
                    RemuxLog.shared.add("segment \(k) wasn’t fragmented MP4")
                    return .failed
                }
                var decodeTimes: [UInt32: UInt64] = [:]
                // Track 1 is the video, track 2 the sound (the sound-only copy isn't in this file).
                for (slot, time) in firstDTS.prefix(2).enumerated() {
                    if let time { decodeTimes[UInt32(slot + 1)] = UInt64(max(0, time)) }
                }
                data = FragmentedMP4.patch(parts.media, sequence: UInt32(k + 1), decodeTimes: decodeTimes)
                setInitSegment(parts.initSegment)
            }
            store(k, data, sound: sound.flatMap { $0.isEmpty ? nil : $0 })
            return outcome
        case .aborted, .failed:
            discard(output)
            if let copy { discard(copy) }
            return outcome
        }
    }

    /// The sound-only copy of the segment being made (HEVC files only).
    private var soundCopy: Output?

    /// Writes a sound packet to the segment, and to its sound-only copy when there is one. Leaves `packet` empty.
    private func writeAudio(_ packet: UnsafeMutablePointer<AVPacket>, output: Output) {
        if let copy = soundCopy, let clone = av_packet_clone(packet) {
            emit(clone, output: copy, timeBase: audioTimeBase, outIndex: copy.audioIndex, slot: copy.audioSlot)
            var toFree: UnsafeMutablePointer<AVPacket>? = clone
            av_packet_free(&toFree)
        }
        emit(packet, output: output, timeBase: audioTimeBase, outIndex: output.audioIndex, slot: output.audioSlot)
    }

    /// Keeps the line a subtitle packet carries.
    private func collectSubtitle(_ packet: UnsafeMutablePointer<AVPacket>, track: (ordinal: Int, codec: String, timeBase: AVRational)) {
        guard packet.pointee.pts != noPTS, packet.pointee.size > 0, let bytes = packet.pointee.data, track.timeBase.den != 0 else { return }
        let data = Data(bytes: bytes, count: Int(packet.pointee.size))
        guard let text = RemuxSubtitleText.text(codec: track.codec, data: data) else { return }
        let perTick = Double(track.timeBase.num) / Double(track.timeBase.den)
        let start = Double(packet.pointee.pts) * perTick
        let length = packet.pointee.duration > 0 ? Double(packet.pointee.duration) * perTick : 4
        cueStore.add(track: track.ordinal, start: start, end: start + length, text: text)
    }

    /// The subtitle lines found so far for one track, as WebVTT.
    func webVTT(track: Int) -> String { cueStore.webVTT(track: track) }
    /// The same lines, in time order (what caption timing compares third-party subtitles with).
    func cues(track: Int) -> [SubtitleCue] { cueStore.cues(track: track) }

    /// Puts a sound packet in the segment it belongs to by time: before this one is dropped, after it is kept for the next.
    /// `owned` packets (made by the converter) are freed here; the reader's own packet is left empty.
    /// True when the packet belongs to a later segment and was kept for it.
    @discardableResult
    private func routeAudio(_ packet: UnsafeMutablePointer<AVPacket>, owned: Bool, output: Output,
                            segmentStart: Double, nextStart: Double?) -> Bool {
        func release() {
            av_packet_unref(packet)
            if owned {
                var toFree: UnsafeMutablePointer<AVPacket>? = packet
                av_packet_free(&toFree)
            }
        }
        guard let time = seconds(of: packet, audioTimeBase) else { release(); return false }
        if time < segmentStart - 0.0005 {
            soundBeforeStart += 1
            release()
            return false
        } else if let nextStart, time >= nextStart - 0.0005 {
            if owned {
                carry.append(packet)
            } else if let copy = av_packet_clone(packet) {
                carry.append(copy)
                av_packet_unref(packet)
            } else {
                av_packet_unref(packet)
            }
            return true
        } else {
            writeAudio(packet, output: output)
            if owned {
                var toFree: UnsafeMutablePointer<AVPacket>? = packet
                av_packet_free(&toFree)
            }
            return false
        }
    }

    // MARK: Output (one MPEG-TS segment, in memory)

    private struct Output {
        let context: UnsafeMutablePointer<AVFormatContext>
        let hasAudio: Bool
        let fragmented: Bool
        /// The sound's stream index in this output (1 beside the video, 0 in the sound-only copy).
        let audioIndex: Int32
        /// Where the sound's timestamps are tracked in `lastDTS`.
        let audioSlot: Int
    }

    /// `soundOnly`: the sound-only MPEG-TS copy made beside each HEVC segment.
    private func openOutput(soundOnly: Bool = false) -> Output? {
        guard let input else { return nil }
        // The sound-only copy is always MPEG-TS, the one format the sound reader reads.
        let fragmented = plan.fragmentedMP4 && !soundOnly
        if !soundOnly { firstDTS = [nil, nil, nil] }
        var created: UnsafeMutablePointer<AVFormatContext>? = nil
        guard avformat_alloc_output_context2(&created, nil, fragmented ? "mp4" : "mpegts", nil) >= 0, let context = created else { return nil }
        var buffer: UnsafeMutablePointer<AVIOContext>? = nil
        guard avio_open_dyn_buf(&buffer) >= 0, let io = buffer else {
            avformat_free_context(context)
            return nil
        }
        context.pointee.pb = io
        context.pointee.flags |= fmtFlagCustomIO

        func addStream(from index: Int32) -> Bool {
            guard let source = input.pointee.streams[Int(index)], let target = avformat_new_stream(context, nil) else { return false }
            guard avcodec_parameters_copy(target.pointee.codecpar, source.pointee.codecpar) >= 0 else { return false }
            target.pointee.codecpar.pointee.codec_tag = 0
            target.pointee.time_base = source.pointee.time_base
            target.pointee.avg_frame_rate = source.pointee.avg_frame_rate
            if fragmented, target.pointee.codecpar.pointee.codec_id == AV_CODEC_ID_HEVC {
                // Apple's player only takes HEVC tagged "hvc1" (not "hev1"), and plays the HDR10 base
                // layer of Dolby Vision files best without the Dolby Vision config.
                target.pointee.codecpar.pointee.codec_tag = 0x3163_7668
                _ = av_packet_side_data_remove(target.pointee.codecpar.pointee.coded_side_data,
                                               &target.pointee.codecpar.pointee.nb_coded_side_data, AV_PKT_DATA_DOVI_CONF)
            }
            return true
        }
        /// The re-encoded AAC track, described by the encoder rather than the file.
        func addConvertedAudio(_ parameters: UnsafePointer<AVCodecParameters>, timeBase: AVRational) -> Bool {
            guard let target = avformat_new_stream(context, nil) else { return false }
            guard avcodec_parameters_copy(target.pointee.codecpar, parameters) >= 0 else { return false }
            target.pointee.codecpar.pointee.codec_tag = 0
            target.pointee.time_base = timeBase
            return true
        }
        var ok = soundOnly ? true : addStream(from: videoIndex)
        let hasAudio = audioIndex >= 0
        if ok, hasAudio {
            if convertsAudio {
                if let parameters = converter?.parameters {
                    ok = addConvertedAudio(parameters, timeBase: audioTimeBase)
                } else {
                    ok = false
                }
            } else {
                ok = addStream(from: audioIndex)
            }
        }
        var headerOptions: OpaquePointer? = nil
        if fragmented {
            // The same flags FFmpeg's own HLS muxer uses for fMP4: one fragment per segment, cut by hand.
            av_dict_set(&headerOptions, "movflags", "frag_custom+dash+delay_moov+skip_sidx+skip_trailer", 0)
            av_dict_set(&headerOptions, "video_track_timescale", "90000", 0)
        }
        if ok { ok = avformat_write_header(context, &headerOptions) >= 0 }
        av_dict_free(&headerOptions)
        let output = Output(context: context, hasAudio: hasAudio, fragmented: fragmented,
                            audioIndex: soundOnly ? 0 : 1, audioSlot: soundOnly ? Self.soundSlot : 1)
        if !ok {
            discard(output)
            return nil
        }
        return output
    }

    /// Writes the packet's timestamps in the segment's time base (shifted, and kept strictly increasing)
    /// and hands it to the muxer. Always leaves `packet` empty.
    private func emit(_ packet: UnsafeMutablePointer<AVPacket>, output: Output, timeBase: AVRational, outIndex: Int32,
                      slot slotOverride: Int? = nil) {
        guard let stream = output.context.pointee.streams[Int(outIndex)] else { av_packet_unref(packet); return }
        if packet.pointee.dts == noPTS { packet.pointee.dts = packet.pointee.pts }
        if packet.pointee.pts == noPTS { packet.pointee.pts = packet.pointee.dts }
        guard packet.pointee.dts != noPTS else { av_packet_unref(packet); return }
        let outTimeBase = stream.pointee.time_base
        av_packet_rescale_ts(packet, timeBase, outTimeBase)
        let shift = Int64((timestampShift * Double(outTimeBase.den) / Double(max(1, outTimeBase.num))).rounded())
        packet.pointee.pts += shift
        packet.pointee.dts += shift
        if packet.pointee.pts < packet.pointee.dts { packet.pointee.pts = packet.pointee.dts }
        let slot = slotOverride ?? Int(outIndex)
        if let last = lastDTS[slot], packet.pointee.dts <= last {
            packet.pointee.dts = last + 1
            if packet.pointee.pts < packet.pointee.dts { packet.pointee.pts = packet.pointee.dts }
        }
        lastDTS[slot] = packet.pointee.dts
        if firstDTS[slot] == nil { firstDTS[slot] = packet.pointee.dts }
        packet.pointee.stream_index = outIndex
        packet.pointee.pos = -1
        _ = av_interleaved_write_frame(output.context, packet)
        av_packet_unref(packet)
    }

    private func finish(_ output: Output) -> Data {
        if output.fragmented {
            _ = av_interleaved_write_frame(output.context, nil)   // push out what interleaving held back
            _ = av_write_frame(output.context, nil)               // cut the fragment: one per segment
        }
        av_write_trailer(output.context)
        var bytes: UnsafeMutablePointer<UInt8>? = nil
        let size = avio_close_dyn_buf(output.context.pointee.pb, &bytes)
        output.context.pointee.pb = nil
        var data = Data()
        if let bytes, size > 0 { data = Data(bytes: bytes, count: Int(size)) }
        av_free(bytes)
        avformat_free_context(output.context)
        return data
    }

    private func discard(_ output: Output) {
        var bytes: UnsafeMutablePointer<UInt8>? = nil
        if let pb = output.context.pointee.pb { _ = avio_close_dyn_buf(pb, &bytes) }
        output.context.pointee.pb = nil
        av_free(bytes)
        avformat_free_context(output.context)
    }

    // MARK: Results

    private func store(_ k: Int, _ data: Data, sound: Data? = nil) {
        cond.lock()
        if !closed, ready[k] == nil {
            ready[k] = data
            readyBytes += data.count
            if let sound { soundReady[k] = sound }
        } else if !closed {
            remadeSegments += 1
        }
        let pending = waiters.removeValue(forKey: k) ?? []
        if wanted == k { wanted = nil }
        trimLocked()
        cond.unlock()
        madeSegments += 1
        if madeSegments <= 2 {
            let length = k < plan.segments.count ? plan.segments[k].end - plan.segments[k].start : 0
            milestone(String(format: "segment %ld made: %.1f s of video, %ld KB", k, length, data.count / 1024))
        }
        if madeSegments == 1 || madeSegments % 50 == 0 { logStats() }
        for waiter in pending { waiter.fire(data) }
    }

    private func setInitSegment(_ data: Data) {
        cond.lock()
        var waiting: [RemuxWaiter] = []
        if initData == nil {
            initData = data
            waiting = initWaiters
            initWaiters.removeAll()
        }
        cond.unlock()
        for waiter in waiting { waiter.fire(data) }
    }

    private func failWaiters(for k: Int) {
        cond.lock()
        let pending = waiters.removeValue(forKey: k) ?? []
        if wanted == k { wanted = nil }
        cond.unlock()
        for waiter in pending { waiter.fire(nil) }
    }

    /// Drops segments the player is well past, then, over budget, the ones no reader still has to read: behind every
    /// reader first (furthest back first), then any far ahead. Segments still to be read are only dropped past
    /// `hardLimitBytes`, which the readers alone can force (the sound reader running far ahead of a big file).
    /// Called with `cond` locked.
    private func trimLocked() {
        let oldest = recentRequests.map { $0.index }.min() ?? latest
        for key in ready.keys where key < oldest - 3 {
            drop(key)
        }
        guard readyBytes > budgetBytes else { return }
        let unread = unreadRangeLocked()
        // Behind every reader counts as further away than ahead of them, so watched segments go first.
        func distance(_ key: Int) -> Int { key < unread.lowerBound ? Int.max / 2 + (unread.lowerBound - key) : key - unread.upperBound }
        let spare = ready.keys.filter { !unread.contains($0) }.sorted { distance($0) > distance($1) }
        for key in spare {
            guard readyBytes > budgetBytes else { break }
            drop(key)
        }
        // Last resort: keep memory bounded, dropping from the far end of what is still to be read.
        while readyBytes > hardLimitBytes, let victim = ready.keys.max() {
            drop(victim)
            droppedUnread += 1
        }
    }

    /// Removes a made segment. Called with `cond` locked.
    private func drop(_ key: Int) {
        if let data = ready.removeValue(forKey: key) { readyBytes -= data.count }
        soundReady[key] = nil
    }

    private func logStats() {
        var megabytes = 0.0
        if let input, let pb = input.pointee.pb { megabytes = Double(pb.pointee.bytes_read) / 1_048_576 }
        cond.lock()
        let remade = remadeSegments
        let unread = droppedUnread
        let held = readyBytes
        cond.unlock()
        var network = ""
        readerLock.lock()
        if let reader { network = ", reader: \(reader.summary)" }
        readerLock.unlock()
        // "MB downloaded" is what libav read (block cache hits included); the reader's own count is what came over the network.
        RemuxLog.shared.add(String(format: "%d segments made, %.0f MB downloaded", madeSegments, megabytes)
            + String(format: " (%d made again, %d dropped before they were read, %.0f MB held", remade, unread,
                     Double(held) / 1_048_576) + network + ")"
            + (plan.soundOnly ? "" : ", \(soundBeforeStart) sound packets dropped for being before their segment, \(closingGaveUp) segments closed without the sound that follows"))
    }
    /// Counters for the Player log: a segment's sound that turned up too late to be kept (should stay near the
    /// number of seeks), and segments whose last sound never came within the picture held for it.
    private var soundBeforeStart = 0
    private var closingGaveUp = 0

    // MARK: Cleanup

    private func releaseHeld() {
        for packet in heldVideo {
            var toFree: UnsafeMutablePointer<AVPacket>? = packet
            av_packet_free(&toFree)
        }
        heldVideo.removeAll()
    }

    private func releaseCarry() {
        for packet in carry {
            var toFree: UnsafeMutablePointer<AVPacket>? = packet
            av_packet_free(&toFree)
        }
        carry.removeAll()
    }

    private func teardown() {
        releaseHeld()
        releaseCarry()
        converter = nil
        if input != nil, madeSegments > 0 { logStats() }
        if scratch != nil {
            var toFree: UnsafeMutablePointer<AVPacket>? = scratch
            av_packet_free(&toFree)
            scratch = nil
        }
        if input != nil {
            var toClose: UnsafeMutablePointer<AVFormatContext>? = input
            avformat_close_input(&toClose)
            input = nil
        }
        if let reader { RemuxLog.shared.add("range reader closed: \(reader.summary)") }
        close()
        // libav doesn't free an I/O context it didn't open.
        if let io = customIO {
            Self.freeIO(io)
            customIO = nil
        }
        readerLock.lock()
        let finished = reader
        reader = nil
        readerLock.unlock()
        finished?.close()
    }
}
