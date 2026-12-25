import { queuedIn } from '../stores/outbox-store';
import { rescuedDrafts } from './compose-rescue';

/** What an account's sign-out deletes that never reached the server. */
export interface UnsentWork {
  /** Messages in the Outbox and drafts kept on the device. */
  messages: number;
  /** Queued changes: moves, stars, deletions. */
  changes: number;
}

/** The unsent work of these accounts (app registry ids), whichever is active. */
export async function unsentWorkOf(accountIds: string[]): Promise<UnsentWork> {
  const total: UnsentWork = { messages: 0, changes: 0 };
  for (const id of accountIds) {
    const [queued, drafts] = await Promise.all([queuedIn(id), rescuedDrafts(id)]);
    total.messages += queued.sends + drafts.length;
    total.changes += queued.changes;
  }
  return total;
}
