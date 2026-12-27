// Local file cache: each byte of a remote file is downloaded once and shared by every part of the app that reads
// it: the WebView's <video>, Media3, the track probe, captions inside the file, the sound reader for caption sync and
// the segment scanner. They all read http://127.0.0.1 (or the cache in process) instead of the tunnel / Real-Debrid.
//
// A port of desktop/src/main/media/fileCache.ts, numbers and rules unchanged (PLAN-android.md Part 2):
//   - Requests upstream always have an end (2–16 MB) and follow what local readers actually take, plus up to 8 MB
//     ahead of each one. The WebView asks for `bytes=N-` on every seek; to the cache that costs nothing.
//   - A block in flight is waited for, never fetched twice.
//   - Blocks are kept on disk (64 MB pack files) up to a cap, then the packs farthest from where anyone is reading go
//     first. The first and last packs (headers, index) stay. When the disk is nearly full nothing more is kept.
//   - A file is known by its identity (info hash + name), not its link, so a reload that hands out a new tunnel link
//     keeps what was downloaded.
//   - Nobody waits forever: a request that stops sending is asked again (three times), and a reader that gets nothing
//     for 30 s gets an error, so the player reconnects.
//
// Every bit of a file's state is touched on one thread ([Loop]), as on desktop's event loop; network, disk and the
// local server's connections run elsewhere and come back to it.
package com.vela.app.media

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CopyableThrowable
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.TimeoutCancellationException
import kotlinx.coroutines.asCoroutineDispatcher
import kotlinx.coroutines.async
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import okhttp3.Call
import okhttp3.OkHttpClient
import okhttp3.Request
import java.io.File
import java.io.IOException
import java.io.RandomAccessFile
import java.net.URLEncoder
import java.nio.ByteBuffer
import java.nio.channels.FileChannel
import java.security.SecureRandom
import java.util.Base64
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import kotlin.math.abs
import kotlin.math.ceil
import kotlin.math.max
import kotlin.math.min

/** Unit of fetching, storing and serving. */
const val BLOCK = 256 * 1024
/** Blocks in one pack file on disk (64 MB); also the unit of eviction. */
private const val PACK_BLOCKS = 256
/** Fetched ahead of each reader's position (8 MB). */
private const val AHEAD_BLOCKS = 32
/** The opening request (2 MB): headers and the start of the file. */
private const val MIN_RUN = 8
/** A request ahead of a steady reader waits until it can ask for this much (4 MB)… */
private const val STEADY_RUN = 16
/** …and asks for at most this much (16 MB). */
private const val MAX_RUN = 64
/** Requests at once for reading ahead… */
private const val MAX_FLIGHTS = 4
/** …and with blocks someone is waiting on. Past this, a waiting block gets its request when one ends. */
private const val HARD_MAX_FLIGHTS = 8
/** A request that sends nothing for this long is dropped and asked again. */
private const val STALL_MS = 10_000L
private const val TRIES = 3
/** A reader waiting this long for one block gets an error (and reconnects). */
private const val WAIT_MS = 30_000L
/** Opening a file (its first answer) gives up after this long. */
private const val OPEN_MS = 45_000L
/** Recent blocks also kept in memory, so readers close together don't touch the disk (16 MB). */
private const val MEMORY_BLOCKS = 64
private const val MiB = 1024L * 1024

/** The desktop's own User-Agent (desktop/src/main/http.ts), so hosts see the same client from both. */
const val DESKTOP_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/135.0.0.0 Safari/537.36"

/** The desktop's limits, unchanged (PLAN-android.md Part 2). Below `minFreeBytes` free, blocks stay in memory only. */
object CacheSettings {
    @Volatile var root: File = File(System.getProperty("java.io.tmpdir"), "vela-cache")
    @Volatile var capBytes: Long = 16L * 1024 * 1024 * 1024
    @Volatile var minFreeBytes: Long = 5L * 1024 * 1024 * 1024
}

/** An answer from upstream the cache can't use. `status` is the HTTP status, when that was the reason. */
@OptIn(ExperimentalCoroutinesApi::class)
class UpstreamError(message: String, val status: Int = 0) : IOException(message), CopyableThrowable<UpstreamError> {
    /** The link no longer works (expired, refused): asking again won't help. */
    val final get() = status in FINAL
    /** Coroutines copy an exception to add the awaiting stack; the copy keeps the status. */
    override fun createCopy() = UpstreamError(message ?: "", status).also { it.initCause(this) }
    private companion object { val FINAL = setOf(401, 403, 404, 410) }
}

