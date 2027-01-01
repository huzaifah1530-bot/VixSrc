package com.vela.app.media

import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import okhttp3.OkHttpClient
import okhttp3.Request
import org.junit.After
import org.junit.AfterClass
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.BeforeClass
import org.junit.FixMethodOrder
import org.junit.Test
import org.junit.runners.MethodSorters
import java.io.BufferedInputStream
import java.io.IOException
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.nio.file.Files
import java.util.Collections
import java.util.concurrent.TimeUnit

/**
 * The cases of desktop/scripts/cache-test.ts (npm run test:cache), against a fake Real-Debrid / tunnel that counts
 * every byte it sends: each byte crosses the network once, requests always have an end, readers get the right bytes
 * whatever order they ask in, and nothing waits forever when the upstream misbehaves.
 */
@FixMethodOrder(MethodSorters.NAME_ASCENDING)
class FileCacheTest {
    companion object {
        private val root = Files.createTempDirectory("vela-cache-test-").toFile()
        const val SIZE = 40 * 1024 * 1024 + 12345 // not a whole number of blocks
        private const val MB = 1024 * 1024

        @JvmStatic @BeforeClass fun setUp() {
            MediaLog.quiet = System.getenv("VELA_CACHE_LOG") == null
            CacheSettings.root = root
            CacheSettings.capBytes = 16L * 1024 * 1024 * 1024
            CacheSettings.minFreeBytes = 0
        }

        @JvmStatic @AfterClass fun tearDown() { FileCache.release(); root.deleteRecursively() }

        /** Byte `i` of a fake file (cheap to make at any offset, unlikely to repeat). */
        fun byteAt(i: Long): Byte = (((i * 2654435761L) and 0xffffffffL) ushr 24).toByte()
        fun content(from: Long, to: Long) = ByteArray((to - from + 1).toInt()) { byteAt(from + it) }
    }

    @After fun release() = FileCache.release()

    /** A fake upstream on a raw socket, so it can misbehave in every way the cache has to survive. */
    class Upstream(private val size: Long) {
        val sent: MutableList<LongArray> = Collections.synchronizedList(ArrayList())
        val ranges: MutableList<String> = Collections.synchronizedList(ArrayList())
        val purposes: MutableList<String?> = Collections.synchronizedList(ArrayList())
        @Volatile var status = 0
        @Volatile var ignoreRanges = false
        @Volatile var dropNext = 0
        @Volatile var wrongStart = false
        @Volatile var stallAt = -1L
        @Volatile var stallMs = 0L
        @Volatile var throttle = 0L
        private val server = ServerSocket(0, 50, InetAddress.getByName("127.0.0.1"))
        val url = "http://127.0.0.1:${server.localPort}/m/token/file.mkv"

        init {
            Thread {
                while (!server.isClosed) {
                    val c = try { server.accept() } catch (_: IOException) { break }
                    Thread { try { serve(c) } catch (_: IOException) {} finally { c.close() } }.apply { isDaemon = true }.start()
                }
            }.apply { isDaemon = true }.start()
        }

        fun close() = server.close()

        private fun serve(c: Socket) {
            val input = BufferedInputStream(c.getInputStream())
            val headers = HashMap<String, String>()
            val line = StringBuilder()
            var first = true
            while (true) {
                val b = input.read()
                if (b < 0) return
                if (b == '\n'.code) {
                    val l = line.toString().trimEnd('\r')
                    line.setLength(0)
                    if (l.isEmpty()) break
                    if (first) first = false
                    else l.indexOf(':').takeIf { it > 0 }?.let { headers[l.substring(0, it).lowercase()] = l.substring(it + 1).trim() }
                } else line.append(b.toChar())
            }
            if (dropNext > 0) { dropNext--; return }
            val out = c.getOutputStream()
            if (status != 0) { out.write("HTTP/1.1 $status X\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".toByteArray()); return }
            val range = headers["range"] ?: ""
            ranges += range
            purposes += headers["x-vela-purpose"]
            val m = Regex("""^bytes=(\d+)-(\d*)$""").matchEntire(range)
            if (m == null || ignoreRanges) {
                out.write("HTTP/1.1 200 OK\r\nContent-Length: $size\r\nConnection: close\r\n\r\n".toByteArray())
                pump(out, 0, size - 1)
                return
            }
            var start = m.groupValues[1].toLong()
            val end = if (m.groupValues[2].isNotEmpty()) minOf(m.groupValues[2].toLong(), size - 1) else size - 1
            if (wrongStart && start > 0) start = maxOf(0, start - 1000)
            out.write("HTTP/1.1 206 Partial Content\r\nContent-Range: bytes $start-$end/$size\r\nContent-Length: ${end - start + 1}\r\nConnection: close\r\n\r\n".toByteArray())
            pump(out, start, end)
        }

