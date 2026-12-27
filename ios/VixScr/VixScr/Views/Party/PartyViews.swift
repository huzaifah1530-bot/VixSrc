import SwiftUI

/// Toolbar button in both player sheets. Opens the watch party sheet (or starts a
/// party). When playback is routed to a computer, the computer is the one
/// in the party and this iPhone just controls it.
struct PartyButton<Host: PartyPlayerHost>: View {
    let host: Host
    @State private var party = PartySession.shared
    @State private var link = DeviceLink.shared
    @State private var confirming = false
    @State private var proceed = false
    @Environment(\.glassFidelity) private var fidelity

    var body: some View {
        Button {
            if link.routesPlayback {
                party.sheetOpen = true
            } else if party.active {
                party.sheetOpen = true
            } else {
                confirming = true
            }
        } label: {
            Image(systemName: party.active || link.remote?.party != nil ? "person.2.fill" : "person.2")
                .font(.subheadline.weight(.bold))
                .foregroundStyle(.white)
                .frame(width: 44, height: 44)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(party.active ? "Watch Party, \(party.peers.count + 1) watching" : "Watch Together")
        .sheet(isPresented: $party.sheetOpen) { PartySheet() }
        .sheet(isPresented: $confirming, onDismiss: {
            // Start once the confirmation has fully gone, so the invite sheet can appear.
            if proceed { proceed = false; party.start(from: host) }
        }) {
            StartPartySheet { proceed = true }
        }
    }
}

/// Explains a watch party before anything is created; it is only created on Start Party.
struct StartPartySheet: View {
    let onContinue: () -> Void
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            VStack(spacing: 20) {
                Image(systemName: "person.2.fill")
                    .font(.largeTitle)
                    .foregroundStyle(VixTheme.primaryText)
                    .accessibilityHidden(true)
                Text("Start a Watch Party?")
                    .font(.title2.bold())
                Text("Everyone watches in step: play, pause and skip happen for all. You’ll get a link to invite people. The party is end-to-end encrypted.")
                    .font(.body)
                    .foregroundStyle(VixTheme.secondaryText)
                    .multilineTextAlignment(.center)
                Spacer(minLength: 0)
                Button {
                    onContinue()
                    dismiss()
                } label: {
                    Text("Start Party").frame(maxWidth: .infinity)
                }
                .buttonStyle(.borderedProminent)
                .buttonBorderShape(.roundedRectangle(radius: VixTheme.Radius.medium))
                .tint(.white)
                .foregroundStyle(.black)
                .controlSize(.large)
            }
            .padding(24)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } } }
            .navigationBarTitleDisplayMode(.inline)
        }
        .presentationDetents([.medium])
        .preferredColorScheme(.dark)
    }
}

