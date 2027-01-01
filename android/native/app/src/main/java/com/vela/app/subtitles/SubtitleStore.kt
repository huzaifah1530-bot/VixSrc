// The `/sub/` route on the local media server: the Android half of the subtitle part of desktop/src/main/media/remux.ts
// (`remoteSubtitle`, `handle`'s `sub` branch).
//   /<secret>/sub/<id>.vtt?at=&ahead=&behind=&paused=1
//
// The renderer treats a subtitle address starting with `http://127.0.0.1:` as local (Player.tsx, `const local`): it adds
// where the viewer is to the query and asks again every 3 s while the text says `NOTE vela-incomplete`. That is why a
// downloaded subtitle is served from here rather than handed to the page as text.
//
// What a track's text is stays in the page, where desktop's code for it runs (subtitles/thirdParty.ts downloads it,
// subtitles/sync.ts retimes it for the viewer's position on every request). So a request for a track is answered one
// of two ways:
// - The page has said the text can't change (`put`): it is served from here, without asking.
// - Otherwise the page is asked (`asker`, a Capacitor event) with the request's query exactly as sent, and its answer is
//   served. The page runs desktop's own `RemoteSubtitle.text(view)` for it, so the bytes are the ones desktop would
//   send for the same track and query.
//
// Answers match desktop's: 404 for an unknown or dropped track, 502 when the text couldn't be had (the download failed,
// or the page didn't answer in time), else 200 `text/vtt; charset=utf-8` with its length. The Host check, CORS headers,
// OPTIONS and the method check are MediaServer's.
package com.vela.app.subtitles

import com.vela.app.media.Exchange
import com.vela.app.media.MediaServer
import java.security.SecureRandom
import java.util.Base64
import java.util.concurrent.CompletableFuture
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit
import java.util.concurrent.TimeoutException
import java.util.concurrent.atomic.AtomicLong

/** A request the page must answer: which track, and the query as the renderer sent it (`at=…&ahead=…`). */
class SubtitleAsk(val request: String, val id: String, val query: String)

/** The page's answer. `text` null with `missing` means the page doesn't know the track (404); otherwise failed (502). */
class SubtitleAnswer(val text: String?, val missing: Boolean = false)

object SubtitleStore {
    /** The same pattern desktop matches the whole request target against (remux.ts `handle`). */
    private val ROUTE = Regex("""^/([\w-]+)/sub/([\w-]+)\.vtt(?:\?([\w=&.-]*))?$""")
    private const val TYPE = "text/vtt; charset=utf-8"

    private class Track {
        /** Set once the text can't change any more; null means "ask the page". */
        @Volatile var text: String? = null
    }

    private val tracks = ConcurrentHashMap<String, Track>()
    private val pending = ConcurrentHashMap<String, CompletableFuture<SubtitleAnswer>>()
    private val counter = AtomicLong()
    private val random = SecureRandom()
    @Volatile private var started = false

    /**
     * Asks the page for a track's text. Set by VelaSubsPlugin (a Capacitor event); null when there is no page to ask,
     * which answers 502 at once.
     */
    @Volatile var asker: ((SubtitleAsk) -> Unit)? = null

    /**
     * How long a request waits for the page. The first request of a SubDL track includes its download (15 s timeout on
     * desktop) and unpacking, so this is longer than that. The renderer asks again 5 s after a failure.
     */
    @Volatile var answerTimeoutMs = 30_000L

    @Synchronized
    private fun start() {
        if (started) return
        MediaServer.route(::handle)
        started = true
    }

    /** A new track: its id and address (`http://127.0.0.1:<port>/<secret>/sub/<id>.vtt`). Starts the server if needed. */
    fun open(): Pair<String, String> {
        start()
        // Desktop: randomBytes(9).toString('base64url').
        val id = ByteArray(9).also { random.nextBytes(it) }.let { Base64.getUrlEncoder().withoutPadding().encodeToString(it) }
        tracks[id] = Track()
        return id to "${MediaServer.base()}/sub/$id.vtt"
    }

    /** The track's text is final: later requests are served from here without asking the page. */
    fun put(id: String, text: String): Boolean {
        val t = tracks[id] ?: return false
        t.text = text
        return true
    }

    /** The page's answer to request `request`. Unknown requests (timed out already) are ignored. */
    fun answer(request: String, answer: SubtitleAnswer) {
        pending.remove(request)?.complete(answer)
    }

    /** Forgets tracks: their addresses answer 404 from now on. */
    fun drop(ids: Collection<String>) { for (id in ids) tracks.remove(id) }

    /** Forgets every track (the player closed, or the page started again and knows none of them). */
    fun clear() { tracks.clear() }

    fun isKnown(id: String) = tracks.containsKey(id)

    /** Runs on a connection thread. False for paths that aren't `/sub/` addresses, so other routes are tried. */
    private fun handle(ex: Exchange): Boolean {
        val m = ROUTE.matchEntire(ex.target) ?: return false
        val track = if (m.groupValues[1] == MediaServer.secret) tracks[m.groupValues[2]] else null
        if (track == null) { ex.respond(404, emptyMap(), 0); return true }
        val body: String = track.text ?: run {
            val a = ask(m.groupValues[2], m.groupValues[3])
            when {
                a.text != null -> a.text
                a.missing -> { ex.respond(404, emptyMap(), 0); return true }
                else -> { ex.respond(502, emptyMap(), 0); return true }
            }
        }
        // The track may have been dropped while the page answered: desktop checks only on arrival, and so does this.
        val bytes = body.toByteArray(Charsets.UTF_8)
        ex.respond(200, mapOf("Content-Type" to TYPE), bytes.size.toLong())
        if (ex.method != "HEAD") { ex.write(bytes); ex.end() }
        return true
    }

    private fun ask(id: String, query: String): SubtitleAnswer {
        val send = asker ?: return SubtitleAnswer(null)
        val request = "r${counter.incrementAndGet()}"
        val future = CompletableFuture<SubtitleAnswer>()
        pending[request] = future
        return try {
            send(SubtitleAsk(request, id, query))
            future.get(answerTimeoutMs, TimeUnit.MILLISECONDS)
        } catch (_: TimeoutException) {
            SubtitleAnswer(null)
        } catch (_: Exception) {
            SubtitleAnswer(null)
        } finally {
            pending.remove(request)
        }
    }
}
