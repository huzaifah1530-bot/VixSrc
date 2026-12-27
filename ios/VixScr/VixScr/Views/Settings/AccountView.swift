import SwiftUI
import UIKit

/// Account controls stay on their own native Settings page. Registration is
/// always a separate, explicit action from signing in.
struct AccountView: View {
    @Environment(AppStore.self) private var store
    @State private var account = CloudAccount.shared
    @State private var creating = false
    @State private var name = ""
    @State private var pin = ""
    @State private var confirmPin = ""
    @State private var recoveryInput = ""
    @State private var recovering = false
    @State private var recoveryCode: String?
    @State private var nextName = ""
    @State private var currentPin = ""
    @State private var nextPin = ""
    @State private var confirmNextPin = ""
    @State private var deletePin = ""
    @State private var devices: [CloudAccount.Device] = []
    @State private var loadingDevices = false
    @State private var busy = false
    /// What went wrong, for the alert: a short title, one sentence, and Copy Details when it isn't a typo.
    @State private var problem: AccountProblem?
    @State private var confirmRestore = false
    @State private var confirmDelete = false
    @State private var confirmSignOut = false
    @State private var pendingRevoke: CloudAccount.Device?
    @State private var editingName = false
    @State private var editingPin = false
    @State private var showDelete = false

    var body: some View {
        Form {
            // Shown first: it's the one thing the user must not miss.
            if let recoveryCode {
                savedCodeSection(recoveryCode)
            }
            if let username = account.username {
                headerSection(username)
                backupSection
                profileSection(username)
                devicesSection
                leaveSection
            } else {
                welcomeSection
                if recovering {
                    recoverySection
                } else {
                    signInSection
                }
            }
        }
        .navigationTitle("Vela Account")
        .disabled(busy)
        .animation(.default, value: account.username)
        .alert(problem?.title ?? "", isPresented: Binding(get: { problem != nil }, set: { if !$0 { problem = nil } }),
               presenting: problem) { problem in
            if let report = problem.report {
                Button("Copy Details") { report.copy() }
            }
            Button("OK", role: .cancel) {}
        } message: { problem in
            Text(problem.message)
        }
        .confirmationDialog("Restore from your Vela account?", isPresented: $confirmRestore, titleVisibility: .visible) {
            Button("Restore", role: .destructive) {
                run(pill: "Restoring…", done: "Restored", failure: "Couldn’t restore", doing: "Restoring from the account") {
                    try await account.download(into: store)
                }
            }
        } message: {
            Text("This replaces the favourites, history and settings on this iPhone.")
        }
        .confirmationDialog("Sign out of Vela on this iPhone?", isPresented: $confirmSignOut, titleVisibility: .visible) {
            Button("Sign Out", role: .destructive) { Task { await account.signOut() } }
        } message: {
            Text("Your watch history and settings stay on this iPhone.")
        }
        .confirmationDialog("Delete your Vela account?", isPresented: $confirmDelete, titleVisibility: .visible) {
            Button("Delete Account", role: .destructive) {
                run(pill: "Deleting the account…", done: "Account deleted", failure: "Couldn’t delete the account",
                    doing: "Deleting the account") {
                    try await account.delete(pin: deletePin)
                    deletePin = ""
                    showDelete = false
                }
            }
        } message: {
            Text("This deletes the account’s backup and signs out every device. What’s on this iPhone stays.")
        }
        .confirmationDialog(pendingRevoke.map { "Sign out \($0.name)?" } ?? "",
                            isPresented: Binding(get: { pendingRevoke != nil }, set: { if !$0 { pendingRevoke = nil } }),
                            titleVisibility: .visible, presenting: pendingRevoke) { device in
            Button("Sign Out", role: .destructive) { revoke(device) }
        } message: { device in
            Text(device.isCurrent ? "This iPhone stops syncing until you sign in again."
                 : "It stops syncing until it signs in again with the username and PIN.")
        }
        .task(id: account.username) {
            guard account.username != nil else { return }
            loadingDevices = true
            devices = (try? await account.devices()) ?? []
            loadingDevices = false
        }
    }

    // MARK: - Signed in

