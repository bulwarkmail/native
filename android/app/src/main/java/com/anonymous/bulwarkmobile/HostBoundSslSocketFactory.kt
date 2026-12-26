package com.anonymous.bulwarkmobile

import java.net.IDN
import java.net.InetAddress
import java.net.Socket
import java.util.Locale
import javax.net.ssl.SSLSocketFactory

/** The client certificate the user picked, and the server it was picked for. */
data class ClientCertificate(val alias: String, val host: String)

/**
 * Presents the client certificate to one host only.
 *
 * The decision falls where the TLS socket is made, not where the request is:
 * a client that follows a redirect opens a socket for the new host here too,
 * and gets one without the certificate. A socket made for an address without
 * a host name never has it, and unconnected sockets are not offered, because
 * their host isn't known.
 */
class HostBoundSslSocketFactory(
    host: String,
    private val withCertificate: SSLSocketFactory,
    private val plain: SSLSocketFactory,
) : SSLSocketFactory() {
    private val host = normalizedHost(host)

    private fun factoryFor(host: String?): SSLSocketFactory =
        if (!host.isNullOrBlank() && normalizedHost(host) == this.host) withCertificate else plain

    override fun createSocket(socket: Socket?, host: String?, port: Int, autoClose: Boolean): Socket =
        factoryFor(host).createSocket(socket, host, port, autoClose)

    override fun createSocket(host: String?, port: Int): Socket = factoryFor(host).createSocket(host, port)

    override fun createSocket(host: String?, port: Int, localHost: InetAddress?, localPort: Int): Socket =
        factoryFor(host).createSocket(host, port, localHost, localPort)

    override fun createSocket(host: InetAddress?, port: Int): Socket = plain.createSocket(host, port)

    override fun createSocket(address: InetAddress?, port: Int, localAddress: InetAddress?, localPort: Int): Socket =
        plain.createSocket(address, port, localAddress, localPort)

    override fun getDefaultCipherSuites(): Array<String> = plain.defaultCipherSuites

    override fun getSupportedCipherSuites(): Array<String> = plain.supportedCipherSuites

    companion object {
        /** Lower case, without the brackets of an IPv6 address, an international name in its ASCII form. */
        internal fun normalizedHost(host: String): String {
            val bare = host.trim().removeSurrounding("[", "]")
            val ascii = try {
                IDN.toASCII(bare, IDN.ALLOW_UNASSIGNED)
            } catch (_: IllegalArgumentException) {
                bare
            }
            return ascii.lowercase(Locale.ROOT)
        }
    }
}
