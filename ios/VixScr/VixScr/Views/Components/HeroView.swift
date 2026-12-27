import SwiftUI
import UIKit

/// The featured title at the top of Home and Anime (DESIGN.md, Depth and life). Its picture runs to the screen's
/// edges and up under the large title and the search field, blurred there, and fades out at the bottom into the
/// page's ambient wash (the same picture, blurred), where the first row sits. The title's logo stands in for its name
/// when it has a readable one, and the text comes in a line at a time when the title changes.
struct HeroView: View {
    let item: MediaItem?
    /// Kept for callers; the missing-key state is shown by the page itself.
    let hasCredential: Bool
    var onPlay: () -> Void
    var onSetup: () -> Void
    var onToggleFavorite: () -> Void
    var isFavorite: Bool
    /// The banner's clock (Home): how many titles it cycles through, which one is showing (nil when it shows
    /// something else, like a search result), and how far through its ten seconds it is.
    var slideCount = 0
    var slideIndex: Int?
    /// Read inside the dots only, so the banner and the page don't redraw four times a second.
    var slideProgress: () -> Double = { 0 }
    var onSelectSlide: (Int) -> Void = { _ in }
    /// The viewer is touching the banner (true) or let go (false): it stays on this title meanwhile.
    var onHold: (Bool) -> Void = { _ in }

