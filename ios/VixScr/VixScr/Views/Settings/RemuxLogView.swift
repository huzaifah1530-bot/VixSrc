import SwiftUI

/// What the Apple-player path for Torrentio has done, readable on the phone.
struct RemuxLogView: View {
    var body: some View {
        TimelineView(.periodic(from: .now, by: 1)) { _ in
            ScrollView {
                Text(RemuxLog.shared.text)
                    .font(.system(.footnote, design: .monospaced))
                    .textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding()
            }
        }
        .navigationTitle("Player log")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItemGroup(placement: .topBarTrailing) {
                Button("Copy") { UIPasteboard.general.string = RemuxLog.shared.text }
                Button("Clear") { RemuxLog.shared.clear() }
            }
        }
    }
}
