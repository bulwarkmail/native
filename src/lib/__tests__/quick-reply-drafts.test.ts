import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { renderHook, unmountAllHooks } from '../../components/email/structured-mail/__tests__/render-native';
import { useAccountStore } from '../../stores/account-store';
import { forgetQuickReplies, forgetQuickRepliesOf, keepQuickReply, quickReplyKey, readQuickReply, useQuickReplyDraft } from '../quick-reply-drafts';

beforeEach(() => forgetQuickReplies());
afterEach(() => unmountAllHooks());

describe('quick reply text', () => {
  const key = quickReplyKey('login-a', undefined, 'M1');

  it('is still there when the window is resized and another reader shows the message', () => {
    keepQuickReply(key, 'Thanks, will do');
    expect(readQuickReply(quickReplyKey('login-a', undefined, 'M1'))).toBe('Thanks, will do');
  });

  it('never shows up under another login or another JMAP account with the same message id', () => {
    keepQuickReply(key, 'Thanks, will do');
    expect(readQuickReply(quickReplyKey('login-b', undefined, 'M1'))).toBe('');
    expect(readQuickReply(quickReplyKey('login-a', 'team', 'M1'))).toBe('');
  });

  it('is gone once cleared or sent', () => {
    keepQuickReply(key, 'Thanks, will do');
    keepQuickReply(key, '');
    expect(readQuickReply(key)).toBe('');
  });

  it('is gone once its login is removed from the device', () => {
    useAccountStore.setState({ accounts: [{ id: 'login-a' }, { id: 'login-b' }] as never });
    keepQuickReply(key, 'Thanks, will do');
    keepQuickReply(quickReplyKey('login-b', undefined, 'M2'), 'Sure');
    useAccountStore.setState({ accounts: [{ id: 'login-b' }] as never });
    expect(readQuickReply(key)).toBe('');
    expect(readQuickReply(quickReplyKey('login-b', undefined, 'M2'))).toBe('Sure');
  });
});

describe('quick reply text of logins whose name holds a separator', () => {
  it('goes with its own login only, whatever the username looks like', () => {
    useAccountStore.setState({ accounts: [{ id: '|ada@example.org' }, { id: 'ada@example.org' }] as never });
    keepQuickReply(quickReplyKey('|ada@example.org', undefined, 'M1'), 'Pipe first');
    keepQuickReply(quickReplyKey('ada@example.org', undefined, 'M1'), 'Plain');
    forgetQuickRepliesOf('|ada@example.org');
    expect(readQuickReply(quickReplyKey('|ada@example.org', undefined, 'M1'))).toBe('');
    expect(readQuickReply(quickReplyKey('ada@example.org', undefined, 'M1'))).toBe('Plain');
  });

  it('survives an update of its account details', () => {
    useAccountStore.setState({ accounts: [{ id: 'auth0|ada' }] as never });
    keepQuickReply(quickReplyKey('auth0|ada', undefined, 'M1'), 'Still here');
    useAccountStore.setState({ accounts: [{ id: 'auth0|ada', displayName: 'Ada' }] as never });
    expect(readQuickReply(quickReplyKey('auth0|ada', undefined, 'M1'))).toBe('Still here');
  });

  it('never mixes a login with a JMAP account that looks like part of it', () => {
    keepQuickReply(quickReplyKey('a|b', undefined, 'M1'), 'One');
    expect(readQuickReply(quickReplyKey('a', 'b', 'M1'))).toBe('');
  });
});

describe('useQuickReplyDraft while the reader is replaced mid-send', () => {
  const key = quickReplyKey('login-a', undefined, 'M1');

  it('shows the send under way in the new reader and sends only once', async () => {
    const first = renderHook(() => useQuickReplyDraft(key));
    first.current.setText('On my way');
    let finish!: () => void;
    let sends = 0;
    const sending = first.current.run(async () => {
      first.current.markSending();
      sends++;
      await new Promise<void>((resolve) => { finish = resolve; });
      first.current.setText('');
    });
    first.unmount();

    const second = renderHook(() => useQuickReplyDraft(key));
    expect(second.current.text).toBe('On my way');
    expect(second.current.busy).toBe('sending');
    await second.current.run(async () => { sends++; });
    expect(sends).toBe(1);

    finish();
    await sending;
    expect(second.current.text).toBe('');
    expect(second.current.busy).toBeNull();
  });

  it('does not hand the text to the full composer while it is being sent', async () => {
    const first = renderHook(() => useQuickReplyDraft(key));
    first.current.setText('On my way');
    let finish!: () => void;
    const sending = first.current.run(async () => {
      first.current.markSending();
      await new Promise<void>((resolve) => { finish = resolve; });
      first.current.setText('');
    });
    first.unmount();

    const second = renderHook(() => useQuickReplyDraft(key));
    const composer: string[] = [];
    expect(second.current.transfer((text) => composer.push(text))).toBe(false);
    expect(composer).toEqual([]);

    finish();
    await sending;
    second.current.setText('Another note');
    expect(second.current.transfer((text) => composer.push(text))).toBe(true);
    expect(composer).toEqual(['Another note']);
    expect(second.current.text).toBe('Another note');
  });

  it('keeps the text for another try when the send failed', async () => {
    const box = renderHook(() => useQuickReplyDraft(key));
    box.current.setText('On my way');
    await box.current.run(async () => {
      box.current.markSending();
      throw new Error('offline');
    }).catch(() => undefined);
    expect(box.current.text).toBe('On my way');
    expect(box.current.busy).toBeNull();
  });
});
