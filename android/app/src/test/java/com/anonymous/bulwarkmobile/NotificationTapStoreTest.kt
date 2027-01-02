package com.anonymous.bulwarkmobile

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class NotificationTapStoreTest {

    @Test
    fun `takes every account id the app makes`() {
        for (id in listOf(
            "ada@mail.example.org",
            "ada+work@example.org@mail.example.org",
            "ada@mail.example.org:8443",
            "j\u00fcrgen@mail.example.org",
            "\u7530\u4e2d@mail.example.org",
            "ada lovelace@mail.example.org",
        )) {
            assertTrue(id, NotificationTapStore.isAccountId(id))
        }
    }

    @Test
    fun `refuses an empty or overlong id and control characters`() {
        assertFalse(NotificationTapStore.isAccountId(""))
        assertFalse(NotificationTapStore.isAccountId("a".repeat(257)))
        assertFalse(NotificationTapStore.isAccountId("ada@mail.example.org\n"))
        assertFalse(NotificationTapStore.isAccountId("ada\u0000@mail.example.org"))
    }
}
