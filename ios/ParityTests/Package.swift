// swift-tools-version: 5.9
import PackageDescription

// Runs the iOS app's fingerprinting code (copied in by .github/workflows/ios-parity.yml, so this is always
// the code the app ships) against reference values made by the desktop app (vectors.json).
let package = Package(
    name: "Parity",
    platforms: [.macOS(.v13)],
    targets: [
        .target(name: "Fingerprinting", path: "Sources/Fingerprinting"),
        .testTarget(name: "ParityTests", dependencies: ["Fingerprinting"], path: "Tests/ParityTests")
    ]
)
