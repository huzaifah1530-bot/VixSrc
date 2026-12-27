import SwiftUI

// MARK: - Choices

/// A titled group of choices for a picker.
struct ChoiceSection<Value: Hashable>: Identifiable {
    let title: String
    let footer: String?
    let options: [Value]
    var id: String { title }
}

@MainActor
enum TitleChoices {
    /// Caption choices: what the playing video has, then common languages,
    /// then on-device generated captions.
    static func captions(for context: TitleContext) -> [ChoiceSection<CaptionChoice>] {
        let manager = context.playerManager
        var inVideo: [CaptionChoice] = []
        for option in manager.subtitleOptions {
            let code = MediaLanguage.code(of: option) ?? "und"
            let choice = CaptionChoice.language(code: code, label: option.displayName)
            if !inVideo.contains(choice) { inVideo.append(choice) }
        }
        for track in manager.externalSubtitles {
            let code = MediaLanguage.code(fromLabel: track.label) ?? "und"
            let choice = CaptionChoice.language(code: code, label: track.label)
            if !inVideo.contains(choice) { inVideo.append(choice) }
        }
        let inVideoCodes = Set(inVideo.compactMap { choice -> String? in
            if case .language(let code, _) = choice { return code }
            return nil
        })
        let languages = MediaLanguage.common
            .filter { !inVideoCodes.contains($0) }
            .map { CaptionChoice.language(code: $0, label: nil) }
        var generated: [CaptionChoice] = []
        if manager.canGenerateCaptions {
            generated.append(.generated(locale: "en-US"))
            if context.kind == .anime {
                generated.append(.generated(locale: "ja-JP"))
                generated.append(.generated(locale: "ja-JP->en"))
            }
        }

        var sections = [ChoiceSection(title: "", footer: nil, options: [CaptionChoice.off])]
        if !inVideo.isEmpty {
            sections.append(ChoiceSection(title: "In This Video", footer: "The exact track is used when an episode has it; otherwise any track in its language.", options: inVideo))
        }
        sections.append(ChoiceSection(title: inVideo.isEmpty ? "Languages" : "Other Languages",
                                      footer: "Used whenever an episode has captions in that language.", options: languages))
        if !generated.isEmpty {
            sections.append(ChoiceSection(title: "Auto-generated", footer: "Made on this iPhone from the video’s sound.", options: generated))
        }
        return sections
    }

    /// Audio choices: Sub / Dub for anime, track languages for the rest.
    static func audio(for context: TitleContext) -> [ChoiceSection<AudioChoice>] {
        if context.kind == .anime {
            return [ChoiceSection(title: "", footer: "Used when an episode has it; otherwise Vela plays what’s available.",
                                  options: [.animeTrack("Sub"), .animeTrack("Dub")])]
        }
        var inVideo: [AudioChoice] = []
        for option in context.playerManager.audioOptions {
            let code = MediaLanguage.code(of: option) ?? "und"
            let choice = AudioChoice.language(code: code, label: option.displayName)
            if !inVideo.contains(choice) { inVideo.append(choice) }
        }
        let codes = Set(inVideo.compactMap { choice -> String? in
            if case .language(let code, _) = choice { return code }
            return nil
        })
        let languages = MediaLanguage.common.filter { !codes.contains($0) }.map { AudioChoice.language(code: $0, label: nil) }
        var sections: [ChoiceSection<AudioChoice>] = []
        if !inVideo.isEmpty {
            sections.append(ChoiceSection(title: "In This Video", footer: nil, options: inVideo))
        }
        sections.append(ChoiceSection(title: inVideo.isEmpty ? "Languages" : "Other Languages",
                                      footer: "Applies when a server offers more than one audio track.", options: languages))
        return sections
    }
}

/// A list of choices with a checkmark, for Form pages.
struct ChoiceList<Value: Hashable>: View {
    let sections: [ChoiceSection<Value>]
    @Binding var selection: Value
    let title: (Value) -> String
    var onPick: () -> Void = {}

    var body: some View {
        ForEach(sections) { section in
            Section {
                ForEach(section.options, id: \.self) { option in
                    Button {
                        selection = option
                        onPick()
                    } label: {
                        HStack {
                            Text(title(option)).foregroundStyle(.primary)
                            Spacer()
                            if option == selection {
                                Image(systemName: "checkmark").font(.body.weight(.semibold)).foregroundStyle(VixTheme.primaryText)
                            }
                        }
                        .contentShape(Rectangle())
                    }
                    .accessibilityAddTraits(option == selection ? .isSelected : [])
                }
            } header: {
                if !section.title.isEmpty { Text(section.title) }
            } footer: {
                if let footer = section.footer { Text(footer) }
            }
        }
    }
}

