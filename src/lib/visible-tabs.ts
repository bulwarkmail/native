/** Combine organisation feature policy with per-device tab visibility toggles (#184). */
export interface TabFlags {
  calendar: boolean;
  contacts: boolean;
  files: boolean;
}

export function resolveVisibleTabs(input: { policy: TabFlags; prefs: TabFlags }): TabFlags {
  return {
    calendar: input.policy.calendar && input.prefs.calendar,
    contacts: input.policy.contacts && input.prefs.contacts,
    files: input.policy.files && input.prefs.files,
  };
}
