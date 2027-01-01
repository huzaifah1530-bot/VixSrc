package com.vela.app.system

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class CaptionStyleMapTest {
    private val unspecified = CaptionPrefs(true, 1f, null, null, null, null, null)

    @Test fun captionsOffMeansVelasDefaultsEverywhere() {
        val o = CaptionStyleMap.map(CaptionPrefs(false, 2f, 0xFFFFFF00.toInt(), 0xFF000000.toInt(), 0xFF0000FF.toInt(), CaptionStyleMap.EDGE_RAISED, "serif"))
        assertEquals(CaptionStyleOut(null, null, null, null, false, null, null, null, null, null), o)
    }

    @Test fun unspecifiedFieldsAreNull() {
        val o = CaptionStyleMap.map(unspecified)
        assertNull(o.textColor); assertNull(o.textOpacity)
        assertNull(o.backgroundColor); assertNull(o.backgroundOpacity)
        assertNull(o.windowColor); assertNull(o.windowOpacity)
        assertNull(o.edge); assertNull(o.fontFamily); assertFalse(o.smallCaps)
        assertEquals(1.0, o.scale!!, 0.0)
    }

    @Test fun coloursAreHexWithOpacityApart() {
        // Yellow on blue, the system preset, with a 75% black window.
        val o = CaptionStyleMap.map(unspecified.copy(foreground = 0xFFFFFF00.toInt(), background = 0xFF0000FF.toInt(), window = 0xBF000000.toInt()))
        assertEquals("#ffff00", o.textColor); assertEquals(1.0, o.textOpacity!!, 0.0)
        assertEquals("#0000ff", o.backgroundColor); assertEquals(1.0, o.backgroundOpacity!!, 0.0)
        assertEquals("#000000", o.windowColor); assertEquals(0.75, o.windowOpacity!!, 0.0)
    }

    @Test fun opacityRoundsToTwoPlaces() {
        assertEquals(0.0, CaptionStyleMap.opacity(0x00FFFFFF), 0.0)
        assertEquals(0.25, CaptionStyleMap.opacity(0x40FFFFFF), 0.0)
        assertEquals(0.5, CaptionStyleMap.opacity(0x80FFFFFF.toInt()), 0.0)
        assertEquals(1.0, CaptionStyleMap.opacity(0xFFFFFFFF.toInt()), 0.0)
        assertEquals("#0a0b0c", CaptionStyleMap.hex(0x800A0B0C.toInt()))
    }

    @Test fun edgesUseDesktopsNames() {
        fun edge(t: Int) = CaptionStyleMap.map(unspecified.copy(edgeType = t)).edge
        assertEquals("none", edge(CaptionStyleMap.EDGE_NONE))
        assertEquals("uniform", edge(CaptionStyleMap.EDGE_OUTLINE))
        assertEquals("shadow", edge(CaptionStyleMap.EDGE_DROP_SHADOW))
        assertEquals("raised", edge(CaptionStyleMap.EDGE_RAISED))
        assertEquals("depressed", edge(CaptionStyleMap.EDGE_DEPRESSED))
        assertNull(edge(-1))
    }

    @Test fun scaleIsRelativeToNormal() {
        assertEquals(0.25, CaptionStyleMap.map(unspecified.copy(fontScale = 0.25f)).scale!!, 0.0)
        assertEquals(1.5, CaptionStyleMap.map(unspecified.copy(fontScale = 1.5f)).scale!!, 0.0)
        assertEquals(2.0, CaptionStyleMap.map(unspecified.copy(fontScale = 2f)).scale!!, 0.0)
    }

    @Test fun families() {
        fun of(f: String?) = CaptionStyleMap.map(unspecified.copy(family = f))
        assertNull(of(null).fontFamily)
        assertNull(of("sans-serif").fontFamily)
        assertEquals("serif", of("serif").fontFamily)
        assertEquals("monospace", of("monospace").fontFamily)
        assertEquals("monospace", of("sans-serif-monospace").fontFamily)
        assertEquals("\"serif-monospace\", monospace", of("serif-monospace").fontFamily)
        assertEquals("casual, cursive", of("casual").fontFamily)
        assertEquals("cursive", of("cursive").fontFamily)
        assertEquals("\"sans-serif-condensed\", sans-serif", of("sans-serif-condensed").fontFamily)
        // Small caps is a flag on Vela's own font, as Windows' small-caps style is.
        val sc = of("sans-serif-smallcaps")
        assertNull(sc.fontFamily); assertTrue(sc.smallCaps)
    }
}
