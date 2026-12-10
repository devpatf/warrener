package io.github.devpatf.warrener.core

import java.io.IOException
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import kotlinx.serialization.KSerializer
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import okhttp3.Call
import okhttp3.Callback
import okhttp3.FormBody
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException

/** [ServerApi] over HTTPS with OkHttp. Calls are cancellable (a cancelled coroutine cancels the request). */
class HttpServerApi(
    base: OkHttpClient = OkHttpClient(),
    private val clientId: String = OAUTH_CLIENT_ID,
    private val userAgent: String = "Warrener-Android",
    private val now: () -> Long = System::currentTimeMillis,
) : ServerApi {
    private val http = base.newBuilder()
        .connectTimeout(15, TimeUnit.SECONDS)
        .readTimeout(30, TimeUnit.SECONDS)
        .callTimeout(45, TimeUnit.SECONDS)
        .followRedirects(false)
        .build()

    // The server holds a netmap poll up to 50 s.
    private val poll = http.newBuilder().readTimeout(75, TimeUnit.SECONDS).callTimeout(90, TimeUnit.SECONDS).build()
    private val jsonType = "application/json".toMediaType()

    override suspend fun createDevice(server: String, accessToken: String, req: DeviceRequest): DeviceResponse =
        call(http, post("$server/api/agent/v1/devices", accessToken, WarrenerJson.encodeToString(DeviceRequest.serializer(), req)), DeviceResponse.serializer())!!

    override suspend fun netmap(server: String, agentToken: String, since: Long, hash: String): Envelope? {
        val url = "$server/api/agent/v1/netmap".toHttpUrl().newBuilder()
            .addQueryParameter("since", since.toString())
            .addQueryParameter("hash", hash)
            .build()
        return call(poll, Request.Builder().url(url).bearer(agentToken).build(), Envelope.serializer())
    }

    override suspend fun status(server: String, agentToken: String, report: StatusReport) {
        call<Unit>(http, post("$server/api/agent/v1/status", agentToken, WarrenerJson.encodeToString(StatusReport.serializer(), report)), null)
    }

    override suspend fun deleteSelf(server: String, agentToken: String) {
        call<Unit>(http, Request.Builder().url("$server/api/agent/v1/devices/self").delete().bearer(agentToken).build(), null)
    }

    override suspend fun putExitProfile(server: String, agentToken: String, profileId: String?) {
        val body = exitProfileBody(profileId).toRequestBody(jsonType)
        call<Unit>(http, Request.Builder().url("$server/api/agent/v1/exit-profile").put(body).bearer(agentToken).build(), null)
    }

    override suspend fun networks(server: String, accessToken: String): List<Network> =
        call(http, get("$server/api/v1/networks?joinable=true", accessToken), Items.serializer(Network.serializer()))!!.items

    override suspend fun resources(server: String, accessToken: String, peerId: String): List<Resource> {
        val url = "$server/api/v1/me/resources".toHttpUrl().newBuilder().addQueryParameter("peerId", peerId).build()
        return call(http, Request.Builder().url(url).bearer(accessToken).build(), Items.serializer(Resource.serializer()))!!.items
    }

    override suspend fun metadata(server: String): OAuthMetadata {
        val r = Request.Builder().url("$server/.well-known/oauth-authorization-server").build()
        return runCatching { call(http, r, OAuthMetadata.serializer())!! }.getOrElse {
            if (it is IOException) throw it
            OAuthMetadata("$server/oauth/authorize", "$server/oauth/token", "$server/oauth/revoke")
        }
    }

    override suspend fun exchangeCode(server: String, code: String, verifier: String, redirectUri: String): Token =
        token(server, FormBody.Builder()
            .add("grant_type", "authorization_code").add("code", code).add("redirect_uri", redirectUri)
            .add("client_id", clientId).add("code_verifier", verifier).build())

    override suspend fun refresh(server: String, refreshToken: String): Token =
        token(server, FormBody.Builder()
            .add("grant_type", "refresh_token").add("refresh_token", refreshToken).add("client_id", clientId).build())

    override suspend fun revoke(server: String, token: String) {
        val m = metadata(server)
        val body = FormBody.Builder().add("token", token).add("client_id", clientId).build()
        call<Unit>(http, Request.Builder().url(m.revocationEndpoint ?: "$server/oauth/revoke").post(body).build(), null)
    }

    override suspend fun knowsClient(server: String): Boolean {
        val url = "$server/oauth/authorize".toHttpUrl().newBuilder()
            .addQueryParameter("response_type", "code")
            .addQueryParameter("client_id", clientId)
            .addQueryParameter("redirect_uri", OAUTH_REDIRECT_URI)
            .addQueryParameter("code_challenge", "x".repeat(43))
            .addQueryParameter("code_challenge_method", "S256")
            .build()
        val res = execute(http, Request.Builder().url(url).build())
        res.use { return it.code in 300..399 }
    }

    override suspend fun manifest(server: String): DownloadManifest? {
        val res = execute(http, Request.Builder().url("$server/downloads/manifest.json").header("Cache-Control", "no-cache").build())
        return res.use {
            val json = it.header("Content-Type").orEmpty().contains("json")
            if (it.code == 404 || !json) return null
            if (!it.isSuccessful) throw apiError(it.code, it.body?.string().orEmpty())
            WarrenerJson.decodeFromString(DownloadManifest.serializer(), it.body!!.string())
        }
    }

    /** Downloads url to dest and verifies its SHA-256 (a mismatch deletes the file and throws). */
    suspend fun download(url: String, dest: java.io.File, sha256: String) {
        val client = http.newBuilder().callTimeout(10, TimeUnit.MINUTES).readTimeout(60, TimeUnit.SECONDS).build()
        execute(client, Request.Builder().url(url).build()).use { res ->
            if (!res.isSuccessful) throw ApiException(res.code, null, "Download failed: HTTP ${res.code}")
            withContext(Dispatchers.IO) {
                dest.parentFile?.mkdirs()
                dest.outputStream().use { out -> res.body!!.byteStream().copyTo(out) }
            }
        }
        val got = withContext(Dispatchers.IO) { sha256Hex(dest) }
        if (!got.equals(sha256, ignoreCase = true)) {
            dest.delete()
            throw ApiException(0, "CHECKSUM", "The downloaded update does not match its checksum")
        }
    }

    private suspend fun token(server: String, form: FormBody): Token {
        val m = metadata(server)
        val started = now()
        val t = call(http, Request.Builder().url(m.tokenEndpoint).post(form).build(), TokenResponse.serializer())!!
        return Token(t.accessToken, t.refreshToken, started + t.expiresIn * 1000)
    }

    private fun get(url: String, bearer: String) = Request.Builder().url(url).bearer(bearer).build()

    private fun post(url: String, bearer: String, json: String) =
        Request.Builder().url(url).post(json.toRequestBody(jsonType)).bearer(bearer).build()

    private fun Request.Builder.bearer(token: String) = header("Authorization", "Bearer $token")

    private suspend fun <T> call(client: OkHttpClient, req: Request, ser: KSerializer<T>?): T? {
        val res = execute(client, req)
        return res.use {
            val body = it.body?.string().orEmpty()
            when {
                it.code == 304 -> null
                it.isSuccessful -> if (ser == null || body.isBlank()) null else WarrenerJson.decodeFromString(ser, body)
                else -> throw apiError(it.code, body)
            }
        }
    }

    private suspend fun execute(client: OkHttpClient, req: Request): Response = withContext(Dispatchers.IO) {
        val call = client.newCall(req.newBuilder().header("User-Agent", userAgent).build())
        suspendCancellableCoroutine { cont ->
            cont.invokeOnCancellation { call.cancel() }
            call.enqueue(object : Callback {
                override fun onFailure(call: Call, e: IOException) = cont.resumeWithException(e)
                override fun onResponse(call: Call, response: Response) = cont.resume(response)
            })
        }
    }

    companion object {
        const val OAUTH_CLIENT_ID = "warrener-android"
        const val OAUTH_REDIRECT_URI = "io.github.devpatf.warrener:/oauth/callback"

        /** `{"profileId": …}` with an explicit null (WarrenerJson leaves nulls out). */
        internal fun exitProfileBody(profileId: String?): String =
            JsonObject(mapOf("profileId" to JsonPrimitive(profileId))).toString()

        internal fun apiError(status: Int, body: String): ApiException {
            val e = runCatching { WarrenerJson.decodeFromString(ErrorBody.serializer(), body) }.getOrNull()
            if (e != null && (e.message != null || e.code != null)) {
                return ApiException(status, e.code, e.message ?: e.error ?: "HTTP $status")
            }
            val o = runCatching { WarrenerJson.decodeFromString(OAuthErrorBody.serializer(), body) }.getOrNull()
            if (o != null && o.error.isNotEmpty()) return ApiException(status, o.error, o.description ?: o.error)
            return ApiException(status, null, body.trim().take(200).ifEmpty { "HTTP $status" })
        }

    }
}
