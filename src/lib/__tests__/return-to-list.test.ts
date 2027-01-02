import { beforeEach, describe, expect, it } from 'vitest';
import AsyncStorage from '@react-native-async-storage/async-storage';
import {
  chooseReturnToList,
  effectiveReturnToList,
  pageAfterRemoval,
  returnToListAfterAction,
  returnToListChoice,
  returnToListChoices,
} from '../return-to-list';
import {
  DEFAULT_PERSISTED,
  SYNCED_SETTING_KEYS,
  isPolicySettingKey,
  isSettingSetByPolicy,
  resetPolicyRulesForTests,
  setSettingsUserChangeListener,
  useSettingsStore,
  type SettingsUserChange,
} from '../../stores/settings-store';
import type { SettingsRules } from '../../lib/org-policy';

const rules = (r: Partial<SettingsRules>): SettingsRules => ({ defaults: {}, locks: {}, restrictions: {}, blocked: {}, hidden: [], ...r });

beforeEach(async () => {
  resetPolicyRulesForTests();
  await AsyncStorage.clear();
  useSettingsStore.getState().resetToDefaults();
  useSettingsStore.setState({ hydrated: true });
});

describe('Return to list after delete, archive, move or mark unread', () => {
  it('goes back to the list on a phone and opens the next message beside the list, until it is set', () => {
    expect(returnToListAfterAction(false)).toBe(true);
    expect(returnToListAfterAction(true)).toBe(false);
  });

  it('opens the next message on a phone once it is turned off', () => {
    useSettingsStore.getState().updateSetting('returnToListAfterAction', false);
    expect(returnToListAfterAction(false)).toBe(false);
    expect(returnToListAfterAction(true)).toBe(false);
  });

  it('goes back to the list beside the reading pane once it is turned on', () => {
    useSettingsStore.getState().updateSetting('returnToListAfterAction', false);
    useSettingsStore.getState().updateSetting('returnToListAfterAction', true);
    expect(returnToListAfterAction(true)).toBe(true);
    expect(returnToListAfterAction(false)).toBe(true);
  });

  it('follows the organisation policy whatever the layout', () => {
    useSettingsStore.getState().applyPolicyRules(rules({ defaults: { returnToListAfterAction: true } }));
    expect(returnToListAfterAction(true)).toBe(true);
    useSettingsStore.getState().applyPolicyRules(rules({ locks: { returnToListAfterAction: false } }));
    expect(returnToListAfterAction(false)).toBe(false);
  });

  it('follows the layout only while neither you nor your organisation has picked', () => {
    const untouched = { returnToListAfterAction: true, explicitSettings: [] };
    const chosenOff = { returnToListAfterAction: false, explicitSettings: ['returnToListAfterAction'] };
    const chosenOn = { returnToListAfterAction: true, explicitSettings: ['returnToListAfterAction'] };
    expect(effectiveReturnToList(untouched, false, false)).toBe(true);
    expect(effectiveReturnToList(untouched, true, false)).toBe(false);
    expect(effectiveReturnToList(chosenOff, false, false)).toBe(false);
    expect(effectiveReturnToList(chosenOn, true, false)).toBe(true);
    expect(effectiveReturnToList(untouched, true, true)).toBe(true);
  });

  it('syncs with the webmail under its own name, as a setting a policy can set', () => {
    expect(DEFAULT_PERSISTED.returnToListAfterAction).toBe(true);
    expect(SYNCED_SETTING_KEYS).toContain('returnToListAfterAction');
    expect(isPolicySettingKey('returnToListAfterAction')).toBe(true);
  });
});

