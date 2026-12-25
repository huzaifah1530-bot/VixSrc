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

// MARK: - Source list row (resolution, description and bitrate, indicators, info button)

extension Color {
    /// The colour of a rating: 4 is green, 3 yellow, 2 orange, 1 red.
    static func rating(_ level: Int) -> Color {
        switch level {
        case 4: return .green
        case 3: return .yellow
        case 2: return .orange
        default: return .red
        }
    }
}

/// Four bars, the first `level` lit.
struct QualityGlyph: View {
    let level: Int
    var estimated = false

    var body: some View {
        HStack(alignment: .bottom, spacing: 1.5) {
            ForEach(0..<4, id: \.self) { bar in
                RoundedRectangle(cornerRadius: 1)
                    .fill(bar < level ? Color.rating(level) : Color.gray.opacity(0.35))
                    .frame(width: 3, height: CGFloat(4 + bar * 3))
            }
        }
        .frame(width: 16, height: 13, alignment: .bottom)
        .opacity(estimated ? 0.6 : 1)
        .accessibilityHidden(true)
    }
}

/// A gauge whose needle swings further the lighter the file is.
struct SpeedGlyph: View {
    let level: Int

    private var symbol: String {
        ["gauge.with.dots.needle.0percent", "gauge.with.dots.needle.33percent",
         "gauge.with.dots.needle.67percent", "gauge.with.dots.needle.100percent"][max(1, min(level, 4)) - 1]
    }

    var body: some View {
        Image(systemName: symbol)
            .font(.system(size: 12, weight: .semibold))
            .foregroundStyle(Color.rating(level))
            .accessibilityHidden(true)
    }
}

/// The indicators of one file, with words so colour isn't the only signal.
struct SourceBadges: View {
    let quality: Int
    var qualityEstimated = false
    let speed: Int?
    /// Nil leaves the segments badge out.
    var segments: Bool?
    var onDark = false

    private var spoken: String {
        var parts = ["Quality \(SourceRating.qualityWords[quality - 1])"]
        if let speed { parts.append("speed \(SourceRating.speedWords[speed - 1])") }
        if let segments { parts.append(segments ? "segments supported" : "segments not supported") }
        return parts.joined(separator: ", ")
    }

    var body: some View {
        HStack(spacing: 6) {
            badge(Color.rating(quality)) {
                QualityGlyph(level: quality, estimated: qualityEstimated)
                Text((qualityEstimated ? "~" : "") + SourceRating.qualityWords[quality - 1])
            }
            if let speed {
                badge(Color.rating(speed)) {
                    SpeedGlyph(level: speed)
                    Text(SourceRating.speedWords[speed - 1])
                }
            }
            if let segments {
                badge(segments ? .green : Color.gray) {
                    Image(systemName: segments ? "forward.end.alt.fill" : "forward.end.alt")
                        .font(.system(size: 10, weight: .semibold))
                    Text(segments ? "Segments" : "No segments").strikethrough(!segments)
                }
            }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(spoken)
    }

    private func badge<Content: View>(_ color: Color, @ViewBuilder _ content: () -> Content) -> some View {
        HStack(spacing: 4) { content() }
            .font(.caption2.weight(.semibold))
            .foregroundStyle(color)
            .padding(.vertical, 2)
            .padding(.leading, 6)
            .padding(.trailing, 8)
            .background((onDark ? Color.white : Color.primary).opacity(0.1), in: Capsule())
    }
}

/// One file in the source list: the resolution in bold, the description in grey with the bitrate after a divider, the
/// indicators underneath, and an info button at the right.
struct SourceListRow: View {
    let entry: SourceMenuEntry
    let selected: Bool
    /// Over the player's dark panel rather than a system list.
    var onDark = false
    let onTap: () -> Void
    let onInfo: () -> Void

    private var primary: Color { onDark ? .white : .primary }
    private var secondary: Color { onDark ? .white.opacity(0.65) : .secondary }

    var body: some View {
        HStack(spacing: 4) {
            Button(action: onTap) {
                HStack(spacing: 12) {
                    Image(systemName: "checkmark")
                        .font(.system(size: 14, weight: .bold))
                        .foregroundStyle(onDark ? Color.white : Color.blue)
                        .opacity(selected ? 1 : 0)
                        .frame(width: 20)
                    VStack(alignment: .leading, spacing: 3) {
                        Text(entry.title)
                            .font(.headline.weight(.bold))
                            .foregroundStyle(primary)
                            .lineLimit(1)
                        HStack(spacing: 8) {
                            MarqueeText(text: entry.detail.isEmpty ? "No other details" : entry.detail, font: .footnote)
                                .foregroundStyle(secondary)
                            if let mbps = entry.mbpsText {
                                Rectangle().fill(secondary.opacity(0.6)).frame(width: 1, height: 11)
                                Text(mbps)
                                    .font(.footnote.monospacedDigit())
                                    .foregroundStyle(secondary)
                                    .lineLimit(1)
                                    .fixedSize()
                            }
                        }
                        SourceBadges(quality: entry.quality, qualityEstimated: entry.qualityEstimated, speed: entry.speed,
                                     segments: entry.segments, onDark: onDark)
                    }
                    Spacer(minLength: 0)
                }
                .padding(.vertical, 4)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            Button(action: onInfo) {
                Image(systemName: "info.circle")
                    .font(.system(size: 20))
                    .foregroundStyle(secondary)
                    .frame(width: 40, height: 44)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("About this file")
        }
        .opacity(entry.unavailable ? 0.45 : 1)
        .accessibilityAddTraits(selected ? .isSelected : [])
    }
}