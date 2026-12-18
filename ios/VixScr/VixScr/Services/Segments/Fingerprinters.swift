import Accelerate
import CoreVideo
import Foundation

/// Black bars in thumbnail pixels.
struct PictureBars: Equatable, Sendable {
    var top = 0
    var bottom = 0
    var left = 0
    var right = 0
    static let none = PictureBars()
}

/// Where the picture is in one stream's frames, learnt over the last dozen
/// seconds. Bars never change within a stream, but a single frame can't
/// tell them apart from a dark scene (which looks like wider bars) or from
/// subtitles burned into a bar (which look like a narrower one). So each
/// side takes a low percentile of recent frames, and opposite sides are
/// made equal using the wider of the two: bars are always symmetric, and a
/// side that subtitles narrowed is the one that's wrong.
/// Same as `PictureArea` in the desktop app (shared/segments.ts).
final class PictureArea: @unchecked Sendable {
    static let width = 64
    static let height = 48
    /// Brightness at or below this is black (limited-range video puts black at 16, full range at 0).
    private static let black: UInt8 = 32
    /// A row or column is part of a bar when this share of it is black (burned-in subtitles break up the rest).
    private static let barShare = 0.92
    /// Bars are never wider than this share of a side; past it, it's a dark scene.
    private static let maxBar = 0.36
    /// Bars thinner than this are encoder edges, not bars.
    private static let minBar = 2
    private static let historyLength = 48

    private let lock = NSLock()
    private var history: [PictureBars] = []

    /// Learns from one thumbnail and returns the bars as they stand now.
    func observe(_ thumb: [UInt8]) -> PictureBars {
        let found = Self.bars(in: thumb)
        lock.lock()
        defer { lock.unlock() }
        if let found {
            history.append(found)
            if history.count > Self.historyLength { history.removeFirst(history.count - Self.historyLength) }
        }
        return currentLocked()
    }

    private func currentLocked() -> PictureBars {
        guard !history.isEmpty else { return .none }
        func side(_ pick: (PictureBars) -> Int) -> Int {
            let values = history.map(pick).sorted()
            let value = values[(values.count - 1) / 4]
            return value < Self.minBar ? 0 : value
        }
        let vertical = max(side(\.top), side(\.bottom))
        let horizontal = max(side(\.left), side(\.right))
        return PictureBars(top: vertical, bottom: vertical, left: horizontal, right: horizontal)
    }

    /// Bars in one frame, counted from each edge inwards. Nil for a frame too dark to tell.
    static func bars(in thumb: [UInt8]) -> PictureBars? {
        let w = width, h = height
        func darkRow(_ y: Int) -> Bool {
            var dark = 0
            for x in 0..<w where thumb[y * w + x] <= black { dark += 1 }
            return Double(dark) >= Double(w) * barShare
        }
        func darkColumn(_ x: Int, _ top: Int, _ bottom: Int) -> Bool {
            var dark = 0
            for y in top..<(h - bottom) where thumb[y * w + x] <= black { dark += 1 }
            return Double(dark) >= Double(h - top - bottom) * barShare
        }
        let maxRows = Int(Double(h) * maxBar), maxColumns = Int(Double(w) * maxBar)
        var bars = PictureBars()
        while bars.top < maxRows, darkRow(bars.top) { bars.top += 1 }
        while bars.bottom < maxRows, darkRow(h - 1 - bars.bottom) { bars.bottom += 1 }
        // A frame that's dark right to the limit is a dark scene: it says nothing about the bars.
        if bars.top >= maxRows, bars.bottom >= maxRows { return nil }
        while bars.left < maxColumns, darkColumn(bars.left, bars.top, bars.bottom) { bars.left += 1 }
        while bars.right < maxColumns, darkColumn(w - 1 - bars.right, bars.top, bars.bottom) { bars.right += 1 }
        if bars.left >= maxColumns, bars.right >= maxColumns { return nil }
        return bars
    }
}

