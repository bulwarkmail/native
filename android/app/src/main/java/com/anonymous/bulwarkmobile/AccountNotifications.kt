package com.anonymous.bulwarkmobile

/**
 * Which notifications in the tray are an account's mail: the ones in its
 * group `bulwark-mail:<accountId>`, the group summary among them. The local
 * account id names the server too, so accounts that have the same JMAP
 * account id on different servers stay apart.
 */
object AccountNotifications {
    data class Shown(val tag: String?, val id: Int, val group: String?)

    fun of(accountId: String, shown: List<Shown>): List<Shown> =
        shown.filter { it.group == "bulwark-mail:$accountId" }
}