    private func headerSection(_ username: String) -> some View {
        Section {
            VStack(spacing: 14) {
                HStack(spacing: 14) {
                    Text(String(username.prefix(1)).uppercased())
                        .font(.title2.weight(.bold))
                        .foregroundStyle(.black)
                        .frame(width: 56, height: 56)
                        .background(Circle().fill(.white))
                        .accessibilityHidden(true)
                    VStack(alignment: .leading, spacing: 3) {
                        Text(username)
                            .font(.title3.weight(.semibold))
                            .lineLimit(1)
                        SyncStatusLine(state: account.syncState)
                    }
                    Spacer(minLength: 0)
                }
                // Bordered so only the button, not the whole row, is tappable.
                HStack(spacing: 10) {
                    Button {
                        account.syncNow(visible: true)
                    } label: {
                        Label("Sync Now", systemImage: "arrow.triangle.2.circlepath")
                            .frame(maxWidth: .infinity)
                    }
                    .disabled(account.syncState == .syncing)
                    if case .failed(let reason) = account.syncState {
                        CopyDetailsButton(report: ErrorReport(
                            title: "Couldn’t sync", location: "Settings › Vela Account", doing: "Syncing",
                            details: [reason]))
                    }
                }
                .buttonStyle(.bordered)
                .tint(.white)
            }
            .padding(.vertical, 6)
        }
    }

    private var backupSection: some View {
        Section {
            Button {
                run(pill: "Backing up…", done: "Backed up", failure: "Couldn’t back up", doing: "Backing up this iPhone") {
                    try await account.upload(from: store)
                }
            } label: {
                Label("Back Up Now", systemImage: "icloud.and.arrow.up")
            }
            Button {
                confirmRestore = true
            } label: {
                Label("Restore from Account…", systemImage: "icloud.and.arrow.down")
            }
        } header: {
            Text("Backup")
        }
    }

    private func profileSection(_ username: String) -> some View {
        Section("Profile") {
            LabeledContent("Username", value: username)

            DisclosureGroup("Change Username…", isExpanded: $editingName.animation()) {
                TextField("New username", text: $nextName)
                    .textInputAutocapitalization(.never).autocorrectionDisabled()
                Button("Save Username") {
                    run(pill: "Changing your username…", done: "Username changed", failure: "Couldn’t change the username",
                        doing: "Changing the username") {
                        try await account.rename(to: nextName)
                        nextName = ""
                        withAnimation { editingName = false }
                    }
                }
                .disabled(nextName.isEmpty)
            }

            DisclosureGroup("Change PIN…", isExpanded: $editingPin.animation()) {
                SecureField("Current PIN", text: $currentPin).keyboardType(.numberPad)
                SecureField("New PIN, 4 or 6 digits", text: $nextPin).keyboardType(.numberPad)
                SecureField("Confirm new PIN", text: $confirmNextPin).keyboardType(.numberPad)
                Button("Save PIN") {
                    guard nextPin == confirmNextPin else {
                        problem = AccountProblem(title: "The PINs don’t match", message: "Type the new PIN the same way twice.")
                        return
                    }
                    run(pill: "Changing your PIN…", done: "PIN changed", failure: "Couldn’t change the PIN", doing: "Changing the PIN") {
                        try await account.changePin(current: currentPin, new: nextPin)
                        currentPin = ""; nextPin = ""; confirmNextPin = ""
                        withAnimation { editingPin = false }
                    }
                }
                .disabled(currentPin.isEmpty || nextPin.isEmpty || confirmNextPin.isEmpty)
            }
        }
    }

