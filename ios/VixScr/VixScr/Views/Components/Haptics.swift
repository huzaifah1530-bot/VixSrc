import UIKit

/// Haptics played straight away, for actions that also close their sheet: `.sensoryFeedback` on a view that is being
/// dismissed may not get to play. Everywhere else, prefer `.sensoryFeedback`.
@MainActor
enum Haptics {
    /// Something the viewer asked for has started or worked (a download started, a device paired).
    static func success() {
        UINotificationFeedbackGenerator().notificationOccurred(.success)
    }

    /// Something was deleted.
    static func delete() {
        UIImpactFeedbackGenerator(style: .medium).impactOccurred()
    }
}
