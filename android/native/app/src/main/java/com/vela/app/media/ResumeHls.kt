// HLS playlists for the stream proxy and Quick Resume. A port of desktop/src/shared/resumeHls.ts (itself a port of
// iOS Services/Cache/ResumeCachePlaylist.swift), names and rules unchanged, checked against the desktop's vectors in
// ResumeHlsTest.
//
// A playlist is rewritten so every file it points at goes through the local server, under a name that depends only on
// where the file sits in the playlist, not on its address. The same episode therefore has the same names every time,
// even when the host hands out new signed addresses.
//
//   m.m3u8             the playlist the player starts from (master or media)
//   v<i>.m3u8          the i-th variant of a master;  r<j>.m3u8  the j-th audio/subtitle rendition
//   <stem>-s<n>.<ext>  the n-th segment of the playlist <stem>;  <stem>-map<k>.<ext>  init segments;  <stem>-key<k>.key  keys
package com.vela.app.media

import okhttp3.HttpUrl.Companion.toHttpUrlOrNull

enum class RefKind { PLAYLIST, SEGMENT, KEY, MAP }

data class HlsRef(val name: String, val url: String, val kind: RefKind)

class ParsedPlaylist {
    /** The playlist with local names in place of addresses. */
    var text = ""
    val refs = ArrayList<HlsRef>()
    var isMaster = false
    /** A media playlist that ends (#EXT-X-ENDLIST). Live playlists aren't cached. */
    var isComplete = false
    /** Media playlists: the length of each segment. */
    val durations = ArrayList<Double>()
    /** Masters: the renditions that are subtitles or captions ("r1.m3u8"). They pass through but are never kept. */
    val subtitleRenditions = ArrayList<String>()
    /** Masters: each variant's bandwidth and size ("5000000|1920x1080"), to tell whether it is the one that was saved. */
    val variantInfo = LinkedHashMap<String, String>()
    /** Why this playlist can't go through the cache, if it can't. */
    var unsupported: String? = null
}

object ResumeHls {
    const val MASTER_NAME = "m.m3u8"

    fun stemOf(playlist: String) = if (playlist.endsWith(".m3u8")) playlist.dropLast(5) else playlist

    /** The playlist that lists a file: "v0-s12.ts" → "v0.m3u8"; the variants and renditions → the master. */
    fun ownerOf(name: String): String {
        if (name.endsWith(".m3u8")) return MASTER_NAME
        val dash = name.indexOf('-')
        return (if (dash >= 0) name.substring(0, dash) else name) + ".m3u8"
    }

    private class Spot(val start: Int, val value: String, val end: Int)

    /**
     * Where `KEY=value` or `KEY="value"` sits in a tag line. The name has to start the list or follow a comma, so
     * BANDWIDTH doesn't match AVERAGE-BANDWIDTH.
     */
    private fun locate(key: String, line: String): Spot? {
        var from = 0
        while (true) {
            val at = line.indexOf("$key=", from)
            if (at < 0) return null
            from = at + key.length + 1
            if (at > 0 && line[at - 1] != ',' && line[at - 1] != ':') continue
            if (from < line.length && line[from] == '"') {
                val close = line.indexOf('"', from + 1)
                if (close < 0) return null
                return Spot(at, line.substring(from + 1, close), close + 1)
            }
            val comma = line.indexOf(',', from)
            val end = if (comma < 0) line.length else comma
            return Spot(at, line.substring(from, end), end)
        }
    }

    fun attribute(key: String, line: String): String? = locate(key, line)?.value

    private fun replacing(key: String, line: String, value: String): String {
        val spot = locate(key, line) ?: return line
        return "${line.substring(0, spot.start)}$key=\"$value\"${line.substring(spot.end)}"
    }

    private fun removing(key: String, line: String): String {
        val spot = locate(key, line) ?: return line
        var head = line.substring(0, spot.start)
        var tail = line.substring(spot.end)
        if (tail.startsWith(",")) tail = tail.substring(1)
        else if (head.endsWith(",")) head = head.dropLast(1)
        return head + tail
    }

    private val EXT = Regex("^[a-z0-9]+$")

