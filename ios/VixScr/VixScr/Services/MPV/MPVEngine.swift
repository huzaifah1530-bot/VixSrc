import Foundation
import QuartzCore
import Libmpv

/// What mpv reports while a file plays. Sent from mpv's event queue; the
/// player manager hops to the main actor before using it.
enum MPVEvent: Sendable {
    case fileLoaded
    /// Playback started, or resumed after a seek.
    case playbackRestart
    case duration(Double)
    case paused(Bool)
    /// Waiting for the network (demuxer cache empty).
    case buffering(Bool)
    case endReached(Bool)
    /// The current subtitle line of the selected track (mpv's `sub-text`,
    /// formatting stripped), or nil between lines.
    case subtitleText(String?)
    case tracksChanged
    case videoSize(CGSize)
    /// The file couldn't be opened or stopped with an error.
    case failed(String)
}

/// A subtitle or audio track inside the playing file.
struct MPVTrack: Sendable, Equatable {
    let id: Int
    let type: String
    let lang: String
    let title: String
    let codec: String
    let isDefault: Bool
    let isForced: Bool
    let isSelected: Bool
}

/// libmpv (through MPVKit) for files AVPlayer can't open: MKV with any
/// audio (E-AC3, AC3, DTS, TrueHD…), the way Nuvio plays them. It reads the
/// Real-Debrid file with range requests, so starting at a resume point and
/// seeking are as quick as the connection allows. Video is decoded by
/// VideoToolbox and drawn into a CAMetalLayer through MoltenVK.
///
/// The libmpv client API is thread-safe. Every call goes through `lock`,
/// which also guards `closed`: once `close()` runs, nothing touches the
/// handle again except the final teardown on `queue`.
final class MPVEngine: @unchecked Sendable {
    private let handle: OpaquePointer
    private let queue = DispatchQueue(label: "vela.mpv.events", qos: .userInitiated)
    private let lock = NSLock()
    private var closed = false
    private let onEvent: @Sendable (MPVEvent) -> Void
    /// Kept alive until mpv has shut down: it renders into it.
    private let layer: CAMetalLayer
    // Queue-only state.
    private var width: Int64 = 0
    private var height: Int64 = 0

    private enum Property: UInt64 {
        case duration = 1, pause, pausedForCache, eofReached, subText, trackCount, width, height
    }

    init?(layer: CAMetalLayer, onEvent: @escaping @Sendable (MPVEvent) -> Void) {
        guard let handle = mpv_create() else { return nil }
        self.handle = handle
        self.layer = layer
        self.onEvent = onEvent

        mpv_request_log_messages(handle, "no")
        var wid = Int64(Int(bitPattern: Unmanaged.passUnretained(layer).toOpaque()))
        mpv_set_option(handle, "wid", MPV_FORMAT_INT64, &wid)
        let options: [(String, String)] = [
            ("vo", "gpu-next"), ("gpu-api", "vulkan"), ("gpu-context", "moltenvk"),
            ("hwdec", "videotoolbox"), ("video-rotate", "no"),
            // Colour: without the hint, libplacebo assumes an sRGB swapchain and
            // converts BT.1886 video to sRGB, which lifts the shadows (a bright,
            // washed-out picture). With it, the swapchain takes the video's own
            // colour space (BT.709 for SDR, PQ for HDR on the EDR layer) and iOS
            // does the display mapping, as AVPlayer would. Same as Nuvio.
            ("target-colorspace-hint", "yes"), ("tone-mapping", "auto"), ("hdr-compute-peak", "yes"),
            // Stay on the last frame at the end (Vela moves on itself).
            ("keep-open", "yes"),
            // Vela draws captions itself (its caption style, above the zoom).
            ("sub-visibility", "no"), ("sid", "no"),
            ("alang", "en,eng,en-US,en-GB"),
            ("user-agent", StreamURLExtractor.userAgent),
            ("cache", "yes"), ("demuxer-max-bytes", "150MiB"), ("demuxer-max-back-bytes", "50MiB"),
            // A connection that died while the app was away is opened again instead of waited on for half a minute.
            ("network-timeout", "15"),
            ("stream-lavf-o", "reconnect=1,reconnect_streamed=1,reconnect_on_network_error=1,reconnect_delay_max=5"),
            ("input-default-bindings", "no"), ("input-vo-keyboard", "no"), ("ytdl", "no"),
            ("audio-fallback-to-null", "yes")
        ]
        for (name, value) in options { mpv_set_option_string(handle, name, value) }
        guard mpv_initialize(handle) >= 0 else {
            // deinit still runs for a failed init: don't destroy the handle twice.
            closed = true
            mpv_terminate_destroy(handle)
            return nil
        }
        mpv_observe_property(handle, Property.duration.rawValue, "duration", MPV_FORMAT_DOUBLE)
        mpv_observe_property(handle, Property.pause.rawValue, "pause", MPV_FORMAT_FLAG)
        mpv_observe_property(handle, Property.pausedForCache.rawValue, "paused-for-cache", MPV_FORMAT_FLAG)
        mpv_observe_property(handle, Property.eofReached.rawValue, "eof-reached", MPV_FORMAT_FLAG)
        mpv_observe_property(handle, Property.subText.rawValue, "sub-text", MPV_FORMAT_STRING)
        mpv_observe_property(handle, Property.trackCount.rawValue, "track-list/count", MPV_FORMAT_INT64)
        mpv_observe_property(handle, Property.width.rawValue, "dwidth", MPV_FORMAT_INT64)
        mpv_observe_property(handle, Property.height.rawValue, "dheight", MPV_FORMAT_INT64)
        mpv_set_wakeup_callback(handle, { context in
            guard let context else { return }
            Unmanaged<MPVEngine>.fromOpaque(context).takeUnretainedValue().wake()
        }, Unmanaged.passUnretained(self).toOpaque())
    }

