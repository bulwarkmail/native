import { prefetchMessage } from './email-detail-cache';
import { attachNotificationOpenPromise } from './notification-launch';
import {
  notificationTapJmapAccountId,
  pushedBodySource,
  seedEmailFromNotificationTap,
  type NotificationTapPayload,
} from './push-notifications';

export function prefetchNotificationMessage(payload: NotificationTapPayload): string | undefined {
  const jmapAccountId = notificationTapJmapAccountId(payload);
  const loading = prefetchMessage(seedEmailFromNotificationTap(payload), jmapAccountId, {
    skipOfflineWait: true,
    pushed: pushedBodySource(payload),
  });
  attachNotificationOpenPromise(loading);
  return jmapAccountId;
}
