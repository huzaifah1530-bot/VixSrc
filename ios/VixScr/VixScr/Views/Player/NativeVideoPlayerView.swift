import SwiftUI
import AVFoundation
import AVKit
import UIKit
import Translation

/// Native video player: AVPlayerLayer plus Vela's own controls, used both
/// inline and in fullscreen (no system AVPlayerViewController).
///
/// Gestures:
///   - tap the middle: play / pause and show the controls
///   - tap the left / right third: show / hide controls
///   - double-tap left / right third: skip back / forward (Settings → Player)
///   - hold left / right third: 2× speed while held
///   - pinch: zoom the picture (snaps to fill and to the original frame)
struct NativeVideoPlayerView: View {
    @Bindable var playerManager: VideoPlayerManager
    var onPlaybackFailure: (() -> Void)? = nil
    var options = PlayerOptions()
    @AppStorage("vela_rotate_clockwise") private var rotateClockwise = true
    /// Lives on the manager so fullscreen survives the player view being
    /// rebuilt between episodes (Next Episode while in fullscreen).
    private var isFullscreen: Bool {
        get { playerManager.wantsFullscreen }
        nonmutating set { playerManager.wantsFullscreen = newValue }
    }

    var body: some View {
        @Bindable var playerManager = playerManager
        PlayerSurface(playerManager: playerManager, isFullscreen: false, options: options) {
            setFullscreen(true)
        }
        .onAppear {
            if playerManager.hasPlayback && !playerManager.isPlaying { playerManager.play() }
        }
        .onDisappear {
            // Local only: a view going away must not pause a watch party.
            // Shrinking into the mini player keeps it playing.
            if !isFullscreen && !playerManager.keepsPlayingWhenHidden { playerManager.rawPause() }
        }
        .onChange(of: playerManager.error) { _, error in
            if error != nil { onPlaybackFailure?() }
        }
        .fullScreenCover(isPresented: $playerManager.wantsFullscreen, onDismiss: {
            if !isFullscreen { OrientationLock.rotateToPortraitThenUnlock() }
        }) {
            // The surface keeps its controls inside the safe area and runs
            // only its video canvas under the notch and home indicator.
            PlayerSurface(playerManager: playerManager, isFullscreen: true, options: options) {
                setFullscreen(false)
            }
            .background(Color.black.ignoresSafeArea())
            .statusBarHidden()
            .persistentSystemOverlays(.hidden)
            .preferredColorScheme(.dark)
            // The cover hides every other presenter, so it asks itself.
            .partyLeaveConfirmation(.fullscreen)
        }
    }

    private func setFullscreen(_ on: Bool) {
        isFullscreen = on
        if on {
            OrientationLock.rotate(to: rotateClockwise ? .landscapeRight : .landscapeLeft)
        } else {
            OrientationLock.rotateToPortraitThenUnlock()
        }
    }
}

// MARK: - Player surface

/// Video, captions, gesture zones and controls. Shared by the inline and
/// fullscreen presentations so both behave identically.
///
/// Two layers: a full-bleed canvas (video, scrims, gesture zones, seek
/// ripples) that ignores the safe area in fullscreen, and the controls,
/// captions and badges, which stay inside it. Neither depends on the video's
/// aspect ratio.
private struct PlayerSurface: View {
    @Bindable var playerManager: VideoPlayerManager
    let isFullscreen: Bool
    let options: PlayerOptions
    let onToggleFullscreen: () -> Void

    @Environment(AppStore.self) private var store
    @AppStorage("vela_rotate_clockwise") private var rotateClockwise = true
    @State private var showControls = true
    @State private var hideTask: Task<Void, Never>?
    @State private var showGeneratedCaptionError = false

    // Seek ripples. Each side has its own content, visibility and fade timer
    // so both can show at once and neither glow ever moves across.
    @State private var leftRipple = SeekRipple()
    @State private var rightRipple = SeekRipple()
    @State private var leftRippleVisible = false
    @State private var rightRippleVisible = false
    @State private var leftRippleTask: Task<Void, Never>?
    @State private var rightRippleTask: Task<Void, Never>?

    @GestureState private var holdingSide: Side?
    @State private var boostSide: Side?
    @State private var lastHoldEnded = Date.distantPast
    @State private var showSpeedBadge = false
    @State private var speedBadgeTask: Task<Void, Never>?

    // Zoom lives in its own observable model, so a pinch redraws only the
    // video layer and badge instead of the whole player.
    @State private var zoom = PlayerZoomModel()
    @State private var showSettings = false
    @State private var autoNextRemaining: Int?
    @State private var autoNextTask: Task<Void, Never>?
    @State private var autoNextDismissedFor: String?

    enum Side { case left, right }

    struct SeekRipple: Equatable {
        var seconds = 0
        var pulse = 0
    }

    private static let lastCaptionKey = "vela_caption_last_ios"

    private let spring = Animation.spring(response: 0.2, dampingFraction: 0.9)

    /// Five minutes before the end by default; a show can change it in its
    /// settings.
    private var hasNextEpisodeVisible: Bool {
        options.nextEpisodeLabel != nil && options.onNextEpisode != nil && playerManager.isNextEpisodeTime
    }

    private var captionsOn: Bool {
        playerManager.selectedSubtitleIndex != nil || playerManager.selectedExternalSubtitleIndex != nil ||
        playerManager.generatedCaptionLocale != nil
    }