/** Numbers for one cached file (tests, the log, and checking "downloaded once" on a device). */
class CacheStats {
    var requests = 0
    var fetchedBytes = 0L
    /** Bytes fetched again after they had already been fetched once (should stay 0 under the cap). */
    var refetchedBytes = 0L
    val servedBytes = ConcurrentHashMap<String, Long>()
    @Volatile var storedBytes = 0L
}

/** The cache's one thread. */
internal val Loop = Executors.newSingleThreadExecutor { r -> Thread(r, "vela-cache").apply { isDaemon = true } }.asCoroutineDispatcher()
internal val loopScope = CoroutineScope(SupervisorJob() + Loop)

/** Upstream requests. No timeouts of its own: stalls are the cache's to judge (10 s without data), as on desktop. */
internal val upstreamClient: OkHttpClient = OkHttpClient.Builder()
    .connectTimeout(0, TimeUnit.MILLISECONDS).readTimeout(0, TimeUnit.MILLISECONDS)
    .writeTimeout(0, TimeUnit.MILLISECONDS).callTimeout(0, TimeUnit.MILLISECONDS)
    .build()

private fun randomId(bytes: Int) = ByteArray(bytes).also { SecureRandom().nextBytes(it) }.let { Base64.getUrlEncoder().withoutPadding().encodeToString(it) }

private class Flight(val first: Int, var end: Int) {
    /** End it was started with (before clamping to the file), for the readers waiting on it if it fails. */
    var asked = end
    /** Next block this request completes. */
    var next = first
    var buf: ByteArray? = null
    var fill = 0
    var lastData = System.currentTimeMillis()
    @Volatile var call: Call? = null
    @Volatile var cancelled = false
    /** Dropped for sending nothing: counts as a failure. */
    var stalled = false
}

class Reader internal constructor(
    /** Block being served. */
    var pos: Int,
    /** Last block the request asked for: nothing past it is fetched ahead for this reader. */
    val end: Int,
    val purpose: String,
) {
    /** Blocks served so far. Read-ahead grows with it, so a quick look doesn't start requests that would be cancelled. */
    var served = 0
}

/** How far ahead of a reader blocks are fetched: 1 MB at first, 8 MB after it has taken 2 MB. */
private fun ahead(r: Reader) = min(AHEAD_BLOCKS, 4 + r.served * 4)

private class Waiter(val deferred: CompletableDeferred<ByteArray>) { var timer: Job? = null }

private class Pack(val fd: Deferred<FileChannel>) { var length = 0L }

class CachedFile internal constructor(val key: String, @Volatile var url: String, val name: String, @Volatile var tag: Boolean) {
    val id = randomId(9)
    val dir = File(CacheSettings.root, id)
    @Volatile var size = -1L
        private set
    /** The upstream ignores byte ranges: requests are passed through as they are. */
    @Volatile var passthrough = false
        private set
    @Volatile var disposed = false
        private set
    /** The link stopped working for good (expired, refused): readers get an HTTP error until a new link comes. */
    @Volatile var dead: UpstreamError? = null
        private set
    private var present = ByteArray(0)
    private var everFetched = ByteArray(0)
    private val packs = HashMap<Int, Pack>()
    private val flights = LinkedHashSet<Flight>()
    private val waiters = HashMap<Int, MutableSet<Waiter>>()
    private val memory = LinkedHashMap<Int, ByteArray>()
    /** Blocks on their way to disk; still served from here so they're never fetched twice. */
    private val writing = HashMap<Int, ByteArray>()
    private val readers = LinkedHashSet<Reader>()
    private val tries = HashMap<Int, Int>()
    private var openTries = 0
    private val ready = CompletableDeferred<Unit>()
    private val stallTimer: Job
    val stats = CacheStats()
    /**
     * How far the video itself has been read: the byte after the last one handed to the player. Other readers
     * (subtitle reads, the segment scanner) run ahead of it. -1 until the video has been read.
     */
    @Volatile var videoAt = -1L

    init {
        dir.mkdirs()
        stallTimer = loopScope.launch { while (true) { delay(2000); dropStalled() } }
        reopen()
    }

    /** Resolves once the file's size is known (the first answer). */
    suspend fun whenReady() = ready.await()

    val blocks get() = if (size > 0) ceil(size / BLOCK.toDouble()).toInt() else 0
    private val lastBlock get() = if (size > 0) blocks - 1 else Int.MAX_VALUE
    private fun blockLength(n: Int) = if (n == lastBlock) (size - n.toLong() * BLOCK).toInt() else BLOCK

