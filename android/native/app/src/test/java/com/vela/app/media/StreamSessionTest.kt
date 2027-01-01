package com.vela.app.media

import kotlinx.coroutines.runBlocking
import okhttp3.OkHttpClient
import okhttp3.Request
import org.junit.After
import org.junit.AfterClass
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.BeforeClass
import org.junit.Test
import java.io.BufferedInputStream
import java.io.File
import java.io.IOException
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.nio.file.Files
import java.util.Collections
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger

/**
 * Other servers' streams through the local server (ResumeService, HlsSession, ServerFileSession), against a fake
 * stream host on a raw socket: playlists come back with local names, every file crosses the network once even when
 * two readers ask at the same moment, the stream's headers reach the host, a dead host is an HTTP 502, and only this
 * app's own requests are answered.
 */
class StreamSessionTest {
    companion object {
        private val root = Files.createTempDirectory("vela-stream-test-").toFile()
        private const val FILE_SIZE = 6 * 1024 * 1024 + 777

        @JvmStatic @BeforeClass fun setUp() {
            MediaLog.quiet = System.getenv("VELA_CACHE_LOG") == null
            ResumeService.root = File(root, "stream")
            ResumeService.allowLocalOrigins = true
            CacheSettings.root = File(root, "cache")
            CacheSettings.minFreeBytes = 0
        }

        @JvmStatic @AfterClass fun tearDown() {
            ResumeService.finishAll()
            FileCache.release()
            ResumeService.allowLocalOrigins = false
            root.deleteRecursively()
        }

        fun segment(name: String) = ByteArray(300_000) { (it * 31 + name.hashCode()).toByte() }
        fun fileByte(i: Long): Byte = (((i * 2654435761L) and 0xffffffffL) ushr 24).toByte()
    }

    @After fun end() { ResumeService.finishAll(); FileCache.release() }

    /** A stream host: a master, a media playlist with a key and an init segment, segments, a file with byte ranges. */
    class Host {
        private val server = ServerSocket(0, 50, InetAddress.getByName("127.0.0.1"))
        val origin = "http://127.0.0.1:${server.localPort}"
        /** Path (without query) → times asked. */
        val hits = ConcurrentHashMap<String, AtomicInteger>()
        val headers: MutableList<Map<String, String>> = Collections.synchronizedList(ArrayList())
        val ranges: MutableList<String> = Collections.synchronizedList(ArrayList())
        @Volatile var status = 0
        @Volatile var segmentDelayMs = 0L
        @Volatile var live = false

        val master get() = listOf(
            "#EXTM3U",
            "#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID=\"a\",NAME=\"English\",URI=\"$origin/hls/audio/en.m3u8?tok=1\"",
            "#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID=\"s\",NAME=\"English\",URI=\"subs/en.m3u8\"",
            "#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=1920x1080,AUDIO=\"a\",SUBTITLES=\"s\"",
            "v/index.m3u8?tok=1",
        ).joinToString("\n")

        val media get() = (listOf(
            "#EXTM3U", "#EXT-X-TARGETDURATION:4",
            "#EXT-X-KEY:METHOD=AES-128,URI=\"/keys/k1?tok=1\",IV=0x00000000000000000000000000000001",
            "#EXT-X-MAP:URI=\"init.mp4\"",
            "#EXTINF:4.0,", "seg0.m4s?sig=a",
            "#EXTINF:4.0,", "$origin/hls/v/seg1.m4s?sig=b",
            "#EXTINF:2.5,", "seg2.m4s",
        ) + if (live) emptyList() else listOf("#EXT-X-ENDLIST")).joinToString("\n")

        val audio = listOf("#EXTM3U", "#EXTINF:4.0,", "a0.aac", "#EXT-X-ENDLIST").joinToString("\n")
        val subs = listOf("#EXTM3U", "#EXTINF:10.5,", "en0.vtt", "#EXT-X-ENDLIST").joinToString("\n")

