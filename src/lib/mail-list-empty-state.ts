export type MailListViewState =
  | 'refused'
  | 'loading'
  | 'error'
  | 'offline_empty'
  | 'no_mailboxes'
  | 'empty_folder'
  | 'list';

export interface MailListViewStateInput {
  refusedAccountId: string | null;
  emailHydrated: boolean;
  hasRestoredSession: boolean;
  authLoading: boolean;
  loading: boolean;
  error: string | null;
  networkOnline: boolean;
  mailboxCount: number;
  emailCount: number;
}

/**
 * Decide what the Mail list area renders. Keeps a calm loading state while
 * persisted caches and session restore are still running, and distinguishes an
 * offline cold start from a server account with no mail capability.
 */
export function resolveMailListViewState(input: MailListViewStateInput): MailListViewState {
  if (input.refusedAccountId) return 'refused';
  if (input.emailCount === 0 && input.mailboxCount === 0) {
    if (!input.emailHydrated || !input.hasRestoredSession || input.authLoading || input.loading) {
      return 'loading';
    }
    if (input.error) return 'error';
    if (!input.networkOnline) return 'offline_empty';
    return 'no_mailboxes';
  }
  if (input.loading && input.emailCount === 0) return 'loading';
  if (input.error && input.emailCount === 0) return 'error';
  if (input.emailCount === 0) return 'empty_folder';
  return 'list';
}
