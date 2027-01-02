import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

// Android push job scheduling (BulwarkPushJobService.kt + AndroidManifest.xml):
// - On Android 12+ (API 31), JobInfo.Builder throws IllegalArgumentException if
//   setExpedited(true) and setPersisted(true) are combined on the same job.
// - Expedited is tried first without setPersisted(true); if refused or it throws,
//   scheduling falls back to a persisted regular job (with RECEIVE_BOOT_COMPLETED),
//   then a non-persisted regular job.
// - Slot selection is synchronized and an interrupted job is rescheduled (onStopJob returns true).

const jobService = fs.readFileSync(
  path.resolve(__dirname, '../../../android/app/src/main/java/com/anonymous/bulwarkmobile/BulwarkPushJobService.kt'),
  'utf8',
);
const manifest = fs.readFileSync(
  path.resolve(__dirname, '../../../android/app/src/main/AndroidManifest.xml'),
  'utf8',
);

describe('Android push job fallback wiring', () => {
  it('declares RECEIVE_BOOT_COMPLETED so persisted fallback jobs are accepted by Android', () => {
    expect(manifest).toContain('android.permission.RECEIVE_BOOT_COMPLETED');
  });

  it('falls back from expedited (non-persisted) to persisted regular job without combining both flags', () => {
    expect(jobService).toContain('@Synchronized');
    expect(jobService).toContain('JobAttempt(expedited = true, persisted = false)');
    expect(jobService).toContain('JobAttempt(expedited = false, persisted = true)');
    expect(jobService).toContain('JobAttempt(expedited = false, persisted = false)');
    expect(jobService).toContain('if (attempt.persisted) setPersisted(true)');
    expect(jobService).toContain('if (attempt.expedited && Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) setExpedited(true)');
    expect(jobService).toContain('scheduleWithFallback(');
  });

  it('reschedules an interrupted job and ignores late React context callbacks for stopped jobs', () => {
    const onStop = jobService.slice(jobService.indexOf('override fun onStopJob'), jobService.indexOf('override fun onDestroy'));
    expect(onStop).toContain('activeJobs.remove(params.jobId)');
    expect(onStop).toContain('return true');
    const onStart = jobService.slice(jobService.indexOf('override fun onStartJob'), jobService.indexOf('override fun onStopJob'));
    expect(onStart).toContain('activeJobs.add(params.jobId)');
    expect(onStart).toContain('if (!activeJobs.contains(params.jobId)) return@withReadyReactContext');
  });
});
