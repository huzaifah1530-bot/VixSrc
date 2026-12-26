import Foundation

/// Lines a subtitle file up with the playing file, so a subtitle made for another release of the video shows
/// its lines when they're spoken. The same method as the desktop app's (desktop/src/main/subtitles/align.ts),
/// checked against it by ios/ParityTests.
///
/// Two things go wrong with such a file (Torrentio files with SubDL or OpenSubtitles tracks):
///   - a constant offset: the other release has a different opening (logos, a recap), so every line is the
///     same few seconds early or late;
///   - drift: the other release ran at another speed. A subtitle timed to a 24 fps copy, played over a
///     23.976 fps one, falls 3.6 s behind per hour; one timed to a 25 fps (PAL) copy, 2.6 s per minute.
///
/// Both are one mapping from the video's time v to the subtitle's time s: s = scale · v + offset. `scale` is
/// one of the few speed changes releases actually have (`ratios`); `offset` is found by sliding the subtitle's
/// lines over a reference that says when people talk in the playing file (speech in its sound, or the lines of
/// its own subtitle track). The scale and offset that line up best over a few stretches of the file win.
///
/// Plain arithmetic only (no UIKit, AVFoundation or libav), so the parity tests run it on a Mac.
enum SubtitleAligner {
    /// Bins per second of the activity signals (20 ms each).
    static let rate = 50

    struct Span: Sendable, Equatable {
        var start: Double
        var end: Double
    }

    /// When people talk in one stretch of the playing file, `rate` values a second from `start`.
    struct Window: Sendable {
        enum Kind: String, Sendable { case speech, subtitles }
        let start: Double
        let values: [Float]
        let kind: Kind
    }

    struct Ratio: Sendable {
        /// s = scale · v: the subtitle's seconds per second of the playing video.
        let scale: Double
        let label: String
        /// Frame rates of the playing video this speed change happens on (any, when nil).
        let on: [Double]?
    }

    private static let film = 24000.0 / 1001
    private static let tv = 30000.0 / 1001
    /// Speed changes between releases: NTSC's 1.001 (24 ↔ 23.976, 30 ↔ 29.97) and PAL's 25 fps.
    static let ratios: [Ratio] = [
        Ratio(scale: 1, label: "same speed", on: nil),
        Ratio(scale: 1000.0 / 1001, label: "made for 24 fps, video is 23.976", on: [film, tv, 2 * tv]),
        Ratio(scale: 1001.0 / 1000, label: "made for 23.976 fps, video is 24", on: [24, 30, 60]),
        Ratio(scale: film / 25, label: "made for 25 fps, video is 23.976", on: [film]),
        Ratio(scale: 25 / film, label: "made for 23.976 fps, video is 25", on: [25]),
        Ratio(scale: 24.0 / 25, label: "made for 25 fps, video is 24", on: [24]),
        Ratio(scale: 25.0 / 24, label: "made for 24 fps, video is 25", on: [25])
    ]

    struct Alignment: Sendable, Equatable {
        let scale: Double
        let offset: Double
        let label: String
        /// How far the best match stands above the other offsets (robust z-score).
        let confidence: Double
        /// Best match over the runner-up more than 2 s away (1 = a tie).
        let margin: Double
        /// The best offset each window with enough lines has on its own at the chosen scale.
        let windowOffsets: [Double]
        /// Where those windows start, in the same order.
        let windowStarts: [Double]
        /// Windows whose own best offset is within `agreeSeconds` of the joint one.
        let agree: Int

        /// Video time of a subtitle time.
        func videoTime(_ s: Double) -> Double { (s - offset) / scale }

        /// Whether it can be used. Above all, separate windows (minutes apart) must agree on it on their own:
        /// a subtitle for something else matches each window somewhere, but at a different place each time. So
        /// two windows must agree, three once four or more have been heard, and never fewer than 30 % of them:
        /// minutes of music or silence that match nothing don't count against it.
        var isAcceptable: Bool {
            confidence >= SubtitleAligner.minConfidence && margin >= SubtitleAligner.minMargin
                && agree >= SubtitleAligner.agreementNeeded(windowOffsets.count)
        }
    }

