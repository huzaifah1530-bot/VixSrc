package com.vela.app.media

import android.util.Log
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch
import org.json.JSONObject
import java.io.File

/**
 * The page's handle on [FileCache]: open a remote file and get its local address, drop files, read the counts.
 * Media bytes never cross this bridge; the page and Media3 read them from the local server.
 */
@CapacitorPlugin(name = "VelaMedia")
class VelaMediaPlugin : Plugin() {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)

    override fun load() {
        CacheSettings.root = File(context.cacheDir, "vela-cache")
        MediaLog.setDir(File(context.filesDir, "logs"))
        MediaLog.console = { Log.i("VelaMedia", it) }
        ResumeService.root = File(context.cacheDir, "vela-stream")
    }

    // ── Other servers' streams (resumeCache.* in the page) ───────────────

    private fun headersOf(call: PluginCall): Map<String, String> {
        val o = call.getObject("headers") ?: return emptyMap()
        val out = LinkedHashMap<String, String>()
        for (k in o.keys()) { val v = o.opt(k); if (v is String && k.length < 100) out[k] = v }
        return out
    }

    private fun started(call: PluginCall, s: StartedSession?) {
        call.resolve(if (s == null) JSObject().put("session", JSONObject.NULL) else JSObject().put("session", JSObject().put("id", s.id).put("url", s.url)))
    }

    /** `{ key, url, headers, position, source? }` → `{ session: { id, url } | null }` (an HLS stream). */
    @PluginMethod
    fun resumeBegin(call: PluginCall) {
        val key = call.getString("key") ?: return call.reject("key is required")
        val url = call.getString("url") ?: return call.reject("url is required")
        val headers = headersOf(call)
        val position = call.getDouble("position") ?: 0.0
        val source = call.getString("source")
        scope.launch {
            try { started(call, ResumeService.begin(key, url, headers, position, source)) }
            catch (e: Exception) { call.reject(e.message ?: "The stream couldn’t be opened.", e) }
        }
    }

    /** `{ key, url, headers, position, format? }` → `{ session: { id, url } | null }` (a file). */
    @PluginMethod
    fun resumeBeginFile(call: PluginCall) {
        val key = call.getString("key") ?: return call.reject("key is required")
        val url = call.getString("url") ?: return call.reject("url is required")
        val headers = headersOf(call)
        val position = call.getDouble("position") ?: 0.0
        val format = call.getString("format")
        scope.launch {
            try { started(call, ResumeService.beginFile(key, url, headers, position, format)) }
            catch (e: Exception) { call.reject(e.message ?: "The file couldn’t be opened.", e) }
        }
    }

    /** `{ id }` → `{ status: ResumeStatus | null }` */
    @PluginMethod
    fun resumeStatus(call: PluginCall) {
        val id = call.getString("id") ?: return call.reject("id is required")
        val s = ResumeService.status(id) ?: return call.resolve(JSObject().put("status", JSONObject.NULL))
        call.resolve(JSObject().put("status", JSObject()
            .put("savedFrom", s.savedFrom).put("savedUntil", s.savedUntil).put("attached", s.attached)
            .put("rate", s.rate ?: JSONObject.NULL).put("failed", s.failed ?: JSONObject.NULL).put("complete", s.complete)))
    }

    /** `{ id, url, headers, source? }` */
    @PluginMethod
    fun resumeAttach(call: PluginCall) {
        val id = call.getString("id") ?: return call.reject("id is required")
        val url = call.getString("url") ?: return call.reject("url is required")
        ResumeService.attach(id, url, headersOf(call), call.getString("source"))
        call.resolve()
    }

    /** `{ id, position, bufferedTo? }`, every few seconds while playing. */
    @PluginMethod
    fun resumeNote(call: PluginCall) {
        val id = call.getString("id") ?: return call.reject("id is required")
        val t = call.getDouble("position")?.takeIf { it.isFinite() && it >= 0 } ?: 0.0
        val e = call.getDouble("bufferedTo")?.takeIf { it.isFinite() && it >= 0 } ?: t
        ResumeService.note(id, t, e)
        call.resolve()
    }

    /** `{ id, position, duration }`: the viewer left, or the stream was replaced. */
    @PluginMethod
    fun resumeFinish(call: PluginCall) {
        val id = call.getString("id") ?: return call.reject("id is required")
        val position = call.getDouble("position")?.takeIf { it.isFinite() && it >= 0 } ?: 0.0
        val duration = call.getDouble("duration")?.takeIf { it.isFinite() && it >= 0 } ?: 0.0
        scope.launch { ResumeService.finish(id, position, duration); call.resolve() }
    }

    /** `{ id }`: the session couldn't play the stream. */
    @PluginMethod
    fun resumeDiscard(call: PluginCall) {
        val id = call.getString("id") ?: return call.reject("id is required")
        scope.launch { ResumeService.discard(id); call.resolve() }
    }

    /** `{ headers | null }`: see [PlaybackHeaders]. */
    @PluginMethod
    fun setPlaybackHeaders(call: PluginCall) {
        PlaybackHeaders.current = if (call.getObject("headers") == null) null else headersOf(call).takeIf { it.isNotEmpty() }
        call.resolve()
    }

    /** `{ url, key, name, tag? }` → `{ url (for=play), base (address without ?for), size }` */
    @PluginMethod
    fun open(call: PluginCall) {
        val url = call.getString("url") ?: return call.reject("url is required")
        val key = call.getString("key") ?: return call.reject("key is required")
        val name = call.getString("name") ?: "video"
        val tag = call.getBoolean("tag", false) ?: false
        scope.launch {
            try {
                val h = FileCache.open(url, key, name, tag)
                val play = h.url("play")
                call.resolve(JSObject().put("url", play).put("base", play.substringBefore("?for=")).put("size", h.size))
            } catch (e: UpstreamError) {
                call.reject(e.message, if (e.status > 0) "HTTP_${e.status}" else "UPSTREAM", e)
            } catch (e: Exception) {
                call.reject(e.message ?: "The file couldn’t be opened.", e)
            }
        }
    }

    /** `{ keep? }`: drops every cached file except `keep`. */
    @PluginMethod
    fun release(call: PluginCall) {
        val keep = call.getString("keep")
        scope.launch { FileCache.release(keep); call.resolve() }
    }

    /** `{ key }` → the file's [CacheStats], or null. */
    @PluginMethod
    fun stats(call: PluginCall) {
        val key = call.getString("key") ?: return call.reject("key is required")
        scope.launch {
            val s = FileCache.stats(key) ?: return@launch call.resolve(JSObject().put("stats", null))
            val served = JSObject().also { o -> s.servedBytes.forEach { (k, v) -> o.put(k, v) } }
            call.resolve(JSObject().put("stats", JSObject()
                .put("requests", s.requests).put("fetchedBytes", s.fetchedBytes).put("refetchedBytes", s.refetchedBytes)
                .put("storedBytes", s.storedBytes).put("servedBytes", served)))
        }
    }
}
