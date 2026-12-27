import SwiftUI

/// The notice at the top of the player while captions from the web are being synced with the playing file, with
/// about how long it will take, and for a moment once they are (or couldn't be). One pill throughout: what it says
/// changes in place, so it never pops out and back in between "syncing" and "synced". A seek that only checks the
/// timing again keeps the captions synced, so it shows nothing.
struct CaptionSyncNotice: View {
    let playerManager: VideoPlayerManager

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    /// How it ended, shown for a moment before the pill goes.
    @State private var outcome: Outcome?
    /// The first time estimate, so the ring shows how much of the wait is behind.
    @State private var firstETA: Double?
    @State private var hiding: Task<Void, Never>?

    private enum Outcome: Equatable { case synced, unsure }

    private var listening: Bool { playerManager.captionSync == .listening }

    var body: some View {
        ZStack {
            if listening || outcome != nil {
                pill
                    .transition(.move(edge: .top).combined(with: .opacity).combined(with: .scale(scale: 0.9, anchor: .top)))
            }
        }
        .animation(reduceMotion ? .easeOut(duration: VixTheme.Motion.base) : .spring(duration: 0.45, bounce: 0.18),
                   value: listening || outcome != nil)
        .onChange(of: playerManager.captionSync) { old, new in
            hiding?.cancel()
            switch new {
            case .listening:
                outcome = nil
                firstETA = nil
            case .synced where old == .listening:
                finish(.synced, after: 2.6)
            case .unsure where old == .listening:
                finish(.unsure, after: 4)
            default:
                outcome = nil
            }
        }
        .onChange(of: playerManager.captionSyncETA) { _, eta in
            if firstETA == nil, let eta, eta > 0 { firstETA = eta }
        }
    }

    private func finish(_ result: Outcome, after seconds: Double) {
        withAnimation(.easeOut(duration: VixTheme.Motion.base)) { outcome = result }
        hiding = Task { @MainActor in
            try? await Task.sleep(for: .seconds(seconds))
            guard !Task.isCancelled else { return }
            outcome = nil
        }
    }

    private var pill: some View {
        HStack(spacing: 10) {
            indicator
                .frame(width: 18, height: 18)
            VStack(alignment: .leading, spacing: 1) {
                Text(title)
                    .font(.footnote.weight(.semibold))
                    .foregroundStyle(.white)
                Text(detail)
                    .font(.caption2.monospacedDigit())
                    .foregroundStyle(.white.opacity(0.62))
                    .contentTransition(.numericText(countsDown: true))
            }
            .animation(.easeOut(duration: VixTheme.Motion.base), value: detail)
        }
        .padding(.leading, 12)
        .padding(.trailing, 16)
        .padding(.vertical, 8)
        .vixGlass(.strong, cornerRadius: VixTheme.Radius.medium)
        .vixShadow(.medium)
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(.updatesFrequently)
    }

    private var title: String {
        switch outcome {
        case .synced: return "Captions synced"
        case .unsure: return "Couldn’t sync captions"
        case nil: return "Syncing captions"
        }
    }

    private var detail: String {
        switch outcome {
        case .synced:
            if case .synced(let shift, _, _, _) = playerManager.captionSync, abs(shift) >= 0.05 {
                return "Moved \(CaptionTiming.describe(shift).lowercased())"
            }
            return "Already in time"
        case .unsure:
            return "Playing them as downloaded"
        case nil:
            guard let eta = playerManager.captionSyncETA else {
                return playerManager.captionSyncName.map { "\($0) · as it plays" } ?? "As it plays"
            }
            return Self.etaText(eta)
        }
    }

    @ViewBuilder
    private var indicator: some View {
        switch outcome {
        case .synced:
            Image(systemName: "checkmark.circle.fill")
                .font(.system(size: 17, weight: .semibold))
                .foregroundStyle(VixTheme.success)
                .transition(.scale(scale: 0.5).combined(with: .opacity))
        case .unsure:
            Image(systemName: "exclamationmark.circle.fill")
                .font(.system(size: 17, weight: .semibold))
                .foregroundStyle(VixTheme.warning)
                .transition(.scale(scale: 0.5).combined(with: .opacity))
        case nil:
            // Fills as the wait goes by; a quiet spinner while it can't tell (paused before the minutes it needs).
            if let eta = playerManager.captionSyncETA, let firstETA, firstETA > 0 {
                let done = min(0.95, max(0.06, 1 - eta / firstETA))
                ZStack {
                    Circle().stroke(.white.opacity(0.18), lineWidth: 2)
                    Circle()
                        .trim(from: 0, to: done)
                        .stroke(.white, style: StrokeStyle(lineWidth: 2, lineCap: .round))
                        .rotationEffect(.degrees(-90))
                        .animation(.linear(duration: 2), value: done)
                }
                .padding(1)
            } else {
                ProgressView()
                    .controlSize(.mini)
                    .tint(.white)
            }
        }
    }

    /// "A few seconds", "About 20 s", "About 2 min".
    static func etaText(_ seconds: Double) -> String {
        if seconds < 6 { return "A few seconds" }
        if seconds < 90 { return "About \(Int((seconds / 5).rounded()) * 5) s" }
        return "About \(Int((seconds / 60).rounded())) min"
    }
}
