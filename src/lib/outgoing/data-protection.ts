/**
 * Outgoing data-protection (DLP) and required-encryption enforcement
 * (port of webmail lib/outgoing/data-protection.ts).
 */

import { addressDomain, domainMatches } from '../external-mail';
import { htmlToPlainText } from '../compose-html';
import { dataProtectionRulesOf, evaluateProtection, type ProtectionInput, type ProtectionRule } from '../data-protection';
import { activeInternalDomains, labelsPolicyFor, policyForSender } from './classification';
import { registerOutboxPolicyCheck, type QueuedSend } from '../send-queue';
import { useLocaleStore } from '../../stores/locale-store';

type Translate = (key: string, fallback: string, params?: Record<string, string | number>) => string;

export function protectionRulesFor(senderEmail?: string | null): ProtectionRule[] {
  return dataProtectionRulesOf(policyForSender(senderEmail)?.organisation);
}

export interface ProtectionCheckMessage {
  senderEmail?: string;
  label?: string;
  recipients: readonly string[];
  subject: string;
  text: string;
  files: ProtectionInput['files'];
}

export interface ProtectionFeedback {
  block: (message: string) => void;
  inform: (message: string) => void;
  confirm: (message: string) => Promise<boolean>;
}

/**
 * Evaluate the sender's organisation DLP rules against an outgoing message.
 * Blocks stop the send immediately; unacknowledged confirms prompt once per
 * send attempt; unacknowledged informs notify without blocking.
 */
export async function checkProtection(
  message: ProtectionCheckMessage,
  feedback: ProtectionFeedback,
  acknowledged: Set<string> = new Set(),
): Promise<boolean> {
  const rules = protectionRulesFor(message.senderEmail);
  if (rules.length === 0) return true;
  const internal = [...activeInternalDomains()];
  const own = addressDomain(message.senderEmail);
  if (own && !internal.includes(own)) internal.push(own);
  const hits = evaluateProtection(rules, {
    label: message.label,
    text: `${message.subject}\n${message.text}`,
    files: message.files,
    recipients: message.recipients.map((address) => {
      const domain = addressDomain(address);
      return { domain, external: !domain || !domainMatches(domain, internal) };
    }),
  });
  const blocked = hits.find((rule) => rule.action === 'block');
  if (blocked) {
    feedback.block(blocked.message);
    return false;
  }
  const fresh = hits.filter((rule) => !acknowledged.has(JSON.stringify(rule)));
  const questions = fresh.filter((rule) => rule.action === 'confirm');
  if (questions.length > 0 && !(await feedback.confirm(questions.map((rule) => rule.message).join('\n')))) {
    return false;
  }
  const notes = fresh.filter((rule) => rule.action === 'inform');
  if (notes.length > 0) feedback.inform(notes.map((rule) => rule.message).join('\n'));
  for (const rule of fresh) acknowledged.add(JSON.stringify(rule));
  return true;
}

/**
 * Policy gate run before sending a message from the offline Outbox. Returns a
 * user-facing failure reason when current policy forbids sending it in the
 * clear (a label requiring encryption or a blocking DLP rule), or null when
 * the message may go out.
 */
export function checkOutboxPolicy(send: QueuedSend, t: Translate): string | null {
  const p = send.payload;
  const senderEmail = p.fromEmail || p.identity?.email;
  const labelPolicy = labelsPolicyFor(senderEmail);
  if (p.labelId) {
    const label = labelPolicy.list.find((l) => l.id === p.labelId);
    if (label?.requireEncryption) {
      return t(
        'classification.encryption_required',
        'This label requires encryption. Enable S/MIME or OpenPGP encryption in the composer.',
      );
    }
  }
  const rules = protectionRulesFor(senderEmail);
  if (rules.length === 0) return null;
  const internal = [...activeInternalDomains()];
  const own = addressDomain(senderEmail);
  if (own && !internal.includes(own)) internal.push(own);
  const outgoing = p.outgoing;
  const recipients = [
    ...(outgoing.to ?? []),
    ...(outgoing.cc ?? []),
    ...(outgoing.bcc ?? []),
  ].map((r) => r.email);
  const text = outgoing.textBody ?? (outgoing.htmlBody ? htmlToPlainText(outgoing.htmlBody) : '');
  const files = (outgoing.attachments ?? []).map((a) => ({ name: a.name ?? '', size: a.size ?? 0 }));
  const hits = evaluateProtection(rules, {
    label: p.labelId,
    text: `${outgoing.subject ?? ''}\n${text}`,
    files,
    recipients: recipients.map((address) => {
      const domain = addressDomain(address);
      return { domain, external: !domain || !domainMatches(domain, internal) };
    }),
  });
  const blocked = hits.find((rule) => rule.action === 'block');
  return blocked ? blocked.message : null;
}

registerOutboxPolicyCheck((send) => checkOutboxPolicy(send, useLocaleStore.getState().t));
