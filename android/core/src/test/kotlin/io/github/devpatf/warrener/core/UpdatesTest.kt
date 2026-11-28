package io.github.devpatf.warrener.core

import java.io.File
import java.nio.file.Files
import kotlinx.coroutines.test.runTest
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

class UpdatesTest {
    @Test
    fun versions() {
        assertTrue(isNewerVersion("0.3.1", "0.3.0"))
        assertTrue(isNewerVersion("0.10.0", "0.9.9"))
        assertTrue(isNewerVersion("1.0.0+rc.1", "0.9.0"))
        assertFalse(isNewerVersion("0.3.0", "0.3.0"))
        assertFalse(isNewerVersion("0.2.9", "0.3.0"))
        assertFalse(isNewerVersion("0.3.0", "0.0.0-dev"))
        assertFalse(isNewerVersion("0.3.0", "0.1.0~git1a2b3c"))
        assertFalse(isNewerVersion("", "0.3.0"))
    }

    @Test
    fun picksTheApk() {
        val sum = "a".repeat(64)
        val m = DownloadManifest("0.4.0", listOf(
            DownloadFile("wrn-amd64.deb", "cli", "linux", "amd64", "deb", 1, sum),
            DownloadFile("warrener-android.apk", "mobile", "android", "universal", "apk", 17, sum),
        ))
        assertEquals(AppUpdate("0.4.0", "https://warrener.example.org/downloads/warrener-android.apk", 17, sum),
            androidUpdate("https://warrener.example.org/", m, "0.3.0"))
        assertNull(androidUpdate("https://warrener.example.org", m, "0.4.0"))
        assertNull(androidUpdate("https://warrener.example.org", m.copy(files = m.files.take(1)), "0.3.0"))
    }

    @Test
    fun manifestAndVerifiedDownload() = runTest {
        val apk = "apk bytes".toByteArray()
        val dir = Files.createTempDirectory("upd").toFile()
        val f = File(dir, "probe").apply { writeBytes(apk) }
        val sum = sha256Hex(f)
        val server = MockWebServer()
        server.start()
        try {
            val base = server.url("").toString().trimEnd('/')
            val api = HttpServerApi()
            server.enqueue(MockResponse().setHeader("Content-Type", "application/json")
                .setBody("""{"version":"0.4.0","files":[{"name":"warrener-android.apk","kind":"mobile","os":"android","arch":"universal","format":"apk","size":9,"sha256":"$sum"}]}"""))
            val m = api.manifest(base)!!
            assertEquals("0.4.0", m.version)
            server.enqueue(MockResponse().setResponseCode(404))
            assertNull(api.manifest(base))

            val dest = File(dir, "warrener.apk")
            server.enqueue(MockResponse().setBody(String(apk)))
            api.download("$base/downloads/warrener-android.apk", dest, sum)
            assertEquals("apk bytes", dest.readText())
            server.enqueue(MockResponse().setBody("tampered"))
            assertFailsWith<ApiException> { api.download("$base/downloads/warrener-android.apk", dest, sum) }
            assertFalse(dest.exists())
        } finally {
            server.shutdown()
            dir.deleteRecursively()
        }
    }
}