        init {
            Thread {
                while (!server.isClosed) {
                    val c = try { server.accept() } catch (_: IOException) { break }
                    Thread { try { serve(c) } catch (_: Exception) {} finally { c.close() } }.apply { isDaemon = true }.start()
                }
            }.apply { isDaemon = true }.start()
        }

        fun close() = server.close()
        fun count(path: String) = hits[path]?.get() ?: 0

        private fun serve(c: Socket) {
            val input = BufferedInputStream(c.getInputStream())
            val h = HashMap<String, String>()
            val line = StringBuilder()
            var request = ""
            while (true) {
                val b = input.read()
                if (b < 0) return
                if (b == '\n'.code) {
                    val l = line.toString().trimEnd('\r')
                    line.setLength(0)
                    if (l.isEmpty()) break
                    if (request.isEmpty()) request = l
                    else l.indexOf(':').takeIf { it > 0 }?.let { h[l.substring(0, it).lowercase()] = l.substring(it + 1).trim() }
                } else line.append(b.toChar())
            }
            val path = request.split(' ')[1].substringBefore('?')
            hits.getOrPut(path) { AtomicInteger() }.incrementAndGet()
            headers += h
            val out = c.getOutputStream()
            fun send(code: Int, type: String, body: ByteArray, extra: String = "") {
                out.write("HTTP/1.1 $code X\r\nContent-Type: $type\r\nContent-Length: ${body.size}\r\n${extra}Connection: close\r\n\r\n".toByteArray())
                out.write(body)
                out.flush()
            }
            if (status != 0) { send(status, "text/plain", ByteArray(0)); return }
            when {
                path == "/hls/master.m3u8" -> send(200, "application/x-mpegurl", master.toByteArray())
                path == "/hls/v/index.m3u8" -> send(200, "application/x-mpegurl", media.toByteArray())
                path == "/hls/audio/en.m3u8" -> send(200, "application/x-mpegurl", audio.toByteArray())
                path == "/hls/subs/en.m3u8" -> send(200, "application/x-mpegurl", subs.toByteArray())
                path == "/keys/k1" -> send(200, "application/octet-stream", ByteArray(16) { it.toByte() })
                path.startsWith("/hls/") -> {
                    if (segmentDelayMs > 0) Thread.sleep(segmentDelayMs)
                    send(200, "video/iso.segment", segment(path.substringAfterLast('/')))
                }
                path == "/file.mp4" -> {
                    val range = h["range"] ?: ""
                    ranges += range
                    val m = Regex("""^bytes=(\d+)-(\d*)$""").matchEntire(range)
                    if (m == null) { send(200, "video/mp4", ByteArray(FILE_SIZE) { fileByte(it.toLong()) }); return }
                    val start = m.groupValues[1].toLong()
                    val end = if (m.groupValues[2].isNotEmpty()) minOf(m.groupValues[2].toLong(), FILE_SIZE - 1L) else FILE_SIZE - 1L
                    send(206, "video/mp4", ByteArray((end - start + 1).toInt()) { fileByte(start + it) }, "Content-Range: bytes $start-$end/$FILE_SIZE\r\n")
                }
                else -> send(404, "text/plain", ByteArray(0))
            }
        }
    }

    class Got(val status: Int, val body: ByteArray, val headers: okhttp3.Headers) { val text get() = body.toString(Charsets.UTF_8) }

    private val client = OkHttpClient.Builder().readTimeout(60, TimeUnit.SECONDS).retryOnConnectionFailure(false).build()

    private fun get(url: String, range: String? = null, host: String? = null): Got {
        val req = Request.Builder().url(url).apply { if (range != null) header("Range", range); if (host != null) header("Host", host) }.build()
        client.newCall(req).execute().use { return Got(it.code, it.body.bytes(), it.headers) }
    }

    private val streamHeaders = mapOf("Referer" to "https://vixsrc.test/embed/1", "Origin" to "https://vixsrc.test", "User-Agent" to "Stream UA/1.0")

    private fun beginHls(host: Host, key: String = "movie:1") =
        ResumeService.begin(key, "${host.origin}/hls/master.m3u8?tok=1", streamHeaders, 0.0, "tmdb|vixsrc|Auto||")!!

