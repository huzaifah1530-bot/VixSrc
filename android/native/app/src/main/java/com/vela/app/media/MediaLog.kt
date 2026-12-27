package com.vela.app.media

import java.io.File
import java.time.Instant

/**
 * One line per playback event (cache, subtitle reads, Quick Resume), so a session's network use can be traced
 * afterwards: what started each request to the tunnel and why it stopped. A port of desktop/src/main/media/log.ts,
 * same format: `<ISO time> <event> <JSON fields>`, in `<files>/logs/playback.log`, rotated at 5 MB.
 */
object MediaLog {
    private const val MAX_BYTES = 5L * 1024 * 1024
    @Volatile private var file: File? = null
    /** Tests turn the console copy off. */
    @Volatile var quiet = false
    /** Where the console copy goes (Logcat on a device, stdout in tests). */
    @Volatile var console: (String) -> Unit = { println("[media] $it") }

    /** Where the log file goes (called once the app knows its folders). */
    fun setDir(dir: File) {
        file = try { dir.mkdirs(); File(dir, "playback.log") } catch (_: Exception) { null }
    }

    fun log(event: String, fields: Map<String, Any?> = emptyMap()) {
        val line = "${Instant.now()} $event ${json(fields)}"
        if (!quiet) console(line)
        val target = file ?: return
        synchronized(this) {
            try {
                if (target.length() > MAX_BYTES) target.renameTo(File(target.path + ".1"))
                target.appendText(line + "\n")
            } catch (_: Exception) { /* next time */ }
        }
    }

    private fun json(v: Any?): String = when (v) {
        null -> "null"
        is String -> "\"" + v.replace("\\", "\\\\").replace("\"", "\\\"").replace("\n", "\\n") + "\""
        is Number, is Boolean -> v.toString()
        is Map<*, *> -> v.entries.joinToString(",", "{", "}") { json(it.key.toString()) + ":" + json(it.value) }
        is Iterable<*> -> v.joinToString(",", "[", "]") { json(it) }
        else -> json(v.toString())
    }
}
