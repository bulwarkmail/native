package com.anonymous.bulwarkmobile

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class DnsAnswersTest {
    private val host = byteArrayOf(7) + "example".toByteArray() + byteArrayOf(3, 99, 111, 109, 0)
    private val pointer = byteArrayOf(-64, 12)

    private fun packet(data: ByteArray, type: Byte = 33, cls: Byte = 1) =
        byteArrayOf(0, 0, -127, 0, 0, 1, 0, 1, 0, 0, 0, 0) + host +
            byteArrayOf(0, type, 0, 1) + pointer +
            byteArrayOf(0, type, 0, cls, 0, 0, 0, 0, 0, data.size.toByte()) + data

    private val srv = byteArrayOf(0, 1, 0, 2, 1, -69) + host

    @Test fun normalAndCompressed() {
        assertEquals(mapOf("priority" to 1, "weight" to 2, "port" to 443, "target" to "example.com"),
            DnsAnswers.parse(packet(srv)).single())
        assertEquals(mapOf("priority" to 1, "weight" to 2, "port" to 443, "target" to "mx.example.com"),
            DnsAnswers.parse(packet(byteArrayOf(0, 1, 0, 2, 1, -69, 2, 109, 120) + pointer)).single())
    }

    @Test fun ignoresOtherTypesAndClasses() {
        assertTrue(DnsAnswers.parse(packet(srv, 15)).isEmpty())
        assertTrue(DnsAnswers.parse(packet(srv, cls = 3)).isEmpty())
    }

    @Test fun rejectsErrorsTruncationAndLoops() {
        val answer = packet(srv)
        for (length in answer.indices) {
            assertTrue(DnsAnswers.parse(answer.copyOf(length)).isEmpty())
        }
        assertTrue(DnsAnswers.parse(answer.clone().apply { this[3] = 3 }).isEmpty())
        assertTrue(DnsAnswers.parse(answer.clone().apply { this[2] = -125 }).isEmpty())
        assertTrue(DnsAnswers.parse(answer.clone().apply { pointer.copyInto(this, 12) }).isEmpty())
    }
}
