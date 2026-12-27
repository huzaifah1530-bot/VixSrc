import SwiftUI

/// Cards and large buttons press down to 97% and settle back with a damped spring (DESIGN.md, Depth and life).
/// With Reduce Motion on, or in Ultra performance mode, they dim a little instead of moving.
struct CardPressStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        CardPressBody(configuration: configuration)
    }
}

/// The body of `CardPressStyle`, a view so it can read the environment.
struct CardPressBody: View {
    let configuration: ButtonStyleConfiguration
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.glassFidelity) private var fidelity

    private var still: Bool { reduceMotion || fidelity == .opaque }

    var body: some View {
        configuration.label
            .scaleEffect(configuration.isPressed && !still ? 0.97 : 1)
            .opacity(configuration.isPressed && still ? 0.8 : 1)
            .animation(still ? .easeOut(duration: VixTheme.Motion.fast) : VixTheme.Motion.press,
                       value: configuration.isPressed)
    }
}
