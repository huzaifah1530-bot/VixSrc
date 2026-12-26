import Foundation

/// A text subtitle track inside the file.
struct RemuxSubtitleTrack: Sendable {
    /// Position among the file's text subtitle tracks; the local `sub<ordinal>.vtt` address.
    let ordinal: Int
    let label: String
}

/// Subtitle lines read out of the file while it is repackaged. The segment
/// maker already passes over every subtitle packet in the stretch it reads, so
/// collecting them costs no extra download. Lines appear a little ahead of
/// playback and are served as WebVTT; the player asks again every few seconds.
final class RemuxCueStore: @unchecked Sendable {
    private let lock = NSLock()
    private var cues: [Int: [SubtitleCue]] = [:]
    private var seen: [Int: Set<String>] = [:]
    private static let limit = 20_000

    func add(track: Int, start: Double, end: Double, text: String) {
        let key = "\(Int((start * 1000).rounded()))|\(text)"
        lock.lock()
        defer { lock.unlock() }
        guard seen[track, default: []].insert(key).inserted, cues[track, default: []].count < Self.limit else { return }
        cues[track, default: []].append(SubtitleCue(start: start, end: max(end, start + 0.2), text: text))
    }

    /// Everything collected so far for a track, in time order.
    func cues(track: Int) -> [SubtitleCue] {
        lock.lock()
        defer { lock.unlock() }
        return (cues[track] ?? []).sorted { $0.start < $1.start }
    }
    /// Everything collected so far for a track, as a WebVTT file.
    func webVTT(track: Int) -> String {
        lock.lock()
        let list = (cues[track] ?? []).sorted { $0.start < $1.start }
        lock.unlock()
        var out = "WEBVTT\n\n"
        for cue in list {
            // A blank line would end the cue early.
            let body = cue.text.replacingOccurrences(of: "\n\n", with: "\n")
            out += "\(Self.stamp(cue.start)) --> \(Self.stamp(cue.end))\n\(body)\n\n"
        }
        return out
    }

    private static func stamp(_ seconds: Double) -> String {
        let total = max(0, Int((seconds * 1000).rounded()))
        return String(format: "%02ld:%02ld:%02ld.%03ld", total / 3_600_000, total / 60_000 % 60, total / 1000 % 60, total % 1000)
    }
}

/// Subtitle packets from MKV and MP4 files, as plain text.
enum RemuxSubtitleText {
    /// Codecs whose packets are text. Picture-based subtitles (PGS, VobSub) aren't covered.
    static let textCodecs: Set<String> = ["subrip", "srt", "text", "ass", "ssa", "mov_text"]

    static func text(codec: String, data: Data) -> String? {
        var text: String
        switch codec {
        case "ass", "ssa":
            // "ReadOrder,Layer,Style,Name,MarginL,MarginR,MarginV,Effect,Text"
            let line = String(decoding: data, as: UTF8.self)
            let fields = line.split(separator: ",", maxSplits: 8, omittingEmptySubsequences: false)
            guard fields.count == 9 else { return nil }
            text = String(fields[8])
            // Drawings (logos, shapes) aren't text.
            if text.contains("\\p1") { return nil }
            text = text
                .replacingOccurrences(of: "\\{[^}]*\\}", with: "", options: .regularExpression)
                .replacingOccurrences(of: "\\N", with: "\n")
                .replacingOccurrences(of: "\\n", with: "\n")
                .replacingOccurrences(of: "\\h", with: " ")
        case "mov_text":
            // Two bytes of length, then the text.
            guard data.count > 2 else { return nil }
            let bytes = [UInt8](data)
            let length = Int(bytes[0]) << 8 | Int(bytes[1])
            guard length > 0, 2 + length <= bytes.count else { return nil }
            text = String(decoding: bytes[2..<(2 + length)], as: UTF8.self)
        default:
            text = String(decoding: data, as: UTF8.self)
        }
        text = text.trimmingCharacters(in: .whitespacesAndNewlines)
        return text.isEmpty ? nil : text
    }

    /// "English (SDH) · In file", the way the other side-loaded tracks are named.
    static func label(language: String, title: String, forced: Bool, hearingImpaired: Bool) -> String {
        let code = MediaLanguage.normalize(language)
        let name = (code.isEmpty || code == "und") ? "Subtitles" : MediaLanguage.name(for: code)
        var notes: [String] = []
        if forced { notes.append("Forced") }
        if hearingImpaired || title.range(of: "sdh", options: .caseInsensitive) != nil { notes.append("SDH") }
        let cleanTitle = title.trimmingCharacters(in: .whitespaces)
        if !cleanTitle.isEmpty, cleanTitle.count < 30,
           !["sdh", "forced", "full", "english", "eng"].contains(cleanTitle.lowercased()) { notes.append(cleanTitle) }
        return "\(name)\(notes.isEmpty ? "" : " (\(notes.joined(separator: ", ")))") · In file"
    }
}