    /** What is already downloaded between bytes `from` and `to`, in order. Nothing is requested for it. Runs on [Loop]. */
    internal suspend fun stored(from: Long, to: Long, each: suspend (start: Long, data: ByteArray) -> Unit) {
        if (size <= 0 || passthrough) return
        val end = min(size, to)
        var n = (max(0L, from) / BLOCK).toInt()
        while (n.toLong() * BLOCK < end && !disposed) {
            val data = memory[n] ?: writing[n] ?: if (present.getOrNull(n) == 1.toByte()) readStored(n) else null
            if (data != null) each(n.toLong() * BLOCK, data)
            n++
        }
    }

    /** The end of the unbroken downloaded stretch that holds byte `from`, looking at most `limit` bytes further. */
    internal fun storedUntil(from: Long, limit: Long): Long {
        var n = (from / BLOCK).toInt()
        val stop = min(blocks.toLong(), n + ceil(limit / BLOCK.toDouble()).toLong()).toInt()
        while (n < stop && have(n)) n++
        return min(size, n.toLong() * BLOCK)
    }

    /** A new link for the same file (after a reload). Requests from now on use it. */
    internal fun setUrl(url: String) {
        if (url != this.url) MediaLog.log("cache.link", mapOf("file" to name, "id" to id))
        this.url = url
        dead = null
        tries.clear()
    }

    // ── Readers ──────────────────────────────────────────────────────────

    internal fun addReader(pos: Int, end: Int, purpose: String) = Reader(pos, end, purpose).also { readers += it }

    // Requests running ahead of it finish: they are at most a few MB, the blocks are kept, and stopping one throws
    // away what's already on its way.
    internal fun removeReader(r: Reader) { readers -= r }

    /** The block's bytes, from memory, disk or upstream. Keeps the reader's window fetched. Runs on [Loop]. */
    internal suspend fun block(n: Int, reader: Reader): ByteArray {
        if (disposed) throw IOException("closed")
        dead?.let { throw it }
        reader.pos = n
        var buf: ByteArray? = memory[n] ?: writing[n]
        if (buf == null && present.getOrNull(n) == 1.toByte()) buf = readStored(n)
        if (buf == null) {
            if (disposed) throw IOException("closed")
            // It may have arrived while the disk was being read.
            buf = memory[n] ?: writing[n]
            if (buf == null) {
                val set = waiters.getOrPut(n) { LinkedHashSet() }
                val waiter = Waiter(CompletableDeferred())
                waiter.timer = loopScope.launch {
                    delay(WAIT_MS)
                    set.remove(waiter)
                    if (set.isEmpty() && waiters[n] === set) waiters.remove(n)
                    MediaLog.log("cache.timeout", mapOf("file" to name, "block" to n, "for" to reader.purpose))
                    waiter.deferred.completeExceptionally(IOException("The file stopped arriving."))
                }
                set += waiter
                ensure(n)
                buf = waiter.deferred.await()
            }
        }
        if (disposed) throw IOException("closed")
        reader.served++
        topUp(reader)
        return buf
    }

    private suspend fun readStored(n: Int): ByteArray? {
        val pack = packs[n / PACK_BLOCKS] ?: return null
        return try {
            val fd = pack.fd.await()
            val length = blockLength(n)
            val buf = ByteArray(length)
            val read = withContext(Dispatchers.IO) {
                val bb = ByteBuffer.wrap(buf)
                var pos = (n % PACK_BLOCKS).toLong() * BLOCK
                while (bb.hasRemaining()) { val r = fd.read(bb, pos); if (r < 0) break; pos += r }
                bb.position()
            }
            if (read != length) return null
            remember(n, buf)
            buf
        } catch (_: Exception) {
            null // evicted meanwhile: fetched again
        }
    }

    private fun remember(n: Int, buf: ByteArray) {
        memory.remove(n)
        memory[n] = buf
        while (memory.size > MEMORY_BLOCKS) memory.remove(memory.keys.first())
    }

    // ── Fetching ─────────────────────────────────────────────────────────

    private fun covered(n: Int): Boolean = flights.any { !it.cancelled && it.next <= n && n < it.end }

    private fun have(n: Int) = present.getOrNull(n) == 1.toByte() || memory.containsKey(n) || writing.containsKey(n)

    /** Someone is waiting on block `n`: make sure a request will deliver it. */
    private fun ensure(n: Int) {
        if (size < 0 || passthrough || disposed || dead != null || have(n) || covered(n)) return
        if (live().size >= HARD_MAX_FLIGHTS) return
        var end = n + 1
        val limit = min(lastBlock.toLong() + 1, n.toLong() + MAX_RUN).toInt()
        // Run on while the blocks are missing and someone is waiting on or reading towards them.
        var horizon = n + 1
        for (r in readers) if (r.pos <= n && n <= r.end) horizon = max(horizon, min(r.pos + ahead(r), r.end + 1))
        while (end < limit && (end < horizon || waiters.containsKey(end)) && !have(end) && !covered(end)) end++
        startFlight(n, end, "wait")
    }

