package com.anonymous.bulwarkmobile

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import kotlin.concurrent.thread

class OAuthRefreshCoordinatorTest {
    @Test
    fun serializesConcurrentHoldersForSameKey() {
        val coordinator = OAuthRefreshCoordinator()
        val inFlight = AtomicInteger(0)
        val maxObserved = AtomicInteger(0)
        val done = CountDownLatch(2)

        repeat(2) {
            thread {
                try {
                    coordinator.withLock("acc-1", waitMs = 2_000L, onTimeout = { }) {
                        val active = inFlight.incrementAndGet()
                        maxObserved.updateAndGet { maxOf(it, active) }
                        Thread.sleep(60L)
                        inFlight.decrementAndGet()
                    }
                } finally {
                    done.countDown()
                }
            }
        }

        assertTrue(done.await(3, TimeUnit.SECONDS))
        assertEquals(1, maxObserved.get())
    }

    @Test
    fun expiresStaleLeaseSoReloadCannotDeadlock() {
        var now = 1_000L
        val coordinator = OAuthRefreshCoordinator(clock = { now })

        val first = coordinator.acquire("acc-1", waitMs = 0L, leaseMs = 500L)
        assertNotNull(first)
        assertNull(coordinator.acquire("acc-1", waitMs = 0L, leaseMs = 500L))

        now = 1_500L
        val second = coordinator.acquire("acc-1", waitMs = 0L, leaseMs = 500L)
        assertNotNull(second)
        assertFalse(coordinator.release("acc-1", first!!))
        assertTrue(coordinator.release("acc-1", second!!))
    }

    @Test
    fun ignoresMismatchedLeaseId() {
        val coordinator = OAuthRefreshCoordinator()
        val lease = coordinator.acquire("acc-1", waitMs = 0L, leaseMs = 5_000L)
        assertNotNull(lease)
        assertFalse(coordinator.release("acc-1", "wrong-lease-id"))
        assertNull(coordinator.acquire("acc-1", waitMs = 0L, leaseMs = 5_000L))
        assertTrue(coordinator.release("acc-1", lease!!))
        assertNotNull(coordinator.acquire("acc-1", waitMs = 0L, leaseMs = 5_000L))
    }
}
