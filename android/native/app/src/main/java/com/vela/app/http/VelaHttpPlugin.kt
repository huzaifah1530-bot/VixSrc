package com.vela.app.http

import android.app.ActivityManager
import android.content.Context
import android.os.Build
import android.os.StatFs
import android.provider.Settings
import android.util.DisplayMetrics
import android.view.WindowManager
import com.getcapacitor.JSArray
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import okhttp3.Call
import okhttp3.Callback
import okhttp3.Headers
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import org.json.JSONArray
import java.io.IOException
import java.io.InterruptedIOException
import java.net.ConnectException
import java.net.NoRouteToHostException
import java.net.SocketTimeoutException
import java.net.UnknownHostException
import java.util.Base64
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit
import javax.net.ssl.SSLException

/**
 * The HTTP client behind `nativeFetch` (android/host/native/http.ts), which the desktop main-process modules call as
 * `fetch`. Node's fetch lets them send headers a browser forbids (User-Agent, Referer, Origin, Cookie) and read a
 * redirect instead of following it; the WebView's fetch can't, so their requests come here.
 *
 * Contract (the TypeScript side depends on every line of it):
 *
 * `request({ id, url, method, headers: [[name, value], ...], body?, bodyBase64?, redirect: 'follow' | 'manual',
 *   timeoutMs? })` resolves `{ status, statusText, headers: [[name, value], ...], url, redirected, bodyBase64 }`.
 * - `headers` keep their order and repeats (two Set-Cookie lines stay two pairs).
 * - `body` is text sent as UTF-8; `bodyBase64` is bytes. At most one is set. No Content-Type is added: the caller's
 *   header list is sent as it is.
 * - `redirect: 'manual'` returns the 3xx itself, with its Location header. `'follow'` follows up to OkHttp's limit
 *   (20, as Node's fetch) and `url` is the last address.
 * - No User-Agent from the caller means the desktop's `DESKTOP_UA` (Node's fetch sends its own; Android sends what the
 *   desktop's requests look like, never "okhttp/…").
 * - No Accept-Encoding from the caller: OkHttp asks for gzip and unpacks it, so the body is plain. With one, the
 *   header is sent as given and the body comes back exactly as the server sent it.
 * - `timeoutMs` bounds the whole call. Without it the limits are Node's: 10 s to connect, 300 s between bytes.
 * - Failures (DNS, refused, TLS, timeout, cancelled) reject with the system's message and one of the codes in
 *   [errorCode]; nativeFetch turns them into Node's `TypeError: fetch failed`.
 *
 * `abort({ id })` cancels the call started with that id. Its `request` then rejects with code `ABORTED`.
 *
 * Bodies here are small (JSON, HTML, a zip of subtitles). Media never comes through the bridge: it goes to VelaMedia.
 */
@CapacitorPlugin(name = "VelaHttp")
class VelaHttpPlugin : Plugin() {
    private val calls = ConcurrentHashMap<String, Call>()
    /** Ids cancelled by [abort], so their failure says ABORTED and a `timeoutMs` that ran out says ETIMEDOUT. */
    private val aborted = ConcurrentHashMap.newKeySet<String>()

