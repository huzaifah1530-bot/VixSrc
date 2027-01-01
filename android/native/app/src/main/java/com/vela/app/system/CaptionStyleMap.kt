package com.vela.app.system

import kotlin.math.roundToInt

/**
 * Android's caption preferences (Settings › Accessibility › Caption preferences) as plain values, so the mapping can be
 * tested on the JVM. [VelaSystemPlugin] fills it from `CaptioningManager`. A null colour or edge means the user's style
 * leaves it unspecified ("Default" in Settings), which is what `CaptionStyle.hasForegroundColor()` and friends report.
 */
data class CaptionPrefs(
    /** "Show captions" is on. Off means the style isn't in force, as Media3's SubtitleView treats it. */
    val enabled: Boolean,
    val fontScale: Float,
    /** ARGB, or null when unspecified. */
    val foreground: Int?,
    val background: Int?,
    val window: Int?,
    /** One of the [CaptionStyleMap] EDGE_ constants (the `CaptionStyle.EDGE_TYPE_*` values), or null. */
    val edgeType: Int?,
    /** The system font family the user picked (`serif`, `casual`, `sans-serif-smallcaps`…), or null for the default. */
    val family: String?,
)

/** `SystemCaptionStyle` in desktop/src/shared/types.ts, field for field. Null means "use Vela's default". */
data class CaptionStyleOut(
    val textColor: String?,
    val textOpacity: Double?,
    val scale: Double?,
    val fontFamily: String?,
    val smallCaps: Boolean,
    val edge: String?,
    val backgroundColor: String?,
    val backgroundOpacity: Double?,
    val windowColor: String?,
    val windowOpacity: Double?,
)

object CaptionStyleMap {
    // CaptioningManager.CaptionStyle.EDGE_TYPE_*. Copied rather than referenced so this file has no Android imports.
    const val EDGE_NONE = 0
    const val EDGE_OUTLINE = 1
    const val EDGE_DROP_SHADOW = 2
    const val EDGE_RAISED = 3
    const val EDGE_DEPRESSED = 4

    /** The families Settings offers, in the order the plugin compares them against the user's typeface. */
    val FAMILIES = listOf(
        "sans-serif-smallcaps", "sans-serif-condensed", "sans-serif-monospace", "serif-monospace",
        "monospace", "serif", "casual", "cursive",
    )

    // CSS for each family. The WebView's font manager reads the same fonts.xml as the rest of Android, so the system
    // family names work as CSS names; the generic after them is the fallback on devices that dropped the family.
    // Sans serif is null for the same reason desktop's Windows "sans" is: Vela's own caption font is a sans serif.
    private val CSS = mapOf(
        "serif" to "serif",
        "monospace" to "monospace",
        "sans-serif-monospace" to "monospace",
        "serif-monospace" to "\"serif-monospace\", monospace",
        "casual" to "casual, cursive",
        "cursive" to "cursive",
        "sans-serif-condensed" to "\"sans-serif-condensed\", sans-serif",
    )

    // Windows ClosedCaptionEdgeEffect has the same set; Android's "outline" is Windows' "uniform".
    private val EDGES = mapOf(
        EDGE_NONE to "none", EDGE_OUTLINE to "uniform", EDGE_DROP_SHADOW to "shadow",
        EDGE_RAISED to "raised", EDGE_DEPRESSED to "depressed",
    )

    private val NONE = CaptionStyleOut(null, null, null, null, false, null, null, null, null, null)

    fun map(p: CaptionPrefs): CaptionStyleOut {
        if (!p.enabled) return NONE
        return CaptionStyleOut(
            textColor = p.foreground?.let(::hex),
            textOpacity = p.foreground?.let(::opacity),
            scale = round2(p.fontScale.toDouble()),
            fontFamily = p.family?.let { CSS[it] },
            smallCaps = p.family == "sans-serif-smallcaps",
            edge = p.edgeType?.let { EDGES[it] },
            backgroundColor = p.background?.let(::hex),
            backgroundOpacity = p.background?.let(::opacity),
            windowColor = p.window?.let(::hex),
            windowOpacity = p.window?.let(::opacity),
        )
    }

    /** `#rrggbb`, lower case, as desktop's colour table. Alpha is reported separately as the opacity. */
    fun hex(argb: Int): String = "#%06x".format(argb and 0xFFFFFF)

    /** 0 to 1. Android allows any alpha, where Windows only has 0, 25, 75 and 100%, so it's rounded to two places. */
    fun opacity(argb: Int): Double = round2(((argb ushr 24) and 0xFF) / 255.0)

    private fun round2(v: Double): Double = (v * 100).roundToInt() / 100.0
}