    private fun local(started: StartedSession, name: String) = started.url.substringBeforeLast('/') + "/" + name

    @Test fun playlistsComeBackWithLocalNamesAndTheByteCacheHeaders() {
        val host = Host()
        val s = beginHls(host)
        assertTrue(s.url, s.url.matches(Regex("""^http://127\.0\.0\.1:\d+/[\w-]+/[\w-]+/m\.m3u8$""")))
        val master = get(s.url)
        assertEquals(200, master.status)
        assertEquals("application/vnd.apple.mpegurl", master.headers["Content-Type"])
        assertEquals("no-store", master.headers["Cache-Control"])
        assertEquals("*", master.headers["Access-Control-Allow-Origin"])
        assertEquals("content-length, content-range, accept-ranges", master.headers["Access-Control-Expose-Headers"])
        assertTrue(master.text, master.text.contains("URI=\"r0.m3u8\"") && master.text.contains("URI=\"r1.m3u8\"") && master.text.contains("\nv0.m3u8\n"))
        assertFalse("no host address is left in the master", master.text.contains(host.origin))

        val media = get(local(s, "v0.m3u8"))
        assertEquals(200, media.status)
        val names = media.text.lines().filter { it.isNotEmpty() && !it.startsWith("#") }
        assertEquals(listOf("v0-s0.m4s", "v0-s1.m4s", "v0-s2.m4s"), names)
        assertTrue(media.text.contains("URI=\"v0-key0.key\",IV=0x00000000000000000000000000000001"))
        assertTrue(media.text.contains("#EXT-X-MAP:URI=\"v0-map0.mp4\""))
        assertFalse(media.text.contains(host.origin))

        // Relative, root-relative and absolute addresses all reach the right file on the host.
        assertArrayEquals(segment("seg0.m4s"), get(local(s, "v0-s0.m4s")).body)
        assertArrayEquals(segment("seg1.m4s"), get(local(s, "v0-s1.m4s")).body)
        assertArrayEquals(ByteArray(16) { it.toByte() }, get(local(s, "v0-key0.key")).body)
        assertArrayEquals(segment("init.mp4"), get(local(s, "v0-map0.mp4")).body)
        val audio = get(local(s, "r0.m3u8"))
        assertTrue(audio.text.contains("r0-s0.aac"))
        assertArrayEquals(segment("a0.aac"), get(local(s, "r0-s0.aac")).body)
        assertTrue(get(local(s, "r1.m3u8")).text.contains("r1-s0.vtt"))
        assertEquals(1, host.count("/hls/v/seg1.m4s"))
        host.close()
    }

    @Test fun everyFileIsFetchedOnceEvenWhenTwoReadersAskAtOnce() {
        val host = Host()
        val s = beginHls(host)
        get(s.url); get(local(s, "v0.m3u8"))
        host.segmentDelayMs = 600
        for (name in listOf("v0-s0.m4s", "v0-key0.key", "v0-map0.mp4")) {
            val ready = CountDownLatch(1)
            val bodies = Collections.synchronizedList(ArrayList<ByteArray>())
            val readers = (1..3).map { Thread { ready.await(); bodies += get(local(s, name)).body }.apply { start() } }
            ready.countDown()
            readers.forEach { it.join(20_000) }
            assertEquals(3, bodies.size)
            assertTrue("every reader got the same bytes", bodies.all { it.contentEquals(bodies[0]) && it.isNotEmpty() })
        }
        // The auto-captions player and a segment reader ask again later: from the session's folder.
        get(local(s, "v0-s0.m4s")); get(local(s, "v0-s0.m4s"))
        assertEquals(1, host.count("/hls/v/seg0.m4s"))
        assertEquals(1, host.count("/keys/k1"))
        assertEquals(1, host.count("/hls/v/init.mp4"))
        host.close()
    }

