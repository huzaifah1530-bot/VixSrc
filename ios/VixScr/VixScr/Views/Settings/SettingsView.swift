import SwiftUI
import UniformTypeIdentifiers


/// Settings tab. Uses a native grouped `Form` — the exact same control
/// Apple's own Settings app, and most well-behaved iOS apps, build their
/// preference screens from — instead of a custom sheet of glass cards.
struct SettingsView: View {
    @Environment(AppStore.self) private var store
    @State private var credentialText = ""
    @State private var showCredential = false
    @State private var newServerName = ""
    @State private var newServerURL = ""
    @State private var editingIndex: Int?
    @State private var serverStatus: (text: String, isError: Bool)?
    @State private var isTestingServer = false
    @State private var toastMessage: String?
    @State private var toastTask: Task<Void, Never>?
    @State private var newAnimeServerName = ""
    @State private var newAnimeServerURL = ""
    @State private var editingAnimeIndex: Int?
    @State private var animeServerStatus: (text: String, isError: Bool)?
    @State private var isTestingAnimeServer = false
    @State private var exportDocument: VelaBackupDocument?
    @State private var isExporting = false
    @State private var isImporting = false
    @State private var pendingImportURL: URL?
    @AppStorage(CaptionSize.storageKey) private var captionScale = CaptionSize.medium.rawValue
    @AppStorage("vela_rotate_clockwise") private var rotateClockwise = true
    @State private var debridTokenText = ""
    @State private var debridConnected = RealDebrid.token() != nil
    @State private var debridAccount: RealDebrid.Account?
    /// The tunnel or Real-Debrid isn't answering: shown under its section, with Copy Details.
    @State private var debridProblem: ErrorReport?
    @State private var debridBusy = false
    /// Real-Debrid is reached through a Vela Tunnel (a laptop at home) instead of a token.
    @State private var debridViaTunnel = RealDebrid.isTunnel
    @State private var tunnelAddressText = ""
    @State private var tunnelPasswordText = ""
    /// What the tunnel says about the saved password: its nickname, cap and the Real-Debrid account behind it.
    @State private var tunnelInfo: VelaTunnel.Info?
    @State private var subdlKeyText = ""
    @State private var subdlConnected = SubDL.key() != nil
    @State private var subdlBusy = false
    /// An action that failed: shown as an alert with Copy Details.
    @State private var failure: ErrorReport?
    /// A destructive action waiting for the viewer to confirm it.
    @State private var confirm: PendingConfirm?
    /// Bumped on every delete, for its haptic.
    @State private var deletions = 0

    /// Top level is a short list of categories, like the Settings app; each
    /// pushes a Form built from the section properties below. The pages are
    /// closures over this view, so their state and helpers stay shared.
    var body: some View {
        NavigationStack {
            Form {
                Section {
                    NavigationLink {
                        AccountView()
                    } label: {
                        accountRow
                    }
                }

                Section {
                    NavigationLink { generalPage } label: {
                        SettingsCategoryRow(title: "General", symbol: "gearshape.fill",
                                            value: store.credential.isEmpty ? "Add Key" : nil)
                    }
                    NavigationLink { appearancePage } label: {
                        SettingsCategoryRow(title: "Appearance", symbol: "paintbrush.fill")
                    }
                    NavigationLink { playbackPage } label: {
                        SettingsCategoryRow(title: "Playback", symbol: "play.rectangle.fill")
                    }
                }

                Section {
                    NavigationLink { serversPage } label: {
                        SettingsCategoryRow(title: "Servers", symbol: "server.rack",
                                            value: "\(store.servers.shownIndices.count)")
                    }
                    // Only with Real-Debrid connected: everything on it works through that account.
                    if debridConnected {
                        NavigationLink { debridPlaybackPage } label: {
                            SettingsCategoryRow(title: debridPlaybackTitle, symbol: "arrow.down.circle.fill")
                        }
                    }
                    NavigationLink { animePage } label: {
                        SettingsCategoryRow(title: "Anime", symbol: "sparkles",
                                            value: store.animeEnabled ? "On" : "Off")
                    }
                }

                Section {
                    NavigationLink { devicesPage } label: {
                        SettingsCategoryRow(title: "Devices", symbol: "person.2.fill",
                                            value: DeviceLink.shared.connectedDesktop?.name)
                    }
                    NavigationLink { dataPage } label: {
                        SettingsCategoryRow(title: "Data", symbol: "externaldrive.fill")
                    }
                    NavigationLink { ModelsSettingsView() } label: {
                        SettingsCategoryRow(title: "Models", symbol: "cpu.fill")
                    }
                }
            }
            .navigationTitle("Settings")
            .navigationBarTitleDisplayMode(.large)
        }
        .overlay(alignment: .bottom) {
            if let toastMessage {
                ToastView(message: toastMessage)
                    .padding(.bottom, 24)
                    .transition(.move(edge: .bottom).combined(with: .opacity))
            }
        }
        .sensoryFeedback(.impact(weight: .medium), trigger: deletions)
        .onAppear { credentialText = store.credential }
    }

    private var storeAccountName: String { CloudAccount.shared.username ?? "Sign In" }

