// One HLS stream from a server (VixSrc, anime and the rest) playing through the local server. A port of
// desktop/src/main/resumeCache/hlsSession.ts (itself a port of iOS Services/Cache/HLSCacheSession.swift).
//
// The player is pointed at http://127.0.0.1:<port>/<secret>/<id>/m.m3u8. Every playlist and segment it asks for is
// fetched from the host with the headers the stream needs (Referer, Origin, User-Agent: the WebView can't send them),
// written to the session's folder, and handed over. Whoever asks for the same name next (the hidden auto-captions
// player, a segment reader) gets it from the folder; two asking at once share one download. So each segment crosses
// the network once (PLAN-android.md Part 2, media-pipeline.md 4.3 and 5.3).
//
// Unlike desktop, every server stream on Android plays this way, Quick Resume on or off: the WebView has no other way
// to send the stream's headers. With a store that keeps nothing ([TransientStore], the only one until Phase 5) the
// folder goes when the session ends. With a persistent store (Phase 5) the same code keeps what is ahead of the viewer
// and, in *instant* mode, serves it before the host has even been found (`attachOrigin`).
//
// Only complete (VOD) HLS is handled. Anything else (live, byte ranges, encryption other than AES-128) makes the
// session fail; the local server answers 502 and the player moves on.
package com.vela.app.media

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import okhttp3.Call
import okhttp3.OkHttpClient
import okhttp3.Request
import java.io.File
import java.security.SecureRandom
import java.util.Base64
import java.util.concurrent.TimeUnit
import kotlin.math.abs
import kotlin.math.max

/** A playlist or file by its local name, ready to serve. */
class Fetched(val data: ByteArray, val type: String)

/** The host's answers for the stream sessions: 30 s for each one, as desktop's `AbortSignal.timeout(30_000)`. */
internal val streamClient: OkHttpClient = OkHttpClient.Builder()
    .connectTimeout(15, TimeUnit.SECONDS).callTimeout(30, TimeUnit.SECONDS)
    .build()

internal fun sessionId(): String = ByteArray(9).also { SecureRandom().nextBytes(it) }.let { Base64.getUrlEncoder().withoutPadding().encodeToString(it) }

/** What the slow-connection warning needs (desktop `FileStatus`, the same shape for both kinds of session). */
data class StreamStatus(
    val savedFrom: Double,
    val savedUntil: Double,
    /** The real stream has been found and is the same one. */
    val attached: Boolean,
    /** Seconds of video downloaded per second of waiting; null until measured. */
    val rate: Double?,
    val failed: String?,
    /** The saved part reaches the end of the video: nothing to warn about. */
    val complete: Boolean,
)

/** Either kind of session, as the service and the plugin see it. */
interface StreamSession {
    val id: String
    val key: String
    val failureReason: String?
    var lastPosition: Double
    fun status(): StreamStatus
    fun forget()
    fun finish(position: Double, duration: Double)
    fun discard()
}

