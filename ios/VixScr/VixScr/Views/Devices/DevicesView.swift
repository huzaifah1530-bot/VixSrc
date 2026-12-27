import SwiftUI

/// A device link message as the screen shows it. `DeviceLink` puts the plain sentence first and any technical
/// reason (the system's own error text) on the lines after it; only the sentence is shown, and the rest goes into
/// Copy Details.
enum LinkMessage {
    static func parts(_ message: String) -> (text: String, details: [String]) {
        let lines = message.components(separatedBy: "\n")
        return (lines.first ?? message, Array(lines.dropFirst()))
    }

    /// The report behind Copy Details for a link failure.
    static func report(_ message: String, doing: String, location: String = "Settings › Devices") -> ErrorReport {
        let split = Self.parts(message)
        return ErrorReport(title: split.text, location: location, doing: doing,
                           details: split.details.isEmpty ? [split.text] : split.details)
    }
}

/// A link failure: its sentence, then Copy Details.
private struct LinkProblem: View {
    let message: String
    var doing = "Connecting to a computer"

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(LinkMessage.parts(message).text)
                .foregroundStyle(VixTheme.warning)
            CopyDetailsButton(report: LinkMessage.report(message, doing: doing))
                .buttonStyle(.borderless)
        }
        .font(.footnote)
    }
}

/// Settings › Devices › Computers: paired computers, their connection and sync status,
/// and every per-device action.
struct DevicesView: View {
    @State private var link = DeviceLink.shared
    @State private var showConnect = false

    var body: some View {
        Form {
            Section {
                if link.paired.isEmpty {
                    Text("No computers yet")
                        .foregroundStyle(.secondary)
                }
                ForEach(link.paired) { desk in
                    NavigationLink {
                        DeviceDetailView(deskId: desk.deskId)
                    } label: {
                        DeviceRow(desk: desk)
                    }
                }
                Button {
                    showConnect = true
                } label: {
                    Label("Connect a Computer", systemImage: "plus.circle.fill")
                }
            } header: {
                Text("Computers")
            } footer: {
                Text("Vela finds your computer when both are on the same Wi-Fi network.")
            }

            Section {
                Picker("Play On", selection: Binding(
                    get: { link.playbackTargetId ?? "" },
                    set: { link.setPlaybackTarget($0.isEmpty ? nil : $0) }
                )) {
                    Label("This iPhone", systemImage: "iphone").tag("")
                    ForEach(link.paired) { desk in
                        Label(desk.name, systemImage: "desktopcomputer").tag(desk.deskId)
                    }
                }
            } footer: {
                Text("Titles you start here play on the chosen computer, and this iPhone becomes the remote.")
            }
        }
        .navigationTitle("Computers")
        .navigationBarTitleDisplayMode(.inline)
        .sheet(isPresented: $showConnect) { ConnectFlowView() }
    }
}

private struct DeviceRow: View {
    let desk: PairedDesktop
    @State private var link = DeviceLink.shared

    var body: some View {
        HStack(spacing: 12) {
            Image(systemName: "desktopcomputer")
                .font(.title3)
                .foregroundStyle(link.isConnected(to: desk.deskId) ? VixTheme.success : .secondary)
                .frame(width: 30)
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 2) {
                Text(desk.name).font(.body.weight(.semibold))
                Text(link.statusText(for: desk) + (desk.syncEnabled ? " · Syncing" : ""))
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
        }
    }
}

