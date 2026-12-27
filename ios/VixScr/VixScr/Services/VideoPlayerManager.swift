import AVFoundation
import AVKit
import MediaPlayer
import Observation
import UIKit
import Speech
import Translation

/// Manages native video playback with AVPlayer, tracking progress,
/// handling resume positions, and providing playback controls.
@MainActor
@Observable
final class VideoPlayerManager {
    private(set) var player: AVPlayer?
    private(set) var currentURL: URL?

    // MARK: mpv (Torrentio files AVPlayer can't open)
    //
    // Torrentio files are mostly MKV with Dolby or DTS audio. AVPlayer can't
    // open them, so they play through libmpv instead (`loadWithMPV`), the
    // way Nuvio does: straight from Real-Debrid, with range requests, so
    // resuming and seeking are quick. `player` stays nil meanwhile.
    @ObservationIgnored private var mpv: MPVEngine?
    /// The surface mpv draws into, while mpv plays.
    private(set) var mpvView: MPVVideoView?
    /// Subtitle tracks inside the file mpv is playing (text ones only).
    private(set) var mpvSubtitleTracks: [MPVTrack] = []
    /// mpv is waiting for the network.
    private(set) var mpvBuffering = false
    /// Display size of mpv's video, for the zoom.
    private(set) var mpvVideoSize: CGSize = .zero
    @ObservationIgnored private var mpvGeneration = 0
    @ObservationIgnored private var mpvTickTask: Task<Void, Never>?
    @ObservationIgnored private var mpvEnded = false

    /// A file plays through mpv rather than AVPlayer.
    var usesMPV: Bool { mpv != nil }
    /// Something is loaded in either engine (the web player doesn't count).
    var hasPlayback: Bool { player != nil || mpv != nil }
    /// Fullscreen player is up. Kept here (not in the view) so it survives
    /// switching episodes; cleared when the player sheet closes.
    var wantsFullscreen = false
    /// The player sheet or mini player owns the video: the inline player
    /// going away (sheet dismissed into the mini player) must not pause it.
    @ObservationIgnored var keepsPlayingWhenHidden = false
    
    // Playback state
    private(set) var isPlaying = false
    private(set) var currentTime: Double = 0
    private(set) var duration: Double = 0
    private(set) var isLoading = false
    private(set) var error: String?
    
    // Progress tracking
    private var timeObserver: Any?
    private var statusObservation: NSKeyValueObservation?
    private var durationObservation: NSKeyValueObservation?
    private var itemStatusObservation: NSKeyValueObservation?
    private var endObserver: NSObjectProtocol?
    private var rateObservation: NSKeyValueObservation?
    /// The stream is playing through the resume cache (see `ResumeCacheService`).
    private var cacheSession: HLSCacheSession?
    /// What to play when the cache can't: the stream itself, the way it was asked for.
    private struct DirectLoad {
        let url: URL
        let requestHeaders: [String: String]
        let httpCookies: [HTTPCookie]
        let progressId: String?
        let mediaTitle: String?
        let subtitle: String?
        let artworkURL: URL?
    }
    private var directLoad: DirectLoad?
    /// AirPlay: the other device can't reach this phone's local server, so a cached stream is played directly there.
    @ObservationIgnored private var externalObservation: NSKeyValueObservation?
    /// A file playing through the resume cache (mpv, the phone's converter, or AVPlayer on a server's file): its session.
    /// `origin`: the file's own address (the player is given a local one), for what reads the file itself.
    @ObservationIgnored private var fileCache: (id: String, key: String, saved: Bool, waiting: Bool, origin: URL?)?
    @ObservationIgnored private var lastFileNote = Date.distantPast
    @ObservationIgnored private var lastFileCheckpoint = Date.distantPast
    /// The resume cache's slow-connection warning, sliding down from the top like the 2× badge. Nil when there's none.
    private(set) var resumeWarning: String?
    @ObservationIgnored private var warningTask: Task<Void, Never>?
    /// Plays the stream directly if the cached path doesn't start (see `watchCacheStart`).
    private var cacheWatchTask: Task<Void, Never>?
    /// Streams made on this phone only: writes waiting and playing to the Player log, to time the start.
    private var controlObservation: NSKeyValueObservation?
    private var progressId: String?
    private var pendingResumePosition: Double = 0
    private var lastSavedSecond = -1
    private var lastNowPlayingSecond = -1
    private var nowPlayingTitle = "Vela"
    private var nowPlayingSubtitle: String?
    private var nowPlayingArtwork: UIImage?
    private var nowPlayingArtworkURL: URL?
    @ObservationIgnored private var artworkTask: Task<Void, Never>?
    @ObservationIgnored private var remoteCommandTargets: [(MPRemoteCommand, Any)] = []
    var onProgressUpdate: (@MainActor (Double, Double) -> Void)? // (position, duration)

    private(set) var subtitleOptions: [AVMediaSelectionOption] = []
    private(set) var selectedSubtitleIndex: Int?

    // Side-loaded WebVTT tracks (anime soft subs). Rendered by
    // `CaptionOverlay` because AVPlayer can't attach them to an HLS item.
    private(set) var externalSubtitles: [ExternalSubtitle] = []
    private(set) var selectedExternalSubtitleIndex: Int?
    private(set) var currentCaption: String?
    private(set) var generatedCaptionLocale: String?
    private(set) var translateGeneratedCaptions = false
    private(set) var generatedCaptionError: String?
    /// Live progress/diagnostic line for generated captions ("Audio received…",
    /// recognizer errors). Empty or nil once captions are flowing.
    private(set) var generatedCaptionStatus: String?
    /// How far ahead generated captions are ready, once a second (shown
    /// when Settings › Playback › Caption Diagnostics is on).
    private(set) var captionDiagnostics: String?
    private enum CaptionPreference: Codable, Equatable { case off, external(String), embedded(String), generated(String) }
    private static let captionPreferenceKey = "vela_caption_preference"
    @ObservationIgnored private var captionPreference: CaptionPreference?
    @ObservationIgnored private var externalCues: [SubtitleCue] = []
    @ObservationIgnored private var subtitleTask: Task<Void, Never>?
    // MARK: Caption timing for third-party subtitles (SubtitleSync)
    /// Where caption timing hears the playing file. Set by the view model for Torrentio files in the Apple player
    /// after `load`, which clears it; nothing is lined up without it (other servers' sound would be a second
    /// download, and mpv's sound can't be read).
    @ObservationIgnored var subtitleSyncSource: SubtitleSync.Source?
    /// What caption timing has done for the selected third-party track (nil for other captions).
    private(set) var captionSync: SubtitleSync.Status?
    /// While caption timing listens: about how many seconds until it's done (nil when it can't tell, say while paused
    /// with the minutes it needs still to be played). Updated every couple of seconds.
    private(set) var captionSyncETA: Double?
    /// The name of the track caption timing is working on, for the notice at the top of the player.
    private(set) var captionSyncName: String?
    @ObservationIgnored private var subtitleSync: SubtitleSync?
    /// The selected third-party track's lines as downloaded (`externalCues` holds them moved).
    @ObservationIgnored private var externalCuesAsDownloaded: [SubtitleCue] = []
    @ObservationIgnored private var subtitleSyncTask: Task<Void, Never>?
    @ObservationIgnored private var syncFeedListener: UUID?
    @ObservationIgnored private var autoCaptionEngine: AutoCaptionEngine?
    @ObservationIgnored private var restoreGeneratedOnForeground = false
    @ObservationIgnored private var generatedToRestore: (locale: String, translated: Bool)?
    @ObservationIgnored private var lifecycleObservers: [NSObjectProtocol] = []

    /// Vela decodes the stream's sound itself (HLS streams), so this works on
    /// every iOS version it runs on. Files mpv plays aren't HLS.
    var canGenerateCaptions: Bool { mpv == nil }
    /// Shown in the captions menu when generated captions can't be offered.
    var generatedCaptionsUnavailableReason: String? {
        guard mpv != nil else { return nil }
        if RemuxService.enabled {
            // Apple's player is on, yet this file is in mpv: it's a kind of file Apple's player doesn't take, or it
            // couldn't start it.
            return "This source plays in the built-in player, which can’t make auto-generated captions."
        }
        return "Auto-generated captions need Apple’s player. Turn it on in Settings, or choose other captions."
    }
    /// The menu stays available whenever this device can play a native item:
    /// auto-generated captions are relevant even when the stream ships no
    /// subtitle tracks of its own.
    var hasAnySubtitles: Bool {
        hasPlayback || canGenerateCaptions || !subtitleOptions.isEmpty || !externalSubtitles.isEmpty
    }

    /// Names of the subtitle tracks inside the stream or file, for the
    /// captions menus (AVPlayer's options, or mpv's tracks).
    var embeddedSubtitleNames: [String] {
        mpv != nil ? mpvSubtitleTracks.map { Self.trackName($0) } : subtitleOptions.map(\.displayName)
    }

    /// Whether embedded track `index` is English (for the captions toggle).
    func embeddedSubtitleIsEnglish(at index: Int) -> Bool {
        if mpv != nil {
            guard mpvSubtitleTracks.indices.contains(index) else { return false }
            let track = mpvSubtitleTracks[index]
            return ["en", "eng"].contains(track.lang.lowercased()) || track.title.lowercased().contains("english")
        }
        guard subtitleOptions.indices.contains(index) else { return false }
        let option = subtitleOptions[index]
        if let tag = option.extendedLanguageTag?.lowercased(), tag == "en" || tag.hasPrefix("en-") { return true }
        if option.locale?.language.languageCode?.identifier.lowercased() == "en" { return true }
        return option.displayName.lowercased().contains("english")
    }

    /// "English (SDH)", "Spanish (Forced)", "Commentary"…
    private static func trackName(_ track: MPVTrack) -> String {
        let code = track.lang.lowercased()
        let language = code.isEmpty || code == "und" ? nil
            : Locale.current.localizedString(forLanguageCode: code) ?? track.lang.uppercased()
        let title = track.title.trimmingCharacters(in: .whitespacesAndNewlines)
        var notes: [String] = []
        if track.isForced { notes.append("Forced") }
        if !title.isEmpty, title.lowercased() != language?.lowercased(), title.count <= 40 { notes.append(title) }
        let base = language ?? (title.isEmpty ? "Track \(track.id)" : title)
        let extra = notes.filter { $0 != base }
        return extra.isEmpty ? base : "\(base) (\(extra.joined(separator: ", ")))"
    }
    /// HLS audio tracks usually identify their spoken language. When a host
    /// omits it, the menu offers both languages instead of guessing.
    var spokenAudioLanguage: String? {
        guard let item = player?.currentItem,
              let group = item.asset.mediaSelectionGroup(forMediaCharacteristic: .audible),
              let selected = item.currentMediaSelection.selectedMediaOption(in: group),
              let code = selected.locale?.language.languageCode?.identifier.lowercased() else { return nil }
        if code == "ja" { return "ja" }
        if code == "en" { return "en" }
        return nil
    }
    
    init() {
        if let saved = UserDefaults.standard.data(forKey: Self.captionPreferenceKey) {
            captionPreference = try? JSONDecoder().decode(CaptionPreference.self, from: saved)
        }
        setupAudioSession()
        observeAppLifecycle()
        startWakeLock()
    }

    // MARK: - Keeping the screen on

    /// Whether this manager has asked iOS not to dim the screen.
    @ObservationIgnored private var holdsWakeLock = false
    @ObservationIgnored private var wakeLockTask: Task<Void, Never>?

    /// iOS keeps the screen on by itself for video it draws (AVPlayer's own
    /// layer). mpv draws into a Metal layer, so iOS sees no video playing and
    /// dims the screen after the Auto-Lock time. Checked every couple of
    /// seconds, which is far inside the shortest Auto-Lock time (30 s).
    private func startWakeLock() {
        wakeLockTask = Task { @MainActor [weak self] in
            while !Task.isCancelled {
                guard let self else { return }
                self.updateWakeLock()
                try? await Task.sleep(nanoseconds: 2_000_000_000)
            }
        }
    }

    /// On while a video plays with the app in front. A paused video, a failed one and a closed player let the
    /// screen dim as usual. Only touches the setting when it changes, so nothing else's request is overridden.
    private func updateWakeLock() {
        let keepAwake = hasPlayback && isPlaying && error == nil && UIApplication.shared.applicationState == .active
        guard keepAwake != holdsWakeLock else { return }
        holdsWakeLock = keepAwake
        UIApplication.shared.isIdleTimerDisabled = keepAwake
    }

    private func rememberCaption(_ choice: CaptionPreference) {
        captionPreference = choice
        if let data = try? JSONEncoder().encode(choice) {
            UserDefaults.standard.set(data, forKey: Self.captionPreferenceKey)
        }
    }

