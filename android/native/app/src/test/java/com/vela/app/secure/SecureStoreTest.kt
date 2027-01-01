package com.vela.app.secure

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey

class SecureStoreTest {
    @get:Rule val tmp = TemporaryFolder()

    private fun newKey(): SecretKey = KeyGenerator.getInstance("AES").apply { init(256) }.generateKey()

    @Test fun pathRules() {
        for (ok in listOf("userData/realdebrid.bin", "userData/device-id.txt", "a", "userData/link.dat", "x/y z/a@b+c=d,e")) {
            assertTrue(ok, SecurePaths.isValid(ok))
        }
        for (bad in listOf(
            "", "/userData/x", "userData/", "../x", "userData/../x", "a/./b", "./a", "..", "a//b", "a\\b", "C:/x",
            "a/b\u0000", "x.vstmp", "a/" + "b".repeat(101), (1..9).joinToString("/") { "p$it" }, "é",
        )) {
            assertFalse(bad, SecurePaths.isValid(bad))
        }
    }

    @Test fun roundTripAndDelete() {
        val root = tmp.newFolder("secure")
        val key = newKey()
        val store = SecureStore(root) { key }
        store.write("userData/realdebrid.bin", "token-123".toByteArray())
        store.write("userData/link.dat", ByteArray(0))
        store.write("userData/realdebrid.bin", "token-456".toByteArray())
        val all = store.readAll()
        assertEquals(setOf("userData/realdebrid.bin", "userData/link.dat"), all.keys)
        assertArrayEquals("token-456".toByteArray(), all["userData/realdebrid.bin"])
        assertArrayEquals(ByteArray(0), all["userData/link.dat"])
        // Encrypted on disk, never the plain bytes.
        val disk = File(root, "userData/realdebrid.bin").readBytes()
        assertFalse(String(disk, Charsets.ISO_8859_1).contains("token-456"))
        store.delete("userData/realdebrid.bin")
        store.delete("userData/missing.bin")
        assertEquals(setOf("userData/link.dat"), store.readAll().keys)
        store.delete("userData/link.dat")
        assertFalse("an emptied folder goes too", File(root, "userData").exists())
    }

    @Test fun freshIvEveryWrite() {
        val store = SecureStore(tmp.newFolder("secure")) { newKey() }
        val a = store.seal("p", "same".toByteArray())
        val b = SecureStore(tmp.newFolder("secure2")) { newKey() }.seal("p", "same".toByteArray())
        val c = store.seal("p", "same".toByteArray())
        assertEquals(3 + 12 + 4 + 16, a.size)
        assertNotEquals(a.copyOfRange(3, 15).toList(), c.copyOfRange(3, 15).toList())
        assertNotEquals(a.toList(), b.toList())
    }

    @Test fun lostKeyDeletesInsteadOfCrashing() {
        val root = tmp.newFolder("secure")
        SecureStore(root, newKey().let { k -> { k } }).write("userData/tunnel.bin", "{}".toByteArray())
        // A restore or a reset Keystore: a different key opens nothing, and the unreadable file is removed.
        val other = SecureStore(root, newKey().let { k -> { k } })
        assertTrue(other.readAll().isEmpty())
        assertFalse(File(root, "userData/tunnel.bin").exists())
    }

    @Test fun movedFileDoesNotDecrypt() {
        val root = tmp.newFolder("secure")
        val key = newKey()
        val store = SecureStore(root) { key }
        store.write("userData/a.bin", "A".toByteArray())
        File(root, "userData/a.bin").copyTo(File(root, "userData/b.bin"))
        assertEquals(setOf("userData/a.bin"), store.readAll().keys)
    }

    @Test fun junkAndLeftoversAreDropped() {
        val root = tmp.newFolder("secure")
        val key = newKey()
        val store = SecureStore(root) { key }
        store.write("userData/ok.bin", "ok".toByteArray())
        File(root, "userData/half.bin.vstmp").writeBytes(byteArrayOf(1, 2, 3))
        File(root, "userData/short.bin").writeBytes(byteArrayOf(1))
        File(root, "userData/plain.bin").writeText("not encrypted at all, long enough to look like one")
        assertEquals(setOf("userData/ok.bin"), store.readAll().keys)
        assertEquals(listOf("ok.bin"), File(root, "userData").list()!!.toList())
    }

    @Test(expected = IllegalArgumentException::class) fun writeOutsideRootRefused() {
        SecureStore(tmp.newFolder("secure")) { newKey() }.write("../escape", byteArrayOf())
    }
}
