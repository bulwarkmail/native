import { PixelRatio } from 'react-native';
import type { Email } from '../api/types';
import { useContactsStore } from '../stores/contacts-store';
import { useLocaleStore } from '../stores/locale-store';
import { useSettingsStore } from '../stores/settings-store';
import { resolvePalette, useColors, useResolvedTheme } from '../theme/colors';
import { useTypography } from '../theme/dynamic';
import { typography } from '../theme/tokens';
import { useHasContacts } from './capabilities';
import { pickEmailBody, selectRenderableHtml } from './email-body';
import { bodyDocument } from './email-body-document';
import { senderVerificationOf } from './email-headers';
import { plainTextReading } from './html-to-readable-text';
import { mailTextFactor, readingLayout } from './mail-reading';
import { readerBlocksRemoteContent, useRemoteContentBlockedByOrg } from './remote-content-lock';
import { isSenderContentTrusted, isTrustedSendersSyncOn } from './trusted-senders';
import { useLayout } from './use-layout';
import { useStableHandler } from './use-stable-handler';

const NO_CID_MAP = {};

/** Builds the cached document EmailBodyView shows; its inputs must match the ones there to be reused. */
export function usePrepareBody(): (email: Email, accountId?: string) => void {
  const c = useColors();
  const resolvedTheme = useResolvedTheme();
  const dyn = useTypography();
  const layout = useLayout();
  const blockedByOrg = useRemoteContentBlockedByOrg();
  const hasContacts = useHasContacts();

  return useStableHandler((email: Email, accountId?: string) => {
    const settings = useSettingsStore.getState();
    const t = useLocaleStore.getState().t;
    const picked = pickEmailBody(email);
    const formattedHtml = selectRenderableHtml(picked);
    const plainText = settings.plainTextMode ? plainTextReading({ html: formattedHtml, text: picked.text }) : null;
    const rawHtml = plainText !== null ? null : formattedHtml;
    const trusted = senderVerificationOf(email) === null && isSenderContentTrusted(email.from?.[0]?.email, {
      isLocallyTrusted: settings.isSenderTrusted,
      syncEnabled: isTrustedSendersSyncOn(settings.trustedSendersAddressBook, hasContacts),
      trustedBookEmails: useContactsStore.getState().trustedSenderEmails,
    });
    const textFactor = mailTextFactor(dyn.body.fontSize / typography.body.fontSize, PixelRatio.getFontScale());
    const plainTextFactor = settings.messageZoom === 100
      ? textFactor
      : Math.min(3, Math.max(0.5, Math.round(textFactor * (settings.messageZoom / 100) * 100) / 100));

    bodyDocument({
      key: `${accountId ?? ''}|${email.id}`,
      rawHtml,
      text: plainText ?? picked.text ?? email.preview ?? '',
      emptyLabel: t('email_viewer.no_body_content', '(No body content available)'),
      blockRemoteImages: !!rawHtml && readerBlocksRemoteContent({
        blockedByOrg, trusted, allowOnce: false, externalContentPolicy: settings.externalContentPolicy,
      }),
      cidMap: NO_CID_MAP,
      isDark: !settings.emailAlwaysLightMode && resolvedTheme === 'dark',
      darkCanvas: resolvePalette('dark', settings.activeThemeId).background,
      messageSpacing: settings.messageSpacing,
      plainTextFont: settings.plainTextFont,
      quoteLabels: {
        show: t('email_viewer.show_quoted_text', 'Show quoted text'),
        hide: t('email_viewer.hide_quoted_text', 'Hide quoted text'),
      },
      textFactor: rawHtml ? textFactor : plainTextFactor,
      plainDarkColors: resolvedTheme === 'dark'
        ? { background: c.background, text: c.text, link: c.textLink }
        : undefined,
      appFont: settings.appFont,
      readingColumn: readingLayout(settings.readingWidth, layout, textFactor)?.column,
    });
  });
}
