package com.vela.app.media

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

/**
 * The playlist cases of desktop/scripts/resume-cache-test.ts ("Playlist rewriting"), the vectors desktop's
 * shared/resumeHls.ts is held to, run against the Kotlin port. The first test fails when desktop's cases change, so
 * this copy is brought up to date with them instead of drifting away.
 */
class ResumeHlsTest {
    @Test fun desktopVectorsAreTheOnesCopiedHere() {
        val desktop = generateSequence(File("").absoluteFile) { it.parentFile }
            .map { File(it, "desktop/scripts/resume-cache-test.ts") }.firstOrNull { it.exists() }
        assertNotNull("desktop/scripts/resume-cache-test.ts not found above ${File("").absolutePath}", desktop)
        val text = desktop!!.readText().replace("\r\n", "\n")
        val from = text.indexOf("// ── Playlist rewriting")
        val to = text.indexOf("// ── The store")
        assertTrue("the playlist section of resume-cache-test.ts moved", from in 0 until to)
        val copied = javaClass.getResource("resume-hls-vectors.ts.txt")!!.readText().replace("\r\n", "\n")
        assertEquals(
            "desktop's playlist vectors changed: port the new cases into ResumeHlsTest, then copy the section into " +
                "src/test/resources/com/vela/app/media/resume-hls-vectors.ts.txt",
            copied, text.substring(from, to),
        )
    }

    @Test fun aMasterIsRewrittenToLocalNamesAndAttributesAreMatchedWhole() {
        val text = listOf(
            "#EXTM3U", "#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID=\"a\",URI=\"https://cdn.test/audio/en.m3u8?x=1\"",
            "#EXT-X-STREAM-INF:AVERAGE-BANDWIDTH=4000000,BANDWIDTH=5000000,RESOLUTION=1920x1080", "https://cdn.test/v/1080.m3u8",
            "#EXT-X-I-FRAME-STREAM-INF:BANDWIDTH=1,URI=\"https://cdn.test/iframe.m3u8\"",
            "#EXT-X-STREAM-INF:BANDWIDTH=2000000", "720.m3u8",
        ).joinToString("\n")
        val p = ResumeHls.parsePlaylist(text, "https://cdn.test/path/master.m3u8", "m.m3u8")
        assertEquals(true, p.isMaster)
        assertEquals(
            listOf("r0.m3u8" to "https://cdn.test/audio/en.m3u8?x=1", "v0.m3u8" to "https://cdn.test/v/1080.m3u8", "v1.m3u8" to "https://cdn.test/path/720.m3u8"),
            p.refs.map { it.name to it.url },
        )
        assertTrue(p.text.contains("URI=\"r0.m3u8\"") && !p.text.contains("cdn.test") && !p.text.contains("I-FRAME"))
        assertEquals("5000000|1920x1080", p.variantInfo["v0.m3u8"])
        assertEquals("5", ResumeHls.attribute("BANDWIDTH", "#EXT-X-STREAM-INF:AVERAGE-BANDWIDTH=4,BANDWIDTH=5"))
    }

    @Test fun aMediaPlaylistGetsSegmentKeyAndInitSegmentNamesThatDoNotDependOnTheAddress() {
        val text = listOf(
            "#EXTM3U", "#EXT-X-KEY:METHOD=AES-128,URI=\"https://k.test/key?id=9\",IV=0x1", "#EXT-X-MAP:URI=\"init.mp4?s=1\"",
            "#EXTINF:4.0,", "seg-a.m4s?sig=abc", "#EXTINF:3.5,", "seg-b.m4s?sig=def", "#EXT-X-ENDLIST",
        ).joinToString("\n")
        val a = ResumeHls.parsePlaylist(text, "https://cdn.test/v/1.m3u8?t=1", "v1.m3u8")
        val b = ResumeHls.parsePlaylist(text.replace("sig=", "sig=other"), "https://other.test/x/1.m3u8?t=2", "v1.m3u8")
        assertEquals(a.text, b.text)
        assertEquals(listOf("v1-key0.key", "v1-map0.mp4", "v1-s0.m4s", "v1-s1.m4s"), a.refs.map { it.name })
        assertEquals(listOf(4.0, 3.5), a.durations)
        assertEquals(true, a.isComplete)
        assertTrue(a.text.contains("IV=0x1"))
    }