    private fun fileExtension(url: String, fallback: String): String {
        val path = url.toHttpUrlOrNull()?.encodedPath ?: url
        val dot = path.lastIndexOf('.')
        val ext = if (dot >= 0) path.substring(dot + 1).lowercase() else ""
        return if (ext.isNotEmpty() && ext.length <= 5 && EXT.matches(ext)) ext else fallback
    }

    /** JavaScript's parseFloat: the longest number at the start, NaN when there is none. */
    private val LEADING_NUMBER = Regex("""^\s*[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?""")

    /** `#EXTINF:9.009,title` → 9.009 */
    private fun durationOf(line: String): Double {
        val colon = line.indexOf(':')
        if (colon < 0) return 0.0
        val n = LEADING_NUMBER.find(line.substring(colon + 1))?.value?.trim()?.toDoubleOrNull() ?: return 0.0
        return if (n.isFinite()) n else 0.0
    }

    /** `new URL(reference, base).href`: OkHttp's HttpUrl follows the same URL standard (http and https only). */
    private fun resolve(reference: String, base: String): String? {
        reference.toHttpUrlOrNull()?.let { return it.toString() }
        return base.toHttpUrlOrNull()?.resolve(reference)?.toString()
    }

    private val UNSUPPORTED_TAG = Regex("^#EXT-X-(BYTERANGE|PART|PRELOAD-HINT|I-FRAMES-ONLY|DEFINE)")
    private val HTTP = Regex("^https?:")

    fun parsePlaylist(source: String, base: String, name: String): ParsedPlaylist {
        val result = ParsedPlaylist()
        val lines = source.replace("\r\n", "\n").split('\n')
        result.isMaster = lines.any { it.startsWith("#EXT-X-STREAM-INF") }
        if (!(lines.firstOrNull()?.removePrefix("\uFEFF")?.startsWith("#EXTM3U") ?: false)) { result.unsupported = "not a playlist"; return result }

        val stem = stemOf(name)
        val out = ArrayList<String>()
        var variants = 0; var renditions = 0; var segments = 0; var maps = 0; var keys = 0
        var expectVariant = false; var expectSegment = false
        var pendingInfo = ""

        for (raw in lines) {
            val line = raw.trim()
            if (line.isEmpty()) continue
            if (!line.startsWith("#")) {
                val url = resolve(line, base) ?: run { result.unsupported = "bad address"; return result }
                if (expectVariant) {
                    val local = "v${variants++}.m3u8"
                    result.variantInfo[local] = pendingInfo
                    result.refs += HlsRef(local, url, RefKind.PLAYLIST)
                    out += local
                    expectVariant = false
                } else if (expectSegment) {
                    val local = "$stem-s${segments++}.${fileExtension(url, "ts")}"
                    result.refs += HlsRef(local, url, RefKind.SEGMENT)
                    out += local
                    expectSegment = false
                } else {
                    result.unsupported = "an address with no tag"
                    return result
                }
                continue
            }

            if (line.startsWith("#EXT-X-STREAM-INF")) {
                expectVariant = true
                pendingInfo = "${attribute("BANDWIDTH", line) ?: ""}|${attribute("RESOLUTION", line) ?: ""}"
                out += line
            } else if (line.startsWith("#EXTINF")) {
                expectSegment = true
                result.durations += durationOf(line)
                out += line
            } else if (line.startsWith("#EXT-X-ENDLIST")) {
                result.isComplete = true
                out += line
            } else if (UNSUPPORTED_TAG.containsMatchIn(line)) {
                result.unsupported = line.take(24)
                return result
            } else if (line.startsWith("#EXT-X-I-FRAME-STREAM-INF") || line.startsWith("#EXT-X-SESSION-KEY")) {
                // Trick-play playlists and session keys aren't needed to play.
                continue
            } else if (line.startsWith("#EXT-X-MEDIA:")) {
                val uri = attribute("URI", line)
                if (uri != null) {
                    val url = resolve(uri, base) ?: run { result.unsupported = "bad address"; return result }
                    val local = "r${renditions++}.m3u8"
                    val type = attribute("TYPE", line)
                    if (type == "SUBTITLES" || type == "CLOSED-CAPTIONS") result.subtitleRenditions += local
                    result.refs += HlsRef(local, url, RefKind.PLAYLIST)
                    out += replacing("URI", line, local)
                } else {
                    out += line
                }
            } else if (line.startsWith("#EXT-X-KEY:")) {
                val method = attribute("METHOD", line) ?: "NONE"
                val uri = attribute("URI", line)
                val url = if (!uri.isNullOrEmpty()) resolve(uri, base) else null
                if (method == "NONE") {
                    out += line
                } else if (method == "AES-128" && url != null && HTTP.containsMatchIn(url)) {
                    val local = "$stem-key${keys++}.key"
                    result.refs += HlsRef(local, url, RefKind.KEY)
                    out += replacing("URI", line, local)
                } else {
                    result.unsupported = "encryption $method"
                    return result
                }
            } else if (line.startsWith("#EXT-X-MAP:")) {
                val uri = attribute("URI", line)
                val url = (if (!uri.isNullOrEmpty()) resolve(uri, base) else null) ?: run { result.unsupported = "bad init segment"; return result }
                if (attribute("BYTERANGE", line) != null) { result.unsupported = "init segment byte range"; return result }
                val local = "$stem-map${maps++}.${fileExtension(url, "mp4")}"
                result.refs += HlsRef(local, url, RefKind.MAP)
                out += replacing("URI", line, local)
            } else {
                out += line
            }
        }
        result.text = out.joinToString("\n") + "\n"
        return result
    }

