package com.vela.app.secure

import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Log
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import java.io.File
import java.security.KeyStore
import java.util.Base64
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey

/**
 * The page's encrypted file store, in `filesDir/secure/` ([SecureStore]). `secure/` is left out of cloud backup and
 * device transfer (res/xml/data_extraction_rules.xml, res/xml/backup_rules.xml), because the Keystore key that opens
 * it never leaves this phone.
 *
 * - `readAll()` → `{ files: { path: base64 } }`, every file that decrypts (the fs shim's preload at boot).
 * - `write({ path, base64 })` replaces one file atomically.
 * - `delete({ path })` removes one; a missing file is not an error.
 * Paths follow [SecurePaths]; anything else is rejected with code `INVALID_PATH`.
 */
@CapacitorPlugin(name = "VelaSecure")
class VelaSecurePlugin : Plugin() {
    private lateinit var store: SecureStore
    private var key: SecretKey? = null

    override fun load() {
        store = SecureStore(File(context.filesDir, "secure"), ::keystoreKey)
    }

    @PluginMethod
    fun readAll(call: PluginCall) {
        try {
            val files = JSObject()
            val encoder = Base64.getEncoder()
            for ((path, data) in store.readAll()) files.put(path, encoder.encodeToString(data))
            call.resolve(JSObject().put("files", files))
        } catch (e: Exception) {
            // Losing the saved secrets is better than not starting: the page starts with none.
            Log.e(TAG, "readAll failed", e)
            call.resolve(JSObject().put("files", JSObject()))
        }
    }

    @PluginMethod
    fun write(call: PluginCall) {
        val path = call.getString("path") ?: return call.reject("path is required", "INVALID_PATH")
        val base64 = call.getString("base64") ?: return call.reject("base64 is required")
        if (!SecurePaths.isValid(path)) return call.reject("Invalid path: $path", "INVALID_PATH")
        try {
            store.write(path, Base64.getDecoder().decode(base64))
            call.resolve()
        } catch (e: Exception) {
            Log.e(TAG, "write $path failed", e)
            call.reject(e.message ?: "Couldn't save $path", e)
        }
    }

    @PluginMethod
    fun delete(call: PluginCall) {
        val path = call.getString("path") ?: return call.reject("path is required", "INVALID_PATH")
        if (!SecurePaths.isValid(path)) return call.reject("Invalid path: $path", "INVALID_PATH")
        store.delete(path)
        call.resolve()
    }

    /** The app's AES-256-GCM key in the Android Keystore, made the first time it's needed. */
    @Synchronized
    private fun keystoreKey(): SecretKey {
        key?.let { return it }
        return loadOrCreateKey().also { key = it }
    }

    private fun loadOrCreateKey(): SecretKey {
        val ks = KeyStore.getInstance(KEYSTORE).apply { load(null) }
        (ks.getEntry(ALIAS, null) as? KeyStore.SecretKeyEntry)?.let { return it.secretKey }
        val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, KEYSTORE)
        generator.init(
            KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256)
                // Default, stated: the Keystore picks a fresh IV for every encryption.
                .setRandomizedEncryptionRequired(true)
                .build()
        )
        return generator.generateKey()
    }

    companion object {
        private const val TAG = "VelaSecure"
        private const val KEYSTORE = "AndroidKeyStore"
        private const val ALIAS = "vela-secure-v1"
    }
}
