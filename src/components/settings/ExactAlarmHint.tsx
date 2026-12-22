import React from 'react';
import { AppState } from 'react-native';
import Button from '../Button';
import { SettingItem } from './settings-section';
import { useLocaleStore } from '../../stores/locale-store';
import { exactAlarmsAllowed, openExactAlarmSettings } from '../../lib/exact-alarms';

/**
 * Calendar reminders come minutes late without exact alarms. The GitHub build
 * has them from install; the Play build on Android 14+ needs the user to allow
 * "Alarms & reminders", so this offers the way there while it is off. Read
 * again when the app comes back to the front: the reminders are scheduled
 * again then too (calendar-notifications, isStaleInexact).
 */
export function ExactAlarmHint() {
  const t = useLocaleStore((s) => s.t);
  const [allowed, setAllowed] = React.useState<boolean | null>(null);

  React.useEffect(() => {
    let active = true;
    const check = () => {
      void exactAlarmsAllowed().then((value) => {
        if (active) setAllowed(value);
      });
    };
    check();
    const sub = AppState.addEventListener('change', (state) => {
      if (state === 'active') check();
    });
    return () => {
      active = false;
      sub.remove();
    };
  }, []);

  if (allowed !== false) return null;
  return (
    <SettingItem
      label={t('settings.notifications.calendar.exact_alarms', 'Reminders on time')}
      description={t(
        'settings.notifications.calendar.exact_alarms_desc',
        'Android may deliver reminders a few minutes late. Allow "Alarms & reminders" for this app so they come on time.',
      )}
    >
      <Button variant="outline" size="sm" onPress={() => void openExactAlarmSettings()}>
        {t('settings.notifications.calendar.exact_alarms_allow', 'Allow')}
      </Button>
    </SettingItem>
  );
}