    /// Leaving the app stops playback outright. Keeping the audio session and
    /// Now Playing info alive made iOS shrink the app into the Dynamic Island
    /// (and Lock Screen player) instead of simply closing it.
    private func observeAppLifecycle() {
        let center = NotificationCenter.default
        lifecycleObservers.append(center.addObserver(
            forName: UIApplication.didEnterBackgroundNotification, object: nil, queue: .main
        ) { [weak self] _ in
            MainActor.assumeIsolated { self?.handleEnterBackground() }
        })
        lifecycleObservers.append(center.addObserver(
            forName: UIApplication.willEnterForegroundNotification, object: nil, queue: .main
        ) { [weak self] _ in
            MainActor.assumeIsolated { self?.handleEnterForeground() }
        })
    }

    private func handleEnterBackground() {
        // The app may be closed from here without another chance to save: keep where the viewer is.
        if let session = cacheSession, livePosition > 1 { session.checkpoint(position: livePosition, force: true) }
        if let file = fileCache, livePosition > 1 {
            noteFileCache(livePosition, force: true)
            FileCacheService.shared.checkpoint(file.id, position: livePosition)
        }
        // Picture in Picture the user started keeps playing; anything else stops.
        if pipController?.isPictureInPictureActive == true { return }
        // Pause only this device; in a watch party, leaving the app must not
        // pause everyone (we re-sync on return).
        rawPause()
        playWatchTask?.cancel()
        backgroundedAt = Date()
        // mpv draws with Metal, which isn't allowed in the background.
        mpv?.setVideoEnabled(false)
        // Transcription cannot keep running for a paused item, and leaving it
        // attached holds the audio output. Restart from the saved choice when
        // the viewer comes back.
        if let locale = generatedCaptionLocale {
            restoreGeneratedOnForeground = true
            // What was actually running, which may be a title's default
            // rather than the remembered app-wide choice.
            generatedToRestore = (locale, translateGeneratedCaptions)
            stopGeneratedCaptions()
        }
        saveProgress()
        if !RemoteNowPlaying.shared.isActive { MPNowPlayingInfoCenter.default().nowPlayingInfo = nil }
        removeRemoteCommands()
        // Remote playback may keep the session alive for lock screen controls.
        if !RemoteNowPlaying.shared.isActive {
            try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
        }
    }

    private func handleEnterForeground() {
        try? AVAudioSession.sharedInstance().setActive(true)
        // Away for a while: the connection to the file is probably dead, so the next play opens it again.
        if let left = backgroundedAt {
            backgroundedAt = nil
            if onReloadRequested != nil, Date().timeIntervalSince(left) > Self.staleAfter { streamMayBeStale = true }
        }
        // iOS can take the local server away while the app is in the background.
        if onReloadRequested != nil, currentURL?.host == "127.0.0.1" {
            Task { @MainActor [weak self] in
                guard await !LocalHLSServer.shared.isAnswering(), let self, self.onReloadRequested != nil else { return }
                RemuxLog.shared.add("the local server was gone after the app was away")
                self.streamMayBeStale = true
            }
        }
        mpv?.setVideoEnabled(true)
        // The frame mpv was showing is stale after the screen was off or the app was away; draw it again.
        mpv?.redraw(after: 0.3)
        guard restoreGeneratedOnForeground else { return }
        restoreGeneratedOnForeground = false
        // Keep the viewer's chosen caption source across app switches.
        if let restore = generatedToRestore, let item = player?.currentItem {
            generatedToRestore = nil
            Task { [weak self] in
                guard let self, self.player?.currentItem === item else { return }
                await self.selectGeneratedCaptions(locale: restore.locale,
                                                   translated: restore.translated, remember: false)
            }
        }
    }

    // MARK: - Picture in Picture

    private weak var pipController: AVPictureInPictureController?

    func attach(pictureInPicture controller: AVPictureInPictureController) {
        pipController = controller
    }

    func startPictureInPicture() {
        guard let pipController else { return }
        setupAudioSession()
        if pipController.isPictureInPictureActive {
            pipController.stopPictureInPicture()
        } else if pipController.isPictureInPicturePossible {
            pipController.startPictureInPicture()
        } else {
            // Not ready yet (layer still attaching); try once more shortly.
            Task { @MainActor [weak self] in
                try? await Task.sleep(nanoseconds: 400_000_000)
                self?.pipController?.startPictureInPicture()
            }
        }
    }

    // MARK: - External subtitles

    func setExternalSubtitles(_ tracks: [ExternalSubtitle], autoSelect: Bool) {
        externalSubtitles = tracks
        selectedExternalSubtitleIndex = nil
        stopSubtitleSync()
        externalCues = []
        currentCaption = nil
        subtitleTask?.cancel()
        if case .external(let label) = captionPreference,
           let index = tracks.firstIndex(where: { $0.label == label }) {
            selectExternalSubtitle(at: index, remember: false)
        } else if captionPreference == nil, autoSelect, !tracks.isEmpty {
            let english = tracks.firstIndex { $0.label.lowercased().contains("english") } ?? 0
            selectExternalSubtitle(at: english, remember: false)
        }
    }

    func selectExternalSubtitle(at index: Int?, remember: Bool = true) {
        if index != nil { stopGeneratedCaptions() }
        subtitleTask?.cancel()
        stopSubtitleSync()
        externalCues = []
        currentCaption = nil
        guard let index, externalSubtitles.indices.contains(index) else {
            selectedExternalSubtitleIndex = nil
            if remember { rememberCaption(.off) }
            return
        }
        // Only one caption source at a time.
        if selectedSubtitleIndex != nil { selectSubtitle(at: nil, remember: false) }
        selectedExternalSubtitleIndex = index
        let track = externalSubtitles[index]
        if remember { rememberCaption(.external(track.label)) }
        subtitleTask = Task { [weak self] in
            let text: String
            if track.url.scheme == SubDL.scheme {
                // SubDL: a zip (or one file of a season pack), unpacked here.
                guard let downloaded = try? await SubDL.text(for: track.url), !Task.isCancelled else { return }
                text = downloaded
            } else {
                var request = URLRequest(url: track.url)
                request.setValue(StreamURLExtractor.userAgent, forHTTPHeaderField: "User-Agent")
                if !track.referer.isEmpty { request.setValue(track.referer, forHTTPHeaderField: "Referer") }
                guard let (data, _) = try? await URLSession.shared.data(for: request), !Task.isCancelled else { return }
                text = String(decoding: data, as: UTF8.self)
            }
            let cues = WebVTT.parse(text)
            guard let self, self.selectedExternalSubtitleIndex == index else { return }
            self.externalCues = cues
            self.updateCaption(at: self.currentTime)
            if track.thirdParty { self.startSubtitleSync(cues: cues, name: track.label) }

            // A track read out of the file as it's repackaged (served from this phone) keeps growing: ask again.
            guard track.url.host == "127.0.0.1" else { return }
            while !Task.isCancelled {
                try? await Task.sleep(nanoseconds: 3_000_000_000)
                var refresh = URLRequest(url: track.url)
                refresh.cachePolicy = .reloadIgnoringLocalCacheData
                guard !Task.isCancelled, let (data, _) = try? await URLSession.shared.data(for: refresh),
                      self.selectedExternalSubtitleIndex == index else { return }
                let fresh = WebVTT.parse(String(decoding: data, as: UTF8.self))
                if fresh.count != self.externalCues.count {
                    self.externalCues = fresh
                    self.updateCaption(at: self.currentTime)
                }
            }
        }
    }

    /// Lines a third-party track up with the playing Torrentio file as it plays (see `SubtitleSync`).
    private func startSubtitleSync(cues: [SubtitleCue], name: String) {
        stopSubtitleSync()
        guard let source = subtitleSyncSource, mpv == nil, cues.count >= 5, sharedAudioFeed() != nil else { return }
        externalCuesAsDownloaded = cues
        let fps = source.fps
        let sync = SubtitleSync(cues: cues, name: name, videoFps: { fps }, ownLines: source.ownLines) { [weak self] anchors, status in
            guard let self, self.subtitleSync != nil else { return }
            self.externalCues = SubtitleSync.retimed(self.externalCuesAsDownloaded, by: anchors)
            self.captionSync = status
            self.updateCaption(at: self.currentTime)
        }
        subtitleSync = sync
        captionSync = .listening
        captionSyncName = name
        subtitleSyncTask = Task { @MainActor [weak self] in
            while !Task.isCancelled {
                guard let self, let sync = self.subtitleSync else { return }
                sync.tick(playhead: self.currentTime, duration: self.duration)
                self.updateSyncFeed(sync)
                self.updateSyncReach(sync, source: source)
                if sync.isFinished {
                    // Everything planned was heard: stop listening (the lines keep their timing).
                    self.updateSyncFeed(nil)
                    self.updateSyncReach(nil, source: source)
                    return
                }
                try? await Task.sleep(nanoseconds: 2_000_000_000)
            }
        }
    }

    /// While caption timing still has minutes to hear, the sound reader reads up to the end of them rather than only
    /// 45 s ahead, as far as the converter can hold what it reads (`SubtitleSync.Source.holdAhead`). It is the same
    /// sound the player is about to play, read earlier and kept until it gets there, so nothing more is downloaded in
    /// all, and the timing is found in seconds instead of after a minute or more of watching. Also works out the ETA.
    private func updateSyncReach(_ sync: SubtitleSync?, source: SubtitleSync.Source) {
        guard let sync, let until = sync.listeningUntil, let feed = audioFeed else {
            audioFeed?.reachUntil = nil
            captionSyncETA = nil
            return
        }
        let now = currentTime
        let base = now + feed.lookahead
        let hold = source.holdAhead?() ?? 0
        let reach = min(until + 1, max(base, now + hold))
        feed.reachUntil = reach > base ? reach : nil
        // What's left to decode, at the rate it's been decoding (at least as fast as playback), and, past what may be
        // read early, the playback still to come before it can be.
        let decoded = max(now, feed.decodedUntil ?? now)
        let rate = max(1, feed.decodeRate ?? 4)
        let reachable = min(until, max(base, reach))
        let waitForPlayback = max(0, until - reachable)
        if waitForPlayback > 0, !isPlaying {
            captionSyncETA = nil
        } else {
            captionSyncETA = max(0, reachable - decoded) / rate + waitForPlayback + 2
        }
    }

    /// The Apple player's sound reader runs only while a planned stretch is still to be heard.
    private func updateSyncFeed(_ sync: SubtitleSync?) {
        let wanted = sync?.needsSound == true
        if wanted, syncFeedListener == nil, let feed = sharedAudioFeed() {
            let levels = sync!.levels
            syncFeedListener = feed.listen { chunk in levels.add(samples: chunk.samples, rate: chunk.rate, start: chunk.start) }
        } else if !wanted, let id = syncFeedListener {
            audioFeed?.stopListening(id)
            syncFeedListener = nil
        }
    }

    private func stopSubtitleSync() {
        subtitleSyncTask?.cancel()
        subtitleSyncTask = nil
        subtitleSync?.stop()
        subtitleSync = nil
        if let id = syncFeedListener { audioFeed?.stopListening(id) }
        syncFeedListener = nil
        audioFeed?.reachUntil = nil
        externalCuesAsDownloaded = []
        captionSync = nil
        captionSyncETA = nil
        captionSyncName = nil
    }

    // Stream (embedded) subtitles. AVPlayerLayer would draw them inside the
    // picture, so they'd scale and move with the zoom; Vela reads them and
    // draws them itself, pinned to the bottom of the screen.
    @ObservationIgnored private var legibleOutput: AVPlayerItemLegibleOutput?
    @ObservationIgnored private var legibleRelay: LegibleRelay?
    @ObservationIgnored private var embeddedCaption: String?

    /// Stream captions with the item time each belongs to, kept while a
    /// caption offset is set: AVFoundation pushes them at their own time,
    /// so showing them earlier or later means replaying this list.
    @ObservationIgnored private var embeddedEvents: [(time: Double, text: String?)] = []

    private func attachLegibleOutput(to item: AVPlayerItem) {
        let relay = LegibleRelay { [weak self] text, itemTime in
            guard let self else { return }
            self.embeddedCaption = text
            if self.captionOffset != 0, itemTime.isFinite { self.recordEmbeddedEvent(text, at: itemTime) }
            self.updateCaption(at: self.currentTime)
        }
        let output = AVPlayerItemLegibleOutput()
        output.suppressesPlayerRendering = true
        output.setDelegate(relay, queue: .main)
        item.add(output)
        legibleOutput = output
        legibleRelay = relay
        embeddedCaption = nil
        embeddedEvents = []
        applyLegibleAdvance()
    }

    private func detachLegibleOutput() {
        if let output = legibleOutput { player?.currentItem?.remove(output) }
        legibleOutput?.setDelegate(nil, queue: nil)
        legibleOutput = nil
        legibleRelay = nil
        embeddedCaption = nil
        embeddedEvents = []
    }

