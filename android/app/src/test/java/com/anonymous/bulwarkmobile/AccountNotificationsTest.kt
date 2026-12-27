package com.anonymous.bulwarkmobile

import com.anonymous.bulwarkmobile.AccountNotifications.Shown
import org.junit.Assert.assertEquals
import org.junit.Test

class AccountNotificationsTest {
    private val here = "alice@mail.example.com"
    private val there = "alice@mail.example.net"

    @Test
    fun `the account's messages, notice and group summary are found, and nothing else`() {
        val mail = Shown("mail:m1", 1, "bulwark-mail:$here")
        val notice = Shown("mail-unknown:$here", 2, "bulwark-mail:$here")
        val summary = Shown("bulwark-mail:$here", 3, "bulwark-mail:$here")
        val shown = listOf(
            mail,
            Shown("mail:m1", 1, "bulwark-mail:$there"),
            notice,
            Shown("mail:m2", 4, "bulwark-mail:$here:8443"),
            Shown("mail:m3", 5, "bulwark-mail:other-$here"),
            summary,
            Shown("mail-plain:c:m1", 6, "bulwark-mail:plain"),
            Shown(null, 7, null),
        )
        assertEquals(listOf(mail, notice, summary), AccountNotifications.of(here, shown))
    }
}