    var body: some View {
        ZStack {
            canvas
            foreground
            if showSettings {
                PlayerSettingsPanel(
                    playerManager: playerManager,
                    options: options,
                    zoom: zoom,
                    captionsOn: captionsOn,
                    onCaptionsOff: { turnCaptionsOff() },
                    onGeneratedCaptions: { locale, translated in startGeneratedCaptions(locale: locale, translated: translated) },
                    onClose: { closeSettings() }
                )
                .transition(.opacity.combined(with: .scale(scale: 0.96)))
                .zIndex(10)
            }
        }
        .animation(.spring(response: 0.3, dampingFraction: 0.88), value: showSettings)
        .background {
            if #available(iOS 18.0, *) {
                CaptionTranslationBridge(playerManager: playerManager,
                                         active: (isFullscreen || !playerManager.wantsFullscreen) && playerManager.translateGeneratedCaptions)
            }
        }
        .animation(spring, value: showControls)
        .animation(spring, value: playerManager.isLoading)
        .alert("Couldn’t Make Captions", isPresented: $showGeneratedCaptionError) {
            Button("OK", role: .cancel) { }
            Button("Copy Details") { generatedCaptionReport.copy() }
        } message: {
            Text(generatedCaptionReport.message ?? "")
        }
        .onChange(of: playerManager.generatedCaptionError) { _, error in
            if error != nil { showGeneratedCaptionError = true }
        }
        .onChange(of: captionChoiceKey) { _, key in rememberCaptionChoice(key) }
        .onAppear {
            scheduleHide()
            rememberCaptionChoice(captionChoiceKey)
        }
        .task { await zoom.watchVideoSize(of: playerManager) }
        .onDisappear {
            speedBadgeTask?.cancel()
            leftRippleTask?.cancel()
            rightRippleTask?.cancel()
            zoom.stop()
            playerManager.endSpeedBoost()
            boostSide = nil
            showSpeedBadge = false
        }
        .onChange(of: playerManager.isPlaying) { _, playing in
            if playing { scheduleHide() } else { reveal(autoHide: false) }
        }
        .onChange(of: playerManager.isSpeedBoosted) { _, boosted in
            if boosted { showSpeedBadge = true }
        }
        .onChange(of: playerManager.wantsFullscreen) { _, _ in
            playerManager.endSpeedBoost()
            boostSide = nil
            showSpeedBadge = false
            // The other surface may have changed the zoom.
            zoom.reapply()
        }
        .onChange(of: holdingSide) { _, side in
            if let side {
                boostSide = side
                playerManager.beginSpeedBoost()
                // The 2x badge shows for 3s, then gets out of the way.
                showSpeedBadge = true
                speedBadgeTask?.cancel()
                speedBadgeTask = Task { @MainActor in
                    try? await Task.sleep(nanoseconds: 3_000_000_000)
                    guard !Task.isCancelled else { return }
                    showSpeedBadge = false
                }
                UIImpactFeedbackGenerator(style: .medium).impactOccurred()
            } else if boostSide != nil {
                boostSide = nil
                lastHoldEnded = Date()
                playerManager.endSpeedBoost()
                speedBadgeTask?.cancel()
                showSpeedBadge = false
            }
        }
    }

    // MARK: Layers

    /// Full-bleed layer. In fullscreen it runs under the notch / Dynamic
    /// Island and home indicator, so there are no black bars beside them and
    /// a zoomed picture can use the whole screen.
    private var canvas: some View {
        GeometryReader { geo in
            ZStack {
                Color.black

                // Always aspect-fit; zoom is a transform so it can animate
                // and keep the content under the fingers.
                ZoomedVideoLayer(zoom: zoom, isFullscreen: isFullscreen, manager: playerManager)

                scrims

                // Tap / double-tap / hold zones cover the whole screen, so
                // the areas beside the notch respond like the picture does.
                gestureZones(width: geo.size.width)

                seekFeedbackView(size: geo.size)
            }
            .frame(width: geo.size.width, height: geo.size.height)
            .clipped()
            .background {
                // A window recognizer sees both fingers even when one lands on
                // a tap/hold zone and the other lands on a visible control.
                // It sits on the canvas so its coordinates match the video's.
                PlayerPinchCapture(isActive: isFullscreen || !playerManager.wantsFullscreen,
                                   onPinch: { event in zoom.handlePinch(event) },
                                   onSafeInsets: { insets in zoom.updateSafeInsets(insets) })
                .allowsHitTesting(false)
            }
            .onAppear { zoom.canvasSize = geo.size; zoom.reapply() }
            // Rotation / resize: re-fit, re-fill and re-clamp the pan.
            .onChange(of: geo.size) { _, size in zoom.canvasSize = size; zoom.reapply() }
        }
        .ignoresSafeArea(edges: isFullscreen ? Edge.Set.all : Edge.Set())
    }

    /// Controls, captions and badges, inside the safe area.
    private var foreground: some View {
        ZStack {
            CaptionOverlay(playerManager: playerManager, bottomInset: showControls ? (isFullscreen ? 96 : 76) : 16)
                .animation(spring, value: showControls)

            if playerManager.isLoading {
                ProgressView()
                    .tint(.white)
                    .scaleEffect(1.4)
                    .transition(.opacity.combined(with: .scale(scale: 0.8)))
            }

            if let error = playerManager.error {
                // The raw reason goes in the report; the view model moves on to the next source by itself.
                ErrorStateView(report: ErrorReport(title: "Couldn’t play this source",
                                                   message: "Choose another source or server.",
                                                   location: "Player", doing: "Playing", details: [error]))
                    .transition(.opacity)
            }

            if !playerManager.isLoading && playerManager.error == nil {
                controls
                    .opacity(showControls ? 1 : 0)
                    .allowsHitTesting(showControls)
                    .accessibilityHidden(!showControls)
            }

            // While the controls are hidden, the spot where play / pause sits
            // still plays and pauses. Just that spot, not the whole middle.
            if !showControls && !showSettings && !playerManager.isLoading && playerManager.error == nil {
                let size: CGFloat = isFullscreen ? 76 : 60
                Circle()
                    .fill(Color.clear)
                    .frame(width: size + 16, height: size + 16)
                    .contentShape(Circle())
                    .onTapGesture { centerTap() }
                    .accessibilityHidden(true)
            }

            topBadges

            autoNextBanner

            skipIntroButton
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .onChange(of: autoNextArmed) { _, armed in
            if armed { startAutoNext() } else { cancelAutoNext() }
        }
        .onChange(of: playerManager.currentEpisodeKey) { _, _ in
            cancelAutoNext()
            autoNextDismissedFor = nil
        }
        .onDisappear { cancelAutoNext() }
    }

    // MARK: Automatic next episode

    /// Only the surface on screen counts down (the inline one stays alive
    /// under fullscreen), and watch-party viewers can't move the room.
    private var autoNextArmed: Bool {
        let party = PartySession.shared
        return playerManager.autoNextEpisode && hasNextEpisodeVisible &&
            (isFullscreen || !playerManager.wantsFullscreen) &&
            !(party.active && !party.canControl) &&
            autoNextDismissedFor != playerManager.currentEpisodeKey &&
            !playerManager.isLoading && playerManager.error == nil
    }

    private func startAutoNext() {
        guard autoNextTask == nil else { return }
        autoNextRemaining = playerManager.autoNextCountdown
        autoNextTask = Task { @MainActor in
            while !Task.isCancelled, let remaining = autoNextRemaining, remaining > 0 {
                try? await Task.sleep(nanoseconds: 1_000_000_000)
                guard !Task.isCancelled else { return }
                // Paused: the countdown waits too.
                if playerManager.isPlaying { autoNextRemaining = remaining - 1 }
            }
            guard !Task.isCancelled else { return }
            playAutoNextNow()
        }
    }

    private func playAutoNextNow() {
        autoNextDismissedFor = playerManager.currentEpisodeKey
        autoNextTask?.cancel()
        autoNextTask = nil
        withAnimation(spring) { autoNextRemaining = nil }
        options.onNextEpisode?()
    }

    private func cancelAutoNext() {
        autoNextTask?.cancel()
        autoNextTask = nil
        withAnimation(spring) { autoNextRemaining = nil }
    }

    @ViewBuilder private var autoNextBanner: some View {
        if let remaining = autoNextRemaining {
            VStack {
                HStack(spacing: 12) {
                    ZStack {
                        Circle().stroke(Color.white.opacity(0.25), lineWidth: 3)
                        Circle()
                            .trim(from: 0, to: CGFloat(remaining) / CGFloat(max(1, playerManager.autoNextCountdown)))
                            .stroke(Color.white, style: StrokeStyle(lineWidth: 3, lineCap: .round))
                            .rotationEffect(.degrees(-90))
                            .animation(.linear(duration: 1), value: remaining)
                        Text("\(remaining)")
                            .font(.subheadline.weight(.bold).monospacedDigit())
                            .contentTransition(.numericText(countsDown: true))
                    }
                    .frame(width: 30, height: 30)
                    VStack(alignment: .leading, spacing: 1) {
                        Text("Next episode in \(remaining)")
                            .font(.subheadline.weight(.semibold).monospacedDigit())
                            .contentTransition(.numericText(countsDown: true))
                        if let label = options.nextEpisodeLabel {
                            Text(label).font(.caption).foregroundStyle(.white.opacity(0.7)).lineLimit(1)
                        }
                    }
                    Button("Cancel") {
                        autoNextDismissedFor = playerManager.currentEpisodeKey
                        cancelAutoNext()
                    }
                    .font(.subheadline.weight(.semibold))
                    .padding(.horizontal, 12)
                    .padding(.vertical, 7)
                    .background(Color.white.opacity(0.16), in: RoundedRectangle(cornerRadius: VixTheme.Radius.small, style: .continuous))
                    .frame(minHeight: 44)
                    .contentShape(Rectangle())
                    .buttonStyle(.plain)
                    Button { playAutoNextNow() } label: {
                        Image(systemName: "forward.end.fill")
                            .font(.subheadline.weight(.bold))
                            .foregroundStyle(.black)
                            .frame(width: 34, height: 34)
                            .background(Color.white, in: Circle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Play next episode now")
                }
                .foregroundStyle(.white)
                .padding(.leading, 10)
                .padding(.trailing, 8)
                .padding(.vertical, 8)
                .vixGlass(.strong, cornerRadius: VixTheme.Radius.large)
                .padding(.top, isFullscreen ? 24 : 10)
                .accessibilityElement(children: .contain)
                .accessibilityLabel("Next episode in \(remaining) seconds")
                Spacer()
            }
            .transition(.move(edge: .top).combined(with: .opacity).combined(with: .scale(scale: 0.85)))
            .animation(.spring(response: 0.3, dampingFraction: 0.8), value: remaining)
            .zIndex(5)
        }
    }

    /// Scrims only; they never take touches. Full-bleed so the gradient
    /// reaches the physical top and bottom edges.
    private var scrims: some View {
        VStack(spacing: 0) {
            LinearGradient(colors: [.black.opacity(0.6), .clear], startPoint: .top, endPoint: .bottom)
                .frame(height: isFullscreen ? 130 : 70)
            Spacer(minLength: 0)
            LinearGradient(colors: [.clear, .black.opacity(0.75)], startPoint: .top, endPoint: .bottom)
                .frame(height: isFullscreen ? 160 : 90)
        }
        .opacity(showControls && !playerManager.isLoading && playerManager.error == nil ? 1 : 0)
        .allowsHitTesting(false)
    }

    // MARK: Gesture zones

    private func gestureZones(width: CGFloat) -> some View {
        HStack(spacing: 0) {
            zone(.left).frame(width: width * 0.35)
            Color.clear
                .contentShape(Rectangle())
                .onTapGesture { toggleControls() }
            zone(.right).frame(width: width * 0.35)
        }
    }

    private func zone(_ side: Side) -> some View {
        Color.clear
            .contentShape(Rectangle())
            // One tap recogniser so a single tap responds instantly; a
            // second tap within 0.28s turns it into a double-tap seek.
            .onTapGesture { tap(side) }
            .simultaneousGesture(
                LongPressGesture(minimumDuration: 0.35)
                    .sequenced(before: DragGesture(minimumDistance: 0))
                    .updating($holdingSide) { value, state, _ in
                        // Two fingers on the picture are a pinch, not a hold to speed up.
                        if case .second(true, _) = value, !zoom.isPinching { state = side }
                    }
            )
    }

    @State private var lastTap: (side: Side, time: Date, controlsBefore: Bool)?

    /// Middle of the picture: play / pause, and bring the controls up even
    /// when they were hidden.
    /// The controls come up with the real play / pause button already showing
    /// the new state; no separate flash on top of it.
    private func centerTap() {
        playerManager.togglePlayPause()
        reveal(autoHide: true)
    }

    private func tap(_ side: Side) {
        // A finished hold also ends as a tap; ignore it.
        guard Date().timeIntervalSince(lastHoldEnded) > 0.3 else { return }
        let now = Date()
        // While this side's seek ripple is showing, every tap on it keeps seeking.
        if rippleVisible(side) {
            doubleTap(side)
            lastTap = nil
            return
        }
        if let last = lastTap, last.side == side, now.timeIntervalSince(last.time) < 0.28 {
            // Undo the instant toggle from the first tap, then seek.
            showControls = last.controlsBefore
            lastTap = nil
            doubleTap(side)
            return
        }
        lastTap = (side, now, showControls)
        toggleControls()
    }

    private func doubleTap(_ side: Side) {
        let step = store.seekInterval
        if side == .left { playerManager.seekBackward(Double(step)) } else { playerManager.seekForward(Double(step)) }
        UIImpactFeedbackGenerator(style: .light).impactOccurred()

        var ripple = side == .left ? leftRipple : rightRipple
        if rippleVisible(side) {
            // Consecutive double-taps on the same side add up, YouTube-style.
            withAnimation(.spring(response: 0.36, dampingFraction: 0.75)) {
                ripple.seconds += step
                ripple.pulse += 1
                setRipple(ripple, side)
            }
        } else {
            // Swap content without animation, then fade/scale it in.
            ripple.seconds = step
            ripple.pulse += 1
            setRipple(ripple, side)
            withAnimation(.spring(response: 0.32, dampingFraction: 0.78)) { setRippleVisible(true, side) }
        }
        let fade = Task { @MainActor in
            try? await Task.sleep(nanoseconds: 1_100_000_000)
            guard !Task.isCancelled else { return }
            withAnimation(.easeOut(duration: 0.45)) { setRippleVisible(false, side) }
        }
        if side == .left {
            leftRippleTask?.cancel()
            leftRippleTask = fade
        } else {
            rightRippleTask?.cancel()
            rightRippleTask = fade
        }
    }

    private func rippleVisible(_ side: Side) -> Bool {
        side == .left ? leftRippleVisible : rightRippleVisible
    }

    private func setRippleVisible(_ visible: Bool, _ side: Side) {
        if side == .left { leftRippleVisible = visible } else { rightRippleVisible = visible }
    }

    private func setRipple(_ ripple: SeekRipple, _ side: Side) {
        if side == .left { leftRipple = ripple } else { rightRipple = ripple }
    }

    // MARK: Feedback views

    private func seekFeedbackView(size: CGSize) -> some View {
        ZStack {
            seekLayer(.left, ripple: leftRipple, visible: leftRippleVisible, size: size)
            seekLayer(.right, ripple: rightRipple, visible: rightRippleVisible, size: size)
        }
        .frame(width: size.width, height: size.height)
        .allowsHitTesting(false)
    }

    /// One side's ripple. Pinned to its own edge; only its opacity and the
    /// label's scale animate, so it can never slide toward the other side.
    private func seekLayer(_ side: Side, ripple: SeekRipple, visible: Bool, size: CGSize) -> some View {
        let isLeft = side == .left
        return ZStack {
            // Start the glow at the physical edge, then fade it into the
            // picture. An ellipse left transparent gaps at the corners.
            LinearGradient(
                colors: isLeft ? [.white.opacity(0.17), .white.opacity(0.07), .clear] : [.clear, .white.opacity(0.07), .white.opacity(0.17)],
                startPoint: .leading, endPoint: .trailing
            )

            VStack(spacing: 6) {
                Image(systemName: isLeft ? "backward.fill" : "forward.fill")
                    .font(.system(size: isFullscreen ? 30 : 22, weight: .semibold))
                    .symbolEffect(.bounce, value: ripple.pulse)
                Text("\(ripple.seconds)s")
                    .font(.caption.weight(.semibold).monospacedDigit())
                    .contentTransition(.numericText())
            }
            .foregroundStyle(.white)
            .shadow(color: .black.opacity(0.4), radius: 6)
            .scaleEffect(visible ? 1 : 0.85)
            // Label sits about 18% of the width in from its edge.
            .offset(x: isLeft ? -size.width * 0.05 : size.width * 0.05)
        }
        .frame(width: size.width * 0.46, height: size.height)
        .frame(width: size.width, height: size.height, alignment: isLeft ? .leading : .trailing)
        // Always in the tree; opacity drives in and out so the fade-out
        // can't be skipped by a view removal.
        .opacity(visible ? 1 : 0)
        .accessibilityHidden(!visible)
    }

    /// The 2× speed badge and the zoom indicator share the top-center slot.
    private var topBadges: some View {
        VStack(spacing: 8) {
            HStack(spacing: 8) {
                if playerManager.isSpeedBoosted && showSpeedBadge {
                    HStack(spacing: 6) {
                        Text("2×")
                            .font(.subheadline.weight(.bold).monospacedDigit())
                        Image(systemName: "forward.fill")
                            .font(.caption.weight(.bold))
                            .symbolEffect(.variableColor.iterative.dimInactiveLayers, isActive: true)
                    }
                    .foregroundStyle(.white)
                    .padding(.horizontal, 14)
                    .padding(.vertical, 8)
                    .vixGlass(.strong, cornerRadius: VixTheme.Radius.medium)
                    .transition(.move(edge: .top).combined(with: .opacity).combined(with: .scale(scale: 0.8)))
                }
                ZoomBadge(zoom: zoom)
            }
            .padding(.top, isFullscreen ? 24 : 12)
            // Resume cache: the connection may not keep up once the saved part runs out. Said once, then it slides away.
            if let warning = playerManager.resumeWarning {
                HStack(spacing: 6) {
                    Image(systemName: "wifi.exclamationmark")
                        .font(.caption.weight(.bold))
                    Text(warning)
                        .font(.footnote.weight(.semibold))
                        .multilineTextAlignment(.center)
                }
                .foregroundStyle(.white)
                .padding(.horizontal, 14)
                .padding(.vertical, 8)
                .vixGlass(.strong, cornerRadius: VixTheme.Radius.medium)
                .padding(.horizontal, 24)
                .transition(.move(edge: .top).combined(with: .opacity).combined(with: .scale(scale: 0.8)))
                .accessibilityAddTraits(.isStaticText)
            }
            CaptionSyncNotice(playerManager: playerManager)
                .padding(.horizontal, 24)
            Spacer()
        }
        .animation(.spring(response: 0.25, dampingFraction: 0.65), value: playerManager.isSpeedBoosted && showSpeedBadge)
        .animation(.spring(response: 0.35, dampingFraction: 0.8), value: playerManager.resumeWarning)
        .allowsHitTesting(false)
    }

    // MARK: Controls

    private var controls: some View {
        ZStack {
            VStack(spacing: 0) {
                topBar
                Spacer(minLength: 0)
                nextEpisodePill
                PlayerScrubber(playerManager: playerManager, isFullscreen: isFullscreen) {
                    reveal(autoHide: false)
                } onEnd: {
                    scheduleHide()
                }
            }
            .padding(.horizontal, isFullscreen ? 20 : 14)
            .padding(.top, isFullscreen ? 14 : 10)
            .padding(.bottom, isFullscreen ? 6 : 8)

            // Its own layer, so Next Episode / Skip buttons appearing never
            // push play / pause off the centre of the screen.
            transport
        }
    }

    /// One action at a time, including adjacent recap → intro transitions.
    /// the controls auto-hide; hidden for watch-party viewers who can't
    /// control playback (the host's skip moves them anyway).
    @ViewBuilder private var skipIntroButton: some View {
        let party = PartySession.shared
        if let segment = playerManager.activeSkipSegment,
           (segment.isProminent || showControls),
           !playerManager.isLoading, playerManager.error == nil,
           !(party.active && !party.canControl) {
            VStack {
                Spacer()
                HStack {
                    Spacer()
                    Button {
                        playerManager.skipIntro()
                        reveal(autoHide: true)
                    } label: {
                        HStack(spacing: 8) {
                            Image(systemName: "forward.fill")
                            Text(Self.skipTitle(segment)).lineLimit(1)
                        }
                        .id("\(segment.kind.rawValue)|\(segment.label ?? "")")
                        .transition(.asymmetric(
                            insertion: .offset(y: 10).combined(with: .opacity).combined(with: .scale(scale: 0.94)),
                            removal: .offset(y: -9).combined(with: .opacity)
                        ))
                        .font((isFullscreen ? Font.subheadline : Font.footnote).weight(.semibold))
                        .foregroundStyle(.black)
                        .padding(.horizontal, isFullscreen ? 18 : 14)
                        .padding(.vertical, isFullscreen ? 11 : 8)
                        .background(segment.isProminent ? Color.white : Color.white.opacity(0.68),
                                    in: RoundedRectangle(cornerRadius: VixTheme.Radius.small, style: .continuous))
                        .shadow(color: .black.opacity(0.3), radius: 8, y: 3)
                    }
                    .buttonStyle(PlayerButtonStyle())
                    .accessibilityLabel(Self.skipTitle(segment))
                }
            }
            .padding(.horizontal, isFullscreen ? 20 : 14)
            .padding(.bottom, showControls ? (isFullscreen ? (hasNextEpisodeVisible ? 124 : 82) : (hasNextEpisodeVisible ? 95 : 56)) : (isFullscreen ? 14 : 12))
            .animation(spring, value: showControls)
            .animation(.spring(response: 0.42, dampingFraction: 0.78), value: segment.buttonTitle)
            .transition(.move(edge: .trailing).combined(with: .opacity))
        }
    }

    /// The skip button's words: what it skips (a recorded segment keeps its own name), as on the desktop.
    static func skipTitle(_ segment: SkipSegment) -> String {
        if let label = segment.label { return label }
        switch segment.kind {
        case .intro: return "Skip Intro"
        case .recap: return "Skip Recap"
        case .outro: return "Skip Credits"
        case .preview: return "Skip Preview"
        case .custom: return segment.buttonTitle
        }
    }

    /// What went wrong with auto-generated captions: the alert's sentence, and the report behind Copy Details.
    private var generatedCaptionReport: ErrorReport {
        let raw = playerManager.generatedCaptionError ?? ""
        let known = [AutoCaptionEngine.Failure.permission, .unavailable, .audioFormat].map { $0.localizedDescription }
        let message: String
        if known.contains(raw) {
            message = raw
        } else if raw.hasPrefix("Japanese translation") {
            message = "Japanese → English isn’t available on this iPhone. Choose Japanese or other captions."
        } else {
            message = "Choose other captions, or try again later."
        }
        return ErrorReport(title: "Couldn’t make captions", message: message, location: "Player › Captions",
                           doing: "Making auto-generated captions", details: raw.isEmpty ? [] : [raw])
    }

    /// In the last five minutes of an episode, a Next Episode button sits above
    /// the timeline whenever the controls are visible.
    @ViewBuilder private var nextEpisodePill: some View {
        if let label = options.nextEpisodeLabel, let action = options.onNextEpisode,
           hasNextEpisodeVisible {
            HStack {
                Spacer()
                Button(action: action) {
                    HStack(spacing: 8) {
                        Image(systemName: "forward.end.fill")
                        Text("Next Episode").lineLimit(1)
                    }
                    .font((isFullscreen ? Font.subheadline : Font.footnote).weight(.semibold))
                    .foregroundStyle(.black)
                    .padding(.horizontal, isFullscreen ? 18 : 14)
                    .padding(.vertical, isFullscreen ? 11 : 8)
                    .background(.white, in: RoundedRectangle(cornerRadius: VixTheme.Radius.small, style: .continuous))
                    .shadow(color: .black.opacity(0.3), radius: 8, y: 3)
                }
                .buttonStyle(PlayerButtonStyle())
                .accessibilityLabel("Play next episode, \(label)")
            }
            .padding(.bottom, 4)
            .transition(.move(edge: .trailing).combined(with: .opacity))
        }
    }

    // MARK: Top bar

    /// Left to right: PiP, Rotate, Captions, Settings, fullscreen.
    private var topBar: some View {
        let size: CGFloat = isFullscreen ? 44 : 36
        return HStack(spacing: 10) {
            if isFullscreen {
                Text(playerManager.nowPlayingDisplayTitle)
                    .font(.headline)
                    .foregroundStyle(.white)
                    .lineLimit(1)
                    .shadow(color: .black.opacity(0.4), radius: 4)
            }
            Spacer()

            // Picture in Picture needs AVPlayer; mpv (Torrentio files) has none.
            if AVPictureInPictureController.isPictureInPictureSupported(), !playerManager.usesMPV {
                GlassIconButton(systemImage: "pip.enter", size: size, label: "Picture in Picture") {
                    playerManager.startPictureInPicture()
                }
            }

            GlassIconButton(systemImage: rotateClockwise ? "rotate.right" : "rotate.left", size: size, label: "Rotate") {
                rotateInterface()
            }

            GlassIconButton(systemImage: captionsOn ? "captions.bubble.fill" : "captions.bubble",
                            size: size,
                            label: captionsOn ? "Turn captions off" : "Turn captions on",
                            isHighlighted: captionsOn) {
                toggleCaptions()
                reveal(autoHide: true)
            }
            .disabled(!playerManager.hasAnySubtitles)
            .opacity(playerManager.hasAnySubtitles ? 1 : 0.4)

            GlassIconButton(systemImage: "gearshape", size: size, label: "Settings") {
                openSettings()
            }

            GlassIconButton(systemImage: isFullscreen ? "arrow.down.right.and.arrow.up.left" : "arrow.up.left.and.arrow.down.right",
                            size: size,
                            label: isFullscreen ? "Exit full screen" : "Full screen") {
                onToggleFullscreen()
            }
        }
    }

    /// Fullscreen: portrait ↔ landscape in the chosen direction. Works with
    /// the rotation lock on. Inline it enters fullscreen, which rotates too.
    private func rotateInterface() {
        reveal(autoHide: true)
        guard isFullscreen else {
            onToggleFullscreen()
            return
        }
        // Each press turns another quarter in the same direction.
        OrientationLock.rotateStep(clockwise: rotateClockwise)
    }

    private func openSettings() {
        hideTask?.cancel()
        showControls = true
        showSettings = true
    }

    private func closeSettings() {
        showSettings = false
        scheduleHide()
    }

    // MARK: Captions

    /// Stable description of the active caption, or nil when captions are off.
    private var captionChoiceKey: String? {
        if let locale = playerManager.generatedCaptionLocale {
            return "generated:" + (playerManager.translateGeneratedCaptions ? "ja-JP->en" : locale)
        }
        let embedded = playerManager.embeddedSubtitleNames
        if let index = playerManager.selectedSubtitleIndex, embedded.indices.contains(index) {
            return "embedded:" + embedded[index]
        }
        if let index = playerManager.selectedExternalSubtitleIndex, playerManager.externalSubtitles.indices.contains(index) {
            return "external:" + playerManager.externalSubtitles[index].label
        }
        return nil
    }

    /// Remembers the last caption that was on, for the captions toggle.
    private func rememberCaptionChoice(_ key: String?) {
        guard let key else { return }
        UserDefaults.standard.set(key, forKey: Self.lastCaptionKey)
    }

    /// Same as Off in Settings: also stops generated captions.
    private func turnCaptionsOff() {
        playerManager.selectSubtitle(at: nil)
        playerManager.selectExternalSubtitle(at: nil)
    }

    private func toggleCaptions() {
        if captionsOn {
            turnCaptionsOff()
        } else {
            turnCaptionsOn()
        }
    }

    /// Last choice, else English, else the first track, else generated English.
    private func turnCaptionsOn() {
        let manager = playerManager
        if let last = UserDefaults.standard.string(forKey: Self.lastCaptionKey) {
            if last.hasPrefix("embedded:") {
                let name = String(last.dropFirst("embedded:".count))
                if let index = manager.embeddedSubtitleNames.firstIndex(of: name) {
                    manager.selectSubtitle(at: index)
                    return
                }
            } else if last.hasPrefix("external:") {
                let label = String(last.dropFirst("external:".count))
                if let index = manager.externalSubtitles.firstIndex(where: { $0.label == label }) {
                    manager.selectExternalSubtitle(at: index)
                    return
                }
            } else if last.hasPrefix("generated:"), manager.canGenerateCaptions {
                let locale = String(last.dropFirst("generated:".count))
                let translated = locale == "ja-JP->en"
                // Japanese generated captions are only offered for anime.
                if !locale.hasPrefix("ja") || options.isAnime {
                    startGeneratedCaptions(locale: translated ? "ja-JP" : locale, translated: translated)
                    return
                }
            }
        }
        let embedded = manager.embeddedSubtitleNames
        if let index = embedded.indices.first(where: { manager.embeddedSubtitleIsEnglish(at: $0) }) {
            manager.selectSubtitle(at: index)
        } else if let index = manager.externalSubtitles.firstIndex(where: { $0.label.lowercased().contains("english") }) {
            manager.selectExternalSubtitle(at: index)
        } else if !embedded.isEmpty {
            manager.selectSubtitle(at: 0)
        } else if !manager.externalSubtitles.isEmpty {
            manager.selectExternalSubtitle(at: 0)
        } else if manager.canGenerateCaptions {
            startGeneratedCaptions(locale: "en-US", translated: false)
        }
    }

    private func startGeneratedCaptions(locale: String, translated: Bool) {
        Task {
            await playerManager.selectGeneratedCaptions(locale: locale, translated: translated)
            showGeneratedCaptionError = playerManager.generatedCaptionError != nil
        }
    }

    private var transport: some View {
        let step = store.seekInterval
        return HStack(spacing: isFullscreen ? 56 : 36) {
            SkipButton(forward: false, seconds: step, size: isFullscreen ? 30 : 24) {
                playerManager.seekBackward(Double(step))
                reveal(autoHide: true)
            }
            PlayPauseButton(isPlaying: playerManager.isPlaying, size: isFullscreen ? 76 : 60) {
                playerManager.togglePlayPause()
                reveal(autoHide: true)
            }
            SkipButton(forward: true, seconds: step, size: isFullscreen ? 30 : 24) {
                playerManager.seekForward(Double(step))
                reveal(autoHide: true)
            }
        }
    }

    // MARK: Visibility

    private func toggleControls() {
        if showControls {
            hideTask?.cancel()
            showControls = false
        } else {
            reveal(autoHide: true)
        }
    }

    private func reveal(autoHide: Bool) {
        showControls = true
        if autoHide { scheduleHide() } else { hideTask?.cancel() }
    }

    private func scheduleHide() {
        hideTask?.cancel()
        hideTask = Task { @MainActor in
            try? await Task.sleep(nanoseconds: 3_500_000_000)
            // Never hide the controls from under the Settings panel.
            guard !Task.isCancelled, playerManager.isPlaying, !showSettings else { return }
            showControls = false
        }
    }
}

@available(iOS 18.0, *)
private struct CaptionTranslationBridge: View {
    @Bindable var playerManager: VideoPlayerManager
    let active: Bool
    @State private var configuration = TranslationSession.Configuration(
        source: Locale.Language(identifier: "ja"),
        target: Locale.Language(identifier: "en")
    )

    var body: some View {
        Color.clear.frame(width: 0, height: 0)
            .translationTask(active ? configuration : nil) { session in
                await CaptionTranslationDriver.run(session: .init(value: session), manager: playerManager)
            }
    }
}

@available(iOS 18.0, *)
private enum CaptionTranslationDriver {
    // SwiftUI owns this non-Sendable session for the lifetime of its task.
    // The driver uses it serially and stops when SwiftUI cancels that task.
    struct Session: @unchecked Sendable { let value: TranslationSession }

    static func run(session: Session, manager: VideoPlayerManager) async {
        do {
            try await session.value.prepareTranslation()
            while !Task.isCancelled {
                if let cue = await manager.nextCaptionToTranslate() {
                    let result = try await session.value.translate(cue.text)
                    await manager.acceptTranslatedCaption(cue, text: result.targetText)
                } else {
                    try await Task.sleep(for: .milliseconds(400))
                }
            }
        } catch is CancellationError {
            return
        } catch {
            await manager.setCaptionTranslationError(error)
        }
    }
}

// MARK: - Controls

/// Play / pause in a glass disc; the symbol morphs between states.
private struct PlayPauseButton: View {
    let isPlaying: Bool
    let size: CGFloat
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            Image(systemName: isPlaying ? "pause.fill" : "play.fill")
                .font(.system(size: size * 0.42, weight: .semibold))
                // Quick down-up swap with a small bounce, so the state change
                // reads instantly without a slow crossfade.
                .contentTransition(.symbolEffect(.replace.downUp))
                .symbolEffect(.bounce.down, options: .speed(1.6), value: isPlaying)
                .animation(.spring(response: 0.2, dampingFraction: 0.82), value: isPlaying)
                .foregroundStyle(.white)
                .frame(width: size, height: size)
                .vixGlass(.regular, cornerRadius: 999)
        }
        .buttonStyle(PlayerButtonStyle())
        .accessibilityLabel(isPlaying ? "Pause" : "Play")
    }
}

