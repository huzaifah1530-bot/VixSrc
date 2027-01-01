package com.vela.app.system

import android.app.Activity
import android.content.ActivityNotFoundException
import android.content.Intent
import android.content.pm.ActivityInfo
import android.graphics.Typeface
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import android.view.WindowManager
import android.view.accessibility.CaptioningManager
import androidx.activity.BackEventCompat
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.ActivityResult
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.ActivityCallback
import com.getcapacitor.annotation.CapacitorPlugin
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import org.json.JSONObject

/**
 * What the desktop app gets from Electron and Windows and Android gives through the OS: `vela://` links, the back
 * button, the browser, files for backups, the caption style, full screen and keeping the screen on.
 *
 * Events (all through `addListener`):
 * - `deepLink` `{ kind: 'title', id } | { kind: 'party', link }`. Kept until the host listens, so the link that
 *   launched the app isn't lost while the page loads.
 * - `back` `{ seq }`: answer with `backHandled({ seq, handled })` within [BACK_ANSWER_MS] (see [BackGate]).
 * - `backProgress` `{ phase: 'start' | 'progress' | 'cancel', progress, edge }`: the predictive back gesture, so the
 *   page's pop animation can follow the finger.
 */
@CapacitorPlugin(name = "VelaSystem")
class VelaSystemPlugin : Plugin() {
    private val main = Handler(Looper.getMainLooper())
    private val io = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private lateinit var gate: BackGate
    private var fullScreen = false
    /** The orientation to go back to after full screen, when full screen locked a phone to landscape. */
    private var orientationBefore: Int? = null

    private val backCallback = object : OnBackPressedCallback(true) {
        override fun handleOnBackStarted(backEvent: BackEventCompat) = progress("start", backEvent)
        override fun handleOnBackProgressed(backEvent: BackEventCompat) = progress("progress", backEvent)
        override fun handleOnBackCancelled() {
            notifyListeners("backProgress", JSObject().put("phase", "cancel").put("progress", 0).put("edge", "left"))
        }
        override fun handleOnBackPressed() {
            // While the page is still loading nobody can answer, so Android gets the press straight away.
            if (!hasListeners("back")) return leaveApp()
            notifyListeners("back", JSObject().put("seq", gate.press()))
        }
    }

    override fun load() {
        gate = BackGate(
            BACK_ANSWER_MS,
            schedule = { ms, task -> val r = Runnable(task); main.postDelayed(r, ms); { main.removeCallbacks(r) } },
            exit = ::leaveApp,
        )
        // Registered on the activity's dispatcher, which on Android 13 and newer registers an OnBackInvokedCallback
        // for us (the manifest opts in with enableOnBackInvokedCallback), so the system's predictive back gesture
        // reaches handleOnBackStarted/Progressed while the finger moves.
        activity.runOnUiThread {
            activity.onBackPressedDispatcher.addCallback(activity, backCallback)
            installFullScreenClient()
        }
    }

    /**
     * The player goes full screen with the page's own `requestFullscreen()`, as on desktop. The WebView hands that to
     * `onShowCustomView`, and Capacitor's client answers it by leaving full screen at once, so the page never stays
     * there. This client shows the full-screen view over the app instead and hides the system bars, so
     * `document.fullscreenElement`, `fullscreenchange` and the player's own code behave as they do in Electron.
     */
    private fun installFullScreenClient() {
        val web = bridge.webView
        web.webChromeClient = object : com.getcapacitor.BridgeWebChromeClient(bridge) {
            private var shown: android.view.View? = null
            private var hidden: CustomViewCallback? = null

            override fun onShowCustomView(view: android.view.View, callback: CustomViewCallback) {
                if (shown != null) { callback.onCustomViewHidden(); return }
                shown = view
                hidden = callback
                view.setBackgroundColor(android.graphics.Color.BLACK)
                (activity.window.decorView as android.view.ViewGroup).addView(
                    view, android.view.ViewGroup.LayoutParams(android.view.ViewGroup.LayoutParams.MATCH_PARENT, android.view.ViewGroup.LayoutParams.MATCH_PARENT),
                )
                applyFullScreen(true)
            }

            override fun onHideCustomView() {
                val view = shown ?: return
                (activity.window.decorView as android.view.ViewGroup).removeView(view)
                shown = null
                hidden?.onCustomViewHidden()
                hidden = null
                applyFullScreen(false)
            }
        }
    }

    override fun handleOnDestroy() {
        io.cancel()
    }

    override fun handleOnResume() {
        // Android 8 to 10 (the compat path uses system UI flags) bring the bars back when the window loses focus,
        // for example after the notification shade or a dialog. Hide them again.
        if (fullScreen) applyFullScreen(true)
    }

    // ── Deep links ───────────────────────────────────────────────────────