        /** Sent in 64 KB pieces so an early close really stops it. */
        private fun pump(out: java.io.OutputStream, start: Long, end: Long) {
            var at = start
            while (at <= end) {
                if (stallAt >= 0 && at >= stallAt) { val ms = stallMs; stallAt = -1; Thread.sleep(ms) }
                val to = minOf(end, at + 65535)
                out.write(content(at, to))
                sent += longArrayOf(at, to)
                at = to + 1
                if (throttle > 0) Thread.sleep(throttle)
            }
            out.flush()
        }

        /** Bytes sent more than once. */
        fun repeated(): Long {
            val s = synchronized(sent) { sent.sortedBy { it[0] } }
            var dup = 0L; var reach = -1L
            for ((a, b) in s.map { it[0] to it[1] }) { if (a <= reach) dup += minOf(b, reach) - a + 1; reach = maxOf(reach, b) }
            return dup
        }
        fun total(): Long = synchronized(sent) { sent.sumOf { it[1] - it[0] + 1 } }
    }

    class Got(val status: Int, val body: ByteArray, val contentRange: String?, val cut: Boolean)

    private val client = OkHttpClient.Builder().readTimeout(60, TimeUnit.SECONDS).retryOnConnectionFailure(false).build()

    /** Reads a local address, all of it or the first `limit` bytes. A connection cut before the end is `cut`. */
    private fun get(url: String, range: String? = null, limit: Int? = null): Got {
        val req = Request.Builder().url(url).apply { if (range != null) header("Range", range) }.build()
        val call = client.newCall(req)
        val res = try { call.execute() } catch (_: IOException) { return Got(0, ByteArray(0), null, true) }
        res.use {
            val out = java.io.ByteArrayOutputStream()
            val buf = ByteArray(64 * 1024)
            var cut = false
            try {
                val s = res.body.byteStream()
                while (true) {
                    val n = s.read(buf); if (n < 0) break
                    out.write(buf, 0, n)
                    // A reader walking away drops the connection, as desktop's test aborts its fetch. Closing the
                    // response instead would let OkHttp drain the rest to reuse the connection, reading the file on.
                    if (limit != null && out.size() >= limit) { call.cancel(); break }
                }
            } catch (_: IOException) { if (limit == null) cut = true }
            return Got(res.code, out.toByteArray(), res.header("Content-Range"), cut)
        }
    }

    private fun open(url: String, key: String, tag: Boolean = false) = runBlocking { FileCache.open(url, key, "file.mkv", tag) }
    private fun <T> within(ms: Long, what: String, f: () -> T): T {
        var result: Result<T>? = null
        val t = Thread { result = runCatching(f) }.apply { start(); join(ms) }
        if (t.isAlive) fail("$what took over $ms ms")
        return result!!.getOrThrow()
    }

    @Test fun a01_videoPositionFollowsThePlayerAndHeldCanBeCopiedOut() {
        val size = 48L * MB
        val up = Upstream(size)
        val c = runBlocking { FileCache.open(up.url, "hash|video.mkv", "video.mkv") }
        assertNull(c.videoAt())
        get(c.url("play"), "bytes=${40 * MB}-${44 * MB - 1}") // bounded: an index read
        get(c.url("sub"), "bytes=${20 * MB}-") // another reader, to the end
        assertNull("neither moves the video", c.videoAt())
        get(c.url("play"), "bytes=${8 * MB}-", limit = 3 * MB)
        val at = c.videoAt()!!
        assertTrue("the video is read up to $at", at >= 11L * MB)
        var bytes = 0L
        runBlocking { c.held { start, data, _ -> assertArrayEquals("held bytes are the file’s", content(start, start + data.size - 1), data); bytes += data.size } }
        assertTrue("the ends of the file and the stretch around the video", bytes >= 16L * MB)
        up.close()
    }