    /**
     * The master with only one variant: what the viewer was watching, so the player doesn't pick a quality that was
     * never saved. Renditions (separate sound, subtitles) stay when `available` says they were saved.
     */
    fun reduceMaster(text: String, keeping: String, available: (String) -> Boolean): String {
        val kept = ArrayList<String>()
        var pending: String? = null
        var subtitleGroups = 0
        for (line in text.split('\n')) {
            if (line.startsWith("#EXT-X-STREAM-INF")) {
                pending = line
            } else if (pending != null && !line.startsWith("#") && line != "") {
                if (line == keeping) { kept += pending; kept += line }
                pending = null
            } else if (line.startsWith("#EXT-X-MEDIA:") && attribute("URI", line) != null && !available(attribute("URI", line)!!)) {
                continue
            } else {
                if (line.startsWith("#EXT-X-MEDIA:") && attribute("TYPE", line) == "SUBTITLES") subtitleGroups++
                kept += line
            }
        }
        // A variant may not name a subtitle group that no longer has members.
        val lines = if (subtitleGroups == 0) kept.map { if (it.startsWith("#EXT-X-STREAM-INF")) removing("SUBTITLES", it) else it } else kept
        return lines.joinToString("\n")
    }

    /** The index of the segment that holds `seconds`, from the segment lengths. */
    fun segmentAt(seconds: Double, durations: List<Double>): Int {
        var total = 0.0
        for (i in durations.indices) {
            total += durations[i]
            if (seconds < total) return i
        }
        return maxOf(0, durations.size - 1)
    }

    fun contentTypeFor(name: String): String = when (name.substring(name.lastIndexOf('.') + 1).lowercase()) {
        "m3u8" -> "application/vnd.apple.mpegurl"
        "ts" -> "video/mp2t"
        "m4s", "mp4", "m4v" -> "video/mp4"
        "m4a", "aac" -> "audio/aac"
        "vtt", "webvtt" -> "text/vtt"
        else -> "application/octet-stream"
    }

    /** HLS by its address: ".m3u8" anywhere, or VixSrc's /playlist/ links (which carry no extension). */
    fun looksLikeHls(url: String, allowLocal: Boolean = false): Boolean {
        val u = url.toHttpUrlOrNull() ?: return false
        // The app's own local servers are never cached (tests pass allowLocal).
        if (!allowLocal && (u.host == "127.0.0.1" || u.host == "localhost")) return false
        if (url.lowercase().contains(".m3u8")) return true
        return u.host.lowercase().contains("vixsrc") && u.encodedPath.startsWith("/playlist")
    }
}
