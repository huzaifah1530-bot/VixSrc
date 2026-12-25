import Foundation

/// What a Torrentio file's Apple-player session keeps for next time: the segments the phone had already made (the one
/// the viewer was in and what is made ahead of it), with the plan that says where every segment starts. Played again,
/// those segments go to the player at once, before the file has even been looked up; the file is then opened in the
/// background and the session carries on from where the saved segments end.
///
/// Subtitles are not kept (the file's own text tracks come back once the file is open).
struct RemuxSnapshot: Codable, Sendable {
    struct Cut: Codable, Sendable {
        let start: Double
        let end: Double
    }

    /// The file's release name, to pick the same file out of the source list.
    var release: String
    var position: Double
    var duration: Double
    var cuts: [Cut]
    var container: String
    var videoCodec: String
    var width: Int
    var height: Int
    var audioCodec: String?
    var audioLanguage: String?
    var audioChannels: Int
    var audioConverted: Bool
    var fragmentedMP4: Bool
    var soundOnly: Bool
    /// Segment numbers saved (picture and sound), and the ones that also have a sound-only copy (HEVC).
    var segments: [Int]
    var sounds: [Int]
    var hasInit: Bool

    init(plan: RemuxPlan, release: String, position: Double, segments: [Int], sounds: [Int], hasInit: Bool) {
        self.release = release
        self.position = position
        self.duration = plan.duration
        self.cuts = plan.segments.map { Cut(start: $0.start, end: $0.end) }
        self.container = plan.container
        self.videoCodec = plan.videoCodec
        self.width = plan.width
        self.height = plan.height
        self.audioCodec = plan.audioCodec
        self.audioLanguage = plan.audioLanguage
        self.audioChannels = plan.audioChannels
        self.audioConverted = plan.audioConverted
        self.fragmentedMP4 = plan.fragmentedMP4
        self.soundOnly = plan.soundOnly
        self.segments = segments
        self.sounds = sounds
        self.hasInit = hasInit
    }

    func makePlan() -> RemuxPlan {
        var plan = RemuxPlan()
        plan.duration = duration
        plan.segments = cuts.map { RemuxPlan.Segment(start: $0.start, end: $0.end) }
        plan.container = container
        plan.videoCodec = videoCodec
        plan.width = width
        plan.height = height
        plan.audioCodec = audioCodec
        plan.audioLanguage = audioLanguage
        plan.audioChannels = audioChannels
        plan.audioConverted = audioConverted
        plan.fragmentedMP4 = fragmentedMP4
        plan.soundOnly = soundOnly
        return plan
    }
}

enum RemuxResumeCache {
    static let kind = "remux"
    /// Writes happen off the main thread, one at a time.
    private static let queue = DispatchQueue(label: "vela.resume.remux", qos: .utility)
    /// Saved per episode: a minute or two of picture (the segment being watched and what was made after it).
    private static let maxBytes = 70 * 1024 * 1024
    private static let maxSegments = 24

    struct Restored {
        let snapshot: RemuxSnapshot
        let plan: RemuxPlan
        let segments: [Int: Data]
        let sounds: [Int: Data]
        let initData: Data?
    }

    /// The index of the segment that holds `seconds`.
    static func segment(at seconds: Double, in plan: RemuxPlan) -> Int {
        plan.segments.lastIndex { $0.start <= seconds } ?? 0
    }

    // MARK: Saving

