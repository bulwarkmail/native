import { isSettingSetByPolicy, useSettingsStore } from '../stores/settings-store';
import { usePolicyStore } from '../stores/policy-store';

const KEY = 'returnToListAfterAction';

export function effectiveReturnToList(
  settings: { returnToListAfterAction: boolean; explicitSettings: readonly string[] },
  besideReader: boolean,
  policySet: boolean,
): boolean {
  if (policySet || settings.explicitSettings.includes(KEY)) return settings.returnToListAfterAction;
  return besideReader ? false : settings.returnToListAfterAction;
}

export function returnToListAfterAction(besideReader: boolean): boolean {
  return effectiveReturnToList(useSettingsStore.getState(), besideReader, isSettingSetByPolicy(KEY));
}

export type ReturnToListChoice = 'automatic' | 'list' | 'next';

export function returnToListChoice(
  settings: { returnToListAfterAction: boolean; explicitSettings: readonly string[] },
  policySet: boolean,
): ReturnToListChoice {
  if (!policySet && !settings.explicitSettings.includes(KEY)) return 'automatic';
  return settings.returnToListAfterAction ? 'list' : 'next';
}

export function returnToListChoices(policySet: boolean): ReturnToListChoice[] {
  return policySet ? ['list', 'next'] : ['automatic', 'list', 'next'];
}

export function chooseReturnToList(choice: ReturnToListChoice): void {
  const store = useSettingsStore.getState();
  if (choice === 'automatic') store.resetSettings([KEY]);
  else store.updateSetting(KEY, choice === 'list');
}

export function useReturnToListChoice(): { choice: ReturnToListChoice; choices: ReturnToListChoice[] } {
  const value = useSettingsStore((s) => s.returnToListAfterAction);
  const explicitSettings = useSettingsStore((s) => s.explicitSettings);
  usePolicyStore((s) => s.rules);
  const policySet = isSettingSetByPolicy(KEY);
  return {
    choice: returnToListChoice({ returnToListAfterAction: value, explicitSettings }, policySet),
    choices: returnToListChoices(policySet),
  };
}

export function pageAfterRemoval<T extends { id: string }>(pages: readonly T[], removedId: string, alsoRemoved: readonly string[] = []): T | null {
  const index = pages.findIndex((page) => page.id === removedId);
  if (index < 0) return null;
  const gone = new Set([removedId, ...alsoRemoved]);
  const stays = (page: T) => !gone.has(page.id);
  return pages.slice(index + 1).find(stays) ?? pages.slice(0, index).reverse().find(stays) ?? null;
}
