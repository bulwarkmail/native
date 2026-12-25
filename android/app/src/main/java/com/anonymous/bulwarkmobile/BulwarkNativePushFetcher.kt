package com.anonymous.bulwarkmobile

import android.app.NotificationManager
import android.content.ContentValues
import android.content.Context
import android.content.SharedPreferences
import android.database.sqlite.SQLiteDatabase
import android.os.Build
import android.util.Log
import com.facebook.react.modules.network.ForwardingCookieHandler
import com.facebook.react.modules.network.ReactCookieJarContainer
import com.reactnativecommunity.asyncstorage.AsyncLocalStorageUtil
import com.reactnativecommunity.asyncstorage.ReactDatabaseSupplier
import okhttp3.FormBody
import okhttp3.JavaNetCookieJar
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import org.json.JSONArray
import org.json.JSONObject
import java.io.IOException
import java.net.URLEncoder
import java.nio.charset.StandardCharsets
import java.security.KeyStore
import java.time.Instant
import java.time.ZoneId
import java.time.ZonedDateTime
import java.util.Base64
import java.util.concurrent.TimeUnit
import javax.crypto.Cipher
import javax.crypto.spec.GCMParameterSpec
import javax.net.ssl.SSLSocketFactory
import javax.net.ssl.X509TrustManager
import kotlin.math.abs

/**
 * Handles incoming mail push notifications directly in native Kotlin.
 *
 * Mirrors the iOS NotificationService.swift / Jmap.swift / SharedKeychain.swift
 * architecture and shares the exact same credential and deduplication stores as JS:
 * 1. Credentials are read from (and refreshed OAuth tokens are written back to)
 *    expo-secure-store's "SecureStore" SharedPreferences encrypted with AndroidKeyStore
 *    AES/GCM/NoPadding under `credentialsKey(accountId)` — zero duplicate credential copies,
 *    zero plaintext storage, and zero token drift window with `jmapClient.adoptStoredTokens()`.
 * 2. Deduplication (`push:notifiedIds:v1:<accountId>` and `push:lastNotifiedEmailId:v2:<accountId>`)
 *    and settings (`webmail:settings:v1`, `push:optedOut:v1:<accountId>`) are read from and
 *    written to AsyncStorage's `RKStorage` SQLite database (`catalystLocalStorage`).
 *
 * This completely avoids the background freeze on Samsung devices (One UI)
 * and aggressive battery optimizers where Choreographer frame callbacks and
 * JavaScript timers are suspended in the background (#94).
 */
object BulwarkNativePushFetcher {
    private const val TAG = "BulwarkNativePush"
    const val PREFS_NAME = "bulwark_native_push_accounts"
    const val NOTIFIED_IDS_LIMIT = 200
    private const val TOKEN_REFRESH_LEEWAY_MS = 60_000L

    // Expo SecureStore constants (must match expo.modules.securestore.SecureStoreModule & AESEncryptor)
    private const val SECURE_STORE_PREFS_NAME = "SecureStore"
    private const val ANDROID_KEYSTORE_PROVIDER = "AndroidKeyStore"
    private const val AES_CIPHER = "AES/GCM/NoPadding"
    private const val DEFAULT_KEYSTORE_ALIAS = "key_v1"
    private const val UNAUTHENTICATED_KEYSTORE_SUFFIX = "keystoreUnauthenticated"
    private const val MIN_GCM_TAG_LENGTH_BITS = 96

    // AsyncStorage key constants (must match src/lib/push-notifications.ts & src/lib/push-background-task.ts)
    const val SETTINGS_STORAGE_KEY = "webmail:settings:v1"
    private const val NOTIFIED_IDS_PREFIX = "push:notifiedIds:v1:"
    private const val LAST_NOTIFIED_EMAIL_ID_PREFIX = "push:lastNotifiedEmailId:v2:"
    private const val OPTED_OUT_PREFIX = "push:optedOut:v1:"
    private const val CREDENTIALS_PREFIX = "jmap_credentials__"
    private const val SUBSCRIPTION_ID_PREFIX = "push:subscriptionId:v2:"
    private const val SUBSCRIPTION_EXPIRES_PREFIX = "push:subscriptionExpires:v1:"
    /** BACKGROUND_EXTEND_BELOW_MS in src/lib/push-notifications.ts. */
    private const val EXTEND_SUBSCRIPTION_BELOW_MS = 6L * 24 * 60 * 60 * 1000

    private val secureStoreLock = Any()
    private val refreshBackoff = RefreshBackoff()

    /**
     * How long a push may spend on the network here. Android gives the FCM
     * service little time, and when the native lookup fails the JS task still
     * has to start: a refresh, the lookup and a 401 retry at 10 s each could
     * outlast the process, leaving no notification and no fallback.
     */
    const val PUSH_BUDGET_MS = 8_000L
    /** A notification action's budget; the receiver gives up after 20 s. */
    private const val ACTION_BUDGET_MS = 15_000L
    /** Sender icons are fetched only with this much of the budget left (3 s connect + 3 s read). */
    const val FAVICON_MIN_LEFT_MS = 6_000L
    const val BODY_MIN_LEFT_MS = 2_000L

    // The cookie store of the app's own requests, set up as React Native's
    // networking module does: an authenticating proxy in front of the server
    // may require the cookie it set on them.
    private val httpClient = OkHttpClient.Builder()
        .connectTimeout(10, TimeUnit.SECONDS)
        .readTimeout(10, TimeUnit.SECONDS)
        .cookieJar(ReactCookieJarContainer().apply { setCookieJar(JavaNetCookieJar(ForwardingCookieHandler())) })
        .build()

    // The refresh token goes in the body: a redirect must not carry it to
    // another host (the app's refresh refuses foreign redirects too).
    private val tokenClient = httpClient.newBuilder()
        .followRedirects(false)
        .followSslRedirects(false)
        .build()

    /** The JMAP and the token client for a client certificate, kept while it stays picked. */
    @Volatile private var certClients: Triple<ClientCertificate, OkHttpClient, OkHttpClient>? = null

    /**
     * The JMAP and the token client, presenting the client certificate the
     * user picked to the server it was picked for (#3). Without it a server
     * behind a proxy that asks for one refuses the handshake, and every push
     * and action fell back to the JS task.
     */
    private fun clientsFor(context: Context): Pair<OkHttpClient, OkHttpClient> =
        clientsFor(BulwarkClientCertModule.storedCertificate(context)) { certificate ->
            BulwarkClientCertModule.sslFor(context, certificate)
        }

    internal fun clientsFor(
        certificate: ClientCertificate?,
        ssl: (ClientCertificate) -> Pair<SSLSocketFactory, X509TrustManager>,
    ): Pair<OkHttpClient, OkHttpClient> {
        if (certificate == null) return httpClient to tokenClient
        certClients?.let { if (it.first == certificate) return it.second to it.third }
        val (factory, trust) = try {
            ssl(certificate)
        } catch (_: Exception) {
            // Without it the handshake fails and the JS task takes over, as before.
            return httpClient to tokenClient
        }
        val clients = Triple(
            certificate,
            certificateClient(httpClient, factory, trust),
            certificateClient(tokenClient, factory, trust),
        )
        certClients = clients
        return clients.second to clients.third
    }

    // HTTP/1.1 only: OkHttp sends requests for a second host over an HTTP/2
    // connection made for the first when the server's certificate covers both,
    // and the client certificate would apply to both.
    private fun certificateClient(base: OkHttpClient, factory: SSLSocketFactory, trust: X509TrustManager): OkHttpClient =
        base.newBuilder().sslSocketFactory(factory, trust).protocols(listOf(Protocol.HTTP_1_1)).build()

    /** Runs [request], giving up at [deadlineMs]. */
    internal inline fun <T> executeBefore(
        client: OkHttpClient,
        request: Request,
        deadlineMs: Long,
        block: (Response) -> T,
    ): T {
        val left = deadlineMs - System.currentTimeMillis()
        if (left <= 0) throw IOException("No time left for ${request.url.host}")
        val call = client.newCall(request)
        call.timeout().timeout(left, TimeUnit.MILLISECONDS)
        return call.execute().use(block)
    }

    private val JSON_MEDIA_TYPE = "application/json; charset=utf-8".toMediaType()

    data class PushedEmail(
        val id: String,
        val threadId: String,
        val senderName: String,
        val senderEmail: String,
        val subject: String,
        val preview: String,
        val receivedAtEpochMs: Long,
        /** The sign-in code in the subject or preview of fresh mail (VerificationCode). */
        val verificationCode: String? = null,
        val mailboxIds: List<String> = emptyList(),
    )

    data class StoredCredentials(
        val rawJson: JSONObject,
        val serverUrl: String,
        val username: String,
        val password: String?,
        val accessToken: String?,
        val refreshToken: String?,
        val expiresAt: Long,
        val tokenEndpoint: String?,
        val clientId: String?,
    )

    data class FreshTokens(
        val accessToken: String,
        val refreshToken: String?,
        val expiresIn: Double,
    )

    data class LocalizedStrings(
        val newEmail: String,
        val noSubject: String,
        val markRead: String,
        val delete: String,
        val reply: String,
        val archive: String,
        /** "Copy code {code}". */
        val copyCode: String,
        val codeCopied: String,
    )

    /** A folder as Archive needs it. */
    data class ArchiveMailbox(
        val id: String,
        val name: String,
        val role: String?,
        val parentId: String?,
        val mayAddItems: Boolean? = null,
    )

    /** Where Archive files a message: an id or a creation reference, and the folders to make. */
    data class ArchivePlan(
        val destination: String,
        val create: Map<String, ArchiveFolder>,
    )

    data class ArchiveFolder(val name: String, val parentId: String?, val role: String? = null)

    sealed class JmapFetchResult {
        data class Success(val emails: List<PushedEmail>, val hasTrash: Boolean) : JmapFetchResult()
        data class Failure(val reason: String) : JmapFetchResult()
    }

