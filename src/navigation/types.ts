import type { Attachment, EmailAddress } from '../api/types';
import type { MessagePriority } from '../lib/message-priority';

/** The message a reply / forward / draft edit starts from. */
export interface ComposeReplyContext {
  from: EmailAddress;
  to?: EmailAddress[];
  cc?: EmailAddress[];
  bcc?: EmailAddress[];
  /** Original `Reply-To` header - wins over `from` for a reply (RFC 5322). */
  replyToAddresses?: EmailAddress[];
  subject: string;
  /** Plain-text body used for the quote when no HTML body exists. */
  body?: string;
  /** Sanitised HTML body for a layout-preserving quote. */
  htmlBody?: string;
  receivedAt?: string;
  sentAt?: string;
  /**
   * RFC 5322 threading, bare msg-ids. `messageId` is the original's
   * Message-ID; the composer derives In-Reply-To/References from it and the
   * original's `references`. (The JMAP object id is never a valid msg-id.)
   */
  messageId?: string[] | null;
  references?: string[] | null;
  /** @deprecated legacy string form; prefer `messageId`/`references`. */
  inReplyTo?: string;
  /** Original attachments to carry along on a forward (blob refs). */
  attachments?: Attachment[];
  /** Where the original was delivered (Delivered-To and the like), for the reply's From. */
  deliveredTo?: string[];
  /** The original's keywords: a reply or forward starts with its tags. */
  keywords?: Record<string, boolean>;
  /** The original's classification label headers (lib/outgoing/classification labelSourceHeaders). */
  labelHeaders?: Array<{ name: string; value: string }>;
  /** JMAP id of the original message, for `$answered` / `$forwarded`. */
  originalEmailId?: string;
  /** Owning JMAP account when the original lives in a shared/group account. */
  jmapAccountId?: string;
}

/** An existing server draft being re-opened for editing. */
export interface ComposeDraftContext {
  /** Never autosave over a draft whose body did not load in full. */
  incomplete?: boolean;
  id: string;
  jmapAccountId?: string;
  from?: EmailAddress[];
  to?: EmailAddress[];
  cc?: EmailAddress[];
  bcc?: EmailAddress[];
  subject?: string;
  htmlBody?: string;
  textBody?: string;
  attachments?: Attachment[];
  messageId?: string[] | null;
  inReplyTo?: string[] | null;
  references?: string[] | null;
  /** Read back from the draft's X-Priority / Importance headers (webmail #970). */
  priority?: MessagePriority;
  /** The draft's keywords: it keeps its tags. */
  keywords?: Record<string, boolean>;
  /** The draft's classification label headers (X-Bulwark-Label, SIO-Label). */
  labelHeaders?: Array<{ name: string; value: string }>;
  /** Whether a plain-text draft ends with the composer's own signature (`X-Bulwark-Signature`). */
  signatureAtEnd?: boolean;
  /**
   * An encrypted draft (lib/crypto/sealed-draft), or an encrypted message
   * whose send was undone or cancelled: decrypted before the composer opens
   * (screens/ComposeRoute).
   */
  encrypted?: { kind: 'draft' | 'message'; mode: 'pgp' | 'smime'; blobId?: string };
  /** What an encrypted draft was, once decrypted: its files are uploads of the login's own account. */
  secured?: { mode: 'pgp' | 'smime'; encrypt: boolean; sign: boolean };
}

export type RootStackParamList = {
  MainTabs: undefined;
  EmailThread: {
    emailId: string;
    threadId: string;
    subject?: string;
    /**
     * JMAP account the message lives in; unset for the user's own mail. The
     * opener names it: the viewer never derives it from the open folder,
     * whose account may hold another message under the same id.
     */
    jmapAccountId?: string;
    /**
     * Ids to page over when the message was opened from a list other than
     * the active folder (unified inbox, contact activity). When absent the
     * viewer pages over the store's current folder.
     */
    emailIds?: string[];
    /** Open the composer on a reply once the message has loaded (widget Reply). */
    action?: 'reply';
    fromPane?: boolean;
  };
  EmailSource: { emailId: string; blobId: string; subject?: string; jmapAccountId?: string };
  Compose:
    | {
        mode?: 'reply' | 'replyAll' | 'forward';
        replyTo?: ComposeReplyContext;
        draft?: ComposeDraftContext;
        prefillTo?: EmailAddress[];
        prefillCc?: EmailAddress[];
        prefillBcc?: EmailAddress[];
        prefillSubject?: string;
        prefillBody?: string;
        /** Files shared into the app (content:// or file:// URIs). */
        prefillAttachments?: Array<{ uri: string; name: string; type: string; size?: number }>;
      }
    | undefined;
  ContactDetail: { contactId: string };
  ContactForm: {
    contactId?: string;
    addressBookId?: string;
    asGroup?: boolean;
    /** "Add to contacts" and `/contacts/new?email=&name=` links; either may be missing. */
    prefill?: { email?: string; name?: string };
    /** Pre-selected member ids when creating a group. */
    memberIds?: string[];
  };
  GroupDetail: { groupId: string };
  AddAccount: undefined;
  Scheduled: undefined;
};

export type MainTabsParamList = {
  Mail: undefined;
  Calendar: undefined;
  Contacts: undefined;
  Files: undefined;
  Settings: undefined;
};