struct DeviceDetailView: View {
    let deskId: String
    @State private var link = DeviceLink.shared
    @State private var confirmCopyFrom = false
    @State private var confirmForget = false
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        if let desk = link.paired.first(where: { $0.deskId == deskId }) {
            Form {
                Section {
                    LabeledContent("Status", value: link.statusText(for: desk))
                    if case .failed(let message) = link.phase, !link.isConnected {
                        LinkProblem(message: message)
                    }
                    if link.isConnected(to: deskId) {
                        Button("Disconnect") { link.disconnect() }
                    } else {
                        Button("Connect") { link.connect(deskId, auto: false) }
                    }
                    Toggle("Reconnect Automatically", isOn: Binding(
                        get: { desk.autoReconnect },
                        set: { link.setAutoReconnect(deskId, enabled: $0) }
                    ))
                    Toggle("Play on This Computer", isOn: Binding(
                        get: { link.playbackTargetId == deskId },
                        set: { link.setPlaybackTarget($0 ? deskId : nil) }
                    ))
                } footer: {
                    Text("Playback on the computer carries on while this iPhone is away.")
                }

                Section {
                    Toggle("Keep in Sync", isOn: Binding(
                        get: { desk.syncEnabled },
                        set: { link.setSync(deskId, enabled: $0) }
                    ))
                    if desk.syncEnabled {
                        LabeledContent("Last Synced", value: desk.lastSync.map { $0.formatted(.relative(presentation: .named)) } ?? "Never")
                        Button("Sync Now") { link.syncNow(deskId) }
                            .disabled(!link.isConnected(to: deskId))
                    }
                } header: {
                    Text("Sync")
                } footer: {
                    Text("Keeps favourites, watch history, servers and settings the same on both; appearance stays separate.")
                }

                Section {
                    Button("Copy This iPhone to \(desk.name)") { link.copyToDesktop(deskId) }
                    Button("Copy \(desk.name) to This iPhone") { confirmCopyFrom = true }
                } header: {
                    Text("Start Over from One Side")
                } footer: {
                    Text(link.isConnected(to: deskId)
                         ? "Copies everything one way, replacing the other side."
                         : "Connect to \(desk.name) first.")
                }
                .disabled(!link.isConnected(to: deskId))

                Section {
                    Button("Forget This Computer", role: .destructive) { confirmForget = true }
                }
            }
            .navigationTitle(desk.name)
            .navigationBarTitleDisplayMode(.inline)
            .confirmationDialog("Replace this iPhone’s data with \(desk.name)’s?", isPresented: $confirmCopyFrom, titleVisibility: .visible) {
                Button("Replace", role: .destructive) { link.copyFromDesktop(deskId) }
            } message: {
                Text("The favourites, watch history, servers and settings on this iPhone are replaced.")
            }
            .confirmationDialog("Forget \(desk.name)?", isPresented: $confirmForget, titleVisibility: .visible) {
                Button("Forget Computer", role: .destructive) {
                    link.forget(deskId)
                    // Here, not on the list's count: a computer that unpaired itself isn't the viewer's doing.
                    Haptics.delete()
                    dismiss()
                }
            } message: {
                Text("You’ll need to scan a new code to pair again. What’s already on this iPhone stays.")
            }
        } else {
            ContentUnavailableView("Computer Removed", systemImage: "desktopcomputer")
        }
    }
}

