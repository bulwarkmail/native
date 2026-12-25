import { create } from 'zustand';
import {
  getVacationResponse,
  setVacationResponse,
  isVacationSupported,
  type VacationResponse,
} from '../api/vacation';
import { isSieveSupported } from '../api/sieve';
import { jmapClient } from '../api/jmap-client';
import { servedLoginOf } from '../lib/draft-login';
import type { VacationAudience, VacationForward } from '../lib/sieve/types';
import { withVacationPeriod } from '../lib/sieve/vacation-forward';
import { readVacationFilters, syncVacationWithFilters, type VacationFilters } from './filter-store';
import type { ReplyState } from '../lib/vacation-calendar';

/** What the vacation card sets for forwarding; the period comes from the vacation. */
export type VacationForwardSettings = Pick<VacationForward, 'enabled' | 'to' | 'keepCopy'>;

/**
 * The vacation response was saved, but what the filters script carries for
 * it (forwarding, who gets the auto-reply) was not: forwarding may not run
 * or still run, and the auto-reply may go to the wrong senders.
 */
export class VacationFiltersError extends Error {
  /**
   * The auto-reply was turned on and the filters script could not be made
   * to run next to it: Stalwart's vacation script took over, and no filter
   * runs until the card is saved again.
   */
  readonly filtersOff: boolean;

  constructor(cause: unknown, filtersOff = false) {
    super(cause instanceof Error ? cause.message : 'Failed to save the forwarding');
    this.name = 'VacationFiltersError';
    this.filtersOff = filtersOff;
  }
}

export interface VacationState {
  isEnabled: boolean;
  fromDate: string | null;
  toDate: string | null;
  subject: string;
  textBody: string;
  htmlBody: string | null;
  /** Forwarding as stored in the filters script; null when none is set up. */
  forward: VacationForward | null;
  /** The account's filters script can carry forwarding (see readVacationFilters). */
  forwardAvailable: boolean;
  /** Who gets the auto-reply as stored; null when everyone does. */
  audience: VacationAudience | null;
  /** The auto-reply can be narrowed to some senders (see readVacationFilters). */
  audienceAvailable: boolean;
  /** Stored forwarding or recipients do not run until the card is saved (see readVacationFilters). */
  notRunning: boolean;
  /** The most forwards the filter rules let one message collect (see readVacationFilters). */
  otherForwards: number;
  isLoading: boolean;
  isSaving: boolean;
  error: string | null;
  isSupported: boolean;
  hasLoaded: boolean;
  /** Account the responder belongs to: null for the user's own, else a shared/group account. */
  accountId: string | null;

  fetch: (accountId?: string) => Promise<void>;
  /**
   * Saves the out-of-office reply. Throws VacationFiltersError when only the
   * filters script part (forwarding, recipients) could not be saved.
   */
  save: (updates: Partial<Omit<VacationResponse, 'id'>> & {
    /** null removes the forwarding, leaving it out keeps it as it is. */
    forward?: VacationForwardSettings | null;
    /** null lets everyone have the auto-reply, leaving it out keeps it as it is. */
    audience?: VacationAudience | null;
  }) => Promise<void>;
  reset: () => void;
}

const NO_FILTERS = {
  forward: null,
  forwardAvailable: false,
  audience: null,
  audienceAvailable: false,
  notRunning: false,
  otherForwards: 0,
};

const INITIAL = {
  accountId: null,
  isEnabled: false,
  fromDate: null,
  toDate: null,
  subject: '',
  textBody: '',
  htmlBody: null,
  ...NO_FILTERS,
  isLoading: false,
  isSaving: false,
  error: null,
  isSupported: false,
  hasLoaded: false,
};

/** The card's part of what the filters script holds. */
function fromFilters(filters: VacationFilters) {
  return {
    forward: filters.forward,
    forwardAvailable: filters.forwardAvailable,
    audience: filters.audience,
    audienceAvailable: filters.audienceAvailable,
    notRunning: filters.notRunning,
    otherForwards: filters.otherForwards,
  };
}

