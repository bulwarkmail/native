package com.anonymous.bulwarkmobile

import okhttp3.OkHttpClient
import okhttp3.Protocol
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotSame
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.time.Instant
import java.time.ZoneId
import javax.net.ssl.SSLContext
import javax.net.ssl.TrustManagerFactory
import javax.net.ssl.X509TrustManager

/**
 * Archive and Copy code on a new-mail notification (webmail public/sw.js,
 * app/api/push/action, desktop 677903094), and the client certificate on the
 * native lookup (#3).
 */
class NotificationMailActionsTest {

    // ─── Copy code: the same answers as src/lib/verification-code.ts ─────

    /** Mails whose code is in neither the subject nor the preview (verification-code.test.ts). */
    private val notInPreview = setOf(
        "Lieferando", "Planauskunft", "Tuya", "Telekom Geschäftskunden", "Telekom Login", "Steam", "Autodesk",
        "Amazon Visa",
    )

    private fun fixtureMails(): JSONArray {
        val file = File("../../src/lib/__tests__/fixtures/verification-code-mails.json")
        return JSONArray(file.readText(Charsets.UTF_8))
    }

    @Test
    fun `finds the code of each fixture mail in the subject and preview as the JS finder does`() {
        val mails = fixtureMails()
        assertTrue(mails.length() > 40)
        for (i in 0 until mails.length()) {
            val mail = mails.getJSONObject(i)
            val sender = mail.getString("sender")
            val expected = if (notInPreview.contains(sender)) null else mail.getString("code")
            assertEquals("preview of $sender", expected, VerificationCode.find(mail.getString("subject"), mail.getString("preview")))
            assertEquals("body of $sender", mail.getString("code"), VerificationCode.find(mail.getString("subject"), mail.getString("body")))
        }
    }

    @Test
    fun `reads grouped, lettered and glued codes and other languages`() {
        assertEquals("557260", VerificationCode.find("557 260 is your Instagram recovery code", ""))
        assertEquals("304627", VerificationCode.find("", "Bitte gebe folgenden Bestätigungs-Code ein: 3 0 4 6 2 7 Gebe diesen"))
        assertEquals("6ZA-BRE", VerificationCode.find("Slack confirmation code: 6ZA-BRE", ""))
        assertEquals("177945", VerificationCode.find("", "Sign in to Claude.ai177945Copy and paste the temporary verification code"))
        assertEquals("482913", VerificationCode.find("", "Your verification code for account 12345678 is 482913."))
        assertEquals("482913", VerificationCode.find("", "Ваш код подтверждения: 482913"))
        assertEquals("482913", VerificationCode.find("", "您的验证码是 482913"))
        assertEquals("2013", VerificationCode.find("", "Your code is 2013"))
        assertNull(VerificationCode.find("", "Your Login Passcode for KI Palooza 2026"))
        assertNull(VerificationCode.find("", "Your code is 1234..."))
        assertNull(VerificationCode.find("", "Rejected with code 550 (5.1.1) after 48291733 ms"))
        assertNull(VerificationCode.find("Updates to our Code of Conduct", "We updated our Code of Conduct effective 1 October 2026."))
        assertNull(VerificationCode.find("Nur heute: 25 % auf alles", "Mit dem Gutscheincode HERBST25 sparst du 25 %. Or use code THANKS10 for 10% off."))
        assertNull(VerificationCode.find("Ihre Kreditkarte", "Geben Sie niemals Ihren Sicherheitscode oder Ihre PIN weiter. Ihre Karte endet auf 4821. Meeting-ID: 845 1234 5678"))
        assertNull(VerificationCode.find("Your access code", "Your code expires 2026-10-13T15:37:13Z."))
    }

    @Test
    fun `offers a code only for fresh mail`() {
        val now = Instant.parse("2026-09-27T12:00:00Z").toEpochMilli()
        val at = { iso: String -> Instant.parse(iso).toEpochMilli() }
        assertEquals("482913", VerificationCode.forNotification("Your code is 482913", "", at("2026-09-27T11:58:00Z"), now))
        assertEquals("482913", VerificationCode.forNotification("Your code is 482913", "", at("2026-09-27T12:02:00Z"), now))
        assertNull(VerificationCode.forNotification("Your code is 482913", "", at("2026-09-26T11:59:00Z"), now))
        assertNull(VerificationCode.forNotification("Your code is 482913", "", 0L, now))
    }