    /** Every block someone waits on that no request will deliver gets one (after a request ended). */
    private fun settle() { for (n in waiters.keys.sorted()) ensure(n) }

    /** Keeps the blocks just ahead of a reader fetched, in requests of at least 4 MB (or at once when close). */
    private fun topUp(r: Reader) {
        if (size < 0 || passthrough || disposed) return
        val windowEnd = minOf(lastBlock, r.pos + ahead(r), r.end)
        var first = r.pos
        while (first <= windowEnd && (have(first) || covered(first))) first++
        if (first > windowEnd) return
        var run = first
        while (run <= windowEnd && !have(run) && !covered(run) && run - first < MAX_RUN) run++
        // Small requests only when the reader is about to need the block, or the run ends where the file or the
        // reader's request does; otherwise wait until a full-sized one can go.
        val clipped = windowEnd < r.pos + ahead(r)
        if (first - r.pos <= 2 || run - first >= min(STEADY_RUN, ahead(r) / 2) || (clipped && run > windowEnd)) {
            if (live().size >= MAX_FLIGHTS) return
            startFlight(first, run, r.purpose)
        }
    }

    private fun live() = flights.filter { !it.cancelled }

    private fun distance(block: Int): Int {
        var best = Int.MAX_VALUE
        for (r in readers) best = min(best, if (block >= r.pos) block - r.pos else (r.pos - block) * 2)
        for (n in waiters.keys) best = min(best, abs(block - n))
        return best
    }

    private fun cancel(f: Flight) {
        if (f.cancelled) return
        f.cancelled = true
        f.call?.cancel()
    }

    private fun dropStalled() {
        val now = System.currentTimeMillis()
        for (f in live()) {
            if (now - f.lastData <= STALL_MS) continue
            MediaLog.log("cache.stall", mapOf("file" to name, "block" to f.next))
            f.stalled = true
            cancel(f)
        }
    }

    /** The first request: it tells the file's size. Tried up to TRIES times. */
    private fun reopen() {
        if (disposed || size >= 0) return
        if (++openTries > TRIES) { fail(UpstreamError("The file couldn’t be reached.")); return }
        startFlight(0, MIN_RUN, "open")
    }

    private fun startFlight(first: Int, end: Int, why: String) {
        if (disposed) return
        val f = Flight(first, end)
        flights += f
        stats.requests++
        val from = first.toLong() * BLOCK
        val to = (if (size > 0) min(end.toLong() * BLOCK, size) else end.toLong() * BLOCK) - 1
        val purposes = readers.map { it.purpose }.distinct().joinToString(",").ifEmpty { why }
        loopScope.launch {
            val err = try { run(f, from, to, "cache blocks=$first-${end - 1} for=$purposes"); null } catch (e: Exception) { e }
            ended(f, err)
        }
    }

    /** A request is over, however it ended: count a failure, then make sure every waiting reader is still served. */
    private fun ended(f: Flight, err: Exception?) {
        flights -= f
        if (disposed) return
        val failed = f.stalled || (!f.cancelled && (err != null || f.next < f.end))
        if (failed) {
            if (err != null) MediaLog.log("cache.error", mapOf("file" to name, "blocks" to "${f.next}-${f.asked - 1}", "error" to (err.message ?: err.javaClass.simpleName)))
            if (err is UpstreamError && err.final) { fail(err); return }
            if (size < 0) { reopen(); return }
            val t = (tries[f.next] ?: 0) + 1
            tries[f.next] = t
            if (t >= TRIES) for (b in f.next until f.asked) rejectWaiters(b, IOException("The file stopped arriving."))
        }
        settle()
    }

