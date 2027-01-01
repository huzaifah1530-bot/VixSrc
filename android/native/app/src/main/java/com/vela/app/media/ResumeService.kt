// The stream sessions and their routes on the local server: a port of desktop/src/main/resumeCache/service.ts.
//   /<secret>/<id>/<name>        an HLS stream's playlists and segments ([HlsSession])
//   /<secret>/u/<id>             a server file's bytes, for the byte cache only ([ServerFileSession.relay])
//   /<secret>/f/<id>/video.<ext> the player's address for a server file: the byte cache's own route (FileCache)
//
// The CORS headers, `Access-Control-Expose-Headers`, `Cache-Control: no-store` and the Host check are MediaServer's,
// the same as for the byte cache.
package com.vela.app.media

import kotlinx.coroutines.runBlocking
import java.io.File
import java.util.concurrent.ConcurrentHashMap

class StartedSession(val id: String, val url: String)

/**
 * The playing stream's Referer / Origin / User-Agent, from `setPlaybackHeaders` (desktop network.ts adds them to every
 * xhr/media request the page makes to a host that isn't local or TMDB). On Android the media itself never goes from
 * the page to a host: the sessions get the same headers from `begin` / `beginFile`. What's left is the page's other
 * requests to the stream's host while it plays (a server's own subtitle files, for one); whatever intercepts those
 * (VelaIntercept, PLAN-android.md Part 2) reads them here. Null when nothing is playing.
 */
object PlaybackHeaders {
    @Volatile var current: Map<String, String>? = null
}

object ResumeService {
    private val sessions = ConcurrentHashMap<String, StreamSession>()
    /** Folders for the sessions while they play (the app's cache folder, wiped at start). */
    @Volatile var root: File = File(System.getProperty("java.io.tmpdir"), "vela-stream")
    /** Tests stream from 127.0.0.1, which the app itself never hands to a session. */
    @Volatile var allowLocalOrigins = false
    @Volatile private var store: TransientStore? = null
    @Volatile private var started = false

    private val HLS_ROUTE = Regex("""^/([\w-]+)/([\w-]+)/([\w.-]+)$""")
    private val RELAY_ROUTE = Regex("""^/([\w-]+)/u/([\w-]+)$""")

    /**
     * Until Quick Resume comes to Android every session keeps nothing. Phase 5 picks a persistent store here when the
     * setting is on.
     */
    private fun storeFor(): ResumeStore = store ?: synchronized(this) { store ?: TransientStore(root).also { it.wipe(); store = it } }

    @Synchronized
    private fun start() {
        if (started) return
        MediaServer.route(::handle)
        MediaServer.ensure()
        started = true
    }

    /** Whether `url` is one of this app's own local addresses (already through the local server). */
    private fun isLocal(url: String): Boolean {
        if (allowLocalOrigins) return false
        val host = try { java.net.URI(url).host } catch (_: Exception) { null } ?: return false
        return host == "127.0.0.1" || host == "localhost"
    }

    private val HTTP = Regex("^https?://", RegexOption.IGNORE_CASE)

    // ── HLS ──────────────────────────────────────────────────────────────

    /**
     * Starts playing `url` (an HLS stream) through a session. Desktop refuses addresses that don't look like HLS and
     * plays them directly; here the renderer has already decided it is HLS (`format === 'hls'` or the address), and
     * playing directly would lose the stream's headers, so any http(s) address is taken. Null only for an address
     * that is already local, or not http(s).
     */
    fun begin(key: String, url: String, headers: Map<String, String>, position: Double, source: String?): StartedSession? {
        if (!HTTP.containsMatchIn(url) || isLocal(url)) return null
        start()
        end(key)
        val session = HlsSession(storeFor(), key, instant = false, position = position, origin = url, headers = headers, source = source)
        sessions[session.id] = session
        MediaLog.log("stream.open", mapOf("session" to session.id, "kind" to "hls", "host" to hostOf(url)))
        return StartedSession(session.id, hlsUrl(session))
    }

    /** The saved copy of `key`, playing at once. Nothing is saved on Android until Phase 5: always null. */
    fun instant(key: String, position: Double): StartedSession? {
        if (!canStartInstantly(storeFor(), key, position)) return null
        start()
        end(key)
        val session = HlsSession(storeFor(), key, instant = true, position = position)
        sessions[session.id] = session
        return StartedSession(session.id, hlsUrl(session))
    }

    private fun hlsUrl(s: HlsSession) = "${MediaServer.base()}/${s.id}/${ResumeHls.MASTER_NAME}"