    private func recordEmbeddedEvent(_ text: String?, at time: Double) {
        // Usually in order; after a seek AVFoundation starts over elsewhere.
        var index = embeddedEvents.count
        while index > 0, embeddedEvents[index - 1].time > time { index -= 1 }
        if index > 0, abs(embeddedEvents[index - 1].time - time) < 0.01 {
            embeddedEvents[index - 1] = (time, text)
        } else {
            embeddedEvents.insert((time, text), at: index)
        }
        if embeddedEvents.count > 3_000 { embeddedEvents.removeFirst(embeddedEvents.count - 3_000) }
    }

    /// Earlier captions need AVFoundation to hand them over early.
    private func applyLegibleAdvance() {
        legibleOutput?.advanceIntervalForDelegateInvocation = captionOffset < 0 ? -captionOffset + 1 : 0
    }

    // MARK: - Caption timing

    /// Seconds captions are moved by for the current title; positive shows
    /// them later. Set from the title's settings.
    private(set) var captionOffset: Double = 0

    func setCaptionOffset(_ offset: Double) {
        let clamped = min(max(offset, CaptionTiming.range.lowerBound), CaptionTiming.range.upperBound)
        guard clamped != captionOffset else { return }
        captionOffset = clamped
        if clamped == 0 { embeddedEvents = [] }
        mpv?.setSubtitleDelay(clamped)
        applyLegibleAdvance()
        updateCaption(at: currentTime)
    }

    private func updateCaption(at time: Double) {
        // Cues are looked up on the caption's own clock.
        let cueTime = time - captionOffset
        if generatedCaptionLocale == nil, selectedSubtitleIndex != nil {
            var text = embeddedCaption
            // mpv applies the offset itself (sub-delay).
            if captionOffset != 0, mpv == nil {
                // The last stream caption at or before the shifted time. One
                // older than 12 s is stale (a gap AVFoundation never filled).
                if let event = embeddedEvents.last(where: { $0.time <= cueTime }), cueTime - event.time < 12 {
                    text = event.text
                } else {
                    text = nil
                }
            }
            if text != currentCaption { currentCaption = text }
            return
        }
        let cues = generatedCaptionLocale == nil ? externalCues :
            (translateGeneratedCaptions ? translatedCues : generatedCues)
        guard !cues.isEmpty else {
            if currentCaption != nil { currentCaption = nil }
            return
        }
        // Binary search for the last cue starting at or before `cueTime`.
        var low = 0, high = cues.count - 1, found = -1
        while low <= high {
            let mid = (low + high) / 2
            if cues[mid].start <= cueTime { found = mid; low = mid + 1 } else { high = mid - 1 }
        }
        var lines: [String] = []
        if found >= 0, generatedCaptionLocale != nil {
            // Generated captions: only the line being spoken now.
            if cues[found].end > cueTime { lines = [cues[found].text] }
        } else if found >= 0 {
            var i = found
            // Overlapping cues (signs + dialogue) render together.
            while i >= 0, i >= found - 4 {
                let cue = cues[i]
                if cue.start <= cueTime, cue.end > cueTime { lines.insert(cue.text, at: 0) }
                i -= 1
            }
        }
        let text = lines.isEmpty ? nil : lines.joined(separator: "\n")
        if text != currentCaption { currentCaption = text }
    }
    
    // MARK: - Playback Control

    /// An asset that sends the headers and cookies a resolved stream needs.
    /// Shared with the segment recorder so it opens streams the same way.
    static func asset(url: URL, requestHeaders: [String: String], httpCookies: [HTTPCookie]) -> AVURLAsset {
        var options: [String: Any] = [
            AVURLAssetHTTPUserAgentKey: requestHeaders["User-Agent"] ?? StreamURLExtractor.userAgent
        ]
        if !httpCookies.isEmpty { options[AVURLAssetHTTPCookiesKey] = httpCookies }
        // Anime CDNs (MegaPlay, VidTube) refuse playlists and segments without
        // a matching Referer. AVFoundation has no public key for arbitrary
        // headers; this long-standing private key is what every iOS player uses.
        let extraHeaders = requestHeaders.filter { $0.key != "User-Agent" }
        if !extraHeaders.isEmpty { options["AVURLAssetHTTPHeaderFieldsKey"] = extraHeaders }
        return AVURLAsset(url: url, options: options)
    }
    
    /// `timelineBase`: set for streams made on this phone (see `RemuxSession`), whose sound clock is known.
    /// `soundURL`: where the sound reader reads instead of `url` (the sound-only stream of an HEVC file made on this phone).
    /// `sourceID`: which source this is, the same on every resolve (see `ResumeCacheManifest.source`): a saved copy of
    /// another source isn't handed over, and isn't reused.
    func load(url: URL, requestHeaders: [String: String] = [:], httpCookies: [HTTPCookie] = [], startPosition: Double = 0, progressId: String? = nil, mediaTitle: String? = nil, subtitle: String? = nil, artworkURL: URL? = nil, timelineBase: UInt64? = nil, soundURL: URL? = nil, useResumeCache: Bool = true, sourceID: String? = nil) {
        // The episode is already playing from its saved copy and this is its real stream turning up: hand it over
        // without restarting the picture. (Not another source's stream: its segments would differ from the saved ones.)
        if useResumeCache, let session = cacheSession, session.isInstant, !session.hasOrigin, session.failureReason == nil,
           progressId != nil, progressId == session.key, player != nil, error == nil, ResumeCacheService.looksLikeHLS(url),
           sourceID == nil || session.savedSource == nil || session.savedSource == sourceID {
            session.attachOrigin(url: url, headers: requestHeaders, cookies: httpCookies, source: sourceID)
            directLoad = DirectLoad(url: url, requestHeaders: requestHeaders, httpCookies: httpCookies, progressId: progressId,
                                    mediaTitle: mediaTitle, subtitle: subtitle, artworkURL: artworkURL)
            return
        }
        // The same for a server's file (not HLS) whose saved bytes are playing.
        if useResumeCache, let file = fileCache, file.saved, file.waiting, progressId == file.key, player != nil, error == nil,
           !ResumeCacheService.looksLikeHLS(url), url.host != "127.0.0.1" {
            FileCacheService.shared.attach(file.id, url: url, headers: requestHeaders)
            fileCache?.waiting = false
            fileCache?.origin = url
            directLoad = DirectLoad(url: url, requestHeaders: requestHeaders, httpCookies: httpCookies, progressId: progressId,
                                    mediaTitle: mediaTitle, subtitle: subtitle, artworkURL: artworkURL)
            return
        }
        cleanup()
        streamTimelineBase = timelineBase
        
        self.currentURL = url
        self.progressId = progressId
        self.pendingResumePosition = max(0, startPosition)
        self.lastSavedSecond = -1
        self.lastNowPlayingSecond = -1
        setNowPlayingMetadata(title: mediaTitle, subtitle: subtitle, artworkURL: artworkURL)
        if let progressId, let mediaTitle { ResumeCacheStore.shared.describe(key: progressId, title: mediaTitle, art: artworkURL) }
        self.isLoading = true
        self.error = nil
        
        // Through the quick resume: the player talks to the local server, which keeps what it fetches.
        var startedFile: (id: String, url: URL)?
        var playURL = url
        var assetHeaders = requestHeaders
        var assetCookies = httpCookies
        if useResumeCache, let progressId,
           let session = ResumeCacheService.shared.begin(key: progressId, origin: url, headers: requestHeaders, cookies: httpCookies,
                                                         position: startPosition, source: sourceID),
           let local = session.entryURL {
            cacheSession = session
            directLoad = DirectLoad(url: url, requestHeaders: requestHeaders, httpCookies: httpCookies, progressId: progressId,
                                    mediaTitle: mediaTitle, subtitle: subtitle, artworkURL: artworkURL)
            playURL = local
            assetHeaders = [:]
            assetCookies = []
            RemuxLog.shared.add("quick resume: keeping \(progressId) as it plays")
        } else if useResumeCache, let progressId, timelineBase == nil, httpCookies.isEmpty, !ResumeCacheService.looksLikeHLS(url),
                  let started = FileCacheService.shared.beginNow(key: progressId, url: url, headers: requestHeaders, position: startPosition,
                                                                 release: "", player: "direct") {
            // A server's file played as it is: read through the resume cache too, by byte range.
            startedFile = started
            directLoad = DirectLoad(url: url, requestHeaders: requestHeaders, httpCookies: httpCookies, progressId: progressId,
                                    mediaTitle: mediaTitle, subtitle: subtitle, artworkURL: artworkURL)
            playURL = started.url
            assetHeaders = [:]
            assetCookies = []
            RemuxLog.shared.add("quick resume: keeping \(progressId) as it plays (a file)")
        }
        let asset = Self.asset(url: playURL, requestHeaders: assetHeaders, httpCookies: assetCookies)
        let item = AVPlayerItem(asset: asset)
        // Nothing is downloaded until captions or detection ask for sound.
        let soundSource = soundURL ?? url
        streamSource = (soundSource, requestHeaders, httpCookies)
        streamReader = HLSStreamReader(url: soundSource, requestHeaders: requestHeaders, cookies: httpCookies,
                                       audioLanguage: titleAudioLanguage, timelineBase: timelineBase)
        attachLegibleOutput(to: item)
        // The item can fail while the player itself stays "ready", which showed as 0:00 and nothing playing.
        let isLocalStream = playURL.host == "127.0.0.1"
        itemStatusObservation = item.observe(\.status, options: [.new]) { [weak self] item, _ in
            if isLocalStream, item.status == .readyToPlay { RemuxLog.shared.add("Apple player: item ready") }
            guard item.status == .failed else { return }
            Task { @MainActor [weak self] in
                guard let self, self.player?.currentItem === item else { return }
                if self.fallBackFromCache("the player couldn’t play it") { return }
                self.isLoading = false
                self.error = item.error?.localizedDescription ?? "Failed to load video"
                self.logLocalStreamFailure(item: item, error: item.error)
                if self.currentURL?.host == "127.0.0.1" { self.onLocalStreamFailed?() }
            }
        }
        let player = AVPlayer(playerItem: item)
        self.player = player
        installRemoteCommands()
        publishNowPlayingInfo()
        if let session = cacheSession { watchCacheStart(session, item: item) }
        if directLoad != nil {
            externalObservation = player.observe(\.isExternalPlaybackActive, options: [.initial, .new]) { [weak self] player, _ in
                Task { @MainActor [weak self] in
                    guard let self, self.player === player, player.isExternalPlaybackActive else { return }
                    self.fallBackFromCache("AirPlay needs the stream’s own address")
                }
            }
        }
        if let startedFile, let progressId { useFileCache(id: startedFile.id, key: progressId, saved: false, waiting: false, origin: url) }
        if isLocalStream {
            controlObservation = player.observe(\.timeControlStatus, options: [.initial, .new]) { player, _ in
                let state: String
                switch player.timeControlStatus {
                case .paused: state = "paused"
                case .waitingToPlayAtSpecifiedRate: state = "waiting (\(player.reasonForWaitingToPlay?.rawValue ?? "no reason"))"
                case .playing: state = "playing"
                @unknown default: state = "unknown"
                }
                RemuxLog.shared.add("Apple player: \(state)")
            }
        }

        rateObservation = player.observe(\.rate, options: [.initial, .new]) { [weak self] player, _ in
            Task { @MainActor [weak self] in
                guard let self, self.player === player else { return }
                self.isPlaying = player.rate > 0
                self.publishNowPlayingInfo()
            }
        }
        
        // Observe player status
        statusObservation = player.observe(\.status, options: [.new]) { [weak self] player, _ in
            Task { @MainActor [weak self] in
                guard let self else { return }

                switch player.status {
                case .readyToPlay:
                    self.isLoading = false
                    if let item = player.currentItem {
                        self.updateDuration(from: item)
                        self.observeDuration(for: item)
                        self.updateSubtitleOptions(for: item)
                        self.updateAudioOptions(for: item)
                        if let audio = self.titleConfig?.audioDefault { self.applyTitleAudio(audio) }
                        // A title's default caption wins over the app-wide
                        // remembered one; if this episode has nothing that
                        // matches it, the app-wide choice stays.
                        let handled = self.titleConfig?.captionDefault.map { self.applyTitleCaption($0) } ?? false
                        if !handled, case .generated(let saved) = self.captionPreference {
                            // Japanese (and Japanese → English) are anime-only;
                            // anything else falls back to English auto captions.
                            let locale = saved.hasPrefix("ja") && !self.titleIsAnime ? "en-US" : saved
                            let translated = locale == "ja-JP->en"
                            Task { await self.selectGeneratedCaptions(locale: translated ? "ja-JP" : locale,
                                                                      translated: translated, remember: false) }
                        }
                        self.publishNowPlayingInfo()
                        self.prepareRecordedSegments()
                    }
                    self.setupPeriodicTimeObserver()
                    
                case .failed:
                    self.isLoading = false
                    self.error = player.error?.localizedDescription ?? "Failed to load video"
                    self.logLocalStreamFailure(item: player.currentItem, error: player.error)
                    if self.currentURL?.host == "127.0.0.1" { self.onLocalStreamFailed?() }
                    
                case .unknown:
                    break
                    
                @unknown default:
                    break
                }
            }
        }
    }
    