    private var accountRow: some View {
        HStack(spacing: 12) {
            Group {
                if let username = CloudAccount.shared.username {
                    Text(String(username.prefix(1)).uppercased())
                        .font(.title3.weight(.bold))
                        .foregroundStyle(.black)
                        .frame(width: 44, height: 44)
                        .background(Circle().fill(.white))
                } else {
                    Image(systemName: "person.crop.circle.fill")
                        .font(.largeTitle)
                        .foregroundStyle(VixTheme.secondaryText)
                        .frame(width: 44, height: 44)
                }
            }
            .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 2) {
                Text(storeAccountName)
                    .font(.headline)
                Text(CloudAccount.shared.username == nil ? "Keep your library the same on every device" : "Vela Account")
                    .font(.subheadline).foregroundStyle(.secondary)
            }
        }
        .padding(.vertical, 2)
    }

    // MARK: - Pages

    private var generalPage: some View {
        Form {
            credentialSection
            subdlSection
            aboutSection
        }
        .navigationTitle("General")
        .navigationBarTitleDisplayMode(.inline)
        .modifier(SettingsPresenters(failure: $failure, confirm: $confirm))
    }

    private var appearancePage: some View {
        Form {
            performanceSection
            cardSizeSection
        }
        .navigationTitle("Appearance")
        .navigationBarTitleDisplayMode(.inline)
    }

    private var playbackPage: some View {
        Form {
            playerSection
            QuickResumeSection()
            introSection
            introOverridesSection
            captionsSection
            titleSettingsSection
        }
        .navigationTitle("Playback")
        .navigationBarTitleDisplayMode(.inline)
    }

    private var serversPage: some View {
        Form {
            serverManagementSection
            velaTunnelSection
            realDebridSection
        }
        .navigationTitle("Servers")
        .navigationBarTitleDisplayMode(.inline)
        .modifier(SettingsPresenters(failure: $failure, confirm: $confirm))
    }

    /// The Torrentio server under the name the viewer sees: "Real-Debrid" or "Vela Tunnel".
    private var debridPlaybackTitle: String { "\(StreamServer.torrentio.shownName) Playback" }

    /// How the Real-Debrid / Vela Tunnel server's files play. (Downloads are saved on the phone: the Downloads tab.)
    private var debridPlaybackPage: some View {
        Form {
            torrentioPlayerSection
            segmentSearchSection
        }
        .navigationTitle(debridPlaybackTitle)
        .navigationBarTitleDisplayMode(.inline)
    }

    private var animePage: some View {
        Form {
            animeToggleSection
            animeServerSection
                .disabled(!store.animeEnabled)
                .opacity(store.animeEnabled ? 1 : 0.45)
        }
        .navigationTitle("Anime")
        .navigationBarTitleDisplayMode(.inline)
        .modifier(SettingsPresenters(failure: $failure, confirm: $confirm))
    }

    private var devicesPage: some View {
        Form {
            devicesSection
        }
        .navigationTitle("Devices")
        .navigationBarTitleDisplayMode(.inline)
    }

    private var dataPage: some View {
        Form {
            backupSection
            searchHistorySection
        }
        .navigationTitle("Data")
        .navigationBarTitleDisplayMode(.inline)
        // Presenters live on the page that owns their buttons, so they still
        // show when this page is pushed rather than the root list.
        .fileExporter(
            isPresented: $isExporting,
            document: exportDocument,
            contentType: .json,
            defaultFilename: "Vela Backup \(Date().formatted(.iso8601.year().month().day()))"
        ) { result in
            if case .success = result { showToast("Backup exported") }
            exportDocument = nil
        }
        // UIKit picker in copy mode: works without security-scoped access,
        // which sandboxed hosts like LiveContainer don't always grant, and
        // accepts any file so a backup renamed or saved as .txt still opens.
        .sheet(isPresented: $isImporting) {
            BackupDocumentPicker { url in
                isImporting = false
                pendingImportURL = url
                confirm = PendingConfirm(
                    title: "Import this backup?",
                    message: "It replaces the key, favourites, watch history and settings on this iPhone.",
                    button: "Import Backup",
                    action: { performImport() },
                    cancel: { pendingImportURL = nil })
            }
            .ignoresSafeArea()
        }
        .modifier(SettingsPresenters(failure: $failure, confirm: $confirm))
    }

    private func showToast(_ message: String) {
        toastTask?.cancel()
        withAnimation { toastMessage = message }
        toastTask = Task { @MainActor in
            try? await Task.sleep(nanoseconds: 1_550_000_000)
            guard !Task.isCancelled else { return }
            withAnimation { toastMessage = nil }
        }
    }

    /// The sentence under a failed connect: the viewer's connection, or the key itself.
    private static func connectAdvice(_ error: Error, otherwise: String) -> String {
        error is URLError ? "Check your connection, then try again." : otherwise
    }

    private var credentialSection: some View {
        Section {
            HStack {
                Group {
                    if showCredential {
                        TextField("TMDB API key", text: $credentialText)
                    } else {
                        SecureField("TMDB API key", text: $credentialText)
                    }
                }
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                Button {
                    showCredential.toggle()
                } label: {
                    Image(systemName: showCredential ? "eye.slash" : "eye")
                        .frame(minWidth: 44, minHeight: 44)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(showCredential ? "Hide Key" : "Show Key")
            }

            Button("Save Key") { save() }
            if !store.credential.isEmpty {
                Button("Remove Key", role: .destructive) {
                    confirm = PendingConfirm(
                        title: "Remove the key?",
                        message: "Titles stop loading until you add a key again.",
                        button: "Remove Key") {
                            credentialText = ""
                            store.credential = ""
                            deletions += 1
                            showToast("Key removed")
                        }
                }
            }
        } header: {
            Text("Catalogue")
        } footer: {
            Text("Titles and artwork load with this key.")
        }
    }

    // MARK: Vela Tunnel and Real-Debrid

    /// A Vela Tunnel: a laptop at home that Real-Debrid traffic goes through. Shown first.
    private var velaTunnelSection: some View {
        Section {
            if debridConnected && debridViaTunnel {
                // Through a tunnel the account is the tunnel owner's: only the password's own details are shown.
                if let nickname = tunnelInfo?.nickname {
                    LabeledContent("Connected As", value: nickname)
                } else {
                    Text("Connected")
                }
                if let tunnelInfo {
                    if let cap = tunnelInfo.capMbps {
                        Text(VelaTunnel.capMessage(cap)).font(.footnote).foregroundStyle(VixTheme.warning)
                    }
                    if !tunnelInfo.allowDownloads {
                        Text("This password can’t download.").font(.footnote).foregroundStyle(.secondary)
                    }
                    if let problem = tunnelInfo.accountProblem {
                        if problem == VelaTunnel.noAccountMessage {
                            Text(problem).font(.footnote).foregroundStyle(VixTheme.warning)
                        } else {
                            InlineProblem(report: ErrorReport(
                                title: "The tunnel’s Real-Debrid account isn’t working",
                                message: "The tunnel’s Real-Debrid account isn’t working right now.",
                                location: "Settings › Servers", doing: "Checking the Vela Tunnel",
                                server: "Vela Tunnel", details: [problem]))
                        }
                    }
                }
                if let debridProblem {
                    InlineProblem(report: debridProblem)
                }
                Button("Disconnect", role: .destructive) { confirmDisconnect("Vela Tunnel") }
            } else if debridConnected {
                Text("Your own Real-Debrid account is connected below. Disconnect it to use a tunnel.")
                    .font(.footnote).foregroundStyle(.secondary)
            } else {
                TextField("Address, like home.duckdns.org", text: $tunnelAddressText)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .keyboardType(.URL)
                SecureField("Password", text: $tunnelPasswordText)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                Button(debridBusy ? "Connecting…" : "Connect") {
                    Task { await connectTunnel() }
                }
                .disabled(debridBusy || tunnelAddressText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                          || tunnelPasswordText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            }
        } header: {
            Text("Vela Tunnel")
        } footer: {
            Text("The tunnel’s owner can see what you watch through it, and this iPhone’s name, IP address and system details.")
        }
        .task(id: debridConnected) {
            guard debridConnected, RealDebrid.isTunnel else { return }
            do {
                let info = try await VelaTunnel.info(force: true)
                tunnelInfo = info
                debridViaTunnel = info != nil
                debridProblem = nil
            } catch {
                debridProblem = ErrorReport(
                    title: "Vela Tunnel", message: "The tunnel isn’t answering right now.",
                    location: "Settings › Servers", doing: "Checking the connection", server: "Vela Tunnel",
                    error: error, details: tunnelInfo?.capMbps.map { [VelaTunnel.capDetail($0)] } ?? [])
            }
        }
    }

    /// Your own Real-Debrid account, with its API token.
    private var realDebridSection: some View {
        Section {
            if debridConnected && !debridViaTunnel {
                LabeledContent("Account", value: debridAccount?.username ?? "Connected")
                if let expiration = debridAccount?.expiration {
                    LabeledContent("Premium Until", value: expiration.formatted(date: .abbreviated, time: .omitted))
                }
                if debridAccount?.premium == false {
                    Text("This account has no premium time left, so nothing can play.")
                        .font(.footnote).foregroundStyle(VixTheme.warning)
                }
                if let debridProblem {
                    InlineProblem(report: debridProblem)
                }
                Button("Disconnect", role: .destructive) { confirmDisconnect("Real-Debrid") }
            } else if debridConnected {
                Text("Not in use while your Vela Tunnel is connected.")
                    .font(.footnote).foregroundStyle(.secondary)
            } else {
                SecureField("API token", text: $debridTokenText)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                Button(debridBusy ? "Connecting…" : "Connect") {
                    Task { await connectDebrid() }
                }
                .disabled(debridBusy || debridTokenText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                if let tokenPage = URL(string: "https://real-debrid.com/apitoken") {
                    Link("Get Your Token", destination: tokenPage)
                }
            }
        } header: {
            Text("Real-Debrid")
        } footer: {
            Text("Use your own Real-Debrid account instead of a tunnel.")
        }
        .task(id: debridConnected) {
            guard debridConnected, !RealDebrid.isTunnel, let token = RealDebrid.token() else { return }
            do {
                debridAccount = try await RealDebrid.account(token: token)
                debridProblem = nil
            } catch {
                debridProblem = ErrorReport(
                    title: "Real-Debrid", message: "Real-Debrid isn’t answering right now.",
                    location: "Settings › Servers", doing: "Checking the connection", server: "Real-Debrid", error: error)
            }
        }
    }

    /// Asks before forgetting the token or the tunnel.
    private func confirmDisconnect(_ what: String) {
        confirm = PendingConfirm(
            title: "Disconnect \(what)?",
            message: "Its server disappears from the list until you connect again.",
            button: "Disconnect") {
                disconnectDebrid("\(what) disconnected")
            }
    }

    /// Forgets the token or the tunnel (there is only ever one).
    private func disconnectDebrid(_ message: String) {
        RealDebrid.clearToken()
        DebridLink.shared.refresh()
        showToast(message)
        debridConnected = false
        debridViaTunnel = false
        debridAccount = nil
        tunnelInfo = nil
        debridProblem = nil
    }

    // MARK: Real-Debrid / Vela Tunnel player

    @AppStorage(RemuxService.enabledKey) private var torrentioApplePlayer = RemuxService.enabledByDefault

    @AppStorage(SegmentScanSetting.key) private var mpvSegmentSearch = SegmentScanSetting.wifiOnly.rawValue

    private var torrentioPlayerSection: some View {
        Section {
            Toggle("Use Apple’s Player (Experimental)", isOn: $torrentioApplePlayer)
            NavigationLink("Player Log") { RemuxLogView() }
        } header: {
            Text("Player")
        } footer: {
            Text("Apple’s player adds Picture in Picture to most files, and switches back by itself when one won’t play.")
        }
    }

    private var segmentSearchSection: some View {
        Section {
            Picker("Find Recorded Segments", selection: $mpvSegmentSearch) {
                Text("Wi-Fi Only").tag(SegmentScanSetting.wifiOnly.rawValue)
                Text("Always").tag(SegmentScanSetting.always.rawValue)
                Text("Off").tag(SegmentScanSetting.off.rawValue)
            }
        } footer: {
            Text("For files Apple’s player can’t play, this reads part of the file again, which uses data.")
        }
    }

    // MARK: SubDL (more captions)

    private var subdlSection: some View {
        Section {
            if subdlConnected {
                LabeledContent("SubDL", value: "Connected")
                Button("Disconnect", role: .destructive) {
                    confirm = PendingConfirm(
                        title: "Disconnect SubDL?",
                        message: "Its captions stop appearing in the player. You’ll need the key to connect again.",
                        button: "Disconnect") {
                            SubDL.clearKey()
                            subdlConnected = false
                            showToast("SubDL disconnected")
                        }
                }
            } else {
                SecureField("SubDL API key", text: $subdlKeyText)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                Button(subdlBusy ? "Checking…" : "Connect") {
                    Task { await connectSubDL() }
                }
                .disabled(subdlBusy || subdlKeyText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                if let panel = URL(string: "https://subdl.com/panel") {
                    Link("Get a Free Key", destination: panel)
                }
            }
        } header: {
            Text("More Captions")
        } footer: {
            Text("Adds caption languages that some titles don’t come with.")
        }
    }

    private func connectSubDL() async {
        let key = subdlKeyText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard SubDL.looksLikeKey(key) else {
            showToast("That doesn’t look like a SubDL API key")
            return
        }
        subdlBusy = true
        defer { subdlBusy = false }
        do {
            try await SubDL.check(key: key)
            guard SubDL.saveKey(key) else {
                failure = ErrorReport(title: "Couldn’t save the key", message: "Try again.",
                                      location: "Settings › General", doing: "Connecting SubDL",
                                      details: ["Keychain save failed"])
                return
            }
            subdlKeyText = ""
            subdlConnected = true
            showToast("SubDL connected")
        } catch {
            failure = ErrorReport(title: "Couldn’t connect SubDL",
                                  message: Self.connectAdvice(error, otherwise: "That key didn’t work. Check it, then try again."),
                                  location: "Settings › General", doing: "Connecting SubDL", error: error)
        }
    }

    private func connectTunnel() async {
        guard let address = VelaTunnel.origin(from: tunnelAddressText) else {
            showToast("That doesn\u{2019}t look like an address")
            return
        }
        let password = tunnelPasswordText.trimmingCharacters(in: .whitespacesAndNewlines)
        debridBusy = true
        defer { debridBusy = false }
        do {
            let info = try await VelaTunnel.hello(address: address, password: password)
            guard RealDebrid.saveTunnel(address: address, password: password) else {
                failure = ErrorReport(title: "Couldn\u{2019}t save the tunnel", message: "Try again.",
                                      location: "Settings › Servers", doing: "Connecting a Vela Tunnel",
                                      server: "Vela Tunnel", details: ["Keychain save failed"])
                return
            }
            VelaTunnel.remember(info)
            tunnelInfo = info
            debridAccount = info.account
            debridProblem = nil
            tunnelAddressText = ""
            tunnelPasswordText = ""
            debridViaTunnel = true
            debridConnected = true
            DebridLink.shared.refresh()
            // A capped password is told so straight away: some files will be unavailable.
            showToast(info.capMbps.map(VelaTunnel.capMessage) ?? "Vela Tunnel connected")
        } catch {
            failure = ErrorReport(title: "Couldn\u{2019}t connect to the Vela Tunnel",
                                  message: "Check the address and password, and that the tunnel\u{2019}s computer is on.",
                                  location: "Settings › Servers", doing: "Connecting a Vela Tunnel",
                                  server: "Vela Tunnel", error: error)
        }
    }

    private func connectDebrid() async {
        let token = debridTokenText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard RealDebrid.looksLikeToken(token) else {
            showToast("That doesn’t look like a Real-Debrid token")
            return
        }
        debridBusy = true
        defer { debridBusy = false }
        do {
            let account = try await RealDebrid.account(token: token)
            guard RealDebrid.saveToken(token) else {
                failure = ErrorReport(title: "Couldn’t save the token", message: "Try again.",
                                      location: "Settings › Servers", doing: "Connecting Real-Debrid",
                                      server: "Real-Debrid", details: ["Keychain save failed"])
                return
            }
            debridAccount = account
            debridProblem = nil
            debridTokenText = ""
            debridViaTunnel = false
            tunnelInfo = nil
            debridConnected = true
            DebridLink.shared.refresh()
            showToast("Real-Debrid connected")
        } catch {
            failure = ErrorReport(title: "Couldn’t connect Real-Debrid",
                                  message: Self.connectAdvice(error, otherwise: "That token didn’t work. Copy it again from real-debrid.com, then try again."),
                                  location: "Settings › Servers", doing: "Connecting Real-Debrid",
                                  server: "Real-Debrid", error: error)
        }
    }

    @AppStorage("vela_party_paste_banner") private var pasteBannerEnabled = true

    private var partySection: some View {
        Section {
            if PartySession.shared.active {
                Button("Open Watch Party") { PartySession.shared.sheetOpen = true }
            } else {
                PasteButton(payloadType: String.self) { strings in
                    Task { @MainActor in if let s = strings.first { PartySession.shared.join(s) } }
                }
                .labelStyle(.titleAndIcon)
            }
            Toggle("Offer to Join Copied Links", isOn: $pasteBannerEnabled)
        } header: {
            Text("Watch Party")
        } footer: {
            Text("Paste a watch party link here if tapping it doesn’t open Vela.")
        }
    }

    @ViewBuilder private var devicesSection: some View {
        partySection
        Section {
            NavigationLink {
                DevicesView()
            } label: {
                HStack {
                    Label("Computers", systemImage: "desktopcomputer")
                    Spacer()
                    Text(DeviceLink.shared.connectedDesktop?.name ?? (DeviceLink.shared.paired.isEmpty ? "Connect" : "Not Connected"))
                        .foregroundStyle(.secondary)
                }
            }
        } footer: {
            Text("Play on your computer from this iPhone, and keep both in sync.")
        }
    }

    private var performanceSection: some View {
        Section {
            // Applies at once through the environment; only the bars at the top and bottom (UIKit appearance) wait
            // for the next launch, which the footer says.
            Toggle("Performance Mode", isOn: Binding(
                get: { store.performanceMode },
                set: { store.performanceMode = $0 }
            ))
            Toggle("Maximum Performance", isOn: Binding(
                get: { store.ultraPerformanceMode },
                set: { store.ultraPerformanceMode = $0 }
            ))
        } header: {
            Text("Performance")
        } footer: {
            Text("For older iPhones. The top and bottom bars change the next time you open Vela.")
        }
    }

    private static func clock(_ t: Double?) -> String {
        guard let t, t.isFinite else { return "–" }
        let s = Int(t)
        return s >= 3600 ? String(format: "%d:%02d:%02d", s / 3600, (s % 3600) / 60, s % 60) : String(format: "%d:%02d", s / 60, s % 60)
    }

    private var playerSection: some View {
        Section {
            Picker("Skip Back and Forward By", selection: Binding(
                get: { store.seekInterval },
                set: { store.seekInterval = $0 }
            )) {
                ForEach(AppStore.seekIntervalOptions, id: \.self) { seconds in
                    Text("\(seconds)s").tag(seconds)
                }
            }
            .pickerStyle(.segmented)
            Picker("Rotate Direction", selection: $rotateClockwise) {
                Text("Clockwise").tag(true)
                Text("Anticlockwise").tag(false)
            }
        } header: {
            Text("Player")
        } footer: {
            Text("Double-tap either side of the video to skip back or forward by this much.")
        }
    }


    @AppStorage(CaptionOverlay.diagnosticsKey) private var captionDiagnostics = false
    @AppStorage(SpeakerModelChoice.key) private var speakerModelRaw = SpeakerModelChoice.current.rawValue

    private var speakerModelLabel: String {
        SpeakerModelChoice(rawValue: speakerModelRaw)?.title ?? SpeakerModelChoice.current.title
    }

    private var captionsSection: some View {
        Section {
            NavigationLink {
                CaptionStyleSettingsView()
            } label: {
                LabeledContent("Caption Style", value: CaptionSize(rawValue: captionScale)?.label ?? "")
            }
            NavigationLink {
                SpeakerModelSettingsView()
            } label: {
                LabeledContent("Split by Speaker", value: speakerModelLabel)
            }
            Toggle("Caption Diagnostics", isOn: $captionDiagnostics)
        } header: {
            Text("Captions")
        } footer: {
            Text("Caption Diagnostics shows how far ahead auto captions are ready, at the top of the player.")
        }
    }

    private var introSection: some View {
        Section {
            Toggle("Skip Intros Automatically", isOn: Binding(
                get: { store.autoSkipIntro },
                set: { store.autoSkipIntro = $0 }
            ))
        } header: {
            Text("Skipping")
        } footer: {
            Text("In a watch party, only the host skips.")
        }
    }

    /// Intro times set for a whole show in an earlier version: they still apply, so they can be removed here.
    @ViewBuilder private var introOverridesSection: some View {
        if !store.introOverrides.isEmpty {
            Section {
                ForEach(store.introOverrides.keys.sorted(), id: \.self) { key in
                    if let o = store.introOverrides[key] {
                        HStack {
                            VStack(alignment: .leading, spacing: 2) {
                                Text(o.title.isEmpty ? "Untitled Show" : o.title)
                                Text(o.isComplete ? "\(Self.clock(o.start)) to \(Self.clock(o.end))" : "Incomplete, so not used")
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                            }
                            Spacer()
                            Button(role: .destructive) {
                                store.introOverrides[key] = nil
                                deletions += 1
                            } label: {
                                Image(systemName: "trash")
                                    .frame(minWidth: 44, minHeight: 44)
                                    .contentShape(Rectangle())
                            }
                            .buttonStyle(.borderless)
                            .accessibilityLabel("Remove the intro time for \(o.title.isEmpty ? "this show" : o.title)")
                        }
                    }
                }
            } header: {
                Text("Intro Times from an Earlier Version")
            } footer: {
                Text("These still skip the intro in every episode of these shows.")
            }
        }
    }

    @ViewBuilder private var titleSettingsSection: some View {
        let customised = store.titleSettings.filter { $0.value.isCustomised || !$0.value.skipping.allSegments.isEmpty }
        if !customised.isEmpty {
            Section {
                ForEach(customised.keys.sorted { (customised[$0]?.title ?? $0) < (customised[$1]?.title ?? $1) }, id: \.self) { key in
                    if let settings = customised[key] {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(settings.title.isEmpty ? key : settings.title)
                            Text(titleSettingsSummary(settings))
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        }
                        .swipeActions(edge: .trailing) {
                            Button(role: .destructive) {
                                store.resetTitleSettings(key: key)
                                showToast("\(settings.kind.settingsTitle) reset")
                            } label: {
                                Label("Reset", systemImage: "arrow.counterclockwise")
                            }
                        }
                    }
                }
            } header: {
                Text("Titles with Their Own Settings")
            } footer: {
                Text("Change these under each title’s player; swipe to reset one.")
            }
        }
    }

    private func titleSettingsSummary(_ settings: TitleSettings) -> String {
        var parts: [String] = []
        if settings.caption.enabled { parts.append("Captions") }
        if settings.captionTiming.enabled { parts.append("Caption timing") }
        if settings.audio.enabled { parts.append(settings.kind == .anime ? "Sub or Dub" : "Audio") }
        if settings.skipping.enabled {
            let count = settings.skipping.allSegments.count
            parts.append(settings.skipping.source == .recorded ? (count == 1 ? "1 segment" : "\(count) segments") : "Automatic skips")
        }
        return parts.isEmpty ? "Recorded segments kept" : parts.joined(separator: " · ")
    }

    private var cardSizeSection: some View {
        Section("Posters") {
            Picker("Poster Size", selection: Binding(
                get: { store.cardSize },
                set: { store.cardSize = $0 }
            )) {
                Text("Compact").tag(AppStore.CardSize.compact)
                Text("Large").tag(AppStore.CardSize.large)
            }
            .pickerStyle(.segmented)
        }
    }

    private var searchHistorySection: some View {
        Section("History") {
            Button("Clear Watch History…", role: .destructive) {
                confirm = PendingConfirm(
                    title: "Clear watch history?",
                    message: "Everything leaves Continue Watching on this iPhone.",
                    button: "Clear Watch History") {
                        store.recents = []
                        deletions += 1
                        showToast("Watch history cleared")
                    }
            }
            .disabled(store.recents.isEmpty)

            Button("Clear Recent Searches", role: .destructive) {
                store.clearSearchHistory()
                deletions += 1
                showToast("Recent searches cleared")
            }
            .disabled(store.searchHistory.isEmpty)
        }
    }

    private var aboutSection: some View {
        Section {
            LabeledContent("Version", value: Bundle.main.appVersionString)
        } header: {
            Text("About")
        } footer: {
            // The skip times' licence asks for this notice.
            Text("Skip times come from SkipDB, under the Open Database License.")
        }
    }

    // MARK: - Server management

    /// One row of the server list: its place in the stored list and the server.
    private struct ServerRow: Identifiable {
        let index: Int
        let server: StreamServer
        var id: UUID { server.id }
    }

    private var shownServerRows: [ServerRow] {
        store.servers.shownIndices.map { ServerRow(index: $0, server: store.servers[$0]) }
    }

    /// An address as shown in a row: without its scheme.
    private static func shownBase(_ base: String) -> String {
        base.replacingOccurrences(of: "^https?://", with: "", options: .regularExpression)
    }

    private var serverManagementSection: some View {
        Section {
            ForEach(shownServerRows) { row in
                let index = row.index
                let server = row.server
                VStack(alignment: .leading, spacing: 2) {
                    Text(server.shownName).font(.subheadline.weight(.semibold))
                    Text(server.isTorrentio ? server.shownAddress : Self.shownBase(server.shownAddress))
                        .font(.caption).foregroundStyle(.secondary).lineLimit(1)
                }
                // Real-Debrid / Vela Tunnel comes and goes with the account below: it isn't edited or deleted here.
                .swipeActions(edge: .trailing) {
                    if !server.isTorrentio {
                        Button(role: .destructive) {
                            confirmDeleteServer(server)
                        } label: {
                            Label("Delete", systemImage: "trash")
                        }
                        Button {
                            editingIndex = index
                            newServerName = server.name
                            newServerURL = server.base
                        } label: {
                            Label("Edit", systemImage: "pencil")
                        }
                        .tint(.gray)
                    }
                }
            }
            // Touch and hold a server, then drag it. New titles start on the top one.
            .onMove { from, to in
                // A server being edited keeps its edit after moving.
                let editingID = editingIndex.flatMap { store.servers.indices.contains($0) ? store.servers[$0].id : nil }
                // The offsets are among the shown servers: a hidden one keeps its place.
                let shown = store.servers.shownIndices
                var order = shown
                order.move(fromOffsets: from, toOffset: to)
                var reordered = store.servers
                for (slot, source) in zip(shown, order) { reordered[slot] = store.servers[source] }
                store.servers = reordered
                editingIndex = editingID.flatMap { id in store.servers.firstIndex { $0.id == id } }
            }

            VStack(alignment: .leading, spacing: 8) {
                TextField("Name", text: $newServerName)
                TextField("Address, like https://vixsrc.to", text: $newServerURL)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .keyboardType(.URL)

                HStack {
                    if let status = serverStatus {
                        Text(status.text)
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(status.isError ? VixTheme.danger : VixTheme.success)
                    }
                    Spacer()
                    Button {
                        Task { await addOrUpdateServer() }
                    } label: {
                        if isTestingServer {
                            ProgressView()
                        } else {
                            Text(editingIndex == nil ? "Add Server" : "Save")
                        }
                    }
                    .buttonStyle(.borderedProminent)
                    .tint(.white)
                    .foregroundStyle(.black)
                    .disabled(isTestingServer)
                }
            }
            .padding(.top, 4)
        } header: {
            HStack {
                Text("Servers")
                Spacer()
                // Shows drag handles; touch-and-hold dragging works without it too.
                EditButton()
                    .font(.footnote.weight(.semibold))
                    .textCase(nil)
            }
        } footer: {
            Text("Titles play from the top server first; tap Edit to change the order.")
        }
    }

    private func confirmDeleteServer(_ server: StreamServer) {
        let name = server.shownName
        confirm = PendingConfirm(
            title: "Delete \(name)?",
            message: "You can add it again later with its address.",
            button: "Delete Server") {
                guard let index = store.servers.firstIndex(where: { $0.id == server.id }) else { return }
                store.removeServer(at: index)
                deletions += 1
                showToast("\(name) deleted")
            }
    }

    // MARK: - Anime servers

    private var animeToggleSection: some View {
        Section {
            Toggle("Show Anime", isOn: Binding(
                get: { store.animeEnabled },
                set: { store.animeEnabled = $0 }
            ))
        }
    }

    private var animeServerSection: some View {
        Section {
            ForEach(Array(store.animeServers.enumerated()), id: \.offset) { index, server in
                VStack(alignment: .leading, spacing: 2) {
                    Text(server.name).font(.subheadline.weight(.semibold))
                    Text(Self.shownBase(server.base)).font(.caption).foregroundStyle(.secondary).lineLimit(1)
                }
                .swipeActions(edge: .trailing) {
                    Button(role: .destructive) {
                        confirmDeleteAnimeServer(server)
                    } label: {
                        Label("Delete", systemImage: "trash")
                    }
                    Button {
                        editingAnimeIndex = index
                        newAnimeServerName = server.name
                        newAnimeServerURL = server.base
                    } label: {
                        Label("Edit", systemImage: "pencil")
                    }
                    .tint(.gray)
                }
            }

            VStack(alignment: .leading, spacing: 8) {
                TextField("Name", text: $newAnimeServerName)
                TextField("Address, like https://animekaitv.to", text: $newAnimeServerURL)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .keyboardType(.URL)

                HStack {
                    if let status = animeServerStatus {
                        Text(status.text)
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(status.isError ? VixTheme.danger : VixTheme.success)
                    }
                    Spacer()
                    Button {
                        Task { await addOrUpdateAnimeServer() }
                    } label: {
                        if isTestingAnimeServer {
                            ProgressView()
                        } else {
                            Text(editingAnimeIndex == nil ? "Add Server" : "Save")
                        }
                    }
                    .buttonStyle(.borderedProminent)
                    .tint(.white)
                    .foregroundStyle(.black)
                    .disabled(isTestingAnimeServer)
                }
            }
            .padding(.top, 4)

            if store.animeServers.isEmpty {
                Button("Restore Default Anime Servers") {
                    store.animeServers = AnimeServer.defaults
                    showToast("Anime servers restored")
                }
            }
        } header: {
            Text("Anime Servers")
        } footer: {
            Text("The first server fills the Anime tab.")
        }
    }

    private func confirmDeleteAnimeServer(_ server: AnimeServer) {
        confirm = PendingConfirm(
            title: "Delete \(server.name)?",
            message: "You can add it again later with its address.",
            button: "Delete Server") {
                guard let index = store.animeServers.firstIndex(where: { $0.id == server.id }) else { return }
                store.removeAnimeServer(at: index)
                deletions += 1
                showToast("\(server.name) deleted")
            }
    }

    private func addOrUpdateAnimeServer() async {
        let name = newAnimeServerName.trimmingCharacters(in: .whitespaces)
        var url = newAnimeServerURL.trimmingCharacters(in: .whitespaces)
        guard !name.isEmpty, !url.isEmpty else {
            animeServerStatus = ("Enter a name and an address", true)
            return
        }
        if !url.hasPrefix("http://") && !url.hasPrefix("https://") { url = "https://" + url }
        if url.hasSuffix("/") { url.removeLast() }

        isTestingAnimeServer = true
        animeServerStatus = ("Testing…", false)
        let reachable = await testServer(URL(string: url + "/filter?keyword=naruto"))
        isTestingAnimeServer = false

        guard reachable else {
            animeServerStatus = ("That server didn’t respond. Check the address.", true)
            return
        }
        store.addOrUpdateAnimeServer(AnimeServer(name: name, base: url), replacing: editingAnimeIndex)
        animeServerStatus = (editingAnimeIndex == nil ? "Server added" : "Server saved", false)
        editingAnimeIndex = nil
        newAnimeServerName = ""
        newAnimeServerURL = ""
        showToast("Anime servers updated")
    }

    // MARK: - Backup

    private var backupSection: some View {
        Section {
            Button {
                do {
                    exportDocument = VelaBackupDocument(data: try store.exportBackup())
                    isExporting = true
                } catch {
                    failure = ErrorReport(title: "Couldn’t create the backup", message: "Try again.",
                                          location: "Settings › Data", doing: "Exporting a backup", error: error)
                }
            } label: {
                Label("Export Backup…", systemImage: "square.and.arrow.up")
            }
            Button {
                isImporting = true
            } label: {
                Label("Import Backup…", systemImage: "square.and.arrow.down")
            }
        } header: {
            Text("Backup")
        } footer: {
            Text("A backup has your key, favourites, history, servers and settings, so keep it private.")
        }
    }

    private func performImport() {
        guard let url = pendingImportURL else { return }
        pendingImportURL = nil
        let scoped = url.startAccessingSecurityScopedResource()
        defer { if scoped { url.stopAccessingSecurityScopedResource() } }
        do {
            try store.importBackup(try Data(contentsOf: url))
            credentialText = store.credential
            showToast("Backup imported")
        } catch {
            failure = ErrorReport(title: "Couldn’t import this backup", message: "Choose a backup file exported from Vela.",
                                  location: "Settings › Data", doing: "Importing a backup", error: error)
        }
    }

    private func addOrUpdateServer() async {
        let name = newServerName.trimmingCharacters(in: .whitespaces)
        var url = newServerURL.trimmingCharacters(in: .whitespaces)
        guard !name.isEmpty, !url.isEmpty else {
            serverStatus = ("Enter a name and an address", true)
            return
        }
        if !url.hasPrefix("http://") && !url.hasPrefix("https://") {
            url = "https://" + url
        }

        isTestingServer = true
        serverStatus = ("Testing…", false)
        let testURL = URL(string: url.hasSuffix("/") ? String(url.dropLast()) + "/movie/157336" : url + "/movie/157336")
        let reachable = await testServer(testURL)
        isTestingServer = false

        guard reachable else {
            serverStatus = ("That server didn’t respond. Check the address.", true)
            return
        }

        let server = StreamServer(name: name, base: url.hasSuffix("/") ? String(url.dropLast()) : url)
        store.addOrUpdateServer(server, replacing: editingIndex)
        serverStatus = (editingIndex == nil ? "Server added" : "Server saved", false)
        editingIndex = nil
        newServerName = ""
        newServerURL = ""
        showToast("Servers updated")
    }

    private func testServer(_ url: URL?) async -> Bool {
        guard let url else { return false }
        var request = URLRequest(url: url)
        request.httpMethod = "HEAD"
        request.timeoutInterval = 8
        do {
            let (_, response) = try await URLSession.shared.data(for: request)
            guard let http = response as? HTTPURLResponse else { return false }
            // Any HTTPURLResponse used to count as success, so a typo'd host
            // that merely resolves would "pass". Require a non-error status,
            // matching `testServerUrl` in index.html.
            return (200..<400).contains(http.statusCode)
        } catch {
            return false
        }
    }

    private func save() {
        let value = credentialText.trimmingCharacters(in: .whitespaces)
        guard !value.isEmpty else {
            showToast("Paste a key first")
            return
        }
        store.credential = value
        showToast("Key saved")
    }
}

/// A destructive action waiting for confirmation: the dialog's title, what will be lost, and a button that names it.
private struct PendingConfirm: Identifiable {
    let id = UUID()
    let title: String
    let message: String
    let button: String
    let action: @MainActor () -> Void
    var cancel: (@MainActor () -> Void)? = nil

    init(title: String, message: String, button: String, action: @escaping @MainActor () -> Void,
         cancel: (@MainActor () -> Void)? = nil) {
        self.title = title
        self.message = message
        self.button = button
        self.action = action
        self.cancel = cancel
    }
}

/// The Settings pages' alert for a failed action (title, one sentence, Copy Details) and their confirmation dialog.
/// Attached to each pushed page, so they show over it.
private struct SettingsPresenters: ViewModifier {
    @Binding var failure: ErrorReport?
    @Binding var confirm: PendingConfirm?

    func body(content: Content) -> some View {
        content
            .alert(failure?.title ?? "", isPresented: Binding(
                get: { failure != nil },
                set: { if !$0 { failure = nil } }
            ), presenting: failure) { report in
                Button("Copy Details") { report.copy() }
                Button("OK", role: .cancel) {}
            } message: { report in
                Text(report.message ?? "")
            }
            .confirmationDialog(confirm?.title ?? "", isPresented: Binding(
                get: { confirm != nil },
                set: { if !$0 { confirm = nil } }
            ), titleVisibility: .visible, presenting: confirm) { pending in
                Button(pending.button, role: .destructive) { pending.action() }
                Button("Cancel", role: .cancel) { pending.cancel?() }
            } message: { pending in
                Text(pending.message)
            }
    }
}

/// A problem shown inside a section: one sentence, then Copy Details.
private struct InlineProblem: View {
    let report: ErrorReport

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(report.message ?? report.title)
                .font(.footnote)
                .foregroundStyle(VixTheme.danger)
            CopyDetailsButton(report: report)
                .font(.footnote)
                .buttonStyle(.borderless)
        }
    }
}