/// Skip back / forward. Spins a little and bounces on every tap.
private struct SkipButton: View {
    let forward: Bool
    let seconds: Int
    let size: CGFloat
    let action: () -> Void
    @State private var angle: Double = 0
    @State private var pop = false

    var body: some View {
        Button {
            // A full turn in the skip direction with a quick pop.
            withAnimation(.spring(response: 0.84, dampingFraction: 0.72)) {
                angle += forward ? 360 : -360
            }
            withAnimation(.spring(response: 0.32, dampingFraction: 0.5)) { pop = true }
            Task { @MainActor in
                try? await Task.sleep(nanoseconds: 280_000_000)
                withAnimation(.spring(response: 0.6, dampingFraction: 0.55)) { pop = false }
            }
            action()
        } label: {
            Image(systemName: forward ? "goforward.\(seconds)" : "gobackward.\(seconds)")
                .font(.system(size: size, weight: .medium))
                .foregroundStyle(.white)
                .rotationEffect(.degrees(angle))
                .scaleEffect(pop ? 1.22 : 1)
                .frame(width: size * 1.9, height: size * 1.9)
                .contentShape(Circle())
        }
        .buttonStyle(PlayerButtonStyle())
        .accessibilityLabel(forward ? "Skip forward \(seconds) seconds" : "Skip back \(seconds) seconds")
    }
}

