package io.github.devpatf.warrener.core

import java.math.BigInteger
import java.net.InetAddress

/**
 * An IP prefix ("10.42.42.0/24", "fd42::/64"; a bare address is a host prefix). Only literals are parsed,
 * never names, so no DNS lookups happen.
 */
data class Cidr(val address: InetAddress, val bits: Int) {
    val isV4: Boolean get() = address.address.size == 4
    private val size: Int get() = address.address.size * 8

    /** The network address (host bits cleared). */
    fun masked(): Cidr {
        val n = BigInteger(1, address.address).and(mask())
        return Cidr(toAddress(n, address.address.size), bits)
    }

    private fun mask(): BigInteger {
        val all = BigInteger.ONE.shiftLeft(size).subtract(BigInteger.ONE)
        return all.xor(BigInteger.ONE.shiftLeft(size - bits).subtract(BigInteger.ONE))
    }

    /** Whether other lies within this prefix. */
    fun contains(other: Cidr): Boolean {
        if (isV4 != other.isV4 || other.bits < bits) return false
        val m = mask()
        return BigInteger(1, address.address).and(m) == BigInteger(1, other.address.address).and(m)
    }

    fun overlaps(other: Cidr): Boolean = contains(other) || other.contains(this)

    /**
     * This prefix without [other]: empty when other covers it, itself when they do not overlap, otherwise the
     * (other.bits - bits) prefixes that remain, in address order. Both are taken as networks (host bits cleared).
     */
    fun subtract(other: Cidr): List<Cidr> {
        val a = masked()
        val b = other.masked()
        if (!a.overlaps(b)) return listOf(a)
        if (b.contains(a)) return emptyList()
        // a strictly contains b: split a into halves, keep the half without b, recurse into the other.
        val base = BigInteger(1, a.address.address)
        val len = a.address.address.size
        val lower = Cidr(toAddress(base, len), a.bits + 1)
        val upper = Cidr(toAddress(base.setBit(size - a.bits - 1), len), a.bits + 1)
        return if (lower.contains(b)) lower.subtract(b) + upper else listOf(lower) + upper.subtract(b)
    }

    override fun toString(): String = "${address.hostAddress}/$bits"

    companion object {
        private val v4 = Regex("""^\d{1,3}(\.\d{1,3}){3}$""")
        private val v6 = Regex("""^[0-9A-Fa-f:.]+$""")

        fun parse(s: String): Cidr {
            val t = s.trim()
            val slash = t.indexOf('/')
            val host = if (slash >= 0) t.substring(0, slash) else t
            require(host.matches(v4) || (host.contains(':') && host.matches(v6))) { "not an IP prefix: $s" }
            val addr = InetAddress.getByName(host) // a literal: no lookup
            val max = addr.address.size * 8
            val bits = if (slash >= 0) t.substring(slash + 1).toIntOrNull() ?: -1 else max
            require(bits in 0..max) { "bad prefix length in $s" }
            return Cidr(addr, bits)
        }

        fun parseOrNull(s: String): Cidr? = runCatching { parse(s) }.getOrNull()

        /** Every prefix of [from] without the addresses of [without] (other address families pass unchanged). */
        fun subtractAll(from: List<Cidr>, without: List<Cidr>): List<Cidr> =
            without.fold(from.map(Cidr::masked)) { acc, x -> acc.flatMap { it.subtract(x) } }

        private fun toAddress(n: BigInteger, len: Int): InetAddress {
            val raw = n.toByteArray()
            val out = ByteArray(len)
            val copy = minOf(len, raw.size)
            System.arraycopy(raw, raw.size - copy, out, len - copy, copy)
            return InetAddress.getByAddress(out)
        }
    }
}
