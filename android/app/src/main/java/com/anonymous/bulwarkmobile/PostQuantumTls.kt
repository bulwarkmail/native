package com.anonymous.bulwarkmobile

import android.os.Build
import android.util.Log
import java.security.Provider
import java.security.Security
import javax.net.ssl.HttpsURLConnection
import javax.net.ssl.SSLContext
import org.conscrypt.Conscrypt

/**
 * Puts the Conscrypt the app bundles in front of the platform's for TLS, so
 * the app's connections offer the hybrid post-quantum key exchange
 * X25519MLKEM768 (Conscrypt 2.7.0 and later do by default). The platform's
 * Conscrypt doesn't offer it on the Android versions people run.
 *
 * Only `SSLContext` comes from the bundled library. That reaches every client
 * that takes its context from `SSLContext.getInstance("TLS")` or the default
 * context: React Native's OkHttp clients, the ones Expo modules and the push
 * fetcher build themselves, and HttpsURLConnection through the default socket
 * factory set here. Every other algorithm (Cipher, Signature, KeyFactory,
 * SecureRandom, AndroidKeyStore) still comes from the platform, so
 * SecureStore and the stored credentials work as before. A library that sets
 * its own socket factory, or adds a provider in front of this one (Google
 * Play services' ProviderInstaller), takes TLS back for its connections.
 *
 * Certificates are checked as before: Conscrypt on Android registers no trust
 * manager of its own, so it takes the platform's default one, which follows
 * the network security config (system and user CAs).
 *
 * When the native library can't load (an ABI the APK doesn't carry, a vendor
 * ROM), nothing is installed and the app connects through the platform's TLS.
 */
object PostQuantumTls {
    /** The provider's name, also the log tag. */
    const val NAME = "BulwarkTls"

    /**
     * Call once, before anything opens a connection. Returns whether the
     * bundled TLS is in place.
     */
    fun install(
        newProvider: () -> Provider = Conscrypt::newProvider,
        warn: (String, Throwable?) -> Unit = { message, e -> Log.w(NAME, message, e) },
        sdkInt: Int = Build.VERSION.SDK_INT,
    ): Boolean {
        val provider = try {
            TlsOnlyProvider(newProvider())
        } catch (e: Throwable) {
            warn("Bundled Conscrypt unavailable, using the platform's TLS", e)
            return false
        }
        val position = Security.insertProviderAt(provider, 1)
        if (position != 1) {
            // -1: a provider with this name is there already (a second call).
            warn("TLS provider not first (position $position)", null)
            return false
        }
        // On API 24 to 26 HttpsURLConnection's default factory is the
        // platform's class that security.properties names. On 32, 34 and 36
        // it came from the default SSLContext (the bundled one once this
        // provider is first), which the first SSLContext.getDefault() call
        // caches for good. Setting the default here makes HttpsURLConnection
        // use the bundled TLS on every version from 26. Not below 26: the
        // platform's HTTP code caps HttpsURLConnection at TLS 1.2 there,
        // which has no post-quantum group.
        if (sdkInt >= Build.VERSION_CODES.O) {
            try {
                HttpsURLConnection.setDefaultSSLSocketFactory(SSLContext.getInstance("Default").socketFactory)
            } catch (e: Throwable) {
                warn("HttpsURLConnection keeps the platform's TLS", e)
            }
        }
        return true
    }
}

/**
 * Offers only the `SSLContext` services of [conscrypt]. Lookups of anything
 * else fall through to the next provider, as if this one weren't there.
 */
@Suppress("DEPRECATION")
internal class TlsOnlyProvider(private val conscrypt: Provider) :
    Provider(PostQuantumTls.NAME, 1.0, "TLS from the bundled Conscrypt") {

    override fun getService(type: String, algorithm: String): Service? =
        if (type == SSL_CONTEXT) conscrypt.getService(type, algorithm) else null

    override fun getServices(): Set<Service> =
        conscrypt.services.filterTo(LinkedHashSet()) { it.type == SSL_CONTEXT }

    private companion object {
        const val SSL_CONTEXT = "SSLContext"
    }
}
