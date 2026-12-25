import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { View, Text, StyleSheet, TextInput, Pressable, ActivityIndicator, Alert } from 'react-native';
import { WebView } from 'react-native-webview';
import {
  AlertTriangle, Eye, EyeOff, Bold, Italic, Underline, List as ListIcon,
} from '../icons';
import { SettingsSection, SettingItem, ToggleSwitch, Select } from './settings-section';
import Button from '../Button';
import RichTextEditor, { type RichTextEditorHandle } from '../RichTextEditor';
import { spacing, radius, typography, type ThemePalette } from '../../theme/tokens';
import { useColors } from '../../theme/colors';
import { useVacationStore, VacationFiltersError, type VacationForwardSettings } from '../../stores/vacation-store';
import { useManagedAccountStore } from '../../stores/managed-account-store';
import { useLocaleStore } from '../../stores/locale-store';
import { useSettingsStore } from '../../stores/settings-store';
import { isValidEmail } from '../../lib/recipients';
import { ownDomains } from '../../lib/sieve/vacation-audience';
import { vacationForwardAddress } from '../../lib/sieve/vacation-forward';
import { toUnicodeEmail } from '../../lib/idn';
import type { VacationForward } from '../../lib/sieve/types';
import { htmlToPlainText } from '../../lib/compose-html';
import { stripDangerousTags, escapeHtml } from '../../lib/email-html';
import { isEditorNavigationAllowed } from '../../lib/editor-html';
import { WEBVIEW_ORIGIN_WHITELIST } from '../../lib/webview-navigation';
import {
  isValidLocalInput,
  localInputToUtcIso,
  normalizeUtcIso,
  parseLocalInput,
  utcIsoToLocalInput,
} from '../../lib/vacation-dates';
import { STALWART_VACATION_LIMITS, vacationOversize } from '../../lib/vacation-limits';
import { vacationStatus } from '../../lib/vacation-status';
import { isBlankReply, vacationMessageBlocksSave, vacationMessageEmpty } from '../../lib/vacation-message';
import { VacationCalendarBlock } from './VacationCalendarBlock';
import { VacationTemplatePicker } from './VacationTemplatePicker';
import { useAccountOrganisation } from '../../lib/account-organisation';
import { vacationBodyFrom, type FilledVacationTemplate } from '../../lib/vacation-templates';
import { usePolicyStore } from '../../stores/policy-store';
import { jmapClient } from '../../api/jmap-client';
import { getSieveCapabilities } from '../../api/sieve';

// Ported from the webmail's components/settings/vacation-settings.tsx. Dates
// are typed as local wall-clock time and sent as RFC 8621 UTCDate strings;
// the optional HTML body is edited in the composer's rich-text editor and
// sanitised on save, with the plain-text part derived from it when left blank.
// Forwarding and "reply to internal/external senders only" (webmail 1.13,
// #1152) live in the filters script, so they are offered only where that
// script can carry them (see readVacationFilters).

type AudienceChoice = 'all' | 'internal' | 'external';

function sameForward(a: VacationForwardSettings | null, b: VacationForward | null): boolean {
  if (!a || !b) return a === b;
  return a.enabled === b.enabled && a.to === b.to && a.keepCopy === b.keepCopy;
}

