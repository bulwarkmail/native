import { vacationStatus } from './vacation-status';

/**
 * Whether the mail drawer says out of office is on: the signed-in user's own
 * reply (the store can hold a shared account's, loaded in Settings), actively
 * within its configured date window, on a server that has it (#2219).
 */
export function vacationBannerShown(state: {
  isEnabled: boolean;
  isSupported: boolean;
  hasLoaded: boolean;
  accountId: string | null;
  fromDate?: string | null;
  toDate?: string | null;
}, now: Date = new Date()): boolean {
  if (!(state.hasLoaded && state.isSupported && state.isEnabled && state.accountId === null)) return false;
  const from = state.fromDate ? new Date(state.fromDate) : null;
  const until = state.toDate ? new Date(state.toDate) : null;
  return vacationStatus(
    state.isEnabled,
    from && !isNaN(from.getTime()) ? from : null,
    until && !isNaN(until.getTime()) ? until : null,
    now,
  ) === 'active';
}
