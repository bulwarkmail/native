import React from 'react';
import LoginNotice from './LoginNotice';
import { useLocaleStore } from '../../stores/locale-store';

/** DNS can be forged: shown wherever a server it named outside the email
 *  domain is about to get the sign-in. */
export default function DnsWarning({ domain, host }: { domain: string; host: string }) {
  const t = useLocaleStore((s) => s.t);
  return (
    <LoginNotice
      title={t('login.mobile.dns_warning_title', 'Do you know this server?')}
      detail={t('login.mobile.dns_warning_detail', 'Finding {host} involved a server outside {domain}. Continue only if you recognise {host}, for example from your mail provider.', { domain, host })}
    />
  );
}
