import CoreImage
import ImageIO
import SwiftUI
import UIKit

/// The soft wash of colour behind a page, taken from the picture the page is about (DESIGN.md, Depth and life):
/// a small copy of the picture, blurred once and scaled up, fading to black further down. It stays put while the
/// page scrolls over it and crossfades when the picture changes. Because the blur is baked into a tiny image,
/// scrolling costs nothing.
struct AmbientWash: View {
    /// The title whose picture tints the page; nil fades the wash out.
    let item: MediaItem?
    /// Off in Ultra performance mode.
    var isEnabled = true

    @State private var layer: Layer?

    private struct Layer {
        let url: URL
        let image: UIImage
    }

    private var target: URL? { isEnabled ? AmbientArtwork.washURL(for: item) : nil }

    var body: some View {
        ZStack {
            if let layer {
                Image(uiImage: layer.image)
                    .resizable()
                    .scaledToFill()
                    // A little larger than the screen, so the blurred edges never show.
                    .scaleEffect(1.08)
                    .opacity(0.6)
                    .id(layer.url)
                    .transition(.opacity)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .clipped()
        // Fades into the page colour further down, so rows lower on the page sit on plain black.
        .overlay {
            LinearGradient(
                stops: [
                    .init(color: VixTheme.background.opacity(0.2), location: 0),
                    .init(color: VixTheme.background.opacity(0.58), location: 0.46),
                    .init(color: VixTheme.background, location: 0.96),
                ],
                startPoint: .top, endPoint: .bottom
            )
        }
        .allowsHitTesting(false)
        .accessibilityHidden(true)
        .task(id: target) { await show(target) }
    }

    private func show(_ url: URL?) async {
        guard let url else {
            withAnimation(.easeOut(duration: VixTheme.Motion.scene)) { layer = nil }
            return
        }
        if layer?.url == url { return }
        guard let image = await AmbientArtwork.wash(for: url), !Task.isCancelled else { return }
        withAnimation(.easeOut(duration: VixTheme.Motion.scene)) { layer = Layer(url: url, image: image) }
    }
}

/// Makes and keeps the small blurred copies used by `AmbientWash`.
@MainActor
enum AmbientArtwork {
    private static let cache: NSCache<NSURL, UIImage> = {
        let cache = NSCache<NSURL, UIImage>()
        cache.countLimit = 40
        return cache
    }()

    /// A small copy of the title's backdrop (or its poster, for anime): there is no point fetching a large one to blur.
    static func washURL(for item: MediaItem?) -> URL? {
        guard let item, let path = item.backdropPath ?? item.posterPath, !path.isEmpty else { return nil }
        if path.hasPrefix("http") { return URL(string: path) }
        return URL(string: "https://image.tmdb.org/t/p/w300\(path)")
    }

    /// The blurred copy of the picture at `url`, made once and kept.
    static func wash(for url: URL) async -> UIImage? {
        if let hit = cache.object(forKey: url as NSURL) { return hit }
        let data = await Task.detached(priority: .utility) { await AmbientArtwork.makeWash(from: url) }.value
        guard let data, let image = UIImage(data: data) else { return nil }
        cache.setObject(image, forKey: url as NSURL)
        return image
    }

    /// The banner's picture, made as one image: the backdrop with a mirrored strip of itself on top (the backdrop's
    /// own top edge, flipped upwards), so it reaches up under the large title and the search field with the same
    /// colours carrying on across the join. Its two blurred copies, for the progressive blur under the search field,
    /// are made from that same image, so they line up with it exactly and the blur runs straight across the join.
    /// All three come from one download, so the blur is always there when the picture is. `heavy` is the wash's size
    /// and blur with a smaller colour lift (it sits between the wash above and the picture below), `medium` a larger,
    /// lighter one.
    final class BannerArt: @unchecked Sendable {
        let url: URL
        /// How tall the mirrored strip is, as a fraction of the backdrop's height.
        let mirror: CGFloat
        let sharp: UIImage
        let medium: UIImage?
        let heavy: UIImage?

        init(url: URL, mirror: CGFloat, sharp: UIImage, medium: UIImage?, heavy: UIImage?) {
            self.url = url
            self.mirror = mirror
            self.sharp = sharp
            self.medium = medium
            self.heavy = heavy
        }
    }

    /// How tall the banner's mirrored strip is, as a fraction of the backdrop's height. The banner sets it from its
    /// layout (`HeroView`); the banner's clock uses it to get the next title ready the same way.
    static var bannerMirror: CGFloat = 0.055

    /// The current banner, the next one and the one before: decoded pictures are large.
    private static let banners: NSCache<NSString, BannerArt> = {
        let cache = NSCache<NSString, BannerArt>()
        cache.countLimit = 3
        return cache
    }()
    private static var bannerLoads: [String: Task<BannerArt?, Never>] = [:]

    private static func bannerKey(_ url: URL, _ mirror: CGFloat) -> String {
        "\(url.absoluteString)#\(Int((mirror * 1000).rounded()))"
    }

    /// The title's banner art if it is ready (with the current mirrored strip), without waiting.
    static func readyBanner(for item: MediaItem) -> BannerArt? {
        item.backdropURL.flatMap { banners.object(forKey: bannerKey($0, bannerMirror) as NSString) }
    }

    /// The title's banner art, downloading and making it if it isn't ready. Callers asking for the same title at the
    /// same time (the banner showing it, and the banner's clock getting it ready before moving on) share one download.
    static func banner(for item: MediaItem) async -> BannerArt? {
        guard let url = item.backdropURL else { return nil }
        let mirror = bannerMirror
        let key = bannerKey(url, mirror)
        if let hit = banners.object(forKey: key as NSString) { return hit }
        if let running = bannerLoads[key] { return await running.value }
        let load = Task.detached(priority: .userInitiated) { await AmbientArtwork.makeBanner(from: url, mirror: mirror) }
        bannerLoads[key] = load
        let art = await load.value
        bannerLoads[key] = nil
        if let art { banners.setObject(art, forKey: key as NSString) }
        return art
    }

    /// Downloads the backdrop once, adds the mirrored strip on top, and makes the two blurred copies from the result.
    /// The picture is decoded here, at no more than 2880 px, so showing it doesn't stall a frame. Runs off the main
    /// thread.
    nonisolated private static func makeBanner(from url: URL, mirror: CGFloat) async -> BannerArt? {
        guard let (data, _) = try? await URLSession.shared.data(from: url),
              let source = CGImageSourceCreateWithData(data as CFData, nil),
              let backdrop = thumbnail(of: source, pixels: 2880),
              let sharp = withMirroredTop(backdrop, fraction: mirror) else { return nil }
        return BannerArt(
            url: url,
            mirror: mirror,
            sharp: UIImage(cgImage: sharp),
            medium: shrunk(sharp, pixels: 400).flatMap { blurred($0, sigma: 4, saturation: 1) }.map(UIImage.init(cgImage:)),
            heavy: shrunk(sharp, pixels: 160).flatMap { blurred($0, sigma: 5, saturation: 1.25) }.map(UIImage.init(cgImage:))
        )
    }

    /// The image with a strip `fraction` of its height added on top: its own top rows, flipped, so the pixels either
    /// side of the join are the same.
    nonisolated private static func withMirroredTop(_ image: CGImage, fraction: CGFloat) -> CGImage? {
        let width = image.width, height = image.height
        let strip = max(0, Int((CGFloat(height) * fraction).rounded()))
        guard let context = CGContext(data: nil, width: width, height: height + strip, bitsPerComponent: 8, bytesPerRow: 0,
                                      space: CGColorSpace(name: CGColorSpace.sRGB)!,
                                      bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue) else { return nil }
        let size = CGRect(x: 0, y: 0, width: width, height: height)
        // Core Graphics counts up from the bottom: the backdrop fills the lower part.
        context.draw(image, in: size)
        // The strip above: the backdrop flipped about the join, clipped to the strip.
        context.saveGState()
        context.clip(to: CGRect(x: 0, y: height, width: width, height: strip))
        context.translateBy(x: 0, y: CGFloat(2 * height))
        context.scaleBy(x: 1, y: -1)
        context.draw(image, in: size)
        context.restoreGState()
        return context.makeImage()
    }

    /// Downloads the picture, shrinks it to 160 px, blurs it and lifts its colour a little. Runs off the main thread.
    nonisolated private static func makeWash(from url: URL) async -> Data? {
        guard let loaded = try? await URLSession.shared.data(from: url),
              let source = CGImageSourceCreateWithData(loaded.0 as CFData, nil),
              let small = thumbnail(of: source, pixels: 160),
              let blurred = blurred(small, sigma: 5, saturation: 1.5) else { return nil }
        return UIImage(cgImage: blurred).jpegData(compressionQuality: 0.9)
    }

    /// The image shrunk to fit `pixels` on its longer side (never enlarged).
    nonisolated private static func shrunk(_ image: CGImage, pixels: Int) -> CGImage? {
        let scale = min(1, CGFloat(pixels) / CGFloat(max(image.width, image.height)))
        let width = max(1, Int((CGFloat(image.width) * scale).rounded()))
        let height = max(1, Int((CGFloat(image.height) * scale).rounded()))
        guard let context = CGContext(data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0,
                                      space: CGColorSpace(name: CGColorSpace.sRGB)!,
                                      bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue) else { return nil }
        context.interpolationQuality = .high
        context.draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))
        return context.makeImage()
    }

    /// The picture shrunk to fit `pixels` on its longer side (never enlarged) and decoded.
    nonisolated private static func thumbnail(of source: CGImageSource, pixels: Int) -> CGImage? {
        let options = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceShouldCacheImmediately: true,
            kCGImageSourceThumbnailMaxPixelSize: pixels,
        ] as [CFString: Any] as CFDictionary
        return CGImageSourceCreateThumbnailAtIndex(source, 0, options)
    }

    /// The image blurred, and its colour lifted by `saturation` (1 leaves it).
    nonisolated private static func blurred(_ small: CGImage, sigma: Double, saturation: Double) -> CGImage? {
        let input = CIImage(cgImage: small)
        var output = input.clampedToExtent().applyingGaussianBlur(sigma: sigma)
        if saturation != 1 {
            output = output.applyingFilter("CIColorControls", parameters: [kCIInputSaturationKey: saturation])
        }
        output = output.cropped(to: input.extent)
        return CIContext().createCGImage(output, from: input.extent)
    }
}