    private var devicesSection: some View {
        Section("Signed-In Devices") {
            if devices.isEmpty {
                Text(loadingDevices ? "Loading…" : "No devices").foregroundStyle(.secondary)
            }
            ForEach(devices) { device in
                HStack(spacing: 12) {
                    Image(systemName: Self.symbol(for: device.name))
                        .font(.title3)
                        .foregroundStyle(.secondary)
                        .frame(width: 28)
                        .accessibilityHidden(true)
                    VStack(alignment: .leading, spacing: 2) {
                        Text(device.name).lineLimit(1)
                        Text(Self.subtitle(for: device))
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                    Spacer()
                    Button("Sign Out", role: .destructive) { pendingRevoke = device }
                        .buttonStyle(.borderless)
                        .frame(minHeight: 44)
                }
            }
            Button {
                run(pill: "Refreshing…", done: "Devices up to date", failure: "Couldn’t load the devices", doing: "Loading signed-in devices") {
                    devices = try await account.devices()
                }
            } label: {
                Label("Refresh Devices", systemImage: "arrow.clockwise")
            }
        }
    }

    private func revoke(_ device: CloudAccount.Device) {
        run(pill: "Signing out \(device.name)…", done: "Signed out \(device.name)", failure: "Couldn’t sign out \(device.name)",
            doing: "Signing out a device") {
            try await account.revoke(device: device)
            // Revoking this iPhone signs it out, so there's nothing left to list.
            if !device.isCurrent { devices = try await account.devices() }
        }
    }

    private var leaveSection: some View {
        Section {
            Button(role: .destructive) {
                confirmSignOut = true
            } label: {
                Label("Sign Out of This iPhone", systemImage: "rectangle.portrait.and.arrow.right")
                    .foregroundStyle(VixTheme.danger)
            }
            DisclosureGroup(isExpanded: $showDelete.animation()) {
                SecureField("PIN", text: $deletePin).keyboardType(.numberPad)
                Button("Delete Account", role: .destructive) { confirmDelete = true }
                    .disabled(deletePin.isEmpty)
            } label: {
                Label("Delete Account…", systemImage: "trash")
                    .foregroundStyle(VixTheme.danger)
            }
        } footer: {
            Text("Deleting the account removes its backup for every device.")
        }
    }

    // MARK: - Signed out

    private var welcomeSection: some View {
        Section {
            VStack(spacing: 8) {
                Image(systemName: "person.crop.circle.fill")
                    .font(.largeTitle)
                    .imageScale(.large)
                    .foregroundStyle(VixTheme.secondaryText)
                    .accessibilityHidden(true)
                Text("Vela Account")
                    .font(.title3.weight(.semibold))
                Text("Keeps your favourites, history and settings the same on every device.")
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
                    .multilineTextAlignment(.center)
            }
            .frame(maxWidth: .infinity)
            .padding(.vertical, 8)
        }
    }

    private var signInSection: some View {
        Section {
            Picker("Action", selection: $creating.animation()) {
                Text("Sign In").tag(false)
                Text("Create Account").tag(true)
            }
            .pickerStyle(.segmented)
            .labelsHidden()
            TextField("Username", text: $name)
                .textInputAutocapitalization(.never).autocorrectionDisabled()
            SecureField(creating ? "PIN, 4 or 6 digits" : "PIN", text: $pin)
                .keyboardType(.numberPad)
            if creating {
                SecureField("Confirm PIN", text: $confirmPin).keyboardType(.numberPad)
            }
            Button {
                submit()
            } label: {
                HStack {
                    Spacer()
                    if busy {
                        ProgressView()
                    } else {
                        Text(creating ? "Create Account" : "Sign In").fontWeight(.semibold)
                    }
                    Spacer()
                }
            }
            .disabled(name.isEmpty || pin.isEmpty || (creating && confirmPin.isEmpty))
            if !creating {
                Button("Forgot PIN? Use Recovery Code") {
                    withAnimation { recovering = true }
                }
                .font(.subheadline)
            }
        } footer: {
            if creating {
                Text("You’ll get a recovery code: it’s the only way to reset your PIN.")
            }
        }
    }

    private var recoverySection: some View {
        Section {
            TextField("Username", text: $name)
                .textInputAutocapitalization(.never).autocorrectionDisabled()
            TextField("Recovery code", text: $recoveryInput)
                .textInputAutocapitalization(.never).autocorrectionDisabled()
            SecureField("New PIN, 4 or 6 digits", text: $pin).keyboardType(.numberPad)
            SecureField("Confirm PIN", text: $confirmPin).keyboardType(.numberPad)
            Button("Reset PIN") {
                guard pin == confirmPin else {
                    problem = AccountProblem(title: "The PINs don’t match", message: "Type the new PIN the same way twice.")
                    return
                }
                run(failure: "Couldn’t reset the PIN", doing: "Resetting the PIN with a recovery code") {
                    recoveryCode = try await account.recover(username: name, code: recoveryInput, newPin: pin)
                    pin = ""; confirmPin = ""; recoveryInput = ""
                    recovering = false
                }
            }
            .disabled(name.isEmpty || pin.isEmpty || confirmPin.isEmpty || recoveryInput.isEmpty)
            Button("Back to Sign In") {
                withAnimation { recovering = false }
            }
        } header: {
            Text("Reset PIN")
        } footer: {
            Text("Use the recovery code you saved when you created the account.")
        }
    }

    private func savedCodeSection(_ code: String) -> some View {
        Section {
            Text(code).font(.system(.body, design: .monospaced)).textSelection(.enabled)
            Button {
                UIPasteboard.general.string = code
            } label: {
                Label("Copy Code", systemImage: "doc.on.doc")
            }
            Button("I’ve Saved It") { withAnimation { recoveryCode = nil } }
        } header: {
            Text("Save Your Recovery Code")
        } footer: {
            Text("You need it to reset your PIN. It’s shown only this once.")
        }
    }

    // MARK: - Actions

    private func submit() {
        if creating && pin != confirmPin {
            problem = AccountProblem(title: "The PINs don’t match", message: "Type the PIN the same way twice.")
            return
        }
        let creatingNow = creating
        run(failure: creatingNow ? "Couldn’t create the account" : "Couldn’t sign in",
            doing: creatingNow ? "Creating an account" : "Signing in") {
            if creatingNow { recoveryCode = try await account.create(username: name, pin: pin) }
            else {
                try await account.signIn(username: name, pin: pin)
                if store.favorites.isEmpty && store.recents.isEmpty && store.watchProgress.isEmpty {
                    try? await account.download(into: store)
                }
            }
            pin = ""; confirmPin = ""
        }
    }

    /// Runs an account call with the form locked. With `pill`, progress and
    /// success show in the status pill. A failure always shows as an alert:
    /// the account's own words when it explains itself (a wrong PIN, a taken
    /// username), otherwise a plain sentence with Copy Details.
    private func run(pill progress: String? = nil, done: String = "Done", failure: String, doing: String,
                     _ operation: @escaping @MainActor () async throws -> Void) {
        guard !busy else { return }
        busy = true
        var pill: UUID?
        if let progress { pill = StatusPillCenter.shared.begin(progress) }
        let pillID = pill
        Task { @MainActor in
            do {
                try await operation()
                if let pillID { StatusPillCenter.shared.finish(pillID, success: true, text: done) }
            } catch {
                if let pillID { StatusPillCenter.shared.dismiss(pillID) }
                problem = AccountProblem(failure: failure, doing: doing, error: error)
            }
            busy = false
        }
    }

    private static func subtitle(for device: CloudAccount.Device) -> String {
        let signedIn = "Signed in " + device.createdAt.formatted(date: .abbreviated, time: .omitted)
        return device.isCurrent ? "This iPhone · " + signedIn : signedIn
    }

    private static func symbol(for deviceName: String) -> String {
        let lower = deviceName.lowercased()
        if lower.contains("ipad") { return "ipad" }
        if lower.contains("iphone") { return "iphone" }
        if lower.contains("macbook") { return "laptopcomputer" }
        return "desktopcomputer"
    }
}

/// An account problem as the alert shows it.
private struct AccountProblem {
    let title: String
    let message: String
    /// Nil for the viewer's own slips (PINs that don't match, a wrong PIN): there's nothing to report.
    var report: ErrorReport?