/// Turns a decoded video frame into a `VisualSample`.
///
/// The frame is reduced to a 64 × 48 brightness thumbnail, black bars are
/// found in it (`PictureArea`, one per stream), and the picture inside them
/// (less a small margin for channel logos) is averaged over a 9 × 8 grid.
/// Each cell is compared with its right-hand neighbour: 64 bits that
/// survive re-encoding, resolution changes, small colour shifts and black
/// bars, so the same opening hashes nearly the same in every copy.
/// Same steps as the desktop app (shared/segments.ts).
enum FrameHasher {
    private static let columns = 9
    private static let rows = 8
    /// Sample points per thumbnail pixel side.
    private static let samplesPerPixel = 4

    static func sample(_ buffer: CVPixelBuffer, time: Double, area: PictureArea) -> VisualSample? {
        guard time.isFinite, let thumb = thumbnail(buffer) else { return nil }
        let bars = area.observe(thumb)
        let cropped = hash(cells(thumb, bars: bars))
        let whole = hash(cells(thumb, bars: .none))
        return VisualSample(time: time, hash: cropped.hash, informative: cropped.informative,
                            legacyHash: whole.hash, legacyInformative: whole.informative)
    }

    /// The whole frame's brightness, 64 × 48, each pixel the average of a grid of sample points.
    private static func thumbnail(_ buffer: CVPixelBuffer) -> [UInt8]? {
        CVPixelBufferLockBaseAddress(buffer, .readOnly)
        defer { CVPixelBufferUnlockBaseAddress(buffer, .readOnly) }

        let format = CVPixelBufferGetPixelFormatType(buffer)
        let width: Int, height: Int, rowBytes: Int
        let base: UnsafeRawPointer
        let isBGRA: Bool
        if CVPixelBufferIsPlanar(buffer) {
            guard let plane = CVPixelBufferGetBaseAddressOfPlane(buffer, 0) else { return nil }
            base = UnsafeRawPointer(plane)
            width = CVPixelBufferGetWidthOfPlane(buffer, 0)
            height = CVPixelBufferGetHeightOfPlane(buffer, 0)
            rowBytes = CVPixelBufferGetBytesPerRowOfPlane(buffer, 0)
            isBGRA = false
        } else if format == kCVPixelFormatType_32BGRA {
            guard let address = CVPixelBufferGetBaseAddress(buffer) else { return nil }
            base = UnsafeRawPointer(address)
            width = CVPixelBufferGetWidth(buffer)
            height = CVPixelBufferGetHeight(buffer)
            rowBytes = CVPixelBufferGetBytesPerRow(buffer)
            isBGRA = true
        } else {
            return nil
        }
        guard width >= 32, height >= 32 else { return nil }

        let tw = PictureArea.width, th = PictureArea.height, n = samplesPerPixel
        let bytes = base.assumingMemoryBound(to: UInt8.self)
        var thumb = [UInt8](repeating: 0, count: tw * th)
        for ty in 0..<th {
            for tx in 0..<tw {
                var sum = 0
                for sy in 0..<n {
                    let y = min(height - 1, Int((Double(ty) + (Double(sy) + 0.5) / Double(n)) * Double(height) / Double(th)))
                    let line = bytes + y * rowBytes
                    for sx in 0..<n {
                        let x = min(width - 1, Int((Double(tx) + (Double(sx) + 0.5) / Double(n)) * Double(width) / Double(tw)))
                        if isBGRA {
                            let p = line + x * 4
                            sum += (Int(p[2]) * 77 + Int(p[1]) * 150 + Int(p[0]) * 29) >> 8
                        } else {
                            sum += Int(line[x])
                        }
                    }
                }
                thumb[ty * tw + tx] = UInt8(min(255, sum / (n * n)))
            }
        }
        return thumb
    }