    /** One bounded request upstream. Network on the IO threads; every result comes back to [Loop]. */
    private suspend fun run(f: Flight, from: Long, to: Long, purpose: String) {
        if (f.cancelled) return
        val req = Request.Builder().url(url)
            .header("Range", "bytes=$from-$to")
            .header("User-Agent", DESKTOP_UA)
            // OkHttp asks for gzip by default, which breaks byte ranges.
            .header("Accept-Encoding", "identity")
            .apply { if (tag) header("X-Vela-Purpose", purpose) }
            .build()
        val call = upstreamClient.newCall(req)
        f.call = call
        if (f.cancelled) { call.cancel(); return }
        val res = withContext(Dispatchers.IO) { call.execute() }
        res.use {
            f.lastData = System.currentTimeMillis()
            if (res.code == 200 && from == 0L && size < 0) {
                // No byte ranges: the cache can't help; requests go straight through.
                passthrough = true
                size = res.header("Content-Length")?.toLongOrNull() ?: 0
                MediaLog.log("cache.passthrough", mapOf("file" to name, "reason" to "the server ignores byte ranges"))
                ready.complete(Unit)
                for (n in waiters.keys.toList()) rejectWaiters(n, IOException("passthrough"))
                f.next = f.end
                return
            }
            if (res.code != 206) throw UpstreamError("HTTP ${res.code}", res.code)
            val range = CONTENT_RANGE.matchEntire(res.header("Content-Range") ?: "")
            val total = range?.groupValues?.get(3)?.toLongOrNull() ?: 0
            if (range == null || total <= 0) throw UpstreamError("no file size in Content-Range")
            // Bytes from anywhere else would be stored in the wrong place.
            if (range.groupValues[1].toLong() != from) throw UpstreamError("asked for $from, got ${range.groupValues[1]}")
            if (size < 0) learnSize(total)
            else if (total != size) {
                // A different file behind the same identity: start over.
                MediaLog.log("cache.reset", mapOf("file" to name, "was" to size, "now" to total))
                f.next = f.end
                reset(total)
                return
            }
            f.end = min(f.end, blocks)
            f.asked = min(f.asked, blocks)
            val body = res.body.byteStream()
            val chunk = ByteArray(64 * 1024)
            while (true) {
                val got = withContext(Dispatchers.IO) { body.read(chunk) }
                if (got < 0) break
                if (f.cancelled || disposed) return
                f.lastData = System.currentTimeMillis()
                stats.fetchedBytes += got
                var off = 0
                while (off < got && f.next < f.end) {
                    val need = blockLength(f.next)
                    val b = f.buf ?: ByteArray(need).also { f.buf = it; f.fill = 0 }
                    val take = min(need - f.fill, got - off)
                    System.arraycopy(chunk, off, b, f.fill, take)
                    f.fill += take
                    off += take
                    if (f.fill == need) {
                        f.buf = null
                        deliver(f.next, b)
                        f.next++
                    }
                }
            }
        }
    }

    private fun learnSize(total: Long) {
        size = total
        present = ByteArray(blocks)
        everFetched = ByteArray(blocks)
        ready.complete(Unit)
    }

    private fun reset(total: Long) {
        for (f in live()) cancel(f)
        memory.clear()
        writing.clear()
        for (n in packs.keys.toList()) dropPack(n)
        learnSize(total)
        settle()
    }

    private fun deliver(n: Int, block: ByteArray) {
        if (everFetched[n] == 1.toByte()) stats.refetchedBytes += block.size
        everFetched[n] = 1
        tries.remove(n)
        remember(n, block)
        waiters.remove(n)?.forEach { it.timer?.cancel(); it.deferred.complete(block) }
        loopScope.launch { store(n, block) }
    }

    private fun rejectWaiters(n: Int, e: Exception) {
        waiters.remove(n)?.forEach { it.timer?.cancel(); it.deferred.completeExceptionally(e) }
    }

    private fun fail(e: Exception) {
        if (e is UpstreamError && e.final) {
            if (dead == null) MediaLog.log("cache.dead", mapOf("file" to name, "error" to e.message))
            dead = e
        }
        ready.completeExceptionally(e)
        for (n in waiters.keys.toList()) rejectWaiters(n, e)
    }

    // ── Disk ─────────────────────────────────────────────────────────────

    private suspend fun store(n: Int, block: ByteArray) {
        writing[n] = block
        var pack: Pack? = null
        var added = 0L
        try {
            val p = n / PACK_BLOCKS
            val end = (n % PACK_BLOCKS).toLong() * BLOCK + block.size
            val growth = max(0L, end - (packs[p]?.length ?: 0))
            if (growth > 0 && !Space.room(growth, this)) return // memory only
            if (disposed) return
            pack = packs[p] ?: Pack(loopScope.async(Dispatchers.IO) { RandomAccessFile(File(dir, "$p.bin"), "rw").channel }).also { packs[p] = it }
            added = max(0L, end - pack.length)
            pack.length += added
            stats.storedBytes += added
            val fd = pack.fd.await()
            withContext(Dispatchers.IO) {
                val bb = ByteBuffer.wrap(block)
                var pos = (n % PACK_BLOCKS).toLong() * BLOCK
                while (bb.hasRemaining()) pos += fd.write(bb, pos)
            }
            if (packs[p] === pack && !disposed) present[n] = 1
        } catch (_: Exception) {
            // Disk full or evicted: memory only, and the space wasn't used after all.
            if (pack != null && added > 0 && packs.containsKey(n / PACK_BLOCKS)) { pack.length -= added; stats.storedBytes -= added }
        } finally {
            writing.remove(n)
        }
    }

