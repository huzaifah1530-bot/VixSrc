import Foundation
import Libavformat
import Libavcodec
import Libavutil
import Libswresample

/// Turns one audio track Apple's player can't play (DTS, TrueHD, Opus, FLAC,
/// Vorbis…) into AAC: decode, resample to planar float, re-encode in AAC frames.
/// Used by `RemuxSession` when the file's sound isn't AAC, AC-3 or E-AC-3.
/// Surround sound is kept (up to 5.1); anything wider folds down to 5.1.
///
/// Worker-thread only. A seek needs a fresh converter, since decoder, resampler
/// and encoder all carry state from the audio before the jump.
final class AudioConverter {
    private var decoder: UnsafeMutablePointer<AVCodecContext>?
    private var encoder: UnsafeMutablePointer<AVCodecContext>?
    private var resampler: OpaquePointer?                  // SwrContext*
    private var fifo: OpaquePointer?                       // AVAudioFifo*
    private var decoded: UnsafeMutablePointer<AVFrame>?
    private var encoded: UnsafeMutablePointer<AVPacket>?
    private var pending: [UnsafeMutablePointer<AVPacket>] = []

    /// The AAC stream's parameters (including its codec config), for the segment muxer.
    private(set) var parameters: UnsafeMutablePointer<AVCodecParameters>?
    /// Time base of the packets this produces: one tick per sample.
    private(set) var outputTimeBase = AVRational(num: 1, den: 48_000)
    private(set) var channelCount: Int32 = 2
    private(set) var sampleRate: Int32 = 48_000

    private let sourceTimeBase: AVRational
    private let sourceChannels: Int32
    private var frameSize: Int32 = 1024
    /// Running timestamp of the next frame given to the encoder, in `outputTimeBase`.
    private var nextTimestamp: Int64 = 0
    private var seeded = false

    private static let tryAgain: Int32 = -35             // AVERROR(EAGAIN) on Darwin
    private static let endOfFile: Int32 = -541_478_725   // AVERROR_EOF
    private static let noTimestamp = Int64.min           // AV_NOPTS_VALUE
    /// Sample rates AAC can be encoded at.
    private static let aacRates: Set<Int32> = [8000, 11025, 12000, 16000, 22050, 24000, 32000, 44100, 48000, 64000, 88200, 96000]

    var summary: String { "aac \(channelCount)ch \(sampleRate) Hz" }

    init?(source: UnsafePointer<AVCodecParameters>, sourceTimeBase: AVRational) {
        self.sourceTimeBase = sourceTimeBase
        let sourceChannels = source.pointee.ch_layout.nb_channels
        self.sourceChannels = sourceChannels > 0 ? sourceChannels : 2

        guard let codec = avcodec_find_decoder(source.pointee.codec_id),
              let decoderContext = avcodec_alloc_context3(codec) else { return nil }
        decoder = decoderContext
        guard avcodec_parameters_to_context(decoderContext, source) >= 0 else { cleanup(); return nil }
        decoderContext.pointee.pkt_timebase = sourceTimeBase
        guard avcodec_open2(decoderContext, codec, nil) >= 0 else { cleanup(); return nil }

        guard let aac = avcodec_find_encoder(AV_CODEC_ID_AAC), let encoderContext = avcodec_alloc_context3(aac) else {
            cleanup()
            return nil
        }
        encoder = encoderContext
        let rate = source.pointee.sample_rate
        sampleRate = Self.aacRates.contains(rate) ? rate : 48_000
        channelCount = min(max(self.sourceChannels, 1), 6)
        encoderContext.pointee.sample_rate = sampleRate
        encoderContext.pointee.sample_fmt = AV_SAMPLE_FMT_FLTP
        av_channel_layout_default(&encoderContext.pointee.ch_layout, channelCount)
        encoderContext.pointee.bit_rate = channelCount > 2 ? 384_000 : (channelCount == 1 ? 96_000 : 192_000)
        encoderContext.pointee.time_base = AVRational(num: 1, den: sampleRate)
        // MPEG-TS wraps AAC in ADTS headers built from the codec config, which only exists with this flag.
        encoderContext.pointee.flags |= AV_CODEC_FLAG_GLOBAL_HEADER
        guard avcodec_open2(encoderContext, aac, nil) >= 0 else { cleanup(); return nil }
        frameSize = encoderContext.pointee.frame_size > 0 ? encoderContext.pointee.frame_size : 1024
        outputTimeBase = AVRational(num: 1, den: sampleRate)

        guard let output = avcodec_parameters_alloc() else { cleanup(); return nil }
        parameters = output
        guard avcodec_parameters_from_context(output, encoderContext) >= 0 else { cleanup(); return nil }
        output.pointee.codec_tag = 0

        guard let audioFifo = av_audio_fifo_alloc(AV_SAMPLE_FMT_FLTP, channelCount, 1),
              let frame = av_frame_alloc(), let packet = av_packet_alloc() else { cleanup(); return nil }
        fifo = audioFifo
        decoded = frame
        encoded = packet
    }