    @Test
    fun `stays fast on crafted mail`() {
        val started = System.nanoTime()
        VerificationCode.find("", "code " + "a".repeat(50_000))
        VerificationCode.find("", "code " + "a1234".repeat(10_000))
        VerificationCode.find("code " + "a".repeat(200_000), "")
        VerificationCode.find("", "code " + "a".repeat(20_000) + "...")
        assertTrue((System.nanoTime() - started) / 1_000_000 < 2_000)
        assertEquals("177945", VerificationCode.find("Your code is 177945 " + "x".repeat(2_000), ""))
        assertEquals("482910", VerificationCode.find("", "Your code: 482910 reply to noreply@example.com"))
    }

    @Test
    fun `parses the code of fresh pushed mail`() {
        val now = Instant.parse("2026-11-12T12:00:00Z").toEpochMilli()
        val resp = JSONObject().put("methodResponses", JSONArray().put(JSONArray().apply {
            put("Email/get")
            put(JSONObject().put("list", JSONArray().apply {
                put(JSONObject().put("id", "m1").put("subject", "Your verification code is 482913").put("preview", "")
                    .put("receivedAt", "2026-11-12T11:59:00Z").put("keywords", JSONObject()))
                put(JSONObject().put("id", "m2").put("subject", "Lunch").put("preview", "Room 4821 at noon")
                    .put("receivedAt", "2026-11-12T11:59:30Z").put("keywords", JSONObject()))
            }))
            put("0")
        })).toString()
        val result = BulwarkNativePushFetcher.parseJmapGetResponse(resp, emptySet(), now)
            as BulwarkNativePushFetcher.JmapFetchResult.Success
        assertEquals(listOf("482913", null), result.emails.map { it.verificationCode })
    }

    // ─── Which buttons a notification gets ───────────────────────────────

    @Test
    fun `shows at most three actions in the webmail's order`() {
        assertEquals(listOf("markRead", "delete", "reply"), BulwarkFcmModule.mailActions(hasCode = false, archive = false))
        assertEquals(listOf("archive", "delete", "reply"), BulwarkFcmModule.mailActions(hasCode = false, archive = true))
        assertEquals(listOf("copyCode", "markRead", "delete"), BulwarkFcmModule.mailActions(hasCode = true, archive = false))
        assertEquals(listOf("copyCode", "archive", "delete"), BulwarkFcmModule.mailActions(hasCode = true, archive = true))
    }

    @Test
    fun `offers a watch the actions that need no phone`() {
        assertEquals(listOf("archive", "markRead", "delete"), BulwarkFcmModule.watchActions(archive = true))
        assertEquals(listOf("markRead", "delete"), BulwarkFcmModule.watchActions(archive = false))
    }

    @Test
    fun `reads the archive gate and the settings the actions follow`() {
        assertTrue(BulwarkNativePushFetcher.isArchiveEnabledForAccount(JSONObject()))
        assertFalse(BulwarkNativePushFetcher.isArchiveEnabledForAccount(JSONObject().put("archiveEnabled", false)))
        assertEquals("single", BulwarkNativePushFetcher.archiveModeInSettings(null))
        assertEquals("month", BulwarkNativePushFetcher.archiveModeInSettings("""{"archiveMode":"month"}"""))
        assertEquals("single", BulwarkNativePushFetcher.archiveModeInSettings("""{"archiveMode":"weird"}"""))
        assertTrue(BulwarkNativePushFetcher.isShowVerificationCodesInSettings("{}"))
        assertFalse(BulwarkNativePushFetcher.isShowVerificationCodesInSettings("""{"showVerificationCodes":false}"""))
    }

    // ─── Where Archive files the message ─────────────────────────────────

    private val utc = ZoneId.of("UTC")
    private val nov3 = Instant.parse("2026-11-03T10:00:00Z").toEpochMilli()

    @Test
    fun `files into the Archive folder and makes it where there is none`() {
        val archive = BulwarkNativePushFetcher.ArchiveMailbox("arch", "Archive", "archive", null)
        assertEquals(
            BulwarkNativePushFetcher.ArchivePlan("arch", emptyMap()),
            BulwarkNativePushFetcher.planArchive(listOf(archive), "single", nov3, utc),
        )
        val byName = BulwarkNativePushFetcher.ArchiveMailbox("a2", "archive", null, null)
        assertEquals("a2", BulwarkNativePushFetcher.planArchive(listOf(byName), "single", nov3, utc).destination)
        val none = BulwarkNativePushFetcher.planArchive(emptyList(), "single", nov3, utc)
        assertEquals("#archive", none.destination)
        assertEquals(mapOf("archive" to BulwarkNativePushFetcher.ArchiveFolder("Archive", null, "archive")), none.create)
    }