    /// Windows that must agree on an alignment for it to be used, out of `voting`.
    static func agreementNeeded(_ voting: Int) -> Int {
        max(voting >= 4 ? 3 : 2, Int((Double(voting) * 0.3).rounded(.up)))
    }

    /// One timing for part of the file. Usually there's one for all of it; a subtitle made for a different cut
    /// (a scene added or removed) needs another from the cut on.
    struct Anchor: Sendable, Equatable {
        let scale: Double
        let offset: Double
        let label: String
        /// Starts of the windows that agree with it: it applies to the lines nearest them.
        let windows: [Double]
        /// Another part of the file (the subtitle was made for a different cut).
        let local: Bool

        func videoTime(_ s: Double) -> Double { (s - offset) / scale }
    }

    /// Most timings one subtitle is split into.
    private static let maxParts = 3

    /// The timings for a subtitle, from every window heard. Windows are grouped by the timing they agree on
    /// (they needn't be side by side): the largest group gives the timing for the whole file, with its speed;
    /// three or more windows left over that agree among themselves (a subtitle made for a different cut) give
    /// another, at the same speed, up to `maxParts`. Each group is lined up again on its own windows and has to
    /// pass on its own. Two minutes side by side see the same stretch of the subtitle, so a subtitle for
    /// something else fits both now and then (5 of 600 made-up ones): two are enough for the first timing (it's
    /// replaced as soon as minutes elsewhere agree on another), but another part needs three. `global` is the
    /// first alignment over everything, for the log. Same as anchorsFor in the desktop app's align.ts.
    static func anchors(_ windows: [Window], cues: [Span], maxShift: Double, ratios: [Ratio] = ratios,
                        videoFps: Double? = nil) -> (global: Alignment?, anchors: [Anchor]) {
        var anchors: [Anchor] = []
        var global: Alignment?
        var remaining = windows
        var ratios = ratios
        for round in 0..<maxParts where remaining.count >= 2 {
            guard let a = align(remaining, cues: cues, maxShift: maxShift, ratios: ratios, videoFps: videoFps) else { break }
            if round == 0 { global = a }
            let members = zip(a.windowStarts, a.windowOffsets).filter { abs($0.1 - a.offset) < agreeSeconds }.map(\.0)
            guard members.count >= 2 else { break }
            let group = remaining.filter { members.contains($0.start) }
            let ratio = Ratio(scale: a.scale, label: a.label, on: nil)
            guard let fit = align(group, cues: cues, maxShift: maxShift, ratios: [ratio], videoFps: videoFps),
                  fit.isAcceptable, fit.agree >= 2, members.count >= 3 || round == 0 else { break }
            anchors.append(Anchor(scale: fit.scale, offset: fit.offset, label: fit.label, windows: members, local: round > 0))
            // Later parts run at the same speed: a cut moves lines, it doesn't change their speed.
            ratios = [Ratio(scale: fit.scale, label: fit.label, on: nil)]
            // Windows with too few lines to vote can't start a part of their own either.
            let voting = Set(a.windowStarts)
            remaining = remaining.filter { voting.contains($0.start) && !members.contains($0.start) }
        }
        return (global, anchors)
    }

    /// The timing for the line at subtitle time `s`: the one whose windows are nearest the line (each judged
    /// where it would put the line). `length` is the windows' length in seconds.
    static func anchor(for s: Double, in anchors: [Anchor], length: Double) -> Anchor? {
        var best: Anchor?, bestDistance = Double.infinity
        for a in anchors {
            let v = a.videoTime(s)
            var distance = Double.infinity
            for w in a.windows { distance = min(distance, v < w ? w - v : v > w + length ? v - w - length : 0) }
            // Ties go to the earlier one (the whole file's timing is first).
            if distance < bestDistance { best = a; bestDistance = distance }
        }
        return best
    }

    static let minConfidence = 5.0
    static let minMargin = 1.1
    static let agreeSeconds = 0.5
    /// A speed other than 1 must score this much better than the best at speed 1.
    private static let speedPrior = 0.97
    /// Lines a window needs (at the match found) to have a say in whether windows agree.
    private static let minVotingLines = 4
    /// Bins either side of the coarse match searched by `refine` (0.6 s).
    private static let refineBins = 30
    /// Rising-edge spread: line starts count within ±100 ms of a rise in the reference.
    private static let edgeBins = 5