struct PartySheet: View {
    @State private var party = PartySession.shared
    @State private var link = DeviceLink.shared
    @State private var joinText = ""
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            Form {
                if link.routesPlayback {
                    computerSection
                } else if party.active {
                    if party.status == .reconnecting { connectionSection }
                    inviteSection
                    peopleSection
                    if party.canConfigure { hostSection }
                    nudgeSection
                    Section { Button("Leave Party", role: .destructive) { party.leave(); dismiss() } }
                } else {
                    joinSection
                }
            }
            .navigationTitle(party.active || link.routesPlayback ? "Watch Party" : "Join a Watch Party")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } } }
        }
        .presentationDetents([.medium, .large])
        .preferredColorScheme(.dark)
        // Front-most while open (e.g. a party link arriving meanwhile).
        .partyLeaveConfirmation(.partySheet)
    }

    private var statusText: String {
        switch party.status {
        case .connected: return "\(party.peers.count + 1) watching"
        case .reconnecting: return "Reconnecting…"
        case .connecting: return "Connecting…"
        case .closed: return "Not connected"
        }
    }

    /// The connection dropped and Vela is trying again by itself.
    private var connectionSection: some View {
        Section {
            VStack(alignment: .leading, spacing: 4) {
                Text("Can’t reach the watch party").font(.headline)
                Text("Vela keeps trying. Check your connection.").font(.subheadline).foregroundStyle(VixTheme.secondaryText)
            }
            .padding(.vertical, 2)
            Button("Try Again") { party.appBecameActive() }
            CopyDetailsButton(report: ErrorReport(
                title: "Can’t reach the watch party", message: "Vela keeps trying. Check your connection.",
                location: "Watch Party", doing: "Reconnecting to the party",
                details: ["Status: \(party.status.rawValue)", "People: \(party.peers.count + 1)"]))
        }
        .tint(.white)
    }

    private var inviteSection: some View {
        Section {
            if let url = URL(string: party.link) {
                ShareLink(item: url, message: Text("Watch with me on Vela")) {
                    Label("Share Invite Link", systemImage: "square.and.arrow.up")
                }
            }
            Button {
                UIPasteboard.general.string = party.link
                party.show("Invite link copied")
            } label: { Label("Copy Link", systemImage: "doc.on.doc") }
        } header: {
            Text(statusText)
        } footer: {
            Text("Anyone with the link can join.")
        }
        .tint(.white)
    }

    private var peopleSection: some View {
        Section("People") {
            personRow(id: party.me, name: "You", buffering: false, error: nil)
            ForEach(party.peers) { p in personRow(id: p.id, name: p.name, buffering: p.buffering, error: p.error, gap: p.gap) }
        }
    }

    // From the host's 30-second check: only worth mentioning when noticeable.
    private func gapText(_ gap: Double?) -> String {
        guard let gap, abs(gap) >= 0.5 else { return "" }
        return String(format: " · %.1fs %@", abs(gap), gap > 0 ? "ahead" : "behind")
    }

    private func personRow(id: String, name: String, buffering: Bool, error: String?, gap: Double? = nil) -> some View {
        HStack {
            Circle().fill(error != nil ? VixTheme.danger : buffering ? VixTheme.warning : VixTheme.success).frame(width: 8, height: 8)
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 6) {
                    Text(name)
                    if id == party.hostId { badge("Host") } else if id == party.leader { badge("Standing In for the Host") }
                }
                // A peer's own error text stays off the screen.
                Text(error != nil ? "Having trouble playing" : buffering ? "Loading…" : (party.peerCanControl(id) ? "Can control playback" : "Watching") + gapText(gap))
                    .font(.caption).foregroundStyle(VixTheme.secondaryText)
            }
            Spacer()
            if party.canConfigure && party.mode == "select" && id != party.me {
                let allowed = party.allowed.contains(id)
                Button { party.toggleAllowed(id) } label: {
                    if allowed { Label("Can Control", systemImage: "checkmark") } else { Text("Allow") }
                }
                .buttonStyle(.bordered)
                .buttonBorderShape(.roundedRectangle(radius: VixTheme.Radius.small))
                .tint(.white)
                .accessibilityValue(allowed ? "Can control playback" : "Can’t control playback")
            }
        }
    }

    private func badge(_ text: String) -> some View {
        Text(text).font(.caption2.weight(.semibold)).foregroundStyle(VixTheme.secondaryText)
            .padding(.horizontal, 6).padding(.vertical, 1)
            .background(Color.white.opacity(0.1), in: RoundedRectangle(cornerRadius: 4, style: .continuous))
    }

    private var hostSection: some View {
        Section {
            Picker("Who Can Control Playback", selection: Binding(get: { party.mode }, set: { party.setMode($0) })) {
                Text("Everyone").tag("everyone")
                Text("Only Me").tag("host")
                Text("People I Choose").tag("select")
            }
            Toggle("Pause for Anyone Loading", isOn: Binding(get: { party.waitForAll }, set: { party.setWaitForAll($0) }))
        } header: {
            Text("Host")
        } footer: {
            Text("Pauses for up to 15s while someone loads. If you leave, whoever has been here longest stands in.")
        }
        .tint(.white)
    }

    /// "+0.5s", "−1s", "0s": the real minus sign.
    private func signedSeconds(_ value: Double) -> String {
        guard abs(value) >= 0.05 else { return "0s" }
        let magnitude = abs(value)
        let text = magnitude.rounded() == magnitude ? String(Int(magnitude)) : String(format: "%.1f", magnitude)
        return (value > 0 ? "+" : "−") + text + "s"
    }

    private var nudgeSection: some View {
        Section {
            HStack {
                Button("−0.5s") { party.nudge(-0.5) }
                    .buttonStyle(.bordered)
                    .accessibilityLabel("Half a second earlier")
                Spacer()
                Text(signedSeconds(party.offset)).monospacedDigit().font(.headline)
                Spacer()
                Button("+0.5s") { party.nudge(0.5) }
                    .buttonStyle(.bordered)
                    .accessibilityLabel("Half a second later")
            }
            .buttonBorderShape(.roundedRectangle(radius: VixTheme.Radius.small))
            .tint(.white)
        } header: {
            Text("Your Timing")
        } footer: {
            Text("Moves only your player, for a dub that runs a little long.")
        }
    }

    private var joinSection: some View {
        Section {
            TextField("Invite Link", text: $joinText)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
            Button("Join") { if party.join(joinText) { dismiss() } }
                .disabled(joinText.isEmpty)
        } footer: {
            Text("Paste the invite link someone sent you.")
        }
        .tint(.white)
    }

    // This iPhone is a remote for the computer: the computer is in the party.
    @ViewBuilder private var computerSection: some View {
        let pc = link.playbackTarget?.name ?? "your computer"
        if let p = link.remote?.party {
            Section {
                if let url = URL(string: p.link) {
                    ShareLink(item: url, message: Text("Watch with me on Vela")) { Label("Share Invite Link", systemImage: "square.and.arrow.up") }
                }
                Button("Leave Party on \(pc)", role: .destructive) { link.command("party-leave") }
            } header: {
                Text("\(p.count) watching on \(pc)")
            } footer: {
                Text("\(pc) is in the watch party. This iPhone controls it.")
            }
            .tint(.white)
        } else {
            Section {
                Button { link.command("party-start") } label: { Label("Start Party on \(pc)", systemImage: "person.2") }
            } footer: {
                Text("Playback is on \(pc), so it joins the watch party and this iPhone stays the remote.")
            }
            .tint(.white)
            Section("Join a Watch Party") {
                TextField("Invite Link", text: $joinText)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                Button("Join on \(pc)") { link.command("party-join", ["link": joinText]) }.disabled(joinText.isEmpty)
            }
            .tint(.white)
        }
    }
}

