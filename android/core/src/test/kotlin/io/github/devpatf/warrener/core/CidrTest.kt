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
}
