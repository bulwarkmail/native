import { jmapClient } from './jmap-client';
import { t } from '../stores/locale-store';

/**
 * The login a write of several requests belongs to. The JMAP client sends
 * each request to the login of the moment, and account, folder and message
 * ids repeat across servers, so a loop that began in one login must not go on
 * in the next: it takes the login at the start and checks it before each
 * further request.
 */
export interface SignedInLogin {
  server: string | null;
  username: string | null;
}

/** Thrown before a request would reach another login than the one the work began in. */
export class LoginSwitchedError extends Error {
  constructor() {
    super(t('email_composer.login_switched_title', 'Account switched'));
    this.name = 'LoginSwitchedError';
  }
}

export function signedInLogin(): SignedInLogin {
  return { server: jmapClient.serverUrl, username: jmapClient.username };
}

export function assertSignedIn(login: SignedInLogin): void {
  if (jmapClient.serverUrl !== login.server || jmapClient.username !== login.username) throw new LoginSwitchedError();
}