    @Test fun a02_wholeReadRightBytesBoundedRequestsEachByteOnce() {
        val up = Upstream(SIZE.toLong())
        val c = open(up.url, "hash|file.mkv")
        assertEquals(SIZE.toLong(), c.size)
        val r = get(c.url("play"))
        assertEquals(200, r.status)
        assertEquals(SIZE, r.body.size)
        assertArrayEquals(content(0, SIZE - 1L), r.body)
        for (range in up.ranges) {
            val m = Regex("""^bytes=(\d+)-(\d+)$""").matchEntire(range)
            assertTrue("open-ended request upstream: $range", m != null)
            assertTrue("request over 16 MB: $range", m!!.groupValues[2].toLong() - m.groupValues[1].toLong() + 1 <= 16L * MB)
        }
        assertEquals(0, up.repeated())
        assertEquals(SIZE.toLong(), up.total())
        up.close()
    }

    @Test fun a03_rangesLikePlayersAskThenAgainFromTheCache() {
        val up = Upstream(SIZE.toLong())
        val c = open(up.url, "hash|file.mkv")
        val s = SIZE.toLong()
        val asks = listOf(
            Triple("bytes=0-49151", 0L, 49151L), Triple("bytes=${s - 510010}-", s - 510010, s - 1), Triple("bytes=20000000-20999999", 20000000L, 20999999L),
            Triple("bytes=-1000", s - 1000, s - 1), Triple("bytes=${s - 1}-", s - 1, s - 1),
        )
        for ((range, a, b) in asks) {
            val r = get(c.url("probe"), range)
            assertEquals(range, 206, r.status)
            assertEquals(range, "bytes $a-$b/$s", r.contentRange)
            assertArrayEquals("bytes differ for $range", content(a, b), r.body)
        }
        Thread.sleep(150)
        val before = up.total()
        for ((range, a, b) in asks) assertArrayEquals(content(a, b), get(c.url("remux"), range).body)
        assertEquals("read again from upstream", before, up.total())
        assertEquals(0, up.repeated())
        assertEquals(416, get(c.url("x"), "bytes=$s-").status)
        up.close()
    }

    @Test fun a04_twoReadersOfTheSameStretchShareOneDownload() {
        val up = Upstream(SIZE.toLong())
        val c = open(up.url, "hash|file.mkv")
        var a: Got? = null; var b: Got? = null
        val t1 = Thread { a = get(c.url("remux"), "bytes=5000000-") }.apply { start() }
        val t2 = Thread { b = get(c.url("sub"), "bytes=5000000-") }.apply { start() }
        t1.join(); t2.join()
        assertArrayEquals(a!!.body, b!!.body)
        assertArrayEquals(content(5000000, SIZE - 1L), a!!.body)
        assertEquals(0, up.repeated())
        assertEquals(0, FileCache.stats("hash|file.mkv")!!.refetchedBytes)
        up.close()
    }

    @Test fun a05_aReaderThatWalksAwayLeavesAtMostAFewMbFetched() {
        val up = Upstream(SIZE.toLong())
        val c = open(up.url, "hash|file.mkv")
        get(c.url("remux"), "bytes=10000000-", limit = MB)
        Thread.sleep(400)
        val past = up.total() - 2L * MB /* the opening request */ - MB
        assertTrue("fetched ${past / 1048576.0} MB past the reader", past <= 8L * MB + 16L * MB)
        up.close()
    }

    @Test fun a06_aNewLinkForTheSameFileKeepsWhatWasDownloaded() {
        val up = Upstream(SIZE.toLong())
        val c = open(up.url, "hash|file.mkv")
        get(c.url("play"), "bytes=0-9999999")
        Thread.sleep(150)
        val before = up.total()
        val again = open(up.url.replace("/token/", "/token2/"), "hash|file.mkv")
        assertArrayEquals(content(0, 9999999), get(again.url("play"), "bytes=0-9999999").body)
        assertEquals(before, up.total())
        up.close()
    }