/// Settings-app style category row: a white glyph on a quiet rounded square,
/// a title, and an optional trailing value. The chrome stays monochrome
/// (DESIGN.md, Principles): artwork carries the colour.
private struct SettingsCategoryRow: View {
    let title: String
    let symbol: String
    var value: String? = nil

    var body: some View {
        HStack(spacing: 12) {
            Image(systemName: symbol)
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(VixTheme.primaryText)
                .frame(width: 29, height: 29)
                .background(VixTheme.cardBackground, in: RoundedRectangle(cornerRadius: VixTheme.Radius.small, style: .continuous))
                .accessibilityHidden(true)
            Text(title)
            Spacer(minLength: 8)
            if let value {
                Text(value)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
            }
        }
        .accessibilityElement(children: .combine)
    }
}

/// Document picker that copies the chosen file into the app's tmp folder.
struct BackupDocumentPicker: UIViewControllerRepresentable {
    let onPick: (URL) -> Void

    func makeUIViewController(context: Context) -> UIDocumentPickerViewController {
        let picker = UIDocumentPickerViewController(forOpeningContentTypes: [.json, .plainText, .data, .item], asCopy: true)
        picker.allowsMultipleSelection = false
        picker.delegate = context.coordinator
        return picker
    }

    func updateUIViewController(_ controller: UIDocumentPickerViewController, context: Context) {}

    func makeCoordinator() -> Coordinator { Coordinator(onPick: onPick) }

    final class Coordinator: NSObject, UIDocumentPickerDelegate {
        let onPick: (URL) -> Void
        init(onPick: @escaping (URL) -> Void) { self.onPick = onPick }

        func documentPicker(_ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) {
            if let url = urls.first { onPick(url) }
        }
    }
}

/// JSON backup file handed to `fileExporter`.
struct VelaBackupDocument: FileDocument {
    static var readableContentTypes: [UTType] { [.json] }
    var data: Data

    init(data: Data) { self.data = data }

    init(configuration: ReadConfiguration) throws {
        guard let data = configuration.file.regularFileContents else { throw CocoaError(.fileReadCorruptFile) }
        self.data = data
    }

    func fileWrapper(configuration: WriteConfiguration) throws -> FileWrapper {
        FileWrapper(regularFileWithContents: data)
    }
}

private extension Bundle {
    var appVersionString: String {
        let version = infoDictionary?["CFBundleShortVersionString"] as? String ?? "1.0"
        return version
    }
}