// MARK: - Caption timing

/// Moves captions earlier or later in tenth-second steps.
struct CaptionOffsetControl: View {
    @Binding var offset: Double
    @State private var text = ""
    @FocusState private var typing: Bool

    var body: some View {
        VStack(spacing: 14) {
            Text(CaptionTiming.describe(offset))
                .font(.title2.weight(.semibold).monospacedDigit())
                .contentTransition(.numericText())
                .animation(.snappy, value: offset)
                .frame(maxWidth: .infinity)
                .accessibilityHidden(true)

            // Any number of seconds: negative shows captions earlier, positive later.
            HStack(spacing: 8) {
                TextField("0", text: $text)
                    .keyboardType(.numbersAndPunctuation)
                    .multilineTextAlignment(.center)
                    .font(.body.monospacedDigit())
                    .focused($typing)
                    .frame(width: 96, height: 44)
                    .background(Color.white.opacity(0.1), in: RoundedRectangle(cornerRadius: VixTheme.Radius.small, style: .continuous))
                    .onSubmit(commitText)
                    .accessibilityLabel("Caption timing in seconds")
                Text("seconds").font(.subheadline).foregroundStyle(VixTheme.secondaryText)
            }
            .onAppear { text = Self.format(offset) }
            .onChange(of: offset) { _, value in if !typing { text = Self.format(value) } }
            .onChange(of: typing) { _, isTyping in if !isTyping { commitText() } }

            HStack(spacing: 8) {
                step("−1s", by: -1)
                step("−0.1s", by: -0.1)
                step("+0.1s", by: 0.1)
                step("+1s", by: 1)
            }

            Slider(value: Binding(get: { offset }, set: { offset = (($0 * 10).rounded()) / 10 }),
                   in: -10...10) {
                Text("Caption timing")
            } minimumValueLabel: {
                Text("Earlier").font(.caption2)
            } maximumValueLabel: {
                Text("Later").font(.caption2)
            }
            .accessibilityValue(CaptionTiming.describe(offset))

            Text("Negative shows captions earlier, positive later.")
                .font(.caption)
                .foregroundStyle(VixTheme.secondaryText)
                .frame(maxWidth: .infinity)

            if offset != 0 {
                Button("Reset to In Sync") { offset = 0 }
                    .font(.subheadline.weight(.semibold))
                    .tint(.white)
            }
        }
        .padding(.vertical, 6)
    }

    private static func format(_ value: Double) -> String {
        value == value.rounded() ? String(format: "%.0f", value) : String(format: "%.1f", value)
    }

    /// Takes what was typed ("2.5", "-3", "1,5"); anything else goes back to the current value.
    private func commitText() {
        let cleaned = text.replacingOccurrences(of: ",", with: ".").replacingOccurrences(of: "−", with: "-")
            .trimmingCharacters(in: .whitespaces)
        if let typed = Double(cleaned), typed.isFinite {
            offset = min(max((typed * 10).rounded() / 10, CaptionTiming.range.lowerBound), CaptionTiming.range.upperBound)
        }
        text = Self.format(offset)
    }

    private func step(_ title: String, by amount: Double) -> some View {
        Button {
            let next = ((offset + amount) * 10).rounded() / 10
            offset = min(max(next, CaptionTiming.range.lowerBound), CaptionTiming.range.upperBound)
            UISelectionFeedbackGenerator().selectionChanged()
        } label: {
            Text(title)
                .font(.subheadline.weight(.semibold).monospacedDigit())
                .frame(maxWidth: .infinity, minHeight: 44)
                .background(Color.white.opacity(0.1), in: RoundedRectangle(cornerRadius: VixTheme.Radius.small, style: .continuous))
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("\(amount < 0 ? "Earlier" : "Later") by \(abs(amount) == 1 ? "1 second" : "\(Self.format(abs(amount))) seconds")")
    }
}

// MARK: - Confidence

/// "How sure must Vela be?" from Loose to Strict, for segment matching.
struct MatchConfidenceControl: View {
    @Binding var value: Double
    /// Called when the finger lifts, for saving once instead of per step.
    var onEditingEnded: () -> Void = {}

    private var label: String {
        switch value {
        case ..<0.25: "Loose"
        case ..<0.45: "Relaxed"
        case ..<0.6: "Balanced"
        case ..<0.8: "Careful"
        default: "Strict"
        }
    }

