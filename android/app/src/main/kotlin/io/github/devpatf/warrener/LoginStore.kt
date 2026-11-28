package io.github.devpatf.warrener

import android.content.Context
import androidx.core.content.edit
import io.github.devpatf.warrener.core.LoginRequest
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow

/**
 * The sign-in waiting for its redirect. Kept on disk: Android may kill the app while the browser is in front.
 * The PKCE verifier alone is useless without the authorization code, and it is dropped after use.
 */
class LoginStore(ctx: Context) {
    private val prefs = ctx.getSharedPreferences("login", Context.MODE_PRIVATE)
    private val _pending = MutableStateFlow(read())
    val pending: StateFlow<LoginRequest?> = _pending

    /** The last sign-in error, shown once by the UI. */
    val error = MutableStateFlow<String?>(null)

    fun put(req: LoginRequest?) {
        prefs.edit {
            if (req == null) clear() else {
                putString("server", req.server)
                putString("url", req.authorizeUrl)
                putString("state", req.state)
                putString("verifier", req.verifier)
                putString("redirect", req.redirectUri)
            }
        }
        _pending.value = req
    }

    private fun read(): LoginRequest? {
        val server = prefs.getString("server", null) ?: return null
        return LoginRequest(
            server = server,
            authorizeUrl = prefs.getString("url", "") ?: "",
            state = prefs.getString("state", "") ?: "",
            verifier = prefs.getString("verifier", "") ?: "",
            redirectUri = prefs.getString("redirect", "") ?: "",
        )
    }
}