    /// The 9 × 8 grid of average brightness over the picture inside `bars`, leaving a margin of 6 % at the
    /// sides and 8 % top and bottom. Each cell is the exact area average of the thumbnail pixels it covers.
    static func cells(_ thumb: [UInt8], bars: PictureBars) -> [Double] {
        let w = PictureArea.width, h = PictureArea.height
        let aw = Double(w - bars.left - bars.right), ah = Double(h - bars.top - bars.bottom)
        let x0 = Double(bars.left) + aw * 0.06, x1 = Double(bars.left) + aw * 0.94
        let y0 = Double(bars.top) + ah * 0.08, y1 = Double(bars.top) + ah * 0.92
        let cw = (x1 - x0) / Double(columns), ch = (y1 - y0) / Double(rows)
        var result = [Double](repeating: 0, count: columns * rows)
        for row in 0..<rows {
            let top = y0 + Double(row) * ch, bottom = top + ch
            for column in 0..<columns {
                let left = x0 + Double(column) * cw, right = left + cw
                var sum = 0.0, weight = 0.0
                var y = Int(top.rounded(.down))
                while y < Int(bottom.rounded(.up)), y < h {
                    let wy = min(bottom, Double(y + 1)) - max(top, Double(y))
                    if wy > 0 {
                        var x = Int(left.rounded(.down))
                        while x < Int(right.rounded(.up)), x < w {
                            let wx = min(right, Double(x + 1)) - max(left, Double(x))
                            if wx > 0 {
                                sum += Double(thumb[y * w + x]) * wx * wy
                                weight += wx * wy
                            }
                            x += 1
                        }
                    }
                    y += 1
                }
                result[row * columns + column] = weight > 0 ? sum / weight : 0
            }
        }
        return result
    }

    static func hash(_ cells: [Double]) -> (hash: UInt64, informative: Bool) {
        var hash: UInt64 = 0
        var strongEdges = 0
        for row in 0..<rows {
            for column in 0..<(columns - 1) {
                let left = cells[row * columns + column]
                let right = cells[row * columns + column + 1]
                if left < right { hash |= 1 << UInt64(row * (columns - 1) + column) }
                if abs(left - right) > 3 { strongEdges += 1 }
            }
        }
        let mean = cells.reduce(0, +) / Double(cells.count)
        let variance = cells.reduce(0) { $0 + ($1 - mean) * ($1 - mean) } / Double(cells.count)
        // Flat or nearly flat frames: their bits are noise.
        return (hash, variance.squareRoot() >= 7 && strongEdges >= 18)
    }
}

/// Audio sub-fingerprints in the style of Haitsma & Kalker: the sound is
/// brought down to 8 kHz mono, analysed in 256 ms windows every 32 ms, and
/// each window yields 32 bits saying whether the energy difference between
/// neighbouring bands (300–2000 Hz, log-spaced) grew or shrank since the
/// previous window. Loudness doesn't change the bits, and the same music
/// gives nearly the same bits in every episode.
final class AudioFingerprinter {
    static let sampleRate = 8000.0
    static let frameLength = 2048
    static let hopLength = 256
    static var hop: Double { Double(hopLength) / sampleRate }
    private static let log2n = vDSP_Length(11)
    private static let bandCount = 33

    private let setup: FFTSetup?
    private var window = [Float](repeating: 0, count: AudioFingerprinter.frameLength)
    private let bandEdges: [Int]

    private var ring = [Float](repeating: 0, count: AudioFingerprinter.frameLength)
    private var ringIndex = 0
    private var filled = 0
    private var sinceCode = 0
    /// Down-sampled samples produced since `baseTime`.
    private var produced = 0
    private var baseTime: Double?
    private var expectedNextInputTime: Double?
    private var accumulator: Float = 0
    private var accumulated = 0
    private var phase = 0.0
    private var previousBands: [Float]?

    private var frame = [Float](repeating: 0, count: AudioFingerprinter.frameLength)
    private var real = [Float](repeating: 0, count: AudioFingerprinter.frameLength / 2)
    private var imaginary = [Float](repeating: 0, count: AudioFingerprinter.frameLength / 2)
    private var magnitudes = [Float](repeating: 0, count: AudioFingerprinter.frameLength / 2)

    init() {
        let binHz = Self.sampleRate / Double(Self.frameLength)
        var edges: [Int] = []
        for i in 0...Self.bandCount {
            let f = 300 * pow(2000.0 / 300.0, Double(i) / Double(Self.bandCount))
            var bin = Int((f / binHz).rounded())
            if let last = edges.last, bin <= last { bin = last + 1 }
            edges.append(bin)
        }
        bandEdges = edges
        setup = vDSP_create_fftsetup(Self.log2n, FFTRadix(kFFTRadix2))
        var hann = [Float](repeating: 0, count: Self.frameLength)
        vDSP_hann_window(&hann, vDSP_Length(Self.frameLength), Int32(vDSP_HANN_NORM))
        window = hann
    }