    @PluginMethod
    fun request(call: PluginCall) {
        val id = call.getString("id") ?: return call.reject("id is required")
        val url = call.getString("url") ?: return call.reject("url is required")
        val method = (call.getString("method") ?: "GET").uppercase()
        val manual = call.getString("redirect") == "manual"
        val timeoutMs = call.getInt("timeoutMs")

        val request = try {
            val list = call.getArray("headers") ?: JSArray()
            val headers = (0 until list.length()).map { i -> list.getJSONArray(i).let { it.getString(0) to it.getString(1) } }
            val bytes = call.getString("bodyBase64")?.let { Base64.getDecoder().decode(it) }
                ?: call.getString("body")?.toByteArray(Charsets.UTF_8)
            buildRequest(url, method, headers, bytes)
        } catch (e: IllegalArgumentException) {
            // A malformed URL or header: the same answer Node's fetch gives before it sends anything.
            return call.reject(e.message ?: "Invalid request", "INVALID", e)
        }
        val client = if (manual) manualClient else followClient
        val okCall = client.newCall(request)
        if (timeoutMs != null && timeoutMs > 0) okCall.timeout().timeout(timeoutMs.toLong(), TimeUnit.MILLISECONDS)
        calls[id] = okCall
        val js = call
        okCall.enqueue(object : Callback {
            override fun onFailure(call: Call, e: IOException) {
                calls.remove(id)
                val code = if (aborted.remove(id)) "ABORTED" else errorCode(e)
                js.reject(e.message ?: e.javaClass.simpleName, code, e)
            }

            override fun onResponse(call: Call, response: Response) {
                try {
                    response.use { js.resolve(describe(it)) }
                } catch (e: IOException) {
                    val code = if (aborted.remove(id)) "ABORTED" else errorCode(e)
                    js.reject(e.message ?: e.javaClass.simpleName, code, e)
                } catch (e: TooLarge) {
                    js.reject(e.message, "TOO_LARGE")
                } finally {
                    calls.remove(id)
                    aborted.remove(id)
                }
            }
        })
    }

    @PluginMethod
    fun abort(call: PluginCall) {
        val id = call.getString("id") ?: return call.reject("id is required")
        calls.remove(id)?.let { aborted.add(id); it.cancel() }
        call.resolve()
    }

    /**
     * What `os` and the tunnel's device header need (android/host/native/device.ts reads it once at boot).
     * `screen` is the whole display in physical pixels, as the desktop sends (size × scale factor), not the window.
     */
    @PluginMethod
    fun deviceInfo(call: PluginCall) {
        val ctx = context
        val memory = ActivityManager.MemoryInfo().also {
            (ctx.getSystemService(Context.ACTIVITY_SERVICE) as ActivityManager).getMemoryInfo(it)
        }
        val (w, h) = displaySize(ctx)
        val density = ctx.resources.displayMetrics.density
        val stat = try { StatFs(ctx.filesDir.absolutePath) } catch (_: IllegalArgumentException) { null }
        val name = try { Settings.Global.getString(ctx.contentResolver, Settings.Global.DEVICE_NAME) } catch (_: Exception) { null }
        val cpu = if (Build.VERSION.SDK_INT >= 31) Build.SOC_MODEL.takeIf { it.isNotBlank() && it != Build.UNKNOWN } else null
        call.resolve(JSObject()
            .put("model", Build.MODEL)
            .put("manufacturer", Build.MANUFACTURER)
            .put("release", Build.VERSION.RELEASE)
            .put("sdk", Build.VERSION.SDK_INT)
            .put("abi", Build.SUPPORTED_ABIS.firstOrNull() ?: "")
            .put("cpu", cpu ?: Build.HARDWARE)
            .put("cores", Runtime.getRuntime().availableProcessors())
            .put("totalMemBytes", memory.totalMem)
            .put("diskBytes", stat?.totalBytes ?: 0L)
            .put("diskFreeBytes", stat?.availableBytes ?: 0L)
            .put("screen", JSObject().put("w", w).put("h", h).put("density", density.toDouble()))
            .put("deviceName", name?.takeIf { it.isNotBlank() } ?: Build.MODEL))
    }

    private fun describe(response: Response): JSObject {
        val headers = JSArray()
        for ((name, value) in response.headers) headers.put(JSONArray().put(name).put(value))
        val body = response.body
        val length = body.contentLength()
        if (length > MAX_BODY) throw TooLarge()
        val bytes = body.source().let { source ->
            // Read in steps so a server that sends more than it announced (or announces nothing) is still capped.
            val buffer = okio.Buffer()
            while (source.read(buffer, 64 * 1024L) != -1L) if (buffer.size > MAX_BODY) throw TooLarge()
            buffer.readByteArray()
        }
        return JSObject()
            .put("status", response.code)
            .put("statusText", response.message)
            .put("headers", headers)
            .put("url", response.request.url.toString())
            .put("redirected", response.priorResponse != null)
            .put("bodyBase64", Base64.getEncoder().encodeToString(bytes))
    }