    /// Keeps the segments from the one holding `position` on. Does nothing when that segment isn't there (it was
    /// already dropped to make room), since a copy that can't start where the viewer is would be no use.
    static func save(key: String, release: String, plan: RemuxPlan, position: Double, ready: [Int: Data], sound: [Int: Data],
                     initData: Data?) {
        guard ResumeCacheSetting.enabled, !plan.segments.isEmpty else { return }
        if plan.duration > 0, position >= plan.duration * 0.95 {
            ResumeCacheStore.shared.remove(key: key)
            return
        }
        let first = segment(at: position, in: plan)
        guard ready[first] != nil else { return }
        var chosen: [Int] = []
        var total = 0
        for number in ready.keys.sorted() where number >= first && number < first + maxSegments {
            guard let data = ready[number] else { continue }
            if total + data.count > maxBytes { break }
            chosen.append(number)
            total += data.count
        }
        // The saved run has to be unbroken from the viewer's segment.
        var run: [Int] = []
        var expected = first
        for number in chosen {
            guard number == expected else { break }
            run.append(number)
            expected += 1
        }
        guard !run.isEmpty else { return }
        let sounds = plan.hasSoundStream ? run.filter { sound[$0] != nil } : []
        let hasInit = plan.fragmentedMP4 && initData != nil
        if plan.fragmentedMP4, !hasInit { return }
        if plan.hasSoundStream, !sounds.contains(first) { return }
        let snapshot = RemuxSnapshot(plan: plan, release: release, position: position, segments: run, sounds: sounds, hasInit: hasInit)

        queue.async {
            let store = ResumeCacheStore.shared
            let entry = store.open(key: key, kind: kind, position: position)
            let folder = store.folder(entry)
            let manager = FileManager.default
            if let old = try? manager.contentsOfDirectory(at: folder, includingPropertiesForKeys: nil) {
                for file in old { try? manager.removeItem(at: file) }
            }
            do {
                for number in run { try (ready[number] ?? Data()).write(to: folder.appendingPathComponent("s\(number).bin")) }
                for number in sounds { try (sound[number] ?? Data()).write(to: folder.appendingPathComponent("a\(number).bin")) }
                if hasInit, let initData { try initData.write(to: folder.appendingPathComponent("init.bin")) }
                try JSONEncoder().encode(snapshot).write(to: folder.appendingPathComponent("remux.json"), options: .atomic)
            } catch {
                RemuxLog.shared.add("resume cache: couldn’t save the file’s segments (\(error.localizedDescription))")
                store.remove(key: key)
                return
            }
            var saved = entry
            saved.position = position
            saved.lastUsed = Date()
            saved.bytes = ResumeCacheStore.size(of: folder)
            store.update(saved)
            store.trimToSize(keeping: key)
            RemuxLog.shared.add(String(format: "resume cache: kept %ld segments (%.1f MB) of the file from %.0f s", run.count,
                                       Double(saved.bytes) / 1_048_576, position))
        }
    }

    // MARK: Loading

    /// The saved segments for `key`, when they hold the segment at `position` (and its sound and init part).
    static func load(key: String, position: Double) -> Restored? {
        guard ResumeCacheSetting.enabled, let entry = ResumeCacheStore.shared.entry(for: key), entry.kind == kind else { return nil }
        let folder = ResumeCacheStore.shared.folder(entry)
        guard let data = try? Data(contentsOf: folder.appendingPathComponent("remux.json")),
              let snapshot = try? JSONDecoder().decode(RemuxSnapshot.self, from: data) else { return nil }
        let plan = snapshot.makePlan()
        guard !plan.segments.isEmpty else { return nil }
        let first = segment(at: position, in: plan)
        guard snapshot.segments.contains(first) else { return nil }
        var segments: [Int: Data] = [:]
        for number in snapshot.segments {
            if let bytes = try? Data(contentsOf: folder.appendingPathComponent("s\(number).bin")) { segments[number] = bytes }
        }
        guard segments[first] != nil else { return nil }
        var sounds: [Int: Data] = [:]
        for number in snapshot.sounds {
            if let bytes = try? Data(contentsOf: folder.appendingPathComponent("a\(number).bin")) { sounds[number] = bytes }
        }
        if plan.hasSoundStream, sounds[first] == nil { return nil }
        var initData: Data?
        if snapshot.hasInit { initData = try? Data(contentsOf: folder.appendingPathComponent("init.bin")) }
        if plan.fragmentedMP4, initData == nil { return nil }
        return Restored(snapshot: snapshot, plan: plan, segments: segments, sounds: sounds, initData: initData)
    }
}
