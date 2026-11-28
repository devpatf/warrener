package io.github.devpatf.warrener

import android.content.Context
import android.util.Log
import androidx.core.util.AtomicFile
import com.google.crypto.tink.Aead
import com.google.crypto.tink.KeyTemplates
import com.google.crypto.tink.RegistryConfiguration
import com.google.crypto.tink.aead.AeadConfig
import com.google.crypto.tink.integration.android.AndroidKeysetManager
import io.github.devpatf.warrener.core.AgentState
import io.github.devpatf.warrener.core.StateStore
import io.github.devpatf.warrener.core.WarrenerJson
import java.io.File

/**
 * The agent state (WireGuard key, OAuth and agent tokens, last map) encrypted with AES-256-GCM; the Tink keyset is
 * wrapped by a key in the Android Keystore, so the file is useless off this device.
 */
class EncryptedStateStore(private val ctx: Context) : StateStore {
    private val file = AtomicFile(File(ctx.filesDir, "state.bin"))
    private val aad = "warrener-state-v1".toByteArray()

    private val aead: Aead by lazy {
        AeadConfig.register()
        AndroidKeysetManager.Builder()
            .withSharedPref(ctx, "state_keyset", "keysets")
            .withKeyTemplate(KeyTemplates.get("AES256_GCM"))
            .withMasterKeyUri("android-keystore://warrener_state_master")
            .build()
            .keysetHandle
            .getPrimitive(RegistryConfiguration.get(), Aead::class.java)
    }

    @Synchronized
    override fun load(): AgentState? {
        if (!file.baseFile.exists()) return null
        return runCatching {
            val plain = aead.decrypt(file.readFully(), aad)
            WarrenerJson.decodeFromString(AgentState.serializer(), plain.decodeToString())
        }.onFailure { Log.w(Graph.TAG, "state unreadable, starting fresh", it) }.getOrNull()
    }

    @Synchronized
    override fun save(state: AgentState) {
        val data = aead.encrypt(WarrenerJson.encodeToString(AgentState.serializer(), state).toByteArray(), aad)
        val out = file.startWrite()
        try {
            out.write(data)
            file.finishWrite(out)
        } catch (e: Exception) {
            file.failWrite(out)
            throw e
        }
    }
}
