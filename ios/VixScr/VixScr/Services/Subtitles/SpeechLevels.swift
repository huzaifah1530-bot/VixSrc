import Foundation

/// The voice band of a sound (200–3400 Hz): FFmpeg's `highpass=f=200,lowpass=f=3400` (two-pole Butterworth
/// filters), which is what the desktop app hears through. Rumble and hiss would otherwise count as talking.
struct VoiceBand {
    private struct Biquad {
        var b0 = 0.0, b1 = 0.0, b2 = 0.0, a1 = 0.0, a2 = 0.0
        var x1 = 0.0, x2 = 0.0, y1 = 0.0, y2 = 0.0

        init(highPass: Bool, frequency: Double, rate: Double) {
            let w0 = 2 * Double.pi * frequency / rate
            let alpha = sin(w0) / (2 * 0.707)
            let c = cos(w0)
            let a0 = 1 + alpha
            if highPass {
                b0 = (1 + c) / 2 / a0; b1 = -(1 + c) / a0; b2 = b0
            } else {
                b0 = (1 - c) / 2 / a0; b1 = (1 - c) / a0; b2 = b0
            }
            a1 = -2 * c / a0
            a2 = (1 - alpha) / a0
        }

        mutating func step(_ x: Double) -> Double {
            let y = b0 * x + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2
            x2 = x1; x1 = x
            y2 = y1; y1 = y
            return y
        }
    }

    let rate: Double
    private var high: Biquad
    private var low: Biquad

    init(rate: Double) {
        self.rate = rate
        high = Biquad(highPass: true, frequency: 200, rate: rate)
        low = Biquad(highPass: false, frequency: min(3400, rate * 0.45), rate: rate)
    }

    mutating func filter(_ samples: [Float]) -> [Float] {
        samples.map { Float(low.step(high.step(Double($0)))) }
    }
}

/// How loud the playing file is every 10 ms, for the stretches caption timing listens to (`SubtitleSync`).
/// Levels are in dB of the mean square on the 16-bit scale, +1 (`SubtitleAligner.frameLevels`), keyed by
/// time, so sound decoded in any order, or twice, lands in the same place.
final class SpeechLevels {
    /// One second of levels each; NaN where nothing has been heard.
    private var seconds: [Int: [Float]] = [:]
    /// Sound handed over in pieces carries its filter over when the next piece follows on.
    private var band: VoiceBand?
    private var expectedNext: Double?
    /// Only these stretches (start, end) are kept; the rest is thrown away as it arrives.
    var wanted: [(Double, Double)] = []

    private func isWanted(_ t: Double) -> Bool { wanted.contains { t >= $0.0 - 1 && t < $0.1 + 1 } }

    /// The level at time `t` (seconds).
    func add(level: Float, at t: Double) {
        guard t >= 0, isWanted(t) else { return }
        let index = Int((t * 100).rounded())
        let second = index / 100
        var slots = seconds[second] ?? [Float](repeating: .nan, count: 100)
        slots[index % 100] = level
        seconds[second] = slots
    }

    /// Mono sound (samples from -1 to 1) that starts at `start`. Not yet cut to the voice band.
    func add(samples: [Float], rate: Double, start: Double) {
        guard rate > 0, !samples.isEmpty else { return }
        let end = start + Double(samples.count) / rate
        guard wanted.contains(where: { start < $0.1 + 1 && end > $0.0 - 1 }) else {
            expectedNext = nil
            return
        }
        // A piece that doesn't follow on from the last one starts the filter afresh.
        if band?.rate != rate || expectedNext.map({ abs($0 - start) > 0.05 }) ?? true { band = VoiceBand(rate: rate) }
        let filtered = band!.filter(samples)
        expectedNext = end
        let levels = SubtitleAligner.frameLevels(filtered, sampleRate: rate)
        let frame = Double(Int((rate / 100 + 0.5).rounded(.down))) / rate
        for (i, level) in levels.enumerated() { add(level: level, at: start + Double(i) * frame) }
    }

    /// The share of 10 ms slots heard in [from, to).
    func coverage(from: Double, to: Double) -> Double {
        let first = Int((from * 100).rounded()), last = Int((to * 100).rounded())
        guard last > first else { return 0 }
        var heard = 0
        for index in first..<last where index >= 0 {
            if let level = seconds[index / 100]?[index % 100], !level.isNaN { heard += 1 }
        }
        return Double(heard) / Double(last - first)
    }

    /// Levels every 10 ms over [from, from + length), gaps filled from the nearest level before; nil when less
    /// than `minimumCoverage` of it was heard.
    func levels(from: Double, length: Double, minimumCoverage: Double = 0.97) -> [Float]? {
        guard coverage(from: from, to: from + length) >= minimumCoverage else { return nil }
        let first = Int((from * 100).rounded()), count = Int((length * 100).rounded())
        var out = [Float](repeating: 0, count: count)
        var last: Float?
        for i in 0..<count {
            let index = first + i
            let level = index >= 0 ? seconds[index / 100]?[index % 100] : nil
            if let level, !level.isNaN { last = level }
            out[i] = last ?? .nan
        }
        // A gap at the very start takes the first level heard.
        if let firstHeard = out.first(where: { !$0.isNaN }) {
            for i in out.indices where out[i].isNaN { out[i] = firstHeard }
        }
        return out
    }

    /// Drops what was kept for stretches no longer wanted.
    func prune() {
        for second in seconds.keys where !isWanted(Double(second)) && !isWanted(Double(second + 1)) { seconds[second] = nil }
    }
}
