package com.anonymous.bulwarkmobile

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class NotificationTapAccountTest {
    @Test
    fun `a tapped notification opens the account it was posted for`() {
        for (id in listOf(
            "ada@mail.example.com",
            "ada+work@mail.example.com",
            "ada@mail.example.com:8443",
            "ada@[2001:db8::1]:8443",
            "EXAMPLE\\ada@mail.example.com",
            "ada lovelace@mail.example.com",
            "jürgen@mail.example.com",
        )) {
            assertEquals(id, NotificationTapStore.accountIdOrNull(id))
        }
    }

    @Test
    fun `what cannot be an account is left out`() {
        for (id in listOf(null, "", "ada@mail.example.com\n", "ada\u0000@mail.example.com", "a".repeat(257))) {
            assertNull(NotificationTapStore.accountIdOrNull(id))
        }
    }
}
