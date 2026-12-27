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
