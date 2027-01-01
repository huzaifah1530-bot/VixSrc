package com.vela.app.secure

import java.io.File
import java.io.FileOutputStream
import java.nio.file.Files
import java.nio.file.StandardCopyOption
import java.security.GeneralSecurityException
import javax.crypto.Cipher
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * Small files encrypted with one AES-256-GCM key, under [root]. This is where the desktop's safeStorage files live on
 * Android (the Real-Debrid token, the tunnel password, the SubDL key, the account session, link pairings): the fs
 * shim (android/host/shims/fs.ts) loads every file at boot and writes each change back here.
 *
 * A file on disk is `"VS1"`, the 12-byte IV the cipher picked for that write, then the ciphertext with its 16-byte tag.
 * The file's path is the additional data, so a file renamed or copied over another one fails to decrypt instead of
 * turning into someone else's secret.
 *
 * The key comes from [key]: the Android Keystore in the app ([VelaSecurePlugin]), a plain key in the JVM tests. It
 * is not part of a backup, and Android can drop it (a restore onto a new phone, some lock-screen changes). Every file
 * it can't open is then deleted and skipped: the viewer signs in again rather than the app failing to start.
 */
class SecureStore(private val root: File, private val key: () -> SecretKey) {

    /** Every file that decrypts, by path. Leftover temp files and files that don't decrypt are deleted. */
    @Synchronized
    fun readAll(): Map<String, ByteArray> {
        val out = linkedMapOf<String, ByteArray>()
        if (!root.isDirectory) return out
        root.walkTopDown().filter { it.isFile }.forEach { file ->
            val path = file.relativeTo(root).invariantSeparatorsPath
            if (file.name.endsWith(TEMP_SUFFIX) || !SecurePaths.isValid(path)) { file.delete(); return@forEach }
            val plain = try { open(path, file.readBytes()) } catch (_: Exception) { null }
            if (plain == null) file.delete() else out[path] = plain
        }
        return out
    }

    /** Encrypts [data] and replaces the file at [path] in one step: written to a temp file, then renamed over it. */
    @Synchronized
    fun write(path: String, data: ByteArray) {
        require(SecurePaths.isValid(path)) { "Invalid path: $path" }
        val target = File(root, path)
        target.parentFile?.mkdirs()
        val temp = File(target.parentFile, target.name + TEMP_SUFFIX)
        FileOutputStream(temp).use { out ->
            out.write(seal(path, data))
            out.fd.sync()
        }
        try {
            // One rename, which replaces the old file at once: a crash leaves either the old file or the new one.
            Files.move(temp.toPath(), target.toPath(), StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING)
        } catch (e: Exception) {
            temp.delete()
            throw java.io.IOException("Couldn't save $path", e)
        }
    }

    /** Removes the file at [path]; nothing happens if there is none. Folders left empty are removed too. */
    @Synchronized
    fun delete(path: String) {
        require(SecurePaths.isValid(path)) { "Invalid path: $path" }
        File(root, path).delete()
        var dir = File(root, path).parentFile
        while (dir != null && dir != root && dir.isDirectory && dir.list()?.isEmpty() == true) {
            dir.delete()
            dir = dir.parentFile
        }
    }

    internal fun seal(path: String, data: ByteArray): ByteArray {
        val cipher = Cipher.getInstance(TRANSFORMATION)
        // The Keystore picks the IV (it refuses one from the caller), a new random one for every write.
        cipher.init(Cipher.ENCRYPT_MODE, key())
        cipher.updateAAD(path.toByteArray(Charsets.UTF_8))
        val iv = cipher.iv
        check(iv.size == IV_BYTES) { "Unexpected IV length ${iv.size}" }
        return MAGIC + iv + cipher.doFinal(data)
    }

    internal fun open(path: String, sealed: ByteArray): ByteArray {
        if (sealed.size < MAGIC.size + IV_BYTES + TAG_BITS / 8 || !sealed.copyOfRange(0, MAGIC.size).contentEquals(MAGIC)) {
            throw GeneralSecurityException("Not a Vela secure file")
        }
        val cipher = Cipher.getInstance(TRANSFORMATION)
        val iv = sealed.copyOfRange(MAGIC.size, MAGIC.size + IV_BYTES)
        cipher.init(Cipher.DECRYPT_MODE, key(), GCMParameterSpec(TAG_BITS, iv))
        cipher.updateAAD(path.toByteArray(Charsets.UTF_8))
        return cipher.doFinal(sealed, MAGIC.size + IV_BYTES, sealed.size - MAGIC.size - IV_BYTES)
    }

    companion object {
        const val TRANSFORMATION = "AES/GCM/NoPadding"
        const val IV_BYTES = 12
        const val TAG_BITS = 128
        private const val TEMP_SUFFIX = ".vstmp"
        private val MAGIC = "VS1".toByteArray(Charsets.US_ASCII)
    }
}

/**
 * Which paths the page may use. The same rule is in android/host/shims/fs.ts, which refuses a bad path at once
 * instead of failing later in the background write.
 *
 * Relative (`userData/realdebrid.bin`), `/`-separated, each part 1–100 characters of letters, digits and `. _ - @ + = ,`
 * and spaces, never `.` or `..`, at most 8 parts and 400 characters. Nothing can reach outside `secure/`.
 */
object SecurePaths {
    private val PART = Regex("^[A-Za-z0-9._@+=, -]{1,100}$")

    fun isValid(path: String): Boolean {
        if (path.isEmpty() || path.length > 400 || path.startsWith("/") || path.endsWith("/")) return false
        val parts = path.split('/')
        if (parts.size > 8) return false
        return parts.all { it != "." && it != ".." && PART.matches(it) && !it.endsWith(".vstmp") }
    }
}
