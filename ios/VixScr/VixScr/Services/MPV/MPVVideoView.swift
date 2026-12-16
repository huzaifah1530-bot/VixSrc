import SwiftUI
import UIKit
import QuartzCore

/// MoltenVK sometimes sets a 1×1 drawable to finish presenting a frame,
/// which flickers or sticks (mpv-player/mpv#13651); ignore those.
final class MPVMetalLayer: CAMetalLayer {
    override var drawableSize: CGSize {
        get { super.drawableSize }
        set {
            if Int(newValue.width) > 1 && Int(newValue.height) > 1 { super.drawableSize = newValue }
        }
    }
}

/// The surface mpv draws into. There is one per playing file, and mpv can
/// only draw into one layer, so the inline player, the fullscreen player and
/// the mini player take turns showing it: the most recent one on screen holds it.
final class MPVVideoView: UIView {
    let metalLayer = MPVMetalLayer()
    private var hosts: [WeakHost] = []
    private var readyActions: [UUID: () -> Void] = [:]
    /// Called a moment after the surface settles at a new size, so mpv can draw a paused frame again.
    var onDrawableResize: (() -> Void)?
    private var lastDrawableSize: CGSize = .zero
    private var resizeTask: Task<Void, Never>?
    private var isReady: Bool { window != nil && bounds.width > 1 && bounds.height > 1 }

    private struct WeakHost { weak var view: UIView? }

    init() {
        super.init(frame: .zero)
        backgroundColor = .black
        isUserInteractionEnabled = false
        autoresizingMask = [.flexibleWidth, .flexibleHeight]
        metalLayer.framebufferOnly = true
        metalLayer.backgroundColor = UIColor.black.cgColor
        metalLayer.contentsGravity = .resizeAspect
        // Lets HDR files (PQ swapchain from mpv's colour-space hint) show in HDR.
        metalLayer.wantsExtendedDynamicRangeContent = true
        layer.addSublayer(metalLayer)
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

    override func layoutSubviews() {
        super.layoutSubviews()
        let scale = window?.screen.nativeScale ?? traitCollection.displayScale
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        metalLayer.contentsScale = scale
        metalLayer.frame = bounds
        let drawableSize = CGSize(width: bounds.width * scale, height: bounds.height * scale)
        metalLayer.drawableSize = drawableSize
        CATransaction.commit()
        if drawableSize != lastDrawableSize, drawableSize.width > 1, drawableSize.height > 1 {
            lastDrawableSize = drawableSize
            // Wait until a rotation has finished rather than redrawing at every step of it.
            resizeTask?.cancel()
            resizeTask = Task { @MainActor [weak self] in
                try? await Task.sleep(nanoseconds: 250_000_000)
                guard !Task.isCancelled else { return }
                self?.onDrawableResize?()
            }
        }
        if isReady, !readyActions.isEmpty {
            let actions = readyActions.values
            readyActions = [:]
            actions.forEach { $0() }
        }
    }

    /// Runs `action` once the surface is on screen with a real size (mpv
    /// sets up its swapchain from it when the file opens), or after 1.5 s.
    func whenReady(_ action: @escaping () -> Void) {
        if isReady { action(); return }
        let id = UUID()
        readyActions[id] = action
        Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: 1_500_000_000)
            self?.runReadyAction(id)
        }
    }

    private func runReadyAction(_ id: UUID) {
        readyActions.removeValue(forKey: id)?()
    }

    func hostAppeared(_ host: UIView) {
        hosts.removeAll { $0.view == nil || $0.view === host }
        hosts.append(WeakHost(view: host))
        adoptOwner()
    }

    func hostDisappeared(_ host: UIView) {
        hosts.removeAll { $0.view == nil || $0.view === host }
        adoptOwner()
    }

    private func adoptOwner() {
        guard let owner = hosts.last(where: { $0.view?.window != nil })?.view else { return }
        if superview !== owner {
            removeFromSuperview()
            owner.addSubview(self)
        }
        frame = owner.bounds
        setNeedsLayout()
    }
}

/// Shows the manager's mpv surface in SwiftUI.
struct MPVVideoHost: UIViewRepresentable {
    let video: MPVVideoView

    func makeUIView(context: Context) -> Container {
        let container = Container()
        container.video = video
        return container
    }

    func updateUIView(_ uiView: Container, context: Context) {
        uiView.video = video
    }

    static func dismantleUIView(_ uiView: Container, coordinator: ()) {
        uiView.video = nil
    }

    final class Container: UIView {
        var video: MPVVideoView? {
            didSet {
                guard video !== oldValue else { return }
                oldValue?.hostDisappeared(self)
                if window != nil { video?.hostAppeared(self) }
            }
        }

        override init(frame: CGRect) {
            super.init(frame: frame)
            backgroundColor = .black
            isUserInteractionEnabled = false
            clipsToBounds = true
        }

        required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

        override func didMoveToWindow() {
            super.didMoveToWindow()
            if window != nil { video?.hostAppeared(self) } else { video?.hostDisappeared(self) }
        }
    }
}

/// The playing video, whichever engine plays it.
struct PlayerVideoSurface: View {
    let manager: VideoPlayerManager
    let isFullscreen: Bool
    var fillsFrame = false
    /// Picture in Picture is only offered by the main player.
    var attachesPictureInPicture = true

    var body: some View {
        if let video = manager.mpvView {
            MPVVideoHost(video: video)
        } else {
            VideoPlayerLayer(player: manager.player, isFullscreen: isFullscreen, fillsFrame: fillsFrame,
                             manager: attachesPictureInPicture ? manager : nil)
        }
    }
}
