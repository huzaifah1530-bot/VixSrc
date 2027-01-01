package com.vela.app.system

import android.app.Activity
import android.content.ActivityNotFoundException
import android.content.Intent
import android.net.Uri
import android.os.Bundle

/**
 * Opens a web page in a Custom Tab: the browser's own page drawn over Vela, with a black toolbar, so a sign-in or a
 * "View on TMDB" doesn't throw the viewer out to a separate browser app.
 *
 * This builds the same intent `androidx.browser`'s `CustomTabsIntent` builds (an ACTION_VIEW with the session extra
 * that marks it as a Custom Tab, plus colour extras), without the library. A browser that doesn't support Custom Tabs
 * ignores the extras and opens the page normally, which is the plain ACTION_VIEW fallback.
 */
object CustomTabs {
    // The protocol's extra names, from androidx.browser.customtabs.CustomTabsIntent.
    private const val EXTRA_SESSION = "android.support.customtabs.extra.SESSION"
    private const val EXTRA_TOOLBAR_COLOR = "android.support.customtabs.extra.TOOLBAR_COLOR"
    private const val EXTRA_NAVIGATION_BAR_COLOR = "androidx.browser.customtabs.extra.NAVIGATION_BAR_COLOR"
    private const val EXTRA_COLOR_SCHEME = "androidx.browser.customtabs.extra.COLOR_SCHEME"
    private const val EXTRA_TITLE_VISIBILITY = "android.support.customtabs.extra.TITLE_VISIBILITY"
    private const val COLOR_SCHEME_DARK = 2
    private const val SHOW_PAGE_TITLE = 1
    private const val BLACK = 0xFF000000.toInt()

    /** Only `https://`, as desktop's `open-external`. Returns false when nothing on the phone can open it. */
    fun open(activity: Activity, url: String): Boolean {
        if (!url.startsWith("https://")) return false
        val uri = Uri.parse(url)
        val tab = Intent(Intent.ACTION_VIEW, uri).apply {
            addCategory(Intent.CATEGORY_BROWSABLE)
            // A null binder means "no session": still a Custom Tab, just not connected to a warmed-up service.
            putExtras(Bundle().apply { putBinder(EXTRA_SESSION, null) })
            putExtra(EXTRA_TOOLBAR_COLOR, BLACK)
            putExtra(EXTRA_NAVIGATION_BAR_COLOR, BLACK)
            putExtra(EXTRA_COLOR_SCHEME, COLOR_SCHEME_DARK)
            putExtra(EXTRA_TITLE_VISIBILITY, SHOW_PAGE_TITLE)
        }
        return try {
            activity.startActivity(tab)
            true
        } catch (_: ActivityNotFoundException) {
            try {
                activity.startActivity(Intent(Intent.ACTION_VIEW, uri))
                true
            } catch (_: ActivityNotFoundException) {
                false
            }
        }
    }
}