    internal class Evictable(val file: CachedFile, val pack: Int, val distance: Int)

    /** Packs that could go to make room, with how far each is from where anyone is reading. */
    internal fun evictable(): List<Evictable> {
        val lastPack = lastBlock / PACK_BLOCKS
        val out = ArrayList<Evictable>()
        for (p in packs.keys) {
            if (p == 0 || p == lastPack) continue
            val first = p * PACK_BLOCKS
            val end = first + PACK_BLOCKS
            // Not while being written to, read from, or waited on.
            if (live().any { it.next < end && it.end > first }) continue
            if (readers.any { it.pos < end && it.pos + ahead(it) >= first }) continue
            if (waiters.keys.any { it in first until end }) continue
            out += Evictable(this, p, min(distance(first), distance(end - 1)))
        }
        return out
    }

    /** Deletes a pack file; returns the bytes it took on disk. */
    internal fun dropPack(p: Int): Long {
        val pack = packs.remove(p) ?: return 0
        stats.storedBytes -= pack.length
        for (b in p * PACK_BLOCKS until min((p + 1) * PACK_BLOCKS, present.size)) present[b] = 0
        loopScope.launch(Dispatchers.IO) {
            try { pack.fd.await().close() } catch (_: Exception) {}
            File(dir, "$p.bin").delete()
        }
        return pack.length
    }

    internal fun dispose() {
        if (disposed) return
        disposed = true
        stallTimer.cancel()
        for (f in flights) cancel(f)
        fail(IOException("closed"))
        MediaLog.log("cache.close", mapOf(
            "file" to name, "size" to size, "requests" to stats.requests, "fetchedMB" to mb(stats.fetchedBytes),
            "refetchedMB" to mb(stats.refetchedBytes), "served" to stats.servedBytes.mapValues { mb(it.value) },
        ))
        val handles = packs.values.toList()
        packs.clear()
        memory.clear()
        writing.clear()
        loopScope.launch(Dispatchers.IO) {
            for (h in handles) try { h.fd.await().close() } catch (_: Exception) {}
            dir.deleteRecursively()
        }
    }

    private fun mb(b: Long) = Math.round(b / 1048576.0 * 10) / 10.0

    private companion object { val CONTENT_RANGE = Regex("""^bytes\s+(\d+)-(\d+)/(\d+)\s*$""") }
}

// ── Space ────────────────────────────────────────────────────────────

internal object Space {
    val files = LinkedHashMap<String, CachedFile>()
    private var freeBytes = Long.MAX_VALUE
    private var freeCheckedAt = 0L
    private var diskLow = false

    private fun diskFree(): Long {
        if (System.currentTimeMillis() - freeCheckedAt > 5000) {
            freeCheckedAt = System.currentTimeMillis()
            try { CacheSettings.root.usableSpace.takeIf { it > 0 }?.let { freeBytes = it } } catch (_: Exception) { /* keep the last answer */ }
        }
        return freeBytes
    }

    /**
     * Whether `bytes` more may go on disk. Over the cap, far-away packs make room. A nearly full disk is never made
     * room on: the cache just stops growing there (and says so once), keeping what it has.
     */
    fun room(bytes: Long, asking: CachedFile): Boolean {
        val free = diskFree()
        if (free - bytes < CacheSettings.minFreeBytes) {
            if (!diskLow) MediaLog.log("cache.disk-low", mapOf("freeMB" to free / 1048576, "keepFreeMB" to CacheSettings.minFreeBytes / 1048576))
            diskLow = true
            return false
        }
        diskLow = false
        fun over() = files.values.sumOf { it.stats.storedBytes } + bytes - CacheSettings.capBytes
        if (over() > 0) {
            // Other files' packs go before this file's; then the farthest first.
            val candidates = files.values.flatMap { it.evictable() }
                .sortedWith(compareBy<CachedFile.Evictable> { if (it.file === asking) 1 else 0 }.thenByDescending { it.distance })
            for (c in candidates) {
                if (over() <= 0) break
                MediaLog.log("cache.evict", mapOf("file" to c.file.name, "pack" to c.pack))
                freeBytes += c.file.dropPack(c.pack)
            }
            if (over() > 0) return false
        }
        // Counted at once: the next look at the disk is up to 5 s away.
        freeBytes -= bytes
        return true
    }
}

