package com.vela.app.subtitles

import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin

/**
 * The page's side of [SubtitleStore] (android/host/replace/media/remux.ts): open a track and get its local address,
 * answer the server's requests for a track's text, mark a track's text final, drop tracks.
 *
 * A request the page must answer arrives as the `subRequest` event `{ request, id, query }`; the page replies with
 * `answer({ request, text })`, `answer({ request, missing: true })` (404) or `answer({ request })` (502). The server's
 * connection thread waits for that reply, never a plugin thread, so the page's other plugin calls carry on meanwhile.
 */
@CapacitorPlugin(name = "VelaSubs")
class VelaSubsPlugin : Plugin() {
    override fun load() {
        SubtitleStore.asker = { ask ->
            notifyListeners("subRequest", JSObject().put("request", ask.request).put("id", ask.id).put("query", ask.query))
        }
    }

    override fun handleOnDestroy() {
        SubtitleStore.asker = null
    }

    /** `{}` → `{ id, url }` */
    @PluginMethod
    fun open(call: PluginCall) {
        try {
            val (id, url) = SubtitleStore.open()
            call.resolve(JSObject().put("id", id).put("url", url))
        } catch (e: Exception) {
            call.reject(e.message ?: "The local subtitle server couldn’t start.", e)
        }
    }

    /** `{ request, text?, missing? }` */
    @PluginMethod
    fun answer(call: PluginCall) {
        val request = call.getString("request") ?: return call.reject("request is required")
        SubtitleStore.answer(request, SubtitleAnswer(call.getString("text"), call.getBoolean("missing", false) == true))
        call.resolve()
    }

    /** `{ id, text }`: the track's text won't change; serve it without asking. */
    @PluginMethod
    fun put(call: PluginCall) {
        val id = call.getString("id") ?: return call.reject("id is required")
        val text = call.getString("text") ?: return call.reject("text is required")
        SubtitleStore.put(id, text)
        call.resolve()
    }

    /** `{ ids: string[] }` */
    @PluginMethod
    fun drop(call: PluginCall) {
        val ids = call.getArray("ids")?.toList<Any>()?.filterIsInstance<String>() ?: emptyList()
        SubtitleStore.drop(ids)
        call.resolve()
    }

    @PluginMethod
    fun clear(call: PluginCall) {
        SubtitleStore.clear()
        call.resolve()
    }
}
