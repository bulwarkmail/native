package com.anonymous.bulwarkmobile

import java.net.InetAddress
import java.net.Socket
import java.security.MessageDigest
import java.security.MessageDigestSpi
import java.security.Provider
import java.security.SecureRandom
import java.security.Security
import javax.net.ssl.HttpsURLConnection
import javax.net.ssl.KeyManager
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLContextSpi
import javax.net.ssl.SSLSocketFactory
import javax.net.ssl.TrustManager
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotSame
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

/**
 * A fake provider stands in for Conscrypt. Like Conscrypt it offers more than
 * TLS (here a SHA-256 digest); only its SSLContext may reach the process.
 */
class PostQuantumTlsTest {
    @Suppress("DEPRECATION")
    private val fake = object : Provider("FakeConscrypt", 1.0, "test") {
        init {
            put("SSLContext.TLS", FakeSslContext::class.java.name)
            put("SSLContext.Default", FakeSslContext::class.java.name)
            put("MessageDigest.SHA-256", FakeDigest::class.java.name)
        }
    }
    private val warnings = mutableListOf<String>()
    private val warn: (String, Throwable?) -> Unit = { message, _ -> warnings += message }
    private lateinit var providersBefore: List<String>
    private lateinit var httpsDefaultBefore: SSLSocketFactory

    @Before
    fun remember() {
        providersBefore = Security.getProviders().map { it.name }
        httpsDefaultBefore = HttpsURLConnection.getDefaultSSLSocketFactory()
    }

    @After
    fun restore() {
        Security.removeProvider(PostQuantumTls.NAME)
        HttpsURLConnection.setDefaultSSLSocketFactory(httpsDefaultBefore)
    }

    @Test
    fun `the wrapper offers only the SSLContext services of the wrapped provider`() {
        val wrapper = TlsOnlyProvider(fake)
        assertSame(fake, wrapper.getService("SSLContext", "TLS")?.provider)
        assertNull(wrapper.getService("MessageDigest", "SHA-256"))
        assertEquals(setOf("SSLContext"), wrapper.services.map { it.type }.toSet())
    }

    @Test
    fun `install puts the wrapper first and TLS lookups get the wrapped provider`() {
        assertTrue(PostQuantumTls.install({ fake }, warn, sdkInt = 34))
        val first = Security.getProviders()[0]
        assertTrue(first is TlsOnlyProvider)
        assertEquals(PostQuantumTls.NAME, first.name)
        assertSame(fake, SSLContext.getInstance("TLS").provider)
        assertTrue(HttpsURLConnection.getDefaultSSLSocketFactory() is FakeSocketFactory)
        assertEquals(emptyList<String>(), warnings)
    }

    @Test
    fun `from Android 8 HttpsURLConnection gets the bundled TLS by default`() {
        assertTrue(PostQuantumTls.install({ fake }, warn, sdkInt = 26))
        assertTrue(HttpsURLConnection.getDefaultSSLSocketFactory() is FakeSocketFactory)
    }

    @Test
    fun `below Android 8 HttpsURLConnection keeps the platform's default`() {
        assertTrue(PostQuantumTls.install({ fake }, warn, sdkInt = 25))
        assertSame(fake, SSLContext.getInstance("TLS").provider)
        assertSame(httpsDefaultBefore, HttpsURLConnection.getDefaultSSLSocketFactory())
    }

    @Test
    fun `every other lookup skips it`() {
        assertTrue(PostQuantumTls.install({ fake }, warn, sdkInt = 34))
        assertNotSame(fake, MessageDigest.getInstance("SHA-256").provider)
    }

    @Test
    fun `a library that fails to load leaves everything as it was`() {
        for (error in listOf(UnsatisfiedLinkError("no libconscrypt_jni"), NoClassDefFoundError("org/conscrypt/NativeCrypto"))) {
            assertFalse(PostQuantumTls.install({ throw error }, warn, sdkInt = 34))
            assertEquals(providersBefore, Security.getProviders().map { it.name })
            assertSame(httpsDefaultBefore, HttpsURLConnection.getDefaultSSLSocketFactory())
        }
        assertEquals(2, warnings.size)
    }

    @Test
    fun `a second install reports that it did nothing`() {
        assertTrue(PostQuantumTls.install({ fake }, warn, sdkInt = 34))
        assertFalse(PostQuantumTls.install({ fake }, warn, sdkInt = 34))
        assertEquals(1, Security.getProviders().count { it.name == PostQuantumTls.NAME })
        assertEquals(1, warnings.size)
    }
}

class FakeSslContext : SSLContextSpi() {
    private val real = SSLContext.getInstance("TLS", "SunJSSE").apply { init(null, null, null) }
    override fun engineInit(km: Array<out KeyManager>?, tm: Array<out TrustManager>?, sr: SecureRandom?) = real.init(km, tm, sr)
    override fun engineGetSocketFactory(): SSLSocketFactory = FakeSocketFactory(real.socketFactory)
    override fun engineGetServerSocketFactory() = real.serverSocketFactory
    override fun engineCreateSSLEngine() = real.createSSLEngine()
    override fun engineCreateSSLEngine(host: String?, port: Int) = real.createSSLEngine(host, port)
    override fun engineGetServerSessionContext() = real.serverSessionContext
    override fun engineGetClientSessionContext() = real.clientSessionContext
}

class FakeSocketFactory(private val real: SSLSocketFactory) : SSLSocketFactory() {
    override fun getDefaultCipherSuites(): Array<String> = real.defaultCipherSuites
    override fun getSupportedCipherSuites(): Array<String> = real.supportedCipherSuites
    override fun createSocket(s: Socket?, host: String?, port: Int, autoClose: Boolean): Socket = real.createSocket(s, host, port, autoClose)
    override fun createSocket(host: String?, port: Int): Socket = real.createSocket(host, port)
    override fun createSocket(host: String?, port: Int, localHost: InetAddress?, localPort: Int): Socket = real.createSocket(host, port, localHost, localPort)
    override fun createSocket(host: InetAddress?, port: Int): Socket = real.createSocket(host, port)
    override fun createSocket(address: InetAddress?, port: Int, localAddress: InetAddress?, localPort: Int): Socket = real.createSocket(address, port, localAddress, localPort)
}

class FakeDigest : MessageDigestSpi() {
    override fun engineUpdate(input: Byte) = Unit
    override fun engineUpdate(input: ByteArray, offset: Int, len: Int) = Unit
    override fun engineDigest() = ByteArray(32)
    override fun engineReset() = Unit
}
