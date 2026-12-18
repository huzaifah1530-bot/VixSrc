import Foundation

/// Helpers for the fragmented MP4 segments made for HEVC files. Each segment
/// comes out of its own muxer as `ftyp moov moof mdat`; HLS wants the first two
/// once as an init segment, and every segment's `moof mdat` on its own, with
/// timestamps that continue through the whole file.
enum FragmentedMP4 {
    /// The init segment (everything before the first `moof`) and the media (from it on).
    static func split(_ data: Data) -> (initSegment: Data, media: Data)? {
        let bytes = [UInt8](data)
        var offset = 0
        var header: [UInt8] = []
        while offset + 8 <= bytes.count {
            let size = Int(be32(bytes, offset))
            guard size >= 8, offset + size <= bytes.count else { return nil }
            let type = boxType(bytes, offset)
            if type == "moof" {
                guard !header.isEmpty else { return nil }
                return (Data(header), Data(bytes[offset...]))
            }
            // The init segment is the file type and the movie box. FFmpeg's DASH-style output also puts a
            // segment-type box (styp) before each fragment; that belongs to the fragment, not to the init.
            if type == "ftyp" { header.append(contentsOf: bytes[offset..<(offset + size)]) }
            if type == "moov" { header.append(contentsOf: withoutEditLists(Array(bytes[offset..<(offset + size)]))) }
            offset += size
        }
        return nil
    }

    /// Writes the fragment sequence number, and for each track the time its first sample starts at
    /// (`decodeTimes`, by track id, in that track's own time scale). Every segment's muxer starts at zero,
    /// so without this each segment would claim to start the file.
    static func patch(_ media: Data, sequence: UInt32, decodeTimes: [UInt32: UInt64]) -> Data {
        var bytes = [UInt8](media)
        var offset = 0
        while offset + 8 <= bytes.count {
            let size = Int(be32(bytes, offset))
            guard size >= 8, offset + size <= bytes.count else { break }
            if boxType(bytes, offset) == "moof" {
                for child in children(bytes, from: offset + 8, to: offset + size) {
                    if child.type == "mfhd", child.end - child.start >= 16 {
                        // size, type, version + flags, then the sequence number
                        put32(&bytes, child.start + 12, sequence)
                    } else if child.type == "traf" {
                        var trackID: UInt32 = 0
                        for inner in children(bytes, from: child.start + 8, to: child.end) {
                            if inner.type == "tfhd", inner.end - inner.start >= 16 {
                                trackID = be32(bytes, inner.start + 12)
                            } else if inner.type == "tfdt", let time = decodeTimes[trackID] {
                                let version = bytes[inner.start + 8]
                                if version == 1, inner.end - inner.start >= 20 {
                                    put64(&bytes, inner.start + 12, time)
                                } else if inner.end - inner.start >= 16 {
                                    put32(&bytes, inner.start + 12, UInt32(truncatingIfNeeded: time))
                                }
                            }
                        }
                    }
                }
            }
            offset += size
        }
        return Data(bytes)
    }

    /// The movie box without the edit lists (`edts`) the muxer wrote in each track.
    ///
    /// Each segment's muxer starts its own timeline at zero and says where the track really starts with an
    /// edit list (an empty edit as long as the track's first timestamp, then the first frame's offset). The
    /// init segment comes from whichever segment was made first, so with a resume point it could say "start
    /// 17 minutes in". And `patch` already puts the real, shifted time in every fragment, so the edit list
    /// counted the start twice, once per track by a different amount (the picture's first timestamp is
    /// earlier than its first frame's by the reorder delay, the sound's is not), which put picture and
    /// sound out of step. Without edit lists, the times in the fragments are the only timeline.
    static func withoutEditLists(_ moov: [UInt8]) -> [UInt8] {
        guard moov.count >= 8 else { return moov }
        let top = children(moov, from: 8, to: moov.count)
        // Anything that doesn't parse to its full length is returned untouched rather than cut short.
        guard top.reduce(0, { $0 + ($1.end - $1.start) }) == moov.count - 8 else { return moov }
        var body: [UInt8] = []
        for child in top {
            guard child.type == "trak" else {
                body.append(contentsOf: moov[child.start..<child.end])
                continue
            }
            let inside = children(moov, from: child.start + 8, to: child.end)
            guard inside.reduce(0, { $0 + ($1.end - $1.start) }) == child.end - child.start - 8 else { return moov }
            var track: [UInt8] = []
            for inner in inside where inner.type != "edts" {
                track.append(contentsOf: moov[inner.start..<inner.end])
            }
            body.append(contentsOf: boxHeader(size: track.count + 8, type: "trak"))
            body.append(contentsOf: track)
        }
        return boxHeader(size: body.count + 8, type: "moov") + body
    }

    private static func boxHeader(size: Int, type: String) -> [UInt8] {
        var bytes = [UInt8](repeating: 0, count: 4)
        put32(&bytes, 0, UInt32(size))
        return bytes + Array(type.utf8)
    }

    // MARK: Boxes

    private struct Box {
        let type: String
        let start: Int
        let end: Int
    }

    private static func children(_ bytes: [UInt8], from: Int, to: Int) -> [Box] {
        var result: [Box] = []
        var offset = from
        while offset + 8 <= min(to, bytes.count) {
            let size = Int(be32(bytes, offset))
            guard size >= 8, offset + size <= to else { break }
            result.append(Box(type: boxType(bytes, offset), start: offset, end: offset + size))
            offset += size
        }
        return result
    }

    private static func boxType(_ bytes: [UInt8], _ offset: Int) -> String {
        String(decoding: bytes[(offset + 4)..<(offset + 8)], as: UTF8.self)
    }

    private static func be32(_ bytes: [UInt8], _ offset: Int) -> UInt32 {
        UInt32(bytes[offset]) << 24 | UInt32(bytes[offset + 1]) << 16 | UInt32(bytes[offset + 2]) << 8 | UInt32(bytes[offset + 3])
    }

    private static func put32(_ bytes: inout [UInt8], _ offset: Int, _ value: UInt32) {
        for i in 0..<4 { bytes[offset + i] = UInt8(truncatingIfNeeded: value >> UInt32(24 - 8 * i)) }
    }

    private static func put64(_ bytes: inout [UInt8], _ offset: Int, _ value: UInt64) {
        for i in 0..<8 { bytes[offset + i] = UInt8(truncatingIfNeeded: value >> UInt64(56 - 8 * i)) }
    }
}