/// Floating watch party bar while browsing (the player has its own button).
struct PartyDock: View {
    @State private var party = PartySession.shared
    var body: some View {
        if party.active {
            Button { party.sheetOpen = true } label: {
                HStack(spacing: 8) {
                    Image(systemName: "person.2.fill")
                    Text(party.status == .reconnecting ? "Reconnecting…" : "Watch Party · \(party.peers.count + 1)")
                        .font(.subheadline.weight(.semibold))
                    Text(party.canConfigure ? "Choose something to watch" : "Waiting for the host")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(VixTheme.secondaryText)
                }
                .foregroundStyle(.white)
                .padding(.horizontal, 16).padding(.vertical, 10)
                .frame(minHeight: 44)
                // Non-interactive glass: the interactive (.strong) kind swallowed
                // the taps, so the dock could not be opened.
                .vixGlass(.regular, cornerRadius: VixTheme.Radius.medium)
                .contentShape(RoundedRectangle(cornerRadius: VixTheme.Radius.medium))
                // The mini player sits above the bar (it grows with Dynamic Type).
                .background {
                    GeometryReader { g in
                        Color.clear
                            .onAppear { MiniPlayerCenter.shared.partyDockHeight = g.size.height }
                            .onChange(of: g.size.height) { _, h in MiniPlayerCenter.shared.partyDockHeight = h }
                    }
                }
            }
            .buttonStyle(.plain)
            .padding(.bottom, 84)
            .transition(.move(edge: .bottom).combined(with: .opacity))
            .sheet(isPresented: $party.sheetOpen) { PartySheet() }
            .accessibilityLabel("Watch Party, \(party.peers.count + 1) watching")
        }
    }
}

