// A plain file from a server (an MP4 or WebM link from VixSrc, an anime server and the rest) playing through the
// local server. Desktop plays these through Quick Resume's FileCacheSession when it is on, and straight from the host
// when it is off (desktop/src/main/resumeCache/files.ts `beginServerFile`). Android always does the first, because
// the WebView can't send the stream's Referer, Origin and User-Agent, and because the player, the hidden
// auto-captions player and the segment reader must share one download.
//
// The chain is desktop's for Torrentio files with Quick Resume on (media-pipeline.md 1.2):
//
//   WebView / Media3 / readers ─▶ byte cache (FileCache, /f/<id>/video.<ext>?for=…) ─▶ this session (/u/<id>) ─▶ host
//
// The byte cache turns every reader's range request into bounded upstream requests of 2–16 MB and keeps the blocks, so
// nothing is fetched twice. This session is the cache's upstream: it forwards each request to the host with the
// stream's headers, the way desktop's FileCacheSession does with its `origin`. Phase 5 puts Quick Resume's recording
// here, where desktop has it; until then nothing is kept when the session ends.
package com.vela.app.media

import kotlinx.coroutines.TimeoutCancellationException
import okhttp3.Call
import okhttp3.OkHttpClient
import okhttp3.Request
import java.io.IOException
import java.util.concurrent.TimeUnit

/**
 * The host's answers for the byte cache's requests. No total timeout (a 16 MB request on a slow line takes a while);
 * a host that stops sending for 30 s is dropped, and the cache's own 10 s stall rule normally gets there first.
 */
internal val relayClient: OkHttpClient = OkHttpClient.Builder()
    .connectTimeout(15, TimeUnit.SECONDS).readTimeout(30, TimeUnit.SECONDS).callTimeout(0, TimeUnit.MILLISECONDS)
    .build()

class ServerFileSession(
    private val store: ResumeStore,
    override val key: String,
    position: Double,
    origin: String,
    headers: Map<String, String>,
    /** mp4 / mkv / webm, from the renderer's `fileFormat`: the end of the local address, so the player can tell. */
    val format: String,
    private val userAgent: String = DESKTOP_UA,
) : StreamSession {
    override val id = sessionId()
    private var entry: CacheEntry = store.open(key, EntryKind.FILE, position)
    @Volatile private var origin: String = origin
    @Volatile private var headers: Map<String, String> = headers
    @Volatile private var failure: String? = null
    @Volatile private var closed = false
    @Volatile private var forgotten = false
    @Volatile override var lastPosition: Double = position
    @Volatile private var bufferedTo: Double = position
    private val calls = HashSet<Call>()
    /** The byte cache's handle, once the file has answered. */
    @Volatile var cache: CacheHandle? = null
        private set

    override val failureReason get() = failure

    /** What the byte cache reads instead of the host. */
    val relayUrl get() = "${MediaServer.base()}/u/$id"

    /**
     * The byte cache's identity for this file: the episode and the address without its query, so a reload that
     * hands out a new token keeps what was downloaded, and another server's file for the same episode doesn't.
     */
    val cacheKey: String get() = "server|$key|" + origin.substringBefore('?').substringBefore('#')

    /**
     * Opens the file in the byte cache (its first answer tells the size) and returns the player's address. Null when
     * the file can't be had; the reason is in [failureReason] and the session answers 502 from then on.
     */
    suspend fun open(): String? {
        return try {
            val handle = FileCache.open(relayUrl, cacheKey, "video.$format")
            cache = handle
            handle.url("play")
        } catch (e: Exception) {
            fail(when {
                e is UpstreamError && e.status in setOf(401, 403) -> "the server refused the file (HTTP ${e.status})"
                e is UpstreamError && e.status in setOf(404, 410) -> "the server no longer has the file (HTTP ${e.status})"
                e is TimeoutCancellationException -> "the file took too long to answer"
                else -> e.message ?: "the file couldn’t be reached"
            })
            null
        }
    }

    private fun fail(reason: String) {
        if (failure != null) return
        failure = reason
        MediaLog.log("resume", mapOf("session" to id, "message" to "quick resume: $reason"))
    }

    /** The file's real address, for a session that started from the saved copy (Phase 5), or a new link. */
    fun attachOrigin(url: String, headers: Map<String, String>) {
        origin = url
        this.headers = headers
    }

    /** Where the viewer is (`t`) and how far the player has the video (`e`). Phase 5 decides what to keep from it. */
    fun note(t: Double, e: Double) {
        if (!t.isFinite() || t < 0) return
        lastPosition = t
        bufferedTo = maxOf(if (e.isFinite()) e else t, t)
    }

    /** A fresh session has nothing saved: no warning is ever needed for it. */
    override fun status() = StreamStatus(0.0, 0.0, failure == null, null, failure, false)

    override fun forget() { forgotten = true }

    private fun close() {
        closed = true
        val live = synchronized(calls) { calls.toList().also { calls.clear() } }
        for (c in live) c.cancel()
    }

    override fun finish(position: Double, duration: Double) {
        if (closed) return
        close()
        MediaLog.log("stream.close", mapOf("session" to id, "kind" to "file", "position" to position))
        // Nothing is kept until Quick Resume comes to Android. The cached blocks stay with the byte cache, which drops
        // them when the player closes (FileCache.release); a reload of the same file finds them there.
        store.release(entry)
    }

    override fun discard() {
        if (!closed) close()
        if (store.persistent) store.remove(key) else store.release(entry)
    }

    /**
     * `/<secret>/u/<id>`: one of the byte cache's requests, forwarded to the host with the stream's headers. The status,
     * Content-Range, Content-Length and Content-Type come back as the host sent them, so the cache judges the answer
     * (206 with the right start, a dead link, a server that ignores ranges) exactly as it would the host's own.
     */
    internal fun relay(ex: Exchange) {
        if (closed) { ex.respond(404, emptyMap(), 0); return }
        val req = try {
            Request.Builder().url(origin).header("User-Agent", userAgent).apply {
                for ((k, v) in headers) try { header(k, v) } catch (_: IllegalArgumentException) { /* not a header OkHttp can send */ }
                ex.header("range")?.let { header("Range", it) }
                // OkHttp asks for gzip by default, which breaks byte ranges.
                header("Accept-Encoding", "identity")
            }.build()
        } catch (_: IllegalArgumentException) {
            ex.respond(502, emptyMap(), 0); return
        }
        val call = relayClient.newCall(req)
        synchronized(calls) { if (closed) { ex.respond(404, emptyMap(), 0); return }; calls += call }
        try {
            call.execute().use { up ->
                val out = HashMap<String, String>()
                for (h in listOf("Content-Type", "Content-Range", "Accept-Ranges")) up.header(h)?.let { out[h] = it }
                if (up.code >= 400) MediaLog.log("resume", mapOf("session" to id, "message" to "quick resume: the file answered ${up.code}"))
                ex.respond(up.code, out, up.header("Content-Length")?.toLongOrNull())
                if (ex.method == "HEAD") return
                val buf = ByteArray(64 * 1024)
                val body = up.body.byteStream()
                while (true) {
                    val n = body.read(buf)
                    if (n < 0) break
                    ex.write(buf, 0, n)
                }
                ex.end()
            }
        } catch (_: IOException) {
            // The host can't be reached (an HTTP error, not a cut-off answer, when nothing was sent yet), or the cache
            // hung up: either way this answer is over.
            if (!ex.headersSent) try { ex.respond(502, emptyMap(), 0) } catch (_: IOException) {}
            else ex.abort()
        } finally {
            synchronized(calls) { calls -= call }
        }
    }
}
