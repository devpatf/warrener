package io.github.devpatf.warrener.core

import java.io.File
import java.security.MessageDigest
import kotlinx.serialization.Serializable

/** GET /downloads/manifest.json (contracts §7): what the user's own server ships. */
@Serializable
data class DownloadManifest(val version: String = "", val files: List<DownloadFile> = emptyList())

@Serializable
data class DownloadFile(
    val name: String,
    val kind: String = "",
    val os: String = "",
    val arch: String = "",
    val format: String = "",
    val size: Long = 0,
    val sha256: String = "",
)

/** A newer Warrener for Android on the server. */
data class AppUpdate(val version: String, val url: String, val size: Long, val sha256: String)

private val versionRe = Regex("""^v?(\d+)\.(\d+)\.(\d+)""")

/**
 * Whether the server's version is newer than the running one (numeric x.y.z). Development builds
 * ("0.0.0-dev", "0.1.0~git…") never ask for updates.
 */
fun isNewerVersion(server: String, current: String): Boolean {
    if (current.contains('~') || current.endsWith("-dev")) return false
    val s = versionRe.find(server.trim())?.destructured?.toList()?.map(String::toInt) ?: return false
    val c = versionRe.find(current.trim())?.destructured?.toList()?.map(String::toInt) ?: return false
    for (i in 0..2) if (s[i] != c[i]) return s[i] > c[i]
    return false
}

/** The Android package in the manifest when it is newer than current. */
fun androidUpdate(server: String, m: DownloadManifest, current: String): AppUpdate? {
    val f = m.files.firstOrNull { it.os == "android" && it.format == "apk" } ?: return null
    if (!isNewerVersion(m.version, current) || f.sha256.length != 64) return null
    return AppUpdate(m.version, "${server.trimEnd('/')}/downloads/${f.name}", f.size, f.sha256)
}

/** SHA-256 of a file, hex. */
fun sha256Hex(file: File): String {
    val md = MessageDigest.getInstance("SHA-256")
    file.inputStream().use { input ->
        val buf = ByteArray(64 * 1024)
        while (true) {
            val n = input.read(buf)
            if (n < 0) break
            md.update(buf, 0, n)
        }
    }
    return md.digest().joinToString("") { "%02x".format(it) }
}