    // MARK: - mpv playback

    /// Plays `url` through mpv (see `usesMPV`). Same contract as `load`:
    /// starts at `startPosition`, reports progress through `onProgressUpdate`,
    /// and sets `error` if the file can't be played.
    func loadWithMPV(url: URL, startPosition: Double = 0, progressId: String? = nil, mediaTitle: String? = nil,
                     subtitle: String? = nil, artworkURL: URL? = nil) {
        cleanup()
        currentURL = url
        self.progressId = progressId
        lastSavedSecond = -1
        lastNowPlayingSecond = -1
        setNowPlayingMetadata(title: mediaTitle, subtitle: subtitle, artworkURL: artworkURL)
        if let progressId, let mediaTitle { ResumeCacheStore.shared.describe(key: progressId, title: mediaTitle, art: artworkURL) }
        isLoading = true
        error = nil
        setupAudioSession()

        mpvGeneration += 1
        let generation = mpvGeneration
        let view = MPVVideoView()
        let engine = MPVEngine(layer: view.metalLayer) { [weak self] event in
            Task { @MainActor [weak self] in self?.handleMPV(event, generation: generation) }
        }
        guard let engine else {
            isLoading = false
            error = "Vela couldn’t start its video player for this file."
            return
        }
        mpv = engine
        mpvView = view
        view.onDrawableResize = { [weak engine] in engine?.redraw() }
        mpvEnded = false
        if captionOffset != 0 { engine.setSubtitleDelay(captionOffset) }
        let start = max(0, startPosition)
        currentTime = start
        isPlaying = true
        // mpv sets its swapchain up from the surface's size when the file
        // opens, so wait until a player view is showing it.
        view.whenReady { [weak self, weak engine] in
            guard let self, let engine, self.mpv === engine else { return }
            engine.load(url: url, start: start)
        }
        mpvTickTask = Task { @MainActor [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(nanoseconds: 250_000_000)
                guard let self, self.mpvGeneration == generation else { return }
                if let t = self.mpv?.timePosition { self.tick(t) }
            }
        }
    }

    private func handleMPV(_ event: MPVEvent, generation: Int) {
        guard generation == mpvGeneration, mpv != nil else { return }
        switch event {
        case .fileLoaded:
            refreshMPVTracks()
        case .playbackRestart:
            isLoading = false
        case .duration(let seconds):
            guard seconds.isFinite, seconds > 0, seconds != duration else { return }
            durationKnown(seconds)
        case .paused(let paused):
            isPlaying = !paused
        case .buffering(let waiting):
            mpvBuffering = waiting
        case .endReached(let ended):
            if ended, !mpvEnded {
                mpvEnded = true
                handlePlaybackEnd()
            } else if !ended {
                mpvEnded = false
            }
        case .subtitleText(let text):
            embeddedCaption = text
            updateCaption(at: currentTime)
        case .tracksChanged:
            refreshMPVTracks()
        case .videoSize(let size):
            mpvVideoSize = size
        case .failed(let message):
            isLoading = false
            error = "This file couldn’t be played (\(message))."
        }
    }

    /// Text subtitle tracks in the file (picture-based ones like PGS have no
    /// text for Vela to draw), and the viewer's remembered choice.
    private func refreshMPVTracks() {
        guard let mpv else { return }
        let pictureCodecs: Set<String> = ["hdmv_pgs_subtitle", "pgs", "dvd_subtitle", "dvdsub", "dvb_subtitle", "xsub"]
        let subs = mpv.tracks.filter { $0.type == "sub" && !pictureCodecs.contains($0.codec.lowercased()) }
        let selectedID = selectedSubtitleIndex.flatMap { mpvSubtitleTracks.indices.contains($0) ? mpvSubtitleTracks[$0].id : nil }
        guard subs.map(\.id) != mpvSubtitleTracks.map(\.id) else { return }
        mpvSubtitleTracks = subs
        if let selectedID, let index = subs.firstIndex(where: { $0.id == selectedID }) {
            selectedSubtitleIndex = index
            return
        }
        selectedSubtitleIndex = nil
        // The title's own default caption first (Show / Movie Settings), then the app-wide choice.
        if let choice = titleConfig?.captionDefault, applyTitleCaption(choice) { return }
        if case .embedded(let name) = captionPreference,
           let index = subs.firstIndex(where: { Self.trackName($0) == name }) {
            selectSubtitle(at: index, remember: false)
        }
    }

    // MARK: - Watch Together hooks
    //
    // While in a party, the user's play / pause / seek go to the room first
    // (it may refuse, e.g. host-only control); the sync loop then drives the
    // player through the raw* methods below, which bypass the party.

    /// Returns false to block a user action. Set by `PartySession`.
    var partyGate: ((PartyAction) -> Bool)?
    enum PartyAction { case play, pause, seek(Double) }
    /// Called when the current item plays to the end.
    var onEnded: (() -> Void)?

    var isWaiting: Bool { player?.timeControlStatus == .waitingToPlayAtSpecifiedRate || (mpv != nil && mpvBuffering) || isLoading }

    // MARK: - Intro skipping
    //
    // Timestamps come from the stream itself (anime hosts) or a background
    // lookup (SkipDB then TheIntroDB / AniSkip) that starts once the duration is known,
    // so playback never waits for it. Validated against the real duration.

    /// Valid segments for the current item.
    private(set) var skipSegments: [SkipSegment] = []
    /// The intro the playhead is in; drives automatic intro skipping.
    var activeIntro: SkipSegment? { SkipSegments.activeIntro(skipSegments, at: currentTime) }
    var activeSkipSegment: SkipSegment? { SkipSegments.activeSegment(skipSegments, at: currentTime) }
    /// Read on every tick so turning the setting on/off applies immediately.
    @ObservationIgnored var autoSkipEnabled: () -> Bool = { false }
    @ObservationIgnored private var introKey = ""
    @ObservationIgnored private var introRaw: [SkipSegment]?
    @ObservationIgnored private var streamSkipSegments: [SkipSegment] = []
    @ObservationIgnored private var introFetch: (@Sendable (Double) async -> [SkipSegment])?
    @ObservationIgnored private var introFetchStarted = false
    @ObservationIgnored private var introLoadedAt = Date()
    @ObservationIgnored private var introTask: Task<Void, Never>?
    @ObservationIgnored private var autoSkipTracker = AutoSkipTracker()
    @ObservationIgnored private var autoSkipTrackerKey = ""

    // Custom per-show intro times (override found ones). Storage is the
    // app store's, reached through these hooks set by the view models.
    @ObservationIgnored var loadIntroOverride: (String) -> IntroOverride? = { _ in nil }
    /// `tv:<tmdbId>` / `tv:kai:<slug>`; nil for movies (no custom times).
    private(set) var introShowKey: String?
    @ObservationIgnored private var introShowTitle = ""
    private(set) var introOverride: IntroOverride?
    /// The found (not custom) intro for this episode, for the Intro menu.
    private(set) var foundIntro: SkipSegment?

    /// Call right after `load`. `episodeKey` is the progress id; `fetch` is
    /// given the duration (0 if unknown) and must return [] on failure.
    func configureIntroSkip(episodeKey: String, showKey: String? = nil, showTitle: String = "",
                            streamSegments: [SkipSegment],
                            fetch: (@Sendable (Double) async -> [SkipSegment])?) {
        introTask?.cancel()
        introKey = episodeKey
        introLoadedAt = Date()
        introFetchStarted = false
        introFetch = nil
        introRaw = nil
        streamSkipSegments = streamSegments
        skipSegments = []
        foundIntro = nil
        introShowKey = showKey
        introShowTitle = showTitle
        introOverride = showKey.flatMap { loadIntroOverride($0) }
        stopRecordedDetection()
        recordedFound = []
        foundSegmentStarts = [:]
        recordedPreparedFor = ""
        if autoSkipTrackerKey != episodeKey {
            autoSkipTracker = AutoSkipTracker()
            autoSkipTrackerKey = episodeKey
        } else {
            autoSkipTracker.restart()
        }
        introFetch = fetch
        recomputeSegments()
    }

    private func recomputeSegments() {
        let found = SkipSegments.merge(duration: duration, sources: [introRaw ?? [], streamSkipSegments])
        foundIntro = found.first { $0.kind == .intro }
        if titleConfig?.skipSource == .recorded, titleConfig?.segmentsAsFallback == true {
            // Online skips first; a segment fills the gaps, or replaces the
            // online skip in its stretch when it's set to override.
            let online = SkipSegments.valid(SkipSegments.withOverride(found, introOverride), duration: duration)
            let mine = SkipSegments.valid(recordedFound, duration: duration)
            let overriding = mine.filter(\.overridesOnline)
            let keptOnline = online.filter { skip in !overriding.contains { $0.coversSameStretch(as: skip) } }
            let fillers = mine.filter { segment in
                segment.overridesOnline || !keptOnline.contains { $0.coversSameStretch(as: segment) }
            }
            skipSegments = (keptOnline + fillers).sorted { $0.start < $1.start }
        } else if titleConfig?.skipSource == .recorded {
            // The title uses the viewer's own segments instead of found ones.
            skipSegments = SkipSegments.valid(recordedFound, duration: duration)
        } else {
            skipSegments = SkipSegments.valid(SkipSegments.withOverride(found, introOverride), duration: duration)
        }
    }

    func skipIntro() {
        guard let segment = activeSkipSegment else { return }
        seek(to: SkipSegments.skipTarget(segment, in: skipSegments, at: currentTime))
    }

    private func applyIntro(_ raw: [SkipSegment]) {
        introRaw = raw
        recomputeSegments()
        autoSkipTracker.restart()
    }

    private func tickIntro(_ t: Double) {
        // A title using recorded segments never asks the online sources.
        if introRaw == nil, let fetch = introFetch, !introFetchStarted,
           titleConfig?.skipSource != .recorded || titleConfig?.segmentsAsFallback == true,
           duration > 0 || Date().timeIntervalSince(introLoadedAt) > 6 {
            introFetchStarted = true
            let key = introKey
            let length = duration
            introTask = Task { @MainActor [weak self] in
                let list = await fetch(length)
                // A newer episode may have loaded meanwhile: drop stale answers.
                guard let self, !Task.isCancelled, self.introKey == key else { return }
                self.applyIntro(list)
            }
        }
        guard !skipSegments.isEmpty, !introKey.isEmpty else { return }
        // Intros follow the app-wide setting; recorded segments their own.
        let automatic = autoSkipEnabled()
        let eligible = skipSegments.filter { $0.autoSkip ?? ($0.kind == .intro && automatic) }
        guard !eligible.isEmpty else { return }
        // In a watch party only the host skips, through the room's seek.
        let party = PartySession.shared
        let allowed = !party.active || party.hostId == party.me
        if let target = autoSkipTracker.step(episodeKey: introKey, segments: eligible, time: t, allowed: allowed) {
            seek(to: target)
        }
    }

    // MARK: - Per-title settings
    //
    // The view models hand over the playing title's settings (Show / Movie /
    // Anime Settings) after `load`, and again whenever they change. Caption
    // and audio defaults apply once the stream is ready; skipping switches
    // between found timestamps and the viewer's recorded segments.

    @ObservationIgnored private(set) var titleConfig: TitlePlaybackConfig?
    /// Stream audio tracks (HLS alternate audio), for the title's default
    /// audio choice.
    private(set) var audioOptions: [AVMediaSelectionOption] = []
    private(set) var selectedAudioIndex: Int?
    /// Recorded segments found (or remembered) in this episode.
    @ObservationIgnored private var recordedFound: [SkipSegment] = []
    @ObservationIgnored private var segmentDetector: SegmentDetector?
    @ObservationIgnored private var recordedPreparedFor = ""
    /// Recorded segments being looked for right now, for the settings page.
    private(set) var searchingSegmentIDs: Set<UUID> = []
    /// Recorded segments found in this episode, with their start.
    private(set) var foundSegmentStarts: [UUID: Double] = [:]
    /// Called when a recorded segment is found: (segment, episode key,
    /// start, video length). The view model remembers it for next time.
    /// The fifth value is the speed against the recording (1, or 0.96 / 1.04 for PAL copies).
    @ObservationIgnored var onRecordedSegmentFound: ((UUID, String, Double, Double, Double) -> Void)?
    /// The episode key detection runs against (the progress id).
    var currentEpisodeKey: String { introKey }

