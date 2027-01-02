import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { resolveMailListViewState, type MailListViewStateInput } from '../mail-list-empty-state';

const base: MailListViewStateInput = {
  refusedAccountId: null,
  emailHydrated: true,
  hasRestoredSession: true,
  authLoading: false,
  loading: false,
  error: null,
  networkOnline: true,
  mailboxCount: 0,
  emailCount: 0,
};

describe('resolveMailListViewState (#228)', () => {
  it('shows loading while email cache or session restore is still running', () => {
    expect(resolveMailListViewState({ ...base, emailHydrated: false })).toBe('loading');
    expect(resolveMailListViewState({ ...base, hasRestoredSession: false })).toBe('loading');
    expect(resolveMailListViewState({ ...base, authLoading: true })).toBe('loading');
    expect(resolveMailListViewState({ ...base, loading: true })).toBe('loading');
  });

  it('shows offline_empty instead of no_mailboxes when offline after restore', () => {
    expect(resolveMailListViewState({ ...base, networkOnline: false })).toBe('offline_empty');
  });

  it('shows error over offline_empty when a fetch error exists', () => {
    expect(resolveMailListViewState({ ...base, networkOnline: false, error: 'boom' })).toBe('error');
  });

  it('shows no_mailboxes only when hydrated, restored, online, and empty', () => {
    expect(resolveMailListViewState(base)).toBe('no_mailboxes');
  });

  it('shows cached list immediately during cold-start hydration or offline', () => {
    expect(resolveMailListViewState({
      ...base,
      emailHydrated: false,
      hasRestoredSession: false,
      networkOnline: false,
      mailboxCount: 4,
      emailCount: 12,
    })).toBe('list');
  });

  it('prioritizes refused account and keeps folder empty/loading/error rules', () => {
    expect(resolveMailListViewState({ ...base, refusedAccountId: 'acc1', mailboxCount: 4, emailCount: 12 })).toBe('refused');
    expect(resolveMailListViewState({ ...base, mailboxCount: 3, loading: true })).toBe('loading');
    expect(resolveMailListViewState({ ...base, mailboxCount: 3, error: 'fail' })).toBe('error');
    expect(resolveMailListViewState({ ...base, mailboxCount: 3 })).toBe('empty_folder');
  });

  it('uses personal folders when no folder is selected and excludes shared inbox from the mail tab badge', () => {
    const listSrc = readFileSync(resolve(__dirname, '../../screens/EmailListScreen.tsx'), 'utf8');
    const appSrc = readFileSync(resolve(__dirname, '../../../App.tsx'), 'utf8');

    expect(listSrc).toContain('const ownCount = ownMailboxes(mailboxes).length;');
    expect(listSrc).toContain('mailboxCount: currentMailboxId ? mailboxes.length : ownCount,');
    expect(listSrc).toContain('currentMailboxId ? refreshEmails() : fetchMailboxes()');
    expect(appSrc).toMatch(/!mailbox\.isShared\s*&&\s*mailbox\.role === 'inbox'/);
  });
});