/// Find a computer on the network (auto-picking it when there's only one),
/// ask it to show its QR code if it isn't paired yet, then scan.
struct ConnectFlowView: View {
    @State private var link = DeviceLink.shared
    @State private var scanning = false
    @State private var chosen: DeviceLink.Discovered?
    @State private var scanError: String?
    @State private var autoPicked = false
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            Group {
                if scanning {
                    scanner
                } else {
                    picker
                }
            }
            .navigationTitle(scanning ? "Scan Code" : "Connect a Computer")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
                if !scanning {
                    ToolbarItem(placement: .primaryAction) {
                        Button { scanning = true } label: { Label("Scan Code", systemImage: "qrcode.viewfinder") }
                    }
                }
            }
        }
        .onAppear {
            link.startBrowsing()
            if link.bonjourUnavailable { scanning = true }
        }
        // No Bonjour here (e.g. LiveContainer): the QR code has the address.
        .onChange(of: link.bonjourUnavailable) { _, unavailable in
            if unavailable { scanning = true }
        }
        .onChange(of: link.phase) { _, phase in
            if phase == .connected { dismiss() }
        }
        .onChange(of: link.qrShownBy) { _, shownBy in
            if shownBy != nil { scanning = true }
        }
        .task {
            // One computer on the network: pick it automatically.
            try? await Task.sleep(nanoseconds: 1_500_000_000)
            if !autoPicked, link.discovered.count == 1, let only = link.discovered.first {
                autoPicked = true
                choose(only)
            }
        }
        .presentationDragIndicator(.visible)
    }

    private var picker: some View {
        List {
            Section {
                if link.discovered.isEmpty {
                    HStack(spacing: 12) {
                        ProgressView()
                        Text("Looking for Vela on your network…").foregroundStyle(.secondary)
                    }
                }
                ForEach(link.discovered) { found in
                    Button { choose(found) } label: {
                        HStack {
                            Image(systemName: "desktopcomputer").frame(width: 28)
                            VStack(alignment: .leading, spacing: 2) {
                                Text(found.name).foregroundStyle(.primary)
                                Text(isPaired(found) ? "Paired" : "Not paired")
                                    .font(.caption).foregroundStyle(.secondary)
                            }
                            Spacer()
                            if chosen?.id == found.id, !(link.phase == .idle) {
                                ProgressView()
                            }
                        }
                    }
                }
            } footer: {
                VStack(alignment: .leading, spacing: 8) {
                    if let error = link.browseError { LinkProblem(message: error, doing: "Looking for computers") }
                    if case .failed(let message) = link.phase { LinkProblem(message: message) }
                    Text("If your computer isn’t listed, choose Scan Code, then Connect an iPhone in Vela on the computer.")
                }
            }
        }
    }

    private var scanner: some View {
        VStack(spacing: 16) {
            QRScannerView { value in
                guard let invite = PairingInvite(url: value) else {
                    scanError = "That isn’t a Vela pairing code."
                    return
                }
                if let chosen, let id = chosen.deskId, id != invite.deskId {
                    scanError = "That code is for a different computer."
                    return
                }
                scanError = nil
                link.pair(with: invite)
            }
            .clipShape(RoundedRectangle(cornerRadius: VixTheme.Radius.large, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: VixTheme.Radius.large, style: .continuous).stroke(VixTheme.hairline, lineWidth: 1))
            .aspectRatio(1, contentMode: .fit)
            .padding(.horizontal, 24)

            Group {
                if case .connecting = link.phase {
                    HStack(spacing: 8) { ProgressView(); Text("Pairing…") }
                } else if let scanError {
                    Text(scanError).foregroundStyle(VixTheme.warning)
                } else if case .failed(let message) = link.phase {
                    LinkProblem(message: message, doing: "Pairing with a computer")
                } else {
                    Text(link.qrShownBy.map { "Scan the code showing on \($0)." } ?? "On your computer, choose Connect an iPhone in Vela’s toolbar, then scan the code.")
                        .foregroundStyle(.secondary)
                }
            }
            .font(.subheadline)
            .multilineTextAlignment(.center)
            .padding(.horizontal, 24)
            Spacer()
        }
        .padding(.top, 16)
    }

    private func isPaired(_ found: DeviceLink.Discovered) -> Bool {
        link.paired.contains { $0.deskId == found.deskId }
    }

    private func choose(_ found: DeviceLink.Discovered) {
        chosen = found
        if let id = found.deskId, isPaired(found) {
            link.connect(id, auto: false)
        } else {
            link.requestPairing(found)
        }
    }
}

/// App-wide prompts: sync choice after first pairing, confirming a fresh
/// copy, replacement offers from the computer, and link toasts.
struct DeviceLinkPrompts: ViewModifier {
    @State private var link = DeviceLink.shared
    @State private var confirmFromDesktop: PairedDesktop?