    func applyTitleConfig(_ config: TitlePlaybackConfig?) {
        let previous = titleConfig
        titleConfig = config
        if config?.audioDefault != previous?.audioDefault { refreshStreamReaderLanguage() }
        setCaptionOffset(config?.captionOffset ?? 0)
        let ready = player?.status == .readyToPlay
        if config?.captionDefault == nil { titleCaptionMatch = nil }
        if ready, config?.captionDefault != previous?.captionDefault || config?.captionConfidence != previous?.captionConfidence {
            if let choice = config?.captionDefault { _ = applyTitleCaption(choice) }
        }
        if ready, config?.audioDefault != previous?.audioDefault, let audio = config?.audioDefault {
            applyTitleAudio(audio)
        }
        if config?.skipSignature != previous?.skipSignature {
            stopRecordedDetection()
            recordedFound = []
            foundSegmentStarts = [:]
            recordedPreparedFor = ""
            prepareRecordedSegments()
            recomputeSegments()
            autoSkipTracker.restart()
        }
    }

    /// Selects the title's default caption. False when nothing in this
    /// episode matches it.
    @discardableResult
    func applyTitleCaption(_ choice: CaptionChoice) -> Bool {
        if case .language = choice {} else { titleCaptionMatch = nil }
        switch choice {
        case .off:
            stopGeneratedCaptions()
            selectSubtitle(at: nil, remember: false)
            selectExternalSubtitle(at: nil, remember: false)
            return true
        case .generated(let chosen):
            guard canGenerateCaptions, player?.currentItem != nil else { return false }
            let locale = chosen.hasPrefix("ja") && !titleIsAnime ? "en-US" : chosen
            let translated = locale == "ja-JP->en"
            if generatedCaptionLocale == (translated ? "ja-JP" : locale), translateGeneratedCaptions == translated { return true }
            Task { await selectGeneratedCaptions(locale: translated ? "ja-JP" : locale, translated: translated, remember: false) }
            return true
        case .language(let code, let label):
            // The best-scoring track in this episode, if it's confident enough.
            let minimum = titleConfig?.captionConfidence ?? 0.5
            // mpv's tracks are matched by their names (no AVMediaSelectionOption).
            let embeddedCandidates = mpv != nil
                ? embeddedSubtitleNames.map { CaptionMatcher.candidate(label: $0) }
                : subtitleOptions.map { CaptionMatcher.candidate($0) }
            let embedded = CaptionMatcher.best(embeddedCandidates, code: code, label: label, minimum: minimum)
            let external = CaptionMatcher.best(externalSubtitles.map { CaptionMatcher.candidate(label: $0.label) },
                                               code: code, label: label, minimum: minimum)
            if let embedded, embedded.confidence >= (external?.confidence ?? 0) {
                if selectedSubtitleIndex != embedded.index { selectSubtitle(at: embedded.index, remember: false) }
                titleCaptionMatch = embedded
                return true
            }
            if let external {
                if selectedExternalSubtitleIndex != external.index { selectExternalSubtitle(at: external.index, remember: false) }
                titleCaptionMatch = external
                return true
            }
            titleCaptionMatch = nil
            return false
        }
    }

    /// Playback time the Next Episode button appears at: the title's own
    /// timing, its outro when asked and known, otherwise five minutes
    /// before the end.
    var nextEpisodeButtonTime: Double {
        let timing = titleConfig?.nextEpisode
        switch timing?.trigger {
        case .onlineCredits?:
            if let outro = skipSegments.first(where: { $0.kind == .outro && $0.source != .recorded }) { return outro.start }
        case .segment?:
            let ids = Set(titleConfig?.nextEpisodeSegments.map(\.id) ?? [])
            if let start = foundSegmentStarts.filter({ ids.contains($0.key) }).values.min() { return max(0, start) }
        default:
            break
        }
        let lead = timing?.secondsBeforeEnd ?? NextEpisodeTiming.appDefault
        return duration - lead
    }

    var isNextEpisodeTime: Bool {
        duration.isFinite && duration > 0 && currentTime >= nextEpisodeButtonTime
    }

    /// Count down and start the next episode when its button appears.
    var autoNextEpisode: Bool { titleConfig?.nextEpisode?.autoPlay == true }
    var autoNextCountdown: Int { titleConfig?.nextEpisode?.countdown ?? 5 }

    /// The track the title's default caption chose in this episode, and how
    /// sure the match was. Shown in the title's settings.
    private(set) var titleCaptionMatch: CaptionMatcher.Match?

    /// Picks the title's default audio track. Sub / Dub is a choice of
    /// source, which the anime view model makes; only HLS tracks apply here.
    func applyTitleAudio(_ choice: AudioChoice) {
        guard case .language(let code, let label) = choice else { return }
        let index = label.flatMap { label in audioOptions.firstIndex { $0.displayName == label } }
            ?? audioOptions.firstIndex { MediaLanguage.matches(option: $0, code: code) }
        if let index, index != selectedAudioIndex { selectAudio(at: index) }
    }

    private func updateAudioOptions(for item: AVPlayerItem) {
        guard let group = item.asset.mediaSelectionGroup(forMediaCharacteristic: .audible) else {
            audioOptions = []
            selectedAudioIndex = nil
            return
        }
        audioOptions = group.options
        if let selected = item.currentMediaSelection.selectedMediaOption(in: group) {
            selectedAudioIndex = audioOptions.firstIndex { $0 === selected }
        } else {
            selectedAudioIndex = nil
        }
    }

    func selectAudio(at index: Int) {
        guard let item = player?.currentItem,
              let group = item.asset.mediaSelectionGroup(forMediaCharacteristic: .audible),
              audioOptions.indices.contains(index) else { return }
        item.select(audioOptions[index], in: group)
        selectedAudioIndex = index
    }

    /// Recorded segments for this episode: remembered positions apply at
    /// once; the rest are looked for as the episode plays.
    private func prepareRecordedSegments() {
        guard !introKey.isEmpty, duration > 0 else { return }
        guard let config = titleConfig, !config.detectionTargets.isEmpty else {
            let none = "\(introKey)|none"
            if recordedPreparedFor != none {
                recordedPreparedFor = none
                RemuxLog.shared.add("segments: none recorded for this title (or the title’s settings haven’t reached the player)")
            }
            return
        }
        let marker = "\(introKey)|\(config.skipSignature.joined(separator: ","))"
        guard recordedPreparedFor != marker else { return }
        recordedPreparedFor = marker
        stopRecordedDetection()
        // Finding segments needs Apple's player (its frames and the sound reader). Positions already found
        // in this episode apply in any player.
        let item = player?.currentItem

        var known: [SkipSegment] = []
        var targets: [SegmentDetector.Target] = []
        var starts: [UUID: Double] = [:]
        let skippable = Set(config.recordedSegments.map(\.id))
        for segment in config.detectionTargets {
            if let match = segment.match(for: introKey, videoDuration: duration) {
                if skippable.contains(segment.id) { known.append(recordedSkip(segment, start: match.start, speed: match.speed ?? 1)) }
                starts[segment.id] = match.start
            } else if let print = SegmentLibrary.load(segment.id) {
                targets.append(SegmentDetector.Target(segment: segment, print: print))
            }
        }
        recordedFound = known
        foundSegmentStarts = starts
        var detection = "nothing left to find"
        if !targets.isEmpty {
            if let item {
                let wantsSound = targets.contains { $0.segment.effectiveDetection?.usesAudio == true }
                segmentDetector = SegmentDetector(item: item, targets: targets,
                                                  audioFeed: wantsSound ? sharedAudioFeed() : nil) { [weak self] id, start, speed in
                    self?.recordedSegmentFound(id, start: start, speed: speed)
                }
                searchingSegmentIDs = segmentDetector?.searching ?? []
                detection = segmentDetector == nil
                    ? "can’t search (no usable picture or sound fingerprint)"
                    : "searching for \(searchingSegmentIDs.count) (\(wantsSound ? "sound" : "picture") matching)"
            } else if mpv != nil, let url = fileCache?.origin ?? currentURL, url.host != "127.0.0.1" {
                detection = startScanSearch(targets: targets, url: url)
            } else {
                detection = "can’t search in the built-in player: \(targets.count) segment(s) are only found in Apple’s player"
            }
        }
        // In the Player log, so "it isn't even looking" can be answered.
        RemuxLog.shared.add("segments: \(config.detectionTargets.count) recorded, \(known.count) already found here, \(detection)")
        recomputeSegments()
    }

    private func recordedSkip(_ segment: RecordedSegment, start: Double, speed: Double = 1) -> SkipSegment {
        let begin = max(0, start)
        return SkipSegment(kind: .custom, start: begin, end: start + segment.duration * speed, source: .recorded,
                           label: segment.buttonTitle, autoSkip: segment.autoSkip,
                           overridesOnline: segment.overridesOnline)
    }

    private func recordedSegmentFound(_ id: UUID, start: Double, speed: Double = 1) {
        searchingSegmentIDs.remove(id)
        guard let config = titleConfig, let segment = config.detectionTargets.first(where: { $0.id == id }) else { return }
        // Must fit this video; a "match" past the end is noise.
        guard start > -segment.duration, duration <= 0 || start < duration - SkipSegments.minSegmentSeconds else { return }
        if config.recordedSegments.contains(where: { $0.id == id }) {
            recordedFound.removeAll { $0.label == segment.buttonTitle && abs($0.start - max(0, start)) < 1 }
            recordedFound.append(recordedSkip(segment, start: start, speed: speed))
        }
        foundSegmentStarts[id] = start
        recomputeSegments()
        // Found partway in: let the tracker treat it as just reached, so an
        // automatic skip still happens.
        autoSkipTracker.restart()
        onRecordedSegmentFound?(id, introKey, start, duration, speed)
    }

    private func stopRecordedDetection() {
        scanTask?.cancel()
        scanTask = nil
        if let id = scanSessionID {
            scanSessionID = nil
            RemuxService.shared.close(id)
        }
        scanBank?.stop()
        scanBank = nil
        segmentDetector?.stop()
        segmentDetector = nil
        searchingSegmentIDs = []
    }

    @ObservationIgnored private var scanBank: SegmentMatchBank?
    @ObservationIgnored private var scanTask: Task<Void, Never>?
    @ObservationIgnored private var scanSessionID: String?

    /// mpv plays this file, so its frames and sound aren't ours to read. The segments are looked for by
    /// reading the file through a second repackaging session instead (see `SegmentScanner`), which works
    /// whatever player is on screen. Returns what to say in the Player log.
    private func startScanSearch(targets: [SegmentDetector.Target], url: URL) -> String {
        guard SegmentScanSetting.current != .off else {
            return "not searching: “Find Recorded Segments” is off (Settings › \(StreamServer.torrentio.shownName) Playback)"
        }
        // Whether the picture can be read is only known once the file is open, so the detector is made then.
        let looking = targets.filter { $0.segment.effectiveDetection != nil }
        guard !looking.isEmpty else { return "can’t search (no usable picture or sound fingerprint)" }
        searchingSegmentIDs = Set(looking.map { $0.segment.id })

        let hints = targets.map { $0.segment.sourceStart + $0.segment.duration / 2 }
        let length = duration
        var languages = ["en"]
        if let code = titleAudioLanguage { languages.insert(code, at: 0) }
        let preferred = languages
        let first = max(0, (hints.min() ?? 0) - 20)
        let wifiOnly = SegmentScanSetting.current == .wifiOnly
        scanTask = Task { @MainActor [weak self] in
            if wifiOnly, await NetworkCost.isExpensive() {
                RemuxLog.shared.add("segments: not searching on mobile data (Settings › \(StreamServer.torrentio.shownName) Playback › Find Recorded Segments)")
                self?.searchingSegmentIDs = []
                return
            }
            do {
                let opened = try await RemuxService.shared.open(url: url, preferredLanguages: preferred, startPosition: first, role: .scanner)
                guard let self, !Task.isCancelled else {
                    RemuxService.shared.close(opened.id)
                    return
                }
                self.scanSessionID = opened.id
                let pictureReadable = !opened.plan.soundOnly
                guard let bank = SegmentMatchBank(targets: targets, pictureAvailable: pictureReadable, soundAvailable: true) else {
                    RemuxLog.shared.add("segments: this file’s picture can’t be read (\(opened.plan.videoCodec)), and the segments recorded by picture alone can’t be found in it")
                    self.searchingSegmentIDs = []
                    self.scanSessionID = nil
                    RemuxService.shared.close(opened.id)
                    return
                }
                // Matches arrive from the scanner's own task; the player hears of them on the main actor.
                bank.onFound { [weak self] id, start, speed in
                    Task { @MainActor [weak self] in self?.recordedSegmentFound(id, start: start, speed: speed) }
                }
                self.scanBank = bank
                self.searchingSegmentIDs = bank.searching
                if !pictureReadable {
                    RemuxLog.shared.add("segments: searching by sound only (\(opened.plan.videoCodec) picture can’t be read)")
                }
                let reader = HLSStreamReader(url: opened.playlist, requestHeaders: [:], audioLanguage: nil,
                                             timelineBase: RemuxSession.timelineBase)
                await SegmentScanner(bank: bank, reader: reader, duration: length, hints: hints).run()
                if self.scanSessionID == opened.id {
                    self.scanSessionID = nil
                    RemuxService.shared.close(opened.id)
                }
                self.searchingSegmentIDs = bank.searching
            } catch {
                guard !Task.isCancelled else { return }
                RemuxLog.shared.add("segments: can’t search this file (\(error.localizedDescription))")
                self?.searchingSegmentIDs = []
            }
        }
        return "searching for \(looking.count) by reading the file"
    }

