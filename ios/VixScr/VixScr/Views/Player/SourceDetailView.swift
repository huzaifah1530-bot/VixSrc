import SwiftUI

/// Everything the full-screen page about one file shows. Built by `CatalogViewModel.sourceDetail(for:)`.
struct SourceDetailModel: Identifiable {
    /// Index of the file in the player's list.
    let id: Int
    let name: String
    let release: String
    let facts: SourceFacts
    let mbps: Double?
    let quality: QualityRating
    let speed: Int?
    let segments: Bool
    let appleCompatible: Bool?
    /// "Use Apple's player" is on in Settings.
    let usesAppleSetting: Bool
    let capped: Bool
    let capMessage: String?
    let connection: StreamConnection
    /// Plays this file (and remembers it as the title's file, not as "recommended").
    let play: () -> Void
}

/// The full-screen page about one source: what it is, what its ratings mean, and whether this connection can carry it,
/// in plain words. Codecs, bitrates and the release name are folded away under Technical Details (DESIGN.md, section 2).
struct SourceDetailView: View {
    let model: SourceDetailModel
    /// Called after "Play This Source", so the list behind it can close.
    var onPlayed: (() -> Void)? = nil
    @Environment(\.dismiss) private var dismiss
    @State private var showTechnical = false

    /// The connection, as the page talks about it.
    private var networkName: String {
        switch model.connection.kind {
        case .wifi: return "Wi\u{2011}Fi"
        case .cellular: return "mobile data"
        case .lowData: return "Low Data Mode"
        }
    }

    private func mbpsText(_ value: Double) -> String { SourceMenu.bitrateText(value) ?? "" }

    private var subtitle: String {
        [SourceMenu.sizeText(model.facts.size), model.facts.multiLanguage ? "Several languages" : nil]
            .compactMap { $0 }.joined(separator: " \u{00B7} ")
    }

    private var qualityText: String {
        if model.quality.estimated { return "A guess from its resolution: how much it was compressed isn\u{2019}t known." }
        switch model.quality.level {
        case 4: return "The picture should look clean, even in fast or dark scenes."
        case 3: return "Looks good, with a little softness in fast or dark scenes."
        case 2: return "Expect some softness or blockiness in fast or dark scenes."
        default: return "The picture will look soft or blocky."
        }
    }

    private var speedText: String {
        switch model.speed ?? 0 {
        case 4: return "Starts and skips quickly, even on a weak connection."
        case 3: return "Starts and skips quickly on most connections."
        case 2: return "Fine on a good connection; slower to start and skip on a weak one."
        default: return "Likely to pause to load unless the connection is fast and steady."
        }
    }

    private var fits: Bool { SourceRating.fits(model.mbps, kind: model.connection.kind) }

    private var playerText: String {
        if model.usesAppleSetting {
            return model.appleCompatible == true
                ? "Plays in Apple\u{2019}s player."
                : "Plays in the built-in player, since Apple\u{2019}s player can\u{2019}t play it."
        }
        return "Plays in the built-in player."
    }

    private var segmentsText: String {
        model.segments
            ? "Your recorded segments are found as it plays."
            : "Your recorded segments can\u{2019}t be found in this source."
    }