    // MARK: Speech in the sound

    /// The level of every 10 ms of mono PCM (samples from -1 to 1), in dB of its mean square on the 16-bit
    /// scale (+1, so silence is 0). The sound should already be the voice band (`BandPass`).
    static func frameLevels(_ samples: [Float], sampleRate: Double) -> [Float] {
        let frame = jsRound(sampleRate / 100)
        guard frame > 0 else { return [] }
        let count = samples.count / frame
        var level = [Float](repeating: 0, count: count)
        for f in 0..<count {
            var sum = 0.0
            for i in (f * frame)..<(f * frame + frame) {
                let v = Double(samples[i]) * 32768
                sum += v * v
            }
            level[f] = Float(10 * log10(sum / Double(frame) + 1))
        }
        return level
    }

    /// How much talking there is in each 20 ms bin, from levels measured every 10 ms. Talking makes the level
    /// rise and fall with every syllable, 3–6 times a second; music, rain and engines hold a level. So what's
    /// measured is how far the level swings around its own average over the surrounding second.
    static func activity(levels: [Float]) -> [Float] {
        let base = average(levels, 50) // ±0.5 s
        let swing = average(levels.indices.map { Float(abs(levels[$0] - base[$0])) }, 25) // ±0.25 s
        return (0..<(levels.count / 2)).map { (swing[2 * $0] + swing[2 * $0 + 1]) / 2 }
    }

    /// `activity` of PCM (samples from -1 to 1).
    static func speechActivity(_ samples: [Float], sampleRate: Double) -> [Float] {
        activity(levels: frameLevels(samples, sampleRate: sampleRate))
    }

    /// Centred moving average over `n` values either side.
    private static func average(_ x: [Float], _ n: Int) -> [Float] {
        var sums = [Double](repeating: 0, count: x.count + 1)
        for i in x.indices { sums[i + 1] = sums[i] + Double(x[i]) }
        return x.indices.map { i in
            let a = max(0, i - n), b = min(x.count, i + n + 1)
            return Float((sums[b] - sums[a]) / Double(b - a))
        }
    }

    /// A window of subtitle lines (the file's own track) as activity, 1 inside a line.
    static func lineActivity(_ spans: [Span], start: Double, seconds: Double) -> [Float] {
        var out = [Float](repeating: 0, count: max(0, jsRound(seconds * Double(rate))))
        for s in spans {
            let a = max(0, jsRound((s.start - start) * Double(rate)))
            let b = min(out.count, jsRound((s.end - start) * Double(rate)))
            if a < b { for i in a..<b { out[i] = 1 } }
        }
        return out
    }

    // MARK: Alignment

    private struct Prepared {
        let window: Window
        let n: Int
        let size: Int
        let re: [Double]
        let im: [Double]
    }

    /// The speed changes that can happen on a video at `fps` (25 → 23.976 on a 23.976 fps file, 25 → 24 on a
    /// 24 fps one). Their neighbours differ by 0.1 %, too little to tell apart from a few minutes of a short
    /// file. Every one when the frame rate is unknown or unusual.
    static func possibleRatios(_ ratios: [Ratio], fps: Double?) -> [Ratio] {
        guard let fps, fps > 0 else { return ratios }
        let fitting = ratios.filter { r in r.on.map { $0.contains { abs($0 / fps - 1) < 0.0003 } } ?? true }
        return fitting.count > 1 ? fitting : ratios
    }

