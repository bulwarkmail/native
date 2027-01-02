import React from 'react';
import {
  View, Text, StyleSheet, TextInput, Pressable, ScrollView,
  AppState, Keyboard, Platform, ActivityIndicator, Alert, Modal, useWindowDimensions, Image,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { SafeAreaView } from '../lib/window-controls';
import { usePreventRemove } from '@react-navigation/native';
import type { NativeStackScreenProps } from '@react-navigation/native-stack';
import {
  X, Send, Paperclip, ChevronDown, Bold, Italic, Underline, Strikethrough,
  List, ListOrdered, Link2, Link2Off, Image as ImageIcon, Quote,
  Heading1, Heading2, AlignLeft, AlignCenter, AlignRight, RemoveFormatting,
  Undo2, Redo2, FileText, Check, Table, LayoutTemplate, MailCheck,
  Tag, Type, Highlighter, Trash2, Settings, Users, Camera, Smartphone,
  CalendarClock,
  Folder, AdjustmentsHorizontal, Baseline,
} from '../components/icons';
import DateTimePicker, { type DateTimePickerEvent } from '@react-native-community/datetimepicker';
import * as ImagePicker from 'expo-image-picker';
import * as DocumentPicker from 'expo-document-picker';
import * as FileSystem from 'expo-file-system/legacy';
import * as Clipboard from 'expo-clipboard';
import { spacing, radius, typography, componentSizes, type ThemePalette } from '../theme/tokens';
import { useColors, tintWithAlpha } from '../theme/colors';
import { Button, IdentitySheet } from '../components';
import { TemplateSheet } from '../components/TemplateSheet';
import RichTextEditor, {
  type RichTextEditorHandle,
  type RichTextSelectionState,
} from '../components/RichTextEditor';
import { useEmailStore } from '../stores/email-store';
import { ownMailboxes } from '../lib/mailbox-tree';
import { useContactsStore, type RecipientSuggestion } from '../stores/contacts-store';
import { useKeyboardObstruction } from '../lib/use-keyboard-obstruction';
import { useLayout } from '../lib/use-layout';
import { useSheetBottomInset } from '../lib/sheet-bottom-inset';
import { createAfterDismissQueue } from '../lib/after-modal-dismiss';
import { useLocaleStore } from '../stores/locale-store';
import { useSettingsStore } from '../stores/settings-store';
import { usePolicyFeature, usePolicyStore } from '../stores/policy-store';
import { remoteContentBlockedByOrg, useRemoteContentBlockedByOrg } from '../lib/remote-content-lock';
import { classifyOutgoing, draftLabelProperty, labelMissing, resolveLabel } from '../lib/classification-labels';
import { labelOriginalOf, labelsPolicyFor, reopenedLabelChoice } from '../lib/outgoing/classification';
import { checkProtection } from '../lib/outgoing/data-protection';
import { recipientsToConfirm } from '../lib/outgoing/external-recipients';
import { effectiveSignatureIdentity, finalizeOrgOutgoing, orgSignatureSetup, htmlCarriesDisclaimer, textCarriesDisclaimer } from '../lib/org-signature';
import { policyForSender } from '../lib/sender-policy';
import { registerComposerFlush } from '../lib/compose-flush-registry';
import { useHasContacts } from '../lib/capabilities';
import { isTrustedSendersSyncOn } from '../lib/trusted-senders';
import { useAccountStore } from '../stores/account-store';
import { useSendUndoStore } from '../stores/send-undo-store';
import { toast } from '../stores/toast-store';
import { useTemplatesStore, type EmailTemplate } from '../stores/templates-store';
import { getIdentities } from '../api/identity';
import { freshCachedIdentities, loadComposerIdentities, readCachedIdentities } from '../lib/identity-cache';
import { defaultSenderIdentity, sortIdentities } from '../lib/identity-order';
import {
  sendEmail, saveDraftVersion, getFullEmail, patchKeywordsForEmails, SendUnconfirmedError,
  type OutgoingAttachment, type OutgoingEmail,
} from '../api/email';
import { draftContextFromEmail } from '../lib/draft-context';
import { replyKeywordPatch } from '../lib/reply-mark-read';
import { markAnsweredByInReplyTo, markEarlierUnreadInThread } from '../lib/mark-answered-in-reply-to';
import { showDraftSavedNotice } from '../lib/compose-draft-close-notice';
import { jmapClient, RequestTimeoutError, ScheduleTooLateError } from '../api/jmap-client';
import { isStalwartAccount, pruneEmailSubmissions } from '../api/submissions';
import { composerSendFailureMessage, mayHaveGoneOut, partlyRefusedWarning } from '../lib/send-failure-message';
import { buildReplyRecipients, type ReplySource } from '../lib/reply-recipients';
import { buildReplySubject, buildForwardSubject } from '../lib/subject-prefix';
import { computeReplyThreadingHeaders, generateMessageId, stripMessageIdBrackets } from '../lib/email-threading';
import { escapeHtml, stripDangerousTags } from '../lib/email-html';
import {
  buildInitialHtml, htmlToPlainText, rewriteInlineImages, extractUserAuthoredText,
  rewriteCidImagesForEditor, replaceInlineImagePlaceholders, sniffImageMime, QUOTED_BLOCK_START,
} from '../lib/compose-html';
import {
  htmlComposeBodyToPlainText, initialPlainTextMode, picturesToFiles, plainComposeBodyToHtml, plainQuoteSeed,
} from '../lib/compose-format';
import { buildQuoteHeader, formatQuoteDate, quoteHeaderLabels, type QuoteHeaderLabels } from '../lib/quote-header';
import {
  isValidEmail, splitPastedRecipients, expandRecipients, parseRecipient, outgoingAddress, type Recipient as ParsedRecipient,
} from '../lib/recipients';
import { toUnicodeEmail } from '../lib/idn';
import { mergeRecipientSuggestions } from '../lib/recipient-suggestions';
import {
  findComposeIdentityId, identityAddresses, resolveComposeAccountEmail, resolveReplyIdentity,
} from '../lib/reply-identity';
import { shouldBlockEditorRemoteImages } from '../lib/editor-html';
import { placeholderWordsFor, unfilledPlaceholdersInMessage } from '../lib/placeholder-check';
import { sendTargetFor } from '../lib/compose-send-account';
import { assertSendable, lookedUpTarget } from '../api/queued-send';
import { findAttachmentKeyword } from '../lib/compose-send-checks';
import { formatScheduledSendAt, schedulePresetLabel, schedulePresets as webmailSchedulePresets } from '../lib/compose-schedule';
import { inlineImageType } from '../lib/compose-inline-type';
import { attachedFilesSize, attachmentFromFileNode } from '../lib/compose-files';
import { supportsFiles } from '../api/files';
import { FilesPickerSheet } from '../components/compose/FilesPickerSheet';
import { ComposerOptionsSheet, activeComposerOptionCount, type ComposerOptions } from '../components/compose/ComposerOptionsSheet';
import { SendWarningsSheet } from '../components/compose/SendWarningsSheet';
import { TagSheet } from '../components/TagSheet';
import { useAccountKeywordDefs } from '../stores/keywords-store';
import { initialTagTokens, tagTokensAsKeywords, toggleTagToken } from '../lib/compose-tags';
import { answerSendWarnings, collectSendWarnings, type SendWarning } from '../lib/compose-send-warnings';
import { linkPromptInput } from '../lib/compose-link';
import { templateFromComposer } from '../lib/compose-template';
import { RecipientPickerSheet, type PickerField } from '../components/compose/RecipientPickerSheet';
import { addPickedRecipients } from '../lib/compose-recipient-picker';
import type { DirectoryEntry } from '../lib/contact-directory';
import Dialog from '../components/Dialog';
import { UnlockKeyDialog } from '../components/crypto/UnlockKeyDialog';
import { draftKeyFor, ownKeyFor, isUnlocked, needsPassphrase, unlock, unlockIfUnprotected } from '../lib/crypto/keyring';
import { DraftSealer, type SealDeps } from '../lib/crypto/sealed-draft';
import { keyringAccess } from '../components/email/use-secure-message';
import { prepareSecureSend, resolveRecipientKeys, SecureSendError, type SecureChoice, type SecureSend } from '../lib/crypto/compose-secure';
import { missedBccNotice } from '../lib/bcc-copy-actions';
import { removeReadableDraft } from '../lib/readable-draft';
import type { SecureMode } from '../lib/crypto/secure-send';
import { useCryptoKeysStore, type CryptoKeyRecord } from '../stores/crypto-keys-store';
import { fetchBlobBytes } from '../lib/email-export';
import type { MessagePriority } from '../lib/message-priority';
import { supportsSubmissionExtension } from '../lib/submission-options';
import {
  addMentionedRecipient, buildMentionCandidates, mentionHref, mentionSuggestions, type MentionCandidate,
} from '../lib/recipient-mentions';
import { MentionSuggestionList } from '../components/compose/MentionSuggestionList';
import { RecipientChip, RecipientSuggestionList } from '../components/compose/RecipientSuggestionList';
import { RecipientPicker } from '../components/compose/RecipientPicker';
import { isPickerReopenTooSoon, needsRecipientPicker } from '../lib/recipient-picker';
import { useOutboxStore } from '../stores/outbox-store';
import { useNetworkStore } from '../stores/network-store';
import { useAuthStore } from '../stores/auth-store';
import { isAuthError, isTransientNetworkError } from '../lib/network-error';
import { generateUUID } from '../lib/uuid';
import {
  bccSendFinished, bccSendStarted, DraftKeptOnDeviceError, composerClosed, composerOpened, forgetRescuedDraft, onServerChange, rescueDraft, sameServerCheck,
} from '../lib/compose-rescue';
import { classifySendFailure, shouldQueueFailedSend } from '../lib/send-queue';
import {
  assertComposerLogin, assertServerChecked, ComposerLoginMovedError, loginMovedFrom, uploadBytesForLogin, uploadFileForLogin,
} from '../lib/compose-login';
import {
  initialDraftPartBlobState, liveBlobId, moveDraftPartBlobs, rebaseDraftPartBlobs, withSnapshotAttachment, withSnapshotBody,
} from '../lib/draft-part-blobs';
import {
  signatureIdentityFor, buildEmbeddedSignatureHtml, containsEmbeddedSignature, spliceSignature,
  insertBeforePlainTextSignature, insertSignatureAboveQuote, getPlainTextSignature,
  plainTextBodyHasSignature, SIGNATURE_RANGE_MARKER, signatureQuoteLine, swapPlainTextSignature,
} from '../lib/signature-utils';
import {
  embedTemplateImages, getAutoFilledPlaceholders, getPlaceholdersFromTemplate, placeholderPromptValues, substitutePlaceholders, templateBodyToHtml,
} from '../lib/template-utils';
import {
  generateSubAddress, extractDomain, suggestTagsForDomain, getTagValidationError, MAX_TAG_LENGTH,
} from '../lib/sub-addressing';
import { activeFromOverride, composeSenderAddress, draftSender } from '../lib/compose-sender';
import type { Email, EmailAddress, FileNode, Identity } from '../api/types';
import type { RootStackParamList } from '../navigation/types';
import { MODAL_ORIENTATIONS } from '../lib/modal-orientations';
import { discardDraft, draftThreadOf, refreshDraftThread } from '../lib/draft-thread-refresh';
import { visibleFileName } from '../lib/file-name-rules';
import ToggleSwitch from '../components/ToggleSwitch';
import { AttachmentPreviewModal } from '../components/email/AttachmentPreviewModal';
import { useFilePreview } from '../components/email/use-file-preview';

type Props = NativeStackScreenProps<RootStackParamList, 'Compose'>;

/** A recipient chip. Group chips carry their resolved members and no email. */
interface Recipient {
  name: string;
  email: string;
  group?: { members: Array<{ name?: string; email: string }> };
}

type AttachmentEntry = {
  localId: string;
  name: string;
  type: string;
  size: number;
  uri: string;
  inline: boolean;
  cid?: string;
  blobId?: string;
  uploading: boolean;
  /** 0..1 while uploading, when the transport reports it. */
  progress?: number;
  error?: string;
  abort?: AbortController;
};

type Field = 'to' | 'cc' | 'bcc';

// The webmail's 2 x 8 palette, used for text and background colour alike.
const TEXT_COLORS = [
  '#000000', '#5f6368', '#9aa0a6', '#c5221f', '#e8710a', '#f9ab00', '#188038', '#1967d2',
  '#7627bb', '#c2185b', '#795548', '#fa5252', '#fd7e14', '#40c057', '#4dabf7', '#e64980',
];

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

function genCid(): string {
  return `${Date.now().toString(36)}.${Math.random().toString(36).slice(2, 10)}@bulwark.local`;
}

function genLocalId(): string {
  return `${Date.now().toString(36)}.${Math.random().toString(36).slice(2, 8)}`;
}

async function readUriAsDataUrl(uri: string, mime: string): Promise<string | null> {
  try {
    const base64 = await FileSystem.readAsStringAsync(uri, {
      encoding: FileSystem.EncodingType.Base64,
    });
    return `data:${mime};base64,${base64}`;
  } catch {
    return null;
  }
}

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
function bytesToBase64(bytes: Uint8Array): string {
  let out = '';
  let i = 0;
  for (; i + 2 < bytes.length; i += 3) {
    const n = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2];
    out += B64[(n >> 18) & 63] + B64[(n >> 12) & 63] + B64[(n >> 6) & 63] + B64[n & 63];
  }
  if (i < bytes.length) {
    const rem = bytes.length - i;
    const n = (bytes[i] << 16) | (rem === 2 ? bytes[i + 1] << 8 : 0);
    out += B64[(n >> 18) & 63] + B64[(n >> 12) & 63] + (rem === 2 ? B64[(n >> 6) & 63] : '=') + '=';
  }
  return out;
}

function toRecipient(r: { name?: string | null; email?: string | null }): Recipient | null {
  if (!r.email) return null;
  return { name: r.name ?? '', email: r.email };
}

function toRecipientList(list: Array<{ name?: string | null; email?: string | null }> | undefined | null): Recipient[] {
  return (list ?? []).map(toRecipient).filter((r): r is Recipient => !!r);
}

function fromParsed(r: ParsedRecipient): Recipient {
  return { name: r.name ?? '', email: r.email, group: r.group };
}

// A domain typed in Unicode goes out in its ASCII form (webmail #1100).
function toAddress(r: { name?: string; email: string }): EmailAddress {
  return outgoingAddress(r);
}

function chipIsValid(r: Recipient): boolean {
  return r.group ? r.group.members.length > 0 : isValidEmail(r.email);
}

/** Strip the editor's structural markers before the HTML leaves the device. */
function stripEditorMarkers(html: string): string {
  return html
    .replace(new RegExp(`\\s${SIGNATURE_RANGE_MARKER}=("[^"]*"|'[^']*')`, 'g'), '')
    .replace(/\sdata-quoted-html=("[^"]*"|'[^']*')/g, '');
}

function AttachmentChip({
  attachment, onRemove, onPress,
}: {
  attachment: AttachmentEntry;
  onRemove: () => void;
  onPress: () => void;
}) {
  const c = useColors();
  const styles = React.useMemo(() => makeStyles(c), [c]);
  const t = useLocaleStore((s) => s.t);
  const pct = attachment.progress != null ? Math.round(attachment.progress * 100) : null;
  return (
    <Pressable onPress={onPress} style={styles.attachmentChip} disabled={attachment.uploading}>
      {attachment.uploading ? (
        <ActivityIndicator size="small" color={c.primary} />
      ) : attachment.error ? (
        <X size={14} color={c.error} />
      ) : attachment.type.startsWith('image/') ? (
        <ImageIcon size={14} color={c.textSecondary} />
      ) : (
        <FileText size={14} color={c.textSecondary} />
      )}
      <View style={styles.attachmentMeta}>
        <Text style={styles.attachmentName} numberOfLines={1}>
          {attachment.name}
        </Text>
        <Text style={[styles.attachmentSize, !!attachment.error && { color: c.error }]} numberOfLines={1}>
          {attachment.error
            ? attachment.error
            : attachment.uploading
              ? pct != null
                ? t('email_composer.uploading_pct', 'Uploading {pct}%', { pct })
                : t('email_composer.uploading', 'Uploading...')
              : formatBytes(attachment.size)}
        </Text>
        {attachment.uploading && pct != null && (
          <View style={styles.progressTrack}>
            <View style={[styles.progressFill, { width: `${pct}%` }]} />
          </View>
        )}
      </View>
      <Pressable
        onPress={onRemove}
        hitSlop={8}
        style={styles.attachmentRemove}
        accessibilityRole="button"
        accessibilityLabel={attachment.uploading
          ? t('email_composer.upload_cancel', 'Cancel upload')
          : t('email_composer.remove_attachment', 'Remove attachment')}
      >
        <X size={14} color={c.textMuted} />
      </Pressable>
    </Pressable>
  );
}

function ToolbarButton({
  active, onPress, icon, disabled, label,
}: {
  active?: boolean;
  onPress: () => void;
  icon: React.ReactNode;
  disabled?: boolean;
  label?: string;
}) {
  const c = useColors();
  const styles = React.useMemo(() => makeStyles(c), [c]);
  return (
    <Pressable
      onPress={onPress}
      hitSlop={4}
      disabled={disabled}
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ selected: !!active, disabled: !!disabled }}
      style={[styles.formatBtn, active && styles.formatBtnActive, disabled && styles.formatBtnDisabled]}
    >
      {icon}
    </Pressable>
  );
}

interface SheetOption {
  label: string;
  icon?: React.ReactNode;
  destructive?: boolean;
  onPress: () => void;
}

/** Simple action list (Android's Alert caps at three buttons). */
function OptionsSheet({
  visible, title, options, onClose, cancelLabel,
}: {
  visible: boolean;
  title?: string;
  options: SheetOption[];
  onClose: () => void;
  cancelLabel: string;
}) {
  const c = useColors();
  const styles = React.useMemo(() => makeStyles(c), [c]);
  // An option may open a system picker, which iOS only shows once this
  // modal is gone.
  const afterDismiss = React.useRef(createAfterDismissQueue(Platform.OS)).current;
  return (
    <Modal
      supportedOrientations={MODAL_ORIENTATIONS}
      visible={visible}
      transparent
      animationType="fade"
      onRequestClose={onClose}
      onDismiss={afterDismiss.flush}
    >
      <Pressable accessible={false} style={styles.modalBackdrop} onPress={onClose}>
        <Pressable accessible={false} style={styles.scheduleCard} onPress={() => {}}>
          {!!title && <Text style={styles.modalTitle} numberOfLines={2}>{title}</Text>}
          {options.map((opt) => (
            <Pressable
              key={opt.label}
              style={styles.scheduleRow}
              onPress={() => { onClose(); afterDismiss.run(opt.onPress); }}
            >
              {opt.icon}
              <Text style={[styles.scheduleRowLabel, opt.destructive && { color: c.error }]}>{opt.label}</Text>
            </Pressable>
          ))}
          <Pressable style={styles.scheduleCancel} onPress={onClose}>
            <Text style={styles.modalCancelText}>{cancelLabel}</Text>
          </Pressable>
        </Pressable>
      </Pressable>
    </Modal>
  );
}