// ── Local server ─────────────────────────────────────────────────────

/** A file in the cache, and its local address for one part of the app. */
class CacheHandle internal constructor(private val file: CachedFile, private val path: String) {
    val key get() = file.key
    val size get() = file.size
    fun url(purpose: String) = "http://127.0.0.1:${MediaServer.ensure()}$path?for=${purpose.replace(Regex("[^\\w-]"), "").take(24).ifEmpty { "other" }}"
    /** See [CachedFile.videoAt]; null until the video has been read. */
    fun videoAt(): Long? = file.videoAt.takeIf { it >= 0 }
    /**
     * What is already here that Quick Resume keeps a copy of: the file's two ends (header, index: `index` true) and
     * the stretch around where the video was last read. Empty for a file just opened.
     */
    suspend fun held(each: suspend (start: Long, data: ByteArray, index: Boolean) -> Unit) = withContext(Loop) {
        val f = file
        val ends = 16 * MiB
        f.stored(0, ends) { s, d -> each(s, d, true) }
        f.stored(max(ends, f.size - ends), f.size) { s, d -> each(s, d, true) }
        val at = f.videoAt
        if (at >= 0) f.stored(max(ends, at - 64 * MiB), min(f.size - ends, f.storedUntil(at, 256 * MiB))) { s, d -> each(s, d, false) }
    }
}

object FileCache {
    private val TYPES = mapOf("mkv" to "video/x-matroska", "webm" to "video/webm", "mp4" to "video/mp4", "m4v" to "video/mp4", "mov" to "video/quicktime", "avi" to "video/x-msvideo", "ts" to "video/mp2t")
    private val ROUTE = Regex("""^/([\w-]+)/f/([\w-]+)(?:/[^?]*)?(?:\?for=([\w-]{1,24}))?$""")
    private val EXT = Regex("""\.([a-z0-9]{2,4})$""", RegexOption.IGNORE_CASE)
    @Volatile private var started = false

    @Synchronized
    private fun start() {
        if (started) return
        // What an earlier run left.
        CacheSettings.root.deleteRecursively()
        CacheSettings.root.mkdirs()
        MediaServer.route(::handle)
        MediaServer.ensure()
        started = true
    }

    /**
     * Opens (or reuses) the cache for a remote file. `key` is the file's identity: the same file behind a new link
     * keeps what was downloaded. Throws (an [UpstreamError], with the status when there was one) when the file can't
     * be reached. `tag`: say what each request is for (`X-Vela-Purpose`). Only our own tunnel is told.
     */
    suspend fun open(url: String, key: String, name: String, tag: Boolean = false): CacheHandle {
        start()
        val file = withContext(Loop) {
            val existing = Space.files[key]
            if (existing != null && !existing.disposed) { existing.tag = tag; existing.setUrl(url); existing }
            else CachedFile(key, url, name, tag).also { Space.files[key] = it; MediaLog.log("cache.open", mapOf("file" to name, "id" to it.id)) }
        }
        try {
            withTimeout(OPEN_MS) { file.whenReady() }
        } catch (e: Exception) {
            withContext(Loop) { file.dispose(); if (Space.files[key] === file) Space.files.remove(key) }
            if (e is TimeoutCancellationException) throw UpstreamError("The file took too long to answer.")
            throw e
        }
        val path = "/${MediaServer.secret}/f/${file.id}/" + URLEncoder.encode(name.replace(Regex("""[^\w.\- ]+"""), "_"), "UTF-8").replace("+", "%20")
        return CacheHandle(file, path)
    }

    /** Whether `url` is a cache address, and if so the same address for another part of the app. */
    fun urlFor(url: String, purpose: String): String? {
        if (MediaServer.port == 0 || !url.startsWith("http://127.0.0.1:${MediaServer.port}/${MediaServer.secret}/f/")) return null
        return url.replace(Regex("""\?for=[\w-]*$"""), "") + "?for=$purpose"
    }

    /** Drops every cached file except `keep` (another title, or the player closed). */
    fun release(keep: String? = null) = runBlocking(Loop) {
        val it = Space.files.entries.iterator()
        while (it.hasNext()) { val (k, f) = it.next(); if (k != keep) { f.dispose(); it.remove() } }
    }

    /** Numbers for one cached file (tests and the log). */
    fun stats(key: String): CacheStats? = runBlocking(Loop) { Space.files[key]?.stats }