export function VacationSettings() {
  const c = useColors();
  const styles = React.useMemo(() => makeStyles(c), [c]);
  const t = useLocaleStore((s) => s.t);
  const store = useVacationStore();
  // Scoped to a shared/group account when Settings is managing one.
  const managedAccountId = useManagedAccountStore((s) => s.managedAccountId);

  const [enabled, setEnabled] = useState(store.isEnabled);
  const [fromDate, setFromDate] = useState(utcIsoToLocalInput(store.fromDate));
  const [toDate, setToDate] = useState(utcIsoToLocalInput(store.toDate));
  // A reply with nothing written yet starts with real text in the user's
  // language, which they can change, so switching on never sends a blank
  // reply. Saved with the first change the user makes, not by opening it.
  const seedMessage = (s: { isEnabled: boolean; subject: string; textBody: string; htmlBody?: string | null }) => (isBlankReply(s)
    ? {
      subject: t('uxs_vacation.default_subject', 'Out of office'),
      body: t('uxs_vacation.default_message', "Thank you for your email. I'm out of the office and will reply when I'm back."),
    }
    : { subject: s.subject, body: s.textBody });
  const [seed, setSeed] = useState(() => seedMessage(store));
  const [subject, setSubject] = useState(seed.subject);
  const [body, setBody] = useState(seed.body);
  // Switching on was tried with no message: say what is missing.
  const [needMessage, setNeedMessage] = useState(false);
  const [htmlEnabled, setHtmlEnabled] = useState(!!store.htmlBody);
  const [htmlBody, setHtmlBody] = useState(store.htmlBody || '');
  const [showPreview, setShowPreview] = useState(false);
  const editorRef = useRef<RichTextEditorHandle>(null);
  // Seed the editor once per load; RichTextEditor only reads initialHtml on mount.
  const [editorSeed, setEditorSeed] = useState(store.htmlBody || '');
  const [forwardEnabled, setForwardEnabled] = useState(store.forward?.enabled ?? false);
  // Shown with its domain in Unicode, as it was typed.
  const [forwardTo, setForwardTo] = useState(toUnicodeEmail(store.forward?.to ?? ''));
  const [forwardKeep, setForwardKeep] = useState(store.forward?.keepCopy ?? false);
  const [audienceOnly, setAudienceOnly] = useState<AudienceChoice>(store.audience?.only ?? 'all');
  // "Internal" are the account's own domains, as its identities give them.
  const identities = useSettingsStore((s) => s.identities);
  const domains = useMemo(() => ownDomains(identities.map((i) => i.email)), [identities]);
  // The organisation's reply texts (organisation.vacationTemplates), filled
  // for the account whose reply this is (webmail vacation-settings.tsx).
  const vacationLibrary = useAccountOrganisation().vacationTemplates.library;
  const companyName = usePolicyStore((s) => s.links.companyName ?? '');
  const locale = useLocaleStore((s) => s.locale);
  const managedAccount = useManagedAccountStore((s) => s.managedAccount);
  const templateSender = useMemo(() => {
    if (managedAccountId) {
      const address = managedAccount?.name?.includes('@') ? managedAccount.name : '';
      return { name: '', email: address };
    }
    const own = identities.find((i) => i.email?.toLowerCase() === jmapClient.username?.toLowerCase()) ?? identities[0];
    return { name: own?.name ?? '', email: own?.email ?? jmapClient.username ?? '' };
  }, [managedAccountId, managedAccount, identities]);

  // The store reuses `error` for save failures too, so remember whether the
  // initial fetch itself failed (that's the only case that blanks the form).
  const [fetchError, setFetchError] = useState<string | null>(null);
  useEffect(() => {
    void store.fetch(managedAccountId ?? undefined)
      .then(() => setFetchError(useVacationStore.getState().error));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [managedAccountId]);

  useEffect(() => {
    if (!store.hasLoaded) return;
    setEnabled(store.isEnabled);
    setFromDate(utcIsoToLocalInput(store.fromDate));
    setToDate(utcIsoToLocalInput(store.toDate));
    const next = seedMessage(store);
    setSeed(next);
    setSubject(next.subject);
    setBody(next.body);
    setNeedMessage(false);
    setHtmlEnabled(!!store.htmlBody);
    setHtmlBody(store.htmlBody || '');
    setEditorSeed(store.htmlBody || '');
    setForwardEnabled(store.forward?.enabled ?? false);
    setForwardTo(toUnicodeEmail(store.forward?.to ?? ''));
    setForwardKeep(store.forward?.keepCopy ?? false);
    setAudienceOnly(store.audience?.only ?? 'all');
  }, [
    store.hasLoaded, store.isEnabled, store.fromDate, store.toDate,
    store.subject, store.textBody, store.htmlBody, store.forward, store.audience,
  ]);

  // Who gets the auto-reply as a save stores it: everyone, or the senders
  // from (or not from) the account's domains as they are now. The domains
  // come from the signed-in user's identities, so a managed (shared) account
  // offers no narrowing rather than one built from the wrong domains.
  const canNarrow = store.audienceAvailable && !managedAccountId && domains.length > 0;
  const audienceSettings = !canNarrow
    ? undefined
    : audienceOnly === 'all' ? null : { only: audienceOnly, domains };
  const audienceChanged = canNarrow && (
    audienceOnly !== (store.audience?.only ?? 'all') ||
    (audienceOnly !== 'all' && domains.join(',') !== (store.audience?.domains ?? []).join(','))
  );

  // Forwarding as a save stores it: an address that is off is kept for next
  // time if it is usable, and dropped otherwise.
  // Checked and stored with a Unicode domain in ASCII form (webmail #1100).
  const forwardAddress = vacationForwardAddress(forwardTo);
  const forwardInvalid = store.forwardAvailable && forwardEnabled && !isValidEmail(forwardAddress);
  const forwardSettings: VacationForwardSettings | null | undefined = !store.forwardAvailable
    ? undefined
    : forwardEnabled || isValidEmail(forwardAddress)
      ? { enabled: forwardEnabled, to: forwardAddress, keepCopy: forwardKeep }
      : null;
  // Only what was changed here is sent: the rest stays as the server has it,
  // which another device may have changed since this one loaded.
  const forwardChanged = forwardSettings !== undefined && !sameForward(forwardSettings, store.forward);
  // Kept here, the message goes on through the filter rules, whose forwards
  // share the server's limit with this one (#1208).
  const forwardLimit = getSieveCapabilities(managedAccountId ?? undefined)?.maxNumberRedirects;
  const forwardOverLimit = store.forwardAvailable && forwardEnabled && forwardKeep
    && typeof forwardLimit === 'number' && forwardLimit > 0 && 1 + store.otherForwards > forwardLimit;

  const fromParsed = parseLocalInput(fromDate);
  const toParsed = parseLocalInput(toDate);
  const formatError = !isValidLocalInput(fromDate) || !isValidLocalInput(toDate);
  const endBeforeStart = !!(fromParsed && toParsed && toParsed <= fromParsed);
  // "Scheduled" while the start date is ahead, not "Active".
  const status = vacationStatus(enabled, fromParsed, toParsed);
  const htmlText = htmlEnabled ? htmlToPlainText(htmlBody).trim() : '';
  const hasHtmlContent = htmlText.length > 0;
  // An empty message never goes live: the switch won't turn on, and a reply
  // that is on can't be saved with its text deleted.
  const messageEmpty = vacationMessageEmpty(body, htmlEnabled, htmlBody);
  const messageError = (enabled || needMessage) && messageEmpty
    ? t('uxs_vacation.write_message_first', 'Write a message first. Without one, people would get an empty reply.')
    : null;
  const startInPast = useMemo(() => {
    if (!fromParsed) return false;
    const todayStart = new Date();
    todayStart.setHours(0, 0, 0, 0);
    return fromParsed < todayStart;
  }, [fromParsed]);

  // What a save sends, measured against the server's limits as you type.
  const sizeLimits = jmapClient.hasAccountCapability('urn:stalwart:jmap', managedAccountId ?? undefined)
    ? STALWART_VACATION_LIMITS
    : null;
  const oversize = useMemo(() => {
    const sanitizedHtml = hasHtmlContent ? stripDangerousTags(htmlBody) : null;
    const textBody = body.trim() || !sanitizedHtml ? body : htmlToPlainText(sanitizedHtml);
    return vacationOversize({ subject: subject.trim(), textBody, htmlBody: sanitizedHtml }, sizeLimits);
  }, [hasHtmlContent, htmlBody, body, subject, sizeLimits]);
  const subjectTooLong = oversize.subject && sizeLimits
    ? t('settings.vacation.warnings.subject_too_long', 'The subject is too long for the server (at most {max} bytes).', { max: sizeLimits.subject })
    : null;
  const bodyTooLong = oversize.body && sizeLimits
    ? t('settings.vacation.warnings.body_too_long', 'The message is too long for the server (at most {max} bytes, formatting included).', { max: sizeLimits.body })
    : null;

  const warnings: string[] = [];
  if (endBeforeStart) warnings.push(t('settings.vacation.warnings.end_before_start', 'End date must be after start date'));
  if (startInPast) warnings.push(t('settings.vacation.warnings.start_in_past', 'Start date is in the past'));
  if (formatError) warnings.push(t('settings.vacation.warnings.date_format', 'Dates must be "YYYY-MM-DD" or "YYYY-MM-DD HH:MM"'));

  // Mirrors the webmail's hasChanges: Save stays disabled until something
  // actually differs from what the server holds.
  const hasChanges =
    enabled !== store.isEnabled ||
    (formatError ? true : localInputToUtcIso(fromDate) !== normalizeUtcIso(store.fromDate)) ||
    (formatError ? true : localInputToUtcIso(toDate) !== normalizeUtcIso(store.toDate)) ||
    subject !== seed.subject ||
    body !== seed.body ||
    (htmlEnabled ? htmlBody : '') !== (store.htmlBody || '') ||
    forwardChanged ||
    audienceChanged;

  const canSave = hasChanges && !endBeforeStart && !formatError && !forwardInvalid
    && !vacationMessageBlocksSave(enabled, body, htmlEnabled, htmlBody)
    && !oversize.subject && !oversize.body && !store.isSaving;

  const handleSave = useCallback(async () => {
    // Read the live editor DOM rather than trusting onChange state (issue #9).
    let currentHtml = htmlBody;
    if (htmlEnabled && editorRef.current) {
      try {
        currentHtml = await editorRef.current.getHtml();
      } catch {
        // Bridge unavailable: fall back to the last onChange value.
      }
    }
    const sanitizedHtml =
      htmlEnabled && htmlToPlainText(currentHtml).trim()
        ? stripDangerousTags(currentHtml)
        : null;
    // Keep a plain-text part as the fallback for clients that don't render
    // HTML. If the user left it blank, derive it from the HTML body.
    const textBody = body.trim() || !sanitizedHtml ? body : htmlToPlainText(sanitizedHtml);

    try {
      await store.save({
        isEnabled: enabled,
        fromDate: localInputToUtcIso(fromDate),
        toDate: localInputToUtcIso(toDate),
        subject: subject.trim(),
        textBody,
        htmlBody: sanitizedHtml,
        forward: forwardChanged ? forwardSettings : undefined,
        audience: audienceChanged ? audienceSettings : undefined,
      });
      if (!sanitizedHtml) {
        setHtmlEnabled(false);
        setHtmlBody('');
      }
      Alert.alert(t('notifications.vacation_saved', 'Vacation responder settings saved'));
    } catch (err) {
      Alert.alert(
        err instanceof VacationFiltersError && err.filtersOff
          ? t('notifications.vacation_filters_off', 'Out of office settings saved, but your filters are switched off. Save again to turn them back on.')
          : err instanceof VacationFiltersError
          ? t('notifications.vacation_filters_save_failed', 'Out of office settings saved, but the forwarding and reply recipients could not be saved')
          : t('notifications.vacation_save_failed', 'Failed to save vacation responder settings'),
        err instanceof Error ? err.message : undefined,
      );
    }
  }, [
    htmlBody, htmlEnabled, body, enabled, fromDate, toDate, subject, store, t,
    forwardChanged, forwardSettings, audienceChanged, audienceSettings,
  ]);

  const saveLabel = store.isSaving
    ? t('settings.vacation.saving', 'Saving...')
    : t('settings.vacation.save', 'Save Changes');
  const title = t('settings.vacation.title', 'Out of office');
  const description = t('settings.vacation.description', "Automatically reply to incoming emails while you're away");

  if (store.isLoading && !store.hasLoaded) {
    return (
      <SettingsSection title={title} description={description}>
        <View style={styles.loadingRow}>
          <ActivityIndicator size="small" color={c.mutedForeground} />
          <Text style={styles.statusText}>{t('settings.vacation.loading', 'Loading vacation settings...')}</Text>
        </View>
      </SettingsSection>
    );
  }

  if (!store.isSupported && store.hasLoaded) {
    return (
      <SettingsSection title={title} description={description}>
        <View style={styles.unsupported}>
          <AlertTriangle size={16} color={c.warning} />
          <Text style={styles.unsupportedText}>
            {t('settings.vacation.not_supported', 'Your mail server does not support vacation responses.')}
          </Text>
        </View>
      </SettingsSection>
    );
  }

  if (fetchError) {
    return (
      <SettingsSection title={title} description={description}>
        <Text style={[styles.statusText, { color: c.error }]}>
          {t('settings.vacation.fetch_error', 'Failed to load vacation settings. Please try again.')}
        </Text>
        <Text style={styles.statusText}>{fetchError}</Text>
      </SettingsSection>
    );
  }

  const showHtmlPreview = htmlEnabled && hasHtmlContent;
  const previewHtml = showHtmlPreview ? buildPreviewHtml(stripDangerousTags(htmlBody), c) : '';

  return (
    <View style={styles.container}>
      <SettingsSection title={title} description={description}>
        <SettingItem
          label={t('settings.vacation.status.label', 'Reply automatically')}
          description={t('settings.vacation.status.description', 'Send an automatic reply to people who email you')}
        >
          <View style={styles.statusRow}>
            <View style={[styles.pill, status === 'active' ? styles.pillActive : status === 'scheduled' ? styles.pillScheduled : styles.pillInactive]}>
              <Text style={[styles.pillText, status === 'active' ? styles.pillTextActive : status === 'scheduled' ? styles.pillTextScheduled : styles.pillTextInactive]}>
                {status === 'active'
                  ? t('settings.vacation.status.active', 'Active')
                  : status === 'scheduled'
                    ? t('settings.vacation.status.scheduled', 'Scheduled')
                    : status === 'ended'
                      ? t('settings.vacation.status.ended', 'Ended')
                      : t('settings.vacation.status.inactive', 'Inactive')}
              </Text>
            </View>
            <ToggleSwitch
              checked={enabled}
              onChange={(on) => {
                if (on && messageEmpty) {
                  setNeedMessage(true);
                  return;
                }
                setEnabled(on);
              }}
            />
          </View>
        </SettingItem>
        {canNarrow && (
          <SettingItem
            label={t('settings.vacation.audience.label', 'Reply to')}
            description={t('settings.vacation.audience.description', 'Internal senders: {domains}', { domains: domains.join(', ') })}
            noBorder
          >
            <Select
              value={audienceOnly}
              onChange={(v) => setAudienceOnly(v as AudienceChoice)}
              options={[
                { value: 'all', label: t('settings.vacation.audience.all', 'All senders') },
                { value: 'internal', label: t('settings.vacation.audience.internal', 'Internal senders only') },
                { value: 'external', label: t('settings.vacation.audience.external', 'External senders only') },
              ]}
            />
          </SettingItem>
        )}
      </SettingsSection>

      {store.notRunning && (
        <View style={styles.warnRow}>
          <AlertTriangle size={14} color={c.warning} />
          <Text style={styles.warnText}>
            {t('settings.vacation.warnings.not_running', 'Forwarding or the reply recipients are saved but not active right now. Save to turn them back on.')}
          </Text>
        </View>
      )}

      <SettingsSection
        title={t('settings.vacation.date_range.title', 'Date range')}
        description={t('settings.vacation.date_range.description', 'Optionally limit the auto-reply to a specific period')}
      >
        <SettingItem
          label={t('settings.vacation.date_range.start', 'Start Date')}
          description={t('settings.vacation.date_range.start_description', 'Leave empty for no start limit')}
        >
          <TextInput
            accessibilityLabel={t('settings.vacation.date_range.start', 'Start Date')}
            value={fromDate}
            onChangeText={setFromDate}
            placeholder="YYYY-MM-DD HH:MM"
            placeholderTextColor={c.mutedForeground}
            style={[styles.dateInput, !isValidLocalInput(fromDate) && styles.inputInvalid]}
            autoCapitalize="none"
            autoCorrect={false}
          />
        </SettingItem>
        <SettingItem
          label={t('settings.vacation.date_range.end', 'End Date')}
          description={t('settings.vacation.date_range.end_description', 'Leave empty for no end limit')}
        >
          <TextInput
            accessibilityLabel={t('settings.vacation.date_range.end', 'End Date')}
            value={toDate}
            onChangeText={setToDate}
            placeholder="YYYY-MM-DD HH:MM"
            placeholderTextColor={c.mutedForeground}
            style={[styles.dateInput, !isValidLocalInput(toDate) && styles.inputInvalid]}
            autoCapitalize="none"
            autoCorrect={false}
          />
        </SettingItem>
        <VacationCalendarBlock hasDates={!!fromParsed && !!toParsed} accountId={managedAccountId ?? undefined} />
      </SettingsSection>

      <VacationTemplatePicker
        library={vacationLibrary}
        base={{
          name: templateSender.name,
          email: templateSender.email,
          company: companyName,
          from: fromParsed,
          to: toParsed,
          locale,
        }}
        onApply={(filled: FilledVacationTemplate) => {
          if (filled.subject) setSubject(filled.subject);
          const message = vacationBodyFrom(filled);
          setBody(message.text);
          setHtmlEnabled(!!message.html);
          setHtmlBody(message.html);
          setEditorSeed(message.html);
        }}
      />

      <SettingsSection
        title={t('settings.vacation.message.title', 'Auto-reply message')}
        description={t('settings.vacation.message.description', 'The message that will be sent as a reply')}
      >
        {/* Stacked like the body below: beside its label, a fixed-width field
            squeezed the label into five lines on a phone. */}
        <View style={styles.bodyBlock}>
          <Text style={styles.bodyLabel}>{t('settings.vacation.message.subject_label', 'Subject')}</Text>
          <Text style={styles.bodyDesc}>{t('settings.vacation.message.subject_description', 'Subject line of the auto-reply')}</Text>
          <TextInput
            value={subject}
            onChangeText={setSubject}
            placeholder={t('settings.vacation.message.subject_placeholder', 'Out of Office')}
            placeholderTextColor={c.mutedForeground}
            accessibilityLabel={t('settings.vacation.message.subject_label', 'Subject')}
            style={[styles.subjectInput, !subject && styles.placeholderShown, oversize.subject && styles.inputInvalid]}
          />
          {subjectTooLong && <Text style={styles.fieldError}>{subjectTooLong}</Text>}
        </View>
        <View style={styles.bodyBlock}>
          <Text style={styles.bodyLabel}>{t('settings.vacation.message.body_label', 'Message Body')}</Text>
          <Text style={styles.bodyDesc}>{t('settings.vacation.message.body_description', 'Plain text message content')}</Text>
          <TextInput
            accessibilityLabel={t('settings.vacation.message.body_label', 'Message Body')}
            value={body}
            onChangeText={setBody}
            style={[styles.bodyInput, (oversize.body || !!messageError) && styles.inputInvalid]}
            multiline
            numberOfLines={6}
            textAlignVertical="top"
          />
          {bodyTooLong && <Text style={styles.fieldError}>{bodyTooLong}</Text>}
          {messageError && !bodyTooLong ? <Text style={styles.fieldError}>{messageError}</Text> : null}
        </View>
        <SettingItem
          label={t('settings.vacation.message.html_label', 'Formatted message (HTML)')}
          description={t('settings.vacation.message.html_description', "Add a rich, formatted version with links and styling. Recipients whose mail client can't display it fall back to the plain text above.")}
          noBorder={!htmlEnabled}
        >
          <ToggleSwitch checked={htmlEnabled} onChange={setHtmlEnabled} />
        </SettingItem>
        {htmlEnabled && (
          <View style={styles.editorBlock}>
            <View style={styles.editorToolbar}>
              <ToolbarButton c={c} label={t('email_composer.toolbar.bold', 'Bold')} onPress={() => editorRef.current?.exec('bold')}><Bold size={16} color={c.text} /></ToolbarButton>
              <ToolbarButton c={c} label={t('email_composer.toolbar.italic', 'Italic')} onPress={() => editorRef.current?.exec('italic')}><Italic size={16} color={c.text} /></ToolbarButton>
              <ToolbarButton c={c} label={t('email_composer.toolbar.underline', 'Underline')} onPress={() => editorRef.current?.exec('underline')}><Underline size={16} color={c.text} /></ToolbarButton>
              <ToolbarButton c={c} label={t('email_composer.toolbar.bullet_list', 'Bullet list')} onPress={() => editorRef.current?.exec('insertUnorderedList')}><ListIcon size={16} color={c.text} /></ToolbarButton>
            </View>
            <View style={styles.editorFrame}>
              <RichTextEditor
                key={editorSeed}
                ref={editorRef}
                initialHtml={editorSeed}
                placeholder={t('settings.vacation.message.html_placeholder', 'Write a formatted out-of-office reply…')}
                onChange={setHtmlBody}
              />
            </View>
          </View>
        )}
      </SettingsSection>

      {(body.trim().length > 0 || showHtmlPreview) && (
        <SettingsSection title={t('settings.vacation.preview.title', 'Preview')}>
          <Pressable style={styles.previewToggle} onPress={() => setShowPreview((v) => !v)}>
            {showPreview ? (
              <EyeOff size={14} color={c.primary} />
            ) : (
              <Eye size={14} color={c.primary} />
            )}
            <Text style={styles.previewToggleText}>
              {showPreview
                ? t('settings.vacation.preview.hide', 'Hide preview')
                : t('settings.vacation.preview.show', 'Show preview')}
            </Text>
          </Pressable>
          {showPreview && (
            <View style={styles.previewBox}>
              {subject.length > 0 && <Text style={styles.previewSubject}>{subject}</Text>}
              {showHtmlPreview ? (
                <WebView
                  originWhitelist={WEBVIEW_ORIGIN_WHITELIST}
                  source={{ html: previewHtml }}
                  style={styles.previewWeb}
                  scrollEnabled={false}
                  javaScriptEnabled={false}
                  // Links in the preview must not navigate the WebView away.
                  onShouldStartLoadWithRequest={(req) => isEditorNavigationAllowed(req.url)}
                />
              ) : (
                <Text style={styles.previewBody}>{body}</Text>
              )}
            </View>
          )}
        </SettingsSection>
      )}

      {store.forwardAvailable && (
        <SettingsSection
          title={t('settings.vacation.forward.title', 'Forwarding')}
          description={t('settings.vacation.forward.description', 'Passes incoming messages on to another address, with or without the auto-reply, within the period above (without an end date, until switched off). Spam is not forwarded.')}
        >
          <SettingItem label={t('settings.vacation.forward.enabled_label', 'Forward messages')} noBorder={!forwardEnabled}>
            <ToggleSwitch
              checked={forwardEnabled}
              onChange={setForwardEnabled}
              accessibilityLabel={t('settings.vacation.forward.enabled_label', 'Forward messages')}
            />
          </SettingItem>
          {forwardEnabled && (
            <>
              <View style={styles.bodyBlock}>
                <Text style={styles.bodyLabel}>{t('settings.vacation.forward.to_label', 'Forward to')}</Text>
                <TextInput
                  value={forwardTo}
                  onChangeText={setForwardTo}
                  placeholder={t('settings.vacation.forward.to_placeholder', 'email@example.com')}
                  placeholderTextColor={c.mutedForeground}
                  accessibilityLabel={t('settings.vacation.forward.to_label', 'Forward to')}
                  keyboardType="email-address"
                  autoCapitalize="none"
                  autoCorrect={false}
                  style={[styles.subjectInput, forwardInvalid && !!forwardAddress && styles.inputInvalid]}
                />
                {forwardInvalid && (
                  <Text style={[styles.bodyDesc, { color: c.error }]}>
                    {t('settings.vacation.warnings.forward_address', 'Enter a valid address to forward to')}
                  </Text>
                )}
              </View>
              <SettingItem
                label={t('settings.vacation.forward.keep_label', 'Keep in inbox')}
                description={t('settings.vacation.forward.keep_description', 'Otherwise the message is only forwarded: it is not kept in this mailbox, and no filter rule runs on it.')}
                noBorder
              >
                <ToggleSwitch
                  checked={forwardKeep}
                  onChange={setForwardKeep}
                  accessibilityLabel={t('settings.vacation.forward.keep_label', 'Keep in inbox')}
                />
              </SettingItem>
              {forwardOverLimit && (
                <Text style={styles.forwardWarning}>
                  {t('settings.filters.forward_limit', 'Forward limit per message on this server: {count}. Extra forwards are skipped.', { count: forwardLimit })}
                </Text>
              )}
            </>
          )}
        </SettingsSection>
      )}

      {warnings.length > 0 && (
        <View style={styles.warnings}>
          {warnings.map((w, i) => (
            <View key={i} style={styles.warnRow}>
              <AlertTriangle size={14} color={c.warning} />
              <Text style={styles.warnText}>{w}</Text>
            </View>
          ))}
        </View>
      )}

      {store.error && (
        <View style={styles.errorBox}>
          <Text style={styles.errorText}>{store.error}</Text>
        </View>
      )}

      <View style={styles.saveRow}>
        {/* Named, so Android doesn't keep announcing the spinner's "busy"
            once the save is done: React Native leaves a view's old content
            description when the new one would be empty. */}
        <Button
          onPress={() => void handleSave()}
          disabled={!canSave}
          loading={store.isSaving}
          accessibilityLabel={saveLabel}
        >
          {saveLabel}
        </Button>
      </View>
    </View>
  );
}

function ToolbarButton({
  c, label, onPress, children,
}: { c: ThemePalette; label: string; onPress: () => void; children: React.ReactNode }) {
  return (
    <Pressable
      onPress={onPress}
      hitSlop={6}
      accessibilityRole="button"
      accessibilityLabel={label}
      style={({ pressed }) => ({
        width: 32, height: 32, borderRadius: radius.sm,
        alignItems: 'center', justifyContent: 'center',
        backgroundColor: pressed ? c.muted : 'transparent',
      })}
    >
      {children}
    </Pressable>
  );
}

// Wrap the sanitised body so the preview follows the app palette. The
// content is already run through stripDangerousTags; the title is escaped
// because it's interpolated into markup here.
function buildPreviewHtml(inner: string, c: ThemePalette): string {
  return [
    '<!doctype html><html><head><meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<style>body{margin:0;padding:0;font:14px -apple-system,Roboto,sans-serif;color:${escapeHtml(c.text)};background:${escapeHtml(c.background)}}a{color:${escapeHtml(c.primary)}}</style>`,
    '</head><body>',
    inner,
    '</body></html>',
  ].join('');
}

function makeStyles(c: ThemePalette) {
  return StyleSheet.create({
  container: { gap: spacing.xl },
  loadingRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm, paddingVertical: spacing.md },
  statusText: { ...typography.body, color: c.mutedForeground, paddingVertical: spacing.xs },
  unsupported: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    padding: spacing.md,
    backgroundColor: c.warningBg,
    borderRadius: radius.sm,
  },
  unsupportedText: { ...typography.body, color: c.warning, flex: 1 },
  statusRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.md },
  pill: {
    paddingHorizontal: 8,
    paddingVertical: 2,
    borderRadius: radius.full,
  },
  pillActive: { backgroundColor: c.successBg },
  pillInactive: { backgroundColor: c.muted },
  pillText: { fontSize: 12 },
  pillTextActive: { color: c.success },
  pillTextInactive: { color: c.mutedForeground },
  pillScheduled: { backgroundColor: c.primaryBg },
  pillTextScheduled: { color: c.primary },
  // An empty field's placeholder in italics: the sample reply read as a
  // message already typed, next to the warning that the body is empty.
  placeholderShown: { fontStyle: 'italic' },
  dateInput: {
    minWidth: 180,
    paddingHorizontal: spacing.md,
    paddingVertical: 6,
    borderRadius: radius.sm,
    backgroundColor: c.muted,
    borderWidth: 1,
    borderColor: c.border,
    color: c.text,
    ...typography.body,
  },
  inputInvalid: { borderColor: c.error },
  fieldError: { ...typography.caption, color: c.error, marginTop: spacing.xs },
  forwardWarning: { ...typography.caption, color: c.warning, paddingHorizontal: spacing.lg, paddingBottom: spacing.md },
  subjectInput: {
    paddingHorizontal: spacing.md,
    paddingVertical: 6,
    borderRadius: radius.sm,
    backgroundColor: c.muted,
    borderWidth: 1,
    borderColor: c.border,
    color: c.text,
    ...typography.body,
  },
  bodyBlock: { paddingVertical: spacing.md },
  bodyLabel: { ...typography.bodyMedium, color: c.text },
  bodyDesc: { ...typography.caption, color: c.mutedForeground, marginTop: 2, marginBottom: spacing.sm },
  bodyInput: {
    width: '100%',
    minHeight: 96,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    borderRadius: radius.sm,
    backgroundColor: c.muted,
    borderWidth: 1,
    borderColor: c.border,
    color: c.text,
    ...typography.body,
  },
  editorBlock: { paddingBottom: spacing.md, gap: spacing.xs },
  editorToolbar: { flexDirection: 'row', alignItems: 'center', gap: 2 },
  editorFrame: {
    borderRadius: radius.sm,
    borderWidth: 1,
    borderColor: c.border,
    overflow: 'hidden',
    minHeight: 160,
  },
  previewToggle: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  previewToggleText: { ...typography.body, color: c.primary },
  previewBox: {
    marginTop: spacing.sm,
    padding: spacing.lg,
    borderRadius: radius.sm,
    borderWidth: 1,
    borderColor: c.border,
    backgroundColor: c.background,
  },
  previewSubject: { ...typography.bodyMedium, color: c.text, marginBottom: spacing.sm },
  previewBody: { ...typography.body, color: c.mutedForeground },
  previewWeb: { height: 200, backgroundColor: c.background },
  warnings: { gap: spacing.sm },
  warnRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
  warnText: { ...typography.body, color: c.warning, flex: 1 },
  errorBox: {
    padding: spacing.md,
    borderRadius: radius.sm,
    backgroundColor: c.errorBg,
  },
  errorText: { ...typography.body, color: c.error },
  saveRow: { alignItems: 'flex-end' },
});
}