/** The reply as the calendar block reads it. */
function replyOf(state: Pick<VacationState, 'isEnabled' | 'fromDate' | 'toDate' | 'subject'>): ReplyState {
  return { isEnabled: state.isEnabled, fromDate: state.fromDate, toDate: state.toDate, subject: state.subject };
}

// Moves with each reset: another login took over, whose own reply has the
// same accountId (null).
let generation = 0;

export const useVacationStore = create<VacationState>((set, get) => ({
  ...INITIAL,

  fetch: async (accountId) => {
    const target = accountId ?? null;
    // Switching accounts starts from a blank form rather than showing (and
    // letting the user save) the previous account's responder.
    if (get().accountId !== target) set({ ...INITIAL, accountId: target });
    set({ isLoading: true, error: null, isSupported: isVacationSupported(accountId) });
    // A reply for an account the user already switched away from is dropped.
    const started = generation;
    const stale = () => started !== generation || get().accountId !== target;
    const login = servedLoginOf(jmapClient);
    // Another login took the client over and the store is not reset yet.
    const loginMoved = () => {
      const served = servedLoginOf(jmapClient);
      return login !== null && served !== null && served !== login;
    };
    try {
      const vacation = await getVacationResponse(accountId);
      if (stale()) return;
      if (loginMoved()) {
        set({ isLoading: false });
        return;
      }
      let isEnabled = vacation.isEnabled;
      let filters: VacationFilters | null = null;
      if (isSieveSupported(accountId)) {
        filters = await readVacationFilters(accountId).catch(() => null);
        if (stale()) return;
        if (loginMoved()) {
          set({ isLoading: false });
          return;
        }
        // Running from the filters script leaves the vacation script itself
        // inactive, so VacationResponse reports it as off.
        if (filters) isEnabled = isEnabled || filters.includesVacation;
      }
      set({
        isEnabled,
        fromDate: vacation.fromDate,
        toDate: vacation.toDate,
        subject: vacation.subject ?? '',
        textBody: vacation.textBody ?? '',
        htmlBody: vacation.htmlBody,
        ...NO_FILTERS,
        ...(filters ? fromFilters(filters) : {}),
        isLoading: false,
        hasLoaded: true,
      });
      // The reply may have been set in another client: its busy event follows.
      const loadedReply = replyOf(get());
      void import('../lib/vacation-calendar').then((m) => m.vacationReplyLoaded(login, accountId, loadedReply), () => undefined);
    } catch (err) {
      if (stale()) return;
      set((state) => ({
        isLoading: false,
        // Nothing was read, so the next one to show it asks again; a server
        // without the feature has nothing more to say.
        hasLoaded: state.hasLoaded || (jmapClient.isConnected && !state.isSupported),
        error: err instanceof Error ? err.message : 'Failed to load vacation responder',
      }));
    }
  },

  save: async (updates) => {
    const { forward: forwardSettings, audience, ...vacationUpdates } = updates;
    const accountId = get().accountId ?? undefined;
    // The client serves one login at a time, and account ids repeat across
    // logins: after a switch, the sync below would write this login's
    // forwarding, recipients and period into the other login's filters.
    const login = servedLoginOf(jmapClient);
    const loginChanged = () => servedLoginOf(jmapClient) !== login;
    // What the save leaves in the store is dropped once another account took over.
    const superseded = () => (get().accountId ?? undefined) !== accountId || loginChanged();
    const before = replyOf(get());
    const startSnapshot = {
      isEnabled: get().isEnabled,
      fromDate: get().fromDate,
      toDate: get().toDate,
      subject: get().subject,
      textBody: get().textBody,
      htmlBody: get().htmlBody,
      forward: get().forward,
      audience: get().audience,
    };
    set({ isSaving: true, error: null });
    try {
      await setVacationResponse(vacationUpdates, accountId);
    } catch (err) {
      set({
        isSaving: false,
        error: err instanceof Error ? err.message : 'Failed to save vacation responder',
      });
      throw err;
    }

    // Forwarding runs in the vacation's period, so it takes the dates along.
    const state = get();
    const fromDate = vacationUpdates.fromDate !== undefined ? vacationUpdates.fromDate : state.fromDate;
    const toDate = vacationUpdates.toDate !== undefined ? vacationUpdates.toDate : state.toDate;
    const period = { from: fromDate, until: toDate };

    let filtersError: VacationFiltersError | null = null;
    let filtersState: Partial<VacationState> = {};
    const needsSync = vacationUpdates.isEnabled !== undefined || forwardSettings !== undefined || audience !== undefined;
    const enabled = vacationUpdates.isEnabled ?? state.isEnabled;
    // Turning the auto-reply on activates Stalwart's vacation script, which
    // switches the filters off until the sync includes it in them again.
    const turnedOn = vacationUpdates.isEnabled === true;
    if (needsSync && loginChanged()) {
      set({ isSaving: false });
      throw new VacationFiltersError(new Error('Another account took over before the filters were updated'), turnedOn);
    }
    if (needsSync && isSieveSupported(accountId)) {
      let synced = false;
      try {
        await syncVacationWithFilters(enabled, accountId, forwardSettings, audience, period, login);
        synced = true;
      } catch (err) {
        console.warn('[vacation] Failed to keep filters active next to the vacation response:', err);
        // Forwarding that is or was on may now not run, or still run; an
        // auto-reply meant for some senders may go to everyone, or the other
        // way round; the filters may be off.
        if (turnedOn || forwardSettings?.enabled || state.forward?.enabled || audience || state.audience) {
          filtersError = new VacationFiltersError(err, turnedOn);
        }
      }
      // The filters read below would be the other login's.
      if (loginChanged()) {
        set({ isSaving: false });
        if (filtersError) throw filtersError;
        return;
      }
      // What the filters script holds now, and whether it runs. After a
      // failed save the card keeps what the user set, to save it again.
      const filters = await readVacationFilters(accountId).catch(() => null);
      if (filters) {
        filtersState = synced ? fromFilters(filters) : { notRunning: filters.notRunning };
      } else if (synced) {
        filtersState = {
          ...(forwardSettings !== undefined
            ? { forward: forwardSettings && withVacationPeriod(forwardSettings, period) }
            : {}),
          ...(audience !== undefined ? { audience } : {}),
          notRunning: false,
        };
      }
    }

    set((s) => {
      if (superseded()) return { ...s, isSaving: false };
      // Preserve edits made locally while the save request was in flight (#2219).
      const mergedVacation: Partial<VacationState> = {};
      if (vacationUpdates.isEnabled !== undefined && s.isEnabled === startSnapshot.isEnabled) mergedVacation.isEnabled = vacationUpdates.isEnabled;
      if (vacationUpdates.fromDate !== undefined && s.fromDate === startSnapshot.fromDate) mergedVacation.fromDate = vacationUpdates.fromDate;
      if (vacationUpdates.toDate !== undefined && s.toDate === startSnapshot.toDate) mergedVacation.toDate = vacationUpdates.toDate;
      if (vacationUpdates.subject !== undefined && s.subject === startSnapshot.subject) mergedVacation.subject = vacationUpdates.subject;
      if (vacationUpdates.textBody !== undefined && s.textBody === startSnapshot.textBody) mergedVacation.textBody = vacationUpdates.textBody;
      if (vacationUpdates.htmlBody !== undefined && s.htmlBody === startSnapshot.htmlBody) mergedVacation.htmlBody = vacationUpdates.htmlBody;
      const mergedFilters: Partial<VacationState> = { ...filtersState };
      if (s.audience !== startSnapshot.audience) delete mergedFilters.audience;
      if (s.forward !== startSnapshot.forward) delete mergedFilters.forward;
      return { ...s, ...mergedVacation, ...mergedFilters, isSaving: false };
    });
    // Block my calendar: the busy event follows the switch, the dates and the subject.
    if (!superseded()) {
      const after = replyOf(get());
      void import('../lib/vacation-calendar').then((m) => m.vacationReplySaved(login, accountId, before, after), () => undefined);
    }
    // The reply itself is saved even when its filters part failed.
    if (filtersError) throw filtersError;
  },

  reset: () => {
    generation += 1;
    set({ ...INITIAL });
  },
}));
