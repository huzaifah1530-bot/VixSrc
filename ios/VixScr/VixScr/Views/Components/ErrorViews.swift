import SwiftUI

/// Copies an error report (DESIGN.md, section 5) and says so for a moment.
struct CopyDetailsButton: View {
    let report: ErrorReport
    @State private var copied = false

    var body: some View {
        Button {
            report.copy()
            copied = true
            Task {
                try? await Task.sleep(for: .seconds(1.6))
                copied = false
            }
        } label: {
            Label(copied ? "Copied" : "Copy Details", systemImage: copied ? "checkmark" : "doc.on.doc")
        }
        .sensoryFeedback(.success, trigger: copied) { _, now in now }
        .accessibilityHint("Copies a report of this problem to paste to the developer")
    }
}

/// An error in a page or the player: what happened, what to do, Try Again and Copy Details.
struct ErrorStateView: View {
    let report: ErrorReport
    var systemImage = "exclamationmark.triangle"
    var retryTitle = "Try Again"
    var retry: (() -> Void)?
    /// Further buttons, after Try Again (for example "Open Settings").
    var extra: AnyView?

    init(report: ErrorReport, systemImage: String = "exclamationmark.triangle", retryTitle: String = "Try Again",
         retry: (() -> Void)? = nil) {
        self.report = report
        self.systemImage = systemImage
        self.retryTitle = retryTitle
        self.retry = retry
        self.extra = nil
    }

    init<Extra: View>(report: ErrorReport, systemImage: String = "exclamationmark.triangle", retryTitle: String = "Try Again",
                      retry: (() -> Void)? = nil, @ViewBuilder extra: () -> Extra) {
        self.report = report
        self.systemImage = systemImage
        self.retryTitle = retryTitle
        self.retry = retry
        self.extra = AnyView(extra())
    }

    var body: some View {
        VStack(spacing: 12) {
            Image(systemName: systemImage)
                .font(.title2)
                .foregroundStyle(VixTheme.secondaryText)
                .accessibilityHidden(true)
            Text(report.title)
                .font(.headline)
                .foregroundStyle(VixTheme.primaryText)
                .multilineTextAlignment(.center)
            if let message = report.message, !message.isEmpty {
                Text(message)
                    .font(.subheadline)
                    .foregroundStyle(VixTheme.secondaryText)
                    .multilineTextAlignment(.center)
            }
            HStack(spacing: 10) {
                if let retry {
                    Button(retryTitle, action: retry)
                        .buttonStyle(.borderedProminent)
                        .foregroundStyle(.black)
                }
                if let extra { extra.buttonStyle(.bordered) }
                CopyDetailsButton(report: report)
                    .buttonStyle(.bordered)
            }
            .tint(.white)
            .controlSize(.small)
            .padding(.top, 4)
        }
        .frame(maxWidth: 360)
        .padding(24)
        .accessibilityElement(children: .contain)
    }
}
