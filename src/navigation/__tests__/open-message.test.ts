import { describe, it, expect, vi, beforeEach } from 'vitest';
import { CommonActions, StackRouter } from '@react-navigation/routers';

vi.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) }));

import {
  mailCanSplitWindow, mailSplitFit, openMessage, opensInMailPane, paneFitToRemember, returnsToPane,
  type MailSplitFit, type MessageOpening, type PaneReturn,
} from '../open-message';
import { usePendingMailMessage } from '../pending-mail-message';
import { layoutFor, recordMailContentWidth, useMailContentWidth } from '../../lib/use-layout';

const IPAD: MessageOpening = {
  windowSplit: true,
  readingPane: 'auto',
  settingsHydrated: true,
  stack: ['MainTabs'],
  appAccountId: 'acct-1',
};
const MESSAGE = { emailId: 'M1', threadId: 'T1', emailIds: ['M1'], subject: 'Backup failed' };

function nav() {
  return { navigate: vi.fn(), getRootState: vi.fn() } as unknown as Parameters<typeof openMessage>[0] & { navigate: ReturnType<typeof vi.fn> };
}

beforeEach(() => {
  usePendingMailMessage.setState({ pending: null });
});

describe('opensInMailPane', () => {
  it('opens a tapped message beside the inbox on a wide iPad window', () => {
    expect(opensInMailPane(IPAD)).toBe(true);
  });

  it('pulls the message out from under another tab or a viewer opened elsewhere', () => {
    expect(opensInMailPane({ ...IPAD, stack: ['MainTabs', 'ContactDetail', 'EmailThread'] })).toBe(true);
    expect(opensInMailPane({ ...IPAD, stack: ['MainTabs', 'Scheduled'] })).toBe(true);
  });

  it('keeps a phone or a narrow window on the full-screen viewer', () => {
    expect(opensInMailPane({ ...IPAD, windowSplit: false })).toBe(false);
  });

  it('keeps the full-screen viewer for someone who turned the reading pane off', () => {
    expect(opensInMailPane({ ...IPAD, readingPane: 'off' })).toBe(false);
  });

  it('lets the Mail tab decide while the reading pane setting is still being read', () => {
    expect(opensInMailPane({ ...IPAD, readingPane: 'off', settingsHydrated: false })).toBe(true);
  });

  it('never throws away a draft, a contact being edited or a sign-in under way', () => {
    for (const screen of ['Compose', 'ContactForm', 'AddAccount']) {
      expect(opensInMailPane({ ...IPAD, stack: ['MainTabs', screen] })).toBe(false);
    }
  });
});

describe('mailCanSplitWindow', () => {
  it('requires enough width beside the tab rail for both list and reading pane', () => {
    expect(mailCanSplitWindow(700, 900)).toBe(false);
    expect(mailCanSplitWindow(740, 900, 614)).toBe(false);
    expect(mailCanSplitWindow(740, 900, 640)).toBe(true);
    expect(mailCanSplitWindow(768, 1024)).toBe(true);
    expect(mailCanSplitWindow(1024, 768)).toBe(true);
    expect(mailCanSplitWindow(390, 844)).toBe(false);
  });
});

describe('mailSplitFit', () => {
  it('trusts a measured Mail width either way', () => {
    expect(mailSplitFit(740, 900, 640)).toBe('fits');
    expect(mailSplitFit(740, 900, 614)).toBe('no');
  });

  it('is unsure of an unmeasured window only a wider tab rail would keep on one pane', () => {
    expect(mailSplitFit(740, 900, null)).toBe('maybe');
    expect(mailSplitFit(1024, 768, null)).toBe('fits');
    expect(mailSplitFit(700, 900, null)).toBe('no');
  });
});

describe('mailSplitFit once the Mail tab has measured its room', () => {
  beforeEach(() => useMailContentWidth.setState({ measured: null }));

  it('turns an unsure fit into a sure one and tells the open reader', () => {
    const split = layoutFor(740, 900).isSplit;
    const heard = vi.fn();
    const stop = useMailContentWidth.subscribe(heard);
    expect(mailSplitFit(740, 900)).toBe('maybe');
    recordMailContentWidth({ window: 740, split, width: 640 });
    expect(heard).toHaveBeenCalled();
    expect(mailSplitFit(740, 900)).toBe('fits');
    stop();
  });

  it('ignores a measurement of another window size', () => {
    recordMailContentWidth({ window: 1024, split: true, width: 900 });
    expect(mailSplitFit(740, 900)).toBe('maybe');
  });

  it('tells nobody when the room measures the same again', () => {
    recordMailContentWidth({ window: 740, split: true, width: 640 });
    const heard = vi.fn();
    const stop = useMailContentWidth.subscribe(heard);
    recordMailContentWidth({ window: 740, split: true, width: 640 });
    expect(heard).not.toHaveBeenCalled();
    stop();
  });
});

describe('opensInMailPane while the window is not measured', () => {
  it('still opens beside the list on a cold start, where nothing is popped', () => {
    expect(opensInMailPane({ ...IPAD, windowSplitSure: false, stack: ['MainTabs'] })).toBe(true);
  });

  it('keeps the screen underneath and opens on top rather than pop it for a pane that may not fit', () => {
    expect(opensInMailPane({ ...IPAD, windowSplitSure: false, stack: ['MainTabs', 'ContactDetail'] })).toBe(false);
  });
});

