import type { ReauthTarget } from '../../stores/auth-store';

export type LoginStepName = 'choose' | 'email' | 'server' | 'confirm' | 'password';

/**
 * Where signing in to an account again starts (auth store keepForSignIn): a
 * pasted token or a password account at the form, with the token field or
 * the address filled in; an OAuth account at the server's sign-in page, or
 * at the Bulwark webmail it signed in through (`webmailUrl`, empty when none).
 */
export function reauthStart(reauth: ReauthTarget | null): {
  step: LoginStepName;
  email: string;
  serverUrl: string;
  webmailUrl: string;
  tokenMode: boolean;
} {
  if (!reauth) return { step: 'choose', email: '', serverUrl: '', webmailUrl: '', tokenMode: false };
  return {
    step: reauth.method === 'oauth' ? 'confirm' : 'password',
    email: reauth.method === 'token' ? '' : reauth.username,
    serverUrl: reauth.serverUrl,
    webmailUrl: reauth.method === 'oauth' ? reauth.webmailUrl ?? '' : '',
    tokenMode: reauth.method === 'token',
  };
}