    /**
     * Non-sensitive routing metadata per JMAP account ID:
     * `{ credentialsKey, accountId, apiUrl, label, strings }`.
     * Passwords and OAuth tokens are never stored here; they remain solely in Expo SecureStore.
     */
    fun getPrefs(context: Context): SharedPreferences =
        context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)

    /**
     * Removes shared push metadata by either `jmapAccountId` (map key) or `localAccountId`
     * (`accountId` field inside the JSON value).
     */
    fun removePushAccount(context: Context, idOrAccountId: String) {
        if (idOrAccountId.isBlank()) return
        val prefs = getPrefs(context)
        val editor = prefs.edit()
        editor.remove(idOrAccountId)
        for ((key, value) in prefs.all) {
            val raw = value as? String ?: continue
            val matchesAccount = try {
                JSONObject(raw).optString("accountId") == idOrAccountId
            } catch (_: Exception) {
                false
            }
            if (matchesAccount) editor.remove(key)
        }
        editor.apply()
    }

    // ─── Pure key & data helpers (JVM-unit-testable) ────────────────────────

    fun credentialsKeyFor(accountId: String): String =
        CREDENTIALS_PREFIX + accountId.replace(Regex("[^a-zA-Z0-9._-]"), "_")

    fun notifiedIdsKeyFor(accountId: String): String =
        NOTIFIED_IDS_PREFIX + accountId

    fun lastNotifiedKeyFor(accountId: String): String =
        LAST_NOTIFIED_EMAIL_ID_PREFIX + accountId

    fun optedOutKeyFor(accountId: String): String =
        OPTED_OUT_PREFIX + accountId

    fun mailNotificationTag(localAccountId: String, jmapAccountId: String, emailId: String): String =
        "mail:${localAccountId.length}:$localAccountId:$jmapAccountId:$emailId"

    fun parseNotifiedIds(notifiedIdsJson: String?, legacyLastNotifiedId: String?): List<String> {
        if (!notifiedIdsJson.isNullOrBlank()) {
            try {
                val arr = JSONArray(notifiedIdsJson)
                val out = mutableListOf<String>()
                for (i in 0 until arr.length()) {
                    val id = arr.optString(i)
                    if (id.isNotBlank()) out.add(id)
                }
                return out
            } catch (_: Exception) {
                // Fall through to legacy key
            }
        }
        return if (!legacyLastNotifiedId.isNullOrBlank()) listOf(legacyLastNotifiedId) else emptyList()
    }

    fun mergeNotifiedIds(
        current: List<String>,
        newIds: List<String>,
        limit: Int = NOTIFIED_IDS_LIMIT,
    ): List<String> {
        if (newIds.isEmpty()) return current.take(limit)
        val newSet = newIds.toSet()
        return (newIds + current.filter { !newSet.contains(it) }).take(limit)
    }

    fun extractEmailIds(data: Map<String, String>): List<String> {
        val out = mutableListOf<String>()
        val rawEmailIdsStr = data["emailIds"]
        if (!rawEmailIdsStr.isNullOrBlank()) {
            try {
                val arr = JSONArray(rawEmailIdsStr)
                for (i in 0 until arr.length()) {
                    val id = arr.optString(i)
                    if (id.isNotBlank()) out.add(id)
                }
            } catch (_: Exception) {}
        }
        if (out.isEmpty()) {
            val single = data["emailId"]
            if (!single.isNullOrBlank()) out.add(single)
        }
        return out
    }

    fun isEmailNotificationsEnabledInSettings(settingsJson: String?): Boolean {
        if (settingsJson.isNullOrBlank()) return true
        return try {
            val obj = JSONObject(settingsJson)
            if (obj.has("emailNotificationsEnabled") && !obj.isNull("emailNotificationsEnabled")) {
                obj.optBoolean("emailNotificationsEnabled", true)
            } else {
                true
            }
        } catch (_: Exception) {
            true
        }
    }

    fun isSenderFaviconsEnabledInSettings(settingsJson: String?): Boolean {
        if (settingsJson.isNullOrBlank()) return false
        return try {
            JSONObject(settingsJson).optBoolean("senderFavicons", false)
        } catch (_: Exception) {
            false
        }
    }

    /** The Archive setting's folder layout: "single", "year" or "month". */
    fun archiveModeInSettings(settingsJson: String?): String {
        if (settingsJson.isNullOrBlank()) return "single"
        return try {
            when (val mode = JSONObject(settingsJson).optString("archiveMode")) {
                "year", "month" -> mode
                else -> "single"
            }
        } catch (_: Exception) {
            "single"
        }
    }

    /** "Show verification codes" (on unless turned off), which also gates Copy code. */
    fun isShowVerificationCodesInSettings(settingsJson: String?): Boolean {
        if (settingsJson.isNullOrBlank()) return true
        return try {
            JSONObject(settingsJson).optBoolean("showVerificationCodes", true)
        } catch (_: Exception) {
            true
        }
    }

    private val HH_MM = Regex("^([01]\\d|2[0-3]):([0-5]\\d)\\z")

    private fun parseMinutes(hhmm: String): Int? {
        val m = HH_MM.matchEntire(hhmm.trim()) ?: return null
        return m.groupValues[1].toInt() * 60 + m.groupValues[2].toInt()
    }

    /** True when Do Not Disturb is on or [now] falls inside the device's quiet hours window. */
    fun isQuietNow(settingsJson: String?, now: ZonedDateTime = ZonedDateTime.now()): Boolean {
        if (settingsJson.isNullOrBlank()) return false
        return try {
            val obj = JSONObject(settingsJson)
            if (obj.optBoolean("doNotDisturb", false)) return true
            if (!obj.optBoolean("quietHoursEnabled", false)) return false
            val start = parseMinutes(obj.optString("quietHoursStart", "22:00")) ?: return false
            val end = parseMinutes(obj.optString("quietHoursEnd", "07:00")) ?: return false
            if (start == end) return false
            val current = now.hour * 60 + now.minute
            if (start < end) current in start until end else current >= start || current < end
        } catch (_: Exception) {
            false
        }
    }

    /**
     * Matches src/lib/notification-mutes.ts: an email is muted when every one of its
     * mailboxes is muted (per-folder override wins over the account flag), or when
     * it has no mailboxes and its account is muted.
     */
    fun isEmailMutedInSettings(settingsJson: String?, jmapAccountId: String, mailboxIds: List<String>): Boolean {
        if (settingsJson.isNullOrBlank()) return false
        return try {
            val mutes = JSONObject(settingsJson).optJSONObject("notificationMutes") ?: return false
            val accounts = mutes.optJSONArray("accounts")
            var accountMuted = false
            if (accounts != null) {
                for (i in 0 until accounts.length()) {
                    if (accounts.optString(i) == jmapAccountId) {
                        accountMuted = true
                        break
                    }
                }
            }
            val mailboxes = mutes.optJSONObject("mailboxes")
            if (mailboxIds.isEmpty()) return accountMuted
            mailboxIds.all { mbId ->
                val key = "$jmapAccountId/$mbId"
                if (mailboxes != null && mailboxes.has(key) && !mailboxes.isNull(key)) {
                    mailboxes.optBoolean(key, accountMuted)
                } else {
                    accountMuted
                }
            }
        } catch (_: Exception) {
            false
        }
    }

    /** Bounded Email/get body fetch for fresh messages whose subject and preview had no code. */
    fun buildJmapBodyFetchRequest(jmapAccountId: String, emailIds: List<String>): JSONObject {
        val idsJson = JSONArray().apply { emailIds.take(PushedBody.BATCH).forEach { put(it) } }
        val props = JSONArray(PushedBody.PROPERTIES)
        val args = JSONObject().apply {
            put("accountId", jmapAccountId)
            put("ids", idsJson)
            put("properties", props)
            put("fetchTextBodyValues", true)
            put("fetchHTMLBodyValues", true)
            put("maxBodyValueBytes", PushedBody.VALUE_BYTES)
        }
        return JSONObject().apply {
            put("using", JSONArray().apply {
                put("urn:ietf:params:jmap:core")
                put("urn:ietf:params:jmap:mail")
            })
            put("methodCalls", JSONArray().apply {
                put(JSONArray().apply {
                    put("Email/get")
                    put(args)
                    put("b0")
                })
            })
        }
    }

    /** Extracts plain text per email ID from a [buildJmapBodyFetchRequest] response. */
    fun parseJmapBodyTexts(responseBody: String): Map<String, String> = try {
        val root = JSONObject(responseBody)
        val responses = root.optJSONArray("methodResponses") ?: return emptyMap()
        val out = mutableMapOf<String, String>()
        for (i in 0 until responses.length()) {
            val resp = responses.optJSONArray(i) ?: continue
            if (resp.optString(0) != "Email/get" || resp.optString(2) != "b0") continue
            val list = resp.optJSONObject(1)?.optJSONArray("list") ?: continue
            for (j in 0 until list.length()) {
                val item = list.optJSONObject(j) ?: continue
                val id = item.optString("id")
                if (id.isBlank()) continue
                val text = VerificationCode.extractBodyText(item)
                if (text.isNotBlank()) out[id] = text
            }
        }
        out
    } catch (_: Exception) {
        emptyMap()
    }

    /**
     * Whether the organisation lets the account archive, as the app shared
     * it (shareAccountWithExtension in push-notifications.ts); on when the
     * entry predates it.
     */
    fun isArchiveEnabledForAccount(account: JSONObject): Boolean = account.optBoolean("archiveEnabled", true)

    /**
     * Where a notification's Archive files the message, as the app's own
     * Archive does (archiveEmails in src/api/email.ts) and the webmail's
     * push action route (archiveDestination): the Archive folder, else one is
     * made with the archive role; in "year" or "month" mode the year and
     * month folders in it, by the date the message came in where the user is.
     */
    fun planArchive(mailboxes: List<ArchiveMailbox>, mode: String, receivedAtEpochMs: Long, zone: ZoneId): ArchivePlan {
        val create = linkedMapOf<String, ArchiveFolder>()
        val archive = mailboxes.firstOrNull { it.role == "archive" }
            ?: mailboxes.firstOrNull { it.name.lowercase() == "archive" }
        var destination = archive?.id ?: "#archive"
        if (archive == null) create["archive"] = ArchiveFolder("Archive", null, "archive")
        fun descend(name: String, cid: String) {
            val existing = if (destination.startsWith("#")) null
            else mailboxes.firstOrNull { it.parentId == destination && it.name == name }
            if (existing != null) {
                destination = existing.id
                return
            }
            create[cid] = ArchiveFolder(name, destination)
            destination = "#$cid"
        }
        if (mode == "year" || mode == "month") {
            val at = Instant.ofEpochMilli(if (receivedAtEpochMs > 0L) receivedAtEpochMs else System.currentTimeMillis()).atZone(zone)
            descend(at.year.toString(), "year")
            if (mode == "month") descend(at.monthValue.toString().padStart(2, '0'), "month")
        }
        return ArchivePlan(destination, create)
    }

    fun isDeleteMarksReadInSettings(settingsJson: String?): Boolean {
        if (settingsJson.isNullOrBlank()) return false
        return try {
            JSONObject(settingsJson).optString("deleteAction") == "trash-and-read"
        } catch (_: Exception) {
            false
        }
    }

    /**
     * Whether a push's `accountLabel` fits the shared account entry.
     * Mirrors `NotificationService.swift` and `accountMatchesPushLabel` in `push-notifications.ts`.
     */
    fun pushLabelMatchesAccount(pushLabel: String?, accountLabel: String?, localAccountId: String): Boolean {
        if (pushLabel.isNullOrBlank()) return true
        val wanted = pushLabel.trim().lowercase()
        if (!accountLabel.isNullOrBlank()) {
            return accountLabel.trim().lowercase() == wanted
        }
        return localAccountId.trim().lowercase().startsWith("$wanted@")
    }

    // ─── Text Sanitization (mirrors src/lib/single-line.ts & src/lib/preview-text.ts) ──

    private val WHITESPACE_RUN_RE = Regex("\\s+")
    private val LEADING_INVISIBLE_RE = Regex("^[\\s\\p{Cf}\\p{Mn}]+")
    private val ONLY_PUNCTUATION_RE = Regex("^[.\u2026\\s]+$")
    private val DECLARATIONS_RE = Regex("^\\s*(?:[-\\w]+\\s*:|[.#@a-z*][^{}]*\\{)", RegexOption.IGNORE_CASE)
    private val AT_RULE_RE = Regex("^@(?:media|font-face|import|supports|keyframes|charset|page)\\b")
    private val SELECTOR_RE = Regex("^[.#]?[a-z*](?:[\\w\\-.#,>~+*\\s\\[\\]=\"']|:(?!\\s))*\\{", RegexOption.IGNORE_CASE)
    private val IMPORT_OR_CHARSET_RE = Regex("^@(?:import|charset)\\b")
    private val EMPHASIS_RE = Regex("(^|[\\s(\\[{\"'])(\\*\\*|__|\\*|_)([^\\s*_]|[^\\s*_].*?[^\\s])\\2(?=$|[\\s)\\]}\"']|[.,;:!?](?!\\w))")

    fun singleLine(text: String?): String {
        if (text.isNullOrEmpty()) return ""
        return WHITESPACE_RUN_RE.replace(text) { m ->
            if (m.value == "\u00A0") "\u00A0" else " "
        }.trim()
    }

    fun stripInvisibleLeading(text: String): String {
        val stripped = LEADING_INVISIBLE_RE.replaceFirst(text, "")
        return if (ONLY_PUNCTUATION_RE.matches(stripped)) "" else stripped
    }

    fun stripLeadingCss(text: String): String {
        var rest = text.trimStart()
        var guard = 0
        while (guard < 100 && (AT_RULE_RE.containsMatchIn(rest) || SELECTOR_RE.containsMatchIn(rest))) {
            guard++
            val brace = rest.indexOf('{')
            val semicolon = rest.indexOf(';')
            if (semicolon >= 0 && (brace < 0 || semicolon < brace) && IMPORT_OR_CHARSET_RE.containsMatchIn(rest)) {
                rest = rest.substring(semicolon + 1).trimStart()
                continue
            }
            if (brace < 0) return rest
            var depth = 0
            var end = -1
            for (i in brace until rest.length) {
                when (rest[i]) {
                    '{' -> depth++
                    '}' -> {
                        depth--
                        if (depth == 0) {
                            end = i
                            break
                        }
                    }
                }
            }
            if (end < 0) {
                return if (rest.startsWith("@") || DECLARATIONS_RE.containsMatchIn(rest.substring(brace + 1))) "" else rest
            }
            if (!rest.startsWith("@") && !DECLARATIONS_RE.containsMatchIn(rest.substring(brace + 1, end))) {
                return rest
            }
            rest = rest.substring(end + 1).trimStart()
        }
        return rest
    }

    fun stripEmphasisMarkers(text: String): String =
        EMPHASIS_RE.replace(text, "$1$3")

    fun cleanPreview(text: String?): String =
        stripEmphasisMarkers(stripInvisibleLeading(stripLeadingCss(stripInvisibleLeading(text ?: ""))))

    // ─── Avatar Initials, Color & Favicon (mirrors src/lib/avatar-utils.ts) ──

    private val LEADING_NON_ALNUM_RE = Regex("^[^\\p{L}\\p{N}]+")

    fun getEmailInitials(name: String?, email: String?): String {
        val cleanName = name?.trim().orEmpty()
        if (cleanName.isNotEmpty()) {
            val parts = cleanName
                .split(Regex("\\s+"))
                .map { LEADING_NON_ALNUM_RE.replaceFirst(it, "") }
                .filter { it.isNotEmpty() }
            if (parts.size >= 2) {
                return "${parts.first().first()}${parts.last().first()}".uppercase()
            }
            if (parts.size == 1) {
                return parts.first().take(2).uppercase()
            }
            return cleanName.take(2).uppercase()
        }
        val cleanEmail = email?.trim().orEmpty()
        if (cleanEmail.isNotEmpty()) {
            return cleanEmail.first().uppercaseChar().toString()
        }
        return "?"
    }

    private val ACCOUNT_AVATAR_PALETTE = listOf(
        "#2563eb", "#7c3aed", "#db2777", "#dc2626", "#ea580c", "#d97706",
        "#65a30d", "#16a34a", "#0d9488", "#0891b2", "#6366f1", "#9333ea",
    )

    private fun isAddress(value: String): Boolean {
        val v = value.trim()
        return v.contains('@') && v.none { it.isWhitespace() }
    }

    /** Matches `src/lib/avatar-utils.ts` `generateEmailAvatarColor` byte-for-byte. */
    fun generateEmailAvatarColorHex(name: String?, email: String?): String {
        val trimmedEmail = email?.trim().orEmpty()
        val trimmedName = name?.trim().orEmpty()
        val key = when {
            trimmedEmail.isNotEmpty() -> trimmedEmail.lowercase()
            trimmedName.isNotEmpty() && isAddress(trimmedName) -> trimmedName.lowercase()
            trimmedName.isNotEmpty() -> trimmedName
            else -> ""
        }
        var hash = 0
        for (i in 0 until key.length) {
            hash = ((hash shl 5) - hash) + key[i].code
        }
        val index = (abs(hash.toLong()) % ACCOUNT_AVATAR_PALETTE.size).toInt()
        return ACCOUNT_AVATAR_PALETTE[index]
    }

    private val MULTI_PART_TLDS = setOf(
        "co.uk", "org.uk", "me.uk", "ac.uk", "gov.uk", "net.uk",
        "co.jp", "or.jp", "ne.jp", "ac.jp", "go.jp",
        "co.kr", "or.kr", "go.kr", "ac.kr",
        "co.in", "net.in", "org.in", "ac.in", "gov.in",
        "co.nz", "org.nz", "net.nz", "govt.nz", "ac.nz",
        "co.za", "org.za", "net.za", "gov.za", "ac.za",
        "com.au", "net.au", "org.au", "edu.au", "gov.au",
        "com.br", "net.br", "org.br", "edu.br", "gov.br",
        "com.cn", "net.cn", "org.cn", "gov.cn", "edu.cn",
        "com.mx", "net.mx", "org.mx", "gob.mx", "edu.mx",
        "com.ar", "net.ar", "org.ar", "gob.ar", "edu.ar",
        "com.tw", "net.tw", "org.tw", "edu.tw", "gov.tw",
        "com.hk", "net.hk", "org.hk", "edu.hk", "gov.hk",
        "com.sg", "net.sg", "org.sg", "edu.sg", "gov.sg",
        "com.my", "net.my", "org.my", "edu.my", "gov.my",
        "com.ph", "net.ph", "org.ph", "edu.ph", "gov.ph",
        "com.pk", "net.pk", "org.pk", "edu.pk", "gov.pk",
        "com.ng", "net.ng", "org.ng", "edu.ng", "gov.ng",
        "co.il", "org.il", "net.il", "ac.il", "gov.il",
        "co.th", "or.th", "ac.th", "go.th", "in.th",
        "co.id", "or.id", "ac.id", "go.id", "web.id",
        "com.tr", "net.tr", "org.tr", "edu.tr", "gov.tr",
        "com.ua", "net.ua", "org.ua", "edu.ua", "gov.ua",
        "com.eg", "net.eg", "org.eg", "edu.eg", "gov.eg",
        "com.sa", "net.sa", "org.sa", "edu.sa", "gov.sa",
        "co.ke", "or.ke", "ac.ke", "go.ke", "ne.ke",
    )

    private val PERSONAL_DOMAINS = setOf(
        "gmail.com", "googlemail.com", "outlook.com", "hotmail.com", "live.com",
        "msn.com", "yahoo.com", "yahoo.fr", "yahoo.co.uk", "yahoo.co.jp",
        "aol.com", "icloud.com", "me.com", "mac.com", "mail.com",
        "proton.me", "protonmail.com", "pm.me", "tutanota.com", "tuta.com",
        "zoho.com", "yandex.com", "yandex.ru", "gmx.com", "gmx.net",
        "fastmail.com", "hey.com", "posteo.de", "mailbox.org",
        "example.com", "example.org",
    )

    fun getRootDomain(domain: String): String {
        val parts = domain.split(".")
        if (parts.size <= 2) return domain
        val lastTwo = parts.takeLast(2).joinToString(".")
        if (MULTI_PART_TLDS.contains(lastTwo)) {
            return if (parts.size >= 3) parts.takeLast(3).joinToString(".") else domain
        }
        return lastTwo
    }

    fun getFaviconDomain(email: String?): String? {
        if (email.isNullOrBlank()) return null
        val at = email.indexOf('@')
        if (at < 0) return null
        val domain = email.substring(at + 1).trim().lowercase()
        if (domain.isEmpty()) return null
        val root = getRootDomain(domain)
        return if (PERSONAL_DOMAINS.contains(root)) null else root
    }

    fun getFaviconUrl(domain: String): String {
        val encoded = URLEncoder.encode(domain, StandardCharsets.UTF_8.name())
        return "https://icons.duckduckgo.com/ip3/$encoded.ico"
    }

    // ─── JMAP Request & Response Parsing (JVM-unit-testable) ────────────────

    fun buildJmapEmailAndMailboxGetBody(jmapAccountId: String, emailIds: List<String>): JSONObject {
        val idsJson = JSONArray()
        emailIds.take(5).forEach { idsJson.put(it) }

        val emailProps = JSONArray().apply {
            put("id")
            put("threadId")
            put("from")
            put("subject")
            put("preview")
            put("keywords")
            put("receivedAt")
            put("mailboxIds")
        }
        val emailGetArgs = JSONObject().apply {
            put("accountId", jmapAccountId)
            put("ids", idsJson)
            put("properties", emailProps)
        }

        val mailboxProps = JSONArray().apply {
            put("id")
            put("role")
        }
        val mailboxGetArgs = JSONObject().apply {
            put("accountId", jmapAccountId)
            put("properties", mailboxProps)
        }

        val methodCalls = JSONArray().apply {
            put(JSONArray().apply {
                put("Email/get")
                put(emailGetArgs)
                put("0")
            })
            put(JSONArray().apply {
                put("Mailbox/get")
                put(mailboxGetArgs)
                put("1")
            })
        }

        return JSONObject().apply {
            put("using", JSONArray().apply {
                put("urn:ietf:params:jmap:core")
                put("urn:ietf:params:jmap:mail")
            })
            put("methodCalls", methodCalls)
        }
    }

    /**
     * Parses a JMAP response containing `Email/get` (callId "0") and `Mailbox/get` (callId "1").
     * - Returns [JmapFetchResult.Failure] if the JSON is malformed, `methodResponses` is missing,
     *   or `Email/get` returned a JMAP method error or no `list` (so the caller falls back to JS).
     * - Returns [JmapFetchResult.Success] with the filtered, oldest-first-sorted notifiable emails
     *   and `hasTrash` flag when `Email/get` succeeded (even if all emails were already `$seen` or `$junk`).
     */
    fun parseJmapGetResponse(
        responseBody: String,
        alreadyNotified: Set<String>,
        nowMs: Long = System.currentTimeMillis(),
    ): JmapFetchResult {
        return try {
            val root = JSONObject(responseBody)
            val methodResponses = root.optJSONArray("methodResponses")
                ?: return JmapFetchResult.Failure("Missing methodResponses")

            var emailList: JSONArray? = null
            var hasTrash = false

            for (i in 0 until methodResponses.length()) {
                val resp = methodResponses.optJSONArray(i) ?: continue
                val name = resp.optString(0)
                val body = resp.optJSONObject(1)
                val callId = resp.optString(2)

                if (callId == "0") {
                    if (name != "Email/get" || body == null) {
                        val errType = body?.optString("type", name) ?: name
                        return JmapFetchResult.Failure("Email/get failed: $errType")
                    }
                    emailList = body.optJSONArray("list")
                        ?: return JmapFetchResult.Failure("Email/get missing list")
                } else if (callId == "1" && name == "Mailbox/get" && body != null) {
                    val mbList = body.optJSONArray("list")
                    if (mbList != null) {
                        for (j in 0 until mbList.length()) {
                            val mb = mbList.optJSONObject(j) ?: continue
                            if (mb.optString("role") == "trash") {
                                hasTrash = true
                                break
                            }
                        }
                    }
                }
            }

            val list = emailList ?: return JmapFetchResult.Failure("No Email/get response for callId 0")
            val candidates = mutableListOf<PushedEmail>()

            for (j in 0 until list.length()) {
                val email = list.optJSONObject(j) ?: continue
                val id = email.optString("id")
                if (id.isBlank() || alreadyNotified.contains(id)) continue

                val keywords = email.optJSONObject("keywords")
                if (keywords?.optBoolean("\$seen", false) == true ||
                    keywords?.optBoolean("\$junk", false) == true ||
                    keywords?.optBoolean("\$draft", false) == true
                ) {
                    continue
                }

                val threadId = email.optString("threadId", id).ifBlank { id }
                val rawSubject = if (email.isNull("subject")) "" else email.optString("subject", "")
                val rawPreview = if (email.isNull("preview")) "" else email.optString("preview", "")
                val receivedAtStr = if (email.isNull("receivedAt")) "" else email.optString("receivedAt", "")
                val receivedAtEpochMs = parseIsoTimestampMs(receivedAtStr)

                val fromArr = email.optJSONArray("from")
                val fromObj = fromArr?.optJSONObject(0)
                val senderName = if (fromObj == null || fromObj.isNull("name")) "" else fromObj.optString("name", "").trim()
                val senderEmail = if (fromObj == null || fromObj.isNull("email")) "" else fromObj.optString("email", "").trim()
                val mailboxIds = email.optJSONObject("mailboxIds")?.keys()?.asSequence()?.toList().orEmpty()

                candidates.add(
                    PushedEmail(
                        id = id,
                        threadId = threadId,
                        senderName = senderName,
                        senderEmail = senderEmail,
                        subject = singleLine(rawSubject),
                        preview = singleLine(cleanPreview(rawPreview)),
                        receivedAtEpochMs = receivedAtEpochMs,
                        verificationCode = VerificationCode.forNotification(rawSubject, rawPreview, receivedAtEpochMs, nowMs),
                        mailboxIds = mailboxIds,
                    )
                )
            }

            // Oldest first so the newest ends up on top of the notification tray
            // (matching push-background-task.ts lines 633-635).
            val ordered = candidates.sortedBy { it.receivedAtEpochMs }
            JmapFetchResult.Success(emails = ordered, hasTrash = hasTrash)
        } catch (e: Exception) {
            JmapFetchResult.Failure("Invalid JMAP JSON: ${e.message}")
        }
    }

    private fun parseIsoTimestampMs(iso: String): Long {
        if (iso.isBlank()) return 0L
        return try {
            Instant.parse(iso).toEpochMilli()
        } catch (_: Exception) {
            0L
        }
    }

    fun parseStoredCredentialsJson(rawJsonStr: String): StoredCredentials? {
        return try {
            val obj = JSONObject(rawJsonStr)
            val serverUrl = obj.optString("serverUrl").takeIf { it.isNotBlank() } ?: return null
            val username = obj.optString("username").takeIf { it.isNotBlank() } ?: return null
            val password = if (obj.isNull("password")) null else obj.optString("password").takeIf { it.isNotEmpty() }
            val accessToken = if (obj.isNull("accessToken")) null else obj.optString("accessToken").takeIf { it.isNotBlank() }
            val refreshToken = if (obj.isNull("refreshToken")) null else obj.optString("refreshToken").takeIf { it.isNotBlank() }
            val expiresAt = obj.optLong("expiresAt", 0L)
            val tokenEndpoint = if (obj.isNull("tokenEndpoint")) null else obj.optString("tokenEndpoint").takeIf { it.isNotBlank() }
            val clientId = if (obj.isNull("clientId")) null else obj.optString("clientId").takeIf { it.isNotBlank() }
            StoredCredentials(
                rawJson = obj,
                serverUrl = serverUrl,
                username = username,
                password = password,
                accessToken = accessToken,
                refreshToken = refreshToken,
                expiresAt = expiresAt,
                tokenEndpoint = tokenEndpoint,
                clientId = clientId,
            )
        } catch (_: Exception) {
            null
        }
    }

    // ─── Shared Expo SecureStore Access (AndroidKeyStore AES/GCM/NoPadding) ──

    private data class SecureStoreEntryMetadata(
        val prefKey: String,
        val keystoreAlias: String,
        val usesKeystoreSuffix: Boolean,
        val secretKeyEntry: KeyStore.SecretKeyEntry,
        val plaintext: String,
    )

    private fun readExpoSecureStoreEntry(context: Context, key: String): SecureStoreEntryMetadata? {
        val prefs = context.getSharedPreferences(SECURE_STORE_PREFS_NAME, Context.MODE_PRIVATE)
        val keychainAwareKey = "$DEFAULT_KEYSTORE_ALIAS-$key"
        val (prefKey, encryptedItemString) = when {
            prefs.contains(keychainAwareKey) -> keychainAwareKey to prefs.getString(keychainAwareKey, null)
            prefs.contains(key) -> key to prefs.getString(key, null)
            else -> return null
        }
        if (encryptedItemString.isNullOrBlank()) return null

        val encryptedItem = JSONObject(encryptedItemString)
        val scheme = encryptedItem.optString("scheme")
        if (scheme != "aes") return null
        if (encryptedItem.optBoolean("requireAuthentication", false)) return null

        val usesKeystoreSuffix = encryptedItem.optBoolean("usesKeystoreSuffix", false)
        val keystoreAliasProp = encryptedItem.optString("keystoreAlias", DEFAULT_KEYSTORE_ALIAS)
            .ifBlank { DEFAULT_KEYSTORE_ALIAS }

        val fullKeystoreAlias = if (usesKeystoreSuffix) {
            "$AES_CIPHER:$keystoreAliasProp:$UNAUTHENTICATED_KEYSTORE_SUFFIX"
        } else {
            "$AES_CIPHER:$keystoreAliasProp"
        }

        val keyStore = KeyStore.getInstance(ANDROID_KEYSTORE_PROVIDER).apply { load(null) }
        if (!keyStore.containsAlias(fullKeystoreAlias)) return null
        val secretKeyEntry = keyStore.getEntry(fullKeystoreAlias, null) as? KeyStore.SecretKeyEntry
            ?: return null

        val ctBase64 = encryptedItem.optString("ct").takeIf { it.isNotBlank() } ?: return null
        val ivBase64 = encryptedItem.optString("iv").takeIf { it.isNotBlank() } ?: return null
        val tlen = encryptedItem.optInt("tlen", 128)
        if (tlen < MIN_GCM_TAG_LENGTH_BITS) return null

        val ciphertextBytes = Base64.getMimeDecoder().decode(ctBase64)
        val ivBytes = Base64.getMimeDecoder().decode(ivBase64)
        val cipher = Cipher.getInstance(AES_CIPHER)
        cipher.init(Cipher.DECRYPT_MODE, secretKeyEntry.secretKey, GCMParameterSpec(tlen, ivBytes))
        val plaintext = String(cipher.doFinal(ciphertextBytes), StandardCharsets.UTF_8)

        return SecureStoreEntryMetadata(
            prefKey = prefKey,
            keystoreAlias = keystoreAliasProp,
            usesKeystoreSuffix = usesKeystoreSuffix,
            secretKeyEntry = secretKeyEntry,
            plaintext = plaintext,
        )
    }

    fun readCredentialsFromSecureStore(context: Context, credentialsKey: String): StoredCredentials? {
        synchronized(secureStoreLock) {
            return try {
                val entry = readExpoSecureStoreEntry(context, credentialsKey) ?: return null
                parseStoredCredentialsJson(entry.plaintext)
            } catch (e: Exception) {
                Log.w(TAG, "Failed to read credentials from SecureStore for $credentialsKey: ${e.message}")
                null
            }
        }
    }

    /**
     * Updates OAuth tokens in-place inside Expo SecureStore's entry so both native and JS
     * share a single copy of the tokens. Re-reads the entry under `secureStoreLock` first
     * (mirroring `SharedKeychain.updateAccountTokens` on iOS) to ensure a sign-out or
     * account switch that happened while the refresh was in flight is never overwritten.
     */
    private fun updateTokensInSecureStore(
        context: Context,
        credentialsKey: String,
        expectedUsername: String,
        expectedServerUrl: String,
        fresh: FreshTokens,
        nowMs: Long,
    ): StoredCredentials? {
        synchronized(secureStoreLock) {
            return try {
                val currentEntry = readExpoSecureStoreEntry(context, credentialsKey) ?: return null
                val currentCreds = parseStoredCredentialsJson(currentEntry.plaintext) ?: return null
                if (currentCreds.username != expectedUsername || currentCreds.serverUrl != expectedServerUrl) {
                    return null
                }

                val expiresAt = nowMs + (fresh.expiresIn * 1000.0).toLong()
                val updatedJson = currentCreds.rawJson.apply {
                    put("accessToken", fresh.accessToken)
                    if (!fresh.refreshToken.isNullOrBlank()) {
                        put("refreshToken", fresh.refreshToken)
                    }
                    put("expiresAt", expiresAt)
                }
                val updatedPlaintext = updatedJson.toString()

                val cipher = Cipher.getInstance(AES_CIPHER)
                cipher.init(Cipher.ENCRYPT_MODE, currentEntry.secretKeyEntry.secretKey)
                val gcmSpec = cipher.parameters.getParameterSpec(GCMParameterSpec::class.java)
                val ciphertextBytes = cipher.doFinal(updatedPlaintext.toByteArray(StandardCharsets.UTF_8))

                val encryptedItem = JSONObject().apply {
                    put("ct", Base64.getEncoder().encodeToString(ciphertextBytes))
                    put("iv", Base64.getEncoder().encodeToString(gcmSpec.iv))
                    put("tlen", gcmSpec.tLen)
                    put("scheme", "aes")
                    put("usesKeystoreSuffix", currentEntry.usesKeystoreSuffix)
                    put("keystoreAlias", currentEntry.keystoreAlias)
                    put("requireAuthentication", false)
                }

                val prefs = context.getSharedPreferences(SECURE_STORE_PREFS_NAME, Context.MODE_PRIVATE)
                prefs.edit().putString(currentEntry.prefKey, encryptedItem.toString()).commit()

                parseStoredCredentialsJson(updatedPlaintext)
            } catch (e: Exception) {
                Log.w(TAG, "Failed to update refreshed tokens in SecureStore for $credentialsKey: ${e.message}")
                null
            }
        }
    }

    /**
     * pushSubscriptionNeedsExtension in src/lib/push-notifications.ts: the
     * recorded expiry is less than six days away, has passed or is unknown.
     */
    fun subscriptionNeedsExtension(expires: String?, nowMs: Long): Boolean {
        val at = parseIsoTimestampMs(expires.orEmpty())
        return at == 0L || at - nowMs < EXTEND_SUBSCRIPTION_BELOW_MS
    }

    /**
     * Whether the JS push task should still run for a push handled here:
     * it extends the account's push subscription (extendPushSubscription in
     * src/lib/push-background-task.ts), which servers drop about a week after
     * its last extension. The task finds the mail already notified and shows
     * nothing. pushSubscriptionDueForExtension in push-notifications.ts.
     */
    fun pushSubscriptionDueForExtension(context: Context, data: Map<String, String>): Boolean {
        return try {
            val jmapAccountId = data["accountId"]?.takeIf { it.isNotBlank() } ?: return false
            val accountRaw = getPrefs(context).getString(jmapAccountId, null) ?: return false
            val localAccountId = JSONObject(accountRaw).optString("accountId").takeIf { it.isNotBlank() }
                ?: return false
            if (!readAsyncStorageItem(context, optedOutKeyFor(localAccountId)).isNullOrBlank()) return false
            if (readAsyncStorageItem(context, SUBSCRIPTION_ID_PREFIX + localAccountId).isNullOrBlank()) return false
            subscriptionNeedsExtension(
                readAsyncStorageItem(context, SUBSCRIPTION_EXPIRES_PREFIX + localAccountId),
                System.currentTimeMillis(),
            )
        } catch (e: Exception) {
            Log.w(TAG, "Could not tell whether the push subscription is due: ${e.message}")
            false
        }
    }

    // ─── Shared AsyncStorage (`RKStorage`) Access ───────────────────────────

    private fun readAsyncStorageItem(context: Context, key: String): String? {
        return try {
            val supplier = ReactDatabaseSupplier.getInstance(context)
            synchronized(supplier) {
                val db = supplier.get()
                AsyncLocalStorageUtil.getItemImpl(db, key)
            }
        } catch (e: Exception) {
            Log.w(TAG, "Failed to read AsyncStorage key $key: ${e.message}")
            null
        }
    }

    private fun writeAsyncStorageItems(context: Context, pairs: List<Pair<String, String>>) {
        if (pairs.isEmpty()) return
        try {
            val supplier = ReactDatabaseSupplier.getInstance(context)
            synchronized(supplier) {
                val db = supplier.get()
                db.beginTransaction()
                try {
                    for ((key, value) in pairs) {
                        val cv = ContentValues().apply {
                            put("key", key)
                            put("value", value)
                        }
                        db.insertWithOnConflict(
                            "catalystLocalStorage",
                            null,
                            cv,
                            SQLiteDatabase.CONFLICT_REPLACE,
                        )
                    }
                    db.setTransactionSuccessful()
                } finally {
                    db.endTransaction()
                }
            }
        } catch (e: Exception) {
            Log.w(TAG, "Failed to write AsyncStorage keys: ${e.message}")
        }
    }

    private fun savePushedBodies(
        context: Context,
        responseBody: String,
        credentialsKey: String,
        jmapAccountId: String,
        localAccountId: String,
        mark: Int,
    ): Set<String> {
        val items = PushedBody.items(responseBody, credentialsKey, jmapAccountId)
        postOnce(context, localAccountId, emptyList(), mark) { writeAsyncStorageItems(context, items.values.toList()) }
        return items.keys
    }

    private fun readNotifiedIds(context: Context, localAccountId: String): List<String> {
        val rawRing = readAsyncStorageItem(context, notifiedIdsKeyFor(localAccountId))
        val legacySingle = if (rawRing.isNullOrBlank()) {
            readAsyncStorageItem(context, lastNotifiedKeyFor(localAccountId))
        } else {
            null
        }
        return parseNotifiedIds(rawRing, legacySingle)
    }

    private fun removeAsyncStorageItems(context: Context, keys: List<String>) {
        try {
            val supplier = ReactDatabaseSupplier.getInstance(context)
            synchronized(supplier) {
                val db = supplier.get()
                db.beginTransaction()
                try {
                    for (key in keys) db.delete("catalystLocalStorage", "key = ?", arrayOf(key))
                    db.setTransactionSuccessful()
                } finally {
                    db.endTransaction()
                }
            }
        } catch (e: Exception) {
            Log.w(TAG, "Failed to remove AsyncStorage keys: ${e.message}")
        }
    }

    private fun notifiedIdsStore(context: Context) = object : NotifiedIdsStore {
        override fun read(accountId: String) = readNotifiedIds(context, accountId)

        override fun write(accountId: String, ring: List<String>) {
            if (ring.isEmpty()) return
            val json = JSONArray().apply { ring.forEach { put(it) } }.toString()
            writeAsyncStorageItems(
                context,
                listOf(
                    notifiedIdsKeyFor(accountId) to json,
                    lastNotifiedKeyFor(accountId) to ring.first(),
                ),
            )
        }

        override fun remove(accountId: String) =
            removeAsyncStorageItems(context, listOf(notifiedIdsKeyFor(accountId), lastNotifiedKeyFor(accountId)))
    }

    private val notifiedOnce = NotifiedOnce()

    /**
     * Posts through [post] unless every one of [ids] was notified for the
     * account before, and records them once posted (see [NotifiedOnce]).
     * Every message notification goes through here, from either runtime.
     */
    fun postOnce(context: Context, localAccountId: String, ids: List<String>, mark: Int, post: () -> Unit): Boolean =
        notifiedOnce.post(notifiedIdsStore(context), localAccountId, ids, mark, post)

    /** What a push takes before its lookup and gives to [postOnce] (see [NotifiedOnce.mark]). */
    fun notificationMark(localAccountId: String): Int = notifiedOnce.mark(localAccountId)

    /** Runs [cancel] for an account whose notifications all go (see [NotifiedOnce.clear]). */
    fun clearOnce(localAccountId: String, cancel: () -> Unit) =
        notifiedOnce.clear(localAccountId, cancel)

    /** Runs [cancel] under the same lock as [postOnce] (see [NotifiedOnce.cancel]). */
    fun cancelOnce(localAccountId: String, cancel: () -> Unit) =
        notifiedOnce.cancel(localAccountId, cancel)

    /** Forgets the account's notified ids, under the same lock as [postOnce]. */
    fun forgetNotifiedIds(context: Context, localAccountId: String) =
        notifiedOnce.forget(notifiedIdsStore(context), localAccountId)

    // ─── Auth Header, Token Refresh & Authenticated JMAP Request ────────────

    /**
     * Executes a JMAP POST request with stored credentials:
     * - Refreshes the OAuth access token beforehand if it is within 60s of expiry.
     * - If the server responds with HTTP 401 (e.g. clock skew or early server-side token
     *   revocation) and the token was not just refreshed, refreshes the OAuth token in-place
     *   in Expo SecureStore and retries the request once (matching `plugins/ios-push/Jmap.swift`).
     */
    private fun executeAuthenticatedJmapPost(
        context: Context,
        apiUrl: String,
        credentialsKey: String,
        creds: StoredCredentials,
        bodyJson: JSONObject,
        deadlineMs: Long = System.currentTimeMillis() + ACTION_BUDGET_MS,
    ): String? {
        var activeCreds = creds
        var refreshedAlready = false
        val accessToken = activeCreds.accessToken

        val initialAuthHeader = if (!accessToken.isNullOrBlank()) {
            val now = System.currentTimeMillis()
            if (activeCreds.expiresAt > 0L && activeCreds.expiresAt - now <= TOKEN_REFRESH_LEEWAY_MS) {
                activeCreds = renewedCredentials(context, credentialsKey, activeCreds, deadlineMs) ?: return null
                refreshedAlready = true
            }
            "Bearer ${activeCreds.accessToken}"
        } else {
            val password = activeCreds.password
            if (activeCreds.username.isNotBlank() && !password.isNullOrEmpty()) {
                val basic = Base64.getEncoder().encodeToString(
                    "${activeCreds.username}:$password".toByteArray(StandardCharsets.UTF_8)
                )
                "Basic $basic"
            } else {
                return null
            }
        }

        val requestBodyStr = bodyJson.toString()
        val client = clientsFor(context).first
        fun postWithAuth(authHeader: String): Pair<Int, String?> {
            val request = Request.Builder()
                .url(apiUrl)
                .addHeader("Content-Type", "application/json")
                .addHeader("Accept", "application/json")
                .addHeader("Authorization", authHeader)
                .post(requestBodyStr.toRequestBody(JSON_MEDIA_TYPE))
                .build()
            return executeBefore(client, request, deadlineMs) { response ->
                response.code to if (response.isSuccessful) response.body?.string() else null
            }
        }

        val (statusCode, firstBody) = postWithAuth(initialAuthHeader)
        if (firstBody != null) return firstBody

        if (statusCode == 401 && !refreshedAlready && !activeCreds.accessToken.isNullOrBlank()) {
            val renewed = renewedCredentials(context, credentialsKey, activeCreds, deadlineMs) ?: return null
            val (retryCode, retryBody) = postWithAuth("Bearer ${renewed.accessToken}")
            if (retryBody == null) {
                Log.w(TAG, "JMAP retry after 401 token refresh failed with status $retryCode")
            }
            return retryBody
        }

        Log.w(TAG, "JMAP HTTP request failed with status $statusCode")
        return null
    }

    /**
     * Whether [stored] holds a newer access token than [stale] that is not
     * about to expire: the app (or another push) refreshed it meanwhile. The
     * rule of adoptStoredTokens in src/api/jmap-client.ts.
     */
    fun storedTokensReplace(stale: StoredCredentials, stored: StoredCredentials, nowMs: Long): Boolean =
        !stored.accessToken.isNullOrBlank() &&
            stored.accessToken != stale.accessToken &&
            stored.expiresAt - nowMs > TOKEN_REFRESH_LEEWAY_MS &&
            (stored.expiresAt > stale.expiresAt || (!stored.refreshToken.isNullOrBlank() && stored.refreshToken != stale.refreshToken))

    /**
     * Credentials with a usable access token in place of [stale]'s, or null.
     * Storage is read again first, under [OAuthRefreshCoordinator]: the app or another
     * push may have refreshed already, and on a server that rotates refresh
     * tokens the one in [stale] is then spent. Refreshing with it would fail
     * at best and, with reuse detection, revoke the sign-in. Only when storage
     * has nothing newer is the token endpoint asked, with the stored refresh
     * token, and the new tokens are written back for the app.
     */
    private fun renewedCredentials(
        context: Context,
        credentialsKey: String,
        stale: StoredCredentials,
        deadlineMs: Long,
    ): StoredCredentials? {
        return OAuthRefreshCoordinator.withLock(
            key = credentialsKey,
            onTimeout = {
                Log.w(TAG, "Timed out waiting for OAuth refresh lock for $credentialsKey")
                null
            },
        ) {
            // Signed out meanwhile: nothing to refresh.
            val stored = readCredentialsFromSecureStore(context, credentialsKey) ?: return@withLock null
            val now = System.currentTimeMillis()
            if (storedTokensReplace(stale, stored, now)) return@withLock stored
            val refreshToken = stored.refreshToken ?: return@withLock null
            val tokenEndpoint = stored.tokenEndpoint ?: return@withLock null
            val waitMs = refreshBackoff.waitingMs(refreshToken, now)
            if (waitMs > 0) {
                Log.w(TAG, "Token refresh for $credentialsKey failed recently; next try in ${waitMs / 1000} s")
                return@withLock null
            }
            val fresh = refreshOAuthToken(clientsFor(context).second, tokenEndpoint, refreshToken, stored.clientId, deadlineMs)
                ?: return@withLock null
            updateTokensInSecureStore(
                context = context,
                credentialsKey = credentialsKey,
                expectedUsername = stale.username,
                expectedServerUrl = stale.serverUrl,
                fresh = fresh,
                nowMs = now,
            ) ?: run {
                Log.w(TAG, "Refreshed tokens for $credentialsKey could not be stored")
                stored.copy(accessToken = fresh.accessToken, refreshToken = fresh.refreshToken ?: refreshToken)
            }
        }
    }

    private fun refreshOAuthToken(
        client: OkHttpClient,
        tokenEndpoint: String,
        refreshToken: String,
        clientId: String?,
        deadlineMs: Long,
    ): FreshTokens? {
        var answered = false
        var retryAfterMs: Long? = null
        val fresh = try {
            val form = FormBody.Builder()
                .add("grant_type", "refresh_token")
                .add("refresh_token", refreshToken)
            if (!clientId.isNullOrBlank()) form.add("client_id", clientId)

            val req = Request.Builder()
                .url(tokenEndpoint)
                .addHeader("Accept", "application/json")
                .post(form.build())
                .build()

            executeBefore(client, req, deadlineMs) { resp ->
                answered = true
                if (!resp.isSuccessful) {
                    retryAfterMs = RefreshBackoff.retryAfterMs(resp.header("Retry-After"))
                    Log.w(TAG, "Token refresh failed with status ${resp.code}")
                    return@executeBefore null
                }
                val bodyStr = resp.body?.string() ?: return@executeBefore null
                val body = JSONObject(bodyStr)
                val accessToken = body.optString("access_token").takeIf { it.isNotBlank() } ?: return@executeBefore null
                val newRefresh = if (body.isNull("refresh_token")) null else body.optString("refresh_token").takeIf { it.isNotBlank() }
                val expiresIn = body.optDouble("expires_in", 3600.0)
                FreshTokens(accessToken, newRefresh, expiresIn)
            }
        } catch (_: Exception) {
            null
        }
        // Only an answer starts a wait. A refused refresh token (400/401/403)
        // waits too: it will not work later either, and the app signs the
        // account out when it meets it. No answer (offline, or the push ran
        // out of time) starts none: no server was asked.
        if (fresh != null) refreshBackoff.succeeded(refreshToken)
        else if (answered) refreshBackoff.failed(refreshToken, System.currentTimeMillis(), retryAfterMs)
        return fresh
    }

    private fun readLocalizedStrings(context: Context, accountObj: JSONObject): LocalizedStrings {
        val stringsObj = accountObj.optJSONObject("strings")
        return LocalizedStrings(
            newEmail = stringsObj?.optString("newEmail")?.takeIf { it.isNotBlank() }
                ?: context.getString(R.string.notification_new_email),
            noSubject = stringsObj?.optString("noSubject")?.takeIf { it.isNotBlank() }
                ?: context.getString(R.string.notification_no_subject),
            markRead = stringsObj?.optString("markRead")?.takeIf { it.isNotBlank() }
                ?: context.getString(R.string.notification_action_mark_read),
            delete = stringsObj?.optString("delete")?.takeIf { it.isNotBlank() }
                ?: context.getString(R.string.notification_action_delete),
            reply = stringsObj?.optString("reply")?.takeIf { it.isNotBlank() }
                ?: context.getString(R.string.notification_action_reply),
            archive = stringsObj?.optString("archive")?.takeIf { it.isNotBlank() }
                ?: context.getString(R.string.notification_action_archive),
            copyCode = stringsObj?.optString("copyCode")?.takeIf { it.contains("{code}") }
                ?: context.getString(R.string.notification_action_copy_code),
            codeCopied = stringsObj?.optString("codeCopied")?.takeIf { it.isNotBlank() }
                ?: context.getString(R.string.notification_code_copied),
        )
    }

    // ─── Main Push Entry Point ──────────────────────────────────────────────

    /**
     * java.util.Base64 and java.time need Android 8 (API 26) and the app
     * starts at 24 without library desugaring: on Android 7 they throw
     * NoClassDefFoundError, an Error the catch blocks here don't take. The
     * JS task handles pushes and actions there, as before.
     */
    private fun supportedOnThisDevice(): Boolean = Build.VERSION.SDK_INT >= Build.VERSION_CODES.O

    /**
     * Attempts to fetch new mail metadata and post notifications natively.
     *
     * Return value semantics:
     * - `true`: The push has been completely handled (notifications posted, or notifications
     *   are disabled for this account, or all pushed message IDs were already notified / already
     *   read / marked as junk on the server). The caller MUST NOT start the headless JS task.
     * - `false`: Native could not handle the push (no shared account metadata, legacy push
     *   without `emailIds`, label mismatch / multi-account ambiguity, missing credentials, or
     *   network / JMAP error). The caller falls back to the headless JS task.
     */
    fun processPush(context: Context, data: Map<String, String>): Boolean {
        if (!supportedOnThisDevice()) return false
        val deadlineMs = System.currentTimeMillis() + PUSH_BUDGET_MS
        return try {
            val jmapAccountId = data["accountId"]?.takeIf { it.isNotBlank() } ?: return false
            val prefs = getPrefs(context)
            val accountRaw = prefs.getString(jmapAccountId, null) ?: return false

            val account = JSONObject(accountRaw)
            val apiUrl = account.optString("apiUrl").takeIf { it.isNotBlank() } ?: return false
            val localAccountId = account.optString("accountId").takeIf { it.isNotBlank() } ?: return false
            val label = if (account.isNull("label")) null else account.optString("label").takeIf { it.isNotBlank() }
            // Before the credentials are read: a sign-out from here on keeps
            // what this push finds from being posted.
            val mark = notificationMark(localAccountId)
            val credentialsKey = account.optString("credentialsKey")
                .takeIf { it.isNotBlank() }
                ?: credentialsKeyFor(localAccountId)

            // Validate push label if present (mirroring NotificationService.swift)
            val pushLabel = data["accountLabel"]
            if (!pushLabelMatchesAccount(pushLabel, label, localAccountId)) {
                Log.w(TAG, "Push label does not fit shared account for $jmapAccountId ($pushLabel vs $label)")
                return false
            }

            // Respect user notification settings and per-account opt-out directly from AsyncStorage
            val optedOut = readAsyncStorageItem(context, optedOutKeyFor(localAccountId))
            if (!optedOut.isNullOrBlank()) {
                Log.i(TAG, "Push received for opted-out account $localAccountId; skipping")
                return true
            }
            val settingsJson = readAsyncStorageItem(context, SETTINGS_STORAGE_KEY)
            if (!isEmailNotificationsEnabledInSettings(settingsJson)) {
                Log.i(TAG, "Push received while email notifications are disabled; skipping")
                return true
            }
            if (isQuietNow(settingsJson)) {
                Log.i(TAG, "Push received during Do Not Disturb / quiet hours; skipping")
                return true
            }

            // Extract email IDs; legacy state-change payloads without IDs fall back to JS
            val rawEmailIds = extractEmailIds(data)
            if (rawEmailIds.isEmpty()) {
                Log.i(TAG, "Push carries no emailIds; falling back to headless JS task")
                return false
            }

            // Skips the lookup for ids notified before (`push:notifiedIds:v1:<accountId>`);
            // the guard against posting one twice is in postNotificationNatively.
            val alreadyNotified = readNotifiedIds(context, localAccountId).toSet()
            val freshEmailIds = rawEmailIds.filter { !alreadyNotified.contains(it) }
            if (freshEmailIds.isEmpty()) {
                Log.i(TAG, "All email IDs already notified for account $localAccountId; skipping")
                return true
            }

            // Read credentials from Expo SecureStore (and refresh OAuth token in-place if needed)
            val creds = readCredentialsFromSecureStore(context, credentialsKey) ?: return false

            // Execute single-round-trip JMAP Email/get + Mailbox/get request (with 401 refresh retry)
            val bodyJson = buildJmapEmailAndMailboxGetBody(jmapAccountId, freshEmailIds)
            val responseBody = executeAuthenticatedJmapPost(
                context = context,
                apiUrl = apiUrl,
                credentialsKey = credentialsKey,
                creds = creds,
                bodyJson = bodyJson,
                deadlineMs = deadlineMs,
            ) ?: return false

            when (val result = parseJmapGetResponse(responseBody, alreadyNotified)) {
                is JmapFetchResult.Failure -> {
                    Log.w(TAG, "JMAP response failure (${result.reason}); falling back to headless JS task")
                    return false
                }
                is JmapFetchResult.Success -> {
                    val emails = result.emails
                    if (emails.isEmpty()) {
                        // Nothing new to show (e.g. already read on another device or marked as $junk).
                        // Return true so we don't start the headless JS task unnecessarily (#94).
                        Log.i(TAG, "Native push: all fetched messages are already read or junk; nothing to show")
                        return true
                    }

                    val strings = readLocalizedStrings(context, account)
                    val faviconsEnabled = isSenderFaviconsEnabledInSettings(settingsJson)
                    val archiveLabel = if (isArchiveEnabledForAccount(account)) strings.archive else null
                    val codesShown = isShowVerificationCodesInSettings(settingsJson)
                    val groupKey = "bulwark-mail:$localAccountId"
                    val groupTitle = label ?: localAccountId.substringBefore('@').ifBlank { localAccountId }

                    val unmutedEmails = emails.filter { !isEmailMutedInSettings(settingsJson, jmapAccountId, it.mailboxIds) }
                    if (unmutedEmails.isEmpty()) {
                        Log.i(TAG, "Native push: all fetched messages are in muted folders; nothing to show")
                        return true
                    }

                    // Body fallback for fresh messages whose subject/preview had no code (non-fatal).
                    val nowMs = System.currentTimeMillis()
                    val needBodyIds = if (codesShown && deadlineMs - nowMs >= 2_000L) {
                        unmutedEmails
                            .filter { it.verificationCode == null && VerificationCode.isFresh(it.receivedAtEpochMs, nowMs) }
                            .take(5)
                            .map { it.id }
                    } else {
                        emptyList()
                    }
                    val savedBodies = mutableSetOf<String>()
                    val bodyCodes: Map<String, String> = if (needBodyIds.isNotEmpty()) {
                        try {
                            val bodyResp = executeAuthenticatedJmapPost(
                                context = context,
                                apiUrl = apiUrl,
                                credentialsKey = credentialsKey,
                                creds = creds,
                                bodyJson = buildJmapBodyFetchRequest(jmapAccountId, needBodyIds),
                                deadlineMs = deadlineMs,
                            )
                            if (bodyResp != null) savedBodies += savePushedBodies(context, bodyResp, credentialsKey, jmapAccountId, localAccountId, mark)
                            val texts = if (bodyResp != null) parseJmapBodyTexts(bodyResp) else emptyMap()
                            unmutedEmails.mapNotNull { em ->
                                val txt = texts[em.id] ?: return@mapNotNull null
                                val found = VerificationCode.forNotificationWithBody(
                                    em.subject, em.preview, txt, em.receivedAtEpochMs, nowMs,
                                ) ?: return@mapNotNull null
                                em.id to found
                            }.toMap()
                        } catch (e: Exception) {
                            Log.w(TAG, "Body code lookup failed (non-fatal): ${e.message}")
                            emptyMap()
                        }
                    } else {
                        emptyMap()
                    }

                    var posted = 0
                    for (email in unmutedEmails) {
                        val title = email.senderName.ifBlank {
                            email.senderEmail.ifBlank { strings.newEmail }
                        }
                        val displaySubject = email.subject.ifBlank { strings.noSubject }
                        val initials = getEmailInitials(email.senderName, email.senderEmail)
                        val bgColorHex = generateEmailAvatarColorHex(email.senderName, email.senderEmail)
                        // An icon fetch can take seconds: only while the budget allows it.
                        val iconUrl = if (faviconsEnabled && deadlineMs - System.currentTimeMillis() >= FAVICON_MIN_LEFT_MS) {
                            getFaviconDomain(email.senderEmail)?.let { getFaviconUrl(it) }
                        } else {
                            null
                        }

                        val shown = BulwarkFcmModule.postNotificationNatively(
                            context = context,
                            mark = mark,
                            notificationId = mailNotificationTag(localAccountId, jmapAccountId, email.id),
                            title = title,
                            body = displaySubject,
                            preview = email.preview.ifBlank { null },
                            initials = initials,
                            bgColorHex = bgColorHex,
                            iconUrl = iconUrl,
                            emailId = email.id,
                            threadId = email.threadId,
                            subject = email.subject.ifBlank { null },
                            accountId = localAccountId,
                            jmapAccountId = jmapAccountId,
                            mailboxIds = email.mailboxIds,
                            groupKey = groupKey,
                            groupTitle = groupTitle,
                            markReadLabel = strings.markRead,
                            deleteLabel = strings.delete,
                            replyLabel = strings.reply,
                            deleteNeedsUnlock = !result.hasTrash,
                            archiveLabel = archiveLabel,
                            copyCode = (email.verificationCode ?: bodyCodes[email.id])?.takeIf { codesShown }?.let {
                                NotificationCopyCode(it, strings.copyCode.replace("{code}", it), strings.codeCopied)
                            },
                            senderName = email.senderName.ifBlank { null },
                            senderEmail = email.senderEmail.ifBlank { null },
                            receivedAt = email.receivedAtEpochMs.takeIf { it > 0L }?.let { Instant.ofEpochMilli(it).toString() },
                        )
                        if (shown) posted++
                    }

                    // Each notification posted recorded its id in the shared ring
                    // (postNotificationNatively); one already posted by another push was skipped.
                    Log.i(TAG, "Native push: successfully posted $posted notification(s)")

                    val unsaved = unmutedEmails.map { it.id }.filterNot { it in savedBodies }.takeLast(PushedBody.BATCH)
                    if (unsaved.isNotEmpty() && deadlineMs - System.currentTimeMillis() >= BODY_MIN_LEFT_MS) {
                        try {
                            executeAuthenticatedJmapPost(
                                context = context,
                                apiUrl = apiUrl,
                                credentialsKey = credentialsKey,
                                creds = readCredentialsFromSecureStore(context, credentialsKey) ?: creds,
                                bodyJson = buildJmapBodyFetchRequest(jmapAccountId, unsaved),
                                deadlineMs = deadlineMs,
                            )?.let { savePushedBodies(context, it, credentialsKey, jmapAccountId, localAccountId, mark) }
                        } catch (e: Exception) {
                            Log.w(TAG, "Message prefetch failed (non-fatal): ${e.message}")
                        }
                    }
                    return true
                }
            }
        } catch (e: Exception) {
            Log.w(TAG, "processPush exception: ${e.message}", e)
            false
        }
    }

    // ─── Native Notification Action Execution (Mark as Read / Delete) ───────

    /**
     * Executes a notification action (`markRead`, `delete` or `archive`) natively over JMAP
     * so action buttons work reliably even when the app is cached/dozing on Samsung One UI.
     * Returns `true` if the action succeeded natively, or `false` to fall back to Headless JS.
     */
    fun executeNotificationAction(
        context: Context,
        action: String,
        emailId: String,
        accountId: String,
        jmapAccountId: String?,
    ): Boolean {
        if (!supportedOnThisDevice()) return false
        val deadlineMs = System.currentTimeMillis() + ACTION_BUDGET_MS
        return try {
            val (targetJmapAccountId, account) = pushAccountIn(getPrefs(context).all, jmapAccountId, accountId) ?: return false
            val apiUrl = account.optString("apiUrl").takeIf { it.isNotBlank() } ?: return false
            val credentialsKey = account.optString("credentialsKey")
                .takeIf { it.isNotBlank() }
                ?: credentialsKeyFor(accountId)

            val creds = readCredentialsFromSecureStore(context, credentialsKey) ?: return false

            when (action) {
                "markRead" -> {
                    val patch = JSONObject().apply { put("keywords/\$seen", true) }
                    executeEmailSetUpdate(context, apiUrl, credentialsKey, creds, targetJmapAccountId, emailId, patch, deadlineMs)
                }
                "delete" -> {
                    val trashId = fetchTrashMailboxId(context, apiUrl, credentialsKey, creds, targetJmapAccountId, deadlineMs)
                        ?: return false
                    // Re-read credentials in case fetchTrashMailboxId refreshed the OAuth token
                    val latestCreds = readCredentialsFromSecureStore(context, credentialsKey) ?: creds
                    val settingsJson = readAsyncStorageItem(context, SETTINGS_STORAGE_KEY)
                    val markReadToo = isDeleteMarksReadInSettings(settingsJson)
                    val patch = JSONObject().apply {
                        put("mailboxIds", JSONObject().apply { put(trashId, true) })
                        if (markReadToo) put("keywords/\$seen", true)
                    }
                    executeEmailSetUpdate(context, apiUrl, credentialsKey, latestCreds, targetJmapAccountId, emailId, patch, deadlineMs)
                }
                "archive" -> {
                    // The organisation turned archiving off since the notification was posted.
                    if (!isArchiveEnabledForAccount(account)) return true
                    val mode = archiveModeInSettings(readAsyncStorageItem(context, SETTINGS_STORAGE_KEY))
                    archiveEmail(context, apiUrl, credentialsKey, creds, targetJmapAccountId, emailId, mode, deadlineMs)
                }
                else -> false
            }
        } catch (e: Exception) {
            Log.w(TAG, "executeNotificationAction failed ($action, $emailId): ${e.message}")
            false
        }
    }

    /**
     * The shared account entry for a message's JMAP account of the login
     * [accountId], or failing that (a shared mailbox's account has no entry of
     * its own) the login's entry, with the JMAP account id to use. Never
     * another login's: account ids repeat across servers, and the action would
     * run on that login's mail.
     */
    internal fun pushAccountIn(
        entries: Map<String, *>,
        jmapAccountId: String?,
        accountId: String,
    ): Pair<String, JSONObject>? {
        if (!jmapAccountId.isNullOrBlank()) {
            if (accountId.isNotBlank()) return loginAccountIn(entries, jmapAccountId, accountId)?.let { jmapAccountId to it }
            // A notification from before it named its login.
            return entryOf(entries[jmapAccountId])?.let { jmapAccountId to it }
        }
        for ((key, value) in entries) {
            val obj = entryOf(value) ?: continue
            if (obj.optString("accountId") == accountId) return key to obj
        }
        return null
    }

    private fun entryOf(value: Any?): JSONObject? =
        (value as? String)?.let { raw -> try { JSONObject(raw) } catch (_: Exception) { null } }

    // ─── Stale Notification Removal (#96) ───────────────────────────────────

    /**
     * The shared account entry for [jmapAccountId] of the login [accountId],
     * or that login's own entry (a shared mailbox's account has none), never
     * another login's: the entries are keyed by JMAP account id alone.
     */
    private fun findLoginAccount(context: Context, jmapAccountId: String, accountId: String): JSONObject? =
        loginAccountIn(getPrefs(context).all, jmapAccountId, accountId)

    internal fun loginAccountIn(entries: Map<String, *>, jmapAccountId: String, accountId: String): JSONObject? {
        entryOf(entries[jmapAccountId])?.let { if (it.optString("accountId") == accountId) return it }
        return entries.values.firstNotNullOfOrNull { value ->
            entryOf(value)?.takeIf { it.optString("accountId") == accountId }
        }
    }

    /** A mail notification on screen, from the extras BulwarkFcmModule gives it. */
    data class ShownMail(
        val tag: String,
        val id: Int,
        val emailId: String,
        val accountId: String,
        val jmapAccountId: String,
        val mailboxIds: Set<String>,
    )

    fun buildJmapStaleCheckBody(jmapAccountId: String, emailIds: List<String>): JSONObject =
        JSONObject().apply {
            put("using", JSONArray().apply {
                put("urn:ietf:params:jmap:core")
                put("urn:ietf:params:jmap:mail")
            })
            put("methodCalls", JSONArray().apply {
                put(JSONArray().apply {
                    put("Email/get")
                    put(JSONObject().apply {
                        put("accountId", jmapAccountId)
                        put("ids", JSONArray().apply { emailIds.forEach { put(it) } })
                        put("properties", JSONArray().apply {
                            put("id")
                            put("keywords")
                            put("mailboxIds")
                        })
                    })
                    put("0")
                })
            })
        }

    /**
     * The ids among [shown] (email id → the mailboxes it was in when notified)
     * whose notification should go: the message is gone (`notFound`), `$seen`
     * or `$junk`, or in none of the mailboxes it was in. A message the
     * response does not mention stays. Null for a response that is not a
     * usable `Email/get`, so nothing is removed on an error.
     */
    fun parseStaleEmailIds(responseBody: String, shown: Map<String, Set<String>>): Set<String>? = try {
        val first = JSONObject(responseBody).optJSONArray("methodResponses")?.optJSONArray(0)
        val body = first?.optJSONObject(1)
        if (first?.optString(0) != "Email/get" || body == null) {
            null
        } else {
            val stale = LinkedHashSet<String>()
            val notFound = body.optJSONArray("notFound") ?: JSONArray()
            for (i in 0 until notFound.length()) {
                val id = notFound.optString(i)
                if (id in shown) stale += id
            }
            val list = body.optJSONArray("list") ?: JSONArray()
            for (i in 0 until list.length()) {
                val email = list.optJSONObject(i) ?: continue
                val id = email.optString("id")
                val wasIn = shown[id] ?: continue
                val keywords = email.optJSONObject("keywords")
                val nowIn = email.optJSONObject("mailboxIds")?.keys()?.asSequence()?.toSet()
                val read = keywords?.optBoolean("\$seen", false) == true
                val junk = keywords?.optBoolean("\$junk", false) == true
                val left = nowIn != null && wasIn.isNotEmpty() && wasIn.none { it in nowIn }
                if (read || junk || left) stale += id
            }
            stale
        }
    } catch (_: Exception) {
        null
    }

    /**
     * For a push saying mail of [jmapAccountIds] changed without new mail
     * (#96): removes the notifications of those accounts whose message was
     * read, moved or deleted elsewhere, then updates the group summaries. With
     * none showing it makes no request. Failures keep the notifications, and
     * so does running out of time: it shares the push's [deadlineMs] with the
     * new-mail lookup, which goes first.
     *
     * JMAP account ids repeat across servers, so each notification is checked
     * through its own login, and only when the push's [pushLabel] fits that
     * login, as [processPush] does.
     */
    fun reconcileNotifications(
        context: Context,
        jmapAccountIds: Set<String>,
        pushLabel: String?,
        deadlineMs: Long = System.currentTimeMillis() + PUSH_BUDGET_MS,
    ) {
        // Reading the credentials needs Android 8; on 7 the notifications stay.
        if (!supportedOnThisDevice()) return
        try {
            reconcileShown(context, jmapAccountIds, pushLabel, deadlineMs)
        } catch (e: Exception) {
            Log.w(TAG, "Change push: check failed: ${e.message}")
        }
    }

    private fun reconcileShown(context: Context, jmapAccountIds: Set<String>, pushLabel: String?, deadlineMs: Long) {
        val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        val shown = manager.activeNotifications.mapNotNull { sbn ->
            val extras = sbn.notification.extras
            val jmapAccountId = extras.getString(BulwarkFcmModule.EXTRA_SHOWN_JMAP_ACCOUNT_ID)
            if (jmapAccountId == null || jmapAccountId !in jmapAccountIds) return@mapNotNull null
            ShownMail(
                tag = sbn.tag ?: return@mapNotNull null,
                id = sbn.id,
                emailId = extras.getString(BulwarkFcmModule.EXTRA_SHOWN_EMAIL_ID) ?: return@mapNotNull null,
                accountId = extras.getString(BulwarkFcmModule.EXTRA_SHOWN_ACCOUNT_ID) ?: return@mapNotNull null,
                jmapAccountId = jmapAccountId,
                mailboxIds = extras.getStringArrayList(BulwarkFcmModule.EXTRA_SHOWN_MAILBOX_IDS).orEmpty().toSet(),
            )
        }
        if (shown.isEmpty()) {
            Log.i(TAG, "Change push: no mail notification showing")
            return
        }
        for ((key, mails) in shown.groupBy { it.accountId to it.jmapAccountId }) {
            val (accountId, jmapAccountId) = key
            try {
                val account = findLoginAccount(context, jmapAccountId, accountId) ?: continue
                val label = if (account.isNull("label")) null else account.optString("label").takeIf { it.isNotBlank() }
                if (!pushLabelMatchesAccount(pushLabel, label, accountId)) {
                    Log.i(TAG, "Change push: not for the login of $jmapAccountId ($pushLabel vs $label)")
                    continue
                }
                val apiUrl = account.optString("apiUrl").takeIf { it.isNotBlank() } ?: continue
                val credentialsKey = account.optString("credentialsKey")
                    .takeIf { it.isNotBlank() }
                    ?: credentialsKeyFor(accountId)
                val creds = readCredentialsFromSecureStore(context, credentialsKey) ?: continue
                val byEmail = mails.associateBy { it.emailId }
                val responseBody = executeAuthenticatedJmapPost(
                    context = context,
                    apiUrl = apiUrl,
                    credentialsKey = credentialsKey,
                    creds = creds,
                    bodyJson = buildJmapStaleCheckBody(jmapAccountId, byEmail.keys.toList()),
                    deadlineMs = deadlineMs,
                ) ?: continue
                val stale = parseStaleEmailIds(responseBody, byEmail.mapValues { it.value.mailboxIds })
                if (stale == null) {
                    Log.w(TAG, "Change push: unusable Email/get response for $jmapAccountId")
                    continue
                }
                val cancels = stale.map { byEmail.getValue(it) }.map { it.tag to it.id }
                if (cancels.isNotEmpty()) BulwarkFcmModule.cancelForAccount(context, accountId, cancels)
                Log.i(TAG, "Change push: removed ${stale.size} of ${mails.size} notification(s) for $jmapAccountId")
            } catch (e: Exception) {
                Log.w(TAG, "Change push: check failed for $jmapAccountId: ${e.message}")
            }
        }
    }

    private fun fetchTrashMailboxId(
        context: Context,
        apiUrl: String,
        credentialsKey: String,
        creds: StoredCredentials,
        jmapAccountId: String,
        deadlineMs: Long,
    ): String? {
        val bodyJson = JSONObject().apply {
            put("using", JSONArray().apply {
                put("urn:ietf:params:jmap:core")
                put("urn:ietf:params:jmap:mail")
            })
            put("methodCalls", JSONArray().apply {
                put(JSONArray().apply {
                    put("Mailbox/get")
                    put(JSONObject().apply {
                        put("accountId", jmapAccountId)
                        put("properties", JSONArray().apply {
                            put("id")
                            put("role")
                        })
                    })
                    put("0")
                })
            })
        }
        val responseBody = executeAuthenticatedJmapPost(
            context = context,
            apiUrl = apiUrl,
            credentialsKey = credentialsKey,
            creds = creds,
            bodyJson = bodyJson,
            deadlineMs = deadlineMs,
        ) ?: return null

        val root = JSONObject(responseBody)
        val first = root.optJSONArray("methodResponses")?.optJSONArray(0) ?: return null
        if (first.optString(0) != "Mailbox/get") return null
        val list = first.optJSONObject(1)?.optJSONArray("list") ?: return null
        for (i in 0 until list.length()) {
            val mb = list.optJSONObject(i) ?: continue
            if (mb.optString("role") == "trash") {
                return mb.optString("id").takeIf { it.isNotBlank() }
            }
        }
        return null
    }

    private fun mailCall(name: String, args: JSONObject, callId: String): JSONArray =
        JSONArray().apply {
            put(name)
            put(args)
            put(callId)
        }

    private fun mailRequest(vararg calls: JSONArray): JSONObject = JSONObject().apply {
        put("using", JSONArray().apply {
            put("urn:ietf:params:jmap:core")
            put("urn:ietf:params:jmap:mail")
        })
        put("methodCalls", JSONArray().apply { calls.forEach { put(it) } })
    }

    private fun responseFor(root: JSONObject, name: String, callId: String): JSONObject? {
        val responses = root.optJSONArray("methodResponses") ?: return null
        for (i in 0 until responses.length()) {
            val r = responses.optJSONArray(i) ?: continue
            if (r.optString(0) == name && r.optString(2) == callId) return r.optJSONObject(1)
        }
        return null
    }

    fun parseArchiveMailboxes(list: JSONArray?): List<ArchiveMailbox> {
        if (list == null) return emptyList()
        val out = mutableListOf<ArchiveMailbox>()
        for (i in 0 until list.length()) {
            val mb = list.optJSONObject(i) ?: continue
            val id = mb.optString("id").takeIf { it.isNotBlank() } ?: continue
            val rights = mb.optJSONObject("myRights")
            out.add(
                ArchiveMailbox(
                    id = id,
                    name = if (mb.isNull("name")) "" else mb.optString("name"),
                    role = if (mb.isNull("role")) null else mb.optString("role").takeIf { it.isNotBlank() },
                    parentId = if (mb.isNull("parentId")) null else mb.optString("parentId").takeIf { it.isNotBlank() },
                    mayAddItems = if (rights != null && rights.has("mayAddItems")) rights.optBoolean("mayAddItems") else null,
                )
            )
        }
        return out
    }

    /**
     * Archive from a notification: the message goes to the Archive folder
     * (made where there is none, with the year and month folders the Archive
     * setting asks for), as the webmail's push action route does. A message
     * in Trash or Junk stays, so does one whose Archive folder is read-only.
     * Folders made for a write the server refused are removed again.
     */
    private fun archiveEmail(
        context: Context,
        apiUrl: String,
        credentialsKey: String,
        creds: StoredCredentials,
        jmapAccountId: String,
        emailId: String,
        mode: String,
        deadlineMs: Long,
    ): Boolean {
        fun readState(): Pair<List<ArchiveMailbox>, JSONObject?>? {
            val body = mailRequest(
                mailCall("Mailbox/get", JSONObject().apply {
                    put("accountId", jmapAccountId)
                    put("properties", JSONArray(listOf("id", "name", "role", "parentId", "myRights")))
                }, "m"),
                mailCall("Email/get", JSONObject().apply {
                    put("accountId", jmapAccountId)
                    put("ids", JSONArray(listOf(emailId)))
                    put("properties", JSONArray(listOf("id", "mailboxIds", "receivedAt")))
                }, "e"),
            )
            val latest = readCredentialsFromSecureStore(context, credentialsKey) ?: creds
            val text = executeAuthenticatedJmapPost(context, apiUrl, credentialsKey, latest, body, deadlineMs) ?: return null
            val root = JSONObject(text)
            val boxes = responseFor(root, "Mailbox/get", "m") ?: return null
            val email = responseFor(root, "Email/get", "e")?.optJSONArray("list")?.optJSONObject(0)
            return parseArchiveMailboxes(boxes.optJSONArray("list")) to email
        }

        var (mailboxes, email) = readState() ?: return false
        // Gone already: nothing left to file.
        if (email == null) return true
        val inMailboxes = email.optJSONObject("mailboxIds")?.keys()?.asSequence()?.toSet().orEmpty()
        val bins = mailboxes.filter { it.role == "trash" || it.role == "junk" }.map { it.id }.toSet()
        if (inMailboxes.any { it in bins }) return true
        val receivedAt = parseIsoTimestampMs(if (email.isNull("receivedAt")) "" else email.optString("receivedAt"))

        // Twice at most: another client may make the same folder between our
        // read and our write, and then the folder is there to file into.
        for (attempt in 0 until 2) {
            val plan = planArchive(mailboxes, mode, receivedAt, ZoneId.systemDefault())
            if (mailboxes.firstOrNull { it.id == plan.destination }?.mayAddItems == false) return true
            val calls = mutableListOf<JSONArray>()
            if (plan.create.isNotEmpty()) {
                val create = JSONObject()
                for ((cid, folder) in plan.create) {
                    create.put(cid, JSONObject().apply {
                        put("name", folder.name)
                        put("parentId", folder.parentId ?: JSONObject.NULL)
                        if (folder.role != null) put("role", folder.role)
                    })
                }
                calls.add(mailCall("Mailbox/set", JSONObject().apply {
                    put("accountId", jmapAccountId)
                    put("create", create)
                }, "folders"))
            }
            calls.add(mailCall("Email/set", JSONObject().apply {
                put("accountId", jmapAccountId)
                put("update", JSONObject().apply {
                    put(emailId, JSONObject().apply {
                        put("mailboxIds", JSONObject().apply { put(plan.destination, true) })
                    })
                })
            }, "write"))
            val latest = readCredentialsFromSecureStore(context, credentialsKey) ?: creds
            val text = executeAuthenticatedJmapPost(
                context, apiUrl, credentialsKey, latest, mailRequest(*calls.toTypedArray()), deadlineMs,
            ) ?: return false
            val root = JSONObject(text)
            val folders = responseFor(root, "Mailbox/set", "folders")
            val written = responseFor(root, "Email/set", "write")
            if (written?.optJSONObject("updated")?.has(emailId) == true) return true
            // Nothing went in: no empty folder left behind. Deepest first.
            val created = listOf("month", "year", "archive").mapNotNull {
                folders?.optJSONObject("created")?.optJSONObject(it)?.optString("id")?.takeIf { id -> id.isNotBlank() }
            }
            if (created.isNotEmpty()) {
                val cleanup = mailRequest(mailCall("Mailbox/set", JSONObject().apply {
                    put("accountId", jmapAccountId)
                    put("destroy", JSONArray(created))
                }, "cleanup"))
                try {
                    executeAuthenticatedJmapPost(context, apiUrl, credentialsKey, readCredentialsFromSecureStore(context, credentialsKey) ?: creds, cleanup, deadlineMs)
                } catch (_: Exception) {}
            }
            val notCreated = folders?.optJSONObject("notCreated")?.length() ?: 0
            if (notCreated == 0 || attempt > 0) return false
            mailboxes = (readState() ?: return false).first
        }
        return false
    }

    private fun executeEmailSetUpdate(
        context: Context,
        apiUrl: String,
        credentialsKey: String,
        creds: StoredCredentials,
        jmapAccountId: String,
        emailId: String,
        patch: JSONObject,
        deadlineMs: Long,
    ): Boolean {
        val bodyJson = JSONObject().apply {
            put("using", JSONArray().apply {
                put("urn:ietf:params:jmap:core")
                put("urn:ietf:params:jmap:mail")
            })
            put("methodCalls", JSONArray().apply {
                put(JSONArray().apply {
                    put("Email/set")
                    put(JSONObject().apply {
                        put("accountId", jmapAccountId)
                        put("update", JSONObject().apply { put(emailId, patch) })
                    })
                    put("0")
                })
            })
        }
        val responseBody = executeAuthenticatedJmapPost(
            context = context,
            apiUrl = apiUrl,
            credentialsKey = credentialsKey,
            creds = creds,
            bodyJson = bodyJson,
            deadlineMs = deadlineMs,
        ) ?: return false

        val root = JSONObject(responseBody)
        val first = root.optJSONArray("methodResponses")?.optJSONArray(0) ?: return false
        if (first.optString(0) != "Email/set") return false
        val updated = first.optJSONObject(1)?.optJSONObject("updated") ?: return false
        return updated.has(emailId)
    }
}
