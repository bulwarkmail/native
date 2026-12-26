package com.anonymous.bulwarkmobile

import java.io.File
import java.net.InetAddress
import java.net.Socket
import java.net.URL
import java.security.KeyStore
import java.security.cert.X509Certificate
import java.util.concurrent.CopyOnWriteArrayList
import javax.net.ssl.HttpsURLConnection
import javax.net.ssl.KeyManagerFactory
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLPeerUnverifiedException
import javax.net.ssl.SSLServerSocket
import javax.net.ssl.SSLSocket
import javax.net.ssl.X509ExtendedTrustManager
import kotlin.concurrent.thread
import okhttp3.OkHttpClient
import okhttp3.Request
import org.junit.AfterClass
import org.junit.Assert.assertEquals
import org.junit.BeforeClass
import org.junit.Test

/**
 * Two local TLS servers that both ask for a client certificate: `localhost`,
 * the one it was picked for, and `127.0.0.1`, any other.
 */
class HostBoundSslSocketFactoryTest {

    /** Trusts everybody: these tests are about the client's certificate. */
    private object TrustAll : X509ExtendedTrustManager() {
        override fun checkClientTrusted(chain: Array<out X509Certificate>?, authType: String?) = Unit
        override fun checkClientTrusted(chain: Array<out X509Certificate>?, authType: String?, socket: Socket?) = Unit
        override fun checkClientTrusted(chain: Array<out X509Certificate>?, authType: String?, engine: javax.net.ssl.SSLEngine?) = Unit
        override fun checkServerTrusted(chain: Array<out X509Certificate>?, authType: String?) = Unit
        override fun checkServerTrusted(chain: Array<out X509Certificate>?, authType: String?, socket: Socket?) = Unit
        override fun checkServerTrusted(chain: Array<out X509Certificate>?, authType: String?, engine: javax.net.ssl.SSLEngine?) = Unit
        override fun getAcceptedIssuers(): Array<X509Certificate> = emptyArray()
    }

    /** Asks every client for a certificate and notes the name it got, or null. */
    private class AskingServer(private val redirectTo: String? = null) : AutoCloseable {
        val names = CopyOnWriteArrayList<String?>()
        private val socket = (context("server").serverSocketFactory
            .createServerSocket(0, 10, InetAddress.getByName("127.0.0.1")) as SSLServerSocket)
            .apply { wantClientAuth = true }
        val port: Int = socket.localPort

        init {
            thread(isDaemon = true) {
                while (!socket.isClosed) {
                    val client = try { socket.accept() as SSLSocket } catch (_: Exception) { return@thread }
                    try { client.use { answer(it) } } catch (_: Exception) { /* the client gave up */ }
                }
            }
        }

        private fun answer(client: SSLSocket) {
            client.startHandshake()
            names += try {
                (client.session.peerCertificates[0] as X509Certificate).subjectX500Principal.name
            } catch (_: SSLPeerUnverifiedException) {
                null
            }
            val lines = client.inputStream.bufferedReader()
            while (!lines.readLine().isNullOrEmpty()) { /* the request's head */ }
            val head = if (redirectTo == null) "200 OK" else "307 Temporary Redirect\r\nLocation: $redirectTo"
            client.outputStream.write("HTTP/1.1 $head\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".toByteArray())
            client.outputStream.flush()
        }

        override fun close() = socket.close()
    }

    private fun factory(host: String) =
        HostBoundSslSocketFactory(host, context("client").socketFactory, context(null).socketFactory)

    private fun okHttp(host: String) = OkHttpClient.Builder()
        .sslSocketFactory(factory(host), TrustAll)
        .hostnameVerifier { _, _ -> true }
        .build()

    private fun OkHttpClient.get(url: String): Int = newCall(Request.Builder().url(url).build()).execute().use { it.code }

    private fun urlConnection(url: String): Int {
        val conn = URL(url).openConnection() as HttpsURLConnection
        conn.sslSocketFactory = factory("localhost")
        conn.setHostnameVerifier { _, _ -> true }
        return conn.responseCode.also { conn.disconnect() }
    }

    @Test
    fun `gives the certificate to its own host and to no other`() {
        AskingServer().use { server ->
            val client = okHttp("LocalHost")
            assertEquals(200, client.get("https://localhost:${server.port}/"))
            assertEquals(200, client.get("https://127.0.0.1:${server.port}/"))
            assertEquals(200, urlConnection("https://localhost:${server.port}/"))
            assertEquals(200, urlConnection("https://127.0.0.1:${server.port}/"))
            assertEquals(listOf("CN=client", null, "CN=client", null), server.names)
        }
    }

    @Test
    fun `does not take the certificate along on a redirect to another host`() {
        AskingServer().use { other ->
            AskingServer(redirectTo = "https://127.0.0.1:${other.port}/").use { own ->
                assertEquals(200, okHttp("localhost").get("https://localhost:${own.port}/"))
                assertEquals(listOf<String?>("CN=client"), own.names)
                assertEquals(listOf<String?>(null), other.names)
            }
        }
    }

    @Test
    fun `reads host names as the TLS layer passes them`() {
        assertEquals("mail.example.com", HostBoundSslSocketFactory.normalizedHost("Mail.Example.com"))
        assertEquals("xn--mller-kva.example", HostBoundSslSocketFactory.normalizedHost("Müller.example"))
        assertEquals("::1", HostBoundSslSocketFactory.normalizedHost("[::1]"))
    }

    companion object {
        private const val PASSWORD = "changeit"
        private lateinit var dir: File

        @BeforeClass
        @JvmStatic
        fun makeKeys() {
            dir = File.createTempFile("tls", "").apply { delete(); mkdirs() }
            for (name in listOf("server", "client")) {
                val keytool = File(System.getProperty("java.home"), "bin/keytool").path
                val made = ProcessBuilder(
                    keytool, "-genkeypair", "-alias", name, "-dname", "CN=$name", "-keyalg", "EC", "-validity", "2",
                    "-storetype", "PKCS12", "-keystore", File(dir, "$name.p12").path, "-storepass", PASSWORD,
                ).redirectErrorStream(true).start()
                val output = made.inputStream.bufferedReader().readText()
                assertEquals(output, 0, made.waitFor())
            }
        }

        @AfterClass
        @JvmStatic
        fun dropKeys() {
            dir.deleteRecursively()
        }

        private fun context(keysOf: String?): SSLContext {
            val keyManagers = keysOf?.let { name ->
                val store = KeyStore.getInstance("PKCS12")
                File(dir, "$name.p12").inputStream().use { store.load(it, PASSWORD.toCharArray()) }
                KeyManagerFactory.getInstance(KeyManagerFactory.getDefaultAlgorithm())
                    .apply { init(store, PASSWORD.toCharArray()) }.keyManagers
            }
            return SSLContext.getInstance("TLS").apply { init(keyManagers, arrayOf(TrustAll), null) }
        }
    }
}