@MainActor @Observable final class PartyPasteFlag {
    static let shared = PartyPasteFlag()
    var found = false
}

/// Shown when something that looks like a link is on the clipboard — for
/// LiveContainer, where tapping an invite link can't open Vela directly.
struct PartyPasteBanner: View {
    @State private var party = PartySession.shared
    @State private var show = false
    @State private var lastChange = UserDefaults.standard.integer(forKey: "vela_party_paste_seen")
    /// Settings › Watch Together can switch the banner off.
    @AppStorage("vela_party_paste_banner") private var bannerEnabled = true
    @Environment(\.scenePhase) private var scenePhase

    var body: some View {
        Group {
            if show && bannerEnabled && !party.active {
                HStack(spacing: 10) {
                    Image(systemName: "person.2.fill")
                        .accessibilityHidden(true)
                    Text("Got a watch party link?").font(.subheadline.weight(.semibold))
                    PasteButton(payloadType: String.self) { strings in
                        Task { @MainActor in
                            dismiss()
                            if let text = strings.first { party.join(text) }
                        }
                    }
                    .labelStyle(.titleOnly)
                    .buttonBorderShape(.roundedRectangle(radius: VixTheme.Radius.small))
                    Button { dismiss() } label: {
                        Image(systemName: "xmark")
                            .font(.caption.weight(.bold))
                            .frame(width: 44, height: 44) // a real tap target
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Dismiss")
                }
                .foregroundStyle(.white)
                .padding(.leading, 14).padding(.trailing, 2).padding(.vertical, 2)
                // Non-interactive glass: the interactive kind swallowed the
                // taps meant for the buttons, so the banner couldn't be closed.
                .vixGlass(.regular, cornerRadius: VixTheme.Radius.medium)
                // Swipe it away too.
                .gesture(DragGesture(minimumDistance: 10).onEnded { if $0.translation.height < -10 { dismiss() } })
                .padding(.top, 6)
                .transition(.move(edge: .top).combined(with: .opacity))
            }
        }
        .animation(.easeOut(duration: 0.25), value: show)
        .onChange(of: scenePhase, initial: true) { _, phase in if phase == .active { check() } }
        .onChange(of: PartyPasteFlag.shared.found) { _, found in
            // Ignore a late detection result for a clipboard already dismissed.
            guard found, UIPasteboard.general.changeCount != lastChange else { show = false; return }
            show = true
            // Never sticks around: hides itself after 12 seconds.
            hideTask?.cancel()
            hideTask = Task { @MainActor in
                try? await Task.sleep(nanoseconds: 12_000_000_000)
                guard !Task.isCancelled else { return }
                dismiss()
            }
        }
    }

    @State private var hideTask: Task<Void, Never>?

    private func check() {
        let pb = UIPasteboard.general
        guard bannerEnabled, pb.changeCount != lastChange, !party.active else { return }
        // Pattern detection doesn't read the clipboard, so no paste prompt.
        // The completion runs on a background queue. It must not be
        // main-actor isolated (that crashed the app at launch with a link
        // on the clipboard), so it only hands a Bool back to the main actor.
        let update: @Sendable (Bool) -> Void = { found in
            Task { @MainActor in PartyPasteFlag.shared.found = found }
        }
        pb.detectPatterns(for: [\.probableWebURL], completionHandler: Self.patternHandler(update))
    }

    /// Built outside any actor so the closure isn't main-actor isolated.
    nonisolated static func patternHandler(_ update: @escaping @Sendable (Bool) -> Void)
        -> @Sendable (Result<Set<PartialKeyPath<UIPasteboard.DetectedValues>>, Error>) -> Void {
        { result in update((try? result.get())?.contains(\UIPasteboard.DetectedValues.probableWebURL) == true) }
    }

    private func dismiss() {
        hideTask?.cancel()
        show = false
        PartyPasteFlag.shared.found = false
        lastChange = UIPasteboard.general.changeCount
        UserDefaults.standard.set(lastChange, forKey: "vela_party_paste_seen")
    }
}

/// "The host moved on — follow?" Shown to viewers once; following sticks.
struct PartyPrompts: ViewModifier {
    @State private var party = PartySession.shared
    @State private var mini = MiniPlayerCenter.shared
    /// The app-wide instance steps aside while a player screen is up: that
    /// screen has its own, and an alert can only appear from the front-most
    /// presentation (two at once made it fail to show). A player shrunk into
    /// the mini player is still attached but has no screen up, so the app asks.
    var root = false
    func body(content: Content) -> some View {
        content.alert(
            party.prompt?.title != nil ? "The Host Started Something New" : "The Host Went Back to Browsing",
            // Both buttons answer; dismissing must never count as "leave".
            isPresented: Binding(get: { party.prompt != nil && !(root && party.playerAttached && !mini.isActive) }, set: { _ in }),
            presenting: party.prompt
        ) { _ in
            Button("Follow Host") { party.answerFollow(true) }
            Button("Leave Party", role: .destructive) { party.answerFollow(false) }
        } message: { p in
            Text((p.title.map { "They’re now watching \($0). " } ?? "They’re choosing what to watch next. ") + "Follow them for the rest of the party, or leave.")
        }
    }
}

extension View {
    func partyPrompts(root: Bool = false) -> some View { modifier(PartyPrompts(root: root)) }