    // ── Files ────────────────────────────────────────────────────────────

    /**
     * Starts playing a server file through the byte cache. Waits for the file's first answer (its size). When the file
     * can't be had, the session still comes back, with an address that answers 502, so the player reports the error
     * and moves on instead of reading the host without its headers.
     */
    suspend fun beginFile(key: String, url: String, headers: Map<String, String>, position: Double, format: String?): StartedSession? {
        if (!HTTP.containsMatchIn(url) || isLocal(url)) return null
        start()
        end(key)
        val ext = format?.takeIf { Regex("^[a-z0-9]{2,4}$").matches(it) && it != "hls" } ?: "mp4"
        val session = ServerFileSession(storeFor(), key, position, url, headers, ext)
        sessions[session.id] = session
        MediaLog.log("stream.open", mapOf("session" to session.id, "kind" to "file", "host" to hostOf(url)))
        val played = session.open() ?: "${MediaServer.base()}/${session.id}/video.$ext"
        return StartedSession(session.id, played)
    }

    // ── Either kind ──────────────────────────────────────────────────────

    /** The stream's or file's real address, for a session that started from the saved copy (or a new link). */
    fun attach(id: String, url: String, headers: Map<String, String>, source: String?) {
        when (val s = sessions[id]) {
            is HlsSession -> s.attachOrigin(url, headers, source)
            is ServerFileSession -> s.attachOrigin(url, headers)
            else -> {}
        }
    }

    /** Where the viewer is (`t`) and how far the player has the video buffered (`e`). */
    fun note(id: String, t: Double, e: Double = t) {
        when (val s = sessions[id]) {
            is HlsSession -> { s.noteTime(t); if (t > 1) s.checkpoint(t) }
            is ServerFileSession -> s.note(t, e)
            else -> {}
        }
    }

    fun status(id: String): StreamStatus? = sessions[id]?.status()

    /** The viewer deleted a copy, or all of them, or turned Quick Resume off: anything playing saves nothing more. */
    fun forget(match: (String) -> Boolean) { for (s in sessions.values) if (match(s.key)) s.forget() }

    fun failure(id: String): String? = sessions[id]?.failureReason

    /** The viewer left (or the stream was replaced). */
    fun finish(id: String, position: Double, duration: Double) {
        val s = sessions.remove(id) ?: return
        s.finish(position, duration)
    }

    /** The session couldn't play the stream: forget any saved copy. */
    fun discard(id: String) {
        val s = sessions.remove(id) ?: return
        s.discard()
    }

    /** Ends any session still open for `key` (a new one replaces it). */
    private fun end(key: String) {
        for ((id, s) in sessions) if (s.key == key) finish(id, s.lastPosition, 0.0)
    }

    /** Every session ends where the viewer last was (the app is going away, and tests). */
    fun finishAll() { for ((id, s) in sessions) finish(id, s.lastPosition, 0.0) }

    internal fun session(id: String): StreamSession? = sessions[id]

    private fun hostOf(url: String) = try { java.net.URI(url).host ?: "?" } catch (_: Exception) { "?" }

    // ── Routes ───────────────────────────────────────────────────────────

    /** Runs on a connection thread. False for paths this doesn't own, so the next route is tried. */
    private fun handle(ex: Exchange): Boolean {
        val path = ex.target.substringBefore('?')
        RELAY_ROUTE.matchEntire(path)?.let { m ->
            if (m.groupValues[1] != MediaServer.secret) return false
            val s = sessions[m.groupValues[2]] as? ServerFileSession ?: run { ex.respond(404, emptyMap(), 0); return true }
            s.relay(ex)
            return true
        }
        val m = HLS_ROUTE.matchEntire(path) ?: return false
        if (m.groupValues[1] != MediaServer.secret) return false
        // `/<secret>/f/<id>` and `/<secret>/sub/<id>.vtt` belong to other routes.
        if (m.groupValues[2] == "f" || m.groupValues[2] == "sub") return false
        val s = sessions[m.groupValues[2]] ?: return false
        if (s is ServerFileSession) {
            // A file that never answered: an HTTP error, so the player gives up on it at once.
            ex.respond(502, emptyMap(), 0)
            return true
        }
        val fetched = runBlocking { (s as HlsSession).resource(m.groupValues[3]) }
        if (fetched == null) { ex.respond(502, emptyMap(), 0); return true }
        ex.respond(200, mapOf("Content-Type" to fetched.type), fetched.data.size.toLong())
        if (ex.method != "HEAD") { ex.write(fetched.data); ex.end() }
        return true
    }
}