/// Extra controls a screen can hand the player: quality / audio, server,
/// and a next-episode action. Everything is optional.
struct PlayerOptions {
    struct Choice: Identifiable {
        /// Unique in the list: a Torrentio file can be listed twice (as Recommended, and among all files).
        let id: String
        /// Where the stream this row plays sits in the player's list.
        let index: Int
        let title: String
        /// Menu group, e.g. "Subtitled" / "Dubbed", or "Source".
        let section: String
        /// Shown fixed at the right of the row (a source's bitrate).
        var trailing: String? = nil
        /// A file the viewer's Vela Tunnel password is capped below: tapping it only shows `unavailableMessage`.
        var unavailable = false
        /// Torrentio files: the whole row (resolution, description, indicators).
        var entry: SourceMenuEntry? = nil
    }

    var sources: [Choice] = []
    var selectedSource = 0
    /// The title is on Recommended: that row is the selected one, not the file it happens to play.
    var recommendedSelected = false
    var sourceLabel = "Quality"
    var onSelectSource: (Int) -> Void = { _ in }
    /// The Recommended row was picked (the argument is the file it plays).
    var onSelectRecommended: (Int) -> Void = { _ in }
    /// The page about one file (its position in the list), for the info button.
    var sourceDetail: ((Int) -> SourceDetailModel?)?
    /// Why the "Unavailable" files can't be played (the password's cap).
    var unavailableMessage: String?