export default function ComposeScreen({ route, navigation }: Props) {
  const filePreview = useFilePreview();
  const c = useColors();
  const styles = React.useMemo(() => makeStyles(c), [c]);
  const t = useLocaleStore((s) => s.t);
  const locale = useLocaleStore((s) => s.locale);
  const timeFormat = useSettingsStore((s) => s.timeFormat);
  const insets = useSafeAreaInsets();
  // Track the visible keyboard obstruction so the format bar stays above it.
  const kbObstruction = useKeyboardObstruction(insets.bottom, () => editorRef.current?.blur());
  const { shortHeight, isSplit } = useLayout();
  const typingInShortWindow = shortHeight && kbObstruction > 0;
  // When the keyboard is up it covers the bottom safe area, so we don't
  // need to add it on top — pad by whichever is larger.
  // On a tablet the composer is a centred panel that stops PANEL_MARGIN
  // short of the screen bottom; the keyboard covers that much less of it.
  const bottomPad = isSplit
    ? Math.max(0, kbObstruction - PANEL_MARGIN)
    : Math.max(kbObstruction, insets.bottom);
  const replyTo = route.params?.replyTo;
  const draft = route.params?.draft;
  const mode = route.params?.mode ?? 'compose';
  const prefillTo = route.params?.prefillTo;
  const prefillCc = route.params?.prefillCc;
  const prefillBcc = route.params?.prefillBcc;
  const prefillSubject = route.params?.prefillSubject;
  const prefillBody = route.params?.prefillBody;
  const prefillAttachments = route.params?.prefillAttachments;
  const isReplyLike = !!replyTo && !draft;
  const mailboxes = useEmailStore((s) => s.mailboxes);
  // The login's own Sent and Drafts. A From that belongs to a group or
  // shared account is created, submitted and filed in that account instead
  // (sendTargetFor, #1090); a group's folders must never be picked up here.
  const sentMailbox = React.useMemo(
    () => ownMailboxes(mailboxes).find((m) => m.role === 'sent'),
    [mailboxes],
  );
  // The message is created in Drafts and moved to Sent by the submission's
  // onSuccessUpdateEmail, so a failed send never leaves a fake sent copy (#188).
  const draftsMailbox = React.useMemo(
    () => ownMailboxes(mailboxes).find((m) => m.role === 'drafts'),
    [mailboxes],
  );

  const [identities, setIdentities] = React.useState<Identity[]>([]);
  const [identityError, setIdentityError] = React.useState<string | null>(null);
  const [sending, setSending] = React.useState(false);
  const [selectedIdentityId, setSelectedIdentityId] = React.useState<string | null>(null);
  const senderEmailRef = React.useRef<string | undefined>(undefined);
  const [identitySheetOpen, setIdentitySheetOpen] = React.useState(false);
  const [scheduleSheetOpen, setScheduleSheetOpen] = React.useState(false);
  // Custom date/time picker stage. iOS shows one 'datetime' spinner; Android
  // can only show one field at a time, so we walk date → time.
  const [customStage, setCustomStage] = React.useState<'datetime' | 'date' | 'time' | null>(null);
  const customDraftRef = React.useRef<Date>(new Date());

  const autoSelectReplyIdentity = useSettingsStore((s) => s.autoSelectReplyIdentity);
  const replyIdentityMatch = useSettingsStore((s) => s.replyIdentityMatch);
  const customFromEnabled = usePolicyFeature('customFromEnabled');
  const subAddressingEnabled = usePolicyFeature('subAddressingEnabled');
  // No third-party traffic (webmail #903), or External content locked to
  // "block": a quoted original's remote images stay blocked, trusted or not.
  const remoteBlockedByOrg = useRemoteContentBlockedByOrg();
  // Per-message format (#1022): seeded from the "plain text only" setting,
  // or the format a reopened draft was written in, and switchable from the
  // toolbar for just this message.
  const plainTextSetting = useSettingsStore((s) => s.plainTextMode);
  const [plainTextMode, setPlainTextMode] = React.useState(() => initialPlainTextMode(draft, plainTextSetting));
  const attachmentReminderEnabled = useSettingsStore((s) => s.attachmentReminderEnabled);
  const attachmentReminderKeywords = useSettingsStore((s) => s.attachmentReminderKeywords);
  const sendDelaySeconds = useSettingsStore((s) => s.sendDelaySeconds);
  const signaturePosition = useSettingsStore((s) => s.signaturePosition);
  const signatureSeparatorEnabled = useSettingsStore((s) => s.signatureSeparatorEnabled);
  const signatureNewMailEnabled = useSettingsStore((s) => s.signatureNewMailEnabled);
  const signatureReplyForwardEnabled = useSettingsStore((s) => s.signatureReplyForwardEnabled);
  const requestReadReceiptDefault = useSettingsStore((s) => s.requestReadReceiptDefault);
  const requestDsnDefault = useSettingsStore((s) => s.requestDsnDefault);
  const emptySubjectWarningEnabled = useSettingsStore((s) => s.emptySubjectWarningEnabled);
  const placeholderWarningEnabled = useSettingsStore((s) => s.placeholderWarningEnabled);
  const autoSaveDraftInterval = useSettingsStore((s) => s.autoSaveDraftInterval);
  const subAddressDelimiter = useSettingsStore((s) => s.subAddressDelimiter);
  const preferredIdentityIds = useSettingsStore((s) => s.preferredIdentityIds);
  const trustedSendersAddressBook = useSettingsStore((s) => s.trustedSendersAddressBook);
  const hasContacts = useHasContacts();
  // The recipient picker: contacts, and the directory where the server has one.
  const directoryAvailable = useContactsStore((s) => s.directoryStatus !== 'unavailable');
  const [recipientSheetOpen, setRecipientSheetOpen] = React.useState(false);
  const updateSetting = useSettingsStore((s) => s.updateSetting);

  const quoteLabels = React.useMemo<QuoteHeaderLabels>(() => quoteHeaderLabels(t), [t]);

  // Every address that is "us": the login, the account's primary address and
  // every identity. Reply-all must not send the user a copy, and replying to
  // a self-sent message continues to its original recipients (#703).
  const ownEmails = React.useMemo(() => {
    const out = new Set<string>();
    const active = useAccountStore.getState().getActiveAccount();
    for (const e of [active?.email, active?.username, jmapClient.username]) {
      if (e && e.includes('@')) out.add(e);
    }
    for (const i of identities) if (i.email) out.add(i.email);
    return Array.from(out);
  }, [identities]);

  // For a message in a shared/delegated mailbox, scope self-sent checks to
  // that mailbox's address rather than every identity across accounts (#2194).
  const selfSentEmails = React.useMemo(() => {
    const sharedId = replyTo?.jmapAccountId;
    if (!sharedId || sharedId === jmapClient.accountId) return ownEmails;
    const sharedName = jmapClient.currentSession?.accounts?.[sharedId]?.name?.trim();
    if (!sharedName || !sharedName.includes('@')) return ownEmails;
    return [sharedName];
  }, [replyTo?.jmapAccountId, ownEmails]);

  const replySource = React.useMemo<ReplySource | undefined>(
    () => (replyTo
      ? {
          from: replyTo.from.email ? [replyTo.from] : [],
          replyToAddresses: replyTo.replyToAddresses,
          to: replyTo.to,
          cc: replyTo.cc,
        }
      : undefined),
    [replyTo],
  );

  const initialTo = React.useMemo<Recipient[]>(() => {
    if (draft) return toRecipientList(draft.to);
    if (!replyTo) return toRecipientList(prefillTo);
    if (mode === 'forward') return [];
    return toRecipientList(
      buildReplyRecipients(replySource, mode === 'replyAll' ? 'replyAll' : 'reply', ownEmails, selfSentEmails).to,
    );
    // Seeds state once; identity-based refinement happens in the effect below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [replyTo, draft, mode, prefillTo]);

  const initialCc = React.useMemo<Recipient[]>(() => {
    if (draft) return toRecipientList(draft.cc);
    if (!replyTo) return toRecipientList(prefillCc);
    if (mode !== 'replyAll') return [];
    return toRecipientList(buildReplyRecipients(replySource, 'replyAll', ownEmails, selfSentEmails).cc);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [replyTo, draft, mode, prefillCc]);

  const initialBcc = React.useMemo<Recipient[]>(
    () => (draft ? toRecipientList(draft.bcc) : toRecipientList(prefillBcc)),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [draft],
  );

  const initialSubject = React.useMemo(() => {
    if (draft) return draft.subject ?? '';
    if (!replyTo) return prefillSubject ?? '';
    // Strip stacked / foreign-language prefixes (AW:, WG:, Re[2]:) before
    // adding the locale's own so the chain doesn't grow on every hop.
    if (mode === 'forward') {
      return buildForwardSubject(replyTo.subject, t('email_composer.prefix.forward', 'Fwd:'));
    }
    return buildReplySubject(replyTo.subject, t('email_composer.prefix.reply', 'Re:'));
  }, [replyTo, draft, mode, prefillSubject, t]);

  // The quoted HTML with `cid:` images swapped for placeholders that carry
  // the cid; the hydration effect below fetches the blobs (#163/#543).
  const seedHtml = React.useMemo(() => {
    const raw = draft ? draft.htmlBody : replyTo?.htmlBody;
    if (!raw) return { html: undefined as string | undefined, cids: [] as string[] };
    const ids = new Set((draft ? draft.attachments : replyTo?.attachments)
      ?.flatMap((a) => (a.cid ? [stripMessageIdBrackets(a.cid)] : [])) ?? []);
    const { html, cids } = rewriteCidImagesForEditor(stripDangerousTags(raw), ids);
    return { html, cids };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Remote images in a quoted original stay blocked in the editor whenever
  // the viewer blocks them; the sent HTML keeps them. Read once: the editor
  // page is built on mount.
  const blockRemoteImages = React.useMemo(() => {
    const settings = useSettingsStore.getState();
    const sender = replyTo?.from.email?.trim().toLowerCase();
    return shouldBlockEditorRemoteImages({
      seedHtml: draft ? draft.htmlBody : replyTo?.htmlBody,
      isDraft: !!draft,
      externalContentPolicy: remoteBlockedByOrg ? 'block' : settings.externalContentPolicy,
      senderTrusted: !remoteBlockedByOrg && !!sender && (
        settings.isSenderTrusted(sender)
        || useContactsStore.getState().trustedSenderEmails.includes(sender)
      ),
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const initialBodyHtml = React.useMemo(
    () => {
      if (draft) {
        if (seedHtml.html) return seedHtml.html;
        if (draft.textBody) return `<div>${escapeHtml(draft.textBody).replace(/\r?\n/g, '<br>')}</div>`;
        return '<p><br></p>';
      }
      if (!replyTo) {
        return prefillBody
          ? `<div>${escapeHtml(prefillBody).replace(/\r?\n/g, '<br>')}</div><p><br></p>`
          : '<p><br></p>';
      }
      // Quick reply "More options" hands the typed text over as prefillBody;
      // it goes above the quote.
      const typed = prefillBody
        ? `<div>${escapeHtml(prefillBody).replace(/\r?\n/g, '<br>')}</div>`
        : '';
      return typed + buildInitialHtml(mode, {
        from: { name: replyTo.from.name, email: replyTo.from.email },
        to: replyTo.to,
        cc: replyTo.cc,
        subject: replyTo.subject,
        body: replyTo.body,
        htmlBody: seedHtml.html,
        receivedAt: replyTo.sentAt ?? replyTo.receivedAt,
      }, { timeFormat, locale, unknownLabel: t('common.unknown', 'Unknown'), labels: quoteLabels });
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  const [plainQuoteHeader] = React.useState(() => (replyTo && !draft
    ? buildQuoteHeader({
      mode: mode === 'compose' ? 'reply' : mode,
      email: { from: replyTo.from, to: replyTo.to, cc: replyTo.cc, subject: replyTo.subject, receivedAt: replyTo.sentAt ?? replyTo.receivedAt },
      timeFormat,
      locale,
      unknownLabel: t('common.unknown', 'Unknown'),
      labels: quoteLabels,
    }).text
    : ''));
  // Plain-text mode seed: the same quote as text, `> `-prefixed for replies.
  const initialPlainBody = React.useMemo(() => {
    if (draft) return draft.textBody ?? (draft.htmlBody ? htmlToPlainText(stripDangerousTags(draft.htmlBody)) : '');
    if (!replyTo) return prefillBody ?? '';
    const body = replyTo.body ?? (replyTo.htmlBody ? htmlToPlainText(stripDangerousTags(replyTo.htmlBody)) : '');
    return plainQuoteSeed(prefillBody, plainQuoteHeader, body, mode === 'forward');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Attachments carried over from the original (forward) or the re-opened
  // draft. Blobs are account-scoped: a message in a shared/group account has
  // to be re-uploaded into the user's own account before it can be sent.
  // Inline images referenced from the quoted body are hydrated separately
  // and never shown as file chips.
  const seedAttachments = replyTo?.attachments ?? draft?.attachments;
  const seedOwnerAccountId = replyTo?.jmapAccountId ?? (draft?.secured ? undefined : draft?.jmapAccountId);
  const seedCidSet = React.useMemo(() => new Set(seedHtml.cids), [seedHtml.cids]);
  // A forward that starts in plain text has no place for them in the text:
  // there they go along as files. A reply leaves them out, as it does files.
  const [picturesAsFiles] = React.useState(() => plainTextMode && isReplyLike && mode === 'forward');
  const isSeedInline = React.useCallback(
    (a: { cid?: string; disposition?: string }) =>
      !picturesAsFiles && !!a.cid && seedCidSet.has(stripMessageIdBrackets(a.cid)),
    [seedCidSet, picturesAsFiles],
  );
  // The parts behind the pictures in the text, known before their bytes are:
  // a save or send in the meantime carries them.
  const [seedPictures] = React.useState<AttachmentEntry[]>(() => {
    // A message that starts in plain text shows no pictures.
    if (plainTextMode) return [];
    return seedHtml.cids.flatMap((cid) => {
      const part = seedAttachments?.find((a) => a.cid && stripMessageIdBrackets(a.cid) === cid && a.blobId);
      if (!part) return [];
      return [{
        localId: `seed-cid-${cid}`,
        name: part.name || 'image',
        type: inlineImageType(part.type, null),
        size: part.size ?? 0,
        uri: '',
        inline: true,
        cid,
        // One of another account has to be copied first.
        blobId: seedOwnerAccountId ? undefined : part.blobId,
        uploading: !!seedOwnerAccountId,
      }];
    });
  });
  const initialAttachments = React.useMemo<AttachmentEntry[]>(() => {
    if (!seedAttachments?.length) return [];
    const files = seedAttachments
      .filter((a) => !!a.blobId && !isSeedInline(a))
      .map((a) => ({
        localId: `seed-${a.blobId}`,
        name: visibleFileName(a.name ?? '') || 'attachment',
        type: a.type || 'application/octet-stream',
        size: a.size ?? 0,
        uri: '',
        inline: false,
        blobId: seedOwnerAccountId ? undefined : a.blobId,
        uploading: !!seedOwnerAccountId,
      }));
    // Pictures being copied are listed until they are there: the message
    // can't be saved or sent whole before that.
    return [...seedPictures.filter((p) => p.uploading), ...files];
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const [toRecipients, setToRecipients] = React.useState<Recipient[]>(initialTo);
  const [ccRecipients, setCcRecipients] = React.useState<Recipient[]>(initialCc);
  const [bccRecipients, setBccRecipients] = React.useState<Recipient[]>(initialBcc);
  const [ccVisible, setCcVisible] = React.useState(initialCc.length > 0 || initialBcc.length > 0);
  const [bccVisible, setBccVisible] = React.useState(initialBcc.length > 0);
  const [toInput, setToInput] = React.useState('');
  const [ccInput, setCcInput] = React.useState('');
  const [bccInput, setBccInput] = React.useState('');
  const [subject, setSubject] = React.useState(initialSubject);
  const [bodyHtml, setBodyHtml] = React.useState(initialBodyHtml);
  // What the editor page is built from when it mounts: the initial body, or
  // the converted one after a switch from plain text.
  const [editorSeedHtml, setEditorSeedHtml] = React.useState(initialBodyHtml);
  const [plainBody, setPlainBody] = React.useState(initialPlainBody);
  const plainSelectionRef = React.useRef<{ start: number; end: number } | null>(null);
  const [activeField, setActiveField] = React.useState<Field | null>(null);
  const [attachments, setAttachments] = React.useState<AttachmentEntry[]>(initialAttachments);
  const [requestReadReceipt, setRequestReadReceipt] = React.useState(requestReadReceiptDefault);
  // Per-message submission options and priority (webmail composer options
  // menu): DSN and REQUIRETLS ride on the envelope, priority on the headers.
  const [requestDsn, setRequestDsn] = React.useState(requestDsnDefault);
  const [requireTls, setRequireTls] = React.useState(false);
  const initialPriority: MessagePriority = draft?.priority ?? 'normal';
  const [priority, setPriority] = React.useState<MessagePriority>(initialPriority);
  const [optionsSheetOpen, setOptionsSheetOpen] = React.useState(false);
  const [formatBarOpen, setFormatBarOpen] = React.useState(false);
  // Tags (webmail composer Tags menu, #1610): a draft keeps its own, a reply
  // or forward starts with the original's; the draft and the sent copy carry
  // them. A group account's message offers the group's shared tags.
  const [initialTags] = React.useState<string[]>(() => initialTagTokens(draft ? draft.keywords : replyTo?.keywords));
  const [tagTokens, setTagTokens] = React.useState<string[]>(initialTags);
  const [tagSheetOpen, setTagSheetOpen] = React.useState(false);
  const tagKeywordDefs = useAccountKeywordDefs(replyTo?.jmapAccountId);
  const tagSheetEmails = React.useMemo(() => [{ keywords: tagTokensAsKeywords(tagTokens) } as unknown as Email], [tagTokens]);
  // Sign / encrypt with OpenPGP or S/MIME (#58), per message.
  const [secureMode, setSecureMode] = React.useState<SecureMode>(draft?.secured?.mode ?? 'pgp');
  const [secureSign, setSecureSign] = React.useState(!!draft?.secured?.sign);
  const [secureEncrypt, setSecureEncrypt] = React.useState(!!draft?.secured?.encrypt);
  const [unlockRecord, setUnlockRecord] = React.useState<CryptoKeyRecord | null>(null);
  const [unlockReason, setUnlockReason] = React.useState<'sign' | 'read'>('sign');
  const unlockResolveRef = React.useRef<((ok: boolean) => void) | null>(null);
  const composerOptions = React.useMemo<ComposerOptions>(
    () => ({ requestReadReceipt, requestDsn, requireTls, priority, secureMode, sign: secureSign, encrypt: secureEncrypt }),
    [requestReadReceipt, requestDsn, requireTls, priority, secureMode, secureSign, secureEncrypt],
  );
  // Read when the sheet opens: the session may have arrived since the
  // composer did.
  const dsnAvailable = optionsSheetOpen && supportsSubmissionExtension('DSN');
  const requireTlsAvailable = optionsSheetOpen && supportsSubmissionExtension('REQUIRETLS');
  const onComposerOptionsChange = React.useCallback((next: Partial<ComposerOptions>) => {
    if (next.requestReadReceipt !== undefined) setRequestReadReceipt(next.requestReadReceipt);
    if (next.requestDsn !== undefined) setRequestDsn(next.requestDsn);
    if (next.requireTls !== undefined) setRequireTls(next.requireTls);
    if (next.priority !== undefined) setPriority(next.priority);
    if (next.secureMode !== undefined) setSecureMode(next.secureMode);
    if (next.sign !== undefined) setSecureSign(next.sign);
    if (next.encrypt !== undefined) setSecureEncrypt(next.encrypt);
  }, []);
  const [subAddressTag, setSubAddressTag] = React.useState('');
  const [fromOverride, setFromOverride] = React.useState<{ name: string; email: string } | null>(null);
  const [selState, setSelState] = React.useState<RichTextSelectionState>({
    bold: false, italic: false, underline: false, strikeThrough: false,
    ul: false, ol: false, blockquote: false, h1: false, h2: false,
    alignLeft: false, alignCenter: false, alignRight: false, link: false,
  });

  const editorRef = React.useRef<RichTextEditorHandle>(null);
  const collapseReplyQuote = isReplyLike && (mode === 'reply' || mode === 'replyAll');
  const quoteToggleLabels = React.useMemo(() => ({
    show: t('email_viewer.show_quoted_text', 'Show quoted text'),
    hide: t('email_viewer.hide_quoted_text', 'Hide quoted text'),
  }), [t]);
  // The label column grows with the system font size: at 1.3 "Betreff"
  // wrapped into "Betref" / "f" in a fixed 56 dp column.
  const { fontScale, height: windowHeight } = useWindowDimensions();
  const fieldLabelWidth = React.useMemo(() => ({ width: Math.round(56 * Math.max(1, fontScale)) }), [fontScale]);
  const subjectRef = React.useRef<TextInput>(null);
  const plainBodyRef = React.useRef<TextInput>(null);
  const [subjectFocused, setSubjectFocused] = React.useState(false);

  // The composer's ScrollView and its live offset. On Android the editor page
  // hands back the caret-reveal pans it undoes (see `pinVisualViewport` in
  // editor-html); scrolling the composer by the same amount keeps the caret
  // where the pan had put it, without leaving the body drawn shifted up.
  const bodyScrollRef = React.useRef<ScrollView>(null);
  const bodyScrollY = React.useRef(0);
  const onEditorViewportShift = React.useCallback((dy: number) => {
    const y = Math.max(0, bodyScrollY.current + dy);
    bodyScrollY.current = y;
    bodyScrollRef.current?.scrollTo({ y, animated: false });
  }, []);
  const isPickingSuggestion = React.useRef(false);
  // Track inline-image placeholders that haven't yet been rewritten to cid:
  // until send time. Maps cid → blobId/type/name/size.
  const inlineRegistryRef = React.useRef<Map<string, AttachmentEntry>>(new Map());
  // A re-opened draft's attachments and inline images are parts of that
  // draft: their blobIds die with each version a save replaces (#849), and an
  // upload expires once nothing references it. This maps the blobId each
  // entry holds to the matching part of the latest saved version, which
  // `buildOutgoing` sends. Kept out of the attachment state so the dirty
  // snapshot does not change on every save.
  const draftPartBlobsRef = React.useRef(initialDraftPartBlobState());

  const getAutocomplete = useContactsStore((s) => s.getAutocomplete);
  const getGroupRecipients = useContactsStore((s) => s.getGroupRecipients);
  const loadRecentRecipients = useContactsStore((s) => s.loadRecentRecipients);
  const contactsVersion = useContactsStore((s) => s.contacts);
  const recentVersion = useContactsStore((s) => s.recentRecipients);
  const findContactByEmail = useContactsStore((s) => s.findContactByEmail);
  const lookupDirectory = useContactsStore((s) => s.lookupDirectory);
  const directoryVersion = useContactsStore((s) => s.directory);
  const directoryStatus = useContactsStore((s) => s.directoryStatus);
  const fetchDirectory = useContactsStore((s) => s.fetchDirectory);
  const searchRecipients = useContactsStore((s) => s.searchRecipients);
  // A known Sent folder makes the on-demand server search worth offering.
  const canSearchServer = useContactsStore((s) => s.sentMailboxId != null);
  const [serverHits, setServerHits] = React.useState<{ query: string; results: RecipientSuggestion[] } | null>(null);
  const [searchingServer, setSearchingServer] = React.useState(false);

  // People in the company directory are suggested too (webmail loads the
  // directory at sign-in); the store keeps one load per login.
  React.useEffect(() => {
    if (directoryStatus === 'idle' && !loginMovedFrom(ownerLoginRef.current)) void fetchDirectory();
  }, [directoryStatus, fetchDirectory]);

  React.useEffect(() => {
    if (sentMailbox?.id) void loadRecentRecipients(sentMailbox.id);
  }, [sentMailbox?.id, loadRecentRecipients]);

  const inputFor = (field: Field | null) =>
    field === 'to' ? toInput : field === 'cc' ? ccInput : field === 'bcc' ? bccInput : '';
  // The full-screen recipient picker (U-069) for a field whose inline
  // suggestions would have no room; it owns the suggestions while open.
  const [pickerField, setPickerField] = React.useState<Field | null>(null);
  const pickerClosedAtRef = React.useRef<number | null>(null);
  // The bottom edge of each address row in window coordinates, measured
  // while it has the focus, to tell whether the list fits under it.
  const fieldRowRefs = React.useRef<Partial<Record<Field, View | null>>>({});
  const [activeFieldBottom, setActiveFieldBottom] = React.useState<number | null>(null);
  const suggestField = pickerField ?? activeField;
  const suggestionQuery = inputFor(suggestField);
  const alreadySelected = React.useMemo(
    () => new Set(
      [...toRecipients, ...ccRecipients, ...bccRecipients]
        .flatMap((r) => (r.group ? r.group.members.map((m) => m.email) : [r.email]))
        .map((e) => e.toLowerCase()),
    ),
    [toRecipients, ccRecipients, bccRecipients],
  );
  const suggestions = React.useMemo<RecipientSuggestion[]>(() => {
    const q = suggestionQuery.trim();
    if (q.length < 1) return [];
    return mergeRecipientSuggestions({
      local: getAutocomplete(q, 16),
      isContact: (s) => !!s.group || !!findContactByEmail(s.email),
      directory: lookupDirectory(q, 16),
      server: serverHits?.query === q ? serverHits.results : [],
      exclude: alreadySelected,
      limit: 8,
    });
    // contactsVersion/recentVersion/directoryVersion re-run the lookup when the store loads.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [suggestionQuery, alreadySelected, getAutocomplete, findContactByEmail, lookupDirectory, serverHits, contactsVersion, recentVersion, directoryVersion]);

  // On demand: search the Sent folder on the server for recipients matching
  // what is typed, and add new ones below the suggestions (webmail
  // handleServerSearch). Only for the login the message is written in.
  const searchServer = async () => {
    const q = suggestionQuery.trim();
    if (!q || searchingServer || loginMovedFrom(ownerLoginRef.current)) return;
    setSearchingServer(true);
    try {
      const results = await searchRecipients(q);
      if (!loginMovedFrom(ownerLoginRef.current)) setServerHits({ query: q, results });
    } finally {
      setSearchingServer(false);
    }
  };

  const setterFor = (field: Field) =>
    field === 'to' ? setToRecipients : field === 'cc' ? setCcRecipients : setBccRecipients;
  const inputSetterFor = (field: Field) =>
    field === 'to' ? setToInput : field === 'cc' ? setCcInput : setBccInput;

  const pickSuggestion = (s: RecipientSuggestion) => {
    isPickingSuggestion.current = true;
    const field = suggestField ?? 'to';
    let recipient: Recipient;
    if (s.group) {
      const members = getGroupRecipients(s.group.id)
        .filter((m) => !alreadySelected.has(m.email.toLowerCase()))
        .map((m) => ({ name: m.name || undefined, email: m.email }));
      if (members.length === 0) {
        inputSetterFor(field)('');
        return;
      }
      recipient = { name: s.name, email: '', group: { members } };
    } else {
      recipient = { name: s.name, email: s.email };
    }
    setterFor(field)((prev) => [...prev, recipient]);
    inputSetterFor(field)('');
  };

  // The identities last read for this login stand in while the server can't
  // be asked (offline, or the session not up yet), so From and Send work and
  // the message waits in the Outbox. Read again once back online, or once
  // the session is up.
  const online = useNetworkStore((s) => s.online);
  const sessionUp = useAuthStore((s) => !!s.session);
  const activeLogin = useAccountStore((s) => s.activeAccountId);
  const [identitiesFresh, setIdentitiesFresh] = React.useState(false);
  React.useEffect(() => {
    // Only the login the message is written in: while another one is active,
    // its identities would take the place of this one's.
    if (identitiesFresh || loginMovedFrom(ownerLoginRef.current)) return;
    let cancelled = false;
    const login = ownerLoginRef.current;
    // The login's own identity first (lib/identity-order), as in the
    // settings store: Stalwart 1.x lists a group's identity ahead of it.
    const username = jmapClient.username || useAccountStore.getState().getActiveAccount()?.username || '';
    // On a changed server the id picked can name another sender: go by the address.
    const keepSender = (next: Identity[]) => {
      const email = openedOnThisServer() ? undefined : senderEmailRef.current;
      if (email) setSelectedIdentityId(next.find((i) => i.email.toLowerCase() === email)?.id ?? null);
    };
    const recent = freshCachedIdentities(login);
    if (recent) {
      keepSender(recent);
      setIdentities(sortIdentities(recent, username));
      setIdentityError(null);
      setIdentitiesFresh(true);
      return;
    }
    void (async () => {
      if (!online) {
        const cached = sortIdentities(await readCachedIdentities(login), username);
        if (!cancelled && cached.length > 0) {
          setIdentities((prev) => (prev.length > 0 ? prev : cached));
          setIdentityError(null);
        }
      }
      const result = await loadComposerIdentities(login, async () => {
        const loaded = await getIdentities();
        // Nothing of another login is kept for this one.
        assertComposerLogin(login);
        return loaded;
      });
      if (cancelled || loginMovedFrom(login)) return;
      if (result.identities.length > 0 || result.fresh) {
        keepSender(result.identities);
        setIdentities(sortIdentities(result.identities, username));
        setIdentityError(null);
        if (result.fresh) useSettingsStore.getState().setFreshIdentities(result.identities, login);
      } else if (result.error) {
        setIdentityError(result.error);
      }
      setIdentitiesFresh(result.fresh);
    })();
    return () => { cancelled = true; };
  }, [online, sessionUp, identitiesFresh, activeLogin]);

  // Once the identities are known, recompute the reply recipients so every
  // own alias is dropped from a reply-all (the initial seed only knew the
  // login address). Skipped when the user already edited the fields.
  const recipientsRefinedRef = React.useRef(false);
  React.useEffect(() => {
    if (recipientsRefinedRef.current || identities.length === 0) return;
    if (!isReplyLike || mode === 'forward') return;
    recipientsRefinedRef.current = true;
    const sameList = (a: Recipient[], b: Recipient[]) =>
      a.length === b.length && a.every((r, i) => r.email === b[i].email);
    if (!sameList(toRecipients, initialTo) || !sameList(ccRecipients, initialCc)) return;
    const { to, cc } = buildReplyRecipients(
      replySource,
      mode === 'replyAll' ? 'replyAll' : 'reply',
      ownEmails,
      selfSentEmails,
    );
    const nextTo = toRecipientList(to);
    const nextCc = toRecipientList(cc);
    if (!sameList(nextTo, toRecipients)) setToRecipients(nextTo);
    if (!sameList(nextCc, ccRecipients)) {
      setCcRecipients(nextCc);
      if (nextCc.length > 0) setCcVisible(true);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [identities]);

  // Re-upload attachments that live in another account's blob store (forward
  // from a shared folder) into the user's own account.
  React.useEffect(() => {
    if (!seedOwnerAccountId || !seedAttachments?.length) return;
    let cancelled = false;
    void (async () => {
      for (const a of seedAttachments) {
        if (!a.blobId || isSeedInline(a)) continue;
        const localId = `seed-${a.blobId}`;
        try {
          const buf = await jmapClient.fetchBlobArrayBuffer(a.blobId, a.name, a.type, seedOwnerAccountId);
          const up = await uploadBytesForLogin(ownerLoginRef.current, new Uint8Array(buf), a.type || 'application/octet-stream');
          if (cancelled) return;
          // The copy is no edit. A draft saved since it was opened, though,
          // may lack this file and is saved again.
          baselineRef.current = withSnapshotAttachment(baselineRef.current, localId, up.blobId);
          if (lastSavedRef.current && draft && draftIdRef.current === draft.id) {
            lastSavedRef.current = withSnapshotAttachment(lastSavedRef.current, localId, up.blobId);
          }
          updateAttachment(localId, { blobId: up.blobId, size: up.size, uploading: false });
        } catch (e) {
          if (!cancelled) {
            updateAttachment(localId, {
              uploading: false,
              error: e instanceof Error ? e.message : t('email_composer.upload_failed_short', 'Upload failed'),
            });
          }
        }
      }
    })();
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Hydrate the quoted original's inline images: register each part so it is
  // re-attached inline on send (#163/#543), then fetch its blob and show it
  // as a data URL. Cross-account blobs are re-uploaded into our account.
  React.useEffect(() => {
    if (seedPictures.length === 0 || !seedAttachments?.length) return;
    let cancelled = false;
    for (const picture of seedPictures) inlineRegistryRef.current.set(picture.cid!, picture);
    // A save in between replaces the draft the parts were opened from: they
    // are read from the version that holds them now.
    const readPart = async (blobId: string, name?: string | null, type?: string): Promise<Uint8Array> => {
      for (;;) {
        const live = liveBlobId(draftPartBlobsRef.current, blobId);
        try {
          const account = live === blobId ? seedOwnerAccountId : draftAccountRef.current;
          return new Uint8Array(await jmapClient.fetchBlobArrayBuffer(live, name ?? undefined, type, account));
        } catch (err) {
          if (liveBlobId(draftPartBlobsRef.current, blobId) === live) throw err;
        }
      }
    };
    void (async () => {
      const map = new Map<string, string>();
      for (const { cid: pictureCid, localId } of seedPictures) {
        const cid = pictureCid!;
        const att = seedAttachments.find((a) => a.cid && stripMessageIdBrackets(a.cid) === cid && a.blobId);
        if (!att?.blobId) continue;
        try {
          const bytes = await readPart(att.blobId, att.name, att.type);
          // Never the part's type as it came: it goes into the data URI and
          // into the part sent with the reply.
          const mime = inlineImageType(att.type, sniffImageMime(bytes));
          let blobId = att.blobId;
          if (seedOwnerAccountId) blobId = (await uploadBytesForLogin(ownerLoginRef.current, bytes, mime)).blobId;
          const entry = inlineRegistryRef.current.get(cid);
          // Taken out of the message meanwhile.
          if (!entry) continue;
          map.set(cid, `data:${mime};base64,${bytesToBase64(bytes)}`);
          const ready = { type: mime, size: att.size ?? bytes.byteLength, blobId, uploading: false };
          inlineRegistryRef.current.set(cid, { ...entry, ...ready });
          // Copied: a picture in the text leaves the list, one that became a
          // file with a switch to plain text stays.
          if (seedOwnerAccountId && !cancelled) {
            setAttachments((prev) => prev.flatMap((a) => {
              if (a.localId !== localId) return [a];
              return a.inline ? [] : [{ ...a, ...ready }];
            }));
          }
        } catch (err) {
          console.warn('[compose] inline image hydration failed', err);
          if (seedOwnerAccountId && !cancelled) {
            updateAttachment(localId, {
              uploading: false,
              error: err instanceof Error ? err.message : t('email_composer.upload_failed_short', 'Upload failed'),
            });
          }
        }
      }
      if (cancelled || map.size === 0) return;
      // No change message since the editor loaded = the user has not typed
      // yet, so the editor still holds the seeded body (normalised by the
      // WebView DOM, which is why it can differ from the raw server HTML).
      const untouched = !plainTextMode && latestRef.current.bodyHtml === initialBodyHtml;
      let live = latestRef.current.bodyHtml;
      try {
        live = (await editorRef.current?.getHtml()) ?? live;
      } catch { /* fall back to the last change message */ }
      const next = replaceInlineImagePlaceholders(live, map);
      if (next !== live) {
        setBodyHtml(next);
        editorRef.current?.setHtml(next);
      }
      // The hydrated images are part of the untouched baseline, not an edit.
      if (untouched) {
        // Rebase on the body the composer now holds: comparing it with the
        // raw server HTML made every re-opened draft with inline images look
        // edited, and the autosave replaced (and destroyed) it unasked.
        baselineRef.current = withSnapshotBody(baselineRef.current, next);
        if (lastSavedRef.current) lastSavedRef.current = withSnapshotBody(lastSavedRef.current, next);
      } else {
        baselineRef.current = replaceInlineImagePlaceholders(baselineRef.current, map);
        if (lastSavedRef.current) lastSavedRef.current = replaceInlineImagePlaceholders(lastSavedRef.current, map);
      }
    })();
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // A new message started while a shared folder is open sends as that
  // mailbox's owner when the user has an identity for it (webmail 129f545a).
  // Read once: it is the folder the message was started from. Own folders
  // resolve to nothing, so they keep the preferred identity below.
  const composeFromAccountEmail = React.useMemo(() => {
    const { mailboxes: all, currentMailboxId } = useEmailStore.getState();
    return resolveComposeAccountEmail(all, currentMailboxId);
  }, []);

  // Choose the identity once we know both the loaded identities and the
  // compose context: a re-opened draft keeps the identity it was written
  // with; a new message in a shared folder uses that folder's identity; a
  // reply or forward sends from the own identity the original was delivered
  // to (a reply to our own message, from the one that sent it); with
  // auto-select on, a reply to a catch-all alias on an owned domain takes
  // that address as a From override; otherwise the preferred ("Use as
  // default") identity, else the one matching the active account.
  React.useEffect(() => {
    if (selectedIdentityId || identities.length === 0) return;
    const activeEmail = useAccountStore.getState().getActiveAccount()?.email || jmapClient.username;
    // Identities can come from the offline cache before the session is up,
    // when the throwing `accountId` getter would crash the screen.
    const connectedAccountId = jmapClient.connectedAccountId;
    const preferredId = connectedAccountId ? preferredIdentityIds[connectedAccountId] : undefined;
    const defaultIdentity = defaultSenderIdentity(identities, activeEmail, preferredId)!;

    if (draft) {
      // And the From it was saved with, a tag or a custom address included.
      const sender = draftSender(identities, draft.from?.[0], { customFromEnabled, subAddressingEnabled, subAddressDelimiter });
      setSelectedIdentityId(sender.identityId ?? defaultIdentity.id);
      if (sender.subAddressTag) setSubAddressTag(sender.subAddressTag);
      if (sender.fromOverride) setFromOverride(sender.fromOverride);
      return;
    }
    if (!replyTo) {
      const composeId = findComposeIdentityId(identities, composeFromAccountEmail);
      if (composeId) {
        setSelectedIdentityId(composeId);
        return;
      }
    }
    if (replyTo) {
      // The catch-all From rewrite is opt-in and never used on a forward.
      const resolved = resolveReplyIdentity(identities, replyTo, {
        ownEmails: selfSentEmails,
        catchAll: autoSelectReplyIdentity && mode !== 'forward',
        // Without the organisation's custom From, only an exact identity (webmail email-composer.tsx).
        matchMode: customFromEnabled ? replyIdentityMatch : 'exact',
      });
      if (resolved) {
        setSelectedIdentityId(resolved.identityId);
        if (resolved.overrideEmail) {
          setFromOverride({ name: resolved.overrideName ?? '', email: resolved.overrideEmail });
        }
        return;
      }
    }
    setSelectedIdentityId(defaultIdentity.id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [identities, autoSelectReplyIdentity, replyIdentityMatch, customFromEnabled, replyTo, draft, selectedIdentityId, preferredIdentityIds]);

  const primaryIdentity = React.useMemo(() => {
    if (identities.length === 0) return null;
    const activeEmail = useAccountStore.getState().getActiveAccount()?.email || jmapClient.username;
    const connectedAccountId = jmapClient.connectedAccountId;
    const preferredId = connectedAccountId ? preferredIdentityIds[connectedAccountId] : undefined;
    const defaultIdentity = defaultSenderIdentity(identities, activeEmail, preferredId)!;
    return identities.find((i) => i.id === selectedIdentityId) ?? defaultIdentity;
  }, [identities, selectedIdentityId, preferredIdentityIds]);
  senderEmailRef.current = primaryIdentity?.email.toLowerCase();

  // Classification label (webmail use-composer-classification.ts): the
  // labels of the identity the message goes out from; the user's pick, else
  // a reply's original label (set by an internal sender), else the default.
  // A reopened draft starts with its own.
  const labelSenderEmail = primaryIdentity?.email;
  const policyEffective = usePolicyStore((s) => s.effective);
  const labelsPolicy = React.useMemo(
    () => labelsPolicyFor(labelSenderEmail),
    // Re-read when the policy changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [labelSenderEmail, policyEffective],
  );
  const [initialLabelChoice] = React.useState<string | null | undefined>(
    () => (draft ? reopenedLabelChoice(draft.labelHeaders, draft.from?.[0]?.email) : undefined),
  );
  const [labelChoice, setLabelChoice] = React.useState<string | null | undefined>(initialLabelChoice);
  const [labelInvalid, setLabelInvalid] = React.useState(false);
  const labelOriginal = React.useMemo(
    () => (replyTo && !draft ? labelOriginalOf(replyTo.labelHeaders, [replyTo.from]) : null),
    [replyTo, draft],
  );
  const sendLabel = React.useMemo(
    () => resolveLabel(labelsPolicy, labelChoice, labelOriginal),
    [labelsPolicy, labelChoice, labelOriginal],
  );
  // What a saved draft keeps (X-Bulwark-Label); undefined while labels are off.
  const draftLabelChoice = labelsPolicy.list.length === 0 ? undefined : (sendLabel?.id ?? null);

  // ── "@" mentions in the body (webmail #1134) ──────────────────────────
  // What follows the "@" being typed in the editor, null when none is.
  const [mentionQuery, setMentionQuery] = React.useState<string | null>(null);
  // Settings > Composing: mentions can be turned off, and a picked contact
  // who isn't a recipient yet joins To, Cc or nothing (webmail
  // recipientMentionsEnabled, mentionAddsRecipientTo; 'off' offers the
  // recipients only).
  const recipientMentionsEnabled = useSettingsStore((s) => s.recipientMentionsEnabled);
  const mentionAddsRecipientTo = useSettingsStore((s) => s.mentionAddsRecipientTo);
  // Who an "@" offers: To and Cc. Never Bcc - naming a blind-copied
  // recipient in the text would disclose them to everyone else.
  const mentionCandidates = React.useMemo(
    () => buildMentionCandidates(toRecipients, ccRecipients),
    [toRecipients, ccRecipients],
  );
  // Contacts come after the recipients; anyone already on the message is
  // left out, Bcc and the identity's own Bcc included.
  const mentionItems = React.useMemo<MentionCandidate[]>(() => {
    if (mentionQuery === null || !recipientMentionsEnabled) return [];
    const onMessage = new Set(
      [...toRecipients, ...ccRecipients, ...bccRecipients]
        .flatMap((r) => (r.group ? r.group.members.map((m) => m.email) : [r.email]))
        .concat((primaryIdentity?.bcc ?? []).map((r) => r.email))
        .map((e) => e.trim().toLowerCase()),
    );
    const contacts = mentionQuery && mentionAddsRecipientTo !== 'off'
      ? getAutocomplete(mentionQuery, 16)
        .filter((s) => !s.group && !!s.email && !onMessage.has(s.email.trim().toLowerCase()))
        .map((s) => ({ name: s.name || undefined, email: s.email }))
      : [];
    return mentionSuggestions(mentionCandidates, contacts, mentionQuery, mentionAddsRecipientTo === 'cc' ? 'cc' : 'to');
    // contactsVersion/recentVersion re-run the lookup when the store loads.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mentionQuery, mentionCandidates, toRecipients, ccRecipients, bccRecipients, primaryIdentity, getAutocomplete, contactsVersion, recentVersion, recipientMentionsEnabled, mentionAddsRecipientTo]);
  const pickMention = (candidate: MentionCandidate) => {
    editorRef.current?.insertMention(candidate.label, mentionHref(candidate.email));
    // A contact who isn't on the message yet joins To or Cc, as set.
    if (mentionAddsRecipientTo === 'off' || !candidate.addsTo) {
      // A recipient already: nothing to add.
    } else if (candidate.addsTo === 'cc') {
      setCcRecipients((prev) => addMentionedRecipient(prev, candidate, (c) => ({ name: c.name ?? '', email: c.email })));
      setCcVisible(true);
    } else {
      setToRecipients((prev) => addMentionedRecipient(prev, candidate, (c) => ({ name: c.name ?? '', email: c.email })));
    }
    setMentionQuery(null);
  };


  // Set once the user picks From by hand: their pick then brings its own
  // signature, also when it has none (webmail identityPickedByUser).
  const [identityPickedByUser, setIdentityPickedByUser] = React.useState(false);
  // An alias without a signature falls back to the primary identity's,
  // unless the user picked it.
  const ownSignatureIdentity = React.useMemo(
    () => signatureIdentityFor(primaryIdentity, identities, { pickedByUser: identityPickedByUser }),
    [primaryIdentity, identities, identityPickedByUser],
  );
  // The organisation signature and disclaimer of the webmail's policy, filled
  // in for the identity the message goes out from (webmail
  // hooks/use-org-signature.ts). The signature stands in for an identity
  // without one, or replaces every identity's when locked or hidden.
  const orgPolicy = usePolicyStore((s) => s.effective);
  const orgCompany = usePolicyStore((s) => s.links.companyName ?? '');
  const orgSetup = React.useMemo(
    () => orgSignatureSetup(policyForSender(orgPolicy, primaryIdentity?.email), primaryIdentity, null, orgCompany),
    [orgPolicy, primaryIdentity, orgCompany],
  );
  const signatureIdentity = React.useMemo(
    () => effectiveSignatureIdentity(ownSignatureIdentity, primaryIdentity, orgSetup.signature, orgSetup.restriction) ?? null,
    [ownSignatureIdentity, primaryIdentity, orgSetup],
  );
  // The disclaimer under the editor, read-only: it is added on send, never
  // part of the body or a draft. Not shown when the body already ends with
  // it (a message back from Undo), which gets no second copy (webmail
  // org-disclaimer-preview.tsx).
  const disclaimerBody = React.useDeferredValue(plainTextMode ? plainBody : bodyHtml);
  const orgDisclaimerText = React.useMemo(() => {
    const disclaimer = orgSetup.disclaimer;
    if (!disclaimer) return '';
    const carried = !!disclaimerBody && (plainTextMode
      ? textCarriesDisclaimer(disclaimerBody, disclaimer)
      : htmlCarriesDisclaimer(disclaimerBody, disclaimer));
    return carried ? '' : getPlainTextSignature({ textSignature: disclaimer.text, htmlSignature: disclaimer.html });
  }, [orgSetup, disclaimerBody, plainTextMode]);

  const openIdentityPicker = () => {
    if (identities.length <= 1) return;
    setIdentitySheetOpen(true);
  };

  // ── Recipients ───────────────────────────────────────────────────────

  // Typed-but-uncommitted text is parsed the same way a paste is; leftovers
  // that are not addresses count as invalid and block Send.
  const typedRecipients = React.useMemo(() => {
    const parseField = (input: string, existing: Recipient[]) => {
      if (!input.trim()) return { valid: [] as Recipient[], invalid: [] as string[] };
      const { valid, invalid } = splitPastedRecipients(input, Array.from(alreadySelected));
      return {
        valid: valid.map(fromParsed).filter((r) => !existing.some((e) => e.email.toLowerCase() === r.email.toLowerCase())),
        invalid,
      };
    };
    return {
      to: parseField(toInput, toRecipients),
      cc: parseField(ccInput, ccRecipients),
      bcc: parseField(bccInput, bccRecipients),
    };
  }, [toInput, ccInput, bccInput, toRecipients, ccRecipients, bccRecipients, alreadySelected]);

  const finalTo = React.useMemo(() => [...toRecipients, ...typedRecipients.to.valid], [toRecipients, typedRecipients]);
  const finalCc = React.useMemo(() => [...ccRecipients, ...typedRecipients.cc.valid], [ccRecipients, typedRecipients]);
  const finalBcc = React.useMemo(() => [...bccRecipients, ...typedRecipients.bcc.valid], [bccRecipients, typedRecipients]);
  const invalidTyped = [...typedRecipients.to.invalid, ...typedRecipients.cc.invalid, ...typedRecipients.bcc.invalid];

  // Move what was typed into chips (blur / submit). Unparseable leftovers
  // stay in the input so nothing the user typed is silently dropped.
  const addTyped = (field?: Field) => {
    const fields: Field[] = field ? [field] : ['to', 'cc', 'bcc'];
    for (const f of fields) {
      const parsed = typedRecipients[f];
      if (parsed.valid.length) {
        setterFor(f)((prev) => {
          const existing = new Set(prev.flatMap((r) => (r.group ? r.group.members.map((m) => m.email) : [r.email])).map((e) => e.toLowerCase()));
          const unique = parsed.valid.filter((r) => !existing.has(r.email.toLowerCase()));
          return unique.length ? [...prev, ...unique] : prev;
        });
      }
      const leftover = parsed.invalid.join(' ');
      if (leftover !== inputFor(f)) inputSetterFor(f)(leftover);
    }
  };

  const [chipMenu, setChipMenu] = React.useState<{ field: Field; index: number } | null>(null);
  const chipMenuRecipient = chipMenu ? (chipMenu.field === 'to' ? toRecipients : chipMenu.field === 'cc' ? ccRecipients : bccRecipients)[chipMenu.index] : null;
  const removeChip = (field: Field, index: number) =>
    setterFor(field)((prev) => prev.filter((_, i) => i !== index));
  const moveChip = (from: Field, index: number, to: Field) => {
    const list = from === 'to' ? toRecipients : from === 'cc' ? ccRecipients : bccRecipients;
    const r = list[index];
    if (!r) return;
    removeChip(from, index);
    setterFor(to)((prev) => [...prev, r]);
    if (to === 'cc') setCcVisible(true);
    if (to === 'bcc') { setCcVisible(true); setBccVisible(true); }
  };
  const chipMenuOptions = React.useMemo<SheetOption[]>(() => {
    if (!chipMenu || !chipMenuRecipient) return [];
    const r = chipMenuRecipient;
    const fieldLabel = (f: Field) => (f === 'to' ? t('email_composer.to', 'To') : f === 'cc' ? t('email_composer.cc', 'Cc') : t('email_composer.bcc', 'Bcc'));
    const opts: SheetOption[] = [];
    for (const target of (['to', 'cc', 'bcc'] as Field[]).filter((f) => f !== chipMenu.field)) {
      opts.push({
        label: t('email_composer.recipient_move_to', 'Move to {field}', { field: fieldLabel(target) }),
        onPress: () => moveChip(chipMenu.field, chipMenu.index, target),
      });
    }
    if (!r.group) {
      opts.push({
        label: t('email_composer.recipient_copy', 'Copy address'),
        onPress: () => { void Clipboard.setStringAsync(r.email); },
      });
      opts.push({
        label: t('email_composer.recipient_add_contact', 'Add to contacts'),
        onPress: () => navigation.navigate('ContactForm', { prefill: { email: r.email, name: r.name || undefined } }),
      });
    }
    opts.push({
      label: t('email_composer.recipient_remove', 'Remove'),
      destructive: true,
      onPress: () => removeChip(chipMenu.field, chipMenu.index),
    });
    return opts;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chipMenu, chipMenuRecipient, t]);

  const hasUploadInFlight = attachments.some((a) => a.uploading);
  // The opened draft's own parts are still being copied from its account:
  // the autosave waits, since a save replaces the draft that holds them.
  const copyingDraftParts = !!draft && attachments.some((a) => a.uploading && a.localId.startsWith('seed-'));
  const hasUploadError = attachments.some((a) => !!a.error);
  const allChipsValid = [...finalTo, ...finalCc, ...finalBcc].every(chipIsValid);
  const hasValidRecipients = finalTo.length > 0 && allChipsValid && invalidTyped.length === 0;
  const bodyPlain = React.useMemo(
    () => (plainTextMode ? plainBody : htmlToPlainText(bodyHtml)),
    [plainTextMode, plainBody, bodyHtml],
  );
  const hasBodyContent = bodyPlain.trim().length > 0
    || attachments.some((a) => a.blobId && !a.error);
  const canSend =
    !sending &&
    !hasUploadInFlight &&
    !hasUploadError &&
    hasValidRecipients &&
    hasBodyContent &&
    !!primaryIdentity &&
    !!sentMailbox;

  // ── Dirty tracking / drafts ──────────────────────────────────────────

  const snapshotOf = (s: {
    to: Recipient[]; cc: Recipient[]; bcc: Recipient[]; subject: string; body: string;
    attachments: AttachmentEntry[];
    /** A priority change alone is an edit worth saving (webmail #970). */
    priority?: MessagePriority;
    /** So is a tag change; left out, the tags the message started with. */
    tags?: string[];
    /** And a classification label change; left out, the one it started with. */
    label?: string | null;
  }) => JSON.stringify({
    to: s.to.map((r) => [r.name, r.email, r.group?.members.map((m) => m.email)]),
    cc: s.cc.map((r) => [r.name, r.email, r.group?.members.map((m) => m.email)]),
    bcc: s.bcc.map((r) => [r.name, r.email, r.group?.members.map((m) => m.email)]),
    subject: s.subject,
    body: s.body,
    att: s.attachments.filter((a) => !a.inline).map((a) => a.blobId ?? a.localId),
    pri: s.priority ?? 'normal',
    tags: [...(s.tags ?? initialTags)].sort(),
    label: s.label === undefined ? initialLabelChoice ?? null : s.label,
  });

  // Memoized: the snapshot copies the whole body, and the screen re-renders
  // for plenty that doesn't touch it (PF8).
  const currentSnapshot = React.useMemo(() => snapshotOf({
    to: finalTo, cc: finalCc, bcc: finalBcc, subject,
    body: plainTextMode ? plainBody : bodyHtml, attachments, priority, tags: tagTokens, label: labelChoice,
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }), [finalTo, finalCc, finalBcc, subject, plainTextMode, plainBody, bodyHtml, attachments, priority, tagTokens, labelChoice]);
  const baselineRef = React.useRef(snapshotOf({
    to: initialTo, cc: initialCc, bcc: initialBcc, subject: initialSubject,
    body: plainTextMode ? initialPlainBody : initialBodyHtml, attachments: initialAttachments,
    priority: initialPriority,
  }));
  // Snapshot at the last successful draft save (null = never saved).
  const lastSavedRef = React.useRef<string | null>(draft ? baselineRef.current : null);
  const draftIdRef = React.useRef<string | null>(draft?.id ?? null);
  // The account `draftIdRef` lives in, undefined for the login's own: a
  // group identity's draft lives in the group's Drafts (#1090), and a send
  // undone or a scheduled one cancelled for editing comes back in the
  // account it was sent from. Email ids repeat across accounts, so the old
  // version is destroyed there and nowhere else.
  const draftAccountRef = React.useRef<string | undefined>(draft?.jmapAccountId);
  const draftAccount = () => draftAccountRef.current ?? jmapClient.accountId;
  const messageIdRef = React.useRef<string | null>(draft?.messageId?.[0] ?? null);
  const inflightSaveRef = React.useRef<Promise<string | null> | null>(null);
  const saveTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastSaveAtRef = React.useRef(0);
  const allowLeaveRef = React.useRef(false);
  const sendingRef = React.useRef(false);
  /** The send under way; settles when it is through, was stopped or failed. */
  const sendRunRef = React.useRef<Promise<void> | null>(null);
  // Counts the sends and closes that were stopped or failed: the autosave
  // they held back is planned again.
  const [unsentRuns, countUnsentRun] = React.useReducer((n: number) => n + 1, 0);
  // The login this message was started in (see lib/draft-login).
  const ownerLoginRef = React.useRef(useAccountStore.getState().activeAccountId);
  // Whether the ids the composer was opened with, and those this render reads
  // from the stores, still name the same things (lib/server-change).
  const [openedOnThisServer] = React.useState(() => sameServerCheck(ownerLoginRef.current));
  const sameServer = sameServerCheck(ownerLoginRef.current);
  const assertSameServer = () => {
    assertServerChecked();
    if (!sameServer()) throw new Error('The mail server changed');
  };
  React.useEffect(() => onServerChange((accountId) => {
    if (accountId !== ownerLoginRef.current) return;
    // The version saved on the old server: the text becomes a new draft.
    draftIdRef.current = null;
    draftAccountRef.current = undefined;
    lastSavedRef.current = null;
    countUnsentRun();
  }), []);
  const discardedRef = React.useRef(false);
  const hasMultipleAccounts = useAccountStore((s) => s.accounts.length > 1);
  const loginMoved = () => loginMovedFrom(ownerLoginRef.current);
  /** The address of the login this message was started in, for the "switch back" alerts. */
  const ownerAccountLabel = () => {
    const owner = ownerLoginRef.current ? useAccountStore.getState().getAccountById(ownerLoginRef.current) : undefined;
    return owner?.email || owner?.displayName || '';
  };
  // While the server can't take the draft (the session expired, or offline)
  // it is kept on the device and goes to Drafts once the session is back
  // (lib/compose-rescue), also when the composer was closed or the app
  // ended meanwhile.
  const [composeId] = React.useState(() => `compose-${generateUUID()}`);
  const composeIdRef = React.useRef(composeId);
  /** The last save didn't reach the server: it is on the device, or nowhere when that failed too. */
  const keptOnDeviceRef = React.useRef(false);
  const keptSnapshotRef = React.useRef<string | null>(null);
  const checkpointedRef = React.useRef(false);
  const checkpointTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastCheckpointAtRef = React.useRef(0);
  /** Closed with the draft kept on the device: it stays for the Outbox flush. */
  const closedWithKeptDraftRef = React.useRef(false);
  React.useEffect(() => {
    const id = composeIdRef.current;
    const login = ownerLoginRef.current;
    composerOpened(id);
    return () => {
      composerClosed(id);
      if (checkpointTimerRef.current) {
        clearTimeout(checkpointTimerRef.current);
        checkpointTimerRef.current = null;
      }
      if (!login) return;
      // Sent, queued, discarded or saved: nothing left to keep. Torn down
      // without leaving (the app's stack was reset): the kept draft stays.
      if (allowLeaveRef.current && !closedWithKeptDraftRef.current) void forgetRescuedDraft(login, id);
      else if (keptOnDeviceRef.current || checkpointedRef.current) void useOutboxStore.getState().flush();
    };
  }, []);
  const [draftStatus, setDraftStatus] = React.useState<'idle' | 'saving' | 'saved' | 'failed'>('idle');
  const [savingDraft, setSavingDraft] = React.useState(false);

  const [, bumpBaseline] = React.useReducer((n: number) => n + 1, 0);
  // The From on screen, as the user picks it: the identity, a custom address
  // or a tag. Null until the identity is chosen.
  const fromKey = primaryIdentity && selectedIdentityId
    ? JSON.stringify([
      primaryIdentity.id, activeFromOverride(fromOverride, customFromEnabled), subAddressingEnabled ? subAddressTag : '',
    ])
    : null;
  // The From of the saved draft; an opened one shows the From it was saved with.
  const savedFromRef = React.useRef<string | null>(null);
  if (draft && savedFromRef.current === null) savedFromRef.current = fromKey;
  /** Another From than the saved draft holds. In a message never saved, picking a From is no change to keep. */
  const fromUnsaved = () => !!draftIdRef.current && !!fromKey && !!savedFromRef.current && fromKey !== savedFromRef.current;
  // With Encrypt on, the draft is saved encrypted to the own key, else
  // readable (lib/crypto/sealed-draft); switching saves it again.
  const seal: SecureMode | null = secureEncrypt ? secureMode : null;
  const savedSealRef = React.useRef<SecureMode | null>(draft?.secured?.encrypt ? draft.secured.mode : null);
  const sealerRef = React.useRef(new DraftSealer());
  const latestSealRef = React.useRef(seal);
  latestSealRef.current = seal;
  const sealUnsaved = () => !!draftIdRef.current && savedSealRef.current !== seal;
  const fromChanged = fromUnsaved() || sealUnsaved();
  const isDirty = currentSnapshot !== baselineRef.current || fromChanged;
  const needsSave = currentSnapshot !== (lastSavedRef.current ?? baselineRef.current) || fromChanged;

  // Latest state for callbacks that outlive a render (autosave timer,
  // beforeRemove listener, hydration).
  const latestRef = React.useRef({ bodyHtml, plainBody, isDirty, needsSave, currentSnapshot, attachments, fromKey, plainTextMode });
  latestRef.current = { bodyHtml, plainBody, isDirty, needsSave, currentSnapshot, attachments, fromKey, plainTextMode };

  // ── Signature ────────────────────────────────────────────────────────

  const placeSignatureHtml = React.useCallback((html: string, sigHtml: string): string => {
    if (!sigHtml) return html;
    if (isReplyLike && signaturePosition === 'above_quote') {
      return insertSignatureAboveQuote(html, sigHtml, QUOTED_BLOCK_START);
    }
    return `${html}${sigHtml}`;
  }, [isReplyLike, signaturePosition]);

  const restoredQuote = typeof draft?.signatureAtEnd === 'number'
    ? draft.textBody?.split(/\r?\n/)[draft.signatureAtEnd]
    : undefined;
  const quoteLine = restoredQuote || (isReplyLike && signaturePosition === 'above_quote'
    ? plainQuoteHeader.split('\n')[0]
    : undefined);
  const placeSignaturePlain = React.useCallback((body: string, previous: Identity | null, next: Identity | null): string => (
    swapPlainTextSignature(body, previous, next, {
      separator: signatureSeparatorEnabled,
      aboveQuote: quoteLine,
    })
  ), [signatureSeparatorEnabled, quoteLine]);

  // A reply opens with the caret in the body, where the user's text goes
  // (webmail email-composer.tsx handleEditorReady): in front of the
  // signature and the quote. Again once the signature is in, since putting
  // it in replaces the editor's content and drops the caret.
  const focusReplyBody = React.useCallback(() => {
    if (!isReplyLike || (mode !== 'reply' && mode !== 'replyAll')) return;
    if (plainTextMode) {
      plainBodyRef.current?.focus();
      plainBodyRef.current?.setSelection(0, 0);
    } else {
      editorRef.current?.focusEnd();
    }
  }, [isReplyLike, mode, plainTextMode]);
  React.useEffect(() => {
    focusReplyBody();
    // On open only.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Embed the signature once the identities are known. A re-opened draft
  // keeps whatever it already carries (#848). New mail follows the new-mail
  // switch, replies and forwards the reply/forward one (webmail #1493); with
  // it off nothing is inserted or swapped, and what the body already carries
  // stays.
  const autoSignatureEnabled = mode === 'compose' ? signatureNewMailEnabled : signatureReplyForwardEnabled;
  const signatureKey = signatureIdentity
    ? `${signatureIdentity.id}\0${signatureIdentity.htmlSignature ?? ''}\0${signatureIdentity.textSignature ?? ''}`
    : '';
  const prevSignatureKeyRef = React.useRef('');
  const plainSignatureAtEndRef = React.useRef<boolean | undefined>(
    typeof draft?.signatureAtEnd === 'number' ? false : draft?.signatureAtEnd,
  );
  // A draft saved with `X-Bulwark-Signature: none` ends with text that is no
  // signature, also when it reads like one; until one is put in here.
  const draftUnsignedRef = React.useRef(
    draft?.signatureAtEnd === false || (typeof draft?.signatureAtEnd === 'number' && !restoredQuote),
  );
  const signatureEmbeddedRef = React.useRef(false);
  const prevSignatureIdentityRef = React.useRef<Identity | null>(null);
  React.useEffect(() => {
    if (!primaryIdentity || !autoSignatureEnabled) return;
    if (!selectedIdentityId) return;
    if (!signatureEmbeddedRef.current) {
      signatureEmbeddedRef.current = true;
      prevSignatureIdentityRef.current = signatureIdentity;
      prevSignatureKeyRef.current = signatureKey;
      if (draft) {
        // A plain-text draft saved with X-Bulwark-Signature: none keeps its
        // ending untouched so a matching forwarded/quoted closing is not
        // mistaken for a signature; if absent, leave reopened draft as saved.
        return;
      }
      if (!signatureIdentity) {
        if (plainTextMode) plainSignatureAtEndRef.current = false;
        return;
      }
      // Text typed before the identities were known stays an unsaved change.
      const untouched = !latestRef.current.isDirty;
      if (plainTextMode) {
        const next = placeSignaturePlain(latestRef.current.plainBody, null, signatureIdentity);
        plainSignatureAtEndRef.current = !isReplyLike || signaturePosition !== 'above_quote';
        setPlainBody(next);
        if (untouched) baselineRef.current = withSnapshotBody(baselineRef.current, next);
        // After the new text has rendered.
        setTimeout(focusReplyBody, 0);
      } else {
        const sigHtml = buildEmbeddedSignatureHtml(signatureIdentity, { separator: signatureSeparatorEnabled });
        void (async () => {
          let live = latestRef.current.bodyHtml;
          try {
            live = (await editorRef.current?.getHtml()) ?? live;
          } catch { /* keep the last change message */ }
          if (containsEmbeddedSignature(live)) return;
          const next = placeSignatureHtml(live, sigHtml);
          setBodyHtml(next);
          editorRef.current?.setHtml(next);
          // The untouched baseline is the editor's own read-back: the page
          // normalises the markup, so the string built here never equalled
          // what it reports, and an untouched reply counted as edited (it
          // autosaved a draft and asked "Save or discard?" on close).
          let settled = placeSignatureHtml(initialBodyHtml, sigHtml);
          try {
            settled = (await editorRef.current?.getHtml()) ?? settled;
          } catch { /* keep the built string */ }
          if (latestRef.current.bodyHtml === next) setBodyHtml(settled);
          if (untouched) baselineRef.current = withSnapshotBody(baselineRef.current, settled);
          // The baseline is a ref: re-render so "edited" is worked out again.
          bumpBaseline();
          focusReplyBody();
        })();
      }
      return;
    }
    // Identity switch or fresh server signature for the same identity: swap
    // the signature block, leaving the text alone. A reopened draft keeps its
    // saved body unless the user switches to another identity.
    const prev = prevSignatureIdentityRef.current;
    if (prevSignatureKeyRef.current === signatureKey) return;
    if (draft && prev?.id === signatureIdentity?.id) {
      prevSignatureIdentityRef.current = signatureIdentity;
      prevSignatureKeyRef.current = signatureKey;
      return;
    }
    prevSignatureIdentityRef.current = signatureIdentity;
    prevSignatureKeyRef.current = signatureKey;
    if (plainTextMode) {
      const replaced = draftUnsignedRef.current ? null : prev;
      if (signatureIdentity) draftUnsignedRef.current = false;
      const aboveQuoteNow = !!quoteLine && latestRef.current.plainBody.split(/\r?\n/).includes(quoteLine);
      plainSignatureAtEndRef.current = signatureIdentity
        ? !aboveQuoteNow
        : false;
      setPlainBody((body) => placeSignaturePlain(body, replaced, signatureIdentity));
      return;
    }
    const sigHtml = signatureIdentity
      ? buildEmbeddedSignatureHtml(signatureIdentity, { separator: signatureSeparatorEnabled })
      : '';
    void (async () => {
      let live = latestRef.current.bodyHtml;
      try {
        live = (await editorRef.current?.getHtml()) ?? live;
      } catch { /* keep the last change message */ }
      const next = containsEmbeddedSignature(live)
        ? spliceSignature(live, sigHtml)
        : placeSignatureHtml(live, sigHtml);
      if (next !== live) {
        setBodyHtml(next);
        editorRef.current?.setHtml(next);
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [primaryIdentity?.id, selectedIdentityId, signatureKey]);

  // ── Outgoing message assembly ─────────────────────────────────────────

  // Without the organisation's custom From, an override set earlier no longer applies.
  const senderAddress = React.useCallback(
    (identity: Identity): { from: EmailAddress; envelopeMailFrom?: string } =>
      composeSenderAddress(identity, {
        fromOverride,
        customFromEnabled,
        subAddressTag: subAddressingEnabled ? subAddressTag : '',
        subAddressDelimiter,
      }),
    [fromOverride, customFromEnabled, subAddressingEnabled, subAddressTag, subAddressDelimiter],
  );
  const shownFromOverride = activeFromOverride(fromOverride, customFromEnabled);

  const buildOutgoing = React.useCallback((identity: Identity, liveHtml: string, opts: { forDraft: boolean }): OutgoingEmail => {
    const { from, envelopeMailFrom } = senderAddress(identity);
    if (!messageIdRef.current) messageIdRef.current = generateMessageId(identity.email);

    let htmlBody: string | undefined;
    let textBody: string;
    let usedCids: string[] = [];
    if (plainTextMode) {
      textBody = plainBody;
    } else {
      const rewritten = rewriteInlineImages(liveHtml);
      usedCids = rewritten.usedCids;
      // Belt-and-suspenders sanitization: the editor uses execCommand which
      // can preserve pasted <script>/<style>/etc. Strip them before sending.
      const safeHtml = stripDangerousTags(opts.forDraft ? rewritten.html : stripEditorMarkers(rewritten.html));
      htmlBody = `<div>${safeHtml}</div>`;
      // The text part marks the quote with "> ", numbers ordered lists and
      // keeps the "-- " signature delimiter, as plain-text mail does.
      textBody = htmlToPlainText(safeHtml, {
        mailMarkup: true,
        imageAlt: (alt) => t('email_composer.image_alt.plain_text', '[Image: {alt}]', { alt }),
      });
    }

    const inlineFromBody = usedCids
      .map((cid) => inlineRegistryRef.current.get(cid))
      .filter((e): e is AttachmentEntry => !!e && !!e.blobId && !e.error)
      .map<OutgoingAttachment>((e) => ({
        blobId: liveBlobId(draftPartBlobsRef.current, e.blobId!),
        type: e.type,
        name: e.name,
        size: e.size,
        disposition: 'inline',
        cid: e.cid,
      }));

    const fileAttachments = attachments
      .filter((a) => !a.inline && a.blobId && !a.error)
      .map<OutgoingAttachment>((a) => ({
        blobId: liveBlobId(draftPartBlobsRef.current, a.blobId!),
        type: a.type,
        name: a.name,
        size: a.size,
        disposition: 'attachment',
      }));
    const outgoingAttachments = [...inlineFromBody, ...fileAttachments];

    // RFC 5322 §3.6.4: only replies continue the thread; a forward starts
    // a new one. The original's Message-ID (never its JMAP id) seeds
    // In-Reply-To, and References accumulates the chain (#234). A draft
    // keeps the headers it was saved with.
    const threading = replyTo && !draft && mode !== 'forward'
      ? computeReplyThreadingHeaders({ messageId: replyTo.messageId, references: replyTo.references })
      : draft && (draft.inReplyTo?.length || draft.references?.length)
        ? { inReplyTo: draft.inReplyTo ?? [], references: draft.references ?? draft.inReplyTo ?? [] }
        : null;

    // On send, never on a draft: a locked organisation signature the user
    // removed goes back in, and the disclaimer goes below everything
    // (webmail lib/org/outgoing.ts).
    if (!opts.forDraft) {
      const setup = orgSignatureSetup(policyForSender(usePolicyStore.getState().effective, identity?.email), identity, null, usePolicyStore.getState().links.companyName ?? '');
      const finished = finalizeOrgOutgoing({ html: htmlBody, text: textBody }, setup, { separator: signatureSeparatorEnabled });
      htmlBody = finished.html;
      textBody = finished.text;
    }

    const defaults = identityAddresses(identity, opts.forDraft);
    const bccAll = [...expandRecipients(finalBcc).map(toAddress), ...defaults.bcc];

    // The classification label (webmail classifyOutgoing): on a send the
    // subject's prefix and the label's headers (throws while a required
    // label is missing; the send checks that first), on a draft the choice.
    const labelled = opts.forDraft
      ? { subject, headers: draftLabelProperty(draftLabelChoice), headerLines: undefined }
      : classifyOutgoing(labelsPolicy, sendLabel, subject);
    const labelHeaders = labelled.headers && Object.keys(labelled.headers).length > 0 ? labelled.headers : undefined;

    const above = opts.forDraft && plainTextMode && !draftUnsignedRef.current
      ? signatureQuoteLine(plainBody, quoteLine, signatureIdentity)
      : undefined;

    return {
      from: [from],
      to: expandRecipients(finalTo).map(toAddress),
      cc: finalCc.length ? expandRecipients(finalCc).map(toAddress) : undefined,
      bcc: bccAll.length ? bccAll : undefined,
      // The identity's Reply-To rides along on every message sent with it.
      replyTo: defaults.replyTo,
      subject: labelled.subject,
      htmlBody,
      textBody,
      attachments: outgoingAttachments.length ? outgoingAttachments : undefined,
      inReplyTo: threading?.inReplyTo,
      references: threading?.references,
      messageId: messageIdRef.current,
      requestReadReceipt,
      priority: priority !== 'normal' ? priority : undefined,
      keywords: tagTokens.length ? tagTokens : undefined,
      envelopeMailFrom,
      labelHeaders,
      labelHeaderLines: labelled.headerLines,
      ...(opts.forDraft && plainTextMode
        ? {
            signatureAtEnd: above ?? plainSignatureAtEndRef.current
              ?? (signatureIdentity ? plainTextBodyHasSignature(plainBody, signatureIdentity) : false),
          }
        : {}),
    };
  }, [senderAddress, plainTextMode, plainBody, attachments, replyTo, draft, mode, finalTo, finalCc, finalBcc, subject, requestReadReceipt, priority, tagTokens, signatureSeparatorEnabled, t, labelsPolicy, sendLabel, draftLabelChoice, signatureIdentity, quoteLine]);

  // Which of OpenPGP / S/MIME the From address has a key for, and who of the
  // recipients has none (read while the options sheet is open).
  const cryptoKeys = useCryptoKeysStore((s) => s.keys);
  const smimeAllowed = usePolicyFeature('smimeEnabled');
  const secureFromEmail = primaryIdentity ? senderAddress(primaryIdentity).from.email : '';
  const secureAvailable = React.useMemo(
    () => ({ pgp: !!ownKeyFor('pgp', secureFromEmail), smime: smimeAllowed && !!ownKeyFor('smime', secureFromEmail) }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [cryptoKeys, secureFromEmail, smimeAllowed],
  );
  React.useEffect(() => {
    if (!secureAvailable[secureMode] && secureAvailable[secureMode === 'pgp' ? 'smime' : 'pgp']) {
      setSecureMode(secureMode === 'pgp' ? 'smime' : 'pgp');
    }
  }, [secureAvailable, secureMode]);
  const secureHint = React.useMemo(() => {
    if (!optionsSheetOpen || !secureEncrypt) return null;
    const emails = [...expandRecipients(finalTo), ...expandRecipients(finalCc), ...expandRecipients(finalBcc)].map((r) => toAddress(r).email);
    const { missing } = resolveRecipientKeys(secureMode, emails, useContactsStore.getState().contacts);
    return missing.length
      ? t('email_composer.secure_missing_keys', 'No key for {recipients}. Import one under Settings → Encryption.', { recipients: missing.join(', ') })
      : null;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [optionsSheetOpen, secureEncrypt, secureMode, finalTo, finalCc, finalBcc, cryptoKeys, t]);

  // Unlock the own key for a signed send; resolves false when cancelled.
  const askUnlock = (record: CryptoKeyRecord, reason: 'sign' | 'read' = 'sign'): Promise<boolean> => new Promise((resolve) => {
    unlockResolveRef.current = resolve;
    setUnlockReason(reason);
    setUnlockRecord(record);
  });
  const finishUnlock = (ok: boolean) => {
    setUnlockRecord(null);
    unlockResolveRef.current?.(ok);
    unlockResolveRef.current = null;
  };

  /**
   * Build, sign/encrypt and upload the raw messages for a secure send
   * (#58), for sendEmail, or null when the user was told why it can't go
   * out.
   */
  const prepareSecureBlob = async (choice: SecureChoice, outgoing: OutgoingEmail, accountId: string | undefined): Promise<SecureSend | null> => {
    const title = t('email_composer.secure_failed_title', 'Cannot sign or encrypt');
    const own = ownKeyFor(choice.mode, outgoing.from[0]?.email ?? '');
    if (!own) {
      Alert.alert(title, t('email_composer.secure_no_key', 'There is no key for {email} on this device. Import one under Settings → Encryption.', { email: outgoing.from[0]?.email ?? '' }));
      return null;
    }
    if (choice.sign && !isUnlocked(own)) {
      if (await needsPassphrase(own)) {
        if (!(await askUnlock(own))) return null;
      } else {
        await unlock(own, '');
      }
    }
    try {
      return await prepareSecureSend(outgoing, choice, {
        contacts: useContactsStore.getState().contacts,
        fetchBlob: (blobId, name, type) => fetchBlobBytes(blobId, name, type),
        upload: async (bytes) => (await uploadBytesForLogin(ownerLoginRef.current, bytes, 'message/rfc822', accountId)).blobId,
        removesBcc: isStalwartAccount(accountId ?? jmapClient.accountId),
      });
    } catch (e) {
      if (e instanceof SecureSendError) {
        Alert.alert(title, e.code === 'missing-recipients'
          ? t('email_composer.secure_missing_keys', 'No key for {recipients}. Import one under Settings → Encryption.', { recipients: (e.detail ?? []).join(', ') })
          : e.message);
        return null;
      }
      throw e;
    }
  };

  // The key drafts are encrypted to while Encrypt is on. Without one nothing
  // is saved, rather than a readable draft nobody asked for.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const sealKey = React.useMemo(() => (seal ? draftKeyFor(seal, secureFromEmail) : undefined), [seal, secureFromEmail, cryptoKeys]);
  const noSealKey = !!seal && !!primaryIdentity && !sealKey
    ? t('email_composer.secure_no_key', 'There is no key for {email} on this device. Import one under Settings → Encryption.', { email: secureFromEmail })
    : null;
  React.useEffect(() => {
    if (noSealKey) toast.error(t('email_composer.save_failed', 'Failed to save'), { message: noSealKey, duration: 10_000 });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [noSealKey]);
  const sealDeps: SealDeps = {
    fetchBlob: async (blobId, name, type, accountId) => {
      try {
        return await fetchBlobBytes(blobId, name, type, accountId);
      } catch (err) {
        // A part of the readable version saved before, in a group's account.
        if (accountId || !draftAccountRef.current) throw err;
        return fetchBlobBytes(blobId, name, type, draftAccountRef.current);
      }
    },
    upload: (bytes, type, accountId) => uploadBytesForLogin(ownerLoginRef.current, bytes, type, accountId),
  };
  const askedToReadRef = React.useRef(false);
  /**
   * No saved draft keeps the files of an encrypted one readable: upload those
   * again that the server is about to forget. `ask`: for the passphrase, when
   * only the encrypted copy is left.
   */
  const keepFiles = async (outgoing: OutgoingEmail, ask: boolean): Promise<OutgoingEmail> => {
    const moved = await sealerRef.current.keepUploads(outgoing, sealDeps, async (sealedWith) => {
      const record = ask ? draftKeyFor(sealedWith, secureFromEmail) : undefined;
      if (record && !(await unlockIfUnprotected(record))) {
        askedToReadRef.current = true;
        await askUnlock(record, 'read');
      }
      return keyringAccess();
    });
    if (moved.size === 0) return outgoing;
    draftPartBlobsRef.current = moveDraftPartBlobs(draftPartBlobsRef.current, moved);
    return { ...outgoing, attachments: outgoing.attachments?.map((a) => ({ ...a, blobId: moved.get(a.blobId) ?? a.blobId })) };
  };

  const dropKeptDraft = () => {
    if (checkpointTimerRef.current) {
      clearTimeout(checkpointTimerRef.current);
      checkpointTimerRef.current = null;
    }
    if (!keptOnDeviceRef.current && !checkpointedRef.current) return;
    checkpointedRef.current = false;
    keptSnapshotRef.current = null;
    keptOnDeviceRef.current = false;
    if (ownerLoginRef.current) void forgetRescuedDraft(ownerLoginRef.current, composeIdRef.current);
  };

  // Save one draft version (create, then destroy the previous one - #849).
  const saveDraftOnce = async (opts: { live: boolean }): Promise<string | null> => {
    const identity = primaryIdentity;
    if (discardedRef.current || !identity || !draftsMailbox || sendingRef.current) return draftIdRef.current;
    // Another login is active: its Drafts and ids are not this draft's.
    if (loginMoved()) return draftIdRef.current;
    let html = latestRef.current.bodyHtml;
    let htmlChanged = false;
    if (opts.live && !plainTextMode) {
      try {
        html = (await editorRef.current?.getHtml()) ?? html;
      } catch { /* the last change message is the best we have */ }
      if (html !== latestRef.current.bodyHtml) {
        htmlChanged = true;
        setBodyHtml(html);
      }
      // Reading the editor gave a switch time to land.
      if (loginMoved()) return draftIdRef.current;
    }
    const snapshot = snapshotOf({
      to: finalTo, cc: finalCc, bcc: finalBcc, subject,
      body: plainTextMode ? plainBody : html, attachments, priority, tags: tagTokens, label: labelChoice,
    });
    if (htmlChanged) latestRef.current = { ...latestRef.current, bodyHtml: html, currentSnapshot: snapshot };
    // An older request must neither drop nor overwrite more recent recovery text.
    const stillCurrent = () => snapshot === latestRef.current.currentSnapshot
      && fromKey === latestRef.current.fromKey && seal === latestSealRef.current;
    if (snapshot === lastSavedRef.current && !fromUnsaved() && !sealUnsaved()) return draftIdRef.current;
    if (snapshot === baselineRef.current && !draftIdRef.current) return null;
    // A part of the opened draft that couldn't be copied exists nowhere else:
    // that draft stays, and this one is saved next to it.
    if (draft && draftIdRef.current === draft.id && attachments.some((a) => !a.blobId && a.localId.startsWith('seed-'))) {
      draftIdRef.current = null;
    }
    if (noSealKey) {
      setDraftStatus('failed');
      throw new Error(noSealKey);
    }
    setDraftStatus('saving');
    let outgoing: OutgoingEmail | null = null;
    let saveIn: { accountId: string | undefined; draftsMailboxId: string } = { accountId: undefined, draftsMailboxId: draftsMailbox.id };
    try {
      outgoing = buildOutgoing(identity, html, { forDraft: true });
      // A picture in the text that is still uploading isn't in this version.
      const lacksPicture = !plainTextMode
        && Array.from(inlineRegistryRef.current.values()).some((e) => e.uploading && !!e.cid && html.includes(e.cid));
      // A draft From a group identity is saved in the group's Drafts, like
      // its Sent copy (#1090); one without a Drafts folder there in the own.
      const target = await sendTargetFor(identity, outgoing.from[0]?.email ?? identity.email, mailboxes);
      if (loginMoved()) {
        setDraftStatus('idle');
        return draftIdRef.current;
      }
      if (target.accountId && target.draftsMailboxId) {
        saveIn = { accountId: target.accountId, draftsMailboxId: target.draftsMailboxId };
      }
      assertSameServer();
      let version = outgoing;
      if (seal && sealKey) {
        const files = await keepFiles(outgoing, false).catch(() => outgoing!);
        const { sealed, moved } = await sealerRef.current.seal(files, {
          key: sealKey,
          accountId: saveIn.accountId,
          note: t('email_composer.draft_encrypted_note', 'Encrypted draft. Open it in Bulwark with your key unlocked.'),
          replacesPlain: !!draftIdRef.current && !savedSealRef.current,
        }, sealDeps);
        draftPartBlobsRef.current = moveDraftPartBlobs(draftPartBlobsRef.current, moved);
        version = sealed;
        // Encrypting the files gave a switch time to land.
        if (loginMoved()) {
          setDraftStatus('idle');
          return draftIdRef.current;
        }
      } else {
        // An autosave asks for the passphrase once, not with every change.
        const ask = !askedToReadRef.current;
        outgoing = await keepFiles(outgoing, ask);
        version = outgoing;
      }
      // Encrypt was switched meanwhile: this version is not what was asked for.
      if (latestSealRef.current !== seal) {
        sealerRef.current.failed();
        return await saveDraftOnceRef.current(opts);
      }
      assertSameServer();
      const saved = await saveDraftVersion(
        version,
        saveIn.draftsMailboxId,
        draftIdRef.current ?? undefined,
        saveIn.accountId,
        draftIdRef.current ? draftAccount() : undefined,
      );
      // Answered by the server before: it is saved again on this one.
      if (!sameServer()) throw new Error('The mail server changed');
      const id = saved.id;
      if (seal && !savedSealRef.current && !loginMoved()) {
        void removeReadableDraft(saved, draftIdRef.current ?? undefined, draftAccountRef.current);
      }
      draftIdRef.current = id;
      draftAccountRef.current = saveIn.accountId;
      // The previous version and its part blobs are gone: point every
      // attachment at the parts of the version just created.
      if (seal) sealerRef.current.saved(saved.attachments);
      else {
        sealerRef.current.clear();
        draftPartBlobsRef.current = rebaseDraftPartBlobs(
          draftPartBlobsRef.current, outgoing.attachments ?? [], saved.attachments,
        );
      }
      savedSealRef.current = seal;
      // Not the state on screen while a picture is missing: it is saved again
      // once its upload is through.
      lastSavedRef.current = lacksPicture ? `${snapshot}\0incomplete` : snapshot;
      savedFromRef.current = fromKey;
      lastSaveAtRef.current = Date.now();
      setDraftStatus('saved');
      // The reader and the list show the draft in its conversation now, not
      // after the next pull-to-refresh.
      const thread = draftThreadOf({ replyTo, draft });
      if (thread) void refreshDraftThread(thread);
      if ((keptOnDeviceRef.current || checkpointedRef.current) && ownerLoginRef.current && stillCurrent() && !lacksPicture) {
        checkpointedRef.current = false;
        keptSnapshotRef.current = null;
        keptOnDeviceRef.current = false;
        void forgetRescuedDraft(ownerLoginRef.current, composeIdRef.current);
      }
      return id;
    } catch (err) {
      setDraftStatus('failed');
      sealerRef.current.failed();
      // The server can't be reached or no longer takes the sign-in: keep
      // the draft on the device instead (lib/compose-rescue).
      if (!discardedRef.current && outgoing && stillCurrent() && ownerLoginRef.current && !loginMoved() && (isAuthError(err) || isTransientNetworkError(err))) {
        keptOnDeviceRef.current = true;
        try {
          await rescueDraft(ownerLoginRef.current, {
            id: composeIdRef.current,
            savedAt: Date.now(),
            outgoing,
            // As it is marked now: the save may have started before.
            ...(latestSealRef.current ? { encrypt: latestSealRef.current } : {}),
            draftsMailboxId: sameServer() ? saveIn.draftsMailboxId : undefined,
            jmapAccountId: sameServer() ? saveIn.accountId : undefined,
            previousDraftId: draftIdRef.current ?? undefined,
            // Undefined is the login's own account (the getter throws without a session).
            previousDraftAccountId: draftIdRef.current ? draftAccountRef.current : undefined,
          });
          keptSnapshotRef.current = snapshot;
        } catch (keepErr) {
          // Kept nowhere: a save that failed, so the text stays on screen.
          // The ref stays set: the save runs again once the session is back.
          console.warn('[compose] keeping the draft on the device failed', keepErr);
          throw err;
        }
        throw new DraftKeptOnDeviceError(err);
      }
      throw err;
    }
  };

  const saveDraftOnceRef = React.useRef(saveDraftOnce);
  saveDraftOnceRef.current = saveDraftOnce;

  // Serialize saves: a save that starts while another is in flight waits
  // for it, so two versions can never race (#303).
  const saveDraft = (opts: { live: boolean }): Promise<string | null> => {
    const previous = inflightSaveRef.current;
    const promise = (async () => {
      if (previous) {
        try { await previous; } catch { /* reported by its own caller */ }
      }
      return saveDraftOnce(opts);
    })();
    inflightSaveRef.current = promise;
    const finished = () => {
      if (inflightSaveRef.current === promise) inflightSaveRef.current = null;
    };
    void promise.then(finished, finished);
    return promise;
  };
  const saveDraftRef = React.useRef(saveDraft);
  saveDraftRef.current = saveDraft;
  // A forced sign-out (the organisation's session limits) saves the draft first.
  React.useEffect(() => registerComposerFlush(composeIdRef.current, () => (
    latestRef.current.needsSave && !sendingRef.current ? saveDraftRef.current({ live: true }) : undefined
  )), []);

  // Recovery is independent of the server timer. After a restart save a new
  // draft: another device may have edited the original in the meantime.
  const checkpoint = (html: string) => {
    const owner = ownerLoginRef.current;
    if (!owner || !primaryIdentity || discardedRef.current || allowLeaveRef.current || sendingRef.current || copyingDraftParts || loginMoved()) {
      return;
    }
    if (!needsSave && html === bodyHtml) {
      if (checkpointedRef.current) {
        checkpointedRef.current = false;
        if (!keptOnDeviceRef.current) void forgetRescuedDraft(owner, composeId);
      }
      return;
    }
    if (keptOnDeviceRef.current && keptSnapshotRef.current === currentSnapshot && html === bodyHtml) return;
    checkpointedRef.current = true;
    lastCheckpointAtRef.current = Date.now();
    void rescueDraft(owner, {
      id: composeId, savedAt: Date.now(),
      outgoing: buildOutgoing(primaryIdentity, html, { forDraft: true }),
      ...(seal ? { encrypt: seal } : {}),
    }).catch((err) => console.warn('[compose] checkpoint failed', err));
  };
  const checkpointRef = React.useRef(checkpoint);
  checkpointRef.current = checkpoint;

  React.useEffect(() => {
    if (checkpointTimerRef.current) {
      clearTimeout(checkpointTimerRef.current);
      checkpointTimerRef.current = null;
    }
    if (!needsSave) {
      checkpointRef.current(bodyHtml);
      return;
    }
    if (Date.now() - lastCheckpointAtRef.current >= 2000) {
      checkpointRef.current(bodyHtml);
      return;
    }
    checkpointTimerRef.current = setTimeout(() => {
      checkpointTimerRef.current = null;
      checkpointRef.current(latestRef.current.bodyHtml);
    }, 500);
    return () => {
      if (checkpointTimerRef.current) {
        clearTimeout(checkpointTimerRef.current);
        checkpointTimerRef.current = null;
      }
    };
    // Only edits, uploaded parts and a change to the saved state need a write.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [needsSave, currentSnapshot, fromKey, primaryIdentity, seal, plainTextMode, hasUploadInFlight, unsentRuns, copyingDraftParts]);

  React.useEffect(() => {
    let mounted = true;
    const sub = AppState.addEventListener('change', (state) => {
      if (state === 'active') return;
      if (checkpointTimerRef.current) {
        clearTimeout(checkpointTimerRef.current);
        checkpointTimerRef.current = null;
      }
      checkpointRef.current(latestRef.current.bodyHtml);
      if (latestRef.current.plainTextMode) return;
      // The WebView posts changes throttled. Keep its last keystrokes too.
      void editorRef.current?.getHtml().then((html) => {
        if (mounted && html !== latestRef.current.bodyHtml) {
          checkpointRef.current(html);
          setBodyHtml(html);
        }
      }).catch(() => { /* the last posted change is already kept */ });
    });
    return () => { mounted = false; sub.remove(); };
  }, []);

  // Debounced autosave: two seconds after the last change, rate-limited to
  // one save per `autoSaveDraftInterval`.
  React.useEffect(() => {
    if (saveTimerRef.current) {
      clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
    if (!isDirty || !needsSave || copyingDraftParts || !draftsMailbox || !primaryIdentity) return;
    if (noSealKey) {
      setDraftStatus('failed');
      return;
    }
    const sinceLast = Date.now() - lastSaveAtRef.current;
    const wait = Math.max(2000, autoSaveDraftInterval - sinceLast);
    saveTimerRef.current = setTimeout(() => {
      saveTimerRef.current = null;
      if (sendingRef.current || !latestRef.current.needsSave) return;
      // Live: the editor posts its content throttled, so read the DOM itself.
      saveDraftRef.current({ live: true }).catch((err) => {
        console.warn('[compose] autosave failed', err);
      });
    }, wait);
    return () => {
      if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
    };
    // The end of an upload is one more reason: a picture in the text changes
    // nothing in the snapshot.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentSnapshot, draftsMailbox?.id, primaryIdentity?.id, hasUploadInFlight, copyingDraftParts, fromKey, fromChanged, unsentRuns, seal, noSealKey]);

  // A draft that couldn't reach the server while the composer stayed open
  // goes there once the session (or the connection) is back.
  React.useEffect(() => {
    if (!sessionUp || !online || !keptOnDeviceRef.current || sendingRef.current) return;
    saveDraftRef.current({ live: true }).catch((err) => {
      console.warn('[compose] saving the kept draft failed', err);
    });
  }, [sessionUp, online]);

  // The change a failed save was for is taken back: what the last save holds
  // is on screen again, and a copy kept on the device is out of date.
  React.useEffect(() => {
    if (needsSave || draftStatus !== 'failed') return;
    setDraftStatus(lastSavedRef.current ? 'saved' : 'idle');
    if (keptOnDeviceRef.current && ownerLoginRef.current) {
      keptOnDeviceRef.current = false;
      void forgetRescuedDraft(ownerLoginRef.current, composeIdRef.current);
    }
  }, [needsSave, draftStatus]);

  // ── Close guard ──────────────────────────────────────────────────────

  // Why a draft can't be saved right now: the identities didn't load (e.g.
  // offline when the composer opened) or the account has no Drafts folder.
  const draftUnsavableReason = !primaryIdentity
    ? t('email_composer.save_failed_no_identity', 'Your sender identities could not be loaded, so this draft cannot be saved. Check your connection, or copy your text before closing.')
    : !draftsMailbox
      ? t('email_composer.save_failed_no_drafts', 'There is no Drafts folder to save this draft to.')
      : noSealKey;

  // Settles once no attachment is uploading any more: uploaded, failed or
  // removed.
  const uploadWaitersRef = React.useRef<Array<() => void>>([]);
  React.useEffect(() => {
    if (hasUploadInFlight) return;
    for (const settled of uploadWaitersRef.current.splice(0)) settled();
  }, [hasUploadInFlight]);
  const uploadsSettled = (): Promise<void> => (
    latestRef.current.attachments.some((a) => a.uploading)
      ? new Promise((resolve) => { uploadWaitersRef.current.push(resolve); })
      : Promise.resolve()
  );

  // A file whose upload failed can't go into the draft: the user decides.
  const savesWithoutFailedFiles = (): Promise<boolean> => {
    const failed = latestRef.current.attachments.filter((a) => !!a.error);
    if (failed.length === 0) return Promise.resolve(true);
    return new Promise((resolve) => {
      Alert.alert(
        t('email_composer.upload_failed', 'Failed to upload {filename}', { filename: failed.map((a) => a.name).join(', ') }),
        t('email_composer.save_without_failed_files', 'The draft is saved without the files that could not be uploaded.'),
        [
          { text: t('email_composer.cancel', 'Cancel'), style: 'cancel', onPress: () => resolve(false) },
          { text: t('email_composer.save_draft', 'Save draft'), onPress: () => resolve(true) },
        ],
        { cancelable: true, onDismiss: () => resolve(false) },
      );
    });
  };

  // Another login is active: saving writes nothing (saveDraftOnce), so
  // closing now would drop the text as if it had been saved.
  const refuseSaveAfterSwitch = (): boolean => {
    if (!loginMoved()) return false;
    Alert.alert(
      t('email_composer.login_switched_title', 'Account switched'),
      t(
        'email_composer.login_switched_save_body',
        'You started this message in {account}. Switch back to that account to save it.',
        { account: ownerAccountLabel() },
      ),
    );
    return true;
  };

  /** Save draft was picked and is still at it (it waits for uploads and a send). */
  const closingRef = React.useRef(false);
  const saveAndClose = async (proceed: () => void) => {
    // Already closing, or the message went out while the question was open.
    if (closingRef.current || allowLeaveRef.current) return;
    if (saveTimerRef.current) {
      clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
    // Closing after a save that couldn't run would drop the text as if it
    // had been saved: stay open and say why.
    if (draftUnsavableReason) {
      Alert.alert(t('email_composer.save_failed', 'Failed to save'), draftUnsavableReason);
      return;
    }
    if (refuseSaveAfterSwitch()) return;
    closingRef.current = true;
    setSavingDraft(true);
    try {
      // A send on its way closes the composer itself once it is through. One
      // that was stopped or failed leaves the text to save.
      await sendRunRef.current;
      if (allowLeaveRef.current) return;
      // A file still on its way is part of the draft.
      await uploadsSettled();
      if (discardedRef.current || !(await savesWithoutFailedFiles())) return;
      if (discardedRef.current || refuseSaveAfterSwitch()) return;
      await saveDraftRef.current({ live: true });
      // Back and Discard during the save closed the composer already.
      if (discardedRef.current) return;
      allowLeaveRef.current = true;
      announceKeptDraft();
      proceed();
    } catch (err) {
      if (discardedRef.current) return;
      if (err instanceof DraftKeptOnDeviceError) {
        // Kept on the device: it goes to Drafts once the session is back.
        closedWithKeptDraftRef.current = true;
        allowLeaveRef.current = true;
        toast.info(
          t('email_composer.draft_kept_title', 'Saved on this device'),
          { message: t('email_composer.draft_kept_body', 'It goes to Drafts once you are signed in and online again.') },
        );
        proceed();
        return;
      }
      // The server refused the draft: keep the text on screen rather than
      // dropping it with nothing but an error (#702).
      Alert.alert(
        t('email_composer.save_failed', 'Failed to save'),
        err instanceof Error ? err.message : String(err),
      );
    } finally {
      closingRef.current = false;
      setSavingDraft(false);
      if (!allowLeaveRef.current) countUnsentRun();
    }
  };

  // "Draft saved" with Open and Discard, once the composer closed and kept
  // its draft (webmail announceKeptDraft). Read before the screen goes; Open
  // brings the draft back in a composer, as a draft opened from the list.
  const announceKeptDraft = () => {
    const id = draftIdRef.current;
    // Not while the message is being sent: it is no draft any more then.
    if (!id || loginMoved() || sendingRef.current) return;
    const account = draftAccountRef.current;
    // The notice outlives the composer: on a changed server the id names another message.
    showDraftSavedNotice({
      loginMoved,
      open: () => {
        Promise.resolve().then(assertSameServer).then(() => getFullEmail(id, account))
          .then((full) => navigation.navigate('Compose', { draft: draftContextFromEmail(full, account) }))
          .catch(() => toast.error(t('email_list.open_draft_failed', 'Could not open the draft.')));
      },
      discard: () => {
        Promise.resolve().then(assertSameServer).then(() => discardDraft(id, account, draftThreadOf({ replyTo, draft }))).catch((err) => console.warn('[compose] discard failed', err));
      },
    }, t);
  };

  const discardAndClose = (proceed: () => void) => {
    // The message went out while the question was open.
    if (allowLeaveRef.current) return;
    discardedRef.current = true;
    dropKeptDraft();
    if (saveTimerRef.current) {
      clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
    for (const a of attachments) a.abort?.abort();
    // The draft goes with the discard: one this session autosaved, and a
    // re-opened one too (webmail handleDiscardAndClose). Keeping the latest
    // autosaved version of a re-opened draft kept the very edits the user
    // discarded.
    void (async () => {
      try { await inflightSaveRef.current; } catch { /* the save reported it */ }
      const id = draftIdRef.current;
      // In another login that id names another message; the draft stays.
      if (id && !loginMoved()) {
        assertSameServer();
        // Out of its conversation too: the reader and the list's count
        // kept the discarded draft until the conversation was read again.
        await discardDraft(id, draftAccountRef.current, draftThreadOf({ replyTo, draft }));
      }
    })().catch((err) => console.warn('[compose] discard failed', err));
    allowLeaveRef.current = true;
    proceed();
  };

  const showCloseDialog = (proceed: () => void) => {
    if (draftUnsavableReason) {
      Alert.alert(
        t('email_composer.discard_draft_title', 'Discard draft?'),
        draftUnsavableReason,
        [
          { text: t('email_composer.cancel', 'Cancel'), style: 'cancel' },
          { text: t('email_composer.discard', 'Discard'), style: 'destructive', onPress: () => discardAndClose(proceed) },
        ],
      );
      return;
    }
    Alert.alert(
      t('email_composer.close_draft_title', 'Save or discard draft?'),
      t('email_composer.close_draft_message', 'You have unsaved changes. Would you like to save this as a draft or discard it?'),
      [
        { text: t('email_composer.cancel', 'Cancel'), style: 'cancel' },
        { text: t('email_composer.discard', 'Discard'), style: 'destructive', onPress: () => discardAndClose(proceed) },
        { text: t('email_composer.save_draft', 'Save draft'), onPress: () => { void saveAndClose(proceed); } },
      ],
    );
  };

  // Every change is in the saved draft: closing loses nothing, so it asks
  // nothing (webmail handleClose savedAlready). Read from the editor itself,
  // whose change messages can lag the last keystrokes.
  const savedAlready = async (): Promise<boolean> => {
    if (!draftIdRef.current || !lastSavedRef.current || draftStatus === 'failed' || sendingRef.current) return false;
    if (fromUnsaved() || sealUnsaved()) return false;
    // The saved draft lacks a file that is still uploading or failed to.
    if (latestRef.current.attachments.some((a) => a.uploading || !!a.error)) return false;
    let html = latestRef.current.bodyHtml;
    if (!plainTextMode) {
      try {
        html = (await editorRef.current?.getHtml()) ?? html;
      } catch {
        return false;
      }
    }
    const snapshot = snapshotOf({
      to: finalTo, cc: finalCc, bcc: finalBcc, subject,
      body: plainTextMode ? latestRef.current.plainBody : html, attachments, priority, tags: tagTokens, label: labelChoice,
    });
    return snapshot === lastSavedRef.current;
  };

  // The OS back gesture / hardware back goes through the same guard as the
  // header X. `usePreventRemove` (not a bare `beforeRemove` listener) also
  // blocks the iOS modal swipe-down, which is dismissed natively otherwise.
  // Re-dispatching the intercepted action doesn't come back here.
  usePreventRemove(isDirty || needsSave, ({ data }) => {
    if (allowLeaveRef.current) {
      navigation.dispatch(data.action);
      return;
    }
    void (async () => {
      if (await savedAlready()) {
        allowLeaveRef.current = true;
        announceKeptDraft();
        navigation.dispatch(data.action);
        return;
      }
      showCloseDialog(() => navigation.dispatch(data.action));
    })();
  });

  // Nothing unsaved (a re-opened draft closed untouched): the guard above
  // lets the screen go, and the kept draft is announced here.
  React.useEffect(() => {
    if (isDirty || needsSave) return undefined;
    return navigation.addListener('beforeRemove', () => {
      if (!allowLeaveRef.current) announceKeptDraft();
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [navigation, isDirty, needsSave]);

  // Discard deletes the draft, also one without unsaved changes such as a
  // re-opened draft or a scheduled message back for editing, which the X
  // closes and keeps (webmail handleDiscardClick).
  const onDiscard = () => {
    if (!isDirty && !needsSave && !draftIdRef.current && !inflightSaveRef.current) {
      allowLeaveRef.current = true;
      navigation.goBack();
      return;
    }
    Alert.alert(
      t('email_composer.discard_draft_title', 'Discard draft?'),
      t('email_composer.discard_draft_message', 'The draft will be deleted.'),
      [
        { text: t('email_composer.cancel', 'Cancel'), style: 'cancel' },
        { text: t('email_composer.discard', 'Discard'), style: 'destructive', onPress: () => discardAndClose(() => navigation.goBack()) },
      ],
    );
  };

  const onClose = () => {
    navigation.goBack();
  };

  // ── Attachments ──────────────────────────────────────────────────────
  const updateAttachment = (localId: string, patch: Partial<AttachmentEntry>) => {
    setAttachments((prev) => prev.map((a) => (a.localId === localId ? { ...a, ...patch } : a)));
    if (patch.blobId !== undefined || patch.error !== undefined) {
      const cid = inlineRegistryRef.current;
      const entry = Array.from(cid.values()).find((e) => e.localId === localId);
      if (entry) cid.set(entry.cid!, { ...entry, ...patch });
    }
  };

  const removeAttachment = (localId: string) => {
    const removed = attachments.find((a) => a.localId === localId);
    removed?.abort?.abort();
    setAttachments((prev) => prev.filter((a) => a.localId !== localId));
    if (removed?.inline && removed.cid) {
      inlineRegistryRef.current.delete(removed.cid);
      // Strip the editor's <img data-cid="…"> for this cid from the live DOM
      // (not the last change message, which can lag typing).
      const escCid = removed.cid.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const re = new RegExp(`<img\\b[^>]*\\sdata-cid=("${escCid}"|'${escCid}')[^>]*>`, 'gi');
      void (async () => {
        let live = latestRef.current.bodyHtml;
        try {
          live = (await editorRef.current?.getHtml()) ?? live;
        } catch { /* fall back */ }
        const stripped = live.replace(re, '');
        if (stripped !== live) {
          setBodyHtml(stripped);
          editorRef.current?.setHtml(stripped);
        }
      })();
    }
  };

  // Files added since the list last rendered: several picked at once are
  // checked in one go, before the list shows the first of them.
  const justAddedRef = React.useRef<AttachmentEntry[]>([]);
  React.useEffect(() => { justAddedRef.current = []; }, [attachments]);

  // Server limits: refuse files the upload endpoint would reject and keep
  // the per-message attachment total under the mail capability's ceiling.
  const checkAttachmentSize = (size: number, inline: boolean): boolean => {
    const maxUpload = jmapClient.getMaxSizeUpload();
    if (maxUpload && size > maxUpload) {
      Alert.alert(
        t('email_composer.attach', 'Attach'),
        t('email_composer.attachment_too_large', 'This file is larger than the server allows ({size} > {max}).', {
          size: formatBytes(size), max: formatBytes(maxUpload),
        }),
      );
      return false;
    }
    const maxTotal = jmapClient.getMaxSizeAttachmentsPerEmail();
    if (!inline && maxTotal) {
      if (attachedFilesSize(latestRef.current.attachments, justAddedRef.current) + size > maxTotal) {
        Alert.alert(
          t('email_composer.attach', 'Attach'),
          t('email_composer.attachments_too_large_total', 'The attachments would exceed the {max} this server allows per message.', {
            max: formatBytes(maxTotal),
          }),
        );
        return false;
      }
    }
    return true;
  };

  const addUploadEntry = (asset: {
    name: string;
    type: string;
    size: number;
    uri: string;
    inline: boolean;
    cid?: string;
  }): AttachmentEntry => {
    const localId = genLocalId();
    const entry: AttachmentEntry = {
      localId,
      name: asset.name,
      type: asset.type,
      size: asset.size,
      uri: asset.uri,
      inline: asset.inline,
      cid: asset.cid,
      uploading: true,
      abort: new AbortController(),
    };
    setAttachments((prev) => [...prev, entry]);
    justAddedRef.current.push(entry);
    if (asset.inline && asset.cid) inlineRegistryRef.current.set(asset.cid, entry);
    return entry;
  };

  // Attachments go into the blob store of the login the message belongs to;
  // once another login is active they would land in that one's.
  const refuseAttachAfterSwitch = (): boolean => {
    if (!loginMoved()) return false;
    Alert.alert(
      t('email_composer.login_switched_title', 'Account switched'),
      t(
        'email_composer.login_switched_attach_body',
        'You started this message in {account}. Switch back to that account to attach files.',
        { account: ownerAccountLabel() },
      ),
    );
    return true;
  };

  const startUpload = async (entry: AttachmentEntry) => {
    try {
      const { blobId, size, type } = await uploadFileForLogin(ownerLoginRef.current, entry.uri, entry.type, {
        signal: entry.abort?.signal,
        onProgress: (sent, total) => {
          if (total > 0) updateAttachment(entry.localId, { progress: Math.min(1, sent / total) });
        },
      });
      updateAttachment(entry.localId, {
        blobId,
        type: type || entry.type,
        size: size || entry.size,
        uploading: false,
        progress: undefined,
        abort: undefined,
      });
    } catch (e) {
      if (e instanceof Error && e.name === 'AbortError') return; // removed by the user
      const message = e instanceof ComposerLoginMovedError
        ? t('email_composer.upload_login_switched', 'Not uploaded: the account was switched')
        : e instanceof Error ? e.message : t('email_composer.upload_failed_short', 'Upload failed');
      updateAttachment(entry.localId, { uploading: false, progress: undefined, error: message });
      // Save draft is waiting for this upload and asks about it itself.
      if (closingRef.current) return;
      Alert.alert(
        t('email_composer.upload_failed', 'Failed to upload {filename}', { filename: entry.name }),
        message,
      );
    }
  };

  const addFileAsset = (asset: { name: string; type: string; size: number; uri: string }) => {
    if (refuseAttachAfterSwitch()) return;
    if (!checkAttachmentSize(asset.size, false)) return;
    void startUpload(addUploadEntry({ ...asset, inline: false }));
  };

  // Files shared into the app (Android SEND / iOS share sheet) start uploading
  // right away.
  React.useEffect(() => {
    if (!prefillAttachments?.length) return;
    for (const a of prefillAttachments) {
      addFileAsset({ name: a.name, type: a.type || 'application/octet-stream', size: a.size ?? 0, uri: a.uri });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const pickPhotoAttachments = async () => {
    if (refuseAttachAfterSwitch()) return;
    // The system photo picker needs no media permission (and Play rejects
    // READ_MEDIA_IMAGES for picking a photo now and then).
    const result = await ImagePicker.launchImageLibraryAsync({
      mediaTypes: ['images', 'videos'],
      allowsMultipleSelection: true,
      quality: 0.9,
      exif: false,
    });
    if (result.canceled) return;
    for (const asset of result.assets) {
      const fallbackName = asset.fileName
        || `attachment-${Date.now()}.${(asset.mimeType ?? 'application/octet-stream').split('/')[1] ?? 'bin'}`;
      addFileAsset({
        name: fallbackName,
        type: asset.mimeType ?? 'application/octet-stream',
        size: asset.fileSize ?? 0,
        uri: asset.uri,
      });
    }
  };

  const takePhotoAttachment = async () => {
    if (refuseAttachAfterSwitch()) return;
    const perm = await ImagePicker.requestCameraPermissionsAsync();
    if (!perm.granted) {
      Alert.alert(
        t('email_composer.attach', 'Attach'),
        t('email_composer.permission_camera', 'Camera permission is required to take a photo.'),
      );
      return;
    }
    const result = await ImagePicker.launchCameraAsync({ quality: 0.9, exif: false });
    if (result.canceled || !result.assets[0]) return;
    const asset = result.assets[0];
    const mime = asset.mimeType ?? 'image/jpeg';
    addFileAsset({
      name: asset.fileName || `photo-${Date.now()}.${mime.split('/')[1] ?? 'jpg'}`,
      type: mime,
      size: asset.fileSize ?? 0,
      uri: asset.uri,
    });
  };

  const pickFileAttachments = async () => {
    if (refuseAttachAfterSwitch()) return;
    let result: DocumentPicker.DocumentPickerResult;
    try {
      result = await DocumentPicker.getDocumentAsync({ multiple: true, copyToCacheDirectory: true });
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      if (/cancel/i.test(message)) return;
      Alert.alert(t('email_composer.attach', 'Attach'), message);
      return;
    }
    if (result.canceled) return;
    for (const picked of result.assets) {
      addFileAsset({
        name: picked.name || `attachment-${Date.now()}`,
        type: picked.mimeType || 'application/octet-stream',
        size: picked.size ?? 0,
        uri: picked.uri,
      });
    }
  };

  const [attachMenuOpen, setAttachMenuOpen] = React.useState(false);
  // Files in the user's Files on the server, when it keeps them (#1179).
  const [filesPickerOpen, setFilesPickerOpen] = React.useState(false);
  const hasServerFiles = supportsFiles();
  const attachOptions: SheetOption[] = [
    {
      // iOS calls its library Photos; "Gallery" is the Android word.
      label: Platform.OS === 'ios'
        ? t('email_composer.attach_photos', 'Photos & Videos')
        : t('email_composer.attach_gallery', 'Gallery'),
      icon: <ImageIcon size={18} color={c.textSecondary} />,
      onPress: () => { void pickPhotoAttachments(); },
    },
    { label: t('email_composer.attach_camera', 'Camera'), icon: <Camera size={18} color={c.textSecondary} />, onPress: () => { void takePhotoAttachment(); } },
    // "This device" and "Bulwark Files" keep the phone's files and the
    // server's Files apart.
    { label: t('email_composer.attach_this_device', 'This device'), icon: <Smartphone size={18} color={c.textSecondary} />, onPress: () => { void pickFileAttachments(); } },
    ...(hasServerFiles ? [{
      label: t('email_composer.attach_bulwark_files', 'Bulwark Files'),
      icon: <Folder size={18} color={c.textSecondary} />,
      onPress: () => { if (!refuseAttachAfterSwitch()) setFilesPickerOpen(true); },
    }] : []),
  ];

  // A file from Files is attached by its blob: nothing is downloaded or
  // uploaded, except a copy when Files lives in another account.
  const attachFileNodes = (nodes: FileNode[]) => {
    setFilesPickerOpen(false);
    for (const node of nodes) {
      if (refuseAttachAfterSwitch()) return;
      if (!checkAttachmentSize(node.size ?? 0, false)) continue;
      const entry: AttachmentEntry = {
        localId: genLocalId(),
        name: node.name,
        type: node.type || 'application/octet-stream',
        size: node.size ?? 0,
        uri: '',
        inline: false,
        uploading: true,
      };
      setAttachments((prev) => [...prev, entry]);
      justAddedRef.current.push(entry);
      void (async () => {
        try {
          assertComposerLogin(ownerLoginRef.current);
          const part = await attachmentFromFileNode(node);
          updateAttachment(entry.localId, { blobId: part.blobId, type: part.type, size: part.size || entry.size, uploading: false });
        } catch (e) {
          const message = e instanceof ComposerLoginMovedError
            ? t('email_composer.upload_login_switched', 'Not uploaded: the account was switched')
            : e instanceof Error ? e.message : t('email_composer.upload_failed_short', 'Upload failed');
          updateAttachment(entry.localId, { uploading: false, error: message });
        }
      })();
    }
  };

  const insertInlineImages = async (assets: Array<{ uri: string; mimeType?: string | null; fileName?: string | null; fileSize?: number | null }>) => {
    if (refuseAttachAfterSwitch()) return;
    for (const asset of assets) {
      const mime = asset.mimeType ?? 'image/jpeg';
      const fallbackName = asset.fileName || `image-${Date.now()}.${mime.split('/')[1] ?? 'jpg'}`;
      if (!checkAttachmentSize(asset.fileSize ?? 0, true)) continue;
      const cid = genCid();
      // Read the picked image as a data URL so it shows up immediately in the
      // editor. At send time the data URL is rewritten to `cid:<id>` and the
      // matching inline part is added via the registry.
      const dataUrl = await readUriAsDataUrl(asset.uri, mime);
      if (!dataUrl) {
        Alert.alert(t('email_composer.attach', 'Attach'), t('email_composer.image_load_failed', 'Could not load image'));
        continue;
      }
      // Not the file name as alt text: the user is asked what it shows.
      editorRef.current?.insertImage(dataUrl, cid, null);
      setAltQueue((q) => [...q, { cid, src: dataUrl }]);
      const entry = addUploadEntry({
        name: fallbackName,
        type: mime,
        size: asset.fileSize ?? 0,
        uri: asset.uri,
        inline: true,
        cid,
      });
      void startUpload(entry);
    }
  };

  const insertInlineImage = async () => {
    if (refuseAttachAfterSwitch()) return;
    // The system photo picker needs no media permission (and Play rejects
    // READ_MEDIA_IMAGES for picking a photo now and then).
    const result = await ImagePicker.launchImageLibraryAsync({
      mediaTypes: ['images'],
      allowsMultipleSelection: true,
      quality: 0.9,
      exif: false,
    });
    if (result.canceled || result.assets.length === 0) return;
    await insertInlineImages(result.assets);
  };

  // Open a chip in the file preview: local files from their URI, server
  // blobs (forwarded, from a draft) after a download.
  const previewAttachment = async (entry: AttachmentEntry) => {
    try {
      if (entry.uri) {
        await filePreview.open({ from: 'local', uri: entry.uri, name: entry.name, type: entry.type, size: entry.size });
      } else if (entry.blobId) {
        // After a save the file is a part of the draft version just made, in
        // the account that one was saved in.
        const live = liveBlobId(draftPartBlobsRef.current, entry.blobId);
        const accountId = live === entry.blobId ? undefined : draftAccountRef.current;
        await filePreview.open({ from: 'blob', blobId: live, accountId, name: entry.name, type: entry.type, size: entry.size });
      }
    } catch (err) {
      Alert.alert(t('email_composer.attach', 'Attach'), err instanceof Error ? err.message : String(err));
    }
  };

  // ── Format ───────────────────────────────────────────────────────────

  // Switch this one message between rich and plain text (#1022). The body is
  // converted in place and the embedded signature survives in the target
  // format (lib/compose-format). Formatting is dropped going to plain text
  // and doesn't come back on a second switch; images in the text stay on as
  // ordinary attachments rather than silently not being sent.
  const togglePlainTextMode = async () => {
    const separator = signatureSeparatorEnabled;
    if (plainTextMode) {
      const next = plainComposeBodyToHtml(plainBody, signatureIdentity, { separator });
      setBodyHtml(next);
      setEditorSeedHtml(next);
      setPlainTextMode(false);
      return;
    }
    let html = latestRef.current.bodyHtml;
    try {
      html = (await editorRef.current?.getHtml()) ?? html;
    } catch { /* the last change message is the best we have */ }
    setPlainBody(htmlComposeBodyToPlainText(html, signatureIdentity, { separator }));
    const inText = rewriteInlineImages(html).usedCids
      .map((cid) => inlineRegistryRef.current.get(cid))
      .filter((e): e is AttachmentEntry => !!e);
    // Not the pictures a reply quotes: a plain-text reply leaves them out.
    const quoted = isReplyLike && mode !== 'forward' ? seedCidSet : new Set<string>();
    setAttachments((prev) => picturesToFiles(prev, inText, quoted));
    setPlainTextMode(true);
  };

  // ── Image description (Modal) ────────────────────────────────────────
  // Asked right after an image goes in, one image at a time (webmail
  // image-alt-dialog, 53cb49d3c). "Decorative" writes alt="" so screen
  // readers skip it; Skip leaves it undescribed.
  const [altQueue, setAltQueue] = React.useState<Array<{ cid: string; src: string }>>([]);
  const altTarget = altQueue[0] ?? null;
  // The field autofocuses: the card centres above the keyboard and the taskbar.
  const altInset = useSheetBottomInset(!!altTarget);
  const [altText, setAltText] = React.useState('');
  const [altDecorative, setAltDecorative] = React.useState(false);
  React.useEffect(() => {
    setAltText('');
    setAltDecorative(false);
  }, [altTarget?.cid]);
  const closeAltPrompt = () => setAltQueue((q) => q.slice(1));
  const saveAltPrompt = () => {
    if (!altTarget) return;
    const alt = altDecorative ? '' : altText.trim();
    if (!altDecorative && !alt) return;
    editorRef.current?.setImageAlt(altTarget.cid, alt);
    closeAltPrompt();
  };

  // ── Link prompt (Modal) ──────────────────────────────────────────────
  // "Text" and "Link", as the webmail's link dialog (components/email/
  // link-dialog.tsx) and Gmail ask. Empty text: the selection, or the address.
  const [linkPromptVisible, setLinkPromptVisible] = React.useState(false);
  const [linkPromptValue, setLinkPromptValue] = React.useState('');
  const [linkPromptText, setLinkPromptText] = React.useState('');
  const linkInset = useSheetBottomInset(linkPromptVisible);
  const linkPromptCheck = linkPromptInput(linkPromptValue);

  const openLinkPrompt = () => {
    setLinkPromptValue('https://');
    setLinkPromptText('');
    setLinkPromptVisible(true);
  };

  const submitLinkPrompt = () => {
    const link = linkPromptInput(linkPromptValue);
    if (link.error) return;
    setLinkPromptVisible(false);
    if (!link.url) return;
    editorRef.current?.insertLink(link.url, linkPromptText);
  };

  const onLinkPress = () => {
    if (selState.link) {
      editorRef.current?.unsetLink();
      return;
    }
    openLinkPrompt();
  };

  // ── Colour / table ───────────────────────────────────────────────────
  const [colorTarget, setColorTarget] = React.useState<'text' | 'background' | null>(null);
  const [tableMenuOpen, setTableMenuOpen] = React.useState(false);
  const insertTable = (rows: number, cols: number) => {
    const cell = '<td style="border:1px solid #cccccc;padding:6px;min-width:40px">&nbsp;</td>';
    const row = `<tr>${cell.repeat(cols)}</tr>`;
    editorRef.current?.insertHtml(
      `<table style="border-collapse:collapse;width:100%"><tbody>${row.repeat(rows)}</tbody></table><p><br></p>`,
    );
  };
  const tableOptions: SheetOption[] = [
    { label: '2 × 2', onPress: () => insertTable(2, 2) },
    { label: '3 × 3', onPress: () => insertTable(3, 3) },
    { label: '4 × 3', onPress: () => insertTable(4, 3) },
  ];

  // ── Templates ────────────────────────────────────────────────────────
  // The organisation can turn templates off (webmail email-composer.tsx).
  const templatesEnabled = usePolicyFeature('templatesEnabled');
  const [templateSheetOpen, setTemplateSheetOpen] = React.useState(false);
  const [placeholderPrompt, setPlaceholderPrompt] = React.useState<{
    template: EmailTemplate;
    auto: Record<string, string>;
    values: Record<string, string>;
  } | null>(null);

  const insertPlainText = (text: string) => {
    // The field reports a caret only once it had the focus. Before that the
    // text goes where writing starts: above the quote or the signature.
    const sel = plainSelectionRef.current ?? (isReplyLike ? { start: 0, end: 0 } : null);
    setPlainBody((prev) => {
      if (!sel) return insertBeforePlainTextSignature(prev, text, signatureIdentity);
      const start = Math.min(sel.start, prev.length);
      const end = Math.min(sel.end, prev.length);
      return prev.slice(0, start) + text + prev.slice(end);
    });
  };

  // A template's data: image goes up like a picked one and is tagged with
  // its cid, so it is sent as an inline part (webmail #1492).
  const uploadTemplateImage = async (image: { bytes: Uint8Array; type: string; name: string }): Promise<{ cid: string } | null> => {
    if (!checkAttachmentSize(image.bytes.byteLength, true)) return null;
    try {
      const { blobId } = await uploadBytesForLogin(ownerLoginRef.current, image.bytes, image.type);
      const cid = genCid();
      inlineRegistryRef.current.set(cid, {
        localId: `cid-${cid}`,
        name: image.name,
        type: image.type,
        size: image.bytes.byteLength,
        uri: '',
        inline: true,
        cid,
        blobId,
        uploading: false,
      });
      return { cid };
    } catch (err) {
      console.warn('[compose] template image upload failed', err);
      return null;
    }
  };

  const applyTemplate = async (template: EmailTemplate, values: Record<string, string>) => {
    const hasValues = Object.keys(values).length > 0;
    const filledSubject = hasValues ? substitutePlaceholders(template.subject, values) : template.subject;
    const filledBody = hasValues ? substitutePlaceholders(template.body, values, { html: !!template.isHTML }) : template.body;
    // An empty template subject must not wipe one the user typed (#540).
    if (filledSubject && !subject.trim()) setSubject(filledSubject);
    if (plainTextMode) {
      insertPlainText(template.isHTML ? htmlToPlainText(filledBody) : filledBody);
    } else {
      // Inserted at the caret so it lands after any text already typed and
      // leaves the signature / quote alone (#539/#540).
      const html = await embedTemplateImages(templateBodyToHtml({ body: filledBody, isHTML: template.isHTML }), uploadTemplateImage);
      editorRef.current?.insertHtml(html);
    }
    const addChips = (field: Field, list?: string[]) => {
      if (!list?.length) return;
      const chips = list.map(parseRecipient).map(fromParsed).filter(chipIsValid);
      if (!chips.length) return;
      setterFor(field)((prev) => {
        const existing = new Set(prev.map((r) => r.email.toLowerCase()));
        return [...prev, ...chips.filter((r) => !existing.has(r.email.toLowerCase()))];
      });
      if (field === 'cc') setCcVisible(true);
      if (field === 'bcc') { setCcVisible(true); setBccVisible(true); }
    };
    addChips('to', template.defaultRecipients?.to);
    addChips('cc', template.defaultRecipients?.cc);
    addChips('bcc', template.defaultRecipients?.bcc);
    if (template.identityId && identities.some((i) => i.id === template.identityId)) {
      setSelectedIdentityId(template.identityId);
    }
  };

  // Ticked in the recipient picker: into the field asked for, each address
  // once (webmail addDirectoryRecipients).
  const addPickedToField = (field: PickerField, entries: DirectoryEntry[]) => {
    setterFor(field)((prev) => addPickedRecipients(prev, entries, (e) => ({ name: e.name, email: e.email })));
    if (field === 'cc') setCcVisible(true);
    if (field === 'bcc') { setCcVisible(true); setBccVisible(true); }
  };

  // "Save as template": a name and Save, the HTML kept as HTML (webmail
  // quick-save-template-dialog.tsx, #1506). The name starts as the subject.
  const addTemplate = useTemplatesStore((s) => s.addTemplate);
  const [saveTemplateName, setSaveTemplateName] = React.useState<string | null>(null);
  const [saveTemplateError, setSaveTemplateError] = React.useState<string | null>(null);
  const openSaveAsTemplate = () => {
    setOptionsSheetOpen(false);
    setSaveTemplateError(null);
    setSaveTemplateName(subject.trim());
  };
  const saveAsTemplate = async () => {
    if (saveTemplateName === null) return;
    let html = latestRef.current.bodyHtml;
    if (!plainTextMode) {
      try { html = (await editorRef.current?.getHtml()) ?? html; } catch { /* the last change message */ }
    }
    const made = templateFromComposer({ name: saveTemplateName, subject, body: plainTextMode ? plainBody : html, plainTextMode });
    if ('error' in made) {
      setSaveTemplateError(made.error === 'too_long'
        ? t('settings.templates.validation.too_long', 'Template name must be 200 characters or less')
        : t('settings.templates.validation.empty', 'Template name is required'));
      return;
    }
    addTemplate(made.template);
    setSaveTemplateName(null);
    toast.success(t('compose_send.template_saved', 'Template saved'));
  };

  const onPickTemplate = (template: EmailTemplate) => {
    const placeholders = getPlaceholdersFromTemplate(template);
    const auto = getAutoFilledPlaceholders({
      senderName: primaryIdentity?.name || undefined,
      recipientName: finalTo[0]?.name || undefined,
      locale,
    });
    const values = placeholderPromptValues(template, auto);
    if (Object.keys(values).length === 0) {
      void applyTemplate(template, placeholders.length ? auto : {});
      return;
    }
    setPlaceholderPrompt({ template, auto, values });
  };

  // ── From options (sub-address tag / override) ────────────────────────
  const [fromOptionsOpen, setFromOptionsOpen] = React.useState(false);
  const [tagDraft, setTagDraft] = React.useState('');
  const [overrideEnabled, setOverrideEnabled] = React.useState(false);
  const [overrideName, setOverrideName] = React.useState('');
  const [overrideEmail, setOverrideEmail] = React.useState('');
  const openFromOptions = () => {
    if (!subAddressingEnabled && !customFromEnabled) return;
    setTagDraft(subAddressingEnabled ? subAddressTag : '');
    setOverrideEnabled(customFromEnabled && !!shownFromOverride);
    setOverrideName(shownFromOverride?.name ?? primaryIdentity?.name ?? '');
    setOverrideEmail(shownFromOverride?.email ?? primaryIdentity?.email ?? '');
    setFromOptionsOpen(true);
  };
  const tagError = tagDraft ? getTagValidationError(tagDraft) : null;
  const tagSuggestions = React.useMemo(() => {
    const domains = finalTo.flatMap((r) => (r.group ? r.group.members.map((m) => m.email) : [r.email]))
      .map(extractDomain)
      .filter((d): d is string => !!d);
    const out: string[] = [];
    for (const d of domains) for (const s of suggestTagsForDomain(d)) if (!out.includes(s)) out.push(s);
    return out.slice(0, 5);
  }, [finalTo]);
  const applyFromOptions = () => {
    if (overrideEnabled && customFromEnabled) {
      const email = overrideEmail.trim();
      if (!isValidEmail(email)) {
        Alert.alert(t('email_composer.from_override.email_label', 'From email address'), t('identities.form.email_invalid', 'Please enter a valid email address'));
        return;
      }
      setFromOverride({ name: overrideName.trim(), email });
      setSubAddressTag('');
    } else {
      setFromOverride(null);
      if (!subAddressingEnabled) {
        setSubAddressTag('');
      } else {
        if (tagDraft && tagError) return;
        setSubAddressTag(tagDraft.trim());
      }
    }
    setFromOptionsOpen(false);
  };

  // ── Send ─────────────────────────────────────────────────────────────

  // Catch the classic "I forgot the attachment" footgun. Only file attachments
  // count - inline images don't satisfy the user's intent of attaching a file.
  // Only the text the user wrote is scanned, not the quoted original (#570).
  // The keyword that fires the reminder, or undefined.
  const attachmentReminderKeyword = (body: string): string | undefined => {
    if (!attachmentReminderEnabled) return undefined;
    const hasFileAttachment = attachments.some(
      (a) => !a.inline && a.blobId && !a.error,
    );
    if (hasFileAttachment) return undefined;
    const authored = extractUserAuthoredText(body, {
      plainTextMode,
      forwardedSeparator: quoteLabels.forwardedSeparator,
    });
    return findAttachmentKeyword(`${subject}\n${authored}`, attachmentReminderKeywords);
  };

  // What the user may have missed, asked about in one sheet (webmail
  // send-warnings-dialog.tsx); Alerts in a row asked about each in turn.
  // An empty subject (#684); unfilled placeholders: template fields left as
  // {{name}}, fill-ins like [TIME] from AI drafts, and markers like TODO
  // (lib/placeholder-check), without the signature, or a placeholder in it
  // would stop every message; and the attachment reminder. After "Send
  // anyway" and a trip back from a later question, the subject and the
  // placeholders listed aren't asked about again for this message.
  const emptySubjectConfirmedRef = React.useRef(false);
  const confirmedPlaceholdersRef = React.useRef(new Set<string>());
  const [sendWarnings, setSendWarnings] = React.useState<{
    items: SendWarning[];
    scheduling: boolean;
    resolve: (send: boolean) => void;
  } | null>(null);
  const passesSendWarnings = async (body: string, scheduling: boolean): Promise<boolean> => {
    // Recipients outside the organisation when its recipient warning is on
    // (webmail lib/outgoing/external-recipients.ts), the identity's own
    // domain counted as internal, never a typed From's.
    const external = await recipientsToConfirm({
      to: expandRecipients(finalTo).map((r) => r.email),
      cc: expandRecipients(finalCc).map((r) => r.email),
      bcc: expandRecipients(finalBcc).map((r) => r.email),
      identityEmail: primaryIdentity?.email,
    }).catch(() => []);
    const warnings = collectSendWarnings({
      subject,
      askSubject: emptySubjectWarningEnabled && !emptySubjectConfirmedRef.current,
      placeholders: placeholderWarningEnabled
        ? unfilledPlaceholdersInMessage({
          subject,
          body,
          plainTextMode,
          signature: signatureIdentity,
          forwardedSeparator: quoteLabels.forwardedSeparator,
          words: placeholderWordsFor(locale),
        })
        : null,
      confirmedPlaceholders: confirmedPlaceholdersRef.current,
      attachmentKeyword: attachmentReminderKeyword(body),
      externalRecipients: external,
    });
    if (warnings.length === 0) return true;
    return new Promise<boolean>((resolve) => setSendWarnings({ items: warnings, scheduling, resolve }));
  };
  const answerWarnings = (send: boolean, dontAskAgain = false) => {
    const pending = sendWarnings;
    setSendWarnings(null);
    if (!pending) return;
    if (send) {
      const answer = answerSendWarnings(pending.items, dontAskAgain);
      if (answer.subjectConfirmed) emptySubjectConfirmedRef.current = true;
      for (const p of answer.placeholders) confirmedPlaceholdersRef.current.add(p);
      for (const key of answer.switchOff) updateSetting(key, false);
    }
    pending.resolve(send);
  };

  // "Send this message?" when "Confirm before sending" is on (webmail
  // 4d91d9b29). Asked after every other check, so a warning answered first
  // doesn't ask it twice.
  const passesSendConfirmation = (): Promise<boolean> => {
    if (!useSettingsStore.getState().sendConfirmation) return Promise.resolve(true);
    const count = [finalTo, finalCc, finalBcc].reduce((n, list) => n + expandRecipients(list).length, 0);
    return new Promise<boolean>((resolve) => {
      Alert.alert(
        t('email_composer.send_confirm.title', 'Send this message?'),
        t('email_composer.send_confirm.message', 'It goes to {count, plural, one {# recipient} other {# recipients}}.', { count }),
        [
          { text: t('email_composer.cancel', 'Cancel'), style: 'cancel', onPress: () => resolve(false) },
          { text: t('email_composer.send', 'Send'), onPress: () => resolve(true) },
        ],
        { cancelable: true, onDismiss: () => resolve(false) },
      );
    });
  };

  // Translate an absolute "send at" time into the HOLDFOR seconds the server
  // expects, clamping to what it actually supports. Returns null (and alerts)
  // when scheduling isn't possible so the caller can abort.
  const resolveHoldForScheduledAt = (date: Date): number | null => {
    const seconds = Math.ceil((date.getTime() - Date.now()) / 1000);
    if (seconds <= 0) {
      Alert.alert(
        t('email_composer.schedule_past_title', 'Pick a future time'),
        t('email_composer.schedule_past_body', 'The scheduled time must be in the future.'),
      );
      return null;
    }
    if (!jmapClient.hasDelayedSend()) {
      Alert.alert(
        t('email_composer.schedule_unsupported_title', 'Scheduling unavailable'),
        t('email_composer.schedule_unsupported_body', 'This mail server does not support scheduled send.'),
      );
      return null;
    }
    const max = jmapClient.getMaxDelayedSend();
    if (max > 0 && seconds > max) {
      Alert.alert(
        t('email_composer.schedule_too_late_title', 'Too far ahead'),
        t('email_composer.schedule_too_late_body', 'That is later than this server allows. Pick an earlier time.'),
      );
      return null;
    }
    return seconds;
  };

  // The Send button: applies the global undo-send delay when the server
  // supports it (capped at its hold limit), otherwise sends immediately.
  const onSend = () => {
    const holdFor = jmapClient.undoSendHold(sendDelaySeconds);
    void performSend(holdFor);
  };

  const onScheduleConfirm = (date: Date) => {
    const holdFor = resolveHoldForScheduledAt(date);
    if (holdFor == null) return;
    setScheduleSheetOpen(false);
    void performSend(holdFor, date);
  };

  const formatWhen = (date: Date) => formatQuoteDate(date.toISOString(), timeFormat, locale);

  const schedulePresets = React.useMemo(() => {
    const now = new Date();
    const inHours = (h: number) => new Date(now.getTime() + h * 3600 * 1000);
    // Only offer times within the server's hold limit.
    const maxMs = jmapClient.getMaxDelayedSend() * 1000;
    return [
      { label: t('email_composer.schedule_in_1h', 'In 1 hour'), date: inHours(1) },
      { label: t('email_composer.schedule_in_3h', 'In 3 hours'), date: inHours(3) },
      // The webmail's: this morning and afternoon while still ahead (#1390),
      // tomorrow at 8:00 and 13:00, next Monday at 8:00.
      ...webmailSchedulePresets(now).map((preset) => ({ label: schedulePresetLabel(preset.key, t), date: preset.date })),
    ].filter((preset) => preset.date.getTime() - now.getTime() <= maxMs);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [t, scheduleSheetOpen]);

  const startCustomPicker = () => {
    // An hour ahead, or the latest time the server can hold it if sooner.
    const latest = jmapClient.latestHoldDate()?.getTime() ?? Infinity;
    customDraftRef.current = new Date(Math.min(Date.now() + 3600 * 1000, latest));
    setScheduleSheetOpen(false);
    setCustomStage(Platform.OS === 'ios' ? 'datetime' : 'date');
  };

  const onCustomPickerChange = (event: DateTimePickerEvent, selected?: Date) => {
    if (event.type === 'dismissed' || !selected) {
      setCustomStage(null);
      return;
    }
    if (Platform.OS === 'ios') {
      // Single spinner — keep it open, just remember the latest value.
      customDraftRef.current = selected;
      return;
    }
    // Android: combine the date step with the existing time, then ask for time.
    if (customStage === 'date') {
      const d = new Date(customDraftRef.current);
      d.setFullYear(selected.getFullYear(), selected.getMonth(), selected.getDate());
      customDraftRef.current = d;
      setCustomStage('time');
      return;
    }
    if (customStage === 'time') {
      const d = new Date(customDraftRef.current);
      d.setHours(selected.getHours(), selected.getMinutes(), 0, 0);
      setCustomStage(null);
      onScheduleConfirm(d);
    }
  };

  // Synchronous re-entry guard: `sending` state only flips after a few
  // awaits below, so two quick taps could both pass `canSend` and submit
  // twice. The same flag pauses the autosave while a send is in flight.
  const performSend = async (holdForSeconds?: number, scheduledAt?: Date) => {
    if (!canSend || !primaryIdentity || !sentMailbox) return;
    // Nor while Save draft is closing the composer.
    if (sendingRef.current || closingRef.current) return;
    sendingRef.current = true;
    const run = performSendInner(holdForSeconds, scheduledAt).finally(() => {
      sendingRef.current = false;
      sendRunRef.current = null;
      if (!allowLeaveRef.current) countUnsentRun();
    });
    sendRunRef.current = run.catch(() => undefined);
    await run;
  };

  const performSendInner = async (holdForSeconds?: number, scheduledAt?: Date) => {
    if (!primaryIdentity || !sentMailbox) return;
    const refuseSendAfterSwitch = (): boolean => {
      if (!loginMoved()) return false;
      Alert.alert(
        t('email_composer.login_switched_title', 'Account switched'),
        t(
          'email_composer.login_switched_body',
          'You started this message in {account}. Switch back to that account to send it.',
          { account: ownerAccountLabel() },
        ),
      );
      return true;
    };
    if (refuseSendAfterSwitch()) return;

    // Read the body straight from the editor DOM at send time. The `change`
    // messages that feed `bodyHtml` are async and best-effort — trusting them
    // here once shipped replies with the typed text silently missing when the
    // page script had died (issue #9). If the editor doesn't answer we abort
    // loudly rather than send possibly-stale content.
    let liveBodyHtml = bodyHtml;
    if (!plainTextMode) {
      // A slow phone may need seconds while the keyboard closes.
      const showWaiting = setTimeout(() => setSending(true), SEND_WAIT_SHOWN_AFTER_MS);
      try {
        liveBodyHtml = (await editorRef.current?.getHtml(SEND_READ_TIMEOUT_MS)) ?? bodyHtml;
      } catch {
        Alert.alert(
          t('email_composer.send_failed', 'Send failed'),
          t(
            'email_composer.editor_unavailable',
            'Could not read the message content. Copy your text, then close and reopen the composer.',
          ),
        );
        return;
      } finally {
        clearTimeout(showWaiting);
        setSending(false);
      }
      if (discardedRef.current) return;
      if (liveBodyHtml !== bodyHtml) setBodyHtml(liveBodyHtml);
    }

    // A required classification label (webmail): no label, no send. The
    // options sheet opens on the labels.
    if (labelMissing(labelsPolicy, sendLabel)) {
      setLabelInvalid(true);
      toast.error(t('classification.required_toast', 'Pick a classification label before sending.'));
      setOptionsSheetOpen(true);
      return;
    }

    if (sendLabel?.requireEncryption && !secureEncrypt) {
      toast.error(t('classification.encryption_required', 'This label requires encryption. Enable S/MIME or OpenPGP encryption in the composer.'));
      setOptionsSheetOpen(true);
      return;
    }

    if (!(await passesSendWarnings(plainTextMode ? plainBody : liveBodyHtml, !!scheduledAt))) return;
    const protectionOk = await checkProtection({
      senderEmail: primaryIdentity?.email,
      label: sendLabel?.id,
      recipients: [
        ...expandRecipients(finalTo).map((r) => r.email),
        ...expandRecipients(finalCc).map((r) => r.email),
        ...expandRecipients(finalBcc).map((r) => r.email),
      ],
      subject,
      text: plainTextMode ? plainBody : htmlToPlainText(liveBodyHtml),
      files: attachments.map((a) => ({ name: a.name, size: a.size })),
    }, {
      block: (message) => toast.error(message),
      inform: (message) => toast.info(message),
      confirm: (message) => new Promise<boolean>((resolve) => {
        Alert.alert(
          t('email_composer.send_confirm.title', 'Send this message?'),
          message,
          [
            { text: t('email_composer.cancel', 'Cancel'), style: 'cancel', onPress: () => resolve(false) },
            { text: t('email_composer.send', 'Send'), onPress: () => resolve(true) },
          ],
          { cancelable: true, onDismiss: () => resolve(false) },
        );
      }),
    });
    if (!protectionOk || discardedRef.current) return;
    if (refuseSendAfterSwitch()) return;
    if (!(await passesSendConfirmation()) || discardedRef.current) return;

    // Autosave must not race the send: cancel a scheduled save and let an
    // in-flight one finish so its version can be destroyed after the send.
    if (saveTimerRef.current) {
      clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
    if (inflightSaveRef.current) {
      try { await inflightSaveRef.current; } catch { /* stale version stays; cleaned up below */ }
    }
    // The confirmations above wait for the user, long enough for a
    // notification tap to switch logins or a discard to close the composer.
    if (discardedRef.current || refuseSendAfterSwitch()) return;
    // Re-read the body after async waits so edits made meanwhile go out.
    if (!plainTextMode) {
      try {
        liveBodyHtml = (await editorRef.current?.getHtml()) ?? latestRef.current.bodyHtml;
      } catch {
        liveBodyHtml = latestRef.current.bodyHtml;
      }
      if (discardedRef.current) return;
    }

    // Offline, or the connection fails on the way: the message waits in the
    // Outbox and goes out once the app is back online (parity 04/09/10
    // "offline send"). The Outbox takes over the autosaved draft, which it
    // removes once the message is sent.
    let queuedOutgoing: OutgoingEmail | null = null;
    const queueForLater = async (outgoing: OutgoingEmail, maybeSent: boolean): Promise<boolean> => {
      if (!primaryIdentity || !sentMailbox || loginMoved()) return false;
      const outbox = useOutboxStore.getState();
      // Only into the queue of the login the message was written in.
      if (outbox.activeAccountId !== ownerLoginRef.current) return false;
      const queuedId = await outbox.enqueueSend({
        outgoing,
        identity: primaryIdentity,
        fromEmail: outgoing.from[0]?.email ?? primaryIdentity.email,
        sentMailboxId: sentMailbox.id,
        draftsMailboxId: sameServer() ? draftsMailbox?.id : undefined,
        draftId: draftIdRef.current ?? undefined,
        draftAccountId: draftIdRef.current ? (draftAccountRef.current ?? jmapClient.connectedAccountId ?? undefined) : undefined,
        requestDsn,
        requireTls,
        labelId: sendLabel?.id,
        scheduledAt: scheduledAt?.toISOString(),
        lookUpIds: openedOnThisServer() ? undefined : true,
        original: replyTo?.originalEmailId && openedOnThisServer()
          ? { emailId: replyTo.originalEmailId, accountId: replyTo.jmapAccountId, keyword: mode === 'forward' ? '$forwarded' : '$answered' }
          : undefined,
      }, { maybeSent }).catch(() => null);
      if (!queuedId) {
        if (loginMoved()) return false;
        const reason = t('outbox.storage_failed', 'Could not access the Outbox. Check free space and try again.');
        const warning = maybeSent ? t('email_composer.send_timeout_body', 'The message may already have gone out. Check your Sent folder before sending it again.') : '';
        Alert.alert(t('email_composer.save_failed', 'Failed to save'), [reason, warning].filter(Boolean).join('\n\n'));
        return true;
      }
      draftIdRef.current = null;
      lastSavedRef.current = null;
      dropKeptDraft();
      toast.info(
        t('outbox.queued_title', 'Saved to the Outbox'),
        { message: t('outbox.queued_body', 'It goes out as soon as you are back online.') },
      );
      allowLeaveRef.current = true;
      navigation.goBack();
      return true;
    };

    setSending(true);
    // The signed or encrypted messages, once the send request is on its way.
    let submitted: SecureSend | undefined;
    // The login whose Bcc copies are on their way.
    let bccSentFor: string | null = null;
    try {
      const outgoing = buildOutgoing(primaryIdentity, liveBodyHtml, { forDraft: false });
      const secureChoice: SecureChoice | null = secureSign || secureEncrypt
        ? { mode: secureMode, sign: secureSign, encrypt: secureEncrypt }
        : null;
      if (secureChoice) {
        // The Outbox would send it as plain mail later: a signed or
        // encrypted message only goes out now.
        if (!useNetworkStore.getState().online) {
          Alert.alert(
            t('email_composer.secure_failed_title', 'Cannot sign or encrypt'),
            t('email_composer.secure_offline', 'Signed or encrypted messages can\'t wait in the Outbox. Send it when you are online.'),
          );
          return;
        }
      } else {
        queuedOutgoing = outgoing;
        if (!useNetworkStore.getState().online && await queueForLater(outgoing, false)) return;
      }
      // The account the submission is held in, for Undo (read before the
      // request: a switch may land while it is out).
      // A group or shared identity sends from its own account, and its Sent
      // copy goes there (#1090).
      const target = await sendTargetFor(primaryIdentity, outgoing.from[0]?.email ?? primaryIdentity.email, mailboxes);
      if (!openedOnThisServer()) {
        const fromEmail = outgoing.from[0]?.email ?? primaryIdentity.email;
        Object.assign(target, await lookedUpTarget({ identity: primaryIdentity, fromEmail }));
        assertSendable(target, fromEmail);
      }
      if (discardedRef.current || refuseSendAfterSwitch()) return;
      outgoing.attachments = (await keepFiles(outgoing, true)).attachments;
      if (discardedRef.current || refuseSendAfterSwitch()) return;
      // Warn before replying from another account than the message arrived in (#1666).
      if (replyTo?.originalEmailId && mode !== 'forward') {
        const originAccount = replyTo.jmapAccountId ?? jmapClient.accountId;
        const sendAccount = target.accountId ?? jmapClient.accountId;
        if (originAccount && sendAccount && originAccount !== sendAccount) {
          const originName = jmapClient.currentSession?.accounts?.[originAccount]?.name || originAccount;
          const sendName = jmapClient.currentSession?.accounts?.[sendAccount]?.name || outgoing.from[0]?.email || sendAccount;
          const confirmed = await new Promise<boolean>((resolve) => {
            Alert.alert(
              t('email_composer.different_account_title', 'Send from another account?'),
              t(
                'email_composer.different_account_body',
                'This message came to {origin}, and you are replying from {sender}.',
                { origin: originName, sender: sendName },
              ),
              [
                { text: t('email_composer.cancel', 'Cancel'), style: 'cancel', onPress: () => resolve(false) },
                { text: t('email_composer.send', 'Send'), onPress: () => resolve(true) },
              ],
              { cancelable: true, onDismiss: () => resolve(false) },
            );
          });
          if (!confirmed || discardedRef.current || refuseSendAfterSwitch()) return;
        }
      }
      const submissionAccountId = target.accountId ?? jmapClient.connectedAccountId ?? undefined;
      let secureSend: SecureSend | undefined;
      if (secureChoice) {
        const prepared = await prepareSecureBlob(secureChoice, outgoing, target.accountId);
        if (!prepared) return;
        if (discardedRef.current || refuseSendAfterSwitch()) return;
        secureSend = prepared;
      }
      if (sendLabel?.requireEncryption && !secureSend) {
        toast.error(t('classification.encryption_required', 'This label requires encryption. Enable S/MIME or OpenPGP encryption in the composer.'));
        return;
      }
      submitted = secureSend;
      assertSameServer();
      // The server counts a hold from now: the questions above took time.
      const holdFor = scheduledAt ? resolveHoldForScheduledAt(scheduledAt) : holdForSeconds;
      if (holdFor === null) return;
      const result = await sendEmail(
        outgoing,
        target.identityId,
        target.sentMailboxId ?? sentMailbox.id,
        holdFor,
        {
          draftsMailboxId: target.accountId ? target.draftsMailboxId : draftsMailbox?.id,
          draftId: draftIdRef.current ?? undefined,
          draftAccountId: draftIdRef.current ? draftAccount() : undefined,
          accountId: target.accountId,
          // Only what the submitting account offers (webmail: the menu
          // hides the toggles the account's submission extensions lack).
          requestDsn: requestDsn && supportsSubmissionExtension('DSN', target.accountId),
          requireTls: requireTls && supportsSubmissionExtension('REQUIRETLS', target.accountId),
          ...secureSend,
          beforeBccCopies: async () => {
            const login = ownerLoginRef.current;
            if (!login || !secureSend?.bccCopies) return;
            bccSentFor = login;
            await bccSendStarted(login, {
              id: composeIdRef.current, subject: outgoing.subject, recipients: secureSend.bccCopies.map((c) => c.recipient),
            });
          },
        },
      );
      draftIdRef.current = null;
      lastSavedRef.current = null;
      dropKeptDraft();
      // Each send leaves a submission record; sweep the ones that can go
      // (throttled per account).
      void pruneEmailSubmissions();
      if (result.filingWarning) {
        console.warn('[compose] post-send filing warning:', result.filingWarning);
      }
      // The server refused some recipients outright while it took the others.
      const refused = result.refusedRecipients ?? [];
      if (refused.length > 0) {
        const { title, message } = partlyRefusedWarning(refused, t);
        toast.warning(title, { message, duration: 10_000 });
      }
      // The message is out, but not for these: nothing sends it to them again.
      const missedBcc = result.missedBcc ?? [];
      if (missedBcc.length > 0) {
        const { title, message } = missedBccNotice(missedBcc, t);
        Alert.alert(title, message);
      }
      // A switch during the send: the original's id and the trusted senders
      // book below are the other login's now.
      const sameLogin = !loginMoved();
      // Flag the original so the list shows the reply/forward arrow (and mark
      // it and earlier unread thread messages read when enabled); best effort.
      const markReadOnReply = useSettingsStore.getState().markReadOnReply !== false;
      if (replyTo?.originalEmailId && sameLogin && openedOnThisServer()) {
        const keyword: '$answered' | '$forwarded' = mode === 'forward' ? '$forwarded' : '$answered';
        void patchKeywordsForEmails(
          [replyTo.originalEmailId],
          replyKeywordPatch(keyword, markReadOnReply),
          replyTo.jmapAccountId,
        ).catch(() => undefined);
        if (markReadOnReply && mode !== 'forward') {
          void markEarlierUnreadInThread(replyTo.originalEmailId, undefined, replyTo.jmapAccountId);
        }
      } else if (!replyTo?.originalEmailId && draft?.inReplyTo?.length && sameLogin) {
        void markAnsweredByInReplyTo(result.emailId, draft.inReplyTo, target.accountId, markReadOnReply);
      }
      // People you reply to are people you trust: allow their remote content
      // from now on (webmail 1.5.x). Not while the organisation blocks remote
      // content: the list would take effect the moment the block is lifted,
      // with senders nobody chose to trust (webmail 84de2395f).
      if (isReplyLike && mode !== 'forward' && !remoteContentBlockedByOrg(usePolicyStore.getState())) {
        const settings = useSettingsStore.getState();
        const contacts = useContactsStore.getState();
        for (const r of [...outgoing.to, ...(outgoing.cc ?? [])]) {
          settings.addTrustedSender(r.email);
          if (sameLogin && isTrustedSendersSyncOn(trustedSendersAddressBook, hasContacts)) {
            contacts.addToTrustedSendersBook(r.name ? `${r.name} <${r.email}>` : r.email).catch(() => undefined);
          }
        }
      }
      if (scheduledAt && result.scheduled) {
        // Confirm an explicit "send later" so the user knows it didn't go out now.
        const when = result.sendAt ? new Date(result.sendAt) : scheduledAt;
        Alert.alert(
          t('email_composer.scheduled_title', 'Scheduled'),
          t('email_composer.scheduled_body', 'Your message will be sent at {time}.', {
            // The server can land a second early: 08:00 read 07:59.
            time: formatScheduledSendAt(when.toISOString(), timeFormat, locale),
          }),
        );
      } else if (result.scheduled) {
        // Undo-send window: the undo bar offers Undo / Send now.
        useSendUndoStore.getState().recordHeldSend(result, holdForSeconds, {
          // The identity the message went out through, as the submission
          // account names it: "Send now" submits again with it.
          identityId: target.identityId,
          accountId: submissionAccountId,
          login: ownerLoginRef.current,
          from: outgoing.from,
          to: [...outgoing.to, ...(outgoing.cc ?? []), ...(outgoing.bcc ?? [])],
          draftsMailboxId: target.accountId ? target.draftsMailboxId : draftsMailbox?.id,
        });
      } else if (refused.length === 0 && missedBcc.length === 0) {
        // Held sends get the undo bar instead (webmail b03a0c1d), and refused
        // recipients the warning above.
        toast.success(t('notifications.email_sent', 'Email sent successfully'));
      }
      allowLeaveRef.current = true;
      navigation.goBack();
    } catch (e) {
      // The connection failed: the request may have got through, so the
      // Outbox looks for the message before it sends it again.
      if (queuedOutgoing && shouldQueueFailedSend(classifySendFailure(e, isTransientNetworkError))
        && await queueForLater(queuedOutgoing, true)) {
        return;
      }
      // The Bcc recipients' own messages wait for the server's answer, so
      // whatever became of this one, they didn't get theirs.
      const bccNotSent = submitted?.bccCopies?.length
        ? `\n\n${missedBccNotice(submitted.bccCopies, t).message}`
        : '';
      const answerLost = secureEncrypt && !!submitted && mayHaveGoneOut(e, true);
      if (e instanceof RequestTimeoutError || answerLost) {
        // The request may have reached the server; a blind retry would send
        // the message twice (#702).
        Alert.alert(
          t('email_composer.send_timeout_title', 'No answer from the server'),
          t(
            'email_composer.send_timeout_body',
            'The message may already have gone out. Check your Sent folder before sending it again.',
          ) + bccNotSent,
        );
        return;
      }
      if (e instanceof SendUnconfirmedError) {
        // The message may have gone out: the composer and the draft stay,
        // and the user checks Sent rather than sending it twice (#1019).
        Alert.alert(
          t('email_composer.send_unconfirmed_title', 'Send not confirmed'),
          t(
            'email_composer.send_unconfirmed_body',
            'The server did not confirm the send. Check your Sent folder before sending again. Your draft has been kept.',
          ) + bccNotSent,
        );
        return;
      }
      if (e instanceof ScheduleTooLateError) {
        // The server refused the hold; the pickers now only offer times
        // within the limit it named.
        Alert.alert(
          t('email_composer.schedule_too_late_title', 'Too far ahead'),
          t('email_composer.schedule_too_late_body', 'That is later than this server allows. Pick an earlier time.'),
        );
        return;
      }
      Alert.alert(t('email_composer.send_failed', 'Send failed'), composerSendFailureMessage(e, t));
    } finally {
      if (bccSentFor) void bccSendFinished(bccSentFor, composeIdRef.current);
      setSending(false);
    }
  };

  const headerTitle =
    mode === 'forward' ? t('email_composer.forward', 'Forward')
    : mode === 'replyAll' ? t('email_composer.reply_all', 'Reply All')
    : replyTo ? t('email_composer.reply', 'Reply')
    : t('email_composer.new_message', 'New message');

  const fromDisplay = React.useMemo(() => {
    if (!primaryIdentity) return identityError ? t('email_composer.identity_unavailable', 'Identity unavailable') : t('common.loading', 'Loading...');
    const { from } = senderAddress(primaryIdentity);
    // An IDN domain arrives in its xn-- form; show it as written (#1100).
    const email = toUnicodeEmail(from.email);
    const base = from.name ? `${from.name} <${email}>` : email;
    if (hasMultipleAccounts) {
      const acct = ownerAccountLabel();
      if (acct && !base.toLowerCase().includes(acct.toLowerCase())) {
        return `${base} (${acct})`;
      }
    }
    return base;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [primaryIdentity, identityError, senderAddress, t, hasMultipleAccounts]);

  const draftStatusText =
    savingDraft || draftStatus === 'saving' ? t('email_composer.saving', 'Saving...')
    : draftStatus === 'saved' && !needsSave ? t('email_composer.draft_saved', 'Draft saved')
    : draftStatus === 'failed' ? t('email_composer.save_failed', 'Failed to save')
    : '';

  // Typing in an address field, inline or in the picker. A separator ends
  // the entry: commit immediately so a pasted list turns into chips as it
  // lands.
  const changeFieldInput = (field: Field, text: string) => {
    const setInput = inputSetterFor(field);
    setInput(text);
    if (/[,;\n]$/.test(text) && text.trim().length > 1) {
      const { valid, invalid } = splitPastedRecipients(text, Array.from(alreadySelected));
      if (valid.length) {
        setterFor(field)((prev) => [...prev, ...valid.map(fromParsed)]);
        setInput(invalid.join(' '));
      }
    }
  };

  const measureFieldRow = (field: Field) => {
    fieldRowRefs.current[field]?.measureInWindow((_x, y, _w, h) => {
      if (Number.isFinite(y) && Number.isFinite(h)) setActiveFieldBottom(y + h);
    });
  };

  const openRecipientPicker = (field: Field) => {
    if (pickerField) return;
    if (isPickerReopenTooSoon(pickerClosedAtRef.current, Date.now())) return;
    // The picker takes over the field; the inline blur must not commit
    // half-typed text behind it.
    isPickingSuggestion.current = true;
    setPickerField(field);
  };

  const closeRecipientPicker = () => {
    const field = pickerField;
    if (!field) return;
    if (inputFor(field).trim()) addTyped(field);
    pickerClosedAtRef.current = Date.now();
    isPickingSuggestion.current = false;
    setPickerField(null);
    setActiveField(null);
  };

  // Typing inline where the list has no room under the field (a small
  // split-screen window) hands over to the picker too.
  React.useEffect(() => {
    if (!activeField || pickerField) return;
    if (!inputFor(activeField).trim() || suggestions.length === 0) return;
    if (needsRecipientPicker({
      shortHeight: false, windowHeight, keyboardObstruction: kbObstruction, fieldBottom: activeFieldBottom,
    })) {
      openRecipientPicker(activeField);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeField, pickerField, suggestions.length, windowHeight, kbObstruction, activeFieldBottom]);

  const renderRecipientField = (field: Field, label: string, placeholder: string, zIndex: number) => {
    const list = field === 'to' ? toRecipients : field === 'cc' ? ccRecipients : bccRecipients;
    const input = inputFor(field);
    const invalidInput = typedRecipients[field].invalid.length > 0 && !typedRecipients[field].valid.length && input.trim().length > 0 && activeField !== field;
    return (
      <View
        style={[styles.fieldRow, { zIndex }]}
        ref={(view) => { fieldRowRefs.current[field] = view; }}
      >
        <Text style={[styles.fieldLabel, fieldLabelWidth]} numberOfLines={1}>{label}</Text>
        <View style={styles.recipientField}>
          {list.map((r, i) => (
            <RecipientChip
              key={`${r.email}-${i}`}
              recipient={r}
              invalid={!chipIsValid(r)}
              onRemove={() => removeChip(field, i)}
              onLongPress={() => setChipMenu({ field, index: i })}
            />
          ))}
          <View style={styles.recipientInputWrap}>
            {!input && (
              <Text
                style={styles.recipientPlaceholder}
                numberOfLines={1}
                ellipsizeMode="tail"
                pointerEvents="none"
                importantForAccessibility="no"
              >
                {placeholder}
              </Text>
            )}
            <TextInput
              // No full-screen keyboard in landscape: it would hide the suggestions
              // and the text around the field.
              disableFullscreenUI
              multiline={false}
              numberOfLines={1}
              accessibilityLabel={label}
              accessibilityHint={placeholder}
              style={[styles.recipientInput, invalidInput && styles.recipientInputInvalid]}
              value={input}
              onChangeText={(text) => {
                changeFieldInput(field, text);
                measureFieldRow(field);
              }}
              onFocus={() => {
                setActiveField(field);
                // A phone in landscape: no room for suggestions above the
                // keyboard, so the full-screen picker takes the typing (U-069).
                if (needsRecipientPicker({ shortHeight, windowHeight, keyboardObstruction: kbObstruction, fieldBottom: null })) {
                  openRecipientPicker(field);
                } else {
                  measureFieldRow(field);
                }
              }}
              onBlur={() => {
                setTimeout(() => {
                  if (!isPickingSuggestion.current) {
                    addTyped(field);
                  }
                  setActiveField((f) => (f === field ? null : f));
                  isPickingSuggestion.current = false;
                }, 200);
              }}
              // Return turns typed text into a chip; on an empty field it
              // moves on to the subject.
              returnKeyType="next"
              onSubmitEditing={() => {
                if (inputFor(field).trim()) addTyped(field);
                else subjectRef.current?.focus();
              }}
              blurOnSubmit={false}
              keyboardType="email-address"
              autoCapitalize="none"
              autoCorrect={false}
              // The contact suggestions below are the autocomplete here, not
              // the system's autofill (webmail: autoComplete off).
              autoComplete="off"
              importantForAutofill="no"
              textContentType="none"
            />
          </View>
        </View>
        {activeField === field && !pickerField && (suggestions.length > 0 || (canSearchServer && !!input.trim())) && (
          <RecipientSuggestionList
            suggestions={suggestions}
            onPick={pickSuggestion}
            onPressIn={() => {
              isPickingSuggestion.current = true;
            }}
            onSearchServer={canSearchServer ? () => {
              // No pick: a later blur turns the typed text into a chip again.
              setTimeout(() => { isPickingSuggestion.current = false; }, 250);
              void searchServer();
            } : undefined}
            searchingServer={searchingServer}
          />
        )}
        {field === 'to' && (hasContacts || directoryAvailable) && (
          <Pressable
            onPress={() => setRecipientSheetOpen(true)}
            style={styles.ccToggle}
            hitSlop={10}
            accessibilityRole="button"
            accessibilityLabel={t('compose_send.picker_button', 'Add from contacts')}
            testID="composer-recipient-picker"
          >
            <Users size={18} color={c.textSecondary} />
          </Pressable>
        )}
        {field === 'to' && !ccVisible && (
          <Pressable onPress={() => setCcVisible(true)} style={styles.ccToggle} hitSlop={10} accessibilityRole="button">
            <Text style={styles.ccToggleText}>{t('email_composer.cc', 'Cc')}</Text>
          </Pressable>
        )}
        {field === 'to' && !bccVisible && (
          <Pressable onPress={() => setBccVisible(true)} style={styles.ccToggle} hitSlop={10} accessibilityRole="button">
            <Text style={styles.ccToggleText}>{t('email_composer.bcc', 'Bcc')}</Text>
          </Pressable>
        )}
      </View>
    );
  };

  const composer = (
    <SafeAreaView style={styles.container} edges={isSplit ? [] : ['top', 'left', 'right']}>
      {/* The Maestro flows wait for this id: a new message has no title to wait for. */}
      <View style={[styles.header, typingInShortWindow && styles.headerCompact]} testID="compose-header">
        <Pressable
          onPress={onClose}
          style={styles.headerBtn}
          disabled={savingDraft}
          accessibilityRole="button"
          accessibilityLabel={t('common.close', 'Close')}
        >
          {savingDraft ? <ActivityIndicator size="small" color={c.text} /> : <X size={22} color={c.text} />}
        </Pressable>
        <View
          style={[styles.headerTitleWrap, !headerTitle && styles.headerTitleWrapUntitled]}
          // No visible title on a new message: screen readers still hear
          // which screen this is, with the draft status after it. Stretched
          // to the header's height, or an empty wrap has none and is skipped.
          {...(!headerTitle && {
            accessible: true,
            accessibilityRole: 'header' as const,
            accessibilityLabel: [t('email_composer.new_message', 'New Message'), draftStatusText].filter(Boolean).join(', '),
          })}
        >
          {!!headerTitle && <Text style={styles.headerTitle} numberOfLines={1}>{headerTitle}</Text>}
          {!!draftStatusText && !typingInShortWindow && (
            <Text style={styles.headerSubtitle} numberOfLines={1}>{draftStatusText}</Text>
          )}
        </View>
        <View style={styles.headerRight}>
          <Pressable
            onPress={onDiscard}
            style={styles.headerBtn}
            hitSlop={8}
            disabled={savingDraft}
            accessibilityRole="button"
            accessibilityLabel={t('email_composer.discard', 'Discard')}
          >
            <Trash2 size={20} color={c.textMuted} />
          </Pressable>
          <View style={[styles.splitSend, !canSend && styles.sendButtonDisabled]}>
            <Pressable
              onPress={onSend}
              disabled={!canSend}
              style={styles.splitSendMain}
              accessibilityRole="button"
              accessibilityLabel={sending ? t('email_composer.sending', 'Sending...') : t('email_composer.send', 'Send')}
              accessibilityState={{ disabled: !canSend, busy: sending }}
            >
              {sending ? (
                <ActivityIndicator color={c.primaryForeground} size="small" />
              ) : (
                <Send size={15} color={c.primaryForeground} />
              )}
              <Text style={styles.splitSendText}>
                {sending ? t('email_composer.sending', 'Sending...') : t('email_composer.send', 'Send')}
              </Text>
            </Pressable>
            {/* Only offer scheduling when the server can hold the message (webmail parity). */}
            {jmapClient.hasDelayedSend() && (
              <>
                <View style={styles.splitSendDivider} />
                <Pressable
                  onPress={() => setScheduleSheetOpen(true)}
                  disabled={!canSend}
                  style={styles.splitSendChevron}
                  hitSlop={{ top: 4, bottom: 4, right: 4 }}
                  accessibilityRole="button"
                  accessibilityLabel={t('email_composer.schedule_send', 'Schedule send')}
                  accessibilityState={{ disabled: !canSend }}
                >
                  <ChevronDown size={16} color={c.primaryForeground} />
                </Pressable>
              </>
            )}
          </View>
        </View>
      </View>

      <View style={[styles.flex, { paddingBottom: bottomPad }]}>
        <ScrollView
          ref={bodyScrollRef}
          style={styles.flex}
          keyboardShouldPersistTaps="always"
          contentContainerStyle={styles.scrollContent}
          onScroll={(e) => { bodyScrollY.current = e.nativeEvent.contentOffset.y; }}
          scrollEventThrottle={16}
        >
          <View style={styles.fieldRow}>
            <Text style={[styles.fieldLabel, fieldLabelWidth]} numberOfLines={1}>{t('email_composer.from', 'From')}</Text>
            <Pressable
              onPress={openIdentityPicker}
              onLongPress={openFromOptions}
              disabled={identities.length <= 1 && !primaryIdentity}
              style={styles.fieldContent}
            >
              <Text style={[styles.fromText, !!shownFromOverride && styles.fromTextOverride]} numberOfLines={1}>
                {fromDisplay}
              </Text>
              {identities.length > 1 && <ChevronDown size={14} color={c.textMuted} />}
            </Pressable>
          </View>

          {renderRecipientField('to', t('email_composer.to', 'To'), t('email_composer.to_placeholder', 'Recipient email addresses'), 6)}
          {ccVisible && renderRecipientField('cc', t('email_composer.cc', 'Cc'), t('email_composer.cc_placeholder', 'Cc recipients'), 5)}
          {bccVisible && renderRecipientField('bcc', t('email_composer.bcc', 'Bcc'), t('email_composer.bcc_placeholder', 'Bcc recipients'), 4)}

          <View style={styles.fieldRow}>
            <Text style={[styles.fieldLabel, fieldLabelWidth]} numberOfLines={1}>{t('email_composer.subject', 'Subject')}</Text>
            <TextInput
              ref={subjectRef}
              disableFullscreenUI
              accessibilityLabel={t('email_composer.subject', 'Subject')}
              style={styles.subjectInput}
              placeholder={t('email_composer.subject_placeholder', 'Subject')}
              placeholderTextColor={c.textMuted}
              value={subject}
              onChangeText={setSubject}
              // Unfocused, a long subject shows from its start ("Re: …"), not
              // scrolled to its end.
              selection={subjectFocused ? undefined : SELECTION_START}
              onFocus={() => setSubjectFocused(true)}
              onBlur={() => setSubjectFocused(false)}
              returnKeyType="next"
              blurOnSubmit={false}
              onSubmitEditing={() => {
                if (plainTextMode) plainBodyRef.current?.focus();
                else {
                  subjectRef.current?.blur();
                  editorRef.current?.focus();
                }
              }}
            />
          </View>

          {sendLabel?.requireEncryption && (
            <Text style={styles.encryptionNotice} accessibilityRole="text">
              {t('classification.encryption_required', 'This label requires encryption. Enable S/MIME or OpenPGP encryption in the composer.')}
            </Text>
          )}

          {!typingInShortWindow && (
            <View style={styles.toolsBar}>
              <ToolbarButton
                onPress={() => setAttachMenuOpen(true)}
                label={t('email_composer.attach', 'Attach')}
                icon={<Paperclip size={18} color={c.textSecondary} />}
              />
              {templatesEnabled && (
                <ToolbarButton
                  onPress={() => setTemplateSheetOpen(true)}
                  label={t('email_composer.use_template', 'Template')}
                  icon={<LayoutTemplate size={18} color={c.textSecondary} />}
                />
              )}
              <ToolbarButton
                active={activeComposerOptionCount(composerOptions) > 0}
                onPress={() => setOptionsSheetOpen(true)}
                label={t('email_composer.options', 'Options')}
                icon={<AdjustmentsHorizontal size={18} color={activeComposerOptionCount(composerOptions) > 0 ? c.primary : c.textSecondary} />}
              />
              <ToolbarButton
                active={tagTokens.length > 0}
                onPress={() => setTagSheetOpen(true)}
                label={t('email_composer.tags', 'Tags')}
                icon={<Tag size={18} color={tagTokens.length > 0 ? c.primary : c.textSecondary} />}
              />
              <ToolbarButton
                active={requestReadReceipt}
                onPress={() => setRequestReadReceipt((v) => !v)}
                label={t('email_composer.request_read_receipt', 'Request a read receipt')}
                icon={<MailCheck size={18} color={requestReadReceipt ? c.primary : c.textSecondary} />}
              />
              <View style={{ flex: 1 }} />
              <ToolbarButton
                active={formatBarOpen}
                onPress={() => setFormatBarOpen((v) => !v)}
                label={t('email_composer.formatting', 'Formatting')}
                icon={<Type size={18} color={formatBarOpen ? c.primary : c.textSecondary} />}
              />
            </View>
          )}

          {!typingInShortWindow && formatBarOpen && (
            <ScrollView
              horizontal
              showsHorizontalScrollIndicator={false}
              style={styles.formatBar}
              contentContainerStyle={styles.formatActions}
              keyboardShouldPersistTaps="always"
            >
              <ToolbarButton active={plainTextMode} onPress={() => { void togglePlainTextMode(); }}
                label={plainTextMode
                  ? t('email_composer.format_rich_text', 'Switch to rich text (HTML)')
                  : t('email_composer.format_plain_text', 'Switch to plain text')}
                icon={<Type size={18} color={plainTextMode ? c.primary : c.textSecondary} />} />

              {!plainTextMode && (
                <>
                  <View style={styles.formatSep} />

                  <ToolbarButton active={selState.bold} onPress={() => editorRef.current?.exec('bold')}
                    label={t('email_composer.toolbar.bold', 'Bold')}
                    icon={<Bold size={18} color={selState.bold ? c.primary : c.textSecondary} />} />
                  <ToolbarButton active={selState.italic} onPress={() => editorRef.current?.exec('italic')}
                    label={t('email_composer.toolbar.italic', 'Italic')}
                    icon={<Italic size={18} color={selState.italic ? c.primary : c.textSecondary} />} />
                  <ToolbarButton active={selState.underline} onPress={() => editorRef.current?.exec('underline')}
                    label={t('email_composer.toolbar.underline', 'Underline')}
                    icon={<Underline size={18} color={selState.underline ? c.primary : c.textSecondary} />} />
                  <ToolbarButton active={selState.strikeThrough} onPress={() => editorRef.current?.exec('strikeThrough')}
                    label={t('email_composer.toolbar.strikethrough', 'Strikethrough')}
                    icon={<Strikethrough size={18} color={selState.strikeThrough ? c.primary : c.textSecondary} />} />
                  <ToolbarButton onPress={() => setColorTarget('text')}
                    label={t('email_composer.toolbar.text_color', 'Text color')}
                    icon={<Baseline size={18} color={c.textSecondary} />} />
                  <ToolbarButton onPress={() => setColorTarget('background')}
                    label={t('email_composer.toolbar.background_color', 'Background color')}
                    icon={<Highlighter size={18} color={c.textSecondary} />} />

                  <View style={styles.formatSep} />

                  <ToolbarButton active={selState.h1} onPress={() => editorRef.current?.exec('formatBlock:H1')}
                    label={t('email_composer.toolbar.heading_1', 'Heading 1')}
                    icon={<Heading1 size={18} color={selState.h1 ? c.primary : c.textSecondary} />} />
                  <ToolbarButton active={selState.h2} onPress={() => editorRef.current?.exec('formatBlock:H2')}
                    label={t('email_composer.toolbar.heading_2', 'Heading 2')}
                    icon={<Heading2 size={18} color={selState.h2 ? c.primary : c.textSecondary} />} />

                  <View style={styles.formatSep} />

                  <ToolbarButton active={selState.ul} onPress={() => editorRef.current?.exec('insertUnorderedList')}
                    label={t('email_composer.toolbar.bullet_list', 'Bullet list')}
                    icon={<List size={18} color={selState.ul ? c.primary : c.textSecondary} />} />
                  <ToolbarButton active={selState.ol} onPress={() => editorRef.current?.exec('insertOrderedList')}
                    label={t('email_composer.toolbar.ordered_list', 'Ordered list')}
                    icon={<ListOrdered size={18} color={selState.ol ? c.primary : c.textSecondary} />} />
                  <ToolbarButton active={selState.blockquote} onPress={() => editorRef.current?.exec('formatBlock:BLOCKQUOTE')}
                    label={t('email_composer.toolbar.quote', 'Quote')}
                    icon={<Quote size={18} color={selState.blockquote ? c.primary : c.textSecondary} />} />
                  <ToolbarButton onPress={() => setTableMenuOpen(true)}
                    label={t('email_composer.toolbar.table', 'Table')}
                    icon={<Table size={18} color={c.textSecondary} />} />

                  <View style={styles.formatSep} />

                  <ToolbarButton active={selState.alignLeft} onPress={() => editorRef.current?.exec('justifyLeft')}
                    label={t('email_composer.toolbar.align_left', 'Align left')}
                    icon={<AlignLeft size={18} color={selState.alignLeft ? c.primary : c.textSecondary} />} />
                  <ToolbarButton active={selState.alignCenter} onPress={() => editorRef.current?.exec('justifyCenter')}
                    label={t('email_composer.toolbar.align_center', 'Align center')}
                    icon={<AlignCenter size={18} color={selState.alignCenter ? c.primary : c.textSecondary} />} />
                  <ToolbarButton active={selState.alignRight} onPress={() => editorRef.current?.exec('justifyRight')}
                    label={t('email_composer.toolbar.align_right', 'Align right')}
                    icon={<AlignRight size={18} color={selState.alignRight ? c.primary : c.textSecondary} />} />

                  <View style={styles.formatSep} />

                  <ToolbarButton active={selState.link} onPress={onLinkPress}
                    label={selState.link ? t('email_composer.toolbar.remove_link', 'Remove link') : t('email_composer.toolbar.link', 'Link')}
                    icon={selState.link
                      ? <Link2Off size={18} color={c.primary} />
                      : <Link2 size={18} color={c.textSecondary} />} />
                  <ToolbarButton onPress={() => { void insertInlineImage(); }}
                    label={t('email_composer.toolbar.insert_image', 'Insert image')}
                    icon={<ImageIcon size={18} color={c.textSecondary} />} />
                  <ToolbarButton onPress={() => editorRef.current?.exec('removeFormat')}
                    label={t('email_composer.toolbar.clear_formatting', 'Clear formatting')}
                    icon={<RemoveFormatting size={18} color={c.textSecondary} />} />

                  <View style={styles.formatSep} />

                  <ToolbarButton onPress={() => editorRef.current?.exec('undo')}
                    label={t('email_composer.toolbar.undo', 'Undo')}
                    icon={<Undo2 size={18} color={c.textSecondary} />} />
                  <ToolbarButton onPress={() => editorRef.current?.exec('redo')}
                    label={t('email_composer.toolbar.redo', 'Redo')}
                    icon={<Redo2 size={18} color={c.textSecondary} />} />
                </>
              )}
            </ScrollView>
          )}

          {attachments.length > 0 && (
            <View style={styles.attachmentList}>
              {attachments.map((a) => (
                <AttachmentChip
                  key={a.localId}
                  attachment={a}
                  onRemove={() => removeAttachment(a.localId)}
                  onPress={() => { void previewAttachment(a); }}
                />
              ))}
            </View>
          )}

          {plainTextMode ? (
            <TextInput
              ref={plainBodyRef}
              disableFullscreenUI
              accessibilityLabel={t('email_composer.body_label', 'Message')}
              style={styles.plainEditor}
              multiline
              value={plainBody}
              onChangeText={setPlainBody}
              onSelectionChange={(e) => { plainSelectionRef.current = e.nativeEvent.selection; }}
              placeholder={t('email_composer.body_placeholder', 'Write your message...')}
              placeholderTextColor={c.textMuted}
              textAlignVertical="top"
              autoCorrect
            />
          ) : (
            <RichTextEditor
              ref={editorRef}
              initialHtml={editorSeedHtml}
              blockRemoteImages={blockRemoteImages}
              // A reply's quoted history starts folded behind the dots toggle and still
              // goes out with the reply (webmail #1405). Only the editor built
              // on open: one rebuilt by a switch from plain text shows it all.
              collapseQuote={collapseReplyQuote && editorSeedHtml === initialBodyHtml}
              quoteToggleLabels={quoteToggleLabels}
              placeholder={t('email_composer.body_placeholder', 'Write your message...')}
              onChange={setBodyHtml}
              onSelectionChange={setSelState}
              onViewportShift={onEditorViewportShift}
              mentions={recipientMentionsEnabled}
              onMentionQuery={setMentionQuery}
            />
          )}
          {!!orgDisclaimerText && (
            <View style={styles.orgDisclaimer} testID="org-disclaimer-preview">
              <Text style={styles.orgDisclaimerTitle}>{t('org_signature.disclaimer_added_on_send', 'Added when you send')}</Text>
              <Text style={styles.orgDisclaimerText}>{orgDisclaimerText}</Text>
            </View>
          )}
          {/* The empty space under the body looks like part of it (on a
              tablet, most of the panel): a tap there starts typing in it. */}
          <Pressable
            style={styles.bodyFiller}
            accessible={false}
            onPress={() => {
              if (plainTextMode) plainBodyRef.current?.focus();
              else editorRef.current?.focusEnd();
            }}
          />
        </ScrollView>

        {!plainTextMode && (
          <MentionSuggestionList items={mentionItems} onPick={pickMention} shortWindow={typingInShortWindow} />
        )}
      </View>

      <Modal supportedOrientations={MODAL_ORIENTATIONS}
        visible={linkPromptVisible}
        transparent
        animationType="fade"
        onRequestClose={() => setLinkPromptVisible(false)}
      >
        <View style={[styles.modalBackdrop, { paddingBottom: spacing.lg + linkInset }]}>
          <View style={styles.modalCard}>
            <Text style={styles.modalTitle}>
              {t('email_composer.add_link', 'Add link')}
            </Text>
            <Text style={styles.modalLabel}>
              {t('email_composer.toolbar.link_text', 'Text')}
            </Text>
            <TextInput
              accessibilityLabel={t('email_composer.toolbar.link_text', 'Text')}
              style={styles.modalInput}
              value={linkPromptText}
              onChangeText={setLinkPromptText}
              autoFocus
              returnKeyType="next"
            />
            <Text style={styles.modalLabel}>
              {t('email_composer.toolbar.link', 'Link')}
            </Text>
            <TextInput
              accessibilityLabel={t('email_composer.toolbar.link', 'Link')}
              style={styles.modalInput}
              value={linkPromptValue}
              onChangeText={setLinkPromptValue}
              placeholder={t('email_composer.toolbar.link_address', 'Link address')}
              placeholderTextColor={c.textMuted}
              keyboardType="url"
              autoCapitalize="none"
              autoCorrect={false}
              onSubmitEditing={submitLinkPrompt}
            />
            {linkPromptCheck.error ? (
              <Text style={{ color: c.error, fontSize: 12 }} accessibilityRole="alert">
                {t('email_composer.toolbar.link_invalid', "The address can't contain spaces")}
              </Text>
            ) : null}
            <View style={styles.modalActions}>
              <Pressable
                style={styles.modalCancel}
                onPress={() => setLinkPromptVisible(false)}
                hitSlop={4}
              >
                <Text style={styles.modalCancelText}>
                  {t('email_composer.cancel', 'Cancel')}
                </Text>
              </Pressable>
              <Pressable
                style={styles.modalConfirm}
                onPress={submitLinkPrompt}
                hitSlop={4}
              >
                <Text style={styles.modalConfirmText}>
                  {t('confirm_dialog.confirm', 'Confirm')}
                </Text>
              </Pressable>
            </View>
          </View>
        </View>
      </Modal>

      <Modal supportedOrientations={MODAL_ORIENTATIONS}
        visible={!!altTarget}
        transparent
        animationType="fade"
        onRequestClose={closeAltPrompt}
      >
        <View style={[styles.modalBackdrop, { paddingBottom: spacing.lg + altInset }]}>
          <View style={styles.modalCard}>
            <Text style={styles.modalTitle}>{t('email_composer.image_alt.title', 'Describe this image')}</Text>
            <Text style={styles.modalLabel}>
              {t('email_composer.image_alt.hint', "Say what the image shows for people who can't see it.")}
            </Text>
            {!!altTarget && (
              <Image source={{ uri: altTarget.src }} style={styles.altPreview} resizeMode="contain" accessible={false} />
            )}
            <TextInput
              style={styles.modalInput}
              value={altDecorative ? '' : altText}
              onChangeText={setAltText}
              editable={!altDecorative}
              placeholder={t('email_composer.image_alt.label', 'Image description')}
              accessibilityLabel={t('email_composer.image_alt.label', 'Image description')}
              placeholderTextColor={c.textMuted}
              autoFocus
              onSubmitEditing={saveAltPrompt}
            />
            <View style={styles.switchRow}>
              <Text style={styles.switchLabel}>{t('email_composer.image_alt.decorative', 'Decorative image (no description)')}</Text>
              <ToggleSwitch
                value={altDecorative}
                onValueChange={setAltDecorative}
                accessibilityLabel={t('email_composer.image_alt.decorative', 'Decorative image (no description)')}
              />
            </View>
            <View style={styles.modalActions}>
              <Pressable style={styles.modalCancel} onPress={closeAltPrompt} hitSlop={4}>
                <Text style={styles.modalCancelText}>{t('email_composer.image_alt.skip', 'Skip')}</Text>
              </Pressable>
              <Pressable
                style={[styles.modalConfirm, !altDecorative && !altText.trim() && styles.sendButtonDisabled]}
                onPress={saveAltPrompt}
                disabled={!altDecorative && !altText.trim()}
                hitSlop={4}
              >
                <Text style={styles.modalConfirmText}>{t('common.save', 'Save')}</Text>
              </Pressable>
            </View>
          </View>
        </View>
      </Modal>

      {/* Text / background colour palette */}
      <Modal supportedOrientations={MODAL_ORIENTATIONS} visible={!!colorTarget} transparent animationType="fade" onRequestClose={() => setColorTarget(null)}>
        <Pressable accessible={false} style={styles.modalBackdrop} onPress={() => setColorTarget(null)}>
          <Pressable accessible={false} style={styles.scheduleCard} onPress={() => {}}>
            <Text style={styles.modalTitle}>
              {colorTarget === 'background'
                ? t('email_composer.toolbar.background_color', 'Background color')
                : t('email_composer.toolbar.text_color', 'Text color')}
            </Text>
            <View style={styles.swatchRow}>
              {TEXT_COLORS.map((color) => (
                <Pressable
                  key={color}
                  accessibilityLabel={color}
                  onPress={() => {
                    setColorTarget(null);
                    editorRef.current?.exec(colorTarget === 'background' ? `hiliteColor:${color}` : `foreColor:${color}`);
                  }}
                  style={[styles.swatch, { backgroundColor: color }]}
                />
              ))}
            </View>
            {colorTarget === 'background' && (
              <Pressable
                style={styles.scheduleRow}
                onPress={() => { setColorTarget(null); editorRef.current?.exec('hiliteColor:transparent'); }}
              >
                <RemoveFormatting size={16} color={c.textSecondary} />
                <Text style={styles.scheduleRowLabel}>
                  {t('email_composer.toolbar.remove_background_color', 'Remove background color')}
                </Text>
              </Pressable>
            )}
            <Pressable style={styles.scheduleCancel} onPress={() => setColorTarget(null)}>
              <Text style={styles.modalCancelText}>{t('email_composer.cancel', 'Cancel')}</Text>
            </Pressable>
          </Pressable>
        </Pressable>
      </Modal>

      <OptionsSheet
        visible={tableMenuOpen}
        title={t('email_composer.toolbar.table', 'Table')}
        options={tableOptions}
        onClose={() => setTableMenuOpen(false)}
        cancelLabel={t('email_composer.cancel', 'Cancel')}
      />

      <OptionsSheet
        visible={attachMenuOpen}
        title={t('email_composer.attach', 'Attach')}
        options={attachOptions}
        onClose={() => setAttachMenuOpen(false)}
        cancelLabel={t('email_composer.cancel', 'Cancel')}
      />

      <OptionsSheet
        visible={!!chipMenu}
        title={chipMenuRecipient ? (chipMenuRecipient.group ? chipMenuRecipient.name : (chipMenuRecipient.name ? `${chipMenuRecipient.name} <${chipMenuRecipient.email}>` : chipMenuRecipient.email)) : undefined}
        options={chipMenuOptions}
        onClose={() => setChipMenu(null)}
        cancelLabel={t('email_composer.cancel', 'Cancel')}
      />

      {/* Schedule send sheet */}
      <Modal supportedOrientations={MODAL_ORIENTATIONS}
        visible={scheduleSheetOpen}
        transparent
        animationType="fade"
        onRequestClose={() => setScheduleSheetOpen(false)}
      >
        <Pressable accessible={false} style={styles.modalBackdrop} onPress={() => setScheduleSheetOpen(false)}>
          <Pressable accessible={false} style={styles.scheduleCard} onPress={() => {}}>
            <Text style={styles.modalTitle}>
              {t('email_composer.schedule_send', 'Schedule send')}
            </Text>
            {schedulePresets.map((preset) => (
              <Pressable
                key={preset.label}
                style={styles.scheduleRow}
                onPress={() => onScheduleConfirm(preset.date)}
              >
                <CalendarClock size={16} color={c.textSecondary} />
                <Text style={styles.scheduleRowLabel}>{preset.label}</Text>
                <Text style={styles.scheduleRowTime}>{formatWhen(preset.date)}</Text>
              </Pressable>
            ))}
            <Pressable style={styles.scheduleRow} onPress={startCustomPicker}>
              <Check size={16} color={c.textSecondary} />
              <Text style={styles.scheduleRowLabel}>
                {t('email_composer.schedule_custom', 'Pick date & time…')}
              </Text>
            </Pressable>
            <Pressable
              style={styles.scheduleCancel}
              onPress={() => setScheduleSheetOpen(false)}
            >
              <Text style={styles.modalCancelText}>{t('email_composer.cancel', 'Cancel')}</Text>
            </Pressable>
          </Pressable>
        </Pressable>
      </Modal>

      {customStage !== null && Platform.OS === 'ios' && (
        <Modal supportedOrientations={MODAL_ORIENTATIONS} transparent animationType="fade" onRequestClose={() => setCustomStage(null)}>
          <Pressable accessible={false} style={styles.modalBackdrop} onPress={() => setCustomStage(null)}>
            <Pressable accessible={false} style={styles.scheduleCard} onPress={() => {}}>
              <DateTimePicker
                value={customDraftRef.current}
                mode="datetime"
                display="spinner"
                minimumDate={new Date()}
                maximumDate={jmapClient.latestHoldDate()}
                onChange={onCustomPickerChange}
              />
              <View style={styles.modalActions}>
                <Pressable style={styles.modalCancel} onPress={() => setCustomStage(null)}>
                  <Text style={styles.modalCancelText}>{t('email_composer.cancel', 'Cancel')}</Text>
                </Pressable>
                <Pressable
                  style={styles.modalConfirm}
                  onPress={() => { setCustomStage(null); onScheduleConfirm(customDraftRef.current); }}
                >
                  <Text style={styles.modalConfirmText}>
                    {t('email_composer.schedule_send', 'Schedule send')}
                  </Text>
                </Pressable>
              </View>
            </Pressable>
          </Pressable>
        </Modal>
      )}

      {customStage !== null && Platform.OS !== 'ios' && (
        <DateTimePicker
          value={customDraftRef.current}
          mode={customStage === 'time' ? 'time' : 'date'}
          display="default"
          minimumDate={customStage === 'date' ? new Date() : undefined}
          maximumDate={customStage === 'date' ? jmapClient.latestHoldDate() : undefined}
          onChange={onCustomPickerChange}
        />
      )}

      <RecipientPickerSheet
        visible={recipientSheetOpen}
        onClose={() => setRecipientSheetOpen(false)}
        onAdd={addPickedToField}
      />

      <Dialog
        visible={saveTemplateName !== null}
        title={t('email_composer.save_as_template', 'Save as template')}
        message={saveTemplateError ?? undefined}
        confirmText={t('common.save', 'Save')}
        confirmDisabled={!saveTemplateName?.trim()}
        input={{
          value: saveTemplateName ?? '',
          onChangeText: (v) => { setSaveTemplateName(v); setSaveTemplateError(null); },
          placeholder: t('compose_send.template_name', 'Template name'),
        }}
        onConfirm={() => { void saveAsTemplate(); }}
        onCancel={() => setSaveTemplateName(null)}
      />

      <SendWarningsSheet
        warnings={sendWarnings?.items ?? null}
        scheduling={sendWarnings?.scheduling}
        onBack={() => answerWarnings(false)}
        onSendAnyway={(dontAskAgain) => answerWarnings(true, dontAskAgain)}
      />

      {/* Template placeholders */}
      <Modal supportedOrientations={MODAL_ORIENTATIONS}
        visible={!!placeholderPrompt}
        transparent
        animationType="fade"
        onRequestClose={() => setPlaceholderPrompt(null)}
      >
        <View style={styles.modalBackdrop}>
          <View style={styles.modalCard}>
            <Text style={styles.modalTitle}>{t('templates.fill_placeholders', 'Fill Placeholder Values')}</Text>
            <ScrollView style={{ maxHeight: 320 }} keyboardShouldPersistTaps="handled">
              {Object.keys(placeholderPrompt?.values ?? {}).map((name) => (
                <View key={name} style={{ gap: 4, marginBottom: spacing.sm }}>
                  <Text style={styles.modalLabel}>
                    {t(`templates.placeholders.${name}`, name.replace(/_/g, ' '))}
                  </Text>
                  <TextInput
                    accessibilityLabel={t(`templates.placeholders.${name}`, name.replace(/_/g, ' '))}
                    style={styles.modalInput}
                    value={placeholderPrompt?.values[name] ?? ''}
                    onChangeText={(v) => setPlaceholderPrompt((p) => (p ? { ...p, values: { ...p.values, [name]: v } } : p))}
                    placeholder={t('templates.enter_value', 'Enter a value...')}
                    placeholderTextColor={c.textMuted}
                  />
                </View>
              ))}
            </ScrollView>
            <View style={styles.modalActions}>
              <Pressable
                style={styles.modalCancel}
                onPress={() => {
                  const p = placeholderPrompt;
                  setPlaceholderPrompt(null);
                  if (p) void applyTemplate(p.template, {});
                }}
              >
                <Text style={styles.modalCancelText}>{t('templates.insert_raw', 'Insert Raw')}</Text>
              </Pressable>
              <Pressable
                style={styles.modalConfirm}
                onPress={() => {
                  const p = placeholderPrompt;
                  setPlaceholderPrompt(null);
                  if (!p) return;
                  const values: Record<string, string> = { ...p.auto };
                  for (const [k, v] of Object.entries(p.values)) if (v.trim()) values[k] = v.trim();
                  void applyTemplate(p.template, values);
                }}
              >
                <Text style={styles.modalConfirmText}>{t('templates.insert_with_values', 'Insert with Values')}</Text>
              </Pressable>
            </View>
          </View>
        </View>
      </Modal>

      {/* From options: sub-address tag / From override */}
      <Modal supportedOrientations={MODAL_ORIENTATIONS} visible={fromOptionsOpen} transparent animationType="fade" onRequestClose={() => setFromOptionsOpen(false)}>
        <View style={styles.modalBackdrop}>
          <View style={styles.modalCard}>
            <Text style={styles.modalTitle}>{t('email_composer.from', 'From')}</Text>
            {subAddressingEnabled && !(overrideEnabled && customFromEnabled) && (
              <>
                <Text style={styles.modalLabel}>{t('identities.sub_address.popover_title', 'Add Sub-Address Tag')}</Text>
                <TextInput
                  accessibilityLabel={t('identities.sub_address.popover_title', 'Add Sub-Address Tag')}
                  style={styles.modalInput}
                  value={tagDraft}
                  onChangeText={setTagDraft}
                  placeholder={t('identities.sub_address.tag_input_placeholder', 'Enter tag (e.g., shopping)')}
                  placeholderTextColor={c.textMuted}
                  autoCapitalize="none"
                  autoCorrect={false}
                />
                {!!tagError && (
                  <Text style={styles.scheduleWarning}>
                    {tagError === 'TOO_LONG'
                      ? t('identities.sub_address.validation.too_long', 'Tag must be {max} characters or less', { max: MAX_TAG_LENGTH })
                      : t('identities.sub_address.validation.invalid_chars', 'Tag must contain only letters, numbers, and dashes')}
                  </Text>
                )}
                {tagSuggestions.length > 0 && (
                  <View style={styles.tagRow}>
                    {tagSuggestions.map((s) => (
                      <Pressable key={s} onPress={() => setTagDraft(s)} style={styles.tagChip}>
                        <Text style={styles.tagChipText}>{s}</Text>
                      </Pressable>
                    ))}
                  </View>
                )}
                {!!primaryIdentity && (
                  <Text style={styles.modalLabel} numberOfLines={1}>
                    {t('identities.sub_address.preview_label', 'Preview:')} {toUnicodeEmail(tagDraft && !tagError
                      ? generateSubAddress(primaryIdentity.email, tagDraft, subAddressDelimiter)
                      : primaryIdentity.email)}
                  </Text>
                )}
              </>
            )}
            {/* The organisation can turn custom From off (webmail email-composer.tsx customFromEnabled). */}
            {customFromEnabled && (
              <View style={styles.switchRow}>
                <Text style={styles.switchLabel}>{t('email_composer.from_override.toggle_off', 'Override')}</Text>
                <ToggleSwitch
                  value={overrideEnabled}
                  onValueChange={setOverrideEnabled}
                  accessibilityLabel={t('email_composer.from_override.toggle_off', 'Override')}
                />
              </View>
            )}
            {overrideEnabled && customFromEnabled && (
              <>
                <Text style={styles.modalLabel}>{t('email_composer.from_override.toggle_tooltip', 'Edit the From name and address freely. Mail is still sent through your identity - only the visible From header changes.')}</Text>
                <TextInput
                  accessibilityLabel={t('email_composer.from_override.name_label', 'From name')}
                  style={styles.modalInput}
                  value={overrideName}
                  onChangeText={setOverrideName}
                  placeholder={t('email_composer.from_override.name_placeholder', 'Name')}
                  placeholderTextColor={c.textMuted}
                />
                <TextInput
                  accessibilityLabel={t('email_composer.from_override.email_label', 'From email address')}
                  style={styles.modalInput}
                  value={overrideEmail}
                  onChangeText={setOverrideEmail}
                  placeholder={t('email_composer.from_override.email_placeholder', 'alias@example.com')}
                  placeholderTextColor={c.textMuted}
                  keyboardType="email-address"
                  autoCapitalize="none"
                  autoCorrect={false}
                />
              </>
            )}
            <View style={styles.modalActions}>
              <Pressable style={styles.modalCancel} onPress={() => setFromOptionsOpen(false)}>
                <Text style={styles.modalCancelText}>{t('email_composer.cancel', 'Cancel')}</Text>
              </Pressable>
              <Pressable style={styles.modalConfirm} onPress={applyFromOptions}>
                <Text style={styles.modalConfirmText}>{t('confirm_dialog.confirm', 'Confirm')}</Text>
              </Pressable>
            </View>
          </View>
        </View>
      </Modal>

      {pickerField && (
        <RecipientPicker
          visible
          label={pickerField === 'to' ? t('email_composer.to', 'To') : pickerField === 'cc' ? t('email_composer.cc', 'Cc') : t('email_composer.bcc', 'Bcc')}
          placeholder={pickerField === 'to'
            ? t('email_composer.to_placeholder', 'Recipient email addresses')
            : pickerField === 'cc'
              ? t('email_composer.cc_placeholder', 'Cc recipients')
              : t('email_composer.bcc_placeholder', 'Bcc recipients')}
          recipients={pickerField === 'to' ? toRecipients : pickerField === 'cc' ? ccRecipients : bccRecipients}
          isValid={chipIsValid}
          input={inputFor(pickerField)}
          onChangeInput={(text) => changeFieldInput(pickerField, text)}
          onSubmitInput={() => addTyped(pickerField)}
          suggestions={suggestions}
          onPick={pickSuggestion}
          onSearchServer={canSearchServer ? () => { void searchServer(); } : undefined}
          searchingServer={searchingServer}
          onRemove={(index) => removeChip(pickerField, index)}
          onDone={closeRecipientPicker}
        />
      )}

      <TagSheet
        visible={tagSheetOpen}
        onClose={() => setTagSheetOpen(false)}
        title={t('email_composer.tags', 'Tags')}
        keywords={tagKeywordDefs}
        selectedEmails={tagSheetEmails}
        onToggle={(token, on) => setTagTokens((prev) => toggleTagToken(prev, token, on))}
      />

      <ComposerOptionsSheet
        visible={optionsSheetOpen}
        options={composerOptions}
        dsnAvailable={dsnAvailable}
        requireTlsAvailable={requireTlsAvailable}
        onChange={onComposerOptionsChange}
        onSaveAsTemplate={templatesEnabled ? openSaveAsTemplate : undefined}
        onSenderOptions={primaryIdentity ? () => {
          setOptionsSheetOpen(false);
          setTimeout(openFromOptions, Platform.OS === 'ios' ? 350 : 0);
        } : undefined}
        onClose={() => setOptionsSheetOpen(false)}
        secureAvailable={secureAvailable}
        secureHint={secureHint}
        labels={labelsPolicy.list.length > 0 ? {
          list: labelsPolicy.list,
          selectedId: sendLabel?.id ?? null,
          required: labelsPolicy.required,
          invalid: labelInvalid,
          onPick: (id) => {
            setLabelChoice(id);
            setLabelInvalid(false);
          },
        } : null}
      />

      <UnlockKeyDialog
        record={unlockRecord}
        reason={unlockReason === 'sign'
          ? t('email_composer.secure_unlock_reason', 'Your key signs this message.')
          : t('encryption.unlock_read_reason', 'The message is encrypted to this key.')}
        onUnlocked={() => finishUnlock(true)}
        onCancel={() => finishUnlock(false)}
      />

      <FilesPickerSheet
        visible={filesPickerOpen}
        mode="files"
        onClose={() => setFilesPickerOpen(false)}
        onPickFiles={attachFileNodes}
      />

      <TemplateSheet
        visible={templateSheetOpen}
        onClose={() => setTemplateSheetOpen(false)}
        onPick={onPickTemplate}
      />

      <IdentitySheet
        visible={identitySheetOpen}
        onClose={() => setIdentitySheetOpen(false)}
        identities={identities}
        selectedIdentityId={selectedIdentityId}
        onPick={(identity) => { setSelectedIdentityId(identity.id); setFromOverride(null); setIdentityPickedByUser(true); }}
      />

      <AttachmentPreviewModal {...filePreview.modalProps} />
    </SafeAreaView>
  );
  if (!isSplit) return composer;
  // Tablet: a centred panel over the dimmed screen it was opened from.
  return (
    <View style={[styles.panelBackdrop, { paddingTop: insets.top + PANEL_MARGIN, paddingBottom: insets.bottom + PANEL_MARGIN }]}>
      <View style={styles.panel}>{composer}</View>
    </View>
  );
}

const SELECTION_START = { start: 0, end: 0 };
/** How long sending waits for the editor's text. After that the page counts as dead. */
const SEND_READ_TIMEOUT_MS = 15000;
/** The Send button shows that it waits only when the editor is slow. */
const SEND_WAIT_SHOWN_AFTER_MS = 500;

/** Gap between the tablet composer panel and the screen edges. */
const PANEL_MARGIN = 24;

function makeStyles(c: ThemePalette) {
  return StyleSheet.create({
  container: { flex: 1, backgroundColor: c.background },
  flex: { flex: 1 },
  panelBackdrop: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.5)',
    alignItems: 'center',
    paddingHorizontal: PANEL_MARGIN,
  },
  panel: {
    flex: 1,
    width: '100%',
    maxWidth: 760,
    borderRadius: radius.lg,
    borderWidth: 1,
    borderColor: c.border,
    overflow: 'hidden',
    backgroundColor: c.background,
  },
  scrollContent: { flexGrow: 1 },
  bodyFiller: { flexGrow: 1, minHeight: 48 },
  orgDisclaimer: {
    marginHorizontal: spacing.md,
    marginBottom: spacing.sm,
    paddingTop: spacing.sm,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: c.border,
  },
  orgDisclaimerTitle: { ...typography.captionMedium, color: c.textMuted, marginBottom: spacing.xs },
  orgDisclaimerText: { ...typography.caption, color: c.textMuted },

  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    borderBottomWidth: 1,
    borderBottomColor: c.border,
    gap: spacing.sm,
  },
  headerCompact: { paddingVertical: 0 },
  headerBtn: {
    width: componentSizes.buttonLg,
    height: componentSizes.buttonLg,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: radius.full,
  },
  headerTitleWrap: { flex: 1, minWidth: 0 },
  headerTitleWrapUntitled: { alignSelf: 'stretch', justifyContent: 'center' },
  headerTitle: { ...typography.h3, color: c.text },
  headerSubtitle: { ...typography.caption, color: c.textMuted, marginTop: -2 },
  headerRight: { flexDirection: 'row', alignItems: 'center', gap: spacing.xs },
  splitSend: {
    flexDirection: 'row',
    alignItems: 'center',
    height: 36,
    borderRadius: radius.md,
    backgroundColor: c.primary,
    overflow: 'hidden',
  },
  splitSendMain: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    height: '100%',
    paddingHorizontal: spacing.md,
  },
  splitSendText: {
    fontSize: 14,
    fontWeight: '600',
    color: c.primaryForeground,
  },
  splitSendDivider: {
    width: StyleSheet.hairlineWidth,
    height: 20,
    backgroundColor: tintWithAlpha(c.primaryForeground, 0.28, c.border),
  },
  splitSendChevron: {
    height: '100%',
    paddingHorizontal: spacing.sm,
    alignItems: 'center',
    justifyContent: 'center',
  },
  sendButtonDisabled: { opacity: 0.5 },

  fieldRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.sm,
    borderBottomWidth: 1,
    borderBottomColor: c.borderLight,
    gap: spacing.md,
    position: 'relative',
  },
  fieldLabel: {
    ...typography.body,
    color: c.textMuted,
    paddingTop: 10,
  },
  fieldContent: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: 10,
    gap: spacing.sm,
  },
  fromText: { ...typography.body, color: c.text, flexShrink: 1 },
  fromTextOverride: { fontStyle: 'italic' },
  fromOptionsBtn: { paddingTop: 10, paddingHorizontal: 4 },
  recipientField: {
    flex: 1,
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: spacing.xs,
    paddingVertical: 4,
  },
  recipientInputWrap: {
    flexGrow: 1,
    flexShrink: 1,
    minWidth: 100,
    justifyContent: 'center',
  },
  recipientPlaceholder: {
    position: 'absolute',
    left: 0,
    right: 0,
    ...typography.body,
    color: c.textMuted,
  },
  recipientInput: {
    width: '100%',
    ...typography.body,
    color: c.text,
    paddingVertical: 6,
    paddingHorizontal: 0,
  },
  recipientInputInvalid: { color: c.error },
  ccToggle: {
    paddingHorizontal: spacing.xs,
    paddingVertical: 6,
  },
  ccToggleText: { ...typography.caption, fontWeight: '500', color: c.textSecondary },
  subjectInput: {
    flex: 1,
    ...typography.body,
    color: c.text,
    paddingVertical: 10,
  },
  encryptionNotice: {
    ...typography.caption,
    color: c.textSecondary,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.xs,
    borderBottomWidth: 1,
    borderBottomColor: c.borderLight,
  },
  plainEditor: {
    ...typography.body,
    color: c.text,
    minHeight: 220,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.md,
    lineHeight: 22,
  },

  attachmentList: {
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.sm,
    gap: spacing.xs,
    borderBottomWidth: 1,
    borderBottomColor: c.borderLight,
  },
  attachmentChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    paddingHorizontal: spacing.sm,
    paddingVertical: spacing.xs,
    borderRadius: radius.sm,
    backgroundColor: c.surfaceActive,
  },
  attachmentMeta: { flex: 1, minWidth: 0 },
  attachmentName: { ...typography.bodyMedium, color: c.text },
  attachmentSize: { ...typography.caption, color: c.textMuted },
  attachmentRemove: { padding: 4 },
  progressTrack: { height: 3, borderRadius: 2, backgroundColor: c.borderLight, marginTop: 4, overflow: 'hidden' },
  progressFill: { height: 3, backgroundColor: c.primary },

  toolsBar: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs,
    borderBottomWidth: 1,
    borderBottomColor: c.borderLight,
    backgroundColor: c.background,
  },
  formatBar: {
    borderBottomWidth: 1,
    borderBottomColor: c.borderLight,
    backgroundColor: c.surface,
    flexGrow: 0,
  },
  formatActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs,
  },
  formatBtn: {
    width: componentSizes.buttonMd,
    height: componentSizes.buttonMd,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: radius.sm,
  },
  formatBtnActive: {
    backgroundColor: c.primaryBg,
  },
  formatBtnDisabled: { opacity: 0.4 },
  formatSep: {
    width: 1,
    height: 20,
    backgroundColor: c.borderLight,
    marginHorizontal: 2,
  },

  modalBackdrop: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.5)',
    justifyContent: 'center',
    alignItems: 'center',
    padding: spacing.lg,
  },
  modalCard: {
    width: '100%',
    maxWidth: 420,
    backgroundColor: c.background,
    borderRadius: radius.md,
    borderWidth: 1,
    borderColor: c.border,
    padding: spacing.lg,
    gap: spacing.md,
  },
  modalTitle: { ...typography.h3, color: c.text },
  modalLabel: { ...typography.caption, color: c.textSecondary },
  modalInput: {
    ...typography.body,
    color: c.text,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    borderRadius: radius.sm,
    borderWidth: 1,
    borderColor: c.borderLight,
    backgroundColor: c.surface,
  },
  modalActions: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
    gap: spacing.sm,
  },
  modalCancel: {
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    borderRadius: radius.sm,
  },
  modalCancelText: { ...typography.bodyMedium, color: c.textSecondary },
  modalConfirm: {
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    borderRadius: radius.sm,
    backgroundColor: c.primary,
  },
  modalConfirmText: { ...typography.bodyMedium, color: c.primaryForeground },
  switchRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  altPreview: { width: '100%', height: 96, borderRadius: radius.sm },
  switchLabel: { ...typography.body, color: c.text },
  tagRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 6 },
  tagChip: {
    paddingHorizontal: spacing.sm,
    paddingVertical: 4,
    borderRadius: radius.full,
    backgroundColor: c.surfaceActive,
  },
  tagChipText: { ...typography.caption, color: c.text },
  swatchRow: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm, paddingVertical: spacing.sm },
  swatch: { width: 36, height: 36, borderRadius: 18, borderWidth: 1, borderColor: c.border },
  scheduleCard: {
    width: '100%',
    maxWidth: 420,
    backgroundColor: c.background,
    borderRadius: radius.md,
    borderWidth: 1,
    borderColor: c.border,
    padding: spacing.lg,
    gap: spacing.xs,
  },
  scheduleWarning: {
    ...typography.caption,
    color: c.error,
    marginBottom: spacing.xs,
  },
  scheduleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    paddingVertical: spacing.sm + 2,
    minHeight: 44,
  },
  scheduleRowLabel: { ...typography.body, color: c.text, flex: 1 },
  scheduleRowTime: { ...typography.caption, color: c.textMuted },
  scheduleCancel: {
    alignItems: 'center',
    paddingVertical: spacing.sm,
    marginTop: spacing.xs,
  },
  });
}
