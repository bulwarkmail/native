/** A user name and password, and how they go into a Basic Authorization header. */
export interface BasicLogin {
  username: string;
  password: string;
  /**
   * Set for a sign-in with characters outside ASCII that goes out as UTF-8,
   * what Stalwart decodes. Without it they go out as Latin-1 where they fit
   * into that: sign-ins stored without it were accepted that way.
   */
  basicUtf8?: boolean;
}

const pairOf = (login: BasicLogin): string => `${login.username}:${login.password}`;

// eslint-disable-next-line no-control-regex
const isAscii = (text: string): boolean => /^[\x00-\x7f]*$/.test(text);
// eslint-disable-next-line no-control-regex
const fitsLatin1 = (text: string): boolean => /^[\x00-\xff]*$/.test(text);

export function basicAuthHeader(login: BasicLogin): string {
  const pair = pairOf(login);
  if (!login.basicUtf8 && fitsLatin1(pair)) return `Basic ${btoa(pair)}`;
  let binary = '';
  for (const byte of new TextEncoder().encode(pair)) binary += String.fromCharCode(byte);
  return `Basic ${btoa(binary)}`;
}

/** `login` as a new sign-in or a new password is sent: in UTF-8. */
export function asUtf8Login<T extends BasicLogin>(login: T): T {
  return { ...login, basicUtf8: isAscii(pairOf(login)) ? undefined : true };
}

/**
 * `login` in the other encoding, to try when the server refused it, or null
 * when there is none: ASCII is the same in both, and some characters exist
 * in UTF-8 only.
 */
export function inOtherEncoding<T extends BasicLogin>(login: T): T | null {
  const pair = pairOf(login);
  if (isAscii(pair) || !fitsLatin1(pair)) return null;
  return { ...login, basicUtf8: !login.basicUtf8 };
}
