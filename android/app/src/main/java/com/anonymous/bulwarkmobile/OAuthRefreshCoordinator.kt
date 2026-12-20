package com.anonymous.bulwarkmobile

import java.util.UUID

/**
 * Per-account lease lock shared between Android's native push fetcher and the
 * Hermes JS runtime so both never spend the same rotating OAuth refresh token
 * at the same time (#176). Leases expire automatically so a JS reload or crash
 * cannot deadlock native push.
 */
class OAuthRefreshCoordinator(
    private val clock: () -> Long = System::currentTimeMillis,
) {
    private data class Lease(val id: String, val expiresAtMs: Long)

    private val lock = Object()
    private val leases = HashMap<String, Lease>()

    fun acquire(
        key: String,
        waitMs: Long = DEFAULT_WAIT_MS,
        leaseMs: Long = DEFAULT_LEASE_MS,
    ): String? {
        val safeWaitMs = waitMs.coerceAtLeast(0L)
        val safeLeaseMs = leaseMs.coerceAtLeast(1L)
        val deadlineMs = clock() + safeWaitMs
        synchronized(lock) {
            while (true) {
                val now = clock()
                val existing = leases[key]
                if (existing == null || existing.expiresAtMs <= now) {
                    val id = UUID.randomUUID().toString()
                    leases[key] = Lease(id = id, expiresAtMs = now + safeLeaseMs)
                    return id
                }
                val remaining = minOf(deadlineMs - now, existing.expiresAtMs - now)
                if (remaining <= 0L) {
                    return null
                }
                try {
                    lock.wait(remaining)
                } catch (_: InterruptedException) {
                    Thread.currentThread().interrupt()
                    return null
                }
            }
        }
    }

    fun release(key: String, leaseId: String): Boolean {
        synchronized(lock) {
            val existing = leases[key] ?: return false
            if (existing.id != leaseId) return false
            leases.remove(key)
            lock.notifyAll()
            return true
        }
    }

    inline fun <T> withLock(
        key: String,
        waitMs: Long = DEFAULT_WAIT_MS,
        leaseMs: Long = DEFAULT_LEASE_MS,
        onTimeout: () -> T,
        block: () -> T,
    ): T {
        val leaseId = acquire(key, waitMs, leaseMs) ?: return onTimeout()
        try {
            return block()
        } finally {
            release(key, leaseId)
        }
    }

    companion object {
        const val DEFAULT_WAIT_MS = 15_000L
        const val DEFAULT_LEASE_MS = 30_000L

        private val shared = OAuthRefreshCoordinator()

        fun acquire(
            key: String,
            waitMs: Long = DEFAULT_WAIT_MS,
            leaseMs: Long = DEFAULT_LEASE_MS,
        ): String? = shared.acquire(key, waitMs, leaseMs)

        fun release(key: String, leaseId: String): Boolean = shared.release(key, leaseId)

        inline fun <T> withLock(
            key: String,
            waitMs: Long = DEFAULT_WAIT_MS,
            leaseMs: Long = DEFAULT_LEASE_MS,
            onTimeout: () -> T,
            block: () -> T,
        ): T {
            val leaseId = acquire(key, waitMs, leaseMs) ?: return onTimeout()
            try {
                return block()
            } finally {
                release(key, leaseId)
            }
        }
    }
}