class HlsSession(
    private val store: ResumeStore,
    override val key: String,
    /** Started from what was saved, before the stream's address was known. */
    val instant: Boolean,
    position: Double,
    origin: String? = null,
    headers: Map<String, String> = emptyMap(),
    private val userAgent: String = DESKTOP_UA,
    /** The source being played (see [Manifest.source]). A new session for another source drops what was saved. */
    source: String? = null,
) : StreamSession {
    override val id = sessionId()

    private val lock = Any()
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private var entry: CacheEntry = store.open(key, EntryKind.HLS, position)
    private val folder: File = store.folder(entry)
    private val manifest: Manifest = store.readManifest(entry) ?: Manifest()
    @Volatile private var origin: String? = origin
    @Volatile private var headers: Map<String, String> = headers
    /** Name → the host's address for it, learned from the host's playlists in this session. */
    private val urls = HashMap<String, String>()
    private val learned = HashSet<String>()
    private val inflight = HashMap<String, Deferred<Fetched?>>()
    /** Playlist stem ("v0") → segment number → file name, for pruning. */
    private val segmentFiles = HashMap<String, MutableMap<Int, String>>()
    /** Playlist stems ("r1") that carry subtitles: served, never written to disk. */
    private val subtitleStems = HashSet<String>()
    private val calls = HashSet<Call>()
    @Volatile private var failure: String? = null
    @Volatile private var closed = false
    /** Deleted from Settings while playing: it carries on playing, and saves nothing. */
    @Volatile private var forgotten = false
    private var lastPrune = 0L
    private var lastCheckpoint = 0L
    /** Where the viewer last said they were (for saving when the app is stopped). */
    @Volatile override var lastPosition: Double = position
    @Volatile private var fromCache = 0
    @Volatile private var fromHost = 0
    @Volatile private var misses = 0

    private class SavedSpan(val from: Double, val until: Double, val bps: Double, val next: Int)
    /** Where the saved part began and ends (seconds), for the speed warning. Set for instant sessions. */
    private var savedSpan: SavedSpan? = null
    /** `done`: every segment it meant to fetch arrived. `complete`: the saved segments reach the end. */
    private class Prefetch { var bytes = 0L; var firstAt = 0L; var lastAt = 0L; var done = false; var complete = false }
    private val prefetch = Prefetch()

    init {
        scanFolder()
        if (instant) savedSpan = computeSavedSpan(position)
        else if (source != null) {
            // Another source's segments (another server, Sub instead of Dub, another quality) aren't this one's. A copy
            // saved before sources were recorded can't be told apart, so it goes too.
            if (manifest.source != source && segmentFiles.isNotEmpty()) stale("another source")
            manifest.source = source
            writeManifest()
        }
    }

    /** The source the saved segments came from, when known. */
    val savedSource get() = manifest.source
    val hasOrigin get() = origin != null
    override val failureReason get() = failure
    val isClosed get() = closed
    /** Answers taken from the folder, and from the host. */
    val stats get() = fromCache to fromHost

    private fun log(message: String) = MediaLog.log("resume", mapOf("session" to id, "message" to message))

    /** The saved segments of the quality being watched, unbroken from `position`: where they end, and their bitrate. */
    private fun computeSavedSpan(position: Double): SavedSpan? = synchronized(lock) {
        val played = manifest.played ?: return null
        val lengths = manifest.durations[played]
        if (lengths.isNullOrEmpty()) return null
        val files = segmentFiles[ResumeHls.stemOf(played)] ?: return null
        val first = ResumeHls.segmentAt(position, lengths)
        val segStart = lengths.take(first).sum()
        var n = first
        var until = segStart
        var bytes = 0L
        while (n < lengths.size && files.containsKey(n)) {
            val f = File(folder, files[n]!!)
            if (!f.exists()) break
            bytes += f.length()
            until += lengths[n]
            n++
        }
        if (until > position) SavedSpan(position, until, bytes / max(1.0, until - segStart), n) else null
    }

    /** What the speed warning needs (same shape as a file session's). */
    override fun status(): StreamStatus {
        val s = savedSpan
        val p = prefetch
        val seconds = max(0.05, (p.lastAt - p.firstAt) / 1000.0)
        // A fast connection can fetch the whole prefetch in under half a second: that counts as measured.
        val measured = p.bytes >= 256 * 1024 && (seconds >= 0.5 || p.done)
        val rate = if (s != null && s.bps > 0 && measured) p.bytes / seconds / s.bps else null
        return StreamStatus(s?.from ?: 0.0, s?.until ?: 0.0, origin != null && failure == null, rate, failure, p.complete)
    }

    /** The next few segments after the saved ones: what the player asks for next, so the stream is going when it does. */
    private suspend fun prefetchAfterSaved() {
        val played = manifest.played ?: return
        val span = computeSavedSpan(lastPosition) ?: return
        val lengths = synchronized(lock) { manifest.durations[played] } ?: return
        // The saved segments reach the end of the stream: nothing is left to fetch, so there's nothing to warn about.
        if (span.next >= lengths.size) { prefetch.complete = true; return }
        val stem = ResumeHls.stemOf(played)
        var seconds = 0.0
        var n = span.next
        while (n < lengths.size && seconds < 30 && !closed && failure == null) {
            val name = synchronized(lock) { urls.keys.firstOrNull { it.startsWith("$stem-s$n.") } } ?: break
            val started = System.currentTimeMillis()
            val got = resource(name) ?: break
            if (prefetch.firstAt == 0L) prefetch.firstAt = started
            prefetch.bytes += got.data.size
            prefetch.lastAt = System.currentTimeMillis()
            seconds += lengths[n]
            n++
        }
        prefetch.done = seconds >= 30 || n >= lengths.size
    }

    /** The stream's real address, found while it was already playing from the saved copy. */
    fun attachOrigin(url: String, headers: Map<String, String>, source: String? = null) {
        this.origin = url
        this.headers = headers
        log("quick resume: stream found (${safeHost(url)}) while playing from the saved copy")
        if (!instant) return
        // The player picks the saved source when it's listed; if another one was attached anyway, its segments differ.
        if (source != null && manifest.source != null && source != manifest.source) { stale("another source"); return }
        // Read the host's playlists now, so a stream that isn't the saved one shows up at once, not at the first miss.
        scope.launch {
            if (!learn(ResumeHls.MASTER_NAME)) return@launch
            val played = manifest.played
            if (played != null && played != ResumeHls.MASTER_NAME && !learn(played)) return@launch
            // The stream carries on where the saved segments end; this also measures whether it can keep up.
            prefetchAfterSaved()
        }
    }

    // ── Serving ──────────────────────────────────────────────────────────

    /** A playlist or file by its local name; null when it can't be had (the server answers 502). */
    suspend fun resource(name: String): Fetched? {
        while (true) {
            if (failure != null || closed) return null
            cachedCopy(name)?.let { fromCache++; return it }
            val task = synchronized(lock) {
                inflight[name] ?: run {
                    // Written to the folder between the look above and now: read it there instead of fetching again.
                    if (!name.endsWith(".m3u8") && File(folder, name).exists()) return@run null
                    scope.async { produce(name) }.also { d ->
                        inflight[name] = d
                        d.invokeOnCompletion { synchronized(lock) { if (inflight[name] === d) inflight.remove(name) } }
                    }
                }
            } ?: continue
            val result = try { task.await() } catch (_: Exception) { null }
            if (result != null) fromHost++
            else if (++misses <= 6 && !closed) log("quick resume: couldn’t get $name")
            return result
        }
    }

    private fun cachedCopy(name: String): Fetched? {
        val isPlaylist = name.endsWith(".m3u8")
        // A stream being played from the host reads its playlists fresh; only an instant start trusts the saved ones.
        if (isPlaylist && !instant) return null
        val data = try { File(folder, name).readBytes() } catch (_: Exception) { return null }
        var body = data
        val played = manifest.played
        if (name == manifest.master && instant && played != null) {
            val text = data.toString(Charsets.UTF_8)
            // A master that is really a media playlist has no variants to choose from.
            if (text.contains("#EXT-X-STREAM-INF")) {
                body = ResumeHls.reduceMaster(text, played) { File(folder, it).exists() }.toByteArray(Charsets.UTF_8)
            }
        }
        val type = synchronized(lock) { manifest.types[name] } ?: ResumeHls.contentTypeFor(name)
        return Fetched(body, type)
    }

    private suspend fun produce(name: String): Fetched? = if (name.endsWith(".m3u8")) producePlaylist(name) else produceFile(name)

    private suspend fun producePlaylist(name: String): Fetched? {
        val parsed = fetchAndParse(name) ?: return null
        val type = ResumeHls.contentTypeFor(name)
        val data = parsed.text.toByteArray(Charsets.UTF_8)
        if (isSubtitle(name)) return Fetched(data, type)
        writeAtomically(name, data)
        synchronized(lock) { manifest.types[name] = type }
        writeManifest()
        return Fetched(data, type)
    }

    private suspend fun produceFile(name: String): Fetched? {
        val url = address(name) ?: return null
        val got = download(url) ?: return null
        val type = got.second ?: ResumeHls.contentTypeFor(name)
        if (isSubtitle(name)) return Fetched(got.first, type)
        if (closed) return Fetched(got.first, type)
        writeAtomically(name, got.first)
        synchronized(lock) {
            manifest.types[name] = type
            noteFile(name)
            // The quality being watched: the playlist the player took a segment from last (not the sound or subtitles).
            val owner = ResumeHls.ownerOf(name)
            if (name.contains("-s") && (owner.startsWith("v") || owner == manifest.master)) manifest.played = owner
        }
        return Fetched(got.first, type)
    }

    // ── Learning the host's playlists ────────────────────────────────────

    /** Reads the host's version of `name` and remembers where each file in it lives. */
    private suspend fun learn(name: String): Boolean {
        if (synchronized(lock) { name in learned }) return true
        return fetchAndParse(name) != null
    }

    private suspend fun fetchAndParse(name: String): ParsedPlaylist? {
        val url = address(name) ?: return null
        val got = download(url) ?: return null
        val parsed = ResumeHls.parsePlaylist(got.first.toString(Charsets.UTF_8), url, name)
        parsed.unsupported?.let { fail("this stream can’t be cached ($it)"); return null }
        if (!parsed.isMaster && !parsed.isComplete) { fail("this stream is live"); return null }
        synchronized(lock) {
            for (ref in parsed.refs) urls[ref.name] = ref.url
            for (r in parsed.subtitleRenditions) subtitleStems += ResumeHls.stemOf(r)
            learned += name
            if (parsed.isMaster) checkVariants(parsed.variantInfo) else checkShape(name, parsed.durations.toList())
        }
        return if (failure == null) parsed else null
    }

    /** The host's address for a local name, reading the playlist that lists it when needed. */
    private suspend fun address(name: String): String? {
        if (name == manifest.master) return waitForOrigin()
        synchronized(lock) { urls[name] }?.let { return it }
        val parent = ResumeHls.ownerOf(name)
        if (parent == name || !learn(parent)) return null
        return synchronized(lock) { urls[name] }
    }

    private suspend fun waitForOrigin(): String? {
        repeat(250) {
            origin?.let { return it }
            if (closed || failure != null) return null
            delay(100)
        }
        fail("the stream’s address never arrived")
        return null
    }

    /** Whether the variant that was saved is still what the host calls that variant. Holds [lock]. */
    private fun checkVariants(now: Map<String, String>) {
        val saved = manifest.variantInfo
        val played = manifest.played
        val was = if (played != null) saved[played] else null
        val same = saved.isEmpty() || was == null || now[played] == was
        manifest.variantInfo = now
        if (!same) stale("quality $played changed")
    }

    /** Whether a media playlist has the same shape as the saved one. If not, the saved files are another encode. Holds [lock]. */
    private fun checkShape(name: String, durations: List<Double>) {
        val old = manifest.durations[name]
        manifest.durations[name] = durations
        if (old.isNullOrEmpty()) return
        if (old.size != durations.size || abs(old.sum() - durations.sum()) >= 2) stale("$name has a different length")
    }

    /**
     * What was saved isn't this stream. Its files go; an instant start (which already handed the player the saved
     * playlists) can't carry on and fails so the player moves on.
     */
    private fun stale(reason: String) = synchronized(lock) {
        log("quick resume: the saved copy isn’t this stream ($reason); dropping it")
        // Segments, keys and init segments; the playlists are read fresh and replaced as they are fetched.
        folder.listFiles()?.forEach { if (it.name != "manifest.json" && !it.name.endsWith(".m3u8")) it.delete() }
        segmentFiles.clear()
        manifest.types.clear()
        manifest.played = null
        if (instant) fail("the saved copy isn’t this stream")
    }

    private fun fail(reason: String) {
        synchronized(lock) {
            if (failure != null) return
            failure = reason
        }
        log("quick resume: $reason")
    }

    // ── Downloading ──────────────────────────────────────────────────────

    /** The body and its Content-Type, or null when it can't be had. */
    private suspend fun download(url: String): Pair<ByteArray, String?>? {
        for (attempt in 0 until 3) {
            if (closed) return null
            val req = try {
                // The player always sent a browser User-Agent; hosts that refuse unknown clients would answer 403 to a default one.
                Request.Builder().url(url).header("User-Agent", userAgent).apply {
                    for ((k, v) in headers) try { header(k, v) } catch (_: IllegalArgumentException) { /* not a header OkHttp can send */ }
                }.build()
            } catch (_: IllegalArgumentException) {
                return null
            }
            val call = streamClient.newCall(req)
            synchronized(lock) { if (closed) return null; calls += call }
            try {
                val got = withContext(Dispatchers.IO) {
                    call.execute().use { res ->
                        when {
                            res.isSuccessful -> Pair(res.body.bytes(), res.header("Content-Type"))
                            // Not found, forbidden, expired: asking again won't change it.
                            res.code in 400..499 && res.code != 429 -> {
                                log("quick resume: host answered ${res.code} for ${url.substringAfterLast('/').substringBefore('?')}")
                                FINAL
                            }
                            else -> null
                        }
                    }
                }
                if (got === FINAL) return null
                if (got != null) return got
            } catch (_: Exception) {
                if (closed) return null
            } finally {
                synchronized(lock) { calls -= call }
            }
            delay(400L * (attempt + 1))
        }
        return null
    }

    // ── Disk ─────────────────────────────────────────────────────────────

    /**
     * Written under another name and then renamed, so a reader that finds the file never gets half of it (another
     * reader may look while it is being written). A file that can't be written is served anyway.
     */
    private fun writeAtomically(name: String, data: ByteArray) {
        val part = File(folder, "$name.part")
        try {
            part.writeBytes(data)
            if (!part.renameTo(File(folder, name))) part.delete()
        } catch (_: Exception) {
            part.delete()
        }
    }

    private fun scanFolder() = synchronized(lock) { folder.list()?.forEach { noteFile(it) } }

    /** Records a segment file ("v0-s12.ts") under its playlist. Holds [lock]. */
    private fun noteFile(file: String) {
        val m = SEGMENT_FILE.find(file) ?: return
        segmentFiles.getOrPut(m.groupValues[1]) { HashMap() }[m.groupValues[2].toInt()] = file
    }

    private fun isSubtitle(name: String) = synchronized(lock) { name.split('-', '.')[0] in subtitleStems }

    private fun writeManifest() {
        if (!store.persistent) return
        try { synchronized(lock) { store.writeManifest(entry, manifest) } } catch (_: Exception) { /* not worth failing for */ }
    }

    /** Deletes the segments the viewer has watched past (`keepBehind` segments before the playhead are kept). */
    private fun prune(before: Double, keepBehind: Int) = synchronized(lock) {
        for ((stem, list) in segmentFiles) {
            val lengths = manifest.durations["$stem.m3u8"]
            if (lengths.isNullOrEmpty()) continue
            val first = max(0, ResumeHls.segmentAt(before, lengths) - keepBehind)
            val it = list.entries.iterator()
            while (it.hasNext()) {
                val (number, file) = it.next()
                if (number < first) { File(folder, file).delete(); it.remove() }
            }
        }
    }

    // ── Playback progress ────────────────────────────────────────────────

    /** Called as the video plays: segments well behind the playhead are deleted so the folder stays small. */
    fun noteTime(seconds: Double) {
        lastPosition = seconds
        if (closed || seconds <= 0 || System.currentTimeMillis() - lastPrune < 8000) return
        lastPrune = System.currentTimeMillis()
        prune(seconds, 3)
    }

    /** Deleted from Settings while playing (or Quick Resume turned off): it carries on, and saves nothing. */
    override fun forget() { forgotten = true }

    /** Saves where the viewer is, in case the app is stopped before it can close the session. */
    fun checkpoint(position: Double, force: Boolean = false) {
        if (closed || forgotten || !store.persistent || (!force && System.currentTimeMillis() - lastCheckpoint < 15_000)) return
        lastCheckpoint = System.currentTimeMillis()
        entry = entry.copy(position = position, lastUsed = System.currentTimeMillis())
        store.update(entry)
        writeManifest()
    }

    private fun close() {
        closed = true
        val live = synchronized(lock) { calls.toList().also { calls.clear() } }
        for (c in live) c.cancel()
        scope.cancel()
    }

    /** The viewer left. Whatever is behind them goes; what is ahead stays for next time (when the store keeps things). */
    override fun finish(position: Double, duration: Double) {
        if (closed) return
        close()
        MediaLog.log("stream.close", mapOf("session" to id, "kind" to "hls", "fromHost" to fromHost, "fromCache" to fromCache))
        // Nothing is kept: the folder only let the readers of this playback share what was downloaded.
        if (!store.persistent) { store.release(entry); return }
        if (forgotten) return
        // Played to the end: nothing to resume.
        if (duration > 0 && position >= duration * 0.95) { store.remove(key); log("quick resume: finished, nothing kept"); return }
        if (position > 0) prune(position, 0)
        val played = manifest.played
        val lengths = if (played != null) manifest.durations[played] else null
        if (played == null || lengths.isNullOrEmpty()) { store.remove(key); return }
        val first = ResumeHls.segmentAt(max(0.0, position), lengths)
        val ahead = synchronized(lock) { segmentFiles[ResumeHls.stemOf(played)]?.keys?.count { it >= first } ?: 0 }
        if (ahead == 0) { store.remove(key); log("quick resume: nothing buffered ahead, nothing kept"); return }
        writeManifest()
        entry = entry.copy(position = position, lastUsed = System.currentTimeMillis(), bytes = folderSize(folder))
        store.update(entry)
        store.trimToSize(key)
        log("quick resume: kept $ahead segments (${"%.1f".format(entry.bytes / 1048576.0)} MB) from ${Math.round(position)} s; $fromCache from the saved copy, $fromHost from the host")
    }

    /** The saved copy is no good (it failed to play): delete it. */
    override fun discard() {
        if (!closed) close()
        if (store.persistent) store.remove(key) else store.release(entry)
    }

    private companion object {
        val SEGMENT_FILE = Regex("""^([^-]+)-s(\d+)\.""")
        /** A final answer from the host (marker inside [download]). */
        val FINAL = Pair(ByteArray(0), null as String?)
        fun safeHost(url: String) = try { java.net.URI(url).host ?: "?" } catch (_: Exception) { "?" }
    }
}

/**
 * The saved copy of `key`, when it can start playing at `position` without the network. With a store that keeps
 * nothing, never.
 */
fun canStartInstantly(store: ResumeStore, key: String, position: Double): Boolean {
    val entry = store.entry(key) ?: return false
    if (entry.kind != EntryKind.HLS) return false
    val folder = store.folder(entry)
    val manifest = store.readManifest(entry) ?: return false
    val played = manifest.played ?: return false
    if (manifest.durations[played].isNullOrEmpty()) return false
    if (!File(folder, manifest.master).exists() || !File(folder, played).exists()) return false
    val files = folder.list() ?: return false
    // The segment the viewer is in, for the picture and for any separate sound.
    val stems = listOf(ResumeHls.stemOf(played)) + manifest.durations.keys.filter { it.startsWith("r") }.map { ResumeHls.stemOf(it) }
    for (stem in stems) {
        val list = manifest.durations["$stem.m3u8"]
        if (list.isNullOrEmpty()) return false
        val wanted = "$stem-s${ResumeHls.segmentAt(position, list)}."
        if (files.none { it.startsWith(wanted) }) return false
    }
    return true
}