    deinit {
        if let setup { vDSP_destroy_fftsetup(setup) }
    }

    /// Forget everything; the next samples start a new run.
    func reset() {
        ringIndex = 0
        filled = 0
        sinceCode = 0
        produced = 0
        baseTime = nil
        expectedNextInputTime = nil
        accumulator = 0
        accumulated = 0
        phase = 0
        previousBands = nil
    }

    /// Feeds mono samples starting at `startTime` (player timeline). A gap
    /// or overlap of more than 80 ms starts a new run.
    func append(_ samples: [Float], startTime: Double, inputRate: Double) -> [AudioCode] {
        guard !samples.isEmpty, inputRate > 0, startTime.isFinite else { return [] }
        if let expected = expectedNextInputTime, abs(expected - startTime) > 0.08 { reset() }
        if baseTime == nil { baseTime = startTime }
        expectedNextInputTime = startTime + Double(samples.count) / inputRate

        let factor = inputRate / Self.sampleRate
        var codes: [AudioCode] = []
        for sample in samples {
            accumulator += sample
            accumulated += 1
            phase += 1
            guard phase >= factor else { continue }
            phase -= factor
            push(accumulator / Float(accumulated), into: &codes)
            accumulator = 0
            accumulated = 0
        }
        return codes
    }

    private func push(_ value: Float, into codes: inout [AudioCode]) {
        ring[ringIndex] = value
        ringIndex = (ringIndex + 1) % Self.frameLength
        filled = min(Self.frameLength, filled + 1)
        produced += 1
        sinceCode += 1
        guard filled == Self.frameLength, sinceCode >= Self.hopLength, let baseTime else { return }
        sinceCode = 0
        let bands = analyse()
        defer { previousBands = bands }
        guard let previous = previousBands else { return }
        let total = bands.reduce(0, +)
        var code: UInt32 = 0
        if total > 1e-9 {
            for b in 0..<(Self.bandCount - 1) {
                let now = bands[b] - bands[b + 1]
                let before = previous[b] - previous[b + 1]
                if now - before > 0 { code |= 1 << UInt32(b) }
            }
        }
        // Centre of the analysed window.
        let time = baseTime + (Double(produced) - Double(Self.frameLength) / 2) / Self.sampleRate
        codes.append(AudioCode(time: time, code: code))
    }

    private func analyse() -> [Float] {
        guard let setup else { return [Float](repeating: 0, count: Self.bandCount) }
        let n = Self.frameLength
        // Oldest sample first.
        for i in 0..<n { frame[i] = ring[(ringIndex + i) % n] * window[i] }
        real.withUnsafeMutableBufferPointer { realPointer in
            imaginary.withUnsafeMutableBufferPointer { imaginaryPointer in
                var split = DSPSplitComplex(realp: realPointer.baseAddress!, imagp: imaginaryPointer.baseAddress!)
                frame.withUnsafeBufferPointer { samples in
                    samples.baseAddress!.withMemoryRebound(to: DSPComplex.self, capacity: n / 2) { complex in
                        vDSP_ctoz(complex, 2, &split, 1, vDSP_Length(n / 2))
                    }
                }
                vDSP_fft_zrip(setup, &split, 1, Self.log2n, FFTDirection(FFT_FORWARD))
                magnitudes.withUnsafeMutableBufferPointer { output in
                    vDSP_zvmags(&split, 1, output.baseAddress!, 1, vDSP_Length(n / 2))
                }
            }
        }
        var bands = [Float](repeating: 0, count: Self.bandCount)
        for b in 0..<Self.bandCount {
            let lo = min(bandEdges[b], n / 2 - 1)
            let hi = min(max(bandEdges[b + 1], lo + 1), n / 2)
            var sum: Float = 0
            for k in lo..<hi { sum += magnitudes[k] }
            bands[b] = sum
        }
        return bands
    }
}