    @Test fun whatTheCacheCannotHoldIsRefusedNotHalfHandled() {
        fun media(extra: String) = listOf("#EXTM3U", extra, "#EXTINF:4,", "a.ts", "#EXT-X-ENDLIST").joinToString("\n")
        for (bad in listOf("#EXT-X-BYTERANGE:100@0", "#EXT-X-PART-INF:PART-TARGET=1", "#EXT-X-KEY:METHOD=SAMPLE-AES,URI=\"skd://x\"")) {
            assertNotNull(bad, ResumeHls.parsePlaylist(media(bad), "https://c.test/p.m3u8", "m.m3u8").unsupported)
        }
        assertNotNull(ResumeHls.parsePlaylist("<html>", "https://c.test/p.m3u8", "m.m3u8").unsupported)
        assertEquals(false, ResumeHls.parsePlaylist(listOf("#EXTM3U", "#EXTINF:4,", "a.ts").joinToString("\n"), "https://c.test/p.m3u8", "m.m3u8").isComplete)
    }

    @Test fun theMasterIsCutDownToTheQualityThatWasWatched() {
        val master = ResumeHls.parsePlaylist(listOf(
            "#EXTM3U", "#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID=\"a\",URI=\"a.m3u8\"", "#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID=\"s\",URI=\"s.m3u8\"",
            "#EXT-X-STREAM-INF:BANDWIDTH=5,AUDIO=\"a\",SUBTITLES=\"s\"", "hi.m3u8", "#EXT-X-STREAM-INF:BANDWIDTH=2,AUDIO=\"a\",SUBTITLES=\"s\"", "lo.m3u8",
        ).joinToString("\n"), "https://c.test/m.m3u8", "m.m3u8")
        val cut = ResumeHls.reduceMaster(master.text, "v1.m3u8") { it != "r1.m3u8" }
        assertTrue(cut.contains("v1.m3u8") && !cut.contains("v0.m3u8") && cut.contains("r0.m3u8") && !cut.contains("r1.m3u8"))
        assertFalse("a group with no members left is not named", cut.contains("SUBTITLES="))
    }

    @Test fun namesOwnersPositionsAndAddresses() {
        assertEquals("v0.m3u8", ResumeHls.ownerOf("v0-s12.ts"))
        assertEquals("m.m3u8", ResumeHls.ownerOf("m-s3.ts"))
        assertEquals("m.m3u8", ResumeHls.ownerOf("r1.m3u8"))
        assertEquals(2, ResumeHls.segmentAt(9.0, listOf(4.0, 4.0, 4.0, 4.0)))
        assertEquals(3, ResumeHls.segmentAt(99.0, listOf(4.0, 4.0, 4.0, 4.0)))
        assertTrue(ResumeHls.looksLikeHls("https://x.test/a/master.m3u8?t=1") && ResumeHls.looksLikeHls("https://vixsrc.to/playlist/123?token=1"))
        assertTrue(!ResumeHls.looksLikeHls("https://x.test/a.mp4") && !ResumeHls.looksLikeHls("http://127.0.0.1:5/a.m3u8") && !ResumeHls.looksLikeHls("ftp://x/a.m3u8"))
    }

    // Beyond desktop's cases: what the Kotlin port does differently underneath (URL parsing, number parsing, types).

    @Test fun relativeAddressesResolveAsTheBrowserDoes() {
        val p = ResumeHls.parsePlaylist(listOf(
            "#EXTM3U", "#EXT-X-KEY:METHOD=AES-128,URI=\"/keys/k1\"", "#EXTINF:9.009,title", "../seg/0.ts?a=1&b=2", "#EXTINF:4,",
            "//cdn2.test/abs/1.ts", "#EXT-X-ENDLIST",
        ).joinToString("\r\n"), "https://cdn.test/hls/v/index.m3u8?tok=x", "v0.m3u8")
        assertEquals(
            listOf("v0-key0.key" to "https://cdn.test/keys/k1", "v0-s0.ts" to "https://cdn.test/hls/seg/0.ts?a=1&b=2", "v0-s1.ts" to "https://cdn2.test/abs/1.ts"),
            p.refs.map { it.name to it.url },
        )
        assertEquals(listOf(9.009, 4.0), p.durations)
        assertEquals("application/vnd.apple.mpegurl", ResumeHls.contentTypeFor("v0.m3u8"))
        assertEquals("video/mp2t", ResumeHls.contentTypeFor("v0-s1.ts"))
        assertEquals("ts", p.refs[1].name.substringAfterLast('.'))
    }

    @Test fun aSegmentWithAnOddExtensionFallsBackToTs() {
        val p = ResumeHls.parsePlaylist(listOf("#EXTM3U", "#EXTINF:4,", "https://c.test/seg/0", "#EXTINF:4,", "https://c.test/seg/1.jpeg123", "#EXT-X-ENDLIST").joinToString("\n"), "https://c.test/p.m3u8", "m.m3u8")
        assertEquals(listOf("m-s0.ts", "m-s1.ts"), p.refs.map { it.name })
    }
}
