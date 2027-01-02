package com.anonymous.bulwarkmobile

import android.app.job.JobInfo
import android.app.job.JobParameters
import android.app.job.JobScheduler
import android.app.job.JobService
import android.content.ComponentName
import android.content.Context
import android.os.Build
import android.os.Bundle
import android.os.PersistableBundle
import android.os.SystemClock
import android.util.Log
import com.facebook.react.bridge.ReactContext
import com.facebook.react.jstasks.HeadlessJsTaskConfig
import com.facebook.react.jstasks.HeadlessJsTaskContext
import com.facebook.react.jstasks.HeadlessJsTaskEventListener
import java.util.concurrent.ConcurrentHashMap

/**
 * Runs the BulwarkPushTask headless JS task from a JobScheduler job.
 *
 * A push normally starts BulwarkPushTaskService, but Android 8+ only lets a
 * background app start a service while it is temporarily allowlisted, which a
 * high-priority FCM message does. FCM delivers some messages at normal
 * priority anyway (it downgrades apps whose high-priority pushes rarely end in
 * a notification), and a UnifiedPush distributor may not raise the app at all.
 * The service start then throws, so the push is handed to this job instead:
 * expedited on Android 12+, where it runs right away while the app has
 * expedited-job quota and as a regular job after that, and a regular job on
 * Android 8-11. It needs no new dependency and ends in the same notification
 * as the service path.
 */
class BulwarkPushJobService : JobService(), HeadlessJsTaskEventListener {
    private class RunningTask(val params: JobParameters, val startedAt: Long)

    private val running = ConcurrentHashMap<Int, RunningTask>()
    private val activeJobs = ConcurrentHashMap.newKeySet<Int>()
    private var taskContext: HeadlessJsTaskContext? = null

    override fun onStartJob(params: JobParameters): Boolean {
        activeJobs.add(params.jobId)
        val config = BulwarkPushTaskService.taskConfig(Bundle(params.extras))
        // JobService callbacks run on the main thread, where HeadlessJs wants to be called.
        HeadlessJs.withReadyReactContext(application) {
            if (!activeJobs.contains(params.jobId)) return@withReadyReactContext
            startTask(it, config, params)
        }
        return true
    }

    // Reschedule if the system stops the job before the JS task finishes;
    // notified-id deduplication ensures an already posted message is not duplicated.
    override fun onStopJob(params: JobParameters): Boolean {
        activeJobs.remove(params.jobId)
        running.values.removeIf { it.params.jobId == params.jobId }
        return true
    }

    override fun onDestroy() {
        activeJobs.clear()
        taskContext?.removeTaskEventListener(this)
        super.onDestroy()
    }

    override fun onHeadlessJsTaskStart(taskId: Int) = Unit

    override fun onHeadlessJsTaskFinish(taskId: Int) {
        val task = running.remove(taskId) ?: return
        activeJobs.remove(task.params.jobId)
        val ms = SystemClock.elapsedRealtime() - task.startedAt
        Log.i(TAG, "Push task $taskId from job ${task.params.jobId} finished after $ms ms")
        jobFinished(task.params, false)
    }

    private fun startTask(context: ReactContext, config: HeadlessJsTaskConfig, params: JobParameters) {
        val tasks = HeadlessJsTaskContext.getInstance(context)
        if (taskContext !== tasks) {
            taskContext?.removeTaskEventListener(this)
            tasks.addTaskEventListener(this)
            taskContext = tasks
        }
        HeadlessJs.startTask(
            tasks,
            config,
            onStarted = { taskId -> running[taskId] = RunningTask(params, SystemClock.elapsedRealtime()) },
            onRefused = { e ->
                // The app came to the foreground since the push arrived and
                // syncs on its own there.
                activeJobs.remove(params.jobId)
                Log.i(TAG, "Push job ${params.jobId} skipped: ${e.message}")
                jobFinished(params, false)
            },
        )
    }

    companion object {
        private const val TAG = "BulwarkPush"

        // A block of job ids for push jobs, one per push that is waiting or
        // running. A pending job with the same id would be replaced (and a
        // running one stopped), so each push takes a free id. Covers all 50
        // signed-in accounts with headroom while staying under Android's
        // 100-job cap; 0x42554c00..0x42554c3f ("BUL\0") is unused elsewhere.
        private const val JOB_ID_BASE = 0x42554c00
        private const val JOB_ID_COUNT = 64

        internal data class JobAttempt(val expedited: Boolean, val persisted: Boolean)

        // Android 12+ throws IllegalArgumentException if setExpedited(true) and
        // setPersisted(true) are combined on the same JobInfo. Try expedited
        // first without persistence, then fall back to a persisted regular job
        // (and a non-persisted regular job if persistence is refused).
        internal fun scheduleAttempts(sdkInt: Int): List<JobAttempt> =
            if (sdkInt >= Build.VERSION_CODES.S) {
                listOf(
                    JobAttempt(expedited = true, persisted = false),
                    JobAttempt(expedited = false, persisted = true),
                    JobAttempt(expedited = false, persisted = false),
                )
            } else {
                listOf(
                    JobAttempt(expedited = false, persisted = true),
                    JobAttempt(expedited = false, persisted = false),
                )
            }

        internal fun scheduleWithFallback(
            sdkInt: Int,
            submit: (JobAttempt) -> Boolean,
        ): Boolean = scheduleAttempts(sdkInt).any { attempt ->
            runCatching { submit(attempt) }.getOrDefault(false)
        }

        /** Schedules the push task as a job. Returns false if no job could be scheduled. */
        @Synchronized
        fun schedule(context: Context, data: Map<String, String>): Boolean = try {
            val scheduler = context.getSystemService(JobScheduler::class.java)
            val busy = scheduler.allPendingJobs.mapTo(HashSet()) { it.id }
            val jobId = (JOB_ID_BASE until JOB_ID_BASE + JOB_ID_COUNT).firstOrNull { it !in busy }
            if (jobId == null) {
                // Every slot holds a push that has not finished yet; any of
                // them fetches the same new mail.
                Log.w(TAG, "Push not scheduled: $JOB_ID_COUNT push jobs already pending")
                false
            } else {
                val extras = PersistableBundle().apply {
                    for ((key, value) in data) putString(key, value)
                }
                val scheduled = scheduleWithFallback(Build.VERSION.SDK_INT) { attempt ->
                    val job = JobInfo.Builder(jobId, ComponentName(context, BulwarkPushJobService::class.java))
                        .setExtras(extras)
                        .setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY)
                        .apply {
                            if (attempt.persisted) setPersisted(true)
                            if (attempt.expedited && Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) setExpedited(true)
                        }
                        .build()
                    scheduler.schedule(job) == JobScheduler.RESULT_SUCCESS
                }
                Log.i(TAG, "Push job $jobId scheduled: $scheduled")
                scheduled
            }
        } catch (e: Exception) {
            Log.w(TAG, "Push job could not be scheduled", e)
            false
        }
    }
}