    /// The scale and offset that best line `cues` (subtitle times) up with the windows, or nil when there's
    /// nothing to compare. Whether it's good enough to use is `isAcceptable`'s call. Takes a few hundred
    /// milliseconds: call it off the main thread.
    static func align(_ windows: [Window], cues: [Span], maxShift: Double, ratios: [Ratio] = ratios,
                      videoFps: Double? = nil) -> Alignment? {
        let lags = jsRound(maxShift * Double(rate))
        let usable = windows.compactMap { w in standardize(w.values).map { (w, $0) } }
        guard !usable.isEmpty, cues.count >= 5 else { return nil }
        let sorted = cues.sorted { $0.start < $1.start }
        // Each window's reference spectrum is the same for every scale.
        let prepared = usable.map { w, r -> Prepared in
            let size = nextPow2(r.count + 2 * lags + 1)
            var re = [Double](repeating: 0, count: size), im = [Double](repeating: 0, count: size)
            for i in r.indices { re[i] = r[i] }
            fft(&re, &im, inverse: false)
            return Prepared(window: w, n: r.count, size: size, re: re, im: im)
        }
        var best: (ratio: Ratio, total: [Double], perWindow: [[Double]], peak: Int, score: Double)?
        for ratio in possibleRatios(ratios, fps: videoFps) {
            var total = [Double](repeating: 0, count: 2 * lags + 1)
            let perWindow = prepared.map { p -> [Double] in
                let corr = correlate(p, sorted, scale: ratio.scale, lags: lags)
                for j in total.indices { total[j] += corr[j] }
                return corr
            }
            let peak = argmax(total)
            // Another speed has to beat "same speed" clearly to be believed.
            let score = total[peak] * (ratio.scale == 1 ? 1 : speedPrior)
            if best == nil || score > best!.score { best = (ratio, total, perWindow, peak, score) }
        }
        guard let best else { return nil }
        let quality = peakQuality(best.total, peak: best.peak)
        let scale = best.ratio.scale
        // corr[j]: the line at video time v + (j - lags) / rate (in the subtitle's time scaled back) matches the
        // reference at v.
        let offsetOf = { (j: Int) in scale * (Double(j - lags) / Double(rate)) }
        let lag = refine(usable.map(\.0), sorted, scale: scale, coarse: best.peak - lags)
        let offset = scale * (Double(lag) / Double(rate))
        let windowOffsets = best.perWindow.map { (offsetOf(argmax($0)) * 100).rounded() / 100 }
        // Only windows the subtitle has a few lines in can vote: in a quiet minute any offset fits.
        var voting: [(offset: Double, start: Double)] = []
        for (k, p) in prepared.enumerated() {
            let from = p.window.start, to = p.window.start + Double(p.n) / Double(rate)
            var lines = 0
            for c in sorted {
                let v = (c.start - offset) / scale
                if v >= from && v < to { lines += 1 }
            }
            if lines >= minVotingLines { voting.append((windowOffsets[k], p.window.start)) }
        }
        return Alignment(scale: scale, offset: offset, label: best.ratio.label, confidence: quality.confidence,
                         margin: quality.margin, windowOffsets: voting.map(\.offset), windowStarts: voting.map(\.start),
                         agree: voting.filter { abs($0.offset - offset) < agreeSeconds }.count)
    }

    /// The lag (in bins) near `coarse` where line starts best meet the moments talking starts. Matching whole
    /// lines leaves a few tenths of a second of slack, because a line stays up after its words end; starts don't.
    private static func refine(_ windows: [Window], _ cues: [Span], scale: Double, coarse: Int) -> Int {
        let rises = windows.map { w -> [Float] in
            let v = w.values
            var out = [Float](repeating: 0, count: v.count)
            if v.count > edgeBins { for i in edgeBins..<v.count { out[i] = max(0, v[i] - v[i - edgeBins]) } }
            return out
        }
        var bestLag = coarse, bestScore = -Double.infinity
        for lag in (coarse - refineBins)...(coarse + refineBins) {
            var score = 0.0
            for (k, w) in windows.enumerated() {
                let rise = rises[k]
                for c in cues {
                    // The line starting at subtitle time c.start shows at video time c.start / scale - lag / rate.
                    let at = jsRound((c.start / scale - w.start) * Double(rate)) - lag
                    if at < -edgeBins || at >= rise.count + edgeBins { continue }
                    for t in -edgeBins...edgeBins {
                        let i = at + t
                        if i >= 0 && i < rise.count { score += Double(rise[i]) * (1 - Double(abs(t)) / Double(edgeBins + 1)) }
                    }
                }
            }
            // Ties go to the lag closest to the coarse match.
            if score > bestScore + 1e-9 || (abs(score - bestScore) <= 1e-9 && abs(lag - coarse) < abs(bestLag - coarse)) {
                bestScore = score
                bestLag = lag
            }
        }
        return bestLag
    }