    func rawPlay() { player?.play(); mpv?.setPaused(false); isPlaying = true }
    func rawPause() { player?.pause(); mpv?.setPaused(true); isPlaying = false }
    func rawSeek(to seconds: Double) {
        let clamped = max(0, duration > 0 ? min(seconds, duration - 0.5) : seconds)
        player?.seek(to: CMTime(seconds: clamped, preferredTimescale: 600), toleranceBefore: .zero, toleranceAfter: .zero)
        mpv?.seek(to: clamped)
        currentTime = clamped
        pendingResumePosition = 0
        segmentDetector?.noteSeek()
        noteRemuxSeek(clamped)
        noteCaptionSeek(clamped)
        updateCaption(at: clamped)
    }

    /// A stream made on this phone: tell its converter where the viewer went, so what it keeps (and makes next) follows
    /// the viewer at once rather than after its old place times out.
    private func noteRemuxSeek(_ seconds: Double) {
        guard player != nil, currentURL?.host == "127.0.0.1", streamTimelineBase != nil else { return }
        RemuxService.shared.noteSeek(seconds)
    }
    /// The player's real position right now. `currentTime` only updates on
    /// the periodic observer, so it lags by up to its interval; syncing
    /// against it made the party "correct" drift that wasn't there.
    var livePosition: Double {
        if let mpv { return mpv.timePosition ?? currentTime }
        guard let player else { return currentTime }
        let t = player.currentTime().seconds
        return t.isFinite ? t : currentTime
    }

    /// mpv's playback speed (AVPlayer keeps its own in `rate`).
    @ObservationIgnored private var mpvRate: Float = 1

    func setRate(_ rate: Float) {
        if let mpv {
            guard isPlaying, !isSpeedBoosted, mpvRate != rate else { return }
            mpvRate = rate
            mpv.setSpeed(Double(rate))
            return
        }
        guard let player, player.timeControlStatus != .paused, !isSpeedBoosted, player.rate != rate else { return }
        player.rate = rate
    }

    func play() {
        if let gate = partyGate, !gate(.play) { return }
        if streamMayBeStale, requestReload("the app was away") { return }
        armPlayWatchdog()
        if let player {
            player.play()
        } else if let mpv {
            mpv.setPaused(false)
        } else {
            postWebRemoteCommand("play")
        }
        isPlaying = true
        publishNowPlayingInfo()
    }
    
    func pause() {
        if let gate = partyGate, !gate(.pause) { return }
        if let player {
            player.pause()
        } else if let mpv {
            mpv.setPaused(true)
        } else {
            postWebRemoteCommand("pause")
        }
        isPlaying = false
        saveProgress()
        publishNowPlayingInfo()
    }
    
    /// Title (and episode, when known) shown in the fullscreen top bar.
    var nowPlayingDisplayTitle: String {
        guard let nowPlayingSubtitle, !nowPlayingSubtitle.isEmpty else { return nowPlayingTitle }
        return "\(nowPlayingTitle) · \(nowPlayingSubtitle)"
    }

    /// True while the viewer holds the edge of the player for 2× speed.
    private(set) var isSpeedBoosted = false

    func beginSpeedBoost() {
        // 2× would pull this viewer off a watch party's timeline.
        guard hasPlayback, !isSpeedBoosted, partyGate == nil else { return }
        isSpeedBoosted = true
        player?.rate = 2
        mpv?.setSpeed(2)
    }

    func endSpeedBoost() {
        guard isSpeedBoosted else { return }
        isSpeedBoosted = false
        player?.rate = 1
        mpv?.setSpeed(1)
        mpvRate = 1
    }

    func togglePlayPause() {
        if isPlaying {
            pause()
        } else {
            play()
        }
    }
    
    func seek(to seconds: Double) {
        let clamped = max(0, duration > 0 ? min(seconds, duration) : seconds)
        if let gate = partyGate, !gate(.seek(clamped)) { return }
        let time = CMTime(seconds: clamped, preferredTimescale: 600)
        if let player {
            player.seek(to: time, toleranceBefore: .zero, toleranceAfter: .zero)
        } else if let mpv {
            mpv.seek(to: clamped)
        } else {
            postWebRemoteCommand("seek", position: clamped)
        }
        currentTime = clamped
        noteCaptionSeek(clamped)
        segmentDetector?.noteSeek()
        noteRemuxSeek(clamped)
        updateCaption(at: clamped)
        pendingResumePosition = 0
        publishNowPlayingInfo()
    }
    
    func seekForward(_ seconds: Double = 10) {
        seek(to: min(currentTime + seconds, duration))
    }
    
    func seekBackward(_ seconds: Double = 10) {
        seek(to: max(currentTime - seconds, 0))
    }
    
    // MARK: - Progress Tracking
    
