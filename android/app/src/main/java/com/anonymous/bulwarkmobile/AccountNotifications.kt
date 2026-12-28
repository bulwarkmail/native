package com.anonymous.bulwarkmobile

/**
 * Which notifications in the tray are an account's mail: the ones in its
 * group `bulwark-mail:<accountId>`, the group summary among them. The local
 * account id names the server too, so accounts that have the same JMAP
 * account id on different servers stay apart.
 */
object AccountNotifications {
    private const val GROUP_PREFIX = "bulwark-mail:"

    /** The group of notifications that name no account (UNNAMED_MAIL in src/lib/mail-notifications.ts). */
    private const val UNNAMED = "plain"

    data class Shown(val tag: String?, val id: Int, val group: String?)

    fun of(accountId: String, shown: List<Shown>): List<Shown> =
        shown.filter { it.group == GROUP_PREFIX + accountId }

    /**
     * The accounts mail notifications are showing of although they are not
     * among [accountIds], the ones on this device. Notifications that name no
     * account count as theirs once there is none.
     */
    fun others(accountIds: Set<String>, shown: List<Shown>): Set<String> =
        shown.mapNotNull { it.group }
            .filter { it.startsWith(GROUP_PREFIX) }
            .map { it.removePrefix(GROUP_PREFIX) }
            .filter { it !in accountIds && (it != UNNAMED || accountIds.isEmpty()) }
            .toSet()
}