    @Test fun theStreamsHeadersReachTheHost() {
        val host = Host()
        val s = beginHls(host)
        get(s.url); get(local(s, "v0.m3u8")); get(local(s, "v0-s0.m4s")); get(local(s, "v0-key0.key"))
        assertEquals(4, host.headers.size)
        for (h in host.headers) {
            assertEquals("https://vixsrc.test/embed/1", h["referer"])
            assertEquals("https://vixsrc.test", h["origin"])
            assertEquals("Stream UA/1.0", h["user-agent"])
        }
        host.close()
    }

    @Test fun aBrowserUserAgentGoesWhenTheStreamNamesNone() {
        val host = Host()
        val s = ResumeService.begin("movie:2", "${host.origin}/hls/master.m3u8", mapOf("Referer" to "https://x.test/"), 0.0, null)!!
        get(s.url)
        assertEquals(DESKTOP_UA, host.headers.single()["user-agent"])
        host.close()
    }

    @Test fun aDeadHostIsA502() {
        val host = Host()
        host.status = 404
        val s = beginHls(host)
        assertEquals(502, get(s.url).status)
        assertEquals("a 404 isn't asked again", 1, host.count("/hls/master.m3u8"))
        host.close()
        // Nobody listening at all.
        val gone = ResumeService.begin("movie:3", "${host.origin}/hls/master.m3u8", emptyMap(), 0.0, null)!!
        assertEquals(502, get(gone.url).status)
    }

    @Test fun aServerErrorIsAskedAgainThreeTimes() {
        val host = Host()
        host.status = 503
        val s = beginHls(host)
        assertEquals(502, get(s.url).status)
        assertEquals(3, host.count("/hls/master.m3u8"))
        host.close()
    }

    @Test fun aLiveStreamIsRefused() {
        val host = Host()
        host.live = true
        val s = beginHls(host)
        assertEquals(200, get(s.url).status)
        assertEquals(502, get(local(s, "v0.m3u8")).status)
        assertEquals("this stream is live", ResumeService.failure(s.id))
        assertEquals(502, get(local(s, "v0-s0.m4s")).status)
        host.close()
    }

    @Test fun onlyThisAppsOwnRequestsAreAnswered() {
        val host = Host()
        val s = beginHls(host)
        val port = MediaServer.port
        assertEquals("another Host (DNS rebinding)", 403, get(s.url, host = "localhost:$port").status)
        assertEquals("another Host (DNS rebinding)", 403, get(s.url, host = "evil.test").status)
        val wrongSecret = s.url.replace("/${MediaServer.secret}/", "/not-the-secret/")
        assertEquals(404, get(wrongSecret).status)
        assertEquals(404, get(local(s, "..%2Fx")).status)
        assertEquals("an unknown session", 404, get(s.url.replace(s.id, "nosuchsession")).status)
        assertEquals("nothing reached the host", 0, host.hits.size)
        val relay = "${MediaServer.base()}/u/${s.id}"
        assertEquals("the relay serves file sessions only", 404, get(relay).status)
        host.close()
    }

    @Test fun finishingKeepsNothingAndTheAddressStopsWorking() {
        val host = Host()
        val s = beginHls(host)
        get(s.url); get(local(s, "v0.m3u8")); get(local(s, "v0-s0.m4s"))
        val folders = ResumeService.root.listFiles()!!.filter { it.isDirectory }
        assertEquals(1, folders.size)
        assertTrue(File(folders[0], "v0-s0.m4s").exists())
        ResumeService.finish(s.id, 2.0, 10.0)
        assertFalse("the folder goes with the session", folders[0].exists())
        assertEquals(404, get(local(s, "v0-s0.m4s")).status)
        assertNull(ResumeService.status(s.id))
        assertNull("nothing to start from", ResumeService.instant("movie:1", 2.0))
        host.close()
    }

    @Test fun aNewSessionForTheSameEpisodeEndsTheOldOne() {
        val host = Host()
        val a = beginHls(host)
        val b = beginHls(host)
        assertEquals(404, get(a.url).status)
        assertEquals(200, get(b.url).status)
        val st = ResumeService.status(b.id)!!
        assertTrue(st.attached)
        assertNull(st.rate)
        assertEquals(0.0, st.savedUntil, 0.0)
        host.close()
    }

