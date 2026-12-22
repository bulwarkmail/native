import type { Email, EmailAddress } from '../api/types';
import type { OrgPolicy } from './org-policy';
import { escapeHtml } from './email-html';

// Print a message (#248). The document is the one the reader shows, built
// again in light colours by EmailBodyView: sanitised, with the same images
// held back, and under the same content security policy, which allows no
// script. The reader hands it over through this registry, since the menu
// with Print sits outside of it.

type Body = () => string;
const bodies = new Map<string, Body>();

function bodyKey(emailId: string, jmapAccountId: string | undefined): string {
  return `${jmapAccountId ?? ''}|${emailId}`;
}

/** The reader has this message's body on show. Returns the undo. */
export function registerPrintableBody(emailId: string, jmapAccountId: string | undefined, body: Body): () => void {
  const key = bodyKey(emailId, jmapAccountId);
  bodies.set(key, body);
  return () => {
    if (bodies.get(key) === body) bodies.delete(key);
  };
}

export function printableBody(emailId: string, jmapAccountId: string | undefined): string | null {
  return bodies.get(bodyKey(emailId, jmapAccountId))?.() ?? null;
}

/** Whether the organisation lets mail be printed (organisation.devices.noPrint). */
export function isPrintingAllowed(policy: OrgPolicy | null | undefined): boolean {
  const devices = (policy?.organisation as { devices?: { noPrint?: unknown } } | undefined)?.devices;
  return devices?.noPrint !== true;
}

export interface PrintLabels {
  from: string;
  to: string;
  cc: string;
  date: string;
  noSubject: string;
}

// The mail's own style sheet covers the whole page. The heading is made of
// elements it has no rules for, and an inline !important beats its own, so a
// mail can't restyle or hide who it is from.
function block(css: string, content: string): string {
  return `<bulwark-print style="all:initial!important;display:block!important;font-family:sans-serif!important;color:#1a1a1a!important;${css}">${content}</bulwark-print>`;
}

function addresses(list: EmailAddress[] | null | undefined): string {
  return (list ?? [])
    .map((a) => (a.name && a.name !== a.email ? `${a.name} <${a.email}>` : a.email))
    .join(', ');
}

/** The reader's document with subject, sender, recipients and date on top. */
export function buildPrintDocument(
  body: string,
  email: Pick<Email, 'subject' | 'from' | 'to' | 'cc'>,
  date: string,
  labels: PrintLabels,
): string {
  const rows: Array<[string, string]> = [
    [labels.from, addresses(email.from)],
    [labels.to, addresses(email.to)],
    [labels.cc, addresses(email.cc)],
    [labels.date, date],
  ];
  const heading = block(
    'padding:16px!important;margin:0 0 16px!important;border-bottom:1px solid #d4d4d4!important;',
    block('font-size:20px!important;font-weight:600!important;margin:0 0 8px!important;', escapeHtml(email.subject?.trim() || labels.noSubject))
      + rows
        .filter(([, value]) => value)
        .map(([label, value]) => block('font-size:13px!important;line-height:1.5!important;', `${escapeHtml(label)}: ${escapeHtml(value)}`))
        .join(''),
  );
  return body.replace(/<body\b[^>]*>/i, (tag) => tag + heading);
}

/** The system's print dialog. Resolves when it closes, also when the user cancels it. */
export async function printDocument(html: string): Promise<void> {
  // Loaded on first use, not at app start.
  const Print = require('expo-print') as typeof import('expo-print');
  try {
    await Print.printAsync({ html });
  } catch (err) {
    // iOS reports a closed dialog as an error.
    if ((err as { code?: string } | null)?.code === 'ERR_PRINT_INCOMPLETE') return;
    throw err;
  }
}
