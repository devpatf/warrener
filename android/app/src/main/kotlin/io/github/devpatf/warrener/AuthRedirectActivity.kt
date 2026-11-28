package io.github.devpatf.warrener

import android.app.Activity
import android.content.Intent
import android.os.Bundle
import io.github.devpatf.warrener.core.EngineException

/**
 * Takes the app's URI scheme: io.github.devpatf.warrener:/oauth/callback?code=…&state=… from the browser finishes the
 * sign-in; io.github.devpatf.warrener://setup?server=… opens the app with the server prefilled.
 */
class AuthRedirectActivity : Activity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val data = intent?.data
        if (data?.host == "setup") {
            startActivity(Intent(this, MainActivity::class.java).setData(data).addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP))
            finish()
            return
        }
        val uri = intent?.dataString?.takeIf { data?.path == "/oauth/callback" }
        val g = graph
        val req = g.login.pending.value
        if (uri != null && req != null) {
            g.login.put(null)
            g.whenReady {
                try {
                    g.engine.completeLogin(req, uri)
                } catch (e: EngineException) {
                    g.login.error.value = e.message
                } catch (e: Exception) {
                    g.login.error.value = e.message ?: e.javaClass.simpleName
                }
            }
        }
        startActivity(Intent(this, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP))
        finish()
    }
}