    @Test
    fun `files by year and month in the user's time zone`() {
        val archive = BulwarkNativePushFetcher.ArchiveMailbox("arch", "Archive", "archive", null)
        val year = BulwarkNativePushFetcher.ArchiveMailbox("y26", "2026", null, "arch")
        val plan = BulwarkNativePushFetcher.planArchive(listOf(archive, year), "month", nov3, utc)
        assertEquals("#month", plan.destination)
        assertEquals(mapOf("month" to BulwarkNativePushFetcher.ArchiveFolder("11", "y26")), plan.create)
        // 23:30 UTC on 31 December is already January in Berlin.
        val newYear = Instant.parse("2026-12-31T23:30:00Z").toEpochMilli()
        val berlin = BulwarkNativePushFetcher.planArchive(listOf(archive), "month", newYear, ZoneId.of("Europe/Berlin"))
        assertEquals(
            mapOf(
                "year" to BulwarkNativePushFetcher.ArchiveFolder("2027", "arch"),
                "month" to BulwarkNativePushFetcher.ArchiveFolder("01", "#year"),
            ),
            berlin.create,
        )
    }

    @Test
    fun `reads folders with their rights`() {
        val list = JSONArray().apply {
            put(JSONObject().put("id", "arch").put("name", "Archive").put("role", "archive").put("parentId", JSONObject.NULL)
                .put("myRights", JSONObject().put("mayAddItems", false)))
            put(JSONObject().put("id", "x").put("name", "Sub").put("role", JSONObject.NULL).put("parentId", "arch"))
        }
        assertEquals(
            listOf(
                BulwarkNativePushFetcher.ArchiveMailbox("arch", "Archive", "archive", null, false),
                BulwarkNativePushFetcher.ArchiveMailbox("x", "Sub", null, "arch", null),
            ),
            BulwarkNativePushFetcher.parseArchiveMailboxes(list),
        )
    }

    // ─── Which login an action goes to ───────────────────────────────────

    @Test
    fun `an action goes to the login its notification names`() {
        fun entry(accountId: String, apiUrl: String) =
            JSONObject().put("accountId", accountId).put("apiUrl", apiUrl).toString()
        // Ada's group account has the id "c", which is Bea's own on her server.
        val entries = mapOf(
            "c" to entry("bea@two.example.net", "https://two.example.net/jmap/"),
            "a" to entry("ada@one.example.org", "https://one.example.org/jmap/"),
        )
        val group = BulwarkNativePushFetcher.loginEntry(entries, "c", "ada@one.example.org")
        assertEquals("c", group?.first)
        assertEquals("https://one.example.org/jmap/", group?.second?.getString("apiUrl"))
        val own = BulwarkNativePushFetcher.loginEntry(entries, "c", "bea@two.example.net")
        assertEquals("https://two.example.net/jmap/", own?.second?.getString("apiUrl"))
        // A notification without a JMAP account is about the login's own mail.
        assertEquals("a", BulwarkNativePushFetcher.loginEntry(entries, null, "ada@one.example.org")?.first)
        assertNull(BulwarkNativePushFetcher.loginEntry(entries, "c", "carl@one.example.org"))
    }

    @Test
    fun `messages with the same id in different accounts get a notification each`() {
        val own = BulwarkNativePushFetcher.mailNotificationId("m1", "c", "ada@one.example.org")
        assertEquals("mail:m1:c:ada@one.example.org", own)
        assertEquals(
            3,
            setOf(
                own,
                BulwarkNativePushFetcher.mailNotificationId("m1", "c", "bea@two.example.net"),
                BulwarkNativePushFetcher.mailNotificationId("m1", "team", "ada@one.example.org"),
            ).size,
        )
    }

    // ─── Client certificate on the native lookup (#3) ────────────────────