    @Test fun a07_aServerThatIgnoresRangesIsPassedThrough() {
        val up = Upstream(3L * MB).apply { ignoreRanges = true }
        val c = open(up.url, "plain|file.mkv")
        val r = get(c.url("play"))
        assertEquals(3 * MB, r.body.size)
        assertArrayEquals(content(0, 3L * MB - 1), r.body)
        up.close()
    }

    @Test fun a08_anExpiredLinkIsAnErrorWithItsStatus() {
        val up = Upstream(SIZE.toLong()).apply { status = 410 }
        val err = within(5000, "opening") { runCatching { open(up.url, "gone|file.mkv") }.exceptionOrNull() }
        assertTrue(err.toString(), err is UpstreamError && err.status == 410)
        up.close()
    }

    @Test fun a09_openingSurvivesFailuresAndGivesUpOnADeadServer() {
        val flaky = Upstream(SIZE.toLong()).apply { dropNext = 2 }
        val c = within(10000, "opening after two failures") { open(flaky.url, "flaky|file.mkv") }
        assertEquals(SIZE.toLong(), c.size)
        assertArrayEquals(content(0, 999999), get(c.url("play"), "bytes=0-999999").body)
        flaky.close()
        val dead = Upstream(SIZE.toLong())
        val url = dead.url
        dead.close()
        val err = within(10000, "opening a dead address") { runCatching { open(url, "dead|file.mkv") }.exceptionOrNull() }
        assertTrue("opened a dead address", err != null)
    }

    @Test fun a10_manyReadersAtOnceOnASlowUpstream() {
        val up = Upstream(SIZE.toLong()).apply { throttle = 2 }
        val c = open(up.url, "busy|file.mkv")
        // More than the cache runs requests for at once, so some are shortened to make room.
        val starts = listOf(0, 3, 6, 9, 12, 15, 18, 21, 24, 27, 30, 33, 36).map { it.toLong() * MB + 777 }
        val got = arrayOfNulls<Got>(starts.size)
        within(60000, "thirteen readers") {
            starts.mapIndexed { i, s -> Thread { got[i] = get(c.url("r$s"), "bytes=$s-${s + 3 * MB - 1}") }.apply { start() } }.forEach { it.join() }
        }
        starts.forEachIndexed { i, s -> assertArrayEquals("reader $i got the wrong bytes (${got[i]!!.body.size})", content(s, minOf(SIZE.toLong(), s + 3 * MB) - 1), got[i]!!.body) }
        assertEquals(0, up.repeated())
        up.close()
    }

    @Test fun a11_aStalledRequestIsAskedAgainAndTheReaderCarriesOn() {
        val up = Upstream(SIZE.toLong()).apply { stallAt = 9L * MB; stallMs = 15000 }
        val c = open(up.url, "stall|file.mkv")
        val r = within(40000, "a read across a stall") { get(c.url("play"), "bytes=8000000-14999999") }
        assertArrayEquals("got ${r.body.size} bytes", content(8000000, 14999999), r.body)
        up.close()
    }

    @Test fun a12_bytesFromTheWrongPlaceAreNeverServed() {
        val up = Upstream(SIZE.toLong())
        val c = open(up.url, "wrong|file.mkv")
        up.wrongStart = true
        val r = within(40000, "a read from a broken upstream") { get(c.url("play"), "bytes=20000000-20999999") }
        assertTrue("answered in full", r.cut || r.body.size < 1000000)
        assertArrayEquals("served wrong bytes", content(20000000, 20000000L + r.body.size - 1), r.body)
        up.close()
    }

    @Test fun a13_aLinkThatDiesMidPlayAnswersAnHttpErrorThenWorksWithANewLink() {
        val up = Upstream(SIZE.toLong())
        val c = open(up.url, "dies|file.mkv")
        get(c.url("play"), "bytes=0-999999")
        up.status = 410
        val r = within(10000, "a read after the link died") { get(c.url("play"), "bytes=30000000-30999999") }
        assertTrue("status ${r.status}", r.cut || r.status == 502)
        assertEquals("still answers while dead", 502, get(c.url("play"), "bytes=31000000-31999999").status)
        up.status = 0
        val again = open(up.url.replace("/token/", "/token3/"), "dies|file.mkv")
        assertArrayEquals(content(30000000, 30999999), get(again.url("play"), "bytes=30000000-30999999").body)
        up.close()
    }

