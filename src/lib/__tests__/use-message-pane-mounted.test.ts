import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { renderHook, unmountAllHooks } from '../../components/email/structured-mail/__tests__/render-native';
import { useAuthStore } from '../../stores/auth-store';
import { useMessagePane } from '../use-message-pane';

const MESSAGE = { params: { emailId: 'A1', threadId: 'TA', subject: 'Alpha', emailIds: ['A1', 'A2'] }, rowKey: 'A1', index: 0 };

function mount() {
  const navigation = { navigate: vi.fn() };
  const props = { isSplit: true, turnedOff: false, focused: true };
  const hook = renderHook(() => useMessagePane(navigation as never, props.isSplit, props.turnedOff, props.focused));
  return { navigation, props, hook };
}

beforeEach(() => useAuthStore.setState({ activeAccountId: 'acct-a' }));
afterEach(() => unmountAllHooks());

describe('useMessagePane on a resizing window', () => {
  it('moves the open message to the full-screen reader when the window narrows', () => {
    const { navigation, props, hook } = mount();
    hook.current.show(MESSAGE);
    props.isSplit = false;
    hook.rerender();
    expect(navigation.navigate).toHaveBeenCalledWith('EmailThread', { ...MESSAGE.params, fromPane: true });
    expect(hook.current.open).toBeNull();
  });

  it('hands over the message the pager moved to', () => {
    const { navigation, props, hook } = mount();
    hook.current.show(MESSAGE);
    hook.current.follow({ emailId: 'A2', threadId: 'TA2' });
    props.isSplit = false;
    hook.rerender();
    expect(navigation.navigate).toHaveBeenCalledWith('EmailThread', {
      emailId: 'A2', threadId: 'TA2', emailIds: ['A1', 'A2'], fromPane: true,
    });
  });

  it('waits under a draft and hands over once Mail is on show again, without reopening the composer', () => {
    const { navigation, props, hook } = mount();
    hook.current.show({ ...MESSAGE, params: { ...MESSAGE.params, action: 'reply' } });
    hook.current.settleAction();
    props.focused = false;
    hook.rerender();
    props.isSplit = false;
    hook.rerender();
    expect(navigation.navigate).not.toHaveBeenCalled();
    props.focused = true;
    hook.rerender();
    expect(navigation.navigate).toHaveBeenCalledWith('EmailThread', { ...MESSAGE.params, fromPane: true });
  });

  it('never hands one account\'s message to another after a switch while Mail was hidden', () => {
    const { navigation, props, hook } = mount();
    hook.current.show(MESSAGE);
    props.focused = false;
    hook.rerender();
    useAuthStore.setState({ activeAccountId: 'acct-b' });
    props.isSplit = false;
    hook.rerender();
    props.focused = true;
    hook.rerender();
    expect(navigation.navigate).not.toHaveBeenCalled();
    expect(hook.current.open).toBeNull();
  });

  it('never hands it over when the account, the focus and the width change at once', () => {
    const { navigation, props, hook } = mount();
    hook.current.show(MESSAGE);
    props.focused = false;
    hook.rerender();
    useAuthStore.setState({ activeAccountId: 'acct-b' }, false);
    props.isSplit = false;
    props.focused = true;
    hook.rerender();
    expect(navigation.navigate).not.toHaveBeenCalled();
    expect(hook.current.open).toBeNull();
  });

  it('closes the pane when the account changes while it is on show', () => {
    const { hook } = mount();
    hook.current.show(MESSAGE);
    useAuthStore.setState({ activeAccountId: 'acct-b' });
    expect(hook.current.open).toBeNull();
  });

  it('keeps a message opened before the first account was known', () => {
    useAuthStore.setState({ activeAccountId: null });
    const { hook } = mount();
    hook.current.show(MESSAGE);
    useAuthStore.setState({ activeAccountId: 'acct-a' });
    expect(hook.current.open).toEqual(MESSAGE);
    useAuthStore.setState({ activeAccountId: 'acct-b' });
    expect(hook.current.open).toBeNull();
  });
});