    private func setupPeriodicTimeObserver() {
        guard let player else { return }
        
        // Update every 0.25 seconds — fine enough for side-loaded captions.
        let interval = CMTime(seconds: 0.25, preferredTimescale: 600)
        timeObserver = player.addPeriodicTimeObserver(forInterval: interval, queue: .main) { [weak self] time in
            Task { @MainActor [weak self] in
                let seconds = time.seconds
                guard let self, seconds.isFinite else { return }
                self.tick(seconds)
            }
        }
        
        // Observe playback end
        endObserver = NotificationCenter.default.addObserver(
            forName: .AVPlayerItemDidPlayToEndTime,
            object: player.currentItem,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor [weak self] in
                self?.handlePlaybackEnd()
            }
        }
    }
    
    /// Four times a second while playing, from either engine.
    private func tick(_ seconds: Double) {
        currentTime = seconds
        if let session = cacheSession, seconds > 1 {
            session.noteTime(seconds)
            session.checkpoint(position: seconds)
        }
        // A file read through the quick resume: it needs to know where the viewer is.
        if fileCache != nil, seconds > 1 { noteFileCache(seconds) }
        updateCaption(at: seconds)
        tickIntro(seconds)

        if duration > 0 {
            onProgressUpdate?(seconds, duration)
        }

        // Persist often enough to resume accurately without writing to
        // UserDefaults on every half-second UI tick.
        if Int(seconds) % 5 == 0 && Int(seconds) != lastSavedSecond {
            lastSavedSecond = Int(seconds)
            saveProgress()
        }
        if Int(seconds) % 15 == 0 && Int(seconds) != lastNowPlayingSecond {
            lastNowPlayingSecond = Int(seconds)
            publishNowPlayingInfo()
        }
    }

    private func saveProgress() {
        if let mpv {
            // Before the file has started, time-pos is unknown: keep the resume point.
            if let t = mpv.timePosition, t > 0 { currentTime = t }
        } else {
            let playerDuration = player?.currentItem?.duration.seconds ?? 0
            if duration <= 0, playerDuration.isFinite, playerDuration > 0 {
                duration = playerDuration
            }
            let actualTime = player?.currentTime().seconds ?? currentTime
            if actualTime.isFinite { currentTime = max(0, actualTime) }
        }
        guard currentTime > 0, duration > 0 else { return }
        onProgressUpdate?(currentTime, duration)
    }
    
    private func handlePlaybackEnd() {
        isPlaying = false
        onEnded?()
        // Mark as completed
        if duration > 0 {
            onProgressUpdate?(duration, duration)
        }
    }

    private func observeDuration(for item: AVPlayerItem) {
        durationObservation?.invalidate()
        durationObservation = item.observe(\.duration, options: [.initial, .new]) { [weak self] item, _ in
            Task { @MainActor [weak self] in
                guard let self else { return }
                self.updateDuration(from: item)
            }
        }
    }

    /// The item's length is known (or changed), from either engine.
    private func durationKnown(_ seconds: Double) {
        duration = seconds
        if introRaw != nil || !streamSkipSegments.isEmpty || introOverride != nil || !recordedFound.isEmpty { recomputeSegments() }
        prepareRecordedSegments()
        publishNowPlayingInfo()
    }

    private func updateDuration(from item: AVPlayerItem) {
        let seconds = item.duration.seconds
        guard seconds.isFinite, seconds > 0 else { return }
        durationKnown(seconds)
        if pendingResumePosition > 0 {
            let resume = min(pendingResumePosition, seconds)
            pendingResumePosition = 0
            // A stream made on this phone starts at the resume point by itself (EXT-X-START): no jump needed.
            let here = player?.currentTime().seconds ?? 0
            if !(here.isFinite && abs(here - resume) < 1) {
                player?.seek(to: CMTime(seconds: resume, preferredTimescale: 600), toleranceBefore: .zero, toleranceAfter: .zero)
            }
            currentTime = resume
        }
    }

    private func updateSubtitleOptions(for item: AVPlayerItem) {
        guard let group = item.asset.mediaSelectionGroup(forMediaCharacteristic: .legible) else {
            subtitleOptions = []
            selectedSubtitleIndex = nil
            return
        }
        subtitleOptions = group.options
        if case .embedded(let name) = captionPreference,
           let index = subtitleOptions.firstIndex(where: { $0.displayName == name }) {
            item.select(subtitleOptions[index], in: group)
            selectedSubtitleIndex = index
            return
        }
        if captionPreference != nil {
            item.select(nil, in: group)
            selectedSubtitleIndex = nil
            return
        }
        if let selected = item.currentMediaSelection.selectedMediaOption(in: group) {
            selectedSubtitleIndex = subtitleOptions.firstIndex { $0 === selected }
        } else {
            selectedSubtitleIndex = nil
        }
    }

    func selectSubtitle(at index: Int?, remember: Bool = true) {
        if index != nil { stopGeneratedCaptions() }
        if index == nil, remember {
            stopGeneratedCaptions()
            rememberCaption(.off)
        }
        if let mpv {
            // mpv hands the selected track's lines over as `sub-text`.
            embeddedCaption = nil
            if let index, mpvSubtitleTracks.indices.contains(index) {
                if selectedExternalSubtitleIndex != nil { selectExternalSubtitle(at: nil, remember: false) }
                mpv.selectSubtitle(id: mpvSubtitleTracks[index].id)
                selectedSubtitleIndex = index
                if remember { rememberCaption(.embedded(Self.trackName(mpvSubtitleTracks[index]))) }
            } else {
                mpv.selectSubtitle(id: nil)
                selectedSubtitleIndex = nil
            }
            updateCaption(at: currentTime)
            return
        }
        guard let item = player?.currentItem,
              let group = item.asset.mediaSelectionGroup(forMediaCharacteristic: .legible) else { return }
        if let index, subtitleOptions.indices.contains(index) {
            if selectedExternalSubtitleIndex != nil { selectExternalSubtitle(at: nil, remember: false) }
            item.select(subtitleOptions[index], in: group)
            selectedSubtitleIndex = index
            embeddedCaption = nil
            updateCaption(at: currentTime)
            if remember { rememberCaption(.embedded(subtitleOptions[index].displayName)) }
        } else {
            item.select(nil, in: group)
            selectedSubtitleIndex = nil
            embeddedCaption = nil
            updateCaption(at: currentTime)
        }
    }

    @ObservationIgnored private var generatedCues: [SubtitleCue] = []
    @ObservationIgnored private var translatedCues: [SubtitleCue] = []

    /// A seek moves the playhead away from the audio the recognizer is
    /// decoding; restart it there so new cues stay in sync.
    private func noteCaptionSeek(_ time: Double) {
        autoCaptionEngine?.noteSeek(to: time)
        audioFeed?.noteSeek()
    }

    // MARK: - The stream's own sound

    /// Reads the playing stream's segments directly (see `HLSStreamReader`).
    @ObservationIgnored private(set) var streamReader: HLSStreamReader?
    @ObservationIgnored private var audioFeed: HLSAudioFeed?
    @ObservationIgnored private var streamSource: (url: URL, headers: [String: String], cookies: [HTTPCookie])?
    /// Sound clock of a stream made on this phone; nil for streams from the internet.
    @ObservationIgnored private var streamTimelineBase: UInt64?
    /// Names generated captions should listen for (title, cast, characters),
    /// set by the view models.
    @ObservationIgnored var captionVocabulary: [String] = []
    /// Japanese auto captions are only offered for anime; set by the view
    /// models so a choice made on an anime doesn't follow into a regular show.
    @ObservationIgnored var titleIsAnime = false

    /// The audio language the title's settings ask for, so the sound Vela
    /// reads is the track that's playing.
    var titleAudioLanguage: String? {
        if case .language(let code, _)? = titleConfig?.audioDefault { return code }
        return nil
    }

    /// Re-targets the reader at another audio language, if nothing uses it yet.
    private func refreshStreamReaderLanguage() {
        guard audioFeed == nil, let source = streamSource else { return }
        streamReader = HLSStreamReader(url: source.url, requestHeaders: source.headers, cookies: source.cookies,
                                       audioLanguage: titleAudioLanguage, timelineBase: streamTimelineBase)
    }

    /// The playing episode's sound, decoded ahead of the playhead. Created
    /// on first use; shared by captions and segment detection.
    func sharedAudioFeed() -> HLSAudioFeed? {
        if let audioFeed { return audioFeed }
        guard let streamReader else { return nil }
        let feed = HLSAudioFeed(reader: streamReader) { [weak self] in self?.livePosition ?? 0 }
        audioFeed = feed
        return feed
    }

    func selectGeneratedCaptions(locale: String, translated: Bool = false, remember: Bool = true) async {
        generatedCaptionError = nil
        guard let item = player?.currentItem else { return }
        guard await AutoCaptionEngine.authorize() else {
            generatedCaptionError = AutoCaptionEngine.Failure.permission.localizedDescription
            return
        }
        guard player?.currentItem === item, let feed = sharedAudioFeed() else {
            generatedCaptionError = AutoCaptionEngine.Failure.audioFormat.localizedDescription
            return
        }
        stopGeneratedCaptions()
        let engine = AutoCaptionEngine()
        engine.onDiagnostics = { [weak self] text in self?.captionDiagnostics = text }
        do {
            try engine.start(feed: feed, locale: Locale(identifier: locale), vocabulary: captionVocabulary,
                             playbackTime: { [weak self] in self?.livePosition ?? 0 },
                             onStatus: { [weak self] status in
                self?.generatedCaptionStatus = status.isEmpty ? nil : status
            },
                             onCues: { [weak self] cues in
                guard let self else { return }
                self.generatedCues = cues
                self.updateCaption(at: self.currentTime)
            })
            autoCaptionEngine = engine
            generatedCaptionLocale = locale
            translateGeneratedCaptions = translated
            // Only hide the other tracks once transcription actually started,
            // so a failure leaves the viewer with their previous captions.
            selectSubtitle(at: nil, remember: false)
            selectExternalSubtitle(at: nil, remember: false)
            if remember { rememberCaption(.generated(translated ? "ja-JP->en" : locale)) }
        } catch {
            generatedCaptionError = error.localizedDescription
            engine.stop()
        }
    }

    private func stopGeneratedCaptions() {
        autoCaptionEngine?.stop()
        autoCaptionEngine = nil
        captionDiagnostics = nil
        generatedCaptionLocale = nil
        generatedCaptionStatus = nil
        translateGeneratedCaptions = false
        generatedCues = []
        translatedCues = []
        translatedSource = [:]
        currentCaption = nil
    }

    @ObservationIgnored private var translatedSource: [Double: String] = [:]

    func nextCaptionToTranslate() -> SubtitleCue? {
        guard translateGeneratedCaptions, generatedCaptionLocale == "ja-JP" else { return nil }
        return generatedCues.first { cue in
            cue.start >= currentTime - 20 && cue.start <= currentTime + 8 &&
            translatedSource[cue.start] != cue.text
        }
    }

    func acceptTranslatedCaption(_ cue: SubtitleCue, text: String) {
        guard translateGeneratedCaptions else { return }
        translatedCues.removeAll { abs($0.start - cue.start) < 0.01 }
        translatedCues.append(SubtitleCue(start: cue.start, end: cue.end, text: text))
        translatedCues.sort { $0.start < $1.start }
        translatedSource[cue.start] = cue.text
        updateCaption(at: currentTime)
    }

    func setCaptionTranslationError(_ error: Error) {
        generatedCaptionError = "Japanese translation is unavailable: \(error.localizedDescription)"
    }
    
    // MARK: - Audio Session
    
    private func setupAudioSession() {
        do {
            let session = AVAudioSession.sharedInstance()
            try session.setCategory(.playback, mode: .moviePlayback)
            try session.setActive(true)
        } catch {
            print("Failed to setup audio session: \(error)")
        }
    }

    // MARK: - Now Playing / remote controls

    private func loadNowPlayingArtwork(from url: URL?) {
        artworkTask?.cancel()
        nowPlayingArtwork = nil
        guard let url else { return }
        artworkTask = Task { [weak self] in
            guard let (data, _) = try? await URLSession.shared.data(from: url),
                  !Task.isCancelled,
                  let artwork = UIImage(data: data) else { return }
            self?.nowPlayingArtwork = artwork
            self?.publishNowPlayingInfo()
        }
    }

    func setNowPlayingMetadata(title: String?, subtitle: String?, artworkURL: URL?) {
        nowPlayingTitle = title ?? "Vela"
        nowPlayingSubtitle = subtitle
        lastNowPlayingSecond = -1
        if nowPlayingArtworkURL != artworkURL {
            nowPlayingArtworkURL = artworkURL
            nowPlayingArtwork = nil
            loadNowPlayingArtwork(from: artworkURL)
        }
        if player == nil { installRemoteCommands() }
        publishNowPlayingInfo()
    }

    private func postWebRemoteCommand(_ action: String, position: Double? = nil) {
        var userInfo: [String: Any] = ["action": action]
        if let position { userInfo["position"] = position }
        NotificationCenter.default.post(name: .velaWebRemoteCommand, object: nil, userInfo: userInfo)
    }

    func updateWebPlaybackPosition(_ position: Double, duration: Double, isPlaying playing: Bool = true) {
        guard player == nil, position.isFinite, duration.isFinite, duration > 0 else { return }
        currentTime = max(0, position)
        self.duration = duration
        let playbackStateChanged = isPlaying != playing
        isPlaying = playing
        let second = Int(position)
        guard playbackStateChanged || (second % 15 == 0 && second != lastNowPlayingSecond) else { return }
        lastNowPlayingSecond = second
        publishNowPlayingInfo()
    }

    /// Local playback never publishes Now Playing info or lock screen
    /// controls, so iOS has nothing to show in the Dynamic Island.
    private static let localNowPlayingEnabled = false

    private func publishNowPlayingInfo() {
        guard Self.localNowPlayingEnabled else { return }
        var info: [String: Any] = [
            MPMediaItemPropertyTitle: nowPlayingTitle,
            MPMediaItemPropertyArtist: "Vela",
            MPNowPlayingInfoPropertyMediaType: MPNowPlayingInfoMediaType.video.rawValue,
            MPNowPlayingInfoPropertyElapsedPlaybackTime: currentTime,
            MPNowPlayingInfoPropertyPlaybackRate: isPlaying ? 1.0 : 0.0,
            MPNowPlayingInfoPropertyDefaultPlaybackRate: 1.0
        ]
        if let nowPlayingSubtitle, !nowPlayingSubtitle.isEmpty {
            info[MPMediaItemPropertyAlbumTitle] = nowPlayingSubtitle
        }
        if duration > 0 {
            info[MPMediaItemPropertyPlaybackDuration] = duration
        }
        if let image = nowPlayingArtwork {
            info[MPMediaItemPropertyArtwork] = Self.makeNowPlayingArtwork(image)
        }
        MPNowPlayingInfoCenter.default().nowPlayingInfo = info
    }

    /// MediaPlayer may request artwork from one of its own background queues.
    /// Keep its synchronous provider outside the manager's MainActor isolation;
    /// otherwise Swift's executor check traps when the system calls it off-main.
    private nonisolated static func makeNowPlayingArtwork(_ image: UIImage) -> MPMediaItemArtwork {
        let boundsSize = image.size
        return MPMediaItemArtwork(boundsSize: boundsSize) { _ in image }
    }

    private func installRemoteCommands() {
        guard Self.localNowPlayingEnabled else { return }
        removeRemoteCommands()
        let center = MPRemoteCommandCenter.shared()
        center.playCommand.isEnabled = true
        center.pauseCommand.isEnabled = true
        center.changePlaybackPositionCommand.isEnabled = true
        center.skipForwardCommand.isEnabled = true
        center.skipBackwardCommand.isEnabled = true

        let play = center.playCommand.addTarget { [weak self] _ in
            Task { @MainActor [weak self] in self?.play() }
            return .success
        }
        remoteCommandTargets.append((center.playCommand, play))

        let pause = center.pauseCommand.addTarget { [weak self] _ in
            Task { @MainActor [weak self] in self?.pause() }
            return .success
        }
        remoteCommandTargets.append((center.pauseCommand, pause))

        let position = center.changePlaybackPositionCommand.addTarget { [weak self] event in
            guard let event = event as? MPChangePlaybackPositionCommandEvent else { return .commandFailed }
            let seconds = event.positionTime
            Task { @MainActor [weak self] in self?.seek(to: seconds) }
            return .success
        }
        remoteCommandTargets.append((center.changePlaybackPositionCommand, position))

        center.skipForwardCommand.preferredIntervals = [10]
        let forward = center.skipForwardCommand.addTarget { [weak self] _ in
            Task { @MainActor [weak self] in self?.seekForward(10) }
            return .success
        }
        remoteCommandTargets.append((center.skipForwardCommand, forward))

        center.skipBackwardCommand.preferredIntervals = [10]
        let backward = center.skipBackwardCommand.addTarget { [weak self] _ in
            Task { @MainActor [weak self] in self?.seekBackward(10) }
            return .success
        }
        remoteCommandTargets.append((center.skipBackwardCommand, backward))
    }

    private func removeRemoteCommands() {
        for (command, target) in remoteCommandTargets {
            command.removeTarget(target)
        }
        remoteCommandTargets.removeAll()
        // The remote (computer) controls own the command center while active.
        guard Self.localNowPlayingEnabled, !RemoteNowPlaying.shared.isActive else { return }
        let center = MPRemoteCommandCenter.shared()
        center.playCommand.isEnabled = false
        center.pauseCommand.isEnabled = false
        center.changePlaybackPositionCommand.isEnabled = false
        center.skipForwardCommand.isEnabled = false
        center.skipBackwardCommand.isEnabled = false
    }
    
    // MARK: - Cleanup
    
    /// Runs once when this playback ends: closes the local repackaging
    /// session a Torrentio file plays from.
    @ObservationIgnored var onCleanup: (() -> Void)?

    /// Called when Apple's player gives up on a stream made on this phone, so the view model can play the
    /// file in mpv instead.
    @ObservationIgnored var onLocalStreamFailed: (() -> Void)?

    /// Called when the file has to be opened again: the app was away long enough for its connection to die, or
    /// pressing play produced nothing. The view model reloads the title at the position that was saved.
    @ObservationIgnored var onReloadRequested: (() -> Void)?
    @ObservationIgnored private var backgroundedAt: Date?
    /// The app was away long enough that the connection to the file is probably dead.
    @ObservationIgnored private var streamMayBeStale = false
    @ObservationIgnored private var lastReload = Date.distantPast
    @ObservationIgnored private var playWatchTask: Task<Void, Never>?
    /// Away this long (seconds) and the connection to Real-Debrid or the tunnel is usually gone.
    private static let staleAfter: TimeInterval = 45

    /// Opens the file again at the saved position, unless it just was.
    @discardableResult
    private func requestReload(_ reason: String) -> Bool {
        guard let reload = onReloadRequested, Date().timeIntervalSince(lastReload) > 10 else { return false }
        lastReload = Date()
        streamMayBeStale = false
        playWatchTask?.cancel()
        RemuxLog.shared.add("opening the file again: \(reason)")
        isLoading = true
        isPlaying = true
        reload()
        return true
    }

    /// After play was pressed: if nothing moves for a while, open the file again. A stream that is just slow shows
    /// as waiting and is given longer.
    private func armPlayWatchdog() {
        guard onReloadRequested != nil else { return }
        playWatchTask?.cancel()
        let from = livePosition
        playWatchTask = Task { @MainActor [weak self] in
            for (seconds, onlyIfNotWaiting) in [(6.0, true), (24.0, false)] {
                try? await Task.sleep(nanoseconds: UInt64(seconds * 1_000_000_000))
                guard let self, !Task.isCancelled, self.isPlaying else { return }
                if onlyIfNotWaiting, self.isWaiting { continue }
                if abs(self.livePosition - from) < 0.25 {
                    self.requestReload("playing made no progress for \(Int(seconds)) s")
                    return
                }
            }
        }
    }

    /// What the server answered, for a file the Apple player was handed (shows in the Player log).
    private func logLocalStreamFailure(item: AVPlayerItem?, error: Error?) {
        guard currentURL?.host == "127.0.0.1" else { return }
        var detail = ""
        if let event = item?.errorLog()?.events.last {
            detail = " (HTTP \(event.errorStatusCode)\(event.uri.map { " " + ($0 as NSString).lastPathComponent } ?? ""), \(event.errorComment ?? "no comment"))"
        }
        let underlying = (error as NSError?).map { "\($0.domain) \($0.code)" } ?? "no error"
        RemuxLog.shared.add("Apple player failed: \(underlying)\(detail)")
    }

    // MARK: Resume cache (files)

    /// The file being played goes through the resume cache. Called after `load` / `loadWithMPV` (which end any earlier
    /// session). `saved`: it started from the saved copy; `waiting`: its link hasn't been found yet.
    func useFileCache(id: String, key: String, saved: Bool, waiting: Bool, origin: URL?) {
        fileCache = (id, key, saved, waiting, origin)
        lastFileNote = .distantPast
        if saved { watchResumeWarning { await FileCacheService.shared.status(id) } }
    }

    /// The session of the file playing through the resume cache, if one is.
    var fileCacheID: String? { fileCache?.id }

    /// The saved copy that is playing is still waiting for its link.
    var isFileCacheWaiting: Bool { fileCache?.waiting ?? false }

    /// The saved copy that was playing has been given its link.
    func fileCacheAttached(origin: URL) {
        fileCache?.waiting = false
        fileCache?.origin = origin
        // mpv's segment search reads the file itself, which it couldn't until now.
        if mpv != nil, duration > 0 { prepareRecordedSegments() }
    }

    /// Tells the file's session where the viewer is and how far the player has the video (every 2 s; at once when `force`).
    private func noteFileCache(_ t: Double, force: Bool = false) {
        guard let file = fileCache, force || Date().timeIntervalSince(lastFileNote) >= 2 else { return }
        lastFileNote = Date()
        let reading = fileCacheReading(t)
        FileCacheService.shared.note(file.id, t: t, e: reading.e, fw: reading.fw)
        // Written down every 15 s, so a closed app still finds it.
        if Date().timeIntervalSince(lastFileCheckpoint) >= 15 {
            lastFileCheckpoint = Date()
            FileCacheService.shared.checkpoint(file.id, position: t)
        }
    }

    /// How far the player has the video from `t` (seconds), and the bytes it holds ahead when it can say (mpv).
    private func fileCacheReading(_ t: Double) -> (e: Double, fw: Int64?) {
        if let mpv, let ahead = mpv.cacheAhead { return (max(t, ahead.until), ahead.bytes) }
        // The phone's converter reads the file: what it has made is what was downloaded.
        if streamTimelineBase != nil { return (RemuxService.shared.playbackMadeUntil(t) ?? t, nil) }
        var e = t
        for value in player?.currentItem?.loadedTimeRanges ?? [] {
            let range = value.timeRangeValue
            let start = range.start.seconds, end = (range.start + range.duration).seconds
            if start.isFinite, end.isFinite, start <= e + 0.5, end > e { e = end }
        }
        return (e, nil)
    }

    /// Halfway through the saved part, warn (once) if the real stream won't keep up when it runs out.
    private func watchResumeWarning(_ status: @escaping @Sendable () async -> ResumeStatus?) {
        warningTask?.cancel()
        resumeWarning = nil
        warningTask = Task { @MainActor [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(nanoseconds: 2_000_000_000)
                guard let self, !Task.isCancelled else { return }
                guard self.isPlaying else { continue }
                guard let s = await status() else { return }
                switch ResumeWarning.verdict(s, at: self.livePosition) {
                case .wait:
                    continue
                case .quiet:
                    return
                case .warn(let text):
                    RemuxLog.shared.add("quick resume: warned: \(text)")
                    self.resumeWarning = text
                    try? await Task.sleep(nanoseconds: 6_000_000_000)
                    if !Task.isCancelled { self.resumeWarning = nil }
                    return
                }
            }
        }
    }

    /// Whether `progressId` is playing from its saved copy and still waiting for its stream to be found. (Loading the
    /// stream then hands it to the cache instead of starting over, so the caller must not clean up first.)
    func isWaitingForSource(progressId id: String) -> Bool {
        if let file = fileCache, file.saved, file.waiting, file.key == id, player != nil, error == nil { return true }
        guard let session = cacheSession else { return false }
        return session.isInstant && !session.hasOrigin && session.failureReason == nil && session.key == id && player != nil && error == nil
    }

    /// The source the saved stream playing now came from, while it waits for its stream: the list prefers that source.
    var waitingSourceID: String? {
        guard let session = cacheSession, session.isInstant, !session.hasOrigin, session.failureReason == nil else { return nil }
        return session.savedSource
    }

    /// Plays `progressId` from its saved copy at once, before its stream has been found. Returns the address the
    /// player was given, or nil when nothing usable is saved (the caller then resolves the stream as usual).
    @discardableResult
    func startFromResumeCache(progressId: String, startPosition: Double, mediaTitle: String? = nil, subtitle: String? = nil,
                              artworkURL: URL? = nil) -> URL? {
        if let session = ResumeCacheService.shared.instant(key: progressId, position: startPosition), let local = session.entryURL {
            RemuxLog.shared.add("quick resume: starting \(progressId) from the saved copy at \(Int(startPosition)) s")
            load(url: local, startPosition: startPosition, progressId: progressId, mediaTitle: mediaTitle, subtitle: subtitle,
                 artworkURL: artworkURL, useResumeCache: false)
            cacheSession = session
            watchResumeWarning { session.status() }
            return local
        }
        // A file from a server (not Torrentio, whose copies are a particular release), played as it is.
        guard let meta = FileCacheSession.savedMeta(key: progressId, position: startPosition), meta.player == "direct", meta.release.isEmpty,
              let started = FileCacheService.shared.instantNow(key: progressId, position: startPosition) else { return nil }
        load(url: started.url, startPosition: startPosition, progressId: progressId, mediaTitle: mediaTitle, subtitle: subtitle,
             artworkURL: artworkURL, useResumeCache: false)
        useFileCache(id: started.id, key: progressId, saved: true, waiting: true, origin: nil)
        return started.url
    }

    /// A stream the cache can't handle may not make the player fail at once (it can sit retrying a playlist the
    /// cache refused). Once the cache says it can't serve the stream, or 14 s pass without the item being ready,
    /// the stream is played directly.
    private func watchCacheStart(_ session: HLSCacheSession, item: AVPlayerItem) {
        cacheWatchTask?.cancel()
        cacheWatchTask = Task { @MainActor [weak self] in
            for second in 1...14 {
                try? await Task.sleep(nanoseconds: 1_000_000_000)
                guard let self, !Task.isCancelled, self.cacheSession === session, self.player?.currentItem === item else { return }
                if item.status == .readyToPlay { return }
                if let reason = session.failureReason {
                    self.fallBackFromCache(reason)
                    return
                }
                if second == 14 { self.fallBackFromCache("the stream didn’t start in 14 s") }
            }
        }
    }

    /// The cache couldn't serve the stream: drop the saved copy and play the stream directly from where the viewer is.
    /// False when there is nothing to fall back to (the stream's address hasn't arrived yet).
    @discardableResult
    private func fallBackFromCache(_ reason: String) -> Bool {
        guard cacheSession != nil || fileCache != nil, let direct = directLoad else { return false }
        let started = duration > 0 || currentTime > 0
        let position = started ? livePosition : pendingResumePosition
        RemuxLog.shared.add("quick resume: \(reason); playing the stream directly from \(Int(position)) s")
        if let session = cacheSession { ResumeCacheService.shared.discard(session) }
        cacheSession = nil
        if let file = fileCache { FileCacheService.shared.discard(file.id) }
        fileCache = nil
        load(url: direct.url, requestHeaders: direct.requestHeaders, httpCookies: direct.httpCookies, startPosition: position,
             progressId: direct.progressId, mediaTitle: direct.mediaTitle, subtitle: direct.subtitle, artworkURL: direct.artworkURL,
             useResumeCache: false)
        return true
    }

    func cleanup() {
        externalObservation?.invalidate()
        externalObservation = nil
        cacheWatchTask?.cancel()
        cacheWatchTask = nil
        warningTask?.cancel()
        warningTask = nil
        resumeWarning = nil
        if let file = fileCache {
            // Where the viewer is now: what is behind goes, what was downloaded ahead is kept for next time.
            let started = duration > 0 || currentTime > 0
            let position = started ? livePosition : pendingResumePosition
            let reading = fileCacheReading(position)
            FileCacheService.shared.finishLater(file.id, position: position, duration: duration, e: reading.e, fw: reading.fw)
            fileCache = nil
        }
        if let session = cacheSession {
            // Where the viewer is now: what is behind goes, what is buffered ahead is kept for next time.
            let started = duration > 0 || currentTime > 0
            ResumeCacheService.shared.end(session, position: started ? livePosition : pendingResumePosition, duration: duration)
            cacheSession = nil
        }
        directLoad = nil
        onLocalStreamFailed = nil
        onReloadRequested = nil
        playWatchTask?.cancel()
        streamMayBeStale = false
        if let hook = onCleanup {
            onCleanup = nil
            hook()
        }
        stopGeneratedCaptions()
        stopSubtitleSync()
        subtitleSyncSource = nil
        detachLegibleOutput()
        saveProgress()
        artworkTask?.cancel()
        artworkTask = nil
        rateObservation?.invalidate()
        rateObservation = nil
        controlObservation?.invalidate()
        controlObservation = nil
        removeRemoteCommands()
        if !RemoteNowPlaying.shared.isActive { MPNowPlayingInfoCenter.default().nowPlayingInfo = nil }

        if let timeObserver {
            player?.removeTimeObserver(timeObserver)
            self.timeObserver = nil
        }
        
        statusObservation?.invalidate()
        statusObservation = nil
        itemStatusObservation?.invalidate()
        itemStatusObservation = nil
        durationObservation?.invalidate()
        durationObservation = nil
        if let endObserver {
            NotificationCenter.default.removeObserver(endObserver)
            self.endObserver = nil
        }
        
        player?.pause()
        player = nil
        mpvTickTask?.cancel()
        mpvTickTask = nil
        mpv?.close()
        mpv = nil
        mpvGeneration += 1
        mpvView?.removeFromSuperview()
        mpvView = nil
        mpvSubtitleTracks = []
        mpvBuffering = false
        mpvVideoSize = .zero
        mpvEnded = false
        mpvRate = 1
        isSpeedBoosted = false
        
        isPlaying = false
        currentTime = 0
        duration = 0
        currentURL = nil
        progressId = nil
        pendingResumePosition = 0
        subtitleOptions = []
        selectedSubtitleIndex = nil
        subtitleTask?.cancel()
        externalSubtitles = []
        selectedExternalSubtitleIndex = nil
        externalCues = []
        currentCaption = nil
        nowPlayingArtwork = nil
        nowPlayingArtworkURL = nil
        nowPlayingSubtitle = nil
        // Lookups in flight are dropped; per-episode caches and the
        // "already skipped" state survive for the next load.
        introTask?.cancel()
        introTask = nil
        introKey = ""
        introRaw = nil
        streamSkipSegments = []
        introFetch = nil
        introFetchStarted = false
        skipSegments = []
        foundIntro = nil
        introOverride = nil
        introShowKey = nil
        audioFeed?.stop()
        audioFeed = nil
        streamReader = nil
        streamSource = nil
        // Title settings are handed over again after the next load.
        stopRecordedDetection()
        recordedFound = []
        foundSegmentStarts = [:]
        recordedPreparedFor = ""
        titleConfig = nil
        titleCaptionMatch = nil
        captionOffset = 0
        audioOptions = []
        selectedAudioIndex = nil
    }
}

