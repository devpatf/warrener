package io.github.devpatf.warrener.core

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class CidrTest {
    @Test
    fun parsesAndMasks() {
        assertEquals("10.42.42.0/24", Cidr.parse("10.42.42.7/24").masked().toString())
        assertEquals("192.0.2.5/32", Cidr.parse("192.0.2.5").toString())
        assertEquals("fd42:0:0:0:0:0:0:0/64", Cidr.parse("fd42::1/64").masked().toString())
        assertEquals("0.0.0.0/0", Cidr.parse("192.0.2.9/0").masked().toString())
    }

    @Test
    fun rejectsNamesAndBadLengths() {
        assertFailsWith<IllegalArgumentException> { Cidr.parse("warrener.example.org/24") }
        assertFailsWith<IllegalArgumentException> { Cidr.parse("10.0.0.0/33") }
        assertFailsWith<IllegalArgumentException> { Cidr.parse("fd42::/129") }
    }

    @Test
    fun overlap() {
        val lan = Cidr.parse("192.168.88.0/24")
        assertTrue(lan.overlaps(Cidr.parse("192.168.88.20/32")))
        assertTrue(lan.overlaps(Cidr.parse("192.168.0.0/16")))
        assertFalse(lan.overlaps(Cidr.parse("192.168.89.0/24")))
        assertFalse(lan.overlaps(Cidr.parse("fd42::/64")))
        assertTrue(Cidr.parse("fd42::/48").contains(Cidr.parse("fd42:0:0:1::/64")))
    }

    @Test
    fun subtract() {
        fun sub(a: String, b: String) = Cidr.parse(a).subtract(Cidr.parse(b)).map(Cidr::toString)
        assertEquals(listOf("10.42.42.0/24"), sub("10.42.42.0/24", "10.42.43.0/24")) // disjoint
        assertEquals(emptyList(), sub("10.42.42.0/24", "10.0.0.0/8")) // covered
        assertEquals(emptyList(), sub("10.42.42.0/24", "10.42.42.0/24"))
        assertEquals(listOf("10.42.42.128/25"), sub("10.42.42.0/24", "10.42.42.0/25"))
        assertEquals(
            listOf("10.42.42.0/30", "10.42.42.5/32", "10.42.42.6/31", "10.42.42.8/29", "10.42.42.16/28", "10.42.42.32/27", "10.42.42.64/26", "10.42.42.128/25"),
            sub("10.42.42.0/24", "10.42.42.4/32"),
        )
        assertEquals(listOf("192.0.2.0/24"), sub("192.0.2.0/24", "fd42::/64")) // other family
        assertEquals(listOf("0.0.0.0/1"), sub("0.0.0.0/0", "128.0.0.0/1"))
        // a public /64 cut out of 2000::/3: 61 prefixes, together exactly the rest
        val rest = Cidr.parse("2000::/3").subtract(Cidr.parse("2001:db8:1:2::/64"))
        assertEquals(61, rest.size)
        assertEquals("2000:0:0:0:0:0:0:0/16", rest.first().toString())
        assertTrue(rest.none { it.overlaps(Cidr.parse("2001:db8:1:2::/64")) })
        assertTrue(rest.contains(Cidr.parse("2001:db8:1:3::/64")))
        assertFalse(rest.any { it.contains(Cidr.parse("2001:db8:1:2::/63")) })
        assertTrue(rest.any { it.contains(Cidr.parse("3fff::/20")) })
    }

    @Test
    fun subtractAll() {
        val r = Cidr.subtractAll(
            listOf(Cidr.parse("192.0.2.7/24"), Cidr.parse("198.51.100.0/24")),
            listOf(Cidr.parse("192.0.2.0/25"), Cidr.parse("198.51.100.0/24")),
        )
        assertEquals(listOf("192.0.2.128/25"), r.map(Cidr::toString))
        assertEquals(listOf("10.42.42.0/24"), Cidr.subtractAll(listOf(Cidr.parse("10.42.42.0/24")), emptyList()).map(Cidr::toString))
    }
}
