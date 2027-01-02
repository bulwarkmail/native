package com.anonymous.bulwarkmobile

import com.anonymous.bulwarkmobile.BulwarkPushJobService.Companion.JobAttempt
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class BulwarkPushJobServiceTest {
    @Test
    fun `never combines expedited and persisted flags on Android 12+`() {
        val attempts = BulwarkPushJobService.scheduleAttempts(31)
        assertEquals(
            listOf(
                JobAttempt(expedited = true, persisted = false),
                JobAttempt(expedited = false, persisted = true),
                JobAttempt(expedited = false, persisted = false),
            ),
            attempts,
        )
        assertTrue(attempts.none { it.expedited && it.persisted })
    }

    @Test
    fun `uses persisted regular job first on Android 8-11`() {
        assertEquals(
            listOf(
                JobAttempt(expedited = false, persisted = true),
                JobAttempt(expedited = false, persisted = false),
            ),
            BulwarkPushJobService.scheduleAttempts(30),
        )
    }

    @Test
    fun `falls back to a persisted regular job when expedited is refused or throws`() {
        val seen = mutableListOf<JobAttempt>()
        val scheduled = BulwarkPushJobService.scheduleWithFallback(31) { attempt ->
            seen.add(attempt)
            if (attempt.expedited) throw IllegalArgumentException("expedited quota refused")
            attempt.persisted
        }
        assertTrue(scheduled)
        assertEquals(
            listOf(
                JobAttempt(expedited = true, persisted = false),
                JobAttempt(expedited = false, persisted = true),
            ),
            seen,
        )
    }

    @Test
    fun `falls back to a non-persisted regular job when persisted also fails`() {
        val seen = mutableListOf<JobAttempt>()
        val scheduled = BulwarkPushJobService.scheduleWithFallback(31) { attempt ->
            seen.add(attempt)
            !attempt.expedited && !attempt.persisted
        }
        assertTrue(scheduled)
        assertEquals(3, seen.size)
    }

    @Test
    fun `returns false when every scheduling attempt is refused`() {
        assertFalse(BulwarkPushJobService.scheduleWithFallback(31) { false })
    }
}