describe('returnsToPane', () => {
  const GROWN: PaneReturn = {
    fromPane: true,
    before: 'no',
    now: 'fits',
    readingPane: 'auto',
    stack: ['MainTabs', 'EmailThread'],
    focused: true,
    sameAccount: true,
  };

  it('puts a message back beside the list once the window grows wide again', () => {
    expect(returnsToPane(GROWN)).toBe(true);
    expect(returnsToPane({ ...GROWN, before: 'maybe' })).toBe(true);
  });

  it('leaves a viewer that never came from the pane where it is', () => {
    expect(returnsToPane({ ...GROWN, fromPane: false })).toBe(false);
  });

  it('waits until the window really crosses into room for both', () => {
    expect(returnsToPane({ ...GROWN, now: 'maybe' })).toBe(false);
    expect(returnsToPane({ ...GROWN, before: 'fits' })).toBe(false);
  });

  it('keeps the full-screen viewer for someone who turned the reading pane off', () => {
    expect(returnsToPane({ ...GROWN, readingPane: 'off' })).toBe(false);
  });

  it('puts the message back once a draft written over it closes, if the window grew meanwhile', () => {
    let remembered: MailSplitFit = 'no';
    const composing = { ...GROWN, before: remembered, focused: false };
    expect(returnsToPane(composing)).toBe(false);
    remembered = paneFitToRemember({ last: remembered, now: 'fits', focused: false });
    expect(remembered).toBe('no');
    expect(returnsToPane({ ...GROWN, before: remembered, focused: true })).toBe(true);
  });

  it('remembers the window while the reader is on show', () => {
    expect(paneFitToRemember({ last: 'no', now: 'fits', focused: true })).toBe('fits');
  });

  it('never hands a message to another login signed in while the reader was open', () => {
    expect(returnsToPane({ ...GROWN, sameAccount: false })).toBe(false);
  });

  it('acts when the reader sits on a Mail tab further up the stack', () => {
    expect(returnsToPane({ ...GROWN, stack: ['MainTabs', 'Scheduled', 'MainTabs', 'EmailThread'] })).toBe(true);
  });

  it('only acts while the viewer sits right on the Mail tab', () => {
    expect(returnsToPane({ ...GROWN, stack: ['MainTabs', 'EmailThread', 'Compose'] })).toBe(false);
    expect(returnsToPane({ ...GROWN, stack: ['MainTabs', 'ContactDetail', 'EmailThread'] })).toBe(false);
  });
});

describe('openMessage', () => {
  it('parks the message for its account and pops to the existing MainTabs on a wide window', () => {
    const navigation = nav();
    openMessage(navigation, MESSAGE, { ...IPAD, stack: ['MainTabs', 'ContactDetail', 'EmailThread'] });
    expect(usePendingMailMessage.getState().pending).toEqual({ message: MESSAGE, appAccountId: 'acct-1' });
    expect(navigation.navigate).toHaveBeenCalledWith('MainTabs', { screen: 'Mail' }, { pop: true });

    const router = StackRouter({ initialRouteName: 'MainTabs' });
    const options = {
      routeNames: ['MainTabs', 'ContactDetail', 'EmailThread'],
      routeParamList: {},
      routeGetIdList: {},
    };
    const [name, params, navOptions] = navigation.navigate.mock.calls[0] as [string, object, { pop: boolean }];
    const action = CommonActions.navigate(name, params, navOptions);

    const overPushed = {
      stale: false as const,
      type: 'stack' as const,
      key: 'stack-1',
      index: 2,
      routeNames: options.routeNames,
      routes: [
        { key: 'MainTabs-existing', name: 'MainTabs' },
        { key: 'ContactDetail-1', name: 'ContactDetail' },
        { key: 'EmailThread-1', name: 'EmailThread' },
      ],
      preloadedRoutes: [],
    };
    const popped = router.getStateForAction(overPushed, action, options);
    expect(popped?.index).toBe(0);
    expect(popped?.routes).toEqual([{ key: 'MainTabs-existing', name: 'MainTabs', path: undefined, params: { screen: 'Mail' } }]);

    const onTabs = {
      ...overPushed,
      index: 0,
      routes: [{ key: 'MainTabs-existing', name: 'MainTabs' }],
    };
    const reused = router.getStateForAction(onTabs, action, options);
    expect(reused?.index).toBe(0);
    expect(reused?.routes).toEqual([{ key: 'MainTabs-existing', name: 'MainTabs', path: undefined, params: { screen: 'Mail' } }]);
  });

  it('pushes the viewer as before on a phone', () => {
    const navigation = nav();
    openMessage(navigation, MESSAGE, { ...IPAD, windowSplit: false });
    expect(usePendingMailMessage.getState().pending).toBeNull();
    expect(navigation.navigate).toHaveBeenCalledWith('EmailThread', MESSAGE);
  });

  it('opens the viewer over the composer instead of closing it', () => {
    const navigation = nav();
    openMessage(navigation, { ...MESSAGE, action: 'reply' }, { ...IPAD, stack: ['MainTabs', 'Compose'] });
    expect(usePendingMailMessage.getState().pending).toBeNull();
    expect(navigation.navigate).toHaveBeenCalledWith('EmailThread', { ...MESSAGE, action: 'reply' });
  });
});

describe('usePendingMailMessage', () => {
  it('hands the parked message over once for its account', () => {
    usePendingMailMessage.getState().set(MESSAGE, 'acct-1');
    expect(usePendingMailMessage.getState().consume('acct-1')).toEqual(MESSAGE);
    expect(usePendingMailMessage.getState().consume('acct-1')).toBeNull();
  });

  it('drops a parked message when another account is active', () => {
    usePendingMailMessage.getState().set(MESSAGE, 'acct-b');
    expect(usePendingMailMessage.getState().consume('acct-a')).toBeNull();
    expect(usePendingMailMessage.getState().pending).toBeNull();
  });
});
