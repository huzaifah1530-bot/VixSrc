package com.vela.app.system

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class DeepLinksTest {
    private val room = "AbCd_12-xy"
    private val key = "A".repeat(42) + "_"

    @Test fun titleForms() {
        assertEquals(DeepLink.Title("603"), DeepLinks.parse("vela://603"))
        assertEquals(DeepLink.Title("603"), DeepLinks.parse("vela://open/603"))
        assertEquals(DeepLink.Title("1399"), DeepLinks.parse("vixscr://1399"))
        assertEquals(DeepLink.Title("1399"), DeepLinks.parse("vixscr://open/1399"))
        assertEquals(DeepLink.Title("42"), DeepLinks.parse("VELA://Open/42"))
    }

    @Test fun titleIsReadLikeDesktopsUnanchoredRegex() {
        // extractId isn't anchored at the end, so trailing text after the digits is ignored there too.
        assertEquals(DeepLink.Title("123"), DeepLinks.parse("vela://123abc"))
        assertEquals(DeepLink.Title("7"), DeepLinks.parse("vela://open/7/"))
    }

    @Test fun partyLinks() {
        val link = "vela://party/$room#$key"
        assertEquals(DeepLink.Party(link), DeepLinks.parse(link))
        assertEquals(DeepLink.Party("VELA://PARTY/$room#$key"), DeepLinks.parse("VELA://PARTY/$room#$key"))
        // Rooms of 8 and 32 characters are the limits.
        assertEquals(DeepLink.Party("vela://party/${"r".repeat(8)}#$key"), DeepLinks.parse("vela://party/${"r".repeat(8)}#$key"))
        assertEquals(DeepLink.Party("vela://party/${"r".repeat(32)}#$key"), DeepLinks.parse("vela://party/${"r".repeat(32)}#$key"))
    }

    @Test fun rejectsWhatDesktopRejects() {
        assertNull(DeepLinks.parse(null))
        assertNull(DeepLinks.parse(""))
        assertNull(DeepLinks.parse("https://vela.app/603"))
        assertNull(DeepLinks.parse("vela://"))
        assertNull(DeepLinks.parse("vela://open/"))
        assertNull(DeepLinks.parse("vela://settings"))
        // Party invites are vela:// only.
        assertNull(DeepLinks.parse("vixscr://party/$room#$key"))
        // Room too short or too long, key the wrong length, missing, or with characters outside base64url.
        assertNull(DeepLinks.parse("vela://party/${"r".repeat(7)}#$key"))
        assertNull(DeepLinks.parse("vela://party/${"r".repeat(33)}#$key"))
        assertNull(DeepLinks.parse("vela://party/$room#${key.drop(1)}"))
        assertNull(DeepLinks.parse("vela://party/$room#${key}A"))
        assertNull(DeepLinks.parse("vela://party/$room"))
        assertNull(DeepLinks.parse("vela://party/$room#${"A".repeat(42)}="))
        assertNull(DeepLinks.parse("vela://party/$room#$key&x=1"))
    }
}
