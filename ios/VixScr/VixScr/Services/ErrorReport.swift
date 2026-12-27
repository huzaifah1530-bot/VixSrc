import Foundation
import UIKit

/// The report behind every "Copy Details" button (DESIGN.md, section 5). On screen an error is a short title and one
/// sentence of advice; the report keeps everything technical, in the same plain-text layout as the desktop app, so the
/// developer or an AI can read it at once.
struct ErrorReport: Equatable, Sendable {
    /// What happened, as shown on screen: "Couldn’t play this episode".
    var title: String
    /// The sentence shown under it. Not copied (the title says it).
    var message: String?
    /// Which part of the app: "Player", "Home", "Downloads", "Settings › Servers".
    var location: String?
    /// What Vela was doing: "Starting playback", "Loading the catalogue".
    var doing: String?
    /// The title involved: "Reacher (tv 108978) · S1 · E2".
    var item: String?
    /// The server involved, under the name the viewer sees.
    var server: String?
    /// Raw technical text: error messages, codes, the service's own words. One item per line.
    var details: [String] = []

    init(title: String, message: String? = nil, location: String? = nil, doing: String? = nil,
         item: String? = nil, server: String? = nil, details: [String] = []) {
        self.title = title
        self.message = message
        self.location = location
        self.doing = doing
        self.item = item
        self.server = server
        self.details = details
    }

    /// The same, with an error's own description (and its underlying error's) added to the details.
    init(title: String, message: String? = nil, location: String? = nil, doing: String? = nil,
         item: String? = nil, server: String? = nil, error: Error?, details: [String] = []) {
        self.init(title: title, message: message, location: location, doing: doing, item: item, server: server,
                  details: details + (error.map(ErrorReport.describe) ?? []))
    }

    /// An error as report lines: its description, its domain and code, and what it wraps.
    static func describe(_ error: Error) -> [String] {
        var lines: [String] = []
        var current: Error? = error
        var depth = 0
        while let e = current, depth < 4 {
            let ns = e as NSError
            let text = (e as? LocalizedError)?.errorDescription ?? ns.localizedDescription
            lines.append(text)
            if ns.domain != NSCocoaErrorDomain || ns.code != 0 { lines.append("\(ns.domain) \(ns.code)") }
            if let url = ns.userInfo[NSURLErrorFailingURLStringErrorKey] as? String { lines.append(url) }
            current = ns.userInfo[NSUnderlyingErrorKey] as? Error
            depth += 1
        }
        var seen = Set<String>()
        return lines.filter { seen.insert($0).inserted }
    }

    /// "Reacher (tv 108978) · S1 · E2" for a report.
    static func itemLine(title: String, type: String, id: String, season: Int? = nil, episode: Int? = nil) -> String {
        let ep: String
        if let season, let episode { ep = " · S\(season) · E\(episode)" } else if let episode { ep = " · Episode \(episode)" } else { ep = "" }
        return "\(title) (\(type) \(id))\(ep)"
    }

    /// The report as text: a fenced block, one field per line, empty fields left out.
    @MainActor
    var text: String {
        var lines = ["Vela error report", "What happened: \(title)"]
        if let location, !location.isEmpty { lines.append("Where: \(location)") }
        if let doing, !doing.isEmpty { lines.append("Doing: \(doing)") }
        if let item, !item.isEmpty { lines.append("Title: \(item)") }
        if let server, !server.isEmpty { lines.append("Server: \(server)") }
        lines.append("App: \(ErrorReport.appLine)")
        lines.append("When: \(ErrorReport.whenLine(Date()))")
        let detail = details
            .map(ErrorReport.redact)
            .flatMap { $0.components(separatedBy: .newlines) }
            .map { $0.trimmingCharacters(in: .whitespaces) }
            .filter { !$0.isEmpty }
            .prefix(40)
        if !detail.isEmpty {
            lines.append("Details:")
            lines.append(contentsOf: detail.map { "  \($0)" })
        }
        return "```\n" + lines.joined(separator: "\n") + "\n```"
    }

    /// Puts the report on the clipboard.
    @MainActor
    func copy() {
        UIPasteboard.general.string = text
    }

    // MARK: - Parts

    @MainActor
    private static var appLine: String {
        let info = Bundle.main.infoDictionary
        let version = info?["CFBundleShortVersionString"] as? String ?? "dev"
        let build = info?["CFBundleVersion"] as? String
        var machine = utsname()
        uname(&machine)
        let model = withUnsafePointer(to: &machine.machine) {
            $0.withMemoryRebound(to: CChar.self, capacity: 256) { String(cString: $0) }
        }
        let device = UIDevice.current
        return ["Vela \(version)\(build.map { " (\($0))" } ?? "")", "\(device.systemName) \(device.systemVersion)", model]
            .joined(separator: " · ")
    }

    private static func whenLine(_ date: Date) -> String {
        let f = DateFormatter()
        f.locale = Locale(identifier: "en_US_POSIX")
        f.dateFormat = "yyyy-MM-dd HH:mm:ss"
        let seconds = TimeZone.current.secondsFromGMT(for: date)
        let sign = seconds >= 0 ? "+" : "-"
        let tz = String(format: "UTC%@%02d:%02d", sign, abs(seconds) / 3600, abs(seconds) % 3600 / 60)
        return "\(f.string(from: date)) (\(tz))"
    }

    /// Keeps keys, tokens and passwords out of a report: URLs keep scheme, host and path; Bearer tokens are hidden.
    static func redact(_ text: String) -> String {
        var s = text
        let rules: [(String, String)] = [
            (#"Bearer\s+[A-Za-z0-9._~+/=-]+"#, "Bearer [hidden]"),
            (#"\beyJ[A-Za-z0-9._-]{20,}"#, "[hidden token]"),
            // Torrentio keeps the Real-Debrid token in the path: …%7Crealdebrid=TOKEN/… and /resolve/realdebrid/TOKEN/….
            (#"(?i)(realdebrid(?:=|%3D|/))[A-Za-z0-9]+"#, "$1[hidden]"),
            (#"(?i)([?&](?:api_key|apikey|key|token|access_token|auth|password|pass|pin|sig|signature)=)[^&#\s]+"#, "$1[hidden]"),
            (#"(https?://)([^/\s:@]+):([^/\s@]+)@"#, "$1[hidden]@"),
            (#"(https?://[^\s?#"']+)\?[^\s#"']*"#, "$1?…"),
        ]
        for (pattern, template) in rules {
            guard let re = try? NSRegularExpression(pattern: pattern) else { continue }
            s = re.stringByReplacingMatches(in: s, range: NSRange(s.startIndex..., in: s), withTemplate: template)
        }
        return s
    }
}
