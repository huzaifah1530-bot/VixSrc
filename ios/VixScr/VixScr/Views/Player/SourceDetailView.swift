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
    let connection: Bandwidth.Snapshot
    /// Plays this file (and remembers it as the title's file, not as "recommended").
    let play: () -> Void
}

/// The full-screen page about one source file: what it is, what its ratings mean, and whether this connection can carry it.
struct SourceDetailView: View {
    let model: SourceDetailModel
    /// Called after "Play this file", so the list behind it can close.
    var onPlayed: (() -> Void)? = nil
    @Environment(\.dismiss) private var dismiss

    private var networkName: String {
        switch model.connection.kind {
        case .wifi: return "Wi\u{2011}Fi"
        case .cellular: return "mobile data"
        case .lowData: return "Low Data Mode"
        }
    }

    private func mbpsText(_ value: Double) -> String { SourceMenu.bitrateText(value) ?? "" }

    private var qualityText: String {
        switch model.quality.level {
        case 4: return "Plenty of bitrate for this resolution: little compression, so the picture should look clean."
        case 3: return "A healthy bitrate for this resolution: good looking, with some compression in fast or dark scenes."
        case 2: return "Fairly compressed for this resolution: expect softness or blocking in fast or dark scenes."
        default: return "Heavily compressed for this resolution: the picture will look soft or blocky."
        }
    }

    private var speedText: String {
        switch model.speed ?? 0 {
        case 4: return "Light on bandwidth: starts quickly and seeks quickly, even on a slow connection."
        case 3: return "Moderate bandwidth: fine on most connections."
        case 2: return "Needs a fast connection: slower to start and seek on mobile data."
        default: return "Very heavy: likely to stall unless the connection is fast and steady."
        }
    }

    private var playerText: String {
        if model.usesAppleSetting {
            return model.appleCompatible == true
                ? "Plays in Apple\u{2019}s player."
                : "Apple\u{2019}s player doesn\u{2019}t take this kind of file, so it plays in the built-in player."
        }
        return "Plays in the built-in player (turn on \u{201C}Use Apple\u{2019}s player\u{201D} in Settings to use Apple\u{2019}s where it can)."
    }

    private var segmentsText: String {
        if model.segments {
            return model.usesAppleSetting && model.appleCompatible == true
                ? "Your recorded intros and credits are found as it plays."
                : "Your recorded intros and credits are found by reading the file a second time."
        }
        return "Segments can\u{2019}t be found in this file: \u{201C}Find segments in mpv\u{201D} is off and Apple\u{2019}s player can\u{2019}t take it."
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 8) {
                    Text(model.facts.resolution)
                        .font(.largeTitle.weight(.bold))
                    let parts = [model.facts.release, model.facts.codec, model.facts.audio, model.facts.size].compactMap { $0 }.joined(separator: " \u{00B7} ")
                    Text(parts + (model.mbps.map { "  |  " + mbpsText($0) } ?? ""))
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                    SourceBadges(quality: model.quality.level, qualityEstimated: model.quality.estimated, speed: model.speed,
                                 segments: model.segments)
                        .padding(.top, 4)

                    heading("Quality")
                    Text(SourceRating.qualityWords[model.quality.level - 1]).bold()
                        + Text(" (\(model.quality.level) of 4). "
                               + (model.quality.estimated
                                  ? "This file\u{2019}s bitrate isn\u{2019}t known, so the rating comes from its resolution and release type only."
                                  : qualityText))
                    if let ratio = model.quality.ratio, let equivalent = model.quality.equivalentMbps, let mbps = model.mbps {
                        let codec = model.facts.codec ?? "H.264"
                        let worth = codec == "H.264" ? "" : " (worth about \(mbpsText(equivalent)) of H.264)"
                        let height = model.facts.height == 2160 ? "4K " : model.facts.height > 0 ? "\(model.facts.height)p " : ""
                        let low = model.facts.release == "HDTV" || model.facts.release == "DVDRip"
                        Text("\(mbpsText(mbps)) of \(codec)\(worth) is about \(Int((ratio * 100).rounded()))% of what a good \(height)encode uses."
                             + (low ? " \(model.facts.release ?? "") sources are rated no higher than 2." : ""))
                            .font(.footnote).foregroundStyle(.secondary)
                    }

                    heading("Speed")
                    if let speed = model.speed, let mbps = model.mbps {
                        Text(SourceRating.speedWords[speed - 1]).bold() + Text(" (\(speed) of 4). \(speedText)")
                        let fits = SourceRating.fits(mbps, usable: model.connection.usable, kind: model.connection.kind)
                        let basis = model.connection.measured.map { "a test download measured about \(mbpsText($0))" }
                            ?? "nothing has been measured yet, so a typical figure is assumed"
                        let dataNote = model.connection.kind == .wifi ? "" : " (mobile data is also kept to files worth the data)"
                        Text("Averages \(mbpsText(mbps)); busy scenes can reach about \(mbpsText(mbps * SourceRating.peakFactor)). "
                             + "On \(networkName)\(model.connection.route == .tunnel ? " through your tunnel" : ""), \(basis), "
                             + "which carries files up to about \(mbpsText(model.connection.budget))\(dataNote). "
                             + (fits ? "This file is within that." : "This file is above that, so it may stall."))
                            .font(.footnote).foregroundStyle(.secondary)
                    } else {
                        Text("The bitrate isn\u{2019}t known for this file (the title\u{2019}s length is needed to work it out), so it can\u{2019}t be rated for speed.")
                    }

                    if model.facts.hdr, !model.connection.hdrDisplay {
                        Text("HDR looks washed out on a screen that isn\u{2019}t showing HDR, so this file is ranked a resolution step lower than its label says.")
                            .font(.footnote).foregroundStyle(.secondary)
                    }
                    if model.facts.codec == "AV1" {
                        Text("AV1 needs a lot of work to decode on many devices, so it is only recommended when nothing else is there.")
                            .font(.footnote).foregroundStyle(.secondary)
                    }
                    heading("Player")
                    Text(playerText)
                    Text(segmentsText).font(.footnote).foregroundStyle(.secondary)

                    heading("File")
                    Text(model.release.isEmpty ? model.name : model.release)
                        .font(.footnote).foregroundStyle(.secondary)
                        .textSelection(.enabled)
                    if model.facts.multiLanguage {
                        Text("Several languages: the first sound track may not be English.").font(.footnote).foregroundStyle(.secondary)
                    }
                    if model.capped {
                        Text(model.capMessage ?? "This file is above your password\u{2019}s streaming limit, so it can\u{2019}t be played.")
                            .font(.footnote).foregroundStyle(.red).padding(.top, 8)
                    }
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
                    Text("Play this file").font(.headline).frame(maxWidth: .infinity).padding(.vertical, 6)
                }
                .buttonStyle(.borderedProminent)
                .disabled(model.capped)
                .padding(.horizontal, 20)
                .padding(.vertical, 10)
                .background(.bar)
            }
            .navigationTitle("About this file")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) { Button("Done") { dismiss() } }
            }
        }
    }

    private func heading(_ title: String) -> some View {
        Text(title.uppercased())
            .font(.footnote.weight(.bold))
            .foregroundStyle(.secondary)
            .padding(.top, 18)
    }
}