    private fun systemSsl(): Pair<javax.net.ssl.SSLSocketFactory, X509TrustManager> {
        val tmf = TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm())
        tmf.init(null as java.security.KeyStore?)
        val tm = tmf.trustManagers.first { it is X509TrustManager } as X509TrustManager
        val ctx = SSLContext.getInstance("TLS")
        ctx.init(null, arrayOf(tm), null)
        return ctx.socketFactory to tm
    }

    @Test
    fun `presents the picked client certificate on the lookup and the token refresh`() {
        val ssl = systemSsl()
        var built = 0
        val certificate = ClientCertificate("my-cert", "mail.example.com")
        val (jmap, token) = BulwarkNativePushFetcher.clientsFor(certificate) {
            assertEquals(certificate, it)
            built++
            ssl
        }
        assertSame(ssl.first, jmap.sslSocketFactory)
        assertSame(ssl.first, token.sslSocketFactory)
        // No connection made with the certificate is shared with another host.
        assertEquals(listOf(Protocol.HTTP_1_1), jmap.protocols)
        assertEquals(listOf(Protocol.HTTP_1_1), token.protocols)
        // The token client still refuses redirects.
        assertFalse(token.followRedirects)
        // Kept while the certificate and its server stay the same.
        val again = BulwarkNativePushFetcher.clientsFor(certificate.copy()) { error("built twice") }
        assertSame(jmap, again.first)
        assertEquals(1, built)
        val moved = BulwarkNativePushFetcher.clientsFor(certificate.copy(host = "other.example.com")) { systemSsl() }
        assertNotSame(jmap, moved.first)
    }

    @Test
    fun `uses the plain clients without a certificate or when it can't be loaded`() {
        val (plain, _) = BulwarkNativePushFetcher.clientsFor(null) { error("no alias, no certificate") }
        val (failed, _) = BulwarkNativePushFetcher.clientsFor(ClientCertificate("gone", "mail.example.com")) { throw IllegalStateException("KeyChain refused") }
        assertSame(plain, failed)
        val (withCert, _) = BulwarkNativePushFetcher.clientsFor(ClientCertificate("other", "mail.example.com")) { systemSsl() }
        assertNotSame(plain, withCert)
        assertTrue(plain is OkHttpClient)
    }

    // ─── Body extraction, DND/quiet hours, mutes, body fetch ──────────────

    @Test
    fun `forNotificationWithBody finds codes for all notInPreview fixture mails`() {
        val now = Instant.parse("2026-11-12T12:00:00Z").toEpochMilli()
        val mails = fixtureMails()
        var checked = 0
        for (i in 0 until mails.length()) {
            val mail = mails.getJSONObject(i)
            val sender = mail.getString("sender")
            if (!notInPreview.contains(sender)) continue
            checked++
            assertNull("preview should lack code for $sender", VerificationCode.find(mail.getString("subject"), mail.getString("preview")))
            assertEquals(
                "body fallback for $sender",
                mail.getString("code"),
                VerificationCode.forNotificationWithBody(mail.getString("subject"), mail.getString("preview"), mail.getString("body"), now - 60_000L, now),
            )
        }
        assertEquals(notInPreview.size, checked)
    }

    @Test
    fun `extractBodyText handles shared partId, multipart stub plain text, style stripping, entities and truncation`() {
        // HTML-only mail with Stalwart's shared partId across textBody and htmlBody
        val htmlOnly = JSONObject()
            .put("textBody", JSONArray().put(JSONObject().put("partId", "1").put("type", "text/html")))
            .put("htmlBody", JSONArray().put(JSONObject().put("partId", "1").put("type", "text/html")))
            .put("bodyValues", JSONObject().put("1", JSONObject().put("value",
                "<html><head><style>.c{color:#123456}</style><script>var x=999999;</script></head>" +
                    "<body><p>Su c&oacute;digo&nbsp;de acceso es 739154</p></body></html>")))
        val extracted = VerificationCode.extractBodyText(htmlOnly)
        assertFalse(extracted.contains("123456"))
        assertFalse(extracted.contains("999999"))
        assertEquals("739154", VerificationCode.find("Sign in", extracted))

        // Multipart mail with stub plain-text part and real code in HTML
        val multipart = JSONObject()
            .put("textBody", JSONArray().put(JSONObject().put("partId", "p1").put("type", "text/plain")))
            .put("htmlBody", JSONArray().put(JSONObject().put("partId", "h1").put("type", "text/html")))
            .put("bodyValues", JSONObject()
                .put("p1", JSONObject().put("value", "Please view this email in an HTML client."))
                .put("h1", JSONObject().put("value", "<div>Your c&shy;ode is 482913</div>")))
        assertEquals("482913", VerificationCode.find("Login", VerificationCode.extractBodyText(multipart)))

        // Oversized HTML truncation
        val bigHtml = "<div>" + "x".repeat(210_000) + " Your code is 111222</div>"
        assertTrue(VerificationCode.stripHtml(bigHtml).length <= 50_000)
        assertNull(VerificationCode.find("Test", VerificationCode.stripHtml(bigHtml)))
    }

    @Test
    fun `isQuietNow handles DND, same-day, overnight and equal start or end`() {
        val at = { h: Int, m: Int -> java.time.ZonedDateTime.of(2026, 12, 20, h, m, 0, 0, utc) }
        assertTrue(BulwarkNativePushFetcher.isQuietNow("""{"doNotDisturb":true}""", at(12, 0)))
        assertFalse(BulwarkNativePushFetcher.isQuietNow("""{"doNotDisturb":false,"quietHoursEnabled":false}""", at(23, 0)))

        val overnight = """{"quietHoursEnabled":true,"quietHoursStart":"22:00","quietHoursEnd":"07:00"}"""
        assertTrue(BulwarkNativePushFetcher.isQuietNow(overnight, at(23, 30)))
        assertTrue(BulwarkNativePushFetcher.isQuietNow(overnight, at(6, 59)))
        assertFalse(BulwarkNativePushFetcher.isQuietNow(overnight, at(7, 0)))
        assertFalse(BulwarkNativePushFetcher.isQuietNow(overnight, at(12, 0)))

        val daytime = """{"quietHoursEnabled":true,"quietHoursStart":"09:00","quietHoursEnd":"17:00"}"""
        assertTrue(BulwarkNativePushFetcher.isQuietNow(daytime, at(10, 0)))
        assertFalse(BulwarkNativePushFetcher.isQuietNow(daytime, at(17, 0)))

        val equal = """{"quietHoursEnabled":true,"quietHoursStart":"08:00","quietHoursEnd":"08:00"}"""
        assertFalse(BulwarkNativePushFetcher.isQuietNow(equal, at(8, 0)))
    }

    @Test
    fun `isEmailMutedInSettings matches account, folder, unmute override and multi-folder rules`() {
        val folderMuted = """{"notificationMutes":{"accounts":[],"mailboxes":{"a1/news":true}}}"""
        assertTrue(BulwarkNativePushFetcher.isEmailMutedInSettings(folderMuted, "a1", listOf("news")))
        assertFalse(BulwarkNativePushFetcher.isEmailMutedInSettings(folderMuted, "a1", listOf("news", "inbox")))

        val accountMutedWithOverride = """{"notificationMutes":{"accounts":["a1"],"mailboxes":{"a1/vip":false}}}"""
        assertTrue(BulwarkNativePushFetcher.isEmailMutedInSettings(accountMutedWithOverride, "a1", listOf("inbox")))
        assertFalse(BulwarkNativePushFetcher.isEmailMutedInSettings(accountMutedWithOverride, "a1", listOf("vip")))
        assertFalse(BulwarkNativePushFetcher.isEmailMutedInSettings(accountMutedWithOverride, "a1", listOf("inbox", "vip")))
        assertTrue(BulwarkNativePushFetcher.isEmailMutedInSettings(accountMutedWithOverride, "a1", emptyList()))
    }

    @Test
    fun `buildJmapBodyFetchRequest and parseJmapBodyTexts handle bounded HTML body fetch`() {
        val req = BulwarkNativePushFetcher.buildJmapBodyFetchRequest("acc", listOf("e1", "e2", "e3", "e4", "e5", "e6"))
        val call = req.getJSONArray("methodCalls").getJSONArray(0)
        assertEquals("Email/get", call.getString(0))
        val args = call.getJSONObject(1)
        assertEquals(5, args.getJSONArray("ids").length())
        assertTrue(args.getBoolean("fetchTextBodyValues"))
        assertTrue(args.getBoolean("fetchHTMLBodyValues"))
        assertEquals(65_536, args.getInt("maxBodyValueBytes"))
        assertEquals("b0", call.getString(2))

        val resp = JSONObject().put("methodResponses", JSONArray().put(JSONArray().apply {
            put("Email/get")
            put(JSONObject().put("list", JSONArray().put(
                JSONObject().put("id", "e1")
                    .put("htmlBody", JSONArray().put(JSONObject().put("partId", "h").put("type", "text/html")))
                    .put("bodyValues", JSONObject().put("h", JSONObject().put("value", "<p>Your code: 739154</p>"))),
            )))
            put("b0")
        })).toString()
        val texts = BulwarkNativePushFetcher.parseJmapBodyTexts(resp)
        assertEquals("Your code: 739154", texts["e1"])
    }
}