    // MARK: Control

    /// Opens `url`, starting at `start` seconds.
    func load(url: URL, start: Double) {
        withHandle { h in
            mpv_set_property_string(h, "start", start > 0 ? String(format: "%.3f", start) : "none")
            mpv_set_property_string(h, "pause", "no")
            // Through the resume cache the next bytes can be waiting on the file's link to be found.
            if url.host == "127.0.0.1" { mpv_set_property_string(h, "network-timeout", "60") }
        }
        command(["loadfile", url.absoluteString, "replace"])
    }

    func setPaused(_ paused: Bool) {
        withHandle { h in mpv_set_property_string(h, "pause", paused ? "yes" : "no") }
    }

    func seek(to seconds: Double) {
        command(["seek", String(format: "%.3f", max(0, seconds)), "absolute"])
    }

    func setSpeed(_ speed: Double) {
        withHandle { h in
            var value = speed
            mpv_set_property(h, "speed", MPV_FORMAT_DOUBLE, &value)
        }
    }

    /// The selected subtitle track's lines arrive as `.subtitleText`; nil turns them off.
    func selectSubtitle(id: Int?) {
        withHandle { h in mpv_set_property_string(h, "sid", id.map(String.init) ?? "no") }
    }

    /// Positive shows subtitle lines later.
    func setSubtitleDelay(_ seconds: Double) {
        withHandle { h in
            var value = seconds
            mpv_set_property(h, "sub-delay", MPV_FORMAT_DOUBLE, &value)
        }
    }

    /// Off while the app is in the background: drawing then crashes Metal.
    func setVideoEnabled(_ enabled: Bool) {
        withHandle { h in mpv_set_property_string(h, "vid", enabled ? "auto" : "no") }
    }

    /// Draws the current frame again at the surface's present size. After the surface changes size (a
    /// rotation) or the screen was off, a paused picture isn't redrawn by mpv, so it stays squashed or
    /// stretched until playback moves on. Setting an empty on-screen overlay makes mpv redraw.
    func redraw(after delay: Double = 0) {
        let work: @Sendable () -> Void = { [weak self] in
            self?.command(["osd-overlay", "1", "ass-events", ""])
        }
        if delay > 0 {
            queue.asyncAfter(deadline: .now() + delay, execute: work)
        } else {
            queue.async(execute: work)
        }
    }

    /// Position right now, or nil before the file has started.
    var timePosition: Double? {
        withHandle { h -> Double? in
            var value = 0.0
            guard mpv_get_property(h, "time-pos", MPV_FORMAT_DOUBLE, &value) >= 0, value.isFinite else { return nil }
            return value
        } ?? nil
    }

    /// How far (seconds) mpv has the file read ahead, and how many bytes it holds ahead of the playhead (for the resume
    /// cache, which keeps what was downloaded and not yet played). Nil before the file has started.
    var cacheAhead: (until: Double, bytes: Int64?)? {
        withHandle { h -> (until: Double, bytes: Int64?)? in
            var until = 0.0
            guard mpv_get_property(h, "demuxer-cache-time", MPV_FORMAT_DOUBLE, &until) >= 0, until.isFinite else { return nil }
            var bytes: Int64 = 0
            let known = mpv_get_property(h, "demuxer-cache-state/fw-bytes", MPV_FORMAT_INT64, &bytes) >= 0
            return (until, known ? bytes : nil)
        } ?? nil
    }

