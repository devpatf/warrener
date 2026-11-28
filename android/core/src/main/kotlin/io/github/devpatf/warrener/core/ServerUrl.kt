package io.github.devpatf.warrener.core

import java.net.URI

/**
 * Accepts "warrener.example.org", "https://warrener.example.org/" etc. and returns the canonical base URL
 * without trailing slash (like Warrener Desktop's config.NormalizeServerURL).
 */
fun normalizeServerUrl(raw: String): String {
    var s = raw.trim()
    require(s.isNotEmpty()) { "Enter the address of your Warrener server" }
    if (!s.contains("://")) s = "https://$s"
    val u = runCatching { URI(s) }.getOrNull()
    require(u != null && !u.host.isNullOrEmpty()) { "\"$raw\" is not a valid address" }
    require(u.scheme == "https" || u.scheme == "http") { "Unsupported scheme ${u.scheme} (use https)" }
    require(u.userInfo == null && u.rawQuery == null && u.rawFragment == null) {
        "The server address must not contain credentials, a query or a fragment"
    }
    val port = if (u.port > 0) ":${u.port}" else ""
    val path = (u.rawPath ?: "").trimEnd('/')
    return "${u.scheme}://${u.host.lowercase()}$port$path"
}
