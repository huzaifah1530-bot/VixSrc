import ImageIO
import SwiftUI
import UIKit

/// A title's logo (the stylised name streaming apps put over the picture), shown in the banner in place of its name
/// when it has one that reads on a dark picture (DESIGN.md, Depth and life). Looked up once per title and kept in
/// memory; anything that goes wrong falls back to the name in text.
@MainActor
enum TitleLogo {
    /// What is known about a title's logo.
    enum Status {
        /// Not looked up yet (or the lookup is still running).
        case unknown
        /// The title has no logo worth showing.
        case noLogo
        /// The logo's image data.
        case logo(Data)
    }

    /// Per title: the chosen logo's address, or nil when it has none worth showing.
    private static var known: [String: URL?] = [:]
    private static var running: [String: Task<LogoLookup, Never>] = [:]
    /// Lookups that failed (offline, say), and when: the banner doesn't wait for those again for a few minutes.
    private static var failedAt: [String: Date] = [:]
    private static let images: NSCache<NSString, NSData> = {
        let cache = NSCache<NSString, NSData>()
        cache.countLimit = 30
        return cache
    }()

    /// What is known now, without waiting.
    static func status(for item: MediaItem) -> Status {
        if let failed = failedAt[item.id], Date().timeIntervalSince(failed) < 300 { return .noLogo }
        guard let entry = known[item.id] else { return .unknown }
        guard entry != nil else { return .noLogo }
        if let data = images.object(forKey: item.id as NSString) { return .logo(data as Data) }
        return .unknown
    }

    /// Starts the lookup so the logo is ready by the time the title is shown.
    static func prefetch(_ item: MediaItem, credential: String) {
        guard case .unknown = status(for: item) else { return }
        Task { _ = await data(for: item, credential: credential) }
    }

    /// The logo's image data, or nil when the title has none (or it couldn't be loaded).
    static func data(for item: MediaItem, credential: String) async -> Data? {
        switch status(for: item) {
        case .noLogo: return nil
        case .logo(let data): return data
        case .unknown: break
        }
        guard !item.isAnimeCatalog else { return nil }
        let trimmed = credential.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        let key = item.id

        let lookup: Task<LogoLookup, Never>
        if let current = running[key] {
            lookup = current
        } else {
            let type = item.type.rawValue
            let id = item.tmdbId
            let knownURL = known[key] ?? nil
            lookup = Task.detached(priority: .utility) {
                if let knownURL { return await TitleLogo.download(knownURL) }
                return await TitleLogo.find(type: type, id: id, credential: trimmed)
            }
            running[key] = lookup
        }
        let result = await lookup.value
        running[key] = nil
        switch result {
        case let .found(url, data):
            known.updateValue(url, forKey: key)
            images.setObject(data as NSData, forKey: key as NSString)
            return data
        case .missing:
            known.updateValue(nil, forKey: key)
            return nil
        case .failed:
            // Remembered for a few minutes only, so the title is tried again later.
            failedAt[key] = Date()
            return nil
        }
    }

    // MARK: - Lookup (off the main thread)

    /// Asks the catalogue for the title's logos, the same way `TMDBClient` signs its requests, and picks the
    /// English (or language-free) one that is wide enough to sit on one or two lines.
    nonisolated private static func find(type: String, id: String, credential: String) async -> LogoLookup {
        let bearer = credential.hasPrefix("eyJ") || credential.count > 60
        guard var components = URLComponents(string: "https://api.themoviedb.org/3/\(type)/\(id)/images") else { return .failed }
        var query = [URLQueryItem(name: "include_image_language", value: "en,null")]
        if !bearer { query.append(URLQueryItem(name: "api_key", value: credential)) }
        components.queryItems = query
        guard let url = components.url else { return .failed }

        var request = URLRequest(url: url)
        request.setValue("application/json", forHTTPHeaderField: "accept")
        if bearer { request.setValue("Bearer \(credential)", forHTTPHeaderField: "Authorization") }

        guard let loaded = try? await URLSession.shared.data(for: request),
              let http = loaded.1 as? HTTPURLResponse, (200..<300).contains(http.statusCode),
              let decoded = try? JSONDecoder().decode(LogoImages.self, from: loaded.0) else { return .failed }

        let pick = (decoded.logos ?? [])
            .filter { ($0.language == "en" || $0.language == nil) && $0.aspectRatio >= 1.2 }
            .sorted { a, b in
                if a.language != b.language { return a.language == "en" }
                return (a.vote ?? 0) > (b.vote ?? 0)
            }
            .first
        guard let pick, let logoURL = URL(string: "https://image.tmdb.org/t/p/w500\(pick.filePath)") else { return .missing }
        return await download(logoURL)
    }

    nonisolated private static func download(_ url: URL) async -> LogoLookup {
        guard let loaded = try? await URLSession.shared.data(from: url),
              let http = loaded.1 as? HTTPURLResponse, (200..<300).contains(http.statusCode) else { return .failed }
        return isReadable(loaded.0) ? .found(url, loaded.0) : .missing
    }

    /// Logos drawn in black or very dark colours vanish on a dark picture: those whose visible pixels average under
    /// 32% luminance fall back to text, as on desktop.
    nonisolated private static func isReadable(_ data: Data) -> Bool {
        let options = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceThumbnailMaxPixelSize: 64,
        ] as [CFString: Any] as CFDictionary
        guard let source = CGImageSourceCreateWithData(data as CFData, nil),
              let image = CGImageSourceCreateThumbnailAtIndex(source, 0, options) else { return false }
        let width = image.width
        let height = image.height
        guard width > 0, height > 0 else { return false }
        var pixels = [UInt8](repeating: 0, count: width * height * 4)
        let drawn: Bool = pixels.withUnsafeMutableBytes { buffer in
            guard let context = CGContext(
                data: buffer.baseAddress, width: width, height: height, bitsPerComponent: 8, bytesPerRow: width * 4,
                space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
            ) else { return false }
            context.draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))
            return true
        }
        // Can't tell: show the logo rather than lose it.
        guard drawn else { return true }
        var sum = 0.0
        var count = 0
        for i in stride(from: 0, to: pixels.count, by: 4) {
            let alpha = Double(pixels[i + 3])
            guard alpha >= 128 else { continue }
            // Premultiplied: divide by alpha to get the colour back.
            let r = Double(pixels[i]) / alpha
            let g = Double(pixels[i + 1]) / alpha
            let b = Double(pixels[i + 2]) / alpha
            sum += 0.2126 * r + 0.7152 * g + 0.0722 * b
            count += 1
        }
        return count > 0 && sum / Double(count) > 0.32
    }
}

/// The result of one logo lookup.
enum LogoLookup: Sendable {
    case found(URL, Data)
    /// The title has no logo worth showing.
    case missing
    /// The lookup didn't get an answer (offline, key not working). Tried again next time.
    case failed
}

private struct LogoImages: Decodable {
    let logos: [Logo]?

    struct Logo: Decodable {
        let filePath: String
        let language: String?
        let aspectRatio: Double
        let vote: Double?

        enum CodingKeys: String, CodingKey {
            case filePath = "file_path"
            case language = "iso_639_1"
            case aspectRatio = "aspect_ratio"
            case vote = "vote_average"
        }
    }
}