    @Test fun a14_withTheDiskNearlyFullNothingIsKeptOnDisk() {
        CacheSettings.minFreeBytes = Long.MAX_VALUE / 2
        try {
            val up = Upstream(SIZE.toLong())
            val c = open(up.url, "full|file.mkv")
            assertArrayEquals(content(0, 9999999), get(c.url("play"), "bytes=0-9999999").body)
            Thread.sleep(300)
            assertEquals(0, FileCache.stats("full|file.mkv")!!.storedBytes)
            up.close()
        } finally { CacheSettings.minFreeBytes = 0 }
    }

    @Test fun a15_overTheCapFarAwayPacksGoAndReadsStayRight() {
        val big = 330L * MB
        CacheSettings.capBytes = 200L * MB
        try {
            val up = Upstream(big)
            val c = open(up.url, "big|file.mkv")
            // Streamed and spot-checked instead of holding 330 MB.
            val res = client.newCall(Request.Builder().url(c.url("play")).build()).execute()
            var at = 0L
            val checks = setOf(0L, BLOCK - 1L, 100L * MB + 7, big - 1)
            res.use {
                val s = res.body.byteStream(); val buf = ByteArray(64 * 1024)
                while (true) {
                    val n = s.read(buf); if (n < 0) break
                    for (x in checks) if (x in at until at + n) assertEquals("byte $x", byteAt(x), buf[(x - at).toInt()])
                    at += n
                }
            }
            assertEquals(big, at)
            Thread.sleep(300)
            val stored = FileCache.stats("big|file.mkv")!!.storedBytes
            assertTrue("stored $stored", stored <= 200L * MB)
            // The head was kept (pinned): reading it costs nothing.
            val before = up.total()
            assertArrayEquals(content(0, 65535), get(c.url("probe"), "bytes=0-65535").body)
            assertEquals(before, up.total())
            up.close()
        } finally { CacheSettings.capBytes = 16L * 1024 * 1024 * 1024 }
    }

    @Test fun a16_onlyTheTunnelIsToldWhatARequestIsFor() {
        val up = Upstream(SIZE.toLong())
        get(open(up.url, "rd|file.mkv").url("play"), "bytes=0-999999")
        assertTrue("sent ${up.purposes}", up.purposes.isNotEmpty() && up.purposes.all { it == null })
        up.purposes.clear()
        get(open(up.url, "tunnel|file.mkv", tag = true).url("play"), "bytes=0-999999")
        assertTrue("sent ${up.purposes}", up.purposes.isNotEmpty() && up.purposes.all { it?.startsWith("cache blocks=") == true })
        up.close()
    }

    @Test fun a17_theServerRefusesOtherHostsAndPathsWithoutTheSecret() {
        val up = Upstream(SIZE.toLong())
        val c = open(up.url, "guard|file.mkv")
        val url = c.url("play")
        assertEquals(404, get(url.replace(MediaServer.secret, "wrong")).status)
        val other = client.newCall(Request.Builder().url(url).header("Host", "evil.example:${MediaServer.port}").build()).execute()
        assertEquals(403, other.code); other.close()
        val pre = client.newCall(Request.Builder().url(url).method("OPTIONS", null).build()).execute()
        assertEquals(204, pre.code); assertEquals("*", pre.header("Access-Control-Allow-Origin")); pre.close()
        up.close()
    }

    @Test fun a18_theLastBlockIsShorterAndServedExactly() {
        val up = Upstream(SIZE.toLong())
        val c = open(up.url, "tail|file.mkv")
        val s = SIZE.toLong()
        val lastStart = (s / BLOCK) * BLOCK
        assertArrayEquals(content(lastStart - 10, s - 1), get(c.url("play"), "bytes=${lastStart - 10}-").body)
        runBlocking { withTimeout(5000) { while (FileCache.stats("tail|file.mkv")!!.storedBytes == 0L) kotlinx.coroutines.delay(20) } }
        assertEquals(0, up.repeated())
        up.close()
    }
}
