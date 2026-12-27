import SwiftUI

/// How much of a title has been watched: a thin white bar on a faint track, at the bottom of the space it's given.
struct ProgressOverlay: View {
    let progress: Double // 0.0 to 1.0
    /// The bar's colour. White on artwork and dark rows; pass black on a white (selected) row.
    var tint: Color = VixTheme.primaryText

    private var fraction: Double { min(max(progress, 0), 1) }

    var body: some View {
        GeometryReader { geometry in
            VStack(spacing: 0) {
                Spacer(minLength: 0)
                ZStack(alignment: .leading) {
                    Capsule()
                        .fill(VixTheme.track)
                    Capsule()
                        .fill(tint)
                        .frame(width: geometry.size.width * fraction)
                }
                .frame(height: 3)
            }
        }
        .accessibilityElement()
        .accessibilityLabel(Text(verbatim: "\(Int((fraction * 100).rounded()))% watched"))
    }
}

/// When something was last watched: "Just now", "3m ago", "2h ago", "Yesterday", then a date.
struct TimestampBadge: View {
    let lastWatched: Date

    var body: some View {
        Text(timeAgoString)
            .font(.caption2.weight(.semibold))
            .padding(.horizontal, 7)
            .padding(.vertical, 4)
            .background(VixTheme.scrim, in: RoundedRectangle(cornerRadius: VixTheme.Radius.tag, style: .continuous))
            .foregroundStyle(VixTheme.primaryText.opacity(0.85))
    }

    private var timeAgoString: String {
        let interval = Date().timeIntervalSince(lastWatched)
        let minutes = Int(interval / 60)
        let hours = Int(interval / 3600)
        if hours >= 24 {
            if Calendar.current.isDateInYesterday(lastWatched) { return "Yesterday" }
            return lastWatched.formatted(date: .abbreviated, time: .omitted)
        } else if hours > 0 {
            return "\(hours)h ago"
        } else if minutes > 0 {
            return "\(minutes)m ago"
        } else {
            return "Just now"
        }
    }
}

/// Combined progress bar and percentage for cards.
struct WatchProgressIndicator: View {
    let progress: Double // 0.0 to 1.0
    let showPercentage: Bool

    init(progress: Double, showPercentage: Bool = false) {
        self.progress = progress
        self.showPercentage = showPercentage
    }

    var body: some View {
        VStack(spacing: 0) {
            if showPercentage {
                HStack {
                    Spacer()
                    Text(verbatim: "\(Int((min(max(progress, 0), 1) * 100).rounded()))%")
                        .font(.caption2.weight(.bold))
                        .padding(.horizontal, 6)
                        .padding(.vertical, 3)
                        .background(VixTheme.scrim, in: RoundedRectangle(cornerRadius: VixTheme.Radius.tag, style: .continuous))
                        .foregroundStyle(VixTheme.primaryText)
                        .padding(.bottom, 4)
                        .padding(.trailing, 8)
                }
            }
            ProgressOverlay(progress: progress)
                .frame(height: 3)
        }
    }
}
