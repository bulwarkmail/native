import type { EmailAddress, Identity } from '../api/types';
import { findDraftIdentityId } from './reply-identity';
import { extractDomain, generateSubAddress, parseSubAddress } from './sub-addressing';
import { sanitizeDisplayName } from './rfc5322-mailbox';

export interface FromOverride {
  name: string;
  email: string;
}

/**
 * The composer's custom From, or null when the organisation turned custom
 * From off (`customFromEnabled`, webmail email-composer.tsx
 * fromOverrideEnabled). An override set earlier, by hand or by the reply
 * identity match, then no longer applies.
 */
export function activeFromOverride(
  override: FromOverride | null,
  customFromEnabled: boolean,
): FromOverride | null {
  return customFromEnabled && override ? override : null;
}

/**
 * The From header and envelope sender of an outgoing message: the custom From
 * when one applies, else the identity's address with its sub-address tag. A
 * From that isn't the identity's own address still goes out through the
 * identity's envelope sender.
 */
export function composeSenderAddress(
  identity: Identity,
  opts: {
    fromOverride: FromOverride | null;
    customFromEnabled: boolean;
    subAddressTag: string;
    subAddressDelimiter?: string;
  },
): { from: EmailAddress; envelopeMailFrom?: string } {
  const override = activeFromOverride(opts.fromOverride, opts.customFromEnabled);
  let from: EmailAddress;
  if (override?.email.trim()) {
    const overrideName = sanitizeDisplayName(override.name);
    from = overrideName ? { name: overrideName, email: override.email.trim() } : { email: override.email.trim() };
  } else {
    const name = sanitizeDisplayName(identity.name);
    const email = opts.subAddressTag
      ? generateSubAddress(identity.email, opts.subAddressTag, opts.subAddressDelimiter)
      : identity.email;
    from = name ? { name, email } : { email };
  }
  const envelopeMailFrom = from.email.toLowerCase() !== identity.email.toLowerCase() ? identity.email : undefined;
  return { from, envelopeMailFrom };
}

/** What the composer's From starts from when a saved message is opened. */
export interface DraftSender {
  /** Null when no identity fits: the caller's default sends it. */
  identityId: string | null;
  /** Set when the saved From is the identity's address with this tag. */
  subAddressTag?: string;
  /** Set when the saved From is not one of the identity's own addresses. */
  fromOverride?: FromOverride;
}

/**
 * The identity and the From options a reopened draft (or an undone send) was
 * written with, so it goes out from the address it was saved with: the
 * identity of that address, else the one it is a sub-address of, else a
 * custom From, sent through an identity of the same domain. What the
 * organisation turned off is not brought back.
 */
export function draftSender(
  identities: Identity[],
  from: { email?: string | null; name?: string | null } | null | undefined,
  opts: { customFromEnabled: boolean; subAddressingEnabled: boolean; subAddressDelimiter?: string },
): DraftSender {
  const email = from?.email?.trim() ?? '';
  const matchedId = findDraftIdentityId(identities, from);
  if (!email) return { identityId: matchedId };
  const wanted = email.toLowerCase();
  const matched = identities.find((i) => i.id === matchedId);
  if (matched?.email.trim().toLowerCase() === wanted) return { identityId: matched.id };

  if (opts.subAddressingEnabled) {
    const tag = parseSubAddress(email, opts.subAddressDelimiter).tag;
    const tagged = tag
      ? [...(matched ? [matched] : []), ...identities]
        .find((i) => generateSubAddress(i.email, tag, opts.subAddressDelimiter).toLowerCase() === wanted)
      : undefined;
    if (tag && tagged) return { identityId: tagged.id, subAddressTag: tag };
  }
  if (!opts.customFromEnabled) return { identityId: matchedId };
  const domain = extractDomain(email);
  const sameDomain = domain ? identities.find((i) => extractDomain(i.email) === domain) : undefined;
  return {
    identityId: matchedId ?? sameDomain?.id ?? null,
    fromOverride: { name: from?.name?.trim() ?? '', email },
  };
}