    /** Both the launch intent (BridgeActivity.load passes it here) and every later one (singleTask's onNewIntent). */
    override fun handleOnNewIntent(intent: Intent) {
        if (intent.action != Intent.ACTION_VIEW) return
        // Reopening the app from Recents replays the intent that first launched it; that link was already opened.
        if (intent.flags and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY != 0) return
        val event = when (val link = DeepLinks.parse(intent.dataString)) {
            is DeepLink.Title -> JSObject().put("kind", "title").put("id", link.id)
            is DeepLink.Party -> JSObject().put("kind", "party").put("link", link.link)
            null -> return
        }
        notifyListeners("deepLink", event, true)
    }

    // ── Back ─────────────────────────────────────────────────────────────

    /** `{ seq, handled }`: the page's answer to a `back` event. */
    @PluginMethod
    fun backHandled(call: PluginCall) {
        val seq = call.getInt("seq") ?: return call.reject("seq is required")
        val handled = call.getBoolean("handled", false) ?: false
        main.post { gate.answer(seq, handled) }
        call.resolve()
    }

    private fun progress(phase: String, e: BackEventCompat) {
        val edge = if (e.swipeEdge == BackEventCompat.EDGE_RIGHT) "right" else "left"
        notifyListeners("backProgress", JSObject().put("phase", phase).put("progress", e.progress.toDouble()).put("edge", edge))
    }

    /**
     * Hands the press to Android with our callback out of the way, so Android does what it does at any app's root:
     * on Android 12 and newer the task moves to the back (the app stays in memory, as Home does), before that the
     * activity finishes.
     */
    private fun leaveApp() {
        backCallback.isEnabled = false
        activity.onBackPressedDispatcher.onBackPressed()
        backCallback.isEnabled = true
    }

    // ── Browser ──────────────────────────────────────────────────────────

    /** `{ url }`. `https://` only, as desktop's `open-external`; anything else is ignored. */
    @PluginMethod
    fun openExternal(call: PluginCall) {
        val url = call.getString("url") ?: return call.resolve()
        if (!url.startsWith("https://")) return call.resolve()
        activity.runOnUiThread {
            CustomTabs.open(activity, url)
            call.resolve()
        }
    }

    // ── Backups ──────────────────────────────────────────────────────────

    /** `{ name, contents }` → `{ saved }`. False when the viewer cancels, as desktop's save dialog. */
    @PluginMethod
    fun saveFile(call: PluginCall) {
        call.getString("name") ?: return call.reject("name is required")
        call.getString("contents") ?: return call.reject("contents is required")
        val intent = Intent(Intent.ACTION_CREATE_DOCUMENT).apply {
            addCategory(Intent.CATEGORY_OPENABLE)
            type = BACKUP_MIME
            putExtra(Intent.EXTRA_TITLE, call.getString("name"))
        }
        startActivityForResult(call, intent, "savePicked")
    }

    @ActivityCallback
    fun savePicked(call: PluginCall?, result: ActivityResult) {
        call ?: return
        val uri = result.data?.data
        if (result.resultCode != Activity.RESULT_OK || uri == null) return call.resolve(JSObject().put("saved", false))
        val contents = call.getString("contents") ?: ""
        io.launch {
            try {
                // "wt" truncates, so replacing a bigger old backup doesn't leave its tail behind.
                val out = context.contentResolver.openOutputStream(uri, "wt") ?: error("The file couldn’t be opened for writing.")
                out.use { it.write(contents.toByteArray(Charsets.UTF_8)) }
                call.resolve(JSObject().put("saved", true))
            } catch (e: Exception) {
                call.reject(e.message ?: "The backup couldn’t be saved.", e)
            }
        }
    }

