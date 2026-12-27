package com.vela.app.media

import java.io.BufferedInputStream
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.net.SocketException
import java.security.SecureRandom
import java.util.Base64
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.Executors

/**
 * The one local HTTP server every part of the app reads media from (PLAN-android.md Part 2): the WebView's
 * `<video>` and hls.js, Media3, the sound reader for caption sync. Bound to 127.0.0.1 on a random port, every path
 * starts with a random secret, and any Host other than `127.0.0.1:<port>` is refused (no DNS rebinding), as on desktop.
 *
 * Each connection is served on its own thread with blocking I/O, so a slow reader slows only itself, and a full
 * socket holds its writer back the way Node's `drain` does on desktop.
 */
object MediaServer {
    val secret: String = ByteArray(18).also { SecureRandom().nextBytes(it) }.let { Base64.getUrlEncoder().withoutPadding().encodeToString(it) }

    @Volatile var port = 0
        private set
    @Volatile private var socket: ServerSocket? = null
    private val handlers = CopyOnWriteArrayList<(Exchange) -> Boolean>()
    private val pool = Executors.newCachedThreadPool { r -> Thread(r, "vela-media-conn").apply { isDaemon = true } }

    /** Adds a route. It returns false for paths it doesn't own; the next route is tried, then 404. */
    fun route(handler: (Exchange) -> Boolean) { handlers += handler }

    /**
     * Starts the server if it isn't running (first use, or after the socket died) and returns the port. Android can
     * stop the process at any time; a new process gets a new port and secret, and the player is handed new addresses.
     */
    @Synchronized
    fun ensure(): Int {
        socket?.let { if (!it.isClosed) return port }
        val s = ServerSocket(0, 50, InetAddress.getByName("127.0.0.1"))
        socket = s
        port = s.localPort
        Thread({ accept(s) }, "vela-media-accept").apply { isDaemon = true }.start()
        return port
    }

    /** `http://127.0.0.1:<port>/<secret>` */
    fun base(): String = "http://127.0.0.1:${ensure()}/$secret"

    @Synchronized
    fun stop() {
        socket?.close()
        socket = null
        port = 0
    }

    private fun accept(s: ServerSocket) {
        while (!s.isClosed) {
            val c = try { s.accept() } catch (_: IOException) { break }
            pool.execute { serve(c) }
        }
    }

    private fun serve(c: Socket) {
        c.use {
            c.tcpNoDelay = true
            val input = BufferedInputStream(c.getInputStream(), 16 * 1024)
            val output = c.getOutputStream()
            while (true) {
                val head = readHead(input) ?: return
                val ex = Exchange(head.method, head.target, head.headers, output)
                try {
                    dispatch(ex)
                } catch (_: Exception) {
                    if (!ex.headersSent) try { ex.respond(500, emptyMap(), 0) } catch (_: IOException) { return }
                    else return
                }
                if (!ex.complete || ex.closeAfter || head.headers["connection"].equals("close", true)) return
                try { output.flush() } catch (_: IOException) { return }
            }
        }
    }

    private fun dispatch(ex: Exchange) {
        ex.defaults["Access-Control-Allow-Origin"] = "*"
        ex.defaults["Access-Control-Allow-Headers"] = "*"
        ex.defaults["Access-Control-Expose-Headers"] = "content-length, content-range, accept-ranges"
        ex.defaults["Cache-Control"] = "no-store"
        if (ex.header("host") != "127.0.0.1:$port") return ex.respond(403, emptyMap(), 0)
        if (ex.method == "OPTIONS") return ex.respond(204, emptyMap(), 0)
        if (ex.method != "GET" && ex.method != "HEAD") return ex.respond(405, emptyMap(), 0)
        for (h in handlers) if (h(ex)) return
        ex.respond(404, emptyMap(), 0)
    }

    private class Head(val method: String, val target: String, val headers: Map<String, String>)