    /// corr[j] = Σ ref[n] · line(start + n/rate + (j - lags)/rate), lines mapped to video time by 1/scale.
    private static func correlate(_ p: Prepared, _ cues: [Span], scale: Double, lags: Int) -> [Double] {
        let from = p.window.start - Double(lags) / Double(rate)
        let length = p.n + 2 * lags
        var qr = [Double](repeating: 0, count: p.size), qi = [Double](repeating: 0, count: p.size)
        let to = from + Double(length) / Double(rate)
        for c in cues {
            let a = c.start / scale, b = c.end / scale
            if b < from { continue }
            if a > to { break }
            let i0 = max(0, jsRound((a - from) * Double(rate))), i1 = min(length, jsRound((b - from) * Double(rate)))
            if i0 < i1 { for i in i0..<i1 { qr[i] = 1 } }
        }
        fft(&qr, &qi, inverse: false)
        // conj(R) · Q
        for k in 0..<p.size {
            let ar = p.re[k], ai = -p.im[k], br = qr[k], bi = qi[k]
            qr[k] = ar * br - ai * bi
            qi[k] = ar * bi + ai * br
        }
        fft(&qr, &qi, inverse: true)
        return Array(qr[0..<(2 * lags + 1)])
    }

    /// How clearly `peak` stands out: robust z-score, and its ratio over the best value more than 2 s away.
    private static func peakQuality(_ x: [Double], peak: Int) -> (confidence: Double, margin: Double) {
        let away = 2 * rate
        var rest: [Double] = []
        var second = -Double.infinity
        for j in x.indices where abs(j - peak) > away {
            rest.append(x[j])
            if x[j] > second { second = x[j] }
        }
        guard !rest.isEmpty else { return (0, 1) }
        rest.sort()
        let median = rest[rest.count >> 1]
        var mad = rest.map { abs($0 - median) }.sorted()[rest.count >> 1] * 1.4826
        if mad == 0 { mad = 1e-9 }
        let lift = x[peak] - median
        return (lift / mad, second - median > 0 ? lift / (second - median) : .infinity)
    }

    private static func standardize(_ values: [Float]) -> [Double]? {
        let n = values.count
        guard n >= rate * 10 else { return nil }
        var mean = 0.0
        for v in values { mean += Double(v) }
        mean /= Double(n)
        var variance = 0.0
        for v in values { variance += (Double(v) - mean) * (Double(v) - mean) }
        let sd = (variance / Double(n)).squareRoot()
        guard sd >= 1e-3 else { return nil }
        return values.map { (Double($0) - mean) / sd }
    }

    private static func argmax(_ x: [Double]) -> Int {
        var at = 0
        for i in x.indices where x[i] > x[at] { at = i }
        return at
    }

    /// JavaScript's Math.round (halves round up), so bins land where the desktop app puts them.
    private static func jsRound(_ v: Double) -> Int { Int((v + 0.5).rounded(.down)) }

    private static func nextPow2(_ n: Int) -> Int {
        var size = 2
        while size < n { size <<= 1 }
        return size
    }

    /// In-place radix-2 FFT (the inverse divides by the length).
    private static func fft(_ re: inout [Double], _ im: inout [Double], inverse: Bool) {
        let n = re.count
        var j = 0
        for i in 1..<n {
            var bit = n >> 1
            while j & bit != 0 { j ^= bit; bit >>= 1 }
            j ^= bit
            if i < j { re.swapAt(i, j); im.swapAt(i, j) }
        }
        var len = 2
        while len <= n {
            let angle = (inverse ? 2 : -2) * Double.pi / Double(len)
            let wr = cos(angle), wi = sin(angle)
            let half = len >> 1
            var i = 0
            while i < n {
                var cr = 1.0, ci = 0.0
                for k in 0..<half {
                    let a = i + k, b = a + half
                    let tr = re[b] * cr - im[b] * ci, ti = re[b] * ci + im[b] * cr
                    re[b] = re[a] - tr; im[b] = im[a] - ti
                    re[a] += tr; im[a] += ti
                    let next = cr * wr - ci * wi
                    ci = cr * wi + ci * wr
                    cr = next
                }
                i += len
            }
            len <<= 1
        }
        if inverse { for i in 0..<n { re[i] /= Double(n); im[i] /= Double(n) } }
    }
}