    deinit { cleanup() }

    // MARK: Converting

    /// Feeds one source packet. Returns the AAC packets it completed (the
    /// caller frees them with `av_packet_free`), or nil if libav failed.
    func feed(_ packet: UnsafeMutablePointer<AVPacket>) -> [UnsafeMutablePointer<AVPacket>]? {
        guard let decoder else { return nil }
        let sent = avcodec_send_packet(decoder, packet)
        if sent < 0 && sent != Self.tryAgain { return nil }
        guard drainDecoder(flushing: false) else { return nil }
        return takePending()
    }

    /// At the end of the file: whatever is still inside decoder, resampler and encoder.
    func flush() -> [UnsafeMutablePointer<AVPacket>]? {
        guard let decoder, let encoder else { return nil }
        _ = avcodec_send_packet(decoder, nil)
        guard drainDecoder(flushing: true) else { return nil }
        _ = avcodec_send_frame(encoder, nil)
        guard drainEncoder() else { return nil }
        return takePending()
    }

    private func takePending() -> [UnsafeMutablePointer<AVPacket>] {
        let result = pending
        pending = []
        return result
    }

    private func drainDecoder(flushing: Bool) -> Bool {
        guard let decoder, let encoder, let frame = decoded else { return false }
        while true {
            let result = avcodec_receive_frame(decoder, frame)
            if result == Self.tryAgain || result == Self.endOfFile { break }
            if result < 0 { return false }
            if !seeded {
                // The output clock starts at the first decoded frame, so the sound lines up with the video.
                if frame.pointee.pts != Self.noTimestamp {
                    nextTimestamp = av_rescale_q(frame.pointee.pts, sourceTimeBase, encoder.pointee.time_base)
                }
                seeded = true
            }
            let ok = resample(frame)
            av_frame_unref(frame)
            if !ok { return false }
        }
        if flushing, !resample(nil) { return false }
        return encodeFromFifo(drainAll: flushing)
    }

    /// The resampler is made from the first decoded frame, since some decoders (TrueHD) only know their format then.
    private func makeResampler(from frame: UnsafeMutablePointer<AVFrame>) -> Bool {
        guard let encoder else { return false }
        var inputLayout = AVChannelLayout()
        let frameChannels = frame.pointee.ch_layout.nb_channels
        if frame.pointee.ch_layout.order == AV_CHANNEL_ORDER_UNSPEC || frameChannels == 0 {
            av_channel_layout_default(&inputLayout, max(1, frameChannels > 0 ? frameChannels : sourceChannels))
        } else if av_channel_layout_copy(&inputLayout, &frame.pointee.ch_layout) < 0 {
            return false
        }
        defer { av_channel_layout_uninit(&inputLayout) }
        var context: OpaquePointer?
        guard swr_alloc_set_opts2(&context,
                                  &encoder.pointee.ch_layout, AV_SAMPLE_FMT_FLTP, encoder.pointee.sample_rate,
                                  &inputLayout, AVSampleFormat(rawValue: frame.pointee.format), frame.pointee.sample_rate,
                                  0, nil) >= 0,
              let created = context, swr_init(created) >= 0 else { return false }
        resampler = created
        return true
    }

