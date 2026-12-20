/** Resolve the cold-start tab preference (#215) against visibility and server capabilities. */
export const START_TABS = ['mail', 'calendar', 'contacts', 'tasks'] as const;
export type StartTab = (typeof START_TABS)[number];

export interface StartTabAvailability {
  calendarVisible: boolean;
  contactsVisible: boolean;
  hasCalendar: boolean;
  hasContacts: boolean;
  enableCalendarTasks: boolean;
}

export interface ResolvedStartTab {
  tab: 'Mail' | 'Calendar' | 'Contacts';
  openTasks: boolean;
}

export function resolveStartTab(openAtStart: StartTab, availability: StartTabAvailability): ResolvedStartTab {
  if (openAtStart === 'calendar' && availability.calendarVisible && availability.hasCalendar) {
    return { tab: 'Calendar', openTasks: false };
  }
  if (openAtStart === 'contacts' && availability.contactsVisible && availability.hasContacts) {
    return { tab: 'Contacts', openTasks: false };
  }
  if (openAtStart === 'tasks' && availability.calendarVisible && availability.hasCalendar && availability.enableCalendarTasks) {
    return { tab: 'Calendar', openTasks: true };
  }
  return { tab: 'Mail', openTasks: false };
}