    func body(content: Content) -> some View {
        content
            .confirmationDialog(
                "Keep this iPhone and \(link.syncPrompt?.name ?? "your computer") in sync?",
                isPresented: Binding(get: { link.syncPrompt != nil }, set: { if !$0 { link.syncPrompt = nil } }),
                titleVisibility: .visible,
                presenting: link.syncPrompt
            ) { desk in
                Button("Sync, Starting from This iPhone") { link.answerSyncPrompt(.fromPhone) }
                Button("Sync, Starting from \(desk.name)") {
                    confirmFromDesktop = desk
                    link.syncPrompt = nil
                }
                Button("Don’t Sync") { link.answerSyncPrompt(.none) }
            } message: { _ in
                Text("Choose which one to copy from first. After that, changes go both ways.")
            }
            .alert(
                "Replace this iPhone’s data?",
                isPresented: Binding(get: { confirmFromDesktop != nil }, set: { if !$0 { confirmFromDesktop = nil } }),
                presenting: confirmFromDesktop
            ) { desk in
                Button("Replace", role: .destructive) { link.copyFromDesktop(desk.deskId) }
                Button("Cancel", role: .cancel) { link.setSync(desk.deskId, enabled: false) }
            } message: { desk in
                Text("The favourites, watch history, servers and settings on this iPhone are replaced with \(desk.name)’s.")
            }
            .alert(
                "Replace this iPhone’s data?",
                isPresented: Binding(get: { link.offer != nil }, set: { if !$0 { link.resolveOffer(accept: false) } }),
                presenting: link.offer
            ) { offer in
                Button("Replace", role: .destructive) { link.resolveOffer(accept: true) }
                    .disabled(offer.doc == nil)
                Button("Cancel", role: .cancel) { link.resolveOffer(accept: false) }
            } message: { offer in
                Text(offer.doc == nil
                     ? "\(offer.name) sent data Vela couldn’t read, so nothing can be copied."
                     : "\(offer.name) wants to copy its favourites, watch history, servers and settings to this iPhone.")
            }
            .alert(
                "Different Versions of Vela",
                // Waits for the sync / replace prompts so two never stack.
                isPresented: Binding(
                    get: { link.versionMismatch != nil && link.syncPrompt == nil && link.offer == nil && confirmFromDesktop == nil },
                    set: { if !$0 { link.versionMismatch = nil } }
                ),
                presenting: link.versionMismatch
            ) { _ in
                Button("OK", role: .cancel) { link.versionMismatch = nil }
            } message: { mismatch in
                let desk = mismatch.desktopVersion.isEmpty ? "an older version of Vela" : "Vela \(mismatch.desktopVersion)"
                Text("\(mismatch.deskName) has \(desk) and this iPhone has Vela \(UpdateChecker.currentVersion). Update both so everything works.")
            }
            .overlay(alignment: .top) {
                if let toast = link.toastMessage {
                    ToastView(message: toast)
                        .padding(.top, 8)
                        .transition(.move(edge: .top).combined(with: .opacity))
                }
            }
            .animation(.easeOut(duration: 0.25), value: link.toastMessage)
            // A new computer was paired.
            .sensoryFeedback(.success, trigger: link.paired.count) { old, new in new > old }
    }
}

extension View {
    func deviceLinkPrompts() -> some View { modifier(DeviceLinkPrompts()) }
}

/// Toolbar menu in the players: play here or on a paired computer.
struct PlaybackTargetMenu: View {
    @State private var link = DeviceLink.shared
    @State private var showConnect = false
    var onChange: () -> Void

    var body: some View {
        Menu {
            Picker("Play On", selection: Binding(
                get: { link.playbackTargetId ?? "" },
                set: { value in
                    link.setPlaybackTarget(value.isEmpty ? nil : value)
                    onChange()
                }
            )) {
                Label("This iPhone", systemImage: "iphone").tag("")
                ForEach(link.paired) { desk in
                    Label(desk.name, systemImage: "desktopcomputer").tag(desk.deskId)
                }
            }
            Divider()
            Button { showConnect = true } label: { Label("Connect a Computer…", systemImage: "plus") }
        } label: {
            // Playing on a computer reads as selected: black on white, not a colour.
            Image(systemName: link.routesPlayback ? "desktopcomputer" : "iphone")
                .font(.system(size: 13, weight: .bold))
                .foregroundStyle(link.routesPlayback ? Color.black : .white)
                .frame(width: 34, height: 34)
                .background {
                    if link.routesPlayback {
                        RoundedRectangle(cornerRadius: VixTheme.Radius.small, style: .continuous).fill(.white)
                    }
                }
        }
        .accessibilityLabel(link.routesPlayback ? "Playing on \(link.playbackTarget?.name ?? "computer")" : "Playing on this iPhone")
        .sheet(isPresented: $showConnect) { ConnectFlowView() }
    }
}