    /** → `{ contents }`: the file's text, or null when the viewer cancels, as desktop's open dialog. */
    @PluginMethod
    fun openFile(call: PluginCall) {
        val intent = Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
            addCategory(Intent.CATEGORY_OPENABLE)
            type = "*/*"
            // Desktop filters on .json. Some file providers don't know that extension and label it plain text or
            // just bytes, which would grey out a backup copied over from the computer.
            putExtra(Intent.EXTRA_MIME_TYPES, arrayOf(BACKUP_MIME, "text/plain", "application/octet-stream"))
        }
        startActivityForResult(call, intent, "openPicked")
    }

    @ActivityCallback
    fun openPicked(call: PluginCall?, result: ActivityResult) {
        call ?: return
        val uri: Uri? = result.data?.data
        if (result.resultCode != Activity.RESULT_OK || uri == null) return call.resolve(JSObject().put("contents", JSONObject.NULL))
        io.launch {
            try {
                val input = context.contentResolver.openInputStream(uri) ?: error("The file couldn’t be opened.")
                val text = input.use { it.readBytes().toString(Charsets.UTF_8) }
                call.resolve(JSObject().put("contents", text))
            } catch (e: Exception) {
                call.reject(e.message ?: "The file couldn’t be read.", e)
            }
        }
    }

    // ── Captions ─────────────────────────────────────────────────────────

    /** → `SystemCaptionStyle` (desktop/src/shared/types.ts). Null fields mean "use Vela's default". */
    @PluginMethod
    fun captionStyle(call: PluginCall) {
        val cm = context.getSystemService(CaptioningManager::class.java)
        val prefs = if (cm == null) {
            CaptionPrefs(false, 1f, null, null, null, null, null)
        } else {
            val s = cm.userStyle
            CaptionPrefs(
                enabled = cm.isEnabled,
                fontScale = cm.fontScale,
                foreground = if (s.hasForegroundColor()) s.foregroundColor else null,
                background = if (s.hasBackgroundColor()) s.backgroundColor else null,
                window = if (s.hasWindowColor()) s.windowColor else null,
                edgeType = if (s.hasEdgeType()) s.edgeType else null,
                family = familyOf(s.typeface),
            )
        }
        val o = CaptionStyleMap.map(prefs)
        call.resolve(JSObject()
            .put("textColor", o.textColor ?: JSONObject.NULL)
            .put("textOpacity", o.textOpacity ?: JSONObject.NULL)
            .put("scale", o.scale ?: JSONObject.NULL)
            .put("fontFamily", o.fontFamily ?: JSONObject.NULL)
            .put("smallCaps", o.smallCaps)
            .put("edge", o.edge ?: JSONObject.NULL)
            .put("backgroundColor", o.backgroundColor ?: JSONObject.NULL)
            .put("backgroundOpacity", o.backgroundOpacity ?: JSONObject.NULL)
            .put("windowColor", o.windowColor ?: JSONObject.NULL)
            .put("windowOpacity", o.windowOpacity ?: JSONObject.NULL))
    }

    /**
     * Which of Settings' font choices the user's typeface is. CaptionStyle only exposes the parsed Typeface (the family
     * name is a hidden field), but `Typeface.create(name, NORMAL)` hands back the system's cached instance for a
     * family, so comparing against each choice finds it. A family missing on this phone resolves to the default
     * typeface, which is why the default is ruled out first.
     */
    private fun familyOf(typeface: Typeface?): String? {
        if (typeface == null || typeface == Typeface.DEFAULT || typeface == Typeface.SANS_SERIF) return null
        for (family in CaptionStyleMap.FAMILIES) {
            val candidate = Typeface.create(family, Typeface.NORMAL)
            if (candidate != Typeface.DEFAULT && candidate == typeface) return family
        }
        return null
    }

    @PluginMethod
    fun openCaptionSettings(call: PluginCall) {
        activity.runOnUiThread {
            try {
                activity.startActivity(Intent(Settings.ACTION_CAPTIONING_SETTINGS))
            } catch (_: ActivityNotFoundException) {
                // Some builds hide the captioning screen; it lives under Accessibility everywhere.
                try { activity.startActivity(Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS)) } catch (_: ActivityNotFoundException) {}
            }
            call.resolve()
        }
    }

    // ── Window ───────────────────────────────────────────────────────────

    /** `{ on }`: immersive full screen, and landscape on phones while it lasts. */
    @PluginMethod
    fun setFullScreen(call: PluginCall) {
        val on = call.getBoolean("on", false) ?: false
        activity.runOnUiThread {
            applyFullScreen(on)
            call.resolve()
        }
    }

    private fun applyFullScreen(on: Boolean) {
        val window = activity.window
        val bars = WindowCompat.getInsetsController(window, window.decorView)
        if (on) {
            // A swipe from the edge shows the bars over the video for a moment, then they hide again.
            bars.systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
            bars.hide(WindowInsetsCompat.Type.systemBars())
        } else {
            bars.show(WindowInsetsCompat.Type.systemBars())
        }
        // Phones turn to landscape for a full-screen video. Tablets and foldables (600 dp and wider) are never locked:
        // they're used in either orientation, and Android 16 ignores the request there anyway.
        if (on && orientationBefore == null && activity.resources.configuration.smallestScreenWidthDp < 600) {
            orientationBefore = activity.requestedOrientation
            activity.requestedOrientation = ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE
        } else if (!on) {
            orientationBefore?.let { activity.requestedOrientation = it }
            orientationBefore = null
        }
        fullScreen = on
    }

    /**
     * `{ on }`: a video is open. Desktop keeps the window's timers at full speed (`win:playback`); the Android
     * equivalent that matters is the screen not dimming and locking in the middle of a film.
     */
    @PluginMethod
    fun setPlaybackActive(call: PluginCall) {
        val on = call.getBoolean("on", false) ?: false
        activity.runOnUiThread {
            if (on) activity.window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
            else activity.window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
            call.resolve()
        }
    }

    /** Desktop's minimize button. Android's nearest is going to the background with the app still running. */
    @PluginMethod
    fun minimize(call: PluginCall) {
        activity.runOnUiThread {
            activity.moveTaskToBack(true)
            call.resolve()
        }
    }

    companion object {
        /** How long the page has to answer a back press before Android gets it. */
        const val BACK_ANSWER_MS = 300L
        /** What desktop's save dialog writes: a .json file ("Vela Backup"). */
        const val BACKUP_MIME = "application/json"
    }
}
