import Foundation
import Security
import UIKit

/// What this iPhone tells a Vela Tunnel about itself, so the tunnel's owner can see how a password is being used:
/// on which devices, and whether it is being passed around. It is sent only to a tunnel (never to Torrentio or
/// Real-Debrid), as one header, `X-Vela-Device`, on every call made through it, and Settings says so.
/// Mirrors desktop/src/main/device.ts.
///
/// Sent: a random ID (kept in the Keychain, so it survives deleting and reinstalling the app), the device's name,
/// its model code (`iPhone18,1`, which the tunnel's page turns into "iPhone 17 Pro"), the system and app versions,
/// memory, storage size, screen, language, time zone, and this app's vendor ID.
/// Not sent: the MAC address (iOS doesn't give it to apps), serial numbers, phone number, contacts, photos, files.
enum DeviceInfo {
    private static let service = "com.vixscr.app.device"
    private static let account = "install-id"

    /// The header once `prepare()` has run, built on the main thread (UIKit only allows that).
    private final class Cache: @unchecked Sendable {
        static let shared = Cache()
        private let lock = NSLock()
        private var value: String?
        func get() -> String? { lock.lock(); defer { lock.unlock() }; return value }
        func set(_ new: String) { lock.lock(); value = new; lock.unlock() }
    }

    /// Reads what only the main thread may read (the device's name, the screen) and builds the header.
    /// Call once the app is on screen; a call made before that carries just the install ID.
    @MainActor static func prepare() {
        Cache.shared.set(encode(details()))
    }

    /// The `X-Vela-Device` header value.
    static func header() -> String {
        Cache.shared.get() ?? encode(["id": installID()])
    }

    // MARK: Install ID

    /// A random ID made once per device and kept in the Keychain. Deleting the app doesn't remove Keychain items,
    /// so a reinstall is still the same device.
    static func installID() -> String {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
            kSecReturnData as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne
        ]
        var result: AnyObject?
        if SecItemCopyMatching(query as CFDictionary, &result) == errSecSuccess,
           let data = result as? Data, let id = String(data: data, encoding: .utf8), id.count >= 8 {
            return id
        }
        let id = UUID().uuidString
        let add: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
            kSecValueData as String: Data(id.utf8),
            kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        ]
        SecItemAdd(add as CFDictionary, nil)
        return id
    }

    // MARK: What is sent

    /// The device's own model code: `iPhone18,1`. (A simulator reports the model it pretends to be.)
    private static func modelCode() -> String {
        #if targetEnvironment(simulator)
        return ProcessInfo.processInfo.environment["SIMULATOR_MODEL_IDENTIFIER"] ?? "Simulator"
        #else
        var system = utsname()
        uname(&system)
        return Mirror(reflecting: system.machine).children.reduce("") { code, element in
            guard let value = element.value as? Int8, value != 0 else { return code }
            return code + String(UnicodeScalar(UInt8(value)))
        }
        #endif
    }

    private static var appVersion: String {
        let info = Bundle.main.infoDictionary
        let version = info?["CFBundleShortVersionString"] as? String ?? "?"
        let build = info?["CFBundleVersion"] as? String
        return build.map { "\(version) (\($0))" } ?? version
    }

    @MainActor private static func details() -> [String: Any] {
        let device = UIDevice.current
        let process = ProcessInfo.processInfo
        var info: [String: Any] = [
            "id": installID(),
            "name": device.name,
            "model": modelCode(),
            "platform": "ios",
            "os": "\(device.systemName) \(device.systemVersion)",
            "app": appVersion,
            "cores": process.processorCount,
            "ram": process.physicalMemory,
            "lang": Locale.preferredLanguages.first ?? "",
            "tz": TimeZone.current.identifier
        ]
        if let capacity = try? URL(fileURLWithPath: NSHomeDirectory()).resourceValues(forKeys: [.volumeTotalCapacityKey]).volumeTotalCapacity {
            info["disk"] = capacity
        }
        let scene = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first
        if let screen = scene?.screen {
            info["screen"] = "\(Int(screen.nativeBounds.width))x\(Int(screen.nativeBounds.height))@\(Int(screen.nativeScale))"
        }
        info["extra"] = [
            "idfv": device.identifierForVendor?.uuidString ?? "",
            "idiom": device.userInterfaceIdiom == .pad ? "ipad" : "iphone",
            "lowPower": process.isLowPowerModeEnabled,
            "thermal": process.thermalState.rawValue
        ] as [String: Any]
        return info
    }

    private static func encode(_ info: [String: Any]) -> String {
        guard let data = try? JSONSerialization.data(withJSONObject: info) else { return "" }
        return data.base64EncodedString()
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
    }
}