    var tracks: [MPVTrack] {
        withHandle { h -> [MPVTrack] in
            var count: Int64 = 0
            guard mpv_get_property(h, "track-list/count", MPV_FORMAT_INT64, &count) >= 0, count > 0 else { return [] }
            func text(_ i: Int64, _ field: String) -> String {
                guard let raw = mpv_get_property_string(h, "track-list/\(i)/\(field)") else { return "" }
                defer { mpv_free(raw) }
                return String(cString: raw)
            }
            return (0..<min(count, 64)).compactMap { i in
                guard let id = Int(text(i, "id")) else { return nil }
                return MPVTrack(id: id, type: text(i, "type"), lang: text(i, "lang"), title: text(i, "title"),
                                codec: text(i, "codec"), isDefault: text(i, "default") == "yes",
                                isForced: text(i, "forced") == "yes", isSelected: text(i, "selected") == "yes")
            }
        } ?? []
    }

    /// Stops playback and frees mpv. Safe to call more than once.
    func close() {
        lock.lock()
        let wasClosed = closed
        closed = true
        lock.unlock()
        guard !wasClosed else { return }
        queue.async { [self] in
            // Any call that got the lock before `closed` was set has finished.
            lock.lock()
            lock.unlock()
            mpv_set_wakeup_callback(handle, nil, nil)
            mpv_terminate_destroy(handle)
            _ = layer
        }
    }

    deinit {
        // Normally `close()` already did this (its teardown holds a reference until done).
        if !closed {
            mpv_set_wakeup_callback(handle, nil, nil)
            mpv_terminate_destroy(handle)
        }
    }

    // MARK: Internals

    @discardableResult
    private func withHandle<T>(_ body: (OpaquePointer) -> T) -> T? {
        lock.lock()
        defer { lock.unlock() }
        guard !closed else { return nil }
        return body(handle)
    }

    private func command(_ args: [String]) {
        withHandle { h in
            var cargs: [UnsafePointer<CChar>?] = args.map { UnsafePointer(strdup($0)) }
            cargs.append(nil)
            defer { for pointer in cargs { if let pointer { free(UnsafeMutablePointer(mutating: pointer)) } } }
            mpv_command(h, &cargs)
        }
    }

    /// Called by mpv on one of its threads when events are waiting.
    private func wake() {
        queue.async { [self] in drain() }
    }

    private func drain() {
        while true {
            lock.lock()
            if closed { lock.unlock(); return }
            let next = mpv_wait_event(handle, 0)
            lock.unlock()
            // The event stays valid until the next mpv_wait_event, which only runs here.
            guard let event = next?.pointee, event.event_id != MPV_EVENT_NONE else { return }
            process(event)
        }
    }

    private func process(_ event: mpv_event) {
        switch event.event_id {
        case MPV_EVENT_FILE_LOADED:
            onEvent(.fileLoaded)
        case MPV_EVENT_PLAYBACK_RESTART:
            onEvent(.playbackRestart)
        case MPV_EVENT_END_FILE:
            guard let data = event.data else { return }
            let end = data.assumingMemoryBound(to: mpv_event_end_file.self).pointee
            if end.reason == MPV_END_FILE_REASON_ERROR {
                let message = mpv_error_string(end.error).map { String(cString: $0) } ?? "unknown error"
                onEvent(.failed(message))
            }
        case MPV_EVENT_PROPERTY_CHANGE:
            guard let data = event.data, let property = Property(rawValue: event.reply_userdata) else { return }
            let change = data.assumingMemoryBound(to: mpv_event_property.self).pointee
            let value: UnsafeMutableRawPointer? = change.format == MPV_FORMAT_NONE ? nil : change.data
            switch property {
            case .duration:
                if let value { onEvent(.duration(value.assumingMemoryBound(to: Double.self).pointee)) }
            case .pause:
                onEvent(.paused(value.map { $0.assumingMemoryBound(to: Int32.self).pointee != 0 } ?? false))
            case .pausedForCache:
                onEvent(.buffering(value.map { $0.assumingMemoryBound(to: Int32.self).pointee != 0 } ?? false))
            case .eofReached:
                onEvent(.endReached(value.map { $0.assumingMemoryBound(to: Int32.self).pointee != 0 } ?? false))
            case .subText:
                var text: String?
                if let value, let pointer = value.assumingMemoryBound(to: UnsafePointer<CChar>?.self).pointee {
                    let line = String(cString: pointer).trimmingCharacters(in: .whitespacesAndNewlines)
                    text = line.isEmpty ? nil : line
                }
                onEvent(.subtitleText(text))
            case .trackCount:
                onEvent(.tracksChanged)
            case .width, .height:
                let number = value.map { $0.assumingMemoryBound(to: Int64.self).pointee } ?? 0
                if property == .width { width = number } else { height = number }
                if width > 0, height > 0 { onEvent(.videoSize(CGSize(width: Double(width), height: Double(height)))) }
            }
        default:
            break
        }
    }
}