    @Environment(AppStore.self) private var store
    @Environment(\.glassFidelity) private var fidelity
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.horizontalSizeClass) private var horizontalSizeClass
    @Environment(\.verticalSizeClass) private var verticalSizeClass

    /// Which title's lines are in, and how many of them.
    @State private var revealed = Reveal(id: nil, lines: 0)
    @State private var logo: Logo?

    private struct Reveal {
        var id: String?
        var lines: Int
    }

    private struct Logo {
        let id: String
        let image: UIImage
    }

    /// The banner's picture and its blurred copies, once loaded.
    @State private var art: AmbientArtwork.BannerArt?
    /// The banner's height and, with the page at rest, its top on screen (see `noteBannerFrame`).
    @State private var bannerHeight: CGFloat = 0
    @State private var restTop: CGFloat?
    @State private var restWidth: CGFloat = 0
    @Environment(\.pageContentTop) private var pageContentTop

    /// No movement: Reduce Motion, or Ultra performance mode.
    private var still: Bool { reduceMotion || fidelity == .opaque }
    private var wide: Bool { horizontalSizeClass == .regular }
    private var landscapePhone: Bool { verticalSizeClass == .compact }
    private var sceneFade: Animation { .easeOut(duration: VixTheme.Motion.scene) }

    var body: some View {
        if let item {
            Group {
                if item.isAnimeCatalog {
                    posterLayout(item)
                } else {
                    bannerLayout(item)
                }
            }
            .task(id: item.id) { await bringIn(item) }
        }
    }

    // MARK: - Banner (movies and shows)

    private func bannerLayout(_ item: MediaItem) -> some View {
        ZStack(alignment: .bottomLeading) {
            // Sets the banner's height: square on a phone, wider on iPad and in landscape.
            Color.clear
                .aspectRatio(wide || landscapePhone ? 16.0 / 9.0 : 1.0, contentMode: .fit)
                .frame(maxHeight: landscapePhone ? 340 : 560)
                .frame(maxWidth: .infinity)

            VStack(alignment: .leading, spacing: 12) {
                metaLine(item, onArt: true)
                    .rise(isIn(item, line: 1), still: still)
                titleView(item)
                    .rise(isIn(item, line: 2), still: still)
                if !item.description.isEmpty {
                    Text(item.description)
                        .font(.subheadline)
                        .foregroundStyle(VixTheme.primaryText.opacity(0.8))
                        .lineLimit(3)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .rise(isIn(item, line: 3), still: still)
                }
                actions(item)
                    .rise(isIn(item, line: 4), still: still)
            }
            .frame(maxWidth: wide ? 520 : .infinity, alignment: .leading)
            .padding(.horizontal, 20)
            .padding(.bottom, slideCount > 1 && slideIndex != nil && !wide ? 28 : 8)
            // A new title's lines start hidden at once (no fade-out of the old text); `bringIn` brings them in.
            .animation(nil, value: item.id)
            .accessibilityElement(children: .contain)
            .contentShape(Rectangle())
            // Touching the text holds the current title (WCAG 2.2.2); its buttons still take their taps, and a drag
            // still scrolls the page.
            .onLongPressGesture(minimumDuration: 600, maximumDistance: 12, perform: {}, onPressingChanged: { onHold($0) })

            if slideCount > 1, let slideIndex {
                SlideDots(count: slideCount, index: slideIndex, progress: slideProgress, still: still, onSelect: onSelectSlide)
                    .frame(maxWidth: .infinity, alignment: wide ? .bottomTrailing : .bottom)
                    .padding(.horizontal, 20)
                    .padding(.bottom, wide ? 22 : 0)
            }
        }
        .frame(maxWidth: .infinity)
        .onGeometryChange(for: CGRect.self) { $0.frame(in: .global) } action: { noteBannerFrame($0) }
        .background(alignment: .bottom) {
            bannerArt(item)
                .padding(.top, -artReach)
                .accessibilityHidden(true)
        }
        // Waits for the layout, which sets how tall the mirrored strip is; a new size (rotation) makes the art again.
        .task(id: restTop == nil ? nil : "\(item.backdropURL?.absoluteString ?? "")#\(mirrorFraction)") {
            guard restTop != nil else { return }
            AmbientArtwork.bannerMirror = mirrorFraction
            await loadArt(item)
        }
    }

    /// Where the banner's top sits on screen with the page at rest (below the large title and the search field), and
    /// its height. Read only while the banner is where the page's content starts (`pageContentTop`): the page is
    /// scrolled to its top. So it follows the search field coming in after the page appears, and a rotation, but not
    /// scrolling, or the picture would stretch as the page moves.
    private func noteBannerFrame(_ frame: CGRect) {
        if bannerHeight != frame.height { bannerHeight = frame.height }
        guard frame.minY > 0 else { return }
        // A page that doesn't say where its content starts (Anime, whose titles use the poster layout): the first
        // position it gets.
        guard let pageContentTop else {
            if restTop == nil { restTop = frame.minY }
            return
        }
        guard abs(frame.minY - pageContentTop) < 1 else { return }
        // Only lower after a rotation: the large title shrinks with the page as it scrolls, so the banner can sit where
        // the content starts while it is scrolled a little.
        if let restTop, frame.minY <= restTop, abs(frame.width - restWidth) <= 1 { return }
        if restWidth != frame.width { restWidth = frame.width }
        if restTop != frame.minY { restTop = frame.minY }
    }

    /// How far the art reaches above the banner: to the screen's top, under the status bar, the large title and the
    /// search field. Rounded up: rounding down leaves a sliver of the page's background along the screen's top edge.
    private var artReach: CGFloat { (restTop ?? 0).rounded(.up) }

    /// Where the picture's top edge sits, measured from the screen's top: 15% of the space above the banner (the
    /// picture has the other 85%). Above it is the picture again, mirrored, so the colours carry on across the join;
    /// the heaviest blur covers it.
    private var mirrorSeam: CGFloat { ((restTop ?? 0) * 0.15).rounded() }

    /// The picture's own height: from the seam to the banner's bottom.
    private var pictureHeight: CGFloat { max(0, bannerHeight + artReach - mirrorSeam) }

    /// The mirrored strip's height as a fraction of the picture's, which is how the banner art is made
    /// (`AmbientArtwork.BannerArt`). Filling the space from the screen's top to the banner's bottom, the art then has
    /// its join exactly at `mirrorSeam`. Rounded, so small layout changes don't make the art again.
    private var mirrorFraction: CGFloat {
        pictureHeight > 0 ? (mirrorSeam / pictureHeight * 200).rounded() / 200 : AmbientArtwork.bannerMirror
    }

    /// Where the picture is sharp again, measured from its top: about a centimetre below the search field.
    private var sharpFrom: CGFloat { artReach + 56 }

    /// Gets the title's picture and its blurred copies (usually ready already: the banner's clock waits for them
    /// before moving on).
    private func loadArt(_ item: MediaItem) async {
        guard let url = item.backdropURL else { art = nil; return }
        if art?.url == url, art?.mirror == AmbientArtwork.bannerMirror { return }
        guard let loaded = await AmbientArtwork.banner(for: item), !Task.isCancelled else { return }
        withAnimation(sceneFade) { art = loaded }
    }

    /// The picture, with the scrims that keep the text readable. It fills the lower 85% of the space above the banner
    /// and the banner itself; the top 15% is the same picture upside down, meeting it edge to edge, drawn into the one
    /// image when it downloads (`AmbientArtwork.BannerArt`). Under
    /// the large title and the search field it blurs progressively (a heavy and a light blurred copy over the sharp
    /// one, each fading out further down; the heavy one covers the mirror's join) and darkens a little; it is sharp
    /// again about a centimetre below the search field. It fades out at the bottom into the wash. The blurred copies are made once, so scrolling costs
    /// nothing; in Ultra performance mode there are none, and the dark scrim does the job alone.
    private func bannerArt(_ item: MediaItem) -> some View {
        let height = bannerHeight + artReach
        // A point measured from the picture's top, as a gradient location.
        let at: (CGFloat) -> CGFloat = { height > 0 ? min(1, max(0, $0 / height)) : 0 }
        // A point measured from the banner's top.
        let inBanner: (CGFloat) -> CGFloat = { at(artReach + $0 * bannerHeight) }
        let sharp = sharpFrom
        let seam = mirrorSeam
        // Ready already when the banner's clock got it before moving on; otherwise it fades in once loaded. Until then
        // the space is clear, so the wash shows through instead of a grey box.
        let current = art.flatMap { $0.url == item.backdropURL && $0.mirror == AmbientArtwork.bannerMirror ? $0 : nil }
        let shown = current ?? AmbientArtwork.readyBanner(for: item)

        return ZStack {
            if let shown {
                // The picture (with its mirrored strip already part of it) and its blur come and go as one, so the
                // blur is never missing.
                ZStack {
                    Self.fill(shown.sharp)
                    if fidelity != .opaque {
                        softLayer(shown.medium, fading: Self.eased(from: at(sharp * 0.45), to: at(sharp)))
                        // Fully on well past the mirror's join, so it can't be seen.
                        softLayer(shown.heavy, fading: Self.eased(from: at(seam + 48), to: at(sharp * 0.75)))
                    }
                }
                .frame(minWidth: 0, maxWidth: .infinity, minHeight: 0, maxHeight: .infinity)
                .clipped()
                .id(shown.url)
                .transition(.opacity)
            }

            // Darkens under the status bar, the large title and the search field.
            LinearGradient(
                stops: [
                    .init(color: .black.opacity(0.5), location: 0),
                    .init(color: .black.opacity(0.4), location: at(seam + 48)),
                    .init(color: .black.opacity(0.26), location: at(sharp * 0.6)),
                    .init(color: .black.opacity(0.08), location: at(sharp)),
                    .init(color: .clear, location: at(sharp + 40)),
                ],
                startPoint: .top, endPoint: .bottom
            )
            // Darkens behind the banner's text.
            LinearGradient(
                stops: [
                    .init(color: .clear, location: inBanner(0.3)),
                    .init(color: .black.opacity(0.45), location: inBanner(0.6)),
                    .init(color: .black.opacity(0.75), location: 1),
                ],
                startPoint: .top, endPoint: .bottom
            )
            if wide {
                LinearGradient(
                    stops: [.init(color: VixTheme.scrim, location: 0), .init(color: .clear, location: 0.6)],
                    startPoint: .leading, endPoint: .trailing
                )
            }
        }
        .animation(sceneFade, value: item.id)
        .mask {
            // Eases out over the banner's lower part, into the wash.
            LinearGradient(
                stops: [.init(color: .black, location: 0)]
                    + Self.easedStops(from: inBanner(0.58), to: 1, rising: false),
                startPoint: .top, endPoint: .bottom
            )
        }
        .allowsHitTesting(false)
    }

    /// A blurred copy over the whole art, shown at the top and fading out down to `fading`'s end.
    @ViewBuilder
    private func softLayer(_ image: UIImage?, fading stops: [Gradient.Stop]) -> some View {
        if let image {
            Self.fill(image)
                .mask { LinearGradient(stops: stops, startPoint: .top, endPoint: .bottom) }
        }
    }

    /// One of the banner's images filling the space from the screen's top to the banner's bottom, exactly that size.
    /// The sharp picture and its blurred copies have the same shape, so they crop the same way and line up. If the space
    /// is wider than the picture, the picture's bottom stays at the banner's bottom and its top is what gets cut off.
    private static func fill(_ image: UIImage) -> some View {
        Image(uiImage: image)
            .resizable()
            .scaledToFill()
            .frame(minWidth: 0, maxWidth: .infinity, minHeight: 0, maxHeight: .infinity, alignment: .bottom)
            .clipped()
    }

    /// Opaque down to `from`, clear from `to`, eased in between, so the blur has no visible edge.
    private static func eased(from start: CGFloat, to end: CGFloat) -> [Gradient.Stop] {
        [.init(color: .black, location: 0)] + easedStops(from: start, to: end, rising: false)
    }

    /// Smoothstep from clear to opaque (`rising`) or back between two locations, as nine stops: a straight ramp shows
    /// a line where it starts and ends.
    private static func easedStops(from start: CGFloat, to end: CGFloat, rising: Bool) -> [Gradient.Stop] {
        let end = max(end, start)
        return stride(from: 0, through: 8, by: 1).map { (step: Int) in
            let t = CGFloat(step) / 8
            let s = t * t * (3 - 2 * t)
            return Gradient.Stop(color: .black.opacity(rising ? s : 1 - s), location: start + (end - start) * t)
        }
    }

    // MARK: - Poster layout (anime)

    /// Anime catalogue titles only have portrait posters, which crop badly into a wide banner: the poster stands on
    /// the page's ambient wash (the same poster, blurred), with the name beside it.
    private func posterLayout(_ item: MediaItem) -> some View {
        VStack(alignment: .leading, spacing: 16) {
            HStack(alignment: .bottom, spacing: 16) {
                AsyncImage(url: item.posterURL, transaction: Transaction(animation: sceneFade)) { phase in
                    if let image = phase.image {
                        image.resizable().scaledToFill().transition(.opacity)
                    } else {
                        VixTheme.surfaceRaised
                    }
                }
                .id(item.posterURL)
                .frame(width: 132, height: 198)
                .clipShape(RoundedRectangle(cornerRadius: VixTheme.Radius.medium, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: VixTheme.Radius.medium, style: .continuous)
                        .strokeBorder(VixTheme.ring, lineWidth: 1)
                )
                .vixShadow(.large)
                .accessibilityHidden(true)

                VStack(alignment: .leading, spacing: 8) {
                    Text(item.title)
                        .font(.title2.weight(.bold))
                        .foregroundStyle(VixTheme.primaryText)
                        .lineLimit(4)
                        .minimumScaleFactor(0.75)
                        .fixedSize(horizontal: false, vertical: true)
                        .accessibilityAddTraits(.isHeader)
                    metaLine(item)
                }
                .frame(maxWidth: .infinity, alignment: .bottomLeading)
            }
            .rise(isIn(item, line: 1), still: still)

            if !item.description.isEmpty {
                Text(item.description)
                    .font(.subheadline)
                    .foregroundStyle(VixTheme.secondaryText)
                    .lineLimit(3)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .rise(isIn(item, line: 2), still: still)
            }

            actions(item)
                .rise(isIn(item, line: 3), still: still)
        }
        .animation(nil, value: item.id)
        .frame(maxWidth: 720, alignment: .leading)
        .padding(.horizontal, 20)
        .padding(.top, 8)
        .padding(.bottom, 4)
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .contain)
    }

    // MARK: - Parts

    /// "Movie · 2024 · ★ 7.8"; for anime, the counts the catalogue gives ("TV · Sub 12 · Dub 10").
    /// On the banner (`onArt`) the line sits on the picture, so it is brighter and carries a small shadow.
    private func metaLine(_ item: MediaItem, onArt: Bool = false) -> some View {
        let parts = (item.isAnimeCatalog ? [] : [item.typeLabel]) + (item.year.isEmpty ? [] : [item.year])
        return HStack(spacing: 6) {
            if !parts.isEmpty {
                Text(parts.joined(separator: " · "))
            }
            if let rating = item.rating, rating > 0 {
                if !parts.isEmpty {
                    Text("·").accessibilityHidden(true)
                }
                Label {
                    Text(rating, format: .number.precision(.fractionLength(1)))
                } icon: {
                    Image(systemName: "star.fill").imageScale(.small)
                }
                .labelStyle(.titleAndIcon)
                .accessibilityLabel("Rated \(rating.formatted(.number.precision(.fractionLength(1)))) out of 10")
            }
        }
        .font(.subheadline.weight(.semibold))
        .foregroundStyle(onArt ? VixTheme.primaryText.opacity(0.85) : VixTheme.secondaryText)
        .shadow(color: .black.opacity(onArt ? 0.5 : 0), radius: 3, y: 1)
        .lineLimit(1)
    }

    @ViewBuilder
    private func titleView(_ item: MediaItem) -> some View {
        if let logo, logo.id == item.id {
            let size = logoSize(logo.image.size)
            Image(uiImage: logo.image)
                .resizable()
                .scaledToFit()
                .frame(width: size.width, height: size.height, alignment: .bottomLeading)
                .vixShadow(.small)
                .accessibilityLabel(item.title)
                .accessibilityAddTraits(.isHeader)
                .transition(.opacity)
        } else {
            Text(item.title)
                .font(.largeTitle.weight(.bold))
                .foregroundStyle(VixTheme.primaryText)
                .lineLimit(2)
                .minimumScaleFactor(0.7)
                .frame(maxWidth: .infinity, alignment: .leading)
                .vixShadow(.small)
                .accessibilityAddTraits(.isHeader)
                .transition(.opacity)
        }
    }

    /// Fits a logo within the space a two-line title would take.
    private func logoSize(_ natural: CGSize) -> CGSize {
        let maxWidth: CGFloat = wide ? 340 : 260
        let maxHeight: CGFloat = wide ? 120 : 96
        guard natural.width > 0, natural.height > 0 else { return CGSize(width: maxWidth, height: maxHeight) }
        let aspect = natural.width / natural.height
        let width = min(maxWidth, maxHeight * aspect)
        return CGSize(width: width, height: width / aspect)
    }

    private func actions(_ item: MediaItem) -> some View {
        HStack(spacing: 12) {
            Button(action: onPlay) {
                Label("Play", systemImage: "play.fill")
                    .font(.headline)
                    .foregroundStyle(.black)
                    .frame(maxWidth: .infinity)
                    .frame(minHeight: 50)
                    .background(VixTheme.primaryText, in: RoundedRectangle(cornerRadius: VixTheme.Radius.medium, style: .continuous))
                    .contentShape(RoundedRectangle(cornerRadius: VixTheme.Radius.medium, style: .continuous))
            }
            .buttonStyle(CardPressStyle())
            .frame(maxWidth: wide ? 280 : .infinity)
            .accessibilityHint("Plays \(item.title)")

            FavoriteButton(isFavorite: isFavorite, action: onToggleFavorite)
        }
    }

    // MARK: - Entrance

    private func isIn(_ item: MediaItem, line: Int) -> Bool {
        still || (revealed.id == item.id && revealed.lines >= line)
    }

    /// Brings a new title's lines in, 50 ms apart (what it is, its name, what it's about, what you can do). The logo
    /// gets a moment first, so the name comes in as its logo rather than swapping to it.
    private func bringIn(_ item: MediaItem) async {
        let id = item.id
        let credential = store.credential

        if case .logo(let data) = TitleLogo.status(for: item), let image = UIImage(data: data) {
            logo = Logo(id: id, image: image)
        } else if !still, !item.isAnimeCatalog {
            TitleLogo.prefetch(item, credential: credential)
            var waited = 0
            while case .unknown = TitleLogo.status(for: item), waited < 12 {
                try? await Task.sleep(for: .milliseconds(50))
                if Task.isCancelled { return }
                waited += 1
            }
            if case .logo(let data) = TitleLogo.status(for: item), let image = UIImage(data: data) {
                logo = Logo(id: id, image: image)
            }
        }

        if !still {
            for line in 1...4 {
                withAnimation(VixTheme.Motion.ease(VixTheme.Motion.slow)) { revealed = Reveal(id: id, lines: line) }
                try? await Task.sleep(for: .milliseconds(50))
                if Task.isCancelled { return }
            }
        } else {
            revealed = Reveal(id: id, lines: 4)
        }

        // The logo came late (or motion is off and nothing waited for it): swap it in now.
        guard logo?.id != id, !item.isAnimeCatalog,
              let data = await TitleLogo.data(for: item, credential: credential),
              let image = UIImage(data: data), !Task.isCancelled else { return }
        withAnimation(fidelity == .opaque ? nil : .easeOut(duration: VixTheme.Motion.base)) {
            logo = Logo(id: id, image: image)
        }
    }
}

