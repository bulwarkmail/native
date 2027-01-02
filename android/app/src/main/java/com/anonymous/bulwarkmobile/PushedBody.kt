package com.anonymous.bulwarkmobile

import org.json.JSONArray
import org.json.JSONObject

object PushedBody {
    const val SLOTS = 8
    const val MAX_CHARS = 262_144
    const val VALUE_BYTES = 200_000
    const val BATCH = 5

    val PROPERTIES = listOf(
        "id", "threadId", "mailboxIds", "keywords", "size",
        "receivedAt", "from", "to", "cc", "subject", "preview", "hasAttachment", "sentAt",
        "bodyStructure", "textBody", "htmlBody", "bodyValues",
        "attachments", "blobId", "bcc", "replyTo",
        "messageId", "inReplyTo", "references", "headers",
    )

    fun key(jmapAccountId: String, emailId: String): String =
        "bulwark_pushed_body__${Integer.remainderUnsigned("$jmapAccountId/$emailId".hashCode(), SLOTS)}"

    fun envelope(owner: String, jmapAccountId: String, email: JSONObject): String? =
        JSONObject().apply {
            put("owner", owner)
            put("accountId", jmapAccountId)
            put("email", email)
        }.toString().takeIf { it.length <= MAX_CHARS }

    fun items(responseBody: String, owner: String, jmapAccountId: String): Map<String, Pair<String, String>> = try {
        val responses = JSONObject(responseBody).optJSONArray("methodResponses") ?: JSONArray()
        val out = linkedMapOf<String, Pair<String, String>>()
        for (i in 0 until responses.length()) {
            val response = responses.optJSONArray(i) ?: continue
            if (response.optString(0) != "Email/get") continue
            val list = response.optJSONObject(1)?.optJSONArray("list") ?: continue
            for (j in 0 until list.length()) {
                val email = list.optJSONObject(j) ?: continue
                val id = email.optString("id")
                if (id.isBlank()) continue
                val value = envelope(owner, jmapAccountId, email) ?: continue
                out[id] = key(jmapAccountId, id) to value
            }
        }
        out
    } catch (_: Exception) {
        emptyMap()
    }
}