    @Test fun watchedSegmentsAreDeletedBehindTheViewer() {
        val host = Host()
        val s = beginHls(host)
        get(s.url); get(local(s, "v0.m3u8"))
        for (n in 0..2) get(local(s, "v0-s$n.m4s"))
        val folder = ResumeService.root.listFiles()!!.single { it.isDirectory }
        ResumeService.note(s.id, 9.0, 10.0)
        // Three segments behind the viewer are kept: nothing goes yet at 9 s of 10.5.
        assertTrue(File(folder, "v0-s0.m4s").exists())
        host.close()
    }

    // ── Server files ─────────────────────────────────────────────────

    @Test fun aServerFilePlaysThroughTheByteCacheWithTheStreamsHeaders() {
        val host = Host()
        val s = runBlocking { ResumeService.beginFile("movie:9", "${host.origin}/file.mp4?token=abc", streamHeaders, 0.0, "mp4") }!!
        assertTrue(s.url, s.url.matches(Regex("""^http://127\.0\.0\.1:\d+/[\w-]+/f/[\w-]+/video\.mp4\?for=play$""")))
        val whole = get(s.url)
        assertEquals(200, whole.status)
        assertEquals("video/mp4", whole.headers["Content-Type"])
        assertArrayEquals(ByteArray(FILE_SIZE) { fileByte(it.toLong()) }, whole.body)
        val part = get(s.url, "bytes=1000-")
        assertEquals(206, part.status)
        assertEquals("bytes 1000-${FILE_SIZE - 1}/$FILE_SIZE", part.headers["Content-Range"])
        // Another reader (auto captions, a segment reader) reads the same address: nothing more from the host.
        val scan = FileCache.urlFor(s.url, "scan")!!
        get(scan, "bytes=0-99999")
        for (r in host.ranges) assertTrue("bounded requests upstream: $r", r.matches(Regex("""^bytes=\d+-\d+$""")))
        val sent = host.ranges.sumOf { val (a, b) = it.removePrefix("bytes=").split('-').map(String::toLong); b - a + 1 }
        assertEquals("each byte once", FILE_SIZE.toLong(), sent)
        for (h in host.headers) {
            assertEquals("https://vixsrc.test/embed/1", h["referer"])
            assertEquals("Stream UA/1.0", h["user-agent"])
            assertEquals("identity", h["accept-encoding"])
            assertNull("never told what a request is for", h["x-vela-purpose"])
        }
        host.close()
    }

    @Test fun aReloadWithANewTokenKeepsWhatWasDownloaded() {
        val host = Host()
        val a = runBlocking { ResumeService.beginFile("movie:10", "${host.origin}/file.mp4?token=1", streamHeaders, 0.0, "mp4") }!!
        get(a.url)
        val b = runBlocking { ResumeService.beginFile("movie:10", "${host.origin}/file.mp4?token=2", streamHeaders, 0.0, "mp4") }!!
        assertEquals(FILE_SIZE, get(b.url).body.size)
        val sent = host.ranges.sumOf { val (x, y) = it.removePrefix("bytes=").split('-').map(String::toLong); y - x + 1 }
        assertEquals(FILE_SIZE.toLong(), sent)
        host.close()
    }

    @Test fun aDeadFileIsA502() {
        val host = Host()
        host.status = 404
        val s = runBlocking { ResumeService.beginFile("movie:11", "${host.origin}/file.mp4", streamHeaders, 0.0, "mp4") }!!
        assertEquals(502, get(s.url).status)
        assertNotNull(ResumeService.failure(s.id))
        assertEquals("the server no longer has the file (HTTP 404)", ResumeService.status(s.id)!!.failed)
        host.close()
    }

    @Test fun headersAreStoredForThePagesOtherRequests() {
        assertNull(PlaybackHeaders.current)
        PlaybackHeaders.current = streamHeaders
        assertEquals("https://vixsrc.test", PlaybackHeaders.current!!["Origin"])
        PlaybackHeaders.current = null
    }
}