extension Notification.Name {
    static let velaWebRemoteCommand = Notification.Name("VelaWebRemoteCommand")
}

// MARK: - Helpers

extension VideoPlayerManager {
    var progress: Double {
        guard duration > 0 else { return 0 }
        return currentTime / duration
    }
    
    var formattedCurrentTime: String {
        formatTime(currentTime)
    }
    
    var formattedDuration: String {
        formatTime(duration)
    }
    
    var formattedTimeRemaining: String {
        formatTime(max(0, duration - currentTime))
    }
    
    private func formatTime(_ seconds: Double) -> String {
        guard seconds.isFinite else { return "--:--" }
        
        let hours = Int(seconds) / 3600
        let minutes = (Int(seconds) % 3600) / 60
        let secs = Int(seconds) % 60
        
        if hours > 0 {
            return String(format: "%d:%02d:%02d", hours, minutes, secs)
        } else {
            return String(format: "%d:%02d", minutes, secs)
        }
    }
}

/// Receives stream subtitle text from AVFoundation on the main queue and
/// hands it to the player manager.
private final class LegibleRelay: NSObject, AVPlayerItemLegibleOutputPushDelegate {
    /// (text, item time it belongs to).
    private let deliver: @MainActor (String?, Double) -> Void

    init(deliver: @escaping @MainActor (String?, Double) -> Void) {
        self.deliver = deliver
    }

    nonisolated func legibleOutput(_ output: AVPlayerItemLegibleOutput,
                                   didOutputAttributedStrings strings: [NSAttributedString],
                                   nativeSampleBuffers nativeSamples: [Any],
                                   forItemTime itemTime: CMTime) {
        let lines = strings
            .map { line in line.string.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { line in !line.isEmpty }
        let text = lines.isEmpty ? nil : lines.joined(separator: "\n")
        let seconds = itemTime.seconds
        // The delegate queue is .main.
        MainActor.assumeIsolated { deliver(text, seconds) }
    }
}
