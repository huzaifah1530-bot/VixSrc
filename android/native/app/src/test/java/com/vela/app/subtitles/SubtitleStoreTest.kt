package com.vela.app.subtitles

import com.vela.app.media.MediaServer
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.util.Collections
import java.util.concurrent.TimeUnit
import kotlin.concurrent.thread

/**
 * The `/sub/` route against desktop's remux.ts `handle`: the address shape the renderer polls, the page asked with the
 * query exactly as sent, its text served byte for byte as `text/vtt; charset=utf-8`, and desktop's 404 / 502 answers.
 */
class SubtitleStoreTest {
    private val client = OkHttpClient.Builder().readTimeout(30, TimeUnit.SECONDS).retryOnConnectionFailure(false).build()
    private val asks: MutableList<SubtitleAsk> = Collections.synchronizedList(ArrayList())

    class Got(val status: Int, val body: ByteArray, val headers: okhttp3.Headers) { val text get() = body.toString(Charsets.UTF_8) }

    private fun call(url: String, method: String = "GET", host: String? = null): Got {
        val body = if (method == "POST") ByteArray(0).toRequestBody() else null
        val req = Request.Builder().url(url).method(method, body).apply { if (host != null) header("Host", host) }.build()
        client.newCall(req).execute().use { return Got(it.code, it.body.bytes(), it.headers) }
    }

    /** The page: answers every request on another thread, as the WebView would, with `reply(ask)`. */
    private fun page(reply: (SubtitleAsk) -> SubtitleAnswer) {
        SubtitleStore.asker = { ask -> asks += ask; thread { SubtitleStore.answer(ask.request, reply(ask)) } }
    }

    @Before fun setUp() { SubtitleStore.answerTimeoutMs = 30_000; asks.clear() }
    @After fun tearDown() { SubtitleStore.asker = null; SubtitleStore.clear() }

    private val vtt = "WEBVTT\n\nNOTE vela-sync-pending\n\n00:00:01.000 --> 00:00:02.500\nCafé, naïve — “quoted” 日本\n\nNOTE vela-incomplete\n"

    @Test fun addressIsLocalAndPolled() {
        val (id, url) = SubtitleStore.open()
        assertEquals("http://127.0.0.1:${MediaServer.port}/${MediaServer.secret}/sub/$id.vtt", url)
        // What Player.tsx checks before it adds ?at=… and polls.
        assertTrue(url.startsWith("http://127.0.0.1:"))
        assertTrue(Regex("^[\\w-]{12}$").matches(id))
    }

    @Test fun pageAnswersWithQueryAsSent() {
        page { SubtitleAnswer(vtt) }
        val (id, url) = SubtitleStore.open()
        val got = call("$url?at=754&ahead=31.5&behind=12.0&paused=1")
        assertEquals(200, got.status)
        assertEquals("text/vtt; charset=utf-8", got.headers["Content-Type"])
        assertEquals(vtt.toByteArray(Charsets.UTF_8).size.toString(), got.headers["Content-Length"])
        assertEquals(vtt, got.text)
        assertTrue(got.text.contains("NOTE vela-incomplete"))
        assertEquals("*", got.headers["Access-Control-Allow-Origin"])
        assertEquals("no-store", got.headers["Cache-Control"])
        assertEquals(1, asks.size)
        assertEquals(id, asks[0].id)
        assertEquals("at=754&ahead=31.5&behind=12.0&paused=1", asks[0].query)
        // No query at all: the page gets an empty one (desktop `sub[3] ?? ''`).
        call(url)
        assertEquals("", asks[1].query)
    }

    @Test fun eachRequestGetsItsOwnAnswer() {
        page { SubtitleAnswer("WEBVTT\n\nNOTE ${it.query}\n") }
        val (_, url) = SubtitleStore.open()
        val results = Collections.synchronizedMap(HashMap<Int, String>())
        (1..8).map { n -> thread { results[n] = call("$url?at=$n").text } }.forEach { it.join() }
        for (n in 1..8) assertEquals("WEBVTT\n\nNOTE at=$n\n", results[n])
    }

    @Test fun headHasLengthNoBody() {
        page { SubtitleAnswer(vtt) }
        val (_, url) = SubtitleStore.open()
        val got = call(url, "HEAD")
        assertEquals(200, got.status)
        assertEquals(vtt.toByteArray(Charsets.UTF_8).size.toString(), got.headers["Content-Length"])
        assertEquals(0, got.body.size)
    }

    @Test fun finalTextIsServedWithoutAsking() {
        page { SubtitleAnswer("asked") }
        val (id, url) = SubtitleStore.open()
        assertTrue(SubtitleStore.put(id, vtt))
        assertEquals(vtt, call("$url?at=5&ahead=0.0&behind=0.0").text)
        assertEquals(0, asks.size)
    }

    @Test fun unknownWrongSecretAndDroppedAre404() {
        page { SubtitleAnswer(vtt) }
        val (id, url) = SubtitleStore.open()
        val base = "http://127.0.0.1:${MediaServer.port}"
        assertEquals(404, call("$base/${MediaServer.secret}/sub/nosuchtrack.vtt").status)
        assertEquals(404, call("$base/not-the-secret/sub/$id.vtt").status)
        // The page no longer knows the track (it started again): 404, as desktop for a disposed one.
        page { SubtitleAnswer(null, missing = true) }
        assertEquals(404, call(url).status)
        page { SubtitleAnswer(vtt) }
        SubtitleStore.drop(listOf(id))
        assertEquals(404, call(url).status)
        assertEquals(1, asks.size)
    }

    @Test fun queryOutsideDesktopsPatternIsNotAnswered() {
        page { SubtitleAnswer(vtt) }
        val (_, url) = SubtitleStore.open()
        // Desktop's pattern allows only [\w=&.-] in the query; anything else falls through to 404.
        assertEquals(404, call("$url?at=1%202").status)
        assertEquals(404, call("$url?at=1+2").status)
        assertEquals(0, asks.size)
    }

    @Test fun failedTimedOutOrNoPageAre502() {
        val (_, url) = SubtitleStore.open()
        page { SubtitleAnswer(null) }
        assertEquals(502, call(url).status)
        SubtitleStore.asker = null
        assertEquals(502, call(url).status)
        SubtitleStore.answerTimeoutMs = 300
        SubtitleStore.asker = { asks += it }
        assertEquals(502, call(url).status)
        // A late answer to a request that already timed out is ignored.
        SubtitleStore.answer(asks.last().request, SubtitleAnswer(vtt))
        page { SubtitleAnswer(vtt) }
        assertEquals(200, call(url).status)
    }

    @Test fun onlyThisAppsRequests() {
        page { SubtitleAnswer(vtt) }
        val (_, url) = SubtitleStore.open()
        assertEquals(403, call(url, host = "localhost:${MediaServer.port}").status)
        assertEquals(403, call(url, host = "evil.test").status)
        assertEquals(204, call(url, "OPTIONS").status)
        assertEquals(405, call(url, "POST").status)
        assertEquals(0, asks.size)
    }

    @Test fun putForUnknownTrackIsRefused() {
        assertEquals(false, SubtitleStore.put("nosuchtrack", vtt))
        assertNull(SubtitleStore.asker)
    }
}
