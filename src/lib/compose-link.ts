// The address typed in the composer's link prompt (webmail
// components/email/link-dialog.tsx and rich-text-editor.tsx withLinkScheme).

/** "example.com:8443/x": a host and its port, where a scheme's name could stand. Not "tel:110". */
const HOST_WITH_PORT = /^(?!(?:tel|sms|callto|sip|sips|fax):)[a-z0-9.-]+:\d{1,5}(?:[/?#]|$)/i;

/**
 * The link to insert: `url` with a scheme (https:// when none was typed),
 * none for an empty field or a bare "https://"; `error` when the address
 * holds a space, which no link can.
 */
export function linkPromptInput(value: string): { url?: string; error: boolean } {
  const address = value.trim();
  if (/\s/.test(address)) return { error: true };
  if (!address || /^https?:\/\/$/i.test(address)) return { error: false };
  const hasScheme = /^[a-z][a-z0-9+.-]*:/i.test(address) && !HOST_WITH_PORT.test(address);
  const url = hasScheme || address.startsWith('#') || address.startsWith('/')
    ? address
    : `https://${address}`;
  return { url, error: false };
}

/** The web address typed into a form, https:// added when it has no scheme; null when it is none. */
export function webAddressInput(value: string): string | null {
  const { url } = linkPromptInput(value);
  if (!url || !/^https?:\/\/[^\s/?#]/i.test(url)) return null;
  try {
    return new URL(url) ? url : null;
  } catch {
    return null;
  }
}