    /// Converts one decoded frame (or, with nil, what the resampler still holds) and queues it for the encoder.
    private func resample(_ source: UnsafeMutablePointer<AVFrame>?) -> Bool {
        if resampler == nil {
            guard let source else { return true }
            guard makeResampler(from: source) else { return false }
        }
        guard let resampler, let fifo else { return false }
        let inputCount = source?.pointee.nb_samples ?? 0
        let outputCount = swr_get_out_samples(resampler, inputCount)
        if outputCount <= 0 { return true }
        var buffers = [UnsafeMutablePointer<UInt8>?](repeating: nil, count: Int(channelCount))
        if av_samples_alloc(&buffers, nil, channelCount, outputCount, AV_SAMPLE_FMT_FLTP, 0) < 0 { return false }
        defer { av_freep(&buffers[0]) }
        // swr_convert takes `const uint8_t * const *`; view the frame's plane pointers that way.
        let inputPlanes: UnsafePointer<UnsafePointer<UInt8>?>? = source.flatMap { frame in
            UnsafeRawPointer(frame.pointee.extended_data)?.assumingMemoryBound(to: UnsafePointer<UInt8>?.self)
        }
        let converted: Int32 = buffers.withUnsafeMutableBufferPointer { buffer in
            buffer.baseAddress!.withMemoryRebound(to: UnsafeMutablePointer<UInt8>?.self, capacity: buffer.count) { planes in
                swr_convert(resampler, planes, outputCount, inputPlanes, inputCount)
            }
        }
        if converted < 0 { return false }
        if converted > 0 {
            let written: Int32 = buffers.withUnsafeMutableBufferPointer { buffer in
                buffer.baseAddress!.withMemoryRebound(to: UnsafeMutableRawPointer?.self, capacity: buffer.count) { planes in
                    av_audio_fifo_write(fifo, planes, converted)
                }
            }
            if written < converted { return false }
        }
        return true
    }

    private func encodeFromFifo(drainAll: Bool) -> Bool {
        guard let encoder, let fifo else { return false }
        while av_audio_fifo_size(fifo) >= frameSize || (drainAll && av_audio_fifo_size(fifo) > 0) {
            let count = min(frameSize, av_audio_fifo_size(fifo))
            guard let frame = av_frame_alloc() else { return false }
            defer { var toFree: UnsafeMutablePointer<AVFrame>? = frame; av_frame_free(&toFree) }
            frame.pointee.nb_samples = count
            frame.pointee.format = AV_SAMPLE_FMT_FLTP.rawValue
            frame.pointee.sample_rate = encoder.pointee.sample_rate
            if av_channel_layout_copy(&frame.pointee.ch_layout, &encoder.pointee.ch_layout) < 0 { return false }
            if av_frame_get_buffer(frame, 0) < 0 { return false }
            let read: Int32 = frame.pointee.extended_data.withMemoryRebound(to: UnsafeMutableRawPointer?.self, capacity: Int(channelCount)) { planes in
                av_audio_fifo_read(fifo, planes, count)
            }
            if read < count { return false }
            frame.pointee.pts = nextTimestamp
            nextTimestamp += Int64(count)
            if avcodec_send_frame(encoder, frame) < 0 { return false }
            if !drainEncoder() { return false }
        }
        return true
    }

    private func drainEncoder() -> Bool {
        guard let encoder, let scratch = encoded else { return false }
        while true {
            let result = avcodec_receive_packet(encoder, scratch)
            if result == Self.tryAgain || result == Self.endOfFile { return true }
            if result < 0 { return false }
            guard let packet = av_packet_alloc() else { return false }
            av_packet_move_ref(packet, scratch)
            pending.append(packet)
        }
    }

    private func cleanup() {
        for packet in pending {
            var toFree: UnsafeMutablePointer<AVPacket>? = packet
            av_packet_free(&toFree)
        }
        pending = []
        if decoder != nil { var toFree: UnsafeMutablePointer<AVCodecContext>? = decoder; avcodec_free_context(&toFree); decoder = nil }
        if encoder != nil { var toFree: UnsafeMutablePointer<AVCodecContext>? = encoder; avcodec_free_context(&toFree); encoder = nil }
        if resampler != nil { swr_free(&resampler) }
        if fifo != nil { av_audio_fifo_free(fifo); fifo = nil }
        if decoded != nil { var toFree: UnsafeMutablePointer<AVFrame>? = decoded; av_frame_free(&toFree); decoded = nil }
        if encoded != nil { var toFree: UnsafeMutablePointer<AVPacket>? = encoded; av_packet_free(&toFree); encoded = nil }
        if parameters != nil { var toFree: UnsafeMutablePointer<AVCodecParameters>? = parameters; avcodec_parameters_free(&toFree); parameters = nil }
    }
}
