// Where a stream session keeps its files: the shape of desktop/src/main/resumeCache/store.ts, so the sessions are
// written the way desktop's are and Phase 5 (Quick Resume, PLAN-android.md Part 5) only has to add a store that keeps
// things. Until then every session uses [TransientStore]: segments live in a folder while the video plays (so the
// player, the hidden auto-captions player and any segment reader share one download) and the folder goes when the
// session ends. Nothing is ever saved, so nothing can start from a saved copy.
package com.vela.app.media

import java.io.File
import java.security.MessageDigest
import java.security.SecureRandom

/** hls: segments of an HLS stream. file: byte ranges of a file. */
enum class EntryKind(val wire: String) { HLS("hls"), FILE("file") }

data class CacheEntry(
    /** The watch-progress id: "movie:<tmdb>" or "tv:<tmdb>:<season>:<episode>" (anime uses season 1). */
    val key: String,
    /** Folder name under the store's root. */
    val dir: String,
    val kind: EntryKind,
    /** Epoch milliseconds, as desktop's index.json. */
    val created: Long,
    val lastUsed: Long,
    /** Where the viewer left, in seconds. */
    val position: Double,
    val bytes: Long,
    val savedAt: Long? = null,
)

/** See desktop's `Manifest` (hlsSession.ts). Kept in memory; a persistent store writes it as manifest.json. */
class Manifest {
    /** The playlist the player starts from. */
    var master: String = ResumeHls.MASTER_NAME
    /** File name → Content-Type the host sent (some hosts disguise segments, so the extension isn't enough). */
    val types = LinkedHashMap<String, String>()
    /** Media playlist name → length of each of its segments in seconds. */
    val durations = LinkedHashMap<String, List<Double>>()
    /** The media playlist the player last took segments from ("v1.m3u8"): the quality the viewer was watching. */
    var played: String? = null
    /** Each variant's bandwidth and size when saved ("5000000|1920x1080"). */
    var variantInfo: Map<String, String> = LinkedHashMap()
    /** Which source the segments came from (server, source name, Sub/Dub, quality; the player's `sourceIdentity`). */
    var source: String? = null
}

interface ResumeStore {
    /** Whether a session's files outlive it. False: `finish` keeps nothing. */
    val persistent: Boolean
    fun folder(entry: CacheEntry): File
    /** The saved entry for `key`, unless it has expired or its files are gone. */
    fun entry(key: String): CacheEntry?
    /** The entry for `key`, made (with an empty folder) when there is none. Marks it as used now. */
    fun open(key: String, kind: EntryKind, position: Double): CacheEntry
    fun update(entry: CacheEntry)
    fun remove(key: String)
    /** A session is done with `entry` and keeps nothing (a store that keeps nothing, or nothing worth keeping). */
    fun release(entry: CacheEntry) = remove(entry.key)
    /** After an entry was saved: the least recently used go until the total fits. */
    fun trimToSize(keeping: String?)
    fun readManifest(entry: CacheEntry): Manifest?
    fun writeManifest(entry: CacheEntry, manifest: Manifest)
}

fun folderSize(folder: File): Long {
    val names = folder.listFiles() ?: return 0
    return names.sumOf { if (it.isDirectory) folderSize(it) else it.length() }
}

/**
 * The store used while Quick Resume isn't on Android yet, and whenever it is off: a folder per session under `root`
 * (the app's cache folder, wiped at start), deleted when the session ends. Nothing is listed, nothing is found again.
 */
class TransientStore(private val root: File) : ResumeStore {
    private val open = HashMap<String, CacheEntry>()
    override val persistent = false

    /** What an earlier run left. */
    fun wipe() { root.deleteRecursively(); root.mkdirs() }

    override fun folder(entry: CacheEntry) = File(root, entry.dir)

    override fun entry(key: String): CacheEntry? = null

    @Synchronized
    override fun open(key: String, kind: EntryKind, position: Double): CacheEntry {
        open.remove(key)?.let { folder(it).deleteRecursively() }
        val now = System.currentTimeMillis()
        // Desktop's folder name, plus a random part (as iOS's) so a late cleanup of one session never touches another.
        val entry = CacheEntry(key, folderName(key) + "-" + randomHex(4), kind, now, now, position, 0)
        folder(entry).mkdirs()
        open[key] = entry
        return entry
    }

    override fun update(entry: CacheEntry) {}

    @Synchronized
    override fun remove(key: String) {
        open.remove(key)?.let { folder(it).deleteRecursively() }
    }

    /** Only this session's own folder: a newer session for the same key has its own. */
    @Synchronized
    override fun release(entry: CacheEntry) {
        if (open[entry.key]?.dir == entry.dir) open.remove(entry.key)
        folder(entry).deleteRecursively()
    }

    override fun trimToSize(keeping: String?) {}
    override fun readManifest(entry: CacheEntry): Manifest? = null
    override fun writeManifest(entry: CacheEntry, manifest: Manifest) {}

    private companion object {
        fun folderName(key: String) = MessageDigest.getInstance("SHA-256").digest(key.toByteArray()).joinToString("") { "%02x".format(it) }.take(20)
        fun randomHex(bytes: Int) = ByteArray(bytes).also { SecureRandom().nextBytes(it) }.joinToString("") { "%02x".format(it) }
    }
}
