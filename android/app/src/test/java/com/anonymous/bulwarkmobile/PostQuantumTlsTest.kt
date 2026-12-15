package com.anonymous.bulwarkmobile

import java.security.MessageDigest
import java.security.MessageDigestSpi
import java.security.Provider
import java.security.SecureRandom
import java.security.Security
import javax.net.ssl.KeyManager
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLContextSpi
import javax.net.ssl.TrustManager
import org.junit.After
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
            put("MessageDigest.SHA-256", FakeDigest::class.java.name)
        }
    }
    private val wrapper = TlsOnlyProvider(fake)

    @Before
    fun install() {
        assertTrue(Security.insertProviderAt(wrapper, 1) > 0)
    }

    @After
    fun remove() {
        Security.removeProvider(wrapper.name)
    }

    @Test
    fun `offers only the SSLContext services of the wrapped provider`() {
        assertSame(fake, wrapper.getService("SSLContext", "TLS")?.provider)
        assertNull(wrapper.getService("MessageDigest", "SHA-256"))
        assertTrue(wrapper.services.map { it.type } == listOf("SSLContext"))
    }

    @Test
    fun `TLS lookups get the wrapped provider`() {
        assertSame(fake, SSLContext.getInstance("TLS").provider)
    }

    @Test
    fun `every other lookup skips it`() {
        assertNotSame(fake, MessageDigest.getInstance("SHA-256").provider)
    }
}

class FakeSslContext : SSLContextSpi() {
    private val real = SSLContext.getInstance("TLS", "SunJSSE")
    override fun engineInit(km: Array<out KeyManager>?, tm: Array<out TrustManager>?, sr: SecureRandom?) = real.init(km, tm, sr)
    override fun engineGetSocketFactory() = real.socketFactory
    override fun engineGetServerSocketFactory() = real.serverSocketFactory
    override fun engineCreateSSLEngine() = real.createSSLEngine()
    override fun engineCreateSSLEngine(host: String?, port: Int) = real.createSSLEngine(host, port)
    override fun engineGetServerSessionContext() = real.serverSessionContext
    override fun engineGetClientSessionContext() = real.clientSessionContext
}

class FakeDigest : MessageDigestSpi() {
    override fun engineUpdate(input: Byte) = Unit
    override fun engineUpdate(input: ByteArray, offset: Int, len: Int) = Unit
    override fun engineDigest() = ByteArray(32)
    override fun engineReset() = Unit
}
