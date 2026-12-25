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
    @State private var showRestartAlert = false
    @State private var newAnimeServerName = ""
    @State private var newAnimeServerURL = ""
    @State private var editingAnimeIndex: Int?
    @State private var animeServerStatus: (text: String, isError: Bool)?
    @State private var isTestingAnimeServer = false
    @State private var exportDocument: VelaBackupDocument?
    @State private var isExporting = false
    @State private var isImporting = false
    @State private var showImportConfirm = false
    @State private var pendingImportURL: URL?
    @AppStorage(CaptionSize.storageKey) private var captionScale = CaptionSize.medium.rawValue
    @AppStorage("vela_rotate_clockwise") private var rotateClockwise = true
    @State private var debridTokenText = ""
    @State private var debridConnected = RealDebrid.token() != nil
    @State private var debridAccount: RealDebrid.Account?
    @State private var debridError: String?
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
                        SettingsCategoryRow(title: "General", symbol: "gearshape.fill", color: .gray,
                                            value: store.credential.isEmpty ? "Add TMDB Key" : nil)
                    }
                    NavigationLink { appearancePage } label: {
                        SettingsCategoryRow(title: "Appearance", symbol: "paintbrush.fill", color: .blue)
                    }
                    NavigationLink { playbackPage } label: {
                        SettingsCategoryRow(title: "Playback", symbol: "play.rectangle.fill", color: .red)
                    }
                }

                Section {
                    NavigationLink { serversPage } label: {
                        SettingsCategoryRow(title: "Servers", symbol: "server.rack", color: .indigo,
                                            value: "\(store.servers.shownIndices.count)")
                    }
                    // Only with Real-Debrid connected: everything on it works through that account.
                    if debridConnected {
                        NavigationLink { torrentioPage } label: {
                            SettingsCategoryRow(title: "Torrentio", symbol: "arrow.down.circle.fill", color: .teal)
                        }
                    }
                    NavigationLink { animePage } label: {
                        SettingsCategoryRow(title: "Anime", symbol: "sparkles", color: .pink,
                                            value: store.animeEnabled ? "On" : "Off")
                    }
                }

                Section {
                    NavigationLink { devicesPage } label: {
                        SettingsCategoryRow(title: "Watch Together & Devices", symbol: "person.2.fill", color: .green,
                                            value: DeviceLink.shared.connectedDesktop?.name)
                    }
                    NavigationLink { dataPage } label: {
                        SettingsCategoryRow(title: "Data", symbol: "externaldrive.fill", color: .orange)
                    }
                    NavigationLink { ModelsSettingsView() } label: {
                        SettingsCategoryRow(title: "Models", symbol: "cpu.fill", color: .purple)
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
        .onAppear { credentialText = store.credential }
    }

    private var storeAccountName: String { CloudAccount.shared.username ?? "Sign In" }

    private var accountRow: some View {
        HStack(spacing: 12) {
            Group {
                if let username = CloudAccount.shared.username {
                    Text(String(username.prefix(1)).uppercased())
                        .font(.title3.weight(.bold))
                        .foregroundStyle(.white)
                        .frame(width: 44, height: 44)
                        .background(Circle().fill(Color.blue.gradient))
                } else {
                    Image(systemName: "person.crop.circle.fill")
                        .font(.system(size: 44))
                        .foregroundStyle(.blue)
                }
            }
            .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 2) {
                Text(storeAccountName)
                    .font(.headline)
                Text(CloudAccount.shared.username == nil ? "Sign in or create a Vela account" : "Vela Cloud, sync and devices")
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
    }

    private var appearancePage: some View {
        Form {
            performanceSection
            cardSizeSection
        }
        .navigationTitle("Appearance")
        .navigationBarTitleDisplayMode(.inline)
        .alert("Restart Required", isPresented: $showRestartAlert) {
            Button("Restart Now", role: .destructive) {
                // exit(0) is the accepted iOS pattern for forced app restart.
                // The OS relaunches the app cleanly from scratch.
                exit(0)
            }
            Button("Later", role: .cancel) {}
        } message: {
            Text("Performance mode changes take full effect after restarting Vela.")
        }
    }

    private var playbackPage: some View {
        Form {
            playerSection
            introSection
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
    }

    /// Everything that works through the Real-Debrid account: downloads and how Torrentio's files play.
    private var torrentioPage: some View {
        Form {
            Section {
                NavigationLink { DownloadsView() } label: {
                    Label("Downloads", systemImage: "arrow.down.circle")
                }
            } footer: {
                Text("What you’ve asked Real-Debrid to fetch, with progress and time left. Start one from a title’s page on the Torrentio server.")
            }
            torrentioPlayerSection
        }
        .navigationTitle("Torrentio")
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
    }

    private var devicesPage: some View {
        Form {
            devicesSection
        }
        .navigationTitle("Watch Together & Devices")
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
            if case .success = result { showToast("Vela data exported") }
            exportDocument = nil
        }
        // UIKit picker in copy mode: works without security-scoped access,
        // which sandboxed hosts like LiveContainer don't always grant, and
        // accepts any file so a backup renamed or saved as .txt still opens.
        .sheet(isPresented: $isImporting) {
            BackupDocumentPicker { url in
                isImporting = false
                pendingImportURL = url
                showImportConfirm = true
            }
            .ignoresSafeArea()
        }
        .alert("Import Vela Data?", isPresented: $showImportConfirm) {
            Button("Import", role: .destructive) { performImport() }
            Button("Cancel", role: .cancel) { pendingImportURL = nil }
        } message: {
            Text("This replaces your current key, history, favourites and settings with the backup.")
        }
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

    private var credentialSection: some View {
        Section {
            HStack {
                Group {
                    if showCredential {
                        TextField("TMDB API key or read access token", text: $credentialText)
                    } else {
                        SecureField("TMDB API key or read access token", text: $credentialText)
                    }
                }
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                Button {
                    showCredential.toggle()
                } label: {
                    Image(systemName: showCredential ? "eye.slash" : "eye")
                }
                .buttonStyle(.plain)
                .accessibilityLabel(showCredential ? "Hide credential" : "Show credential")
            }

            Button("Save Key") { save() }
            if !store.credential.isEmpty {
                Button("Clear Key", role: .destructive) {
                    credentialText = ""
                    store.credential = ""
                    showToast("TMDB key cleared")
                }
            }
        } header: {
            Text("TMDB API Key")
        } footer: {
            Text("VixSrc is currently the only streaming API we've tested that doesn't display ads. You can add your own APIs below. The app blocks pop-ups and redirects, but this may not work with untested APIs.")
        }
    }

    // MARK: Vela Tunnel and Real-Debrid

    /// A Vela Tunnel: a laptop at home that Real-Debrid traffic goes through. Shown first.
    private var velaTunnelSection: some View {
        Section {
            if debridConnected && debridViaTunnel {
                // Through a tunnel the account is the tunnel owner's: only the password's own details are shown.
                LabeledContent("Connected as", value: tunnelInfo?.nickname ?? "Connected")
                if let tunnelInfo {
                    if let cap = tunnelInfo.capMbps {
                        Text(VelaTunnel.capMessage(cap)).font(.footnote).foregroundStyle(.orange)
                    } else {
                        Text("This password has no streaming limit.").font(.footnote).foregroundStyle(.secondary)
                    }
                    if !tunnelInfo.allowDownloads {
                        Text("This password can’t start downloads.").font(.footnote).foregroundStyle(.secondary)
                    }
                    if let problem = tunnelInfo.accountProblem {
                        Text(problem).font(.footnote).foregroundStyle(.red)
                    }
                }
                if let debridError {
                    Text(debridError).font(.footnote).foregroundStyle(.red)
                }
                Button("Disconnect", role: .destructive) { disconnectDebrid("Vela Tunnel disconnected") }
            } else if debridConnected {
                Text("Your Real-Debrid token is connected below. Disconnect it to use a Vela Tunnel instead.")
                    .font(.footnote).foregroundStyle(.secondary)
            } else {
                TextField("Address (home.duckdns.org)", text: $tunnelAddressText)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .keyboardType(.URL)
                SecureField("Tunnel password", text: $tunnelPasswordText)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                Button(debridBusy ? "Checking…" : "Connect") {
                    Task { await connectTunnel() }
                }
                .disabled(debridBusy || tunnelAddressText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                          || tunnelPasswordText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            }
        } header: {
            Text("Vela Tunnel")
        } footer: {
            Text("A Vela Tunnel is a program on a laptop at home. Real-Debrid traffic goes through it, so it always comes from your home network. It uses https and port 8000. Type http:// in front of the address to go without https (an IP address does). The address and password stay in this iPhone’s Keychain; they aren’t synced or backed up. The tunnel’s owner can see this iPhone’s name, model, system, memory, screen and IP address, and what you watch or download through it. The MAC address and personal files are not sent.")
        }
        .task(id: debridConnected) {
            guard debridConnected, RealDebrid.isTunnel else { return }
            do {
                let info = try await VelaTunnel.info(force: true)
                tunnelInfo = info
                debridViaTunnel = info != nil
                debridError = nil
            } catch {
                debridError = error.localizedDescription
            }
        }
    }

    /// Your own Real-Debrid account, with its API token.
    private var realDebridSection: some View {
        Section {
            if debridConnected && !debridViaTunnel {
                LabeledContent("Account", value: debridAccount?.username ?? "Connected")
                if let expiration = debridAccount?.expiration {
                    LabeledContent("Premium until", value: expiration.formatted(date: .abbreviated, time: .omitted))
                }
                if debridAccount?.premium == false {
                    Text("This account has no premium time, so Torrentio won’t find files.")
                        .font(.footnote).foregroundStyle(.orange)
                }
                if let debridError {
                    Text(debridError).font(.footnote).foregroundStyle(.red)
                }
                Button("Disconnect", role: .destructive) { disconnectDebrid("Real-Debrid disconnected") }
            } else if debridConnected {
                Text("Not used while your Vela Tunnel is connected.")
                    .font(.footnote).foregroundStyle(.secondary)
            } else {
                SecureField("Real-Debrid API token", text: $debridTokenText)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                Button(debridBusy ? "Checking…" : "Connect") {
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
            Text("Your own Real-Debrid account. The token stays in this iPhone’s Keychain; it isn’t synced or backed up.")
        }
        .task(id: debridConnected) {
            guard debridConnected, !RealDebrid.isTunnel, let token = RealDebrid.token() else { return }
            do {
                debridAccount = try await RealDebrid.account(token: token)
                debridError = nil
            } catch {
                debridError = error.localizedDescription
            }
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
        debridError = nil
    }

    // MARK: Torrentio player

    @AppStorage(RemuxService.enabledKey) private var torrentioApplePlayer = false

    @AppStorage(SegmentScanSetting.key) private var mpvSegmentSearch = SegmentScanSetting.wifiOnly.rawValue

    private var torrentioPlayerSection: some View {
        Section {
            Toggle("Use Apple’s player (experimental)", isOn: $torrentioApplePlayer)
            Picker("Find segments in mpv", selection: $mpvSegmentSearch) {
                Text("Wi-Fi only").tag(SegmentScanSetting.wifiOnly.rawValue)
                Text("Always").tag(SegmentScanSetting.always.rawValue)
                Text("Off").tag(SegmentScanSetting.off.rawValue)
            }
            NavigationLink("Player log") { RemuxLogView() }
        } header: {
            Text("Torrentio player")
        } footer: {
            Text("Repackages each file on this iPhone so Apple’s player can play it, which brings back segments, captions and Picture in Picture. Sound is converted to AAC, and the file’s own subtitles are read as it plays. H.264 and HEVC (including HDR10) files use it; AV1, VP9, 10-bit H.264 and Dolby Vision profile 5 still play in the built-in player. If it can’t start a file it falls back by itself.\n\nFiles the built-in player (mpv) plays can still have your recorded segments found: the file is read a second time, a couple of minutes around where each segment usually is, and that uses data. Files whose picture can’t be read (AV1, VP9, 10-bit H.264, Dolby Vision profile 5) are matched by sound only, so segments you recorded by picture alone aren’t found in them.")
        }
    }

    // MARK: SubDL (Torrentio subtitles)

    private var subdlSection: some View {
        Section {
            if subdlConnected {
                LabeledContent("SubDL", value: "Connected")
                Button("Disconnect", role: .destructive) {
                    SubDL.clearKey()
                    subdlConnected = false
                    showToast("SubDL disconnected")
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
            Text("SubDL Subtitles")
        } footer: {
            Text("Adds subtitles from SubDL to Torrentio files, next to the file’s own tracks and OpenSubtitles. The free key allows 2,000 lookups a day. It stays in this iPhone’s Keychain; it isn’t synced or backed up.")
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
                showToast("Couldn’t save the key")
                return
            }
            subdlKeyText = ""
            subdlConnected = true
            showToast("SubDL connected")
        } catch {
            showToast(error.localizedDescription)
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
                showToast("Couldn\u{2019}t save the tunnel")
                return
            }
            VelaTunnel.remember(info)
            tunnelInfo = info
            debridAccount = info.account
            debridError = nil
            tunnelAddressText = ""
            tunnelPasswordText = ""
            debridViaTunnel = true
            debridConnected = true
            DebridLink.shared.refresh()
            // A capped password is told so straight away: some files will be unavailable.
            showToast(info.capMbps.map(VelaTunnel.capMessage) ?? "Vela Tunnel connected")
        } catch {
            showToast(error.localizedDescription)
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
                showToast("Couldn’t save the token")
                return
            }
            debridAccount = account
            debridError = nil
            debridTokenText = ""
            debridViaTunnel = false
            tunnelInfo = nil
            debridConnected = true
            DebridLink.shared.refresh()
            showToast("Real-Debrid connected")
        } catch {
            showToast(error.localizedDescription)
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
            Toggle("Suggest Pasted Party Links", isOn: $pasteBannerEnabled)
        } header: {
            Text("Watch Together")
        } footer: {
            Text("Copy a watch party invite link, then paste it here to join. Useful when tapping the link doesn't open Vela (for example inside LiveContainer). The toggle controls the \"Got a watch party link?\" banner that appears when a link is on your clipboard.")
        }
    }

    @ViewBuilder private var devicesSection: some View {
        partySection
        Section {
            NavigationLink {
                DevicesView()
            } label: {
                HStack {
                    Label("Devices", systemImage: "desktopcomputer")
                    Spacer()
                    Text(DeviceLink.shared.connectedDesktop?.name ?? (DeviceLink.shared.paired.isEmpty ? "Connect" : "Not connected"))
                        .foregroundStyle(.secondary)
                }
            }
        } footer: {
            Text("Pair with Vela on your computer to play there from this iPhone and keep your library in sync.")
        }
    }

    private var performanceSection: some View {
        Section {
            Toggle("Performance Mode", isOn: Binding(
                get: { store.performanceMode },
                set: { newValue in
                    store.performanceMode = newValue
                    showRestartAlert = true
                }
            ))
            Toggle("Ultra Performance Mode", isOn: Binding(
                get: { store.ultraPerformanceMode },
                set: { newValue in
                    store.ultraPerformanceMode = newValue
                    showRestartAlert = true
                }
            ))
        } header: {
            Text("Performance")
        } footer: {
            Text("Performance Mode disables Liquid Glass blur and animations. Ultra Performance Mode also hides backdrop images. Use either on older hardware or to save battery.")
        }
    }

    private static func clock(_ t: Double?) -> String {
        guard let t, t.isFinite else { return "–" }
        let s = Int(t)
        return s >= 3600 ? String(format: "%d:%02d:%02d", s / 3600, (s % 3600) / 60, s % 60) : String(format: "%d:%02d", s / 60, s % 60)
    }

    private var playerSection: some View {
        Section {
            Picker("Double-Tap Skip", selection: Binding(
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
                Text("Counterclockwise").tag(false)
            }
            Toggle("Resume Cache", isOn: $resumeCache)
                .onChange(of: resumeCache) { _, on in
                    if !on { ResumeCacheStore.shared.removeAll() }
                }
            if resumeCache {
                Button("Clear Resume Cache", role: .destructive) {
                    ResumeCacheStore.shared.removeAll()
                    showToast("Resume cache cleared")
                }
            }
        } header: {
            Text("Player")
        } footer: {
            Text("Double-tap the left or right of the video to skip back or forward, and hold either edge for 2× speed. Tap the centre to play or pause. Pinch out to zoom up to 3×; it snaps to fill the screen when close. Pinch in to return to the full picture. The Rotate button turns the picture in the direction above, even with rotation lock on.\n\nResume Cache keeps what was downloaded and not yet played when you leave a movie, episode or anime, so it starts at once next time while the stream starts behind it (nothing extra is downloaded, and subtitles aren't kept). It works for every server and file, Torrentio included, in Apple's player or mpv. If your connection may not keep up once the saved part runs out, a note says so. A saved copy is replaced when you watch it again, and deleted when the title is removed from your history or three days pass without watching it.")
        }
    }

    @AppStorage(ResumeCacheSetting.key) private var resumeCache = true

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
            Text("Caption Style: size, colour, font, background and edge for every caption Vela shows. Split by Speaker starts a new auto-caption line when someone else talks, with an em dash for each speaker in a quick exchange. Caption Diagnostics shows how far ahead auto captions are ready, at the top of the player.")
        }
    }

    private var introSection: some View {
        Section {
            Toggle("Automatically Skip Intros", isOn: Binding(
                get: { store.autoSkipIntro },
                set: { store.autoSkipIntro = $0 }
            ))
            if !store.introOverrides.isEmpty {
                ForEach(store.introOverrides.keys.sorted(), id: \.self) { key in
                    if let o = store.introOverrides[key] {
                        HStack {
                            VStack(alignment: .leading, spacing: 2) {
                                Text(o.title.isEmpty ? key : o.title)
                                Text("Older custom intro \(Self.clock(o.start)) – \(Self.clock(o.end))\(o.isComplete ? "" : " (incomplete)")")
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                            }
                            Spacer()
                            Button(role: .destructive) {
                                store.introOverrides[key] = nil
                            } label: {
                                Image(systemName: "trash")
                            }
                            .buttonStyle(.borderless)
                            .accessibilityLabel("Remove custom intro for \(o.title)")
                        }
                    }
                }
            }
        } header: {
            Text("Intros")
        } footer: {
            Text("Skip actions use SkipDB data (ODbL 1.0), with TheIntroDB or AniSkip fallback; in a watch party only the host skips automatically. To skip your own parts of a show, open Show Settings under its player and record a segment.")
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
                Text("Show & Movie Settings")
            } footer: {
                Text("Titles with their own captions, audio or skipping. Change them under each title's player; swipe to reset one.")
            }
        }
    }

    private func titleSettingsSummary(_ settings: TitleSettings) -> String {
        var parts: [String] = []
        if settings.caption.enabled { parts.append("Captions") }
        if settings.captionTiming.enabled { parts.append("Timing") }
        if settings.audio.enabled { parts.append(settings.kind == .anime ? "Sub/Dub" : "Audio") }
        if settings.skipping.enabled {
            let count = settings.skipping.allSegments.count
            parts.append(settings.skipping.source == .recorded ? (count == 1 ? "1 segment" : "\(count) segments") : "Online skips")
        }
        return parts.isEmpty ? "Recorded segments kept" : parts.joined(separator: " · ")
    }

    private var cardSizeSection: some View {
        Section("Poster Size") {
            Picker("Card Density", selection: Binding(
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
        Section("Local Data") {
            Button("Clear Recently Watched", role: .destructive) {
                store.recents = []
                showToast("Recently watched cleared")
            }
            .disabled(store.recents.isEmpty)

            Button("Clear Recent Searches", role: .destructive) {
                store.clearSearchHistory()
                showToast("Recent searches cleared")
            }
            .disabled(store.searchHistory.isEmpty)
        }
    }

    private var aboutSection: some View {
        Section("About") {
            LabeledContent("Version", value: Bundle.main.appVersionString)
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

    private var serverManagementSection: some View {
        Section {
            ForEach(shownServerRows) { row in
                let index = row.index
                let server = row.server
                VStack(alignment: .leading, spacing: 2) {
                    Text(server.shownName).font(.subheadline.weight(.semibold))
                    Text(server.shownAddress).font(.caption).foregroundStyle(.secondary).lineLimit(1)
                }
                // Real Debrid / Vela Server comes and goes with the account below: it isn't edited or deleted here.
                .swipeActions(edge: .trailing) {
                    if !server.isTorrentio {
                        Button(role: .destructive) {
                            store.removeServer(at: index)
                            showToast("\(server.shownName) removed")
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
                        .tint(.blue)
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
                TextField("https://your-api.com", text: $newServerURL)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .keyboardType(.URL)

                HStack {
                    if let status = serverStatus {
                        Text(status.text)
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(status.isError ? .red : .green)
                    }
                    Spacer()
                    Button {
                        Task { await addOrUpdateServer() }
                    } label: {
                        if isTestingServer {
                            ProgressView()
                        } else {
                            Text(editingIndex == nil ? "Add" : "Update")
                        }
                    }
                    .buttonStyle(.borderedProminent)
                    .disabled(isTestingServer)
                }
            }
            .padding(.top, 4)
        } header: {
            HStack {
                Text("Streaming Servers")
                Spacer()
                // Shows drag handles; touch-and-hold dragging works without it too.
                EditButton()
                    .font(.footnote.weight(.semibold))
                    .textCase(nil)
            }
        } footer: {
            Text("New titles start on the top server. Tap Edit (or touch and hold a server) to drag it into a new order. Swipe left to edit or remove one. Each is tested with movie ID 157336 before saving.")
        }
    }

    // MARK: - Anime servers

    private var animeToggleSection: some View {
        Section {
            Toggle("Anime", isOn: Binding(
                get: { store.animeEnabled },
                set: { store.animeEnabled = $0 }
            ))
        } footer: {
            Text("Shows the Anime tab. Turn off to hide it and disable anime servers.")
        }
    }

    private var animeServerSection: some View {
        Section {
            ForEach(Array(store.animeServers.enumerated()), id: \.offset) { index, server in
                VStack(alignment: .leading, spacing: 2) {
                    Text(server.name).font(.subheadline.weight(.semibold))
                    Text(server.base).font(.caption).foregroundStyle(.secondary).lineLimit(1)
                }
                .swipeActions(edge: .trailing) {
                    Button(role: .destructive) {
                        store.removeAnimeServer(at: index)
                        showToast("\(server.name) removed")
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
                    .tint(.blue)
                }
            }

            VStack(alignment: .leading, spacing: 8) {
                TextField("Name", text: $newAnimeServerName)
                TextField("https://animekaitv.to", text: $newAnimeServerURL)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .keyboardType(.URL)

                HStack {
                    if let status = animeServerStatus {
                        Text(status.text)
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(status.isError ? .red : .green)
                    }
                    Spacer()
                    Button {
                        Task { await addOrUpdateAnimeServer() }
                    } label: {
                        if isTestingAnimeServer {
                            ProgressView()
                        } else {
                            Text(editingAnimeIndex == nil ? "Add" : "Update")
                        }
                    }
                    .buttonStyle(.borderedProminent)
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
            Text("AnimeKai-compatible sites that power the Anime tab. The first server supplies the catalogue and search; the others are alternatives in the player. Each is tested with a search before saving.")
        }
    }

    private func addOrUpdateAnimeServer() async {
        let name = newAnimeServerName.trimmingCharacters(in: .whitespaces)
        var url = newAnimeServerURL.trimmingCharacters(in: .whitespaces)
        guard !name.isEmpty, !url.isEmpty else {
            animeServerStatus = ("Enter both a name and a URL", true)
            return
        }
        if !url.hasPrefix("http://") && !url.hasPrefix("https://") { url = "https://" + url }
        if url.hasSuffix("/") { url.removeLast() }

        isTestingAnimeServer = true
        animeServerStatus = ("Testing server with a search...", false)
        let reachable = await testServer(URL(string: url + "/filter?keyword=naruto"))
        isTestingAnimeServer = false

        guard reachable else {
            animeServerStatus = ("That URL does not seem quite right. The server did not respond.", true)
            return
        }
        store.addOrUpdateAnimeServer(AnimeServer(name: name, base: url), replacing: editingAnimeIndex)
        animeServerStatus = (editingAnimeIndex == nil ? "Anime server added" : "Anime server updated", false)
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
                    showToast("Couldn't create backup")
                }
            } label: {
                Label("Export Vela Data", systemImage: "square.and.arrow.up")
            }
            Button {
                isImporting = true
            } label: {
                Label("Import Vela Data", systemImage: "square.and.arrow.down")
            }
        } header: {
            Text("Backup")
        } footer: {
            Text("Exports your TMDB key, favourites, watch history and timings, search history, servers and preferences to a file. The file contains your API key, so keep it private. Importing replaces everything on this device.")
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
            showToast("Vela data imported")
        } catch {
            showToast("That file isn't a valid Vela backup")
        }
    }

    private func addOrUpdateServer() async {
        let name = newServerName.trimmingCharacters(in: .whitespaces)
        var url = newServerURL.trimmingCharacters(in: .whitespaces)
        guard !name.isEmpty, !url.isEmpty else {
            serverStatus = ("Enter both a name and a URL", true)
            return
        }
        if !url.hasPrefix("http://") && !url.hasPrefix("https://") {
            url = "https://" + url
        }

        isTestingServer = true
        serverStatus = ("Testing server with movie ID 157336...", false)
        let testURL = URL(string: url.hasSuffix("/") ? String(url.dropLast()) + "/movie/157336" : url + "/movie/157336")
        let reachable = await testServer(testURL)
        isTestingServer = false

        guard reachable else {
            serverStatus = ("That URL does not seem quite right. The server did not respond.", true)
            return
        }

        let server = StreamServer(name: name, base: url.hasSuffix("/") ? String(url.dropLast()) : url)
        store.addOrUpdateServer(server, replacing: editingIndex)
        serverStatus = (editingIndex == nil ? "Server added and tested successfully" : "Server updated successfully", false)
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
            showToast("Paste a TMDB key first")
            return
        }
        store.credential = value
        showToast("TMDB key saved")
    }
}

/// Settings-app style category row: white glyph in a rounded colour square,
/// a title, and an optional trailing value.
private struct SettingsCategoryRow: View {
    let title: String
    let symbol: String
    let color: Color
    var value: String? = nil

    var body: some View {
        HStack(spacing: 12) {
            Image(systemName: symbol)
                .font(.system(size: 15, weight: .semibold))
                .foregroundStyle(.white)
                .frame(width: 29, height: 29)
                .background(color.gradient, in: RoundedRectangle(cornerRadius: 7, style: .continuous))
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