/// The banner's page dots. The active one is wider and fills up over the slide's ten seconds; tapping a dot shows
/// that title.
private struct SlideDots: View {
    let count: Int
    let index: Int
    let progress: () -> Double
    let still: Bool
    let onSelect: (Int) -> Void

    var body: some View {
        HStack(spacing: 6) {
            ForEach(0..<count, id: \.self) { i in
                Button { onSelect(i) } label: {
                    dot(active: i == index)
                        .frame(width: i == index ? 28 : 8, height: 20)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Title \(i + 1) of \(count)")
                .accessibilityAddTraits(i == index ? .isSelected : [])
            }
        }
        .padding(.horizontal, 6)
        .animation(still ? nil : .easeOut(duration: VixTheme.Motion.base), value: index)
    }

    @ViewBuilder
    private func dot(active: Bool) -> some View {
        ZStack(alignment: .leading) {
            Capsule().fill(VixTheme.primaryText.opacity(active ? 0.3 : 0.45))
            if active {
                GeometryReader { geo in
                    Capsule()
                        .fill(VixTheme.primaryText)
                        .frame(width: max(6, geo.size.width * (still ? 1 : progress())))
                }
            }
        }
        .frame(height: 6)
    }
}

private struct PageContentTopKey: EnvironmentKey {
    static let defaultValue: CGFloat? = nil
}

extension EnvironmentValues {
    /// Where a page's scrolling content starts on screen with the page scrolled to its top: below the status bar, the
    /// large title and the search field. The banner reaches up by this much, to the screen's top.
    var pageContentTop: CGFloat? {
        get { self[PageContentTopKey.self] }
        set { self[PageContentTopKey.self] = newValue }
    }
}

extension View {
    /// Tells a banner in this scroll view where the page's content starts (`pageContentTop`). Put it on the
    /// `ScrollView`, whose top safe area is the space the status bar, the navigation bar and the search field take.
    func reportsPageContentTop() -> some View { modifier(PageContentTopReader()) }
}

private struct PageContentTopReader: ViewModifier {
    @State private var top: CGFloat?

    func body(content: Content) -> some View {
        content
            .environment(\.pageContentTop, top)
            // The proxy's frame is the scroll view's less its safe area, so its top is where the content starts.
            .onGeometryChange(for: CGFloat.self) { $0.frame(in: .global).minY } action: { top = $0 }
    }
}

private extension View {
    /// One line of the banner coming in: up 10 pt and from clear.
    func rise(_ isIn: Bool, still: Bool) -> some View {
        opacity(isIn ? 1 : 0)
            .offset(y: isIn || still ? 0 : 10)
    }
}