    var servers: [String] = []
    var selectedServer = 0
    var onSelectServer: (Int) -> Void = { _ in }

    var nextEpisodeLabel: String?
    var onNextEpisode: (() -> Void)?

    /// Japanese generated captions (and their English translation) are only
    /// offered for anime.
    var isAnime = false
}

/// Glass disc icon, used as a Menu label in the top bar.
private struct GlassIcon: View {
    let systemImage: String
    let size: CGFloat

    var body: some View {
        Image(systemName: systemImage)
            .font(.system(size: size * 0.4, weight: .semibold))
            .foregroundStyle(.white)
            .frame(width: size, height: size)
            .vixGlass(.regular, cornerRadius: 999)
            .frame(minWidth: 44, minHeight: 44)
            .contentShape(Rectangle())
    }
}

/// Small round glass button used in the top bar.
private struct GlassIconButton: View {
    let systemImage: String
    let size: CGFloat
    let label: String
    /// On-state for toggles (captions): a brighter disc behind the glyph.
    var isHighlighted = false
    let action: () -> Void
    @State private var taps = 0

    var body: some View {
        Button {
            taps += 1
            action()
        } label: {
            Image(systemName: systemImage)
                .font(.system(size: size * 0.42, weight: .semibold))
                .foregroundStyle(.white)
                .contentTransition(.symbolEffect(.replace))
                .symbolEffect(.bounce, value: taps)
                .frame(width: size, height: size)
                .background(Circle().fill(.white.opacity(isHighlighted ? 0.26 : 0)))
                .vixGlass(.regular, cornerRadius: 999)
                .animation(.easeOut(duration: 0.2), value: isHighlighted)
        }
        .buttonStyle(PlayerButtonStyle())
        .accessibilityLabel(label)
    }
}

