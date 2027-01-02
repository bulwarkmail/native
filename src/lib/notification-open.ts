import { prefetchMessage, savedCopyRead } from './email-detail-cache';
import { attachNotificationOpenPromise } from './notification-launch';
import {
  notificationTapJmapAccountId,
  pushedBodySource,
  seedEmailFromNotificationTap,
  type NotificationTapPayload,
} from './push-notifications';

const SAVED_COPY_MAX_WAIT_MS = 300;

export function prefetchNotificationMessage(payload: NotificationTapPayload): string | undefined {
  const jmapAccountId = notificationTapJmapAccountId(payload);
  const loading = prefetchMessage(seedEmailFromNotificationTap(payload), jmapAccountId, {
    skipOfflineWait: true,
    pushed: pushedBodySource(payload),
  });
  attachNotificationOpenPromise(loading);
  return jmapAccountId;
}

export async function savedCopyShown(payload: NotificationTapPayload, jmapAccountId: string | undefined): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    savedCopyRead(payload.emailId, jmapAccountId),
    new Promise<void>((resolve) => { timer = setTimeout(resolve, SAVED_COPY_MAX_WAIT_MS); }),
  ]);
  clearTimeout(timer);
}