    init(title: String, message: String, report: ErrorReport? = nil) {
        self.title = title
        self.message = message
        self.report = report
    }

    /// The account explains its own refusals in plain words (`CloudAccount.CloudError`); anything else is the
    /// connection or the service, which gets a plain sentence and Copy Details.
    init(failure: String, doing: String, error: Error) {
        let text = (error as? LocalizedError)?.errorDescription ?? error.localizedDescription
        // "Isn't available right now (code)" carries the service's code, which belongs in Copy Details only.
        let ownWords = error is CloudAccount.CloudError && !text.contains("available right now")
        let message = ownWords ? text : (error is URLError ? "Check your connection, then try again." : "Try again later.")
        self.init(title: failure, message: message,
                  report: ErrorReport(title: failure, message: message, location: "Settings › Vela Account",
                                      doing: doing, error: error))
    }
}

/// "Synced just now" / "Syncing…" / "Offline" under the account name. The
/// timeline keeps the relative time fresh while the page stays open.
private struct SyncStatusLine: View {
    let state: CloudAccount.SyncState

    var body: some View {
        TimelineView(.periodic(from: .now, by: 30)) { context in
            HStack(spacing: 5) {
                icon
                Text(text(now: context.date))
                    .lineLimit(2)
            }
            .font(.subheadline)
            .foregroundStyle(isFailure ? VixTheme.warning : Color.secondary)
        }
        .animation(.default, value: state)
        .accessibilityElement(children: .combine)
    }

    @ViewBuilder private var icon: some View {
        switch state {
        case .syncing:
            ProgressView().controlSize(.mini)
        case .synced:
            Image(systemName: "checkmark.icloud.fill")
        case .offline:
            Image(systemName: "icloud.slash")
        case .failed:
            Image(systemName: "exclamationmark.icloud.fill")
        case .idle:
            Image(systemName: "icloud")
        }
    }

    private var isFailure: Bool {
        if case .failed = state { return true }
        return false
    }

    private func text(now: Date) -> String {
        switch state {
        case .idle: return "Waiting to sync"
        case .syncing: return "Syncing…"
        case .synced(let date):
            if now.timeIntervalSince(date) < 60 { return "Synced just now" }
            return "Synced \(date.formatted(.relative(presentation: .named)))"
        case .offline: return "Offline"
        // The reason goes in Copy Details, next to Sync Now.
        case .failed: return "Couldn’t sync. Try again later."
        }
    }
}
