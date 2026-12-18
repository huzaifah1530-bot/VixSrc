import SwiftUI

/// One line of text that, when it doesn't fit, slowly scrolls to its end and back instead of being cut off.
struct MarqueeText: View {
    let text: String
    var font: Font = .body

    @State private var boxWidth: CGFloat = 0
    @State private var textWidth: CGFloat = 0
    @State private var offset: CGFloat = 0
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private struct Measure: Hashable {
        let text: String
        let boxWidth: CGFloat
        let textWidth: CGFloat
    }

    /// Points a second.
    private static let speed: Double = 30

    var body: some View {
        // The invisible copy takes the room the line gets (as wide as it needs, at most what's offered); the
        // visible copy is as wide as it really is, drawn from the left edge and clipped to that room.
        Text(text)
            .font(font)
            .lineLimit(1)
            .opacity(0)
            .accessibilityHidden(true)
            .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { boxWidth = $0 }
            .overlay(alignment: .leading) {
                Text(text)
                    .font(font)
                    .lineLimit(1)
                    .fixedSize()
                    .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { textWidth = $0 }
                    .offset(x: offset)
            }
            .clipped()
            .task(id: Measure(text: text, boxWidth: boxWidth, textWidth: textWidth)) { await scroll() }
    }

    private func scroll() async {
        offset = 0
        let overflow = textWidth - boxWidth
        guard !reduceMotion, boxWidth > 0, overflow > 2 else { return }
        let travel = Double(overflow) / Self.speed
        while !Task.isCancelled {
            try? await Task.sleep(for: .seconds(1.5))
            if Task.isCancelled { return }
            withAnimation(.linear(duration: travel)) { offset = -overflow }
            try? await Task.sleep(for: .seconds(travel + 1.2))
            if Task.isCancelled { return }
            withAnimation(.linear(duration: travel)) { offset = 0 }
            try? await Task.sleep(for: .seconds(travel))
        }
    }
}

/// A source's description with its bitrate fixed at the right: the description scrolls when it doesn't fit,
/// the bitrate always stays in view.
struct SourceRowLabel: View {
    let title: String
    let trailing: String?
    var font: Font = .body

    var body: some View {
        HStack(spacing: 10) {
            MarqueeText(text: title, font: font)
            Spacer(minLength: 0)
            if let trailing {
                Text(trailing)
                    .font(.subheadline.weight(.semibold).monospacedDigit())
                    .opacity(0.65)
                    .lineLimit(1)
                    .fixedSize()
                    .layoutPriority(1)
            }
        }
    }
}