/// Timeline. Thickens and shows a larger thumb while scrubbing.
private struct PlayerScrubber: View {
    @Bindable var playerManager: VideoPlayerManager
    let isFullscreen: Bool
    let onBegin: () -> Void
    let onEnd: () -> Void
    @State private var isSeeking = false
    @State private var seekPosition: Double = 0

    var body: some View {
        let duration = playerManager.duration
        let shown = isSeeking ? seekPosition : playerManager.currentTime
        VStack(spacing: 4) {
            GeometryReader { geo in
                let width = max(1, geo.size.width)
                let fraction = duration > 0 ? min(1, max(0, shown / duration)) : 0
                let barHeight: CGFloat = isSeeking ? 8 : 4
                let thumb: CGFloat = isSeeking ? 18 : 12
                ZStack(alignment: .leading) {
                    Capsule().fill(.white.opacity(0.25)).frame(height: barHeight)
                    Capsule().fill(.white).frame(width: width * fraction, height: barHeight)
                    Circle()
                        .fill(.white)
                        .frame(width: thumb, height: thumb)
                        .shadow(color: .black.opacity(0.35), radius: 3, y: 1)
                        .offset(x: min(max(0, width - thumb), width * fraction - thumb / 2))
                }
                .frame(width: width, height: 28)
                .contentShape(Rectangle())
                .gesture(
                    DragGesture(minimumDistance: 0)
                        .onChanged { value in
                            guard duration > 0 else { return }
                            if !isSeeking {
                                isSeeking = true
                                onBegin()
                                UISelectionFeedbackGenerator().selectionChanged()
                            }
                            seekPosition = min(1, max(0, value.location.x / width)) * duration
                        }
                        .onEnded { value in
                            guard duration > 0 else { return }
                            playerManager.seek(to: min(1, max(0, value.location.x / width)) * duration)
                            isSeeking = false
                            onEnd()
                        }
                )
                .animation(.spring(response: 0.15, dampingFraction: 0.85), value: isSeeking)
            }
            .frame(height: 28)

            HStack {
                Text(format(shown))
                Spacer()
                Text("-" + format(max(0, duration - shown)))
            }
            .font((isFullscreen ? Font.footnote : Font.caption2).monospacedDigit().weight(.medium))
            .foregroundStyle(.white.opacity(0.85))
            .contentTransition(.numericText())
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("Playback position")
        .accessibilityValue("\(format(shown)) of \(format(duration))")
        .accessibilityAdjustableAction { direction in
            switch direction {
            case .increment: playerManager.seekForward(10)
            case .decrement: playerManager.seekBackward(10)
            @unknown default: break
            }
        }
    }

    private func format(_ seconds: Double) -> String {
        guard seconds.isFinite else { return "--:--" }
        let s = Int(seconds)
        return s >= 3600 ? String(format: "%d:%02d:%02d", s / 3600, (s % 3600) / 60, s % 60)
                         : String(format: "%d:%02d", s / 60, s % 60)
    }
}

/// Pinch recognition belongs to the window, so the player's separate tap and
/// hold zones cannot swallow one of the two fingers. It only begins when both
/// touches are inside this player surface.
private struct PlayerPinchCapture: UIViewRepresentable {
    let isActive: Bool
    let onPinch: (PlayerPinchEvent) -> Void
    /// The parts of the player canvas outside the window's safe area (the
    /// notch / Dynamic Island strip), for the "clear of notch" zoom.
    let onSafeInsets: (UIEdgeInsets) -> Void

