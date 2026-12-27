import SwiftUI

/// Server and source (or quality, on Anime) under the player, in one bar split by a hairline, each half opening its
/// own picker. When only one of them has a choice, it takes the whole bar. One quiet surface instead of a stack of
/// rows, so the page reads as the video first and its options second.
struct PlayerChoiceBar<First: View, Second: View>: View {
    let first: First?
    let second: Second?

    var body: some View {
        if first != nil || second != nil {
            HStack(spacing: 0) {
                if let first { first }
                if first != nil, second != nil {
                    Rectangle()
                        .fill(Color.white.opacity(0.12))
                        .frame(width: 1, height: 24)
                        .accessibilityHidden(true)
                }
                if let second { second }
            }
            .background { PlayerPageSurface() }
        }
    }
}

/// One half of `PlayerChoiceBar`: "Server  Vela Tunnel ⌃⌄". The value is what's chosen; the label only says what it
/// is, so it is quieter. Where both don't fit on one line, the label sits small above the value.
struct ChoiceSegment<Items: View>: View {
    let label: String
    let value: String
    private let items: Items?
    private let action: (() -> Void)?

    /// Opens a menu of `menu`'s buttons.
    init(label: String, value: String, @ViewBuilder menu: () -> Items) {
        self.label = label
        self.value = value
        self.items = menu()
        self.action = nil
    }

    var body: some View {
        Group {
            if let items {
                Menu { items } label: { content }
            } else if let action {
                Button(action: action) { content }
                    .buttonStyle(SegmentPressStyle())
            }
        }
        .accessibilityLabel("\(label), \(value)")
    }

    private var content: some View {
        ViewThatFits(in: .horizontal) {
            HStack(spacing: 6) {
                Text(label)
                    .foregroundStyle(VixTheme.secondaryText)
                Text(value)
                    .foregroundStyle(VixTheme.primaryText)
                chevron
                Spacer(minLength: 0)
            }
            .font(.subheadline.weight(.semibold))
            .lineLimit(1)
            .fixedSize(horizontal: true, vertical: false)

            VStack(alignment: .leading, spacing: 1) {
                Text(label)
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(VixTheme.secondaryText)
                HStack(spacing: 4) {
                    Text(value)
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(VixTheme.primaryText)
                        .truncationMode(.middle)
                    chevron
                }
                .lineLimit(1)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .padding(.horizontal, 14)
        .frame(maxWidth: .infinity, minHeight: 52, alignment: .leading)
        .contentShape(Rectangle())
    }

    private var chevron: some View {
        Image(systemName: "chevron.up.chevron.down")
            .font(.caption2.weight(.bold))
            .foregroundStyle(VixTheme.secondaryText)
            .accessibilityHidden(true)
    }
}

extension ChoiceSegment where Items == EmptyView {
    /// Runs `action` (a picker sheet).
    init(label: String, value: String, action: @escaping () -> Void) {
        self.label = label
        self.value = value
        self.items = nil
        self.action = action
    }
}

/// A half of the bar dims a little while pressed, like a system control.
private struct SegmentPressStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .opacity(configuration.isPressed ? 0.6 : 1)
            .animation(.easeOut(duration: VixTheme.Motion.fast), value: configuration.isPressed)
    }
}

/// The surface behind the player page's bar and rows: Liquid Glass where there is some, otherwise a faint fill with a
/// hairline edge, lit along the top. Matches the action buttons (`CapsuleGlassButtonStyle`).
struct PlayerPageSurface: View {
    var cornerRadius: CGFloat = VixTheme.Radius.medium
    @Environment(\.glassFidelity) private var fidelity

    private var shape: RoundedRectangle { RoundedRectangle(cornerRadius: cornerRadius, style: .continuous) }

    var body: some View {
        #if compiler(>=6.2)
        if #available(iOS 26.0, *), fidelity == .full {
            shape.fill(.clear).glassEffect(.regular.tint(Color.white.opacity(0.05)), in: .rect(cornerRadius: cornerRadius))
        } else {
            fallback
        }
        #else
        fallback
        #endif
    }

    @ViewBuilder private var fallback: some View {
        if fidelity == .opaque {
            shape.fill(VixTheme.surface).overlay(shape.strokeBorder(VixTheme.hairline, lineWidth: 1))
        } else {
            shape.fill(Color.white.opacity(0.07))
                .overlay(shape.strokeBorder(Color.white.opacity(0.1), lineWidth: 1))
                .vixEdge(cornerRadius: cornerRadius)
        }
    }
}
