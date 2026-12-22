import { NativeModules, Platform } from 'react-native';

/**
 * Whether calendar reminders can be set as exact alarms (Android). Without
 * them expo-notifications sets an inexact alarm, and Android delays the
 * reminder by minutes. The GitHub build holds USE_EXACT_ALARM, granted at
 * install; the Play build asks for SCHEDULE_EXACT_ALARM, which Android 14+
 * leaves off until the user allows "Alarms & reminders". Native side:
 * android/.../BulwarkAlarmsModule.kt.
 */

interface AlarmsModule {
  canScheduleExactAlarms(): Promise<boolean>;
  openExactAlarmSettings(): Promise<boolean>;
}

function alarmsModule(): AlarmsModule | null {
  if (Platform.OS !== 'android') return null;
  return (NativeModules?.BulwarkAlarms as AlarmsModule | undefined) ?? null;
}

/** True or false on Android; null where it doesn't apply or can't be known. */
export async function exactAlarmsAllowed(): Promise<boolean | null> {
  const native = alarmsModule();
  if (!native) return null;
  try {
    return (await native.canScheduleExactAlarms()) === true;
  } catch {
    return null;
  }
}

/** Opens the system page where the user allows exact alarms; false when it couldn't. */
export async function openExactAlarmSettings(): Promise<boolean> {
  const native = alarmsModule();
  if (!native) return false;
  try {
    return (await native.openExactAlarmSettings()) === true;
  } catch {
    return false;
  }
}
