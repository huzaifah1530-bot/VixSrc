import SwiftUI

/// The favourite toggle beside a Play button: a square glass button, white heart, filled when the title is a
/// favourite. A light tap of haptics on every toggle (DESIGN.md, Haptics).
struct FavoriteButton: View {
    var isFavorite: Bool
    var action: () -> Void

    @Environment(\.glassFidelity) private var fidelity
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var pressedHeart = false
    @State private var taps = 0

    var body: some View {
        Button(action: handleTap) {
            Image(systemName: isFavorite ? "heart.fill" : "heart")
                .font(.headline)
                .foregroundStyle(VixTheme.primaryText)
                .scaleEffect(pressedHeart ? 1.15 : 1.0)
                .frame(width: 50, height: 50)
                .contentShape(RoundedRectangle(cornerRadius: VixTheme.Radius.medium, style: .continuous))
        }
        .buttonStyle(IconGlassButtonStyle(isActive: isFavorite, fidelity: fidelity))
        .sensoryFeedback(.impact(weight: .light), trigger: taps)
        .accessibilityLabel(isFavorite ? "Remove from Favourites" : "Add to Favourites")
    }

    private func handleTap() {
        taps += 1
        action()
        guard !reduceMotion, fidelity != .opaque else { return }
        withAnimation(VixTheme.Motion.press) { pressedHeart = true }
        Task { @MainActor in
            try? await Task.sleep(for: .milliseconds(140))
            withAnimation(VixTheme.Motion.press) { pressedHeart = false }
        }
    }
}

// MARK: - Shared glass button styles

/// A square glass icon button (rounded corners, not a circle: DESIGN.md keeps fully round for switches, avatars,
/// progress, dots and the round play button).
struct IconGlassButtonStyle: ButtonStyle {
    var isActive: Bool = false
    var fidelity: GlassFidelity = .full

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .background { GlassButtonBackground(isActive: isActive, fidelity: fidelity, cornerRadius: VixTheme.Radius.medium) }
            .opacity(configuration.isPressed ? 0.7 : 1.0)
            .animation(.easeOut(duration: VixTheme.Motion.fast), value: configuration.isPressed)
    }
}

/// A circular glass button. Kept for any caller that wants a round control (the round play button).
struct CircleGlassButtonStyle: ButtonStyle {
    var isActive: Bool = false
    var fidelity: GlassFidelity = .full

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .background { background }
            .opacity(configuration.isPressed ? 0.7 : 1.0)
            .animation(.easeOut(duration: VixTheme.Motion.fast), value: configuration.isPressed)
    }

    @ViewBuilder
    private var background: some View {
        #if compiler(>=6.2)
        if #available(iOS 26.0, *), fidelity == .full {
            Circle()
                .glassEffect(
                    isActive
                        ? .regular.tint(Color.white.opacity(0.28)).interactive()
                        : .regular.tint(Color.white.opacity(0.08)).interactive(),
                    in: .circle
                )
        } else {
            fallback
        }
        #else
        fallback
        #endif
    }

    private var fallback: some View {
        Circle()
            .fill(isActive ? Color.white.opacity(0.24) : Color.white.opacity(0.14))
            .overlay(Circle().strokeBorder(isActive ? Color.white.opacity(0.32) : VixTheme.hairline, lineWidth: 1))
    }
}

/// The player's and Downloads' action buttons (Favourite, Download, Watch Together…). The name is kept for its
/// callers; the shape is a rounded rectangle, not a capsule.
struct CapsuleGlassButtonStyle: ButtonStyle {
    var isActive: Bool = false
    var fidelity: GlassFidelity = .full
    /// Three to a row (the player page's Reload, Favourite and Download): less padding, one line that shrinks a little
    /// before it would wrap.
    var compact = false

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.subheadline.weight(.semibold))
            .lineLimit(compact ? 1 : nil)
            .minimumScaleFactor(compact ? 0.8 : 1)
            .foregroundStyle(VixTheme.primaryText)
            .padding(.horizontal, compact ? 8 : 16)
            .padding(.vertical, 12)
            .frame(maxWidth: .infinity)
            .frame(minHeight: 44)
            .background { GlassButtonBackground(isActive: isActive, fidelity: fidelity, cornerRadius: VixTheme.Radius.medium) }
            .contentShape(RoundedRectangle(cornerRadius: VixTheme.Radius.medium, style: .continuous))
            .opacity(configuration.isPressed ? 0.7 : 1.0)
            .animation(.easeOut(duration: VixTheme.Motion.fast), value: configuration.isPressed)
    }
}

/// Glass behind a rounded-rectangle button. Selected is a brighter white tint, never blue.
private struct GlassButtonBackground: View {
    var isActive: Bool
    var fidelity: GlassFidelity
    var cornerRadius: CGFloat

    private var shape: RoundedRectangle {
        RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
    }

    var body: some View {
        #if compiler(>=6.2)
        if #available(iOS 26.0, *), fidelity == .full {
            shape
                .fill(.clear)
                .glassEffect(
                    isActive
                        ? .regular.tint(Color.white.opacity(0.28)).interactive()
                        : .regular.tint(Color.white.opacity(0.07)).interactive(),
                    in: .rect(cornerRadius: cornerRadius)
                )
        } else {
            fallback
        }
        #else
        fallback
        #endif
    }

    @ViewBuilder
    private var fallback: some View {
        switch fidelity {
        case .opaque:
            shape
                .fill(isActive ? VixTheme.surfaceRaised : VixTheme.surface)
                .overlay(shape.strokeBorder(isActive ? Color.white.opacity(0.32) : VixTheme.hairline, lineWidth: 1))
        default:
            shape
                .fill(isActive ? Color.white.opacity(0.22) : Color.white.opacity(0.1))
                .overlay(shape.strokeBorder(isActive ? Color.white.opacity(0.32) : Color.white.opacity(0.18), lineWidth: 1))
        }
    }
}
