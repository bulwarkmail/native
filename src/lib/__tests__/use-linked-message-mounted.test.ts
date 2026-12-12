import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { renderHook, unmountAllHooks } from '../../components/email/structured-mail/__tests__/render-native';
import { setPendingMailMessage, usePendingMailMessage } from '../../navigation/pending-mail-message';
import { useAuthStore } from '../../stores/auth-store';
import { useEmailStore } from '../../stores/email-store';
import { useLinkedMessage } from '../use-linked-message';

const MESSAGE = { emailId: 'M1', threadId: 'T1' };

beforeEach(() => {
  useAuthStore.setState({ activeAccountId: 'acct' });
  useEmailStore.setState({ activeAccountId: 'acct' });
  usePendingMailMessage.setState({ pending: null });
});
afterEach(() => unmountAllHooks());

describe('useLinkedMessage with a hidden Mail tab alive under the one on show', () => {
  it('opens a notification\'s message in the Mail tab on show only', () => {
    const hidden = vi.fn();
    const shown = vi.fn();
    renderHook(() => useLinkedMessage(false, hidden));
    renderHook(() => useLinkedMessage(true, shown));
    setPendingMailMessage(MESSAGE, 'acct');
    expect(shown).toHaveBeenCalledWith(MESSAGE);
    expect(hidden).not.toHaveBeenCalled();
    expect(usePendingMailMessage.getState().pending).toBeNull();
  });

  it('keeps the message for the Mail tab that comes on show', () => {
    const props = { focused: false };
    const tab = vi.fn();
    const hook = renderHook(() => useLinkedMessage(props.focused, tab));
    setPendingMailMessage(MESSAGE, 'acct');
    expect(tab).not.toHaveBeenCalled();
    props.focused = true;
    hook.rerender();
    expect(tab).toHaveBeenCalledWith(MESSAGE);
  });
});
