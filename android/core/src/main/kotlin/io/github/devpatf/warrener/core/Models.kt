package io.github.devpatf.warrener.core

import java.time.Instant
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonElement

// Wire types of the Agent API and the member API (docs/contracts.md §1, §4). Field names match the server.

@Serializable
data class DeviceRequest(
    val networkId: String? = null,
    val publicKey: String,
    val hostname: String,
    val os: String,
    val version: String,
)

@Serializable
data class DeviceResponse(
    val peerId: String,
    val token: String,
    val networkId: String,
    val name: String = "",
    val ipv4: String = "",
    val ipv6: String = "",
    @Serializable(InstantSerializer::class) val expiresAt: Instant? = null,
)

/** GET /api/agent/v1/netmap: the map is kept raw so the hash the server computed stays meaningful. */
@Serializable
data class Envelope(
    val revision: Long,
    val hash: String,
    val kind: String = "peer",
    val map: JsonElement,
)

@Serializable
data class PeerMap(
    val peer: PeerInfo,
    @SerialName("interface") val iface: PeerInterface,
    val gateway: GatewayPeer? = null,
    val dns: PeerDns? = null,
    @Serializable(InstantSerializer::class) val expiresAt: Instant? = null,
    /** A policy lets this device reach the internet through the gateway (contracts §4; absent = false). */
    val internet: Boolean = false,
    /** Exit profiles this device may route all its traffic with (contracts §4, Exit profiles; absent = none). */
    val exitProfiles: List<ExitProfileRef> = emptyList(),
    /** The device's selection the gateway steers right now (PUT /exit-profile); null = none. */
    val exitProfile: String? = null,
)

/** An exit profile offered in the PeerMap: which traffic takes which way out, defined by an administrator. */
@Serializable
data class ExitProfileRef(val id: String, val name: String = "", val description: String? = null)

@Serializable
data class PeerInfo(
    val id: String = "",
    val name: String = "",
    val kind: String = "",
    val networkId: String = "",
    val dnsName: String = "",
)

@Serializable
data class PeerInterface(
    val name: String = "",
    val addresses: List<String> = emptyList(),
    val mtu: Int = 0,
)

@Serializable
data class GatewayPeer(
    val publicKey: String,
    val endpoint: String = "",
    val keepaliveSeconds: Int = 0,
    val allowedIPs: List<String> = emptyList(),
)

@Serializable
data class PeerDns(
    val servers: List<String> = emptyList(),
    val searchDomains: List<String> = emptyList(),
)

@Serializable
data class StatusReport(
    val appliedRevision: Long,
    val appliedHash: String,
    val error: String? = null,
    val version: String,
    val uptimeSeconds: Long,
    val wg: List<WgPeerStatus>? = null,
)

@Serializable
data class WgPeerStatus(
    val publicKey: String,
    val lastHandshake: String? = null,
    val rxBytes: Long,
    val txBytes: Long,
    val endpoint: String? = null,
)

@Serializable
data class Network(val id: String, val name: String, val color: String? = null)

@Serializable
data class Service(val protocol: String, val ports: String? = null)

@Serializable
data class Resource(
    val name: String,
    val dnsName: String? = null,
    val address: String,
    val cidr: String? = null,
    val services: List<Service> = emptyList(),
    val via: String? = null,
)

@Serializable
data class Items<T>(val items: List<T> = emptyList())

@Serializable
data class ErrorBody(
    val statusCode: Int = 0,
    val error: String? = null,
    val message: String? = null,
    val code: String? = null,
)

/** RFC 8414 metadata (only what the app needs). */
@Serializable
data class OAuthMetadata(
    @SerialName("authorization_endpoint") val authorizationEndpoint: String,
    @SerialName("token_endpoint") val tokenEndpoint: String,
    @SerialName("revocation_endpoint") val revocationEndpoint: String? = null,
)

@Serializable
data class TokenResponse(
    @SerialName("access_token") val accessToken: String,
    @SerialName("refresh_token") val refreshToken: String? = null,
    @SerialName("expires_in") val expiresIn: Long = 900,
)

@Serializable
data class OAuthErrorBody(
    val error: String = "",
    @SerialName("error_description") val description: String? = null,
)
