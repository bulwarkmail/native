package com.anonymous.bulwarkmobile

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class PushedBodyTest {
    private fun answer(vararg emails: JSONObject) =
        JSONObject().put(
            "methodResponses",
            org.json.JSONArray().put(
                org.json.JSONArray().put("Email/get").put(JSONObject().put("list", org.json.JSONArray(emails.toList()))).put("b0"),
            ),
        ).toString()

    @Test
    fun `the slot is the one the app reads`() {
        assertEquals("bulwark_pushed_body__0", PushedBody.key("c", "e1"))
        assertEquals("bulwark_pushed_body__3", PushedBody.key("jmap-primary", "email-040"))
    }

    @Test
    fun `a delivered message is kept with its owner`() {
        val items = PushedBody.items(answer(JSONObject().put("id", "e1").put("subject", "Hi")), "jmap_credentials__ada", "c")
        val (key, value) = items.getValue("e1")
        assertEquals(PushedBody.key("c", "e1"), key)
        val saved = JSONObject(value)
        assertEquals("jmap_credentials__ada", saved.getString("owner"))
        assertEquals("c", saved.getString("accountId"))
        assertEquals("Hi", saved.getJSONObject("email").getString("subject"))
    }

    @Test
    fun `an oversized message is left to the open`() {
        val big = JSONObject().put("id", "big").put("bodyValues", "x".repeat(PushedBody.MAX_CHARS))
        val items = PushedBody.items(answer(big, JSONObject().put("id", "small")), "o", "c")
        assertFalse(items.containsKey("big"))
        assertTrue(items.containsKey("small"))
    }

    @Test
    fun `an unusable answer keeps nothing`() {
        assertTrue(PushedBody.items("nope", "o", "c").isEmpty())
        assertTrue(PushedBody.items("{}", "o", "c").isEmpty())
    }
}
