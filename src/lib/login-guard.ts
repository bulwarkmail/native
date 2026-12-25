// Message, folder and JMAP account ids only mean something in the login they
// were read in: another account uses the same ids for other mail, and "the
// own account" is whatever the JMAP client serves at that moment. An action
// with more than one step (or that waits before its request) therefore keeps
// the login it was made in and checks it before each step. What is left of it
// then waits in that login's outbox, or stops.

import { servedLoginOf } from './draft-login';

/**
 * The app went to another login while an action ran. Counts as a lost
 * connection (lib/network-error), so the outbox keeps the action for its own
 * login.
 */
export class LoginMovedError extends Error {
  constructor() {
    super('The account was switched before this finished');
    this.name = 'LoginMovedError';
  }
}

/**
 * A check to call before each step: throws unless `client` serves `login`, by
 * default the one it serves when the action starts.
 */
export function stayInLogin(
  client: Parameters<typeof servedLoginOf>[0],
  login: string | null = servedLoginOf(client),
): () => void {
  return () => {
    const now = servedLoginOf(client);
    if (now === login) return;
    // While another login is loaded the client serves none.
    throw now === null ? new Error('Not connected') : new LoginMovedError();
  };
}