describe('Automatic, back to the list or the next message', () => {
  const choice = () => returnToListChoice(useSettingsStore.getState(), false);

  it('shows Automatic until something is picked', () => {
    expect(choice()).toBe('automatic');
    expect(returnToListChoices(false)).toEqual(['automatic', 'list', 'next']);
  });

  it('opens the next message on a phone after Next message is picked', () => {
    chooseReturnToList('next');
    expect(choice()).toBe('next');
    expect(returnToListAfterAction(false)).toBe(false);
    expect(returnToListAfterAction(true)).toBe(false);
  });

  it('goes back to the list beside the reading pane after Back to the list is picked', () => {
    chooseReturnToList('list');
    expect(choice()).toBe('list');
    expect(returnToListAfterAction(true)).toBe(true);
    expect(returnToListAfterAction(false)).toBe(true);
  });

  it('follows the layout again after Automatic is picked', () => {
    chooseReturnToList('next');
    chooseReturnToList('automatic');
    expect(choice()).toBe('automatic');
    expect(returnToListAfterAction(false)).toBe(true);
    expect(returnToListAfterAction(true)).toBe(false);
  });

  it('tells the other devices that the pick was undone', () => {
    const changes: SettingsUserChange[] = [];
    setSettingsUserChangeListener((change) => changes.push(change));
    try {
      chooseReturnToList('next');
      chooseReturnToList('automatic');
    } finally {
      setSettingsUserChangeListener(null);
    }
    expect(changes.at(-1)).toEqual({ keys: ['returnToListAfterAction'], reset: true });
    expect(useSettingsStore.getState().explicitSettings).not.toContain('returnToListAfterAction');
  });

  it('offers no Automatic while the organisation sets it', () => {
    useSettingsStore.getState().applyPolicyRules(rules({ defaults: { returnToListAfterAction: false } }));
    expect(returnToListChoices(true)).toEqual(['list', 'next']);
    expect(returnToListChoice(useSettingsStore.getState(), true)).toBe('next');
  });

  it('offers no Automatic and keeps the pick of the organisation when it is locked', () => {
    useSettingsStore.getState().applyPolicyRules(rules({ locks: { returnToListAfterAction: false } }));
    expect(isSettingSetByPolicy('returnToListAfterAction')).toBe(true);
    chooseReturnToList('automatic');
    expect(useSettingsStore.getState().returnToListAfterAction).toBe(false);
    expect(returnToListChoice(useSettingsStore.getState(), isSettingSetByPolicy('returnToListAfterAction'))).toBe('next');
    expect(returnToListAfterAction(false)).toBe(false);
  });

  it('offers no Automatic while the organisation presets it, and lets you pick the other', () => {
    useSettingsStore.getState().applyPolicyRules(rules({ defaults: { returnToListAfterAction: true } }));
    expect(isSettingSetByPolicy('returnToListAfterAction')).toBe(true);
    chooseReturnToList('next');
    expect(returnToListAfterAction(true)).toBe(false);
    expect(returnToListAfterAction(false)).toBe(false);
  });
});

describe('pageAfterRemoval', () => {
  const pages = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];

  it('opens the message below the one that left', () => {
    expect(pageAfterRemoval(pages, 'b')).toEqual({ id: 'c' });
    expect(pageAfterRemoval(pages, 'a')).toEqual({ id: 'b' });
  });

  it('opens the one above when the last one left', () => {
    expect(pageAfterRemoval(pages, 'c')).toEqual({ id: 'b' });
  });

  it('skips the other messages of a conversation that left with it', () => {
    const thread = [{ id: 'a' }, { id: 'b2' }, { id: 'b1' }, { id: 'c' }];
    expect(pageAfterRemoval(thread, 'b2', ['b1'])).toEqual({ id: 'c' });
    expect(pageAfterRemoval([{ id: 'a' }, { id: 'b1' }, { id: 'b2' }], 'b2', ['b1'])).toEqual({ id: 'a' });
    expect(pageAfterRemoval([{ id: 'b1' }, { id: 'b2' }], 'b2', ['b1'])).toBeNull();
  });

  it('has nothing to open when it was the only one or is not a page', () => {
    expect(pageAfterRemoval([{ id: 'a' }], 'a')).toBeNull();
    expect(pageAfterRemoval(pages, 'x')).toBeNull();
  });
});