    private var detail: String {
        switch value {
        case ..<0.45: "Finds re-cut versions, but may skip something that only looks or sounds alike."
        case ..<0.6: "Finds the same footage or music in every episode."
        default: "Only near-identical footage or sound. Use this if Vela skips the wrong thing."
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack {
                Text("Match Confidence").font(.subheadline.weight(.semibold))
                Spacer()
                Text(label).font(.subheadline).foregroundStyle(VixTheme.secondaryText)
            }
            Slider(value: $value, in: 0...1) {
                Text("Match confidence")
            } minimumValueLabel: {
                Text("Loose").font(.caption2)
            } maximumValueLabel: {
                Text("Strict").font(.caption2)
            } onEditingChanged: { editing in
                if !editing { onEditingEnded() }
            }
            .accessibilityValue(label)
            Text(detail).font(.caption).foregroundStyle(.secondary)
        }
    }
}

/// How closely a caption track's name must fit, for default captions.
struct CaptionConfidenceControl: View {
    @Binding var value: Double

    private var label: String {
        switch value {
        case ..<0.3: "Loose"
        case ..<0.8: "Balanced"
        default: "Strict"
        }
    }

    private var detail: String {
        switch value {
        case ..<0.3: "Takes any track in the language, including forced or signs-only tracks."
        case ..<0.8: "Skips forced and signs-only tracks, and prefers names like the one you picked."
        default: "Only the track you picked. Captions stay off in episodes that don’t have it."
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack {
                Text("Match Strictness").font(.subheadline.weight(.semibold))
                Spacer()
                Text(label).font(.subheadline).foregroundStyle(VixTheme.secondaryText)
            }
            Slider(value: $value, in: 0...1, step: 0.05) {
                Text("Caption match strictness")
            } minimumValueLabel: {
                Text("Any").font(.caption2)
            } maximumValueLabel: {
                Text("Exact").font(.caption2)
            }
            .accessibilityValue(label)
            Text(detail).font(.caption).foregroundStyle(VixTheme.secondaryText)
        }
        .padding(.vertical, 4)
    }
}

// MARK: - Entry card

/// The row under a player that opens the title's settings page. Replaces the
/// old Intro start / end boxes.
struct TitleSettingsCard: View {
    let item: MediaItem
    let makeContext: () -> TitleContext?

    private var kind: TitleKind { TitleKind(item: item) }

    var body: some View {
        NavigationLink {
            if let context = makeContext() {
                TitleSettingsView(context: context)
            } else {
                ContentUnavailableView(kind.settingsTitle, systemImage: "exclamationmark.triangle",
                                       description: Text("Open the title again to change its settings."))
            }
        } label: {
            HStack(spacing: 14) {
                Image(systemName: "slider.horizontal.3")
                    .font(.body.weight(.semibold))
                    .foregroundStyle(.white)
                    .frame(width: 36, height: 36)
                    .background(Color.white.opacity(0.12), in: RoundedRectangle(cornerRadius: VixTheme.Radius.small, style: .continuous))
                    .accessibilityHidden(true)
                Text(kind.settingsTitle)
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(VixTheme.primaryText)
                Spacer(minLength: 8)
                Image(systemName: "chevron.right")
                    .font(.footnote.weight(.semibold))
                    .foregroundStyle(VixTheme.tertiaryText)
                    .accessibilityHidden(true)
            }
            .padding(14)
            .background(VixTheme.surface, in: RoundedRectangle(cornerRadius: VixTheme.Radius.medium, style: .continuous))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityHint("Opens settings for \(kind.scopePhrase)")
    }
}

/// "1:32" / "1:02:03".
func clockString(_ seconds: Double) -> String {
    guard seconds.isFinite else { return "--:--" }
    let s = max(0, Int(seconds.rounded(.down)))
    return s >= 3600 ? String(format: "%d:%02d:%02d", s / 3600, (s % 3600) / 60, s % 60)
                     : String(format: "%d:%02d", s / 60, s % 60)
}

/// "1:32.4", for marking segment edges.
func preciseClockString(_ seconds: Double) -> String {
    guard seconds.isFinite else { return "--:--" }
    let tenths = Int((max(0, seconds) * 10).rounded())
    let whole = tenths / 10
    let base = whole >= 3600 ? String(format: "%d:%02d:%02d", whole / 3600, (whole % 3600) / 60, whole % 60)
                             : String(format: "%d:%02d", whole / 60, whole % 60)
    return "\(base).\(tenths % 10)"
}

/// "1m 32s", "45s", "2m".
func durationString(_ seconds: Double) -> String {
    let s = max(0, Int(seconds.rounded()))
    if s < 60 { return "\(s)s" }
    return s % 60 == 0 ? "\(s / 60)m" : "\(s / 60)m \(s % 60)s"
}