    /** The request line and headers, or null when the client closed the connection. Bodies are never expected. */
    private fun readHead(input: InputStream): Head? {
        val lines = ArrayList<String>()
        val line = StringBuilder()
        var total = 0
        while (true) {
            val b = try { input.read() } catch (_: SocketException) { -1 } catch (_: IOException) { -1 }
            if (b < 0) return null
            if (++total > 32 * 1024) return null
            if (b == '\n'.code) {
                if (line.isNotEmpty() && line[line.length - 1] == '\r') line.setLength(line.length - 1)
                if (line.isEmpty()) { if (lines.isEmpty()) continue else break }
                lines += line.toString()
                line.setLength(0)
            } else line.append(b.toChar())
        }
        val parts = lines[0].split(' ')
        if (parts.size < 3) return null
        val headers = HashMap<String, String>()
        for (l in lines.drop(1)) {
            val i = l.indexOf(':')
            if (i > 0) headers[l.substring(0, i).trim().lowercase()] = l.substring(i + 1).trim()
        }
        return Head(parts[0].uppercase(), parts[1], headers)
    }
}

/** One request and its answer. Routes write a head with [respond], then the body with [write]. */
class Exchange internal constructor(
    val method: String,
    /** The path and query, as sent. */
    val target: String,
    private val headers: Map<String, String>,
    private val out: OutputStream,
) {
    /** Sent with every answer unless a route overrides them (CORS, no caching). */
    internal val defaults = LinkedHashMap<String, String>()
    var headersSent = false
        private set
    private var remaining = -1L
    /** The client went away (a write failed). */
    var closed = false
        private set
    internal var closeAfter = false
    internal val complete get() = headersSent && remaining == 0L && !closed

    fun header(name: String): String? = headers[name.lowercase()]

    /** Writes the status and headers. `length` null means unknown: the connection closes after the body. */
    fun respond(status: Int, headers: Map<String, String>, length: Long?) {
        val all = LinkedHashMap(defaults)
        for ((k, v) in headers) {
            all.keys.firstOrNull { it.equals(k, true) }?.let { all.remove(it) }
            all[k] = v
        }
        all.keys.firstOrNull { it.equals("Content-Length", true) }?.let { all.remove(it) }
        val head = StringBuilder("HTTP/1.1 $status ${reason(status)}\r\n")
        for ((k, v) in all) head.append(k).append(": ").append(v).append("\r\n")
        if (length != null) head.append("Content-Length: ").append(length).append("\r\n") else { head.append("Connection: close\r\n"); closeAfter = true }
        head.append("\r\n")
        headersSent = true
        remaining = if (method == "HEAD") 0 else length ?: Long.MAX_VALUE
        if (length == null && method != "HEAD") remaining = Long.MAX_VALUE
        if (status == 204 || status == 304) remaining = 0
        try { out.write(head.toString().toByteArray(Charsets.ISO_8859_1)); if (remaining == 0L) out.flush() } catch (e: IOException) { closed = true; throw e }
    }

    /** Writes part of the body. Throws when the client has gone, so the route stops reading for it. */
    fun write(b: ByteArray, off: Int = 0, len: Int = b.size) {
        try { out.write(b, off, len) } catch (e: IOException) { closed = true; throw e }
        if (remaining != Long.MAX_VALUE) remaining -= len
    }

    /** The answer is done. With an unknown length, the connection closes. */
    fun end() {
        try { out.flush() } catch (_: IOException) { closed = true }
        if (remaining == Long.MAX_VALUE) { closeAfter = true; remaining = 0 }
    }

    /** Cuts the answer off: the client sees a broken connection, as `res.destroy()` on desktop. */
    fun abort() { closed = true; closeAfter = true }

    private fun reason(s: Int) = when (s) {
        200 -> "OK"; 204 -> "No Content"; 206 -> "Partial Content"; 400 -> "Bad Request"; 403 -> "Forbidden"; 404 -> "Not Found"
        405 -> "Method Not Allowed"; 416 -> "Range Not Satisfiable"; 500 -> "Internal Server Error"; 502 -> "Bad Gateway"; else -> "Status"
    }
}