    /// Shows "Leave the Watch Party?" from this presentation when it's the
    /// front-most one. Safe to apply at several levels; only one asks.
    func partyLeaveConfirmation(_ level: PartyPresenterLevel = .root) -> some View {
        modifier(PartyLeaveConfirmation(level: level))
    }
}

/// Where a `partyLeaveConfirmation` sits. Higher wins; at the same level the
/// one that appeared last wins.
enum PartyPresenterLevel: Int {
    case root = 0
    case sheet = 1
    case fullscreen = 2
    case partySheet = 3
}

/// Cancel / Leave Party before a viewer's own action takes them out of the
/// party (closing the player, another episode or title, another party).
struct PartyLeaveConfirmation: ViewModifier {
    let level: PartyPresenterLevel
    @State private var party = PartySession.shared
    @State private var id = UUID()

    func body(content: Content) -> some View {
        content
            // An alert can only appear from the front-most presentation, and
            // two presenters asking at once made it fail to show.
            .onAppear { party.registerLeavePresenter(id, level: level.rawValue) }
            .onDisappear { party.unregisterLeavePresenter(id) }
            .alert(
                "Leave the Watch Party?",
                // Both buttons answer; the binding never dismisses by itself.
                isPresented: Binding(get: { party.pendingLeave != nil && party.leavePresenter == id }, set: { _ in }),
                presenting: party.pendingLeave
            ) { _ in
                Button("Cancel", role: .cancel) { party.answerLeave(false) }
                Button("Leave Party", role: .destructive) { party.answerLeave(true) }
            } message: { request in
                Text(request.message)
            }
    }
}

/// "Waiting for …" / reconnecting banner shown over the player.
struct PartyBanner: View {
    @State private var party = PartySession.shared
    var body: some View {
        Group {
            if party.active && party.status == .reconnecting {
                banner("Reconnecting to the watch party…")
            } else if !party.waitingOn.isEmpty {
                banner("Waiting for \(party.waitingOn.prefix(3).joined(separator: ", "))\(party.waitingOn.count > 3 ? " +\(party.waitingOn.count - 3)" : "")…")
            } else if let toast = party.toast {
                banner(toast)
            }
        }
        .animation(.easeOut(duration: 0.2), value: party.toast)
        .animation(.easeOut(duration: 0.2), value: party.waitingOn)
    }

    private func banner(_ text: String) -> some View {
        Text(text)
            .font(.caption.weight(.semibold))
            .multilineTextAlignment(.center)
            .padding(.horizontal, 14).padding(.vertical, 8)
            .vixGlass(.strong, cornerRadius: VixTheme.Radius.medium)
            .padding(.top, 8)
            .transition(.move(edge: .top).combined(with: .opacity))
            .accessibilityAddTraits(.updatesFrequently)
    }
}