    private fun parseRange(header: String?, size: Long): LongArray? {
        if (header == null) return null
        val m = Regex("""^bytes=(\d*)-(\d*)""").find(header.trim()) ?: return BAD
        val a = m.groupValues[1]; val b = m.groupValues[2]
        if (a.isEmpty() && b.isEmpty()) return BAD
        if (a.isEmpty()) {
            val n = b.toLong()
            return if (n > 0) longArrayOf(max(0, size - n), size - 1) else BAD
        }
        val start = a.toLong()
        val end = if (b.isNotEmpty()) min(b.toLong(), size - 1) else size - 1
        return if (start < size && start <= end) longArrayOf(start, end) else BAD
    }
    private val BAD = LongArray(0)

    /** Passes a request straight through, for a server that ignores byte ranges. */
    private fun passThrough(file: CachedFile, ex: Exchange) {
        val req = Request.Builder().url(file.url).header("User-Agent", DESKTOP_UA)
            .apply { if (file.tag) header("X-Vela-Purpose", "cache passthrough"); ex.header("range")?.let { header("Range", it) } }
            .build()
        try {
            upstreamClient.newCall(req).execute().use { up ->
                val out = HashMap<String, String>()
                for (h in listOf("Content-Type", "Content-Range", "Accept-Ranges")) up.header(h)?.let { out[h] = it }
                ex.respond(up.code, out, up.header("Content-Length")?.toLongOrNull())
                if (ex.method == "HEAD") return
                val buf = ByteArray(64 * 1024)
                val body = up.body.byteStream()
                while (true) { val n = body.read(buf); if (n < 0) break; ex.write(buf, 0, n) }
                ex.end()
            }
        } catch (_: IOException) {
            if (!ex.headersSent) try { ex.respond(502, emptyMap(), 0) } catch (_: IOException) {}
            ex.abort()
        }
    }

    /** `/<secret>/f/<id>/<name>?for=<purpose>`. Runs on a connection thread. */
    private fun handle(ex: Exchange): Boolean {
        val m = ROUTE.matchEntire(ex.target) ?: return false
        if (m.groupValues[1] != MediaServer.secret) return false
        val file = runBlocking(Loop) { Space.files.values.firstOrNull { it.id == m.groupValues[2] } }
        if (file == null || file.disposed) { ex.respond(404, emptyMap(), 0); return true }
        val purpose = m.groupValues[3].ifEmpty { "other" }
        try { runBlocking { file.whenReady() } } catch (_: Exception) { ex.respond(502, emptyMap(), 0); return true }
        if (file.passthrough) { passThrough(file, ex); return true }
        // An HTTP error, not a cut-off answer: players treat the two differently.
        if (file.dead != null) { ex.respond(502, emptyMap(), 0); return true }

        val size = file.size
        val header = ex.header("range")
        val range = parseRange(header, size)
        if (range === BAD) { ex.respond(416, mapOf("Content-Range" to "bytes */$size"), 0); return true }
        val start = range?.get(0) ?: 0
        val end = range?.get(1) ?: (size - 1)
        val ext = EXT.find(file.name)?.groupValues?.get(1)?.lowercase() ?: ""
        ex.respond(if (range != null) 206 else 200, buildMap {
            put("Content-Type", TYPES[ext] ?: "application/octet-stream")
            put("Accept-Ranges", "bytes")
            if (range != null) put("Content-Range", "bytes $start-$end/$size")
        }, end - start + 1)
        if (ex.method == "HEAD") return true

        // The WebView and Media3 play with open-ended requests; a bounded one is a look at a header or index.
        val video = (purpose == "play" || purpose == "remux") && (header == null || Regex("""-\s*$""").containsMatchIn(header))
        var sent = 0L
        val firstBlock = (start / BLOCK).toInt()
        val lastBlock = (end / BLOCK).toInt()
        val reader = runBlocking(Loop) { file.addReader(firstBlock, lastBlock, purpose) }
        try {
            for (n in firstBlock..lastBlock) {
                if (ex.closed) break
                val block = runBlocking(Loop) { file.block(n, reader) }
                val from = if (n == firstBlock) (start - n.toLong() * BLOCK).toInt() else 0
                val to = if (n == lastBlock) (end - n.toLong() * BLOCK + 1).toInt() else block.size
                file.stats.servedBytes.merge(purpose, (to - from).toLong(), Long::plus)
                ex.write(block, from, to - from)
                sent += to - from
                // A short read is a seek's first look around; a real one moves the video's position.
                if (video && sent >= MiB) file.videoAt = n.toLong() * BLOCK + to
            }
            if (!ex.closed) ex.end()
        } catch (_: Exception) {
            // The reader gets a cut-off answer, and asks again.
            ex.abort()
        } finally {
            runBlocking(Loop) { file.removeReader(reader) }
        }
        return true
    }
}