    func makeCoordinator() -> Coordinator { Coordinator() }

    func makeUIView(context: Context) -> AttachmentView {
        let view = AttachmentView()
        view.coordinator = context.coordinator
        context.coordinator.view = view
        return view
    }

    func updateUIView(_ view: AttachmentView, context: Context) {
        context.coordinator.isActive = isActive
        context.coordinator.onPinch = onPinch
        view.onSafeInsets = onSafeInsets
        context.coordinator.attach(to: view.window)
        view.reportSafeInsets()
    }

    static func dismantleUIView(_ view: AttachmentView, coordinator: Coordinator) {
        coordinator.attach(to: nil)
        view.coordinator = nil
    }

    final class AttachmentView: UIView {
        weak var coordinator: Coordinator?
        var onSafeInsets: ((UIEdgeInsets) -> Void)?
        private var lastInsets: UIEdgeInsets?

        override func didMoveToWindow() {
            super.didMoveToWindow()
            coordinator?.attach(to: window)
            reportSafeInsets()
        }

        override func layoutSubviews() {
            super.layoutSubviews()
            reportSafeInsets()
        }

        override func safeAreaInsetsDidChange() {
            super.safeAreaInsetsDidChange()
            reportSafeInsets()
        }

        /// How far the window's safe area reaches into this view on each
        /// side. The view fills the player canvas, so in fullscreen these are
        /// the notch / Dynamic Island and home indicator strips. Reported on
        /// the next main-actor turn so the zoom isn't changed mid-layout.
        func reportSafeInsets() {
            guard let window, bounds.width > 0, bounds.height > 0 else { return }
            let frame = convert(bounds, to: window)
            let safe = window.bounds.inset(by: window.safeAreaInsets)
            let insets = UIEdgeInsets(top: max(0, safe.minY - frame.minY),
                                      left: max(0, safe.minX - frame.minX),
                                      bottom: max(0, frame.maxY - safe.maxY),
                                      right: max(0, frame.maxX - safe.maxX))
            guard insets != lastInsets else { return }
            lastInsets = insets
            Task { @MainActor [weak self] in self?.onSafeInsets?(insets) }
        }
    }

    final class Coordinator: NSObject, UIGestureRecognizerDelegate {
        weak var view: UIView?
        private weak var attachedWindow: UIWindow?
        var isActive = true
        var onPinch: ((PlayerPinchEvent) -> Void)?
        private lazy var recognizer: UIPinchGestureRecognizer = {
            let gesture = UIPinchGestureRecognizer(target: self, action: #selector(handle(_:)))
            gesture.cancelsTouchesInView = false
            gesture.delegate = self
            return gesture
        }()

        func attach(to window: UIWindow?) {
            guard attachedWindow !== window else { return }
            attachedWindow?.removeGestureRecognizer(recognizer)
            attachedWindow = window
            window?.addGestureRecognizer(recognizer)
        }

        private var lastRefusalLog = Date.distantPast

        func gestureRecognizerShouldBegin(_ gestureRecognizer: UIGestureRecognizer) -> Bool {
            guard isActive, let view, view.window != nil, gestureRecognizer.numberOfTouches >= 2 else {
                refuse("inactive, detached or fewer than two touches")
                return false
            }
            let inside = view.bounds.contains(gestureRecognizer.location(ofTouch: 0, in: view)) &&
                view.bounds.contains(gestureRecognizer.location(ofTouch: 1, in: view))
            if !inside { refuse("touches outside the player (\(Int(view.bounds.width))×\(Int(view.bounds.height)))") }
            return inside
        }

        /// Kept in the Player log (at most one line every few seconds) so a pinch that does nothing can be explained.
        private func refuse(_ reason: String) {
            guard Date().timeIntervalSince(lastRefusalLog) > 4 else { return }
            lastRefusalLog = Date()
            RemuxLog.shared.add("pinch not started: \(reason)")
        }

        /// The tap, double-tap and hold zones are SwiftUI gestures; by default the first gesture to start keeps
        /// the others from starting, which stopped a pinch that began over the left or right zone.
        func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer,
                               shouldRecognizeSimultaneouslyWith other: UIGestureRecognizer) -> Bool {
            true
        }

        /// Reports the scale change since the last event and resets the
        /// recognizer to 1, so the player can re-anchor when the centroid
        /// jumps (a finger lifting) without a scale jump. The scale already
        /// gathered before `.began` is dropped so zoom starts smoothly.
        @objc private func handle(_ gesture: UIPinchGestureRecognizer) {
            guard let view else { return }
            let delta: CGFloat = gesture.state == .changed ? gesture.scale : 1
            gesture.scale = 1
            onPinch?(PlayerPinchEvent(state: gesture.state,
                                      scaleDelta: delta,
                                      location: gesture.location(in: view),
                                      size: view.bounds.size,
                                      touches: gesture.numberOfTouches))
        }
    }
}

/// UIViewRepresentable wrapper for AVPlayerLayer
struct VideoPlayerLayer: UIViewRepresentable {
    let player: AVPlayer?
    let isFullscreen: Bool
    var fillsFrame: Bool = false
    var manager: VideoPlayerManager? = nil
    