    /// Release, codec and sound, then the bitrate: "BluRay · HEVC · DDP · 8.4 Mbps".
    private var technicalLine: String {
        ([model.facts.release, model.facts.codec, model.facts.audio] + [model.mbps.map(mbpsText)])
            .compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " \u{00B7} ")
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 8) {
                    Text(model.facts.resolution)
                        .font(.largeTitle.weight(.bold))
                    if !subtitle.isEmpty {
                        Text(subtitle)
                            .font(.subheadline)
                            .foregroundStyle(VixTheme.secondaryText)
                    }
                    SourceBadges(quality: model.quality.level, qualityEstimated: model.quality.estimated, speed: model.speed,
                                 segments: model.segments)
                        .padding(.top, 4)

                    heading("Quality")
                    Text(SourceRating.qualityWords[model.quality.level - 1]).bold() + Text(". " + qualityText)

                    heading("Speed")
                    if let speed = model.speed {
                        Text(SourceRating.speedWords[speed - 1]).bold() + Text(". " + speedText
                            + (fits ? "" : " It\u{2019}s heavier than Vela recommends for \(networkName)."))
                    } else {
                        Text("Not known for this source.")
                    }

                    heading("Player")
                    Text(playerText)
                    Text(segmentsText).font(.footnote).foregroundStyle(VixTheme.secondaryText)

                    if (model.facts.hdr && !model.connection.hdrDisplay) || model.facts.multiLanguage || model.capped {
                        heading("Good to Know")
                    }
                    if model.facts.hdr, !model.connection.hdrDisplay {
                        Text("It\u{2019}s HDR, which looks washed out on a screen that isn\u{2019}t showing HDR, so it\u{2019}s ranked a step lower.")
                            .font(.footnote).foregroundStyle(VixTheme.secondaryText)
                    }
                    if model.facts.multiLanguage {
                        Text("It has several languages. The first one may not be English.")
                            .font(.footnote).foregroundStyle(VixTheme.secondaryText)
                    }
                    if model.capped {
                        Text(model.capMessage ?? "It\u{2019}s above your Vela Tunnel password\u{2019}s streaming limit, so it can\u{2019}t play.")
                            .font(.footnote).foregroundStyle(VixTheme.danger)
                    }

                    DisclosureGroup("Technical Details", isExpanded: $showTechnical) {
                        technicalDetails
                    }
                    .font(.subheadline.weight(.semibold))
                    .tint(VixTheme.primaryText)
                    .padding(.top, 18)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(20)
            }
            .safeAreaInset(edge: .bottom) {
                Button {
                    model.play()
                    dismiss()
                    onPlayed?()
                } label: {
                    Text("Play This Source").font(.headline).frame(maxWidth: .infinity).padding(.vertical, 6)
                }
                .buttonStyle(.borderedProminent)
                .tint(.white)
                .foregroundStyle(.black)
                .disabled(model.capped)
                .padding(.horizontal, 20)
                .padding(.vertical, 10)
                .background(.bar)
            }
            .navigationTitle("About This Source")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) { Button("Done") { dismiss() } }
            }
        }
    }

    /// The detail the page leaves out above: release, codecs, bitrate and how they were judged, and the release name.
    private var technicalDetails: some View {
        VStack(alignment: .leading, spacing: 8) {
            if !technicalLine.isEmpty { Text(technicalLine) }
            if let ratio = model.quality.ratio, let equivalent = model.quality.equivalentMbps, let mbps = model.mbps {
                let codec = model.facts.codec ?? "H.264"
                let worth = codec == "H.264" ? "" : " (about \(mbpsText(equivalent)) of H.264)"
                let height = model.facts.height == 2160 ? "4K " : model.facts.height > 0 ? "\(model.facts.height)p " : ""
                let low = model.facts.release == "HDTV" || model.facts.release == "DVDRip"
                Text("\(mbpsText(mbps)) of \(codec)\(worth) is about \(Int((ratio * 100).rounded()))% of what a good \(height)encode uses."
                     + (low ? " \(model.facts.release ?? "") sources are rated no higher than Fair." : ""))
            }
            if model.speed != nil {
                Text("Recommended for \(networkName): up to about \(mbpsText(SourceRating.budget(model.connection.kind))).")
            } else {
                Text("The bitrate isn\u{2019}t known, since the title\u{2019}s length is needed to work it out.")
            }
            if model.facts.codec == "AV1" {
                Text("AV1 is hard to decode on many devices, so it\u{2019}s only recommended when nothing else is there.")
            }
            Text(model.release.isEmpty ? model.name : model.release)
                .textSelection(.enabled)
        }
        .font(.footnote)
        .fontWeight(.regular)
        .foregroundStyle(VixTheme.secondaryText)
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.top, 8)
    }

    private func heading(_ title: String) -> some View {
        Text(title)
            .font(.headline)
            .foregroundStyle(VixTheme.primaryText)
            .padding(.top, 18)
    }
}