    private fun displaySize(ctx: Context): Pair<Int, Int> {
        val wm = ctx.getSystemService(Context.WINDOW_SERVICE) as WindowManager
        return if (Build.VERSION.SDK_INT >= 30) {
            val b = wm.maximumWindowMetrics.bounds
            b.width() to b.height()
        } else {
            val m = DisplayMetrics()
            @Suppress("DEPRECATION") wm.defaultDisplay.getRealMetrics(m)
            m.widthPixels to m.heightPixels
        }
    }

    private class TooLarge : Exception("The response is larger than ${MAX_BODY / (1024 * 1024)} MB.")

    companion object {
        /** desktop/src/main/http.ts `DESKTOP_UA`. `npm run test:shims` fails if the two differ. */
        const val DESKTOP_UA =
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/135.0.0.0 Safari/537.36"

        /** Far above any JSON, page or subtitle zip; a body this big would not survive the trip through the bridge. */
        const val MAX_BODY = 48L * 1024 * 1024

        /** Methods OkHttp (like HTTP) won't send without a body; Node's fetch sends an empty one. */
        private val BODY_REQUIRED = setOf("POST", "PUT", "PATCH", "PROPPATCH", "REPORT", "QUERY")

        /**
         * One client for every request, so connections and HTTP/2 sessions are shared. No cookie jar (OkHttp's default
         * keeps none): a request carries cookies only when its caller sends a Cookie header, as with Node's fetch.
         * Trust is the system's (network_security_config.xml), never user-added CAs.
         */
        val followClient: OkHttpClient = OkHttpClient.Builder()
            .protocols(listOf(Protocol.HTTP_2, Protocol.HTTP_1_1))
            .connectTimeout(10, TimeUnit.SECONDS)
            .readTimeout(300, TimeUnit.SECONDS)
            .writeTimeout(300, TimeUnit.SECONDS)
            .followRedirects(true)
            .followSslRedirects(true)
            .build()

        /** The same client (same pool) with redirects returned to the caller, for `redirect: 'manual'`. */
        val manualClient: OkHttpClient = followClient.newBuilder().followRedirects(false).followSslRedirects(false).build()

        /** The OkHttp request for one `request` call (see the contract at the top). */
        fun buildRequest(url: String, method: String, headerPairs: List<Pair<String, String>>, bytes: ByteArray?): Request {
            val headers = Headers.Builder()
            // addUnsafeNonAscii: Node sends a header value's bytes as they are; OkHttp would refuse non-ASCII.
            for ((name, value) in headerPairs) headers.addUnsafeNonAscii(name, value)
            if (headers["User-Agent"] == null) headers.add("User-Agent", DESKTOP_UA)
            // A null media type keeps OkHttp from adding a Content-Type (or a charset) of its own.
            val body = when {
                bytes != null && method != "GET" && method != "HEAD" -> bytes.toRequestBody(null)
                method in BODY_REQUIRED -> ByteArray(0).toRequestBody(null)
                else -> null
            }
            return Request.Builder().url(url).headers(headers.build()).method(method, body).build()
        }
        /** Node-style codes for the error's cause (`err.cause.code`), so a log reads the same on both platforms. */
        fun errorCode(e: Throwable): String = when (e) {
            is UnknownHostException -> "ENOTFOUND"
            is ConnectException -> "ECONNREFUSED"
            is NoRouteToHostException -> "EHOSTUNREACH"
            is SocketTimeoutException -> "ETIMEDOUT"
            is SSLException -> "CERT"
            // OkHttp's whole-call timeout (timeoutMs) ends the call with a plain InterruptedIOException("timeout").
            is InterruptedIOException -> "ETIMEDOUT"
            else -> "ECONNRESET"
        }
    }
}