    func makeUIView(context: Context) -> PlayerUIView {
        let view = PlayerUIView(player: player, isFullscreen: isFullscreen, fillsFrame: fillsFrame)
        view.manager = manager
        view.attachPictureInPicture()
        return view
    }
    
    func updateUIView(_ uiView: PlayerUIView, context: Context) {
        uiView.manager = manager
        uiView.isFullscreen = isFullscreen
        uiView.fillsFrame = fillsFrame
        uiView.player = player
    }

    static func dismantleUIView(_ uiView: PlayerUIView, coordinator: ()) {
        uiView.removeBackgroundObserver()
    }
    
    final class PlayerUIView: UIView {
        private var playerLayer: AVPlayerLayer?
        private var pictureInPictureController: AVPictureInPictureController?
        private var backgroundObserver: NSObjectProtocol?
        var isFullscreen: Bool
        var fillsFrame: Bool {
            didSet { playerLayer?.videoGravity = fillsFrame ? .resizeAspectFill : .resizeAspect }
        }
        
        var player: AVPlayer? {
            didSet {
                if player !== oldValue {
                    setupPlayerLayer()
                }
            }
        }
        
        init(player: AVPlayer?, isFullscreen: Bool, fillsFrame: Bool) {
            self.player = player
            self.isFullscreen = isFullscreen
            self.fillsFrame = fillsFrame
            super.init(frame: .zero)
            setupPlayerLayer()
        }
        
        required init?(coder: NSCoder) {
            fatalError("init(coder:) has not been implemented")
        }
        
        private func setupPlayerLayer() {
            if let backgroundObserver {
                NotificationCenter.default.removeObserver(backgroundObserver)
                self.backgroundObserver = nil
            }
            pictureInPictureController = nil
            playerLayer?.removeFromSuperlayer()
            playerLayer = nil
            
            guard let player else { return }
            
            let layer = AVPlayerLayer(player: player)
            layer.videoGravity = fillsFrame ? .resizeAspectFill : .resizeAspect
            layer.frame = bounds
            self.layer.addSublayer(layer)
            self.playerLayer = layer
            attachPictureInPicture()
        }

        weak var manager: VideoPlayerManager?

        /// Manual Picture in Picture only (the PiP button). It never starts
        /// by itself when leaving the app.
        func attachPictureInPicture() {
            guard let playerLayer, AVPictureInPictureController.isPictureInPictureSupported() else { return }
            if pictureInPictureController?.playerLayer !== playerLayer {
                let controller = AVPictureInPictureController(playerLayer: playerLayer)
                controller?.canStartPictureInPictureAutomaticallyFromInline = false
                pictureInPictureController = controller
            }
            if let controller = pictureInPictureController { manager?.attach(pictureInPicture: controller) }
        }

        func removeBackgroundObserver() {
            if let backgroundObserver {
                NotificationCenter.default.removeObserver(backgroundObserver)
                self.backgroundObserver = nil
            }
        }
        
        override func layoutSubviews() {
            super.layoutSubviews()
            playerLayer?.frame = bounds
        }
    }
}

private struct CaptionPicker: View {
    @Bindable var playerManager: VideoPlayerManager
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            List {
                Button {
                    playerManager.selectSubtitle(at: nil)
                    playerManager.selectExternalSubtitle(at: nil)
                    dismiss()
                } label: {
                    HStack {
                        Text("Off")
                        Spacer()
                        if playerManager.selectedSubtitleIndex == nil && playerManager.selectedExternalSubtitleIndex == nil {
                            Image(systemName: "checkmark")
                                .foregroundStyle(.tint)
                        }
                    }
                }
                ForEach(Array(playerManager.embeddedSubtitleNames.enumerated()), id: \.offset) { index, name in
                    Button {
                        playerManager.selectSubtitle(at: index)
                        dismiss()
                    } label: {
                        HStack {
                            Text(name)
                            Spacer()
                            if playerManager.selectedSubtitleIndex == index {
                                Image(systemName: "checkmark")
                                    .foregroundStyle(.tint)
                            }
                        }
                    }
                }
                ForEach(Array(playerManager.externalSubtitles.enumerated()), id: \.offset) { index, track in
                    Button {
                        playerManager.selectExternalSubtitle(at: index)
                        dismiss()
                    } label: {
                        HStack {
                            Text(track.label)
                            Spacer()
                            if playerManager.selectedExternalSubtitleIndex == index {
                                Image(systemName: "checkmark")
                                    .foregroundStyle(.tint)
                            }
                        }
                    }
                }
            }
            .navigationTitle("Captions")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button("Done") { dismiss() }
                }
            }
        }
    }
}

/// Renders the current caption in Vela's own caption style (Settings ›
/// Playback › Caption Style, or the player's Settings panel).
struct CaptionOverlay: View {
    @Bindable var playerManager: VideoPlayerManager
    var bottomInset: CGFloat = 14
    @AppStorage(CaptionOverlay.diagnosticsKey) private var showDiagnostics = false

    static let diagnosticsKey = "vela_caption_diagnostics"

    var body: some View {
        VStack {
            if showDiagnostics, let diagnostics = playerManager.captionDiagnostics {
                Text(diagnostics)
                    .font(.caption2.monospacedDigit().weight(.medium))
                    .foregroundStyle(.white)
                    .padding(.horizontal, 8)
                    .padding(.vertical, 4)
                    .background(.black.opacity(0.6), in: RoundedRectangle(cornerRadius: 6))
                    .padding(.top, 52)
                    .padding(.horizontal, 12)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            Spacer()
            if playerManager.currentCaption == nil, let status = playerManager.generatedCaptionStatus {
                Text(status)
                    .font(.caption2.weight(.medium))
                    .foregroundStyle(.white.opacity(0.85))
                    .multilineTextAlignment(.center)
                    .padding(.horizontal, 10)
                    .padding(.vertical, 4)
                    .background(.black.opacity(0.45), in: RoundedRectangle(cornerRadius: 6, style: .continuous))
                    .padding(.horizontal, 24)
                    .padding(.bottom, bottomInset)
            }
            if let caption = playerManager.currentCaption {
                StyledCaptionText(text: caption)
                    .padding(.horizontal, 24)
                    .padding(.bottom, bottomInset)
                    .accessibilityLabel("Caption: \(caption)")
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .allowsHitTesting(false)
    }
}

/// Caption text scale; matches the desktop's caption size choices.
enum CaptionSize: Double, CaseIterable, Identifiable {
    case tiny = 0.5, extraSmall = 0.65, small = 0.8, medium = 1.0, large = 1.3, extraLarge = 1.6
    static let storageKey = "vixsrc_live_caption_scale"
    var id: Double { rawValue }
    var label: String {
        switch self {
        case .tiny: return "Tiny"
        case .extraSmall: return "Extra Small"
        case .small: return "Small"
        case .medium: return "Medium"
        case .large: return "Large"
        case .extraLarge: return "Extra Large"
        }
    }
}

/// Press feedback for every player control: a springy shrink and dim.
struct PlayerButtonStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .foregroundStyle(.white)
            .frame(minWidth: 44, minHeight: 44)
            .contentShape(Rectangle())
            .scaleEffect(configuration.isPressed ? 0.86 : 1)
            .opacity(configuration.isPressed ? 0.75 : 1)
            .animation(.spring(response: 0.12, dampingFraction: 0.7), value: configuration.isPressed)
    }
}
