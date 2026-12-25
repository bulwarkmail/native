// Whether the identity editor holds changes that closing it would drop
// (webmail use-discard-changes.tsx, 9d3ae2203). Close, Cancel and Android
// Back used to close it straight away.

export interface IdentityDraftFields {
  name: string;
  email: string;
  replyTo: string;
  bcc: string;
  textSignature: string;
  htmlSignature: string;
}

const FIELDS: (keyof IdentityDraftFields)[] = ['name', 'email', 'replyTo', 'bcc', 'textSignature', 'htmlSignature'];

export function identityDraftChanged(initial: IdentityDraftFields | null, current: IdentityDraftFields | null): boolean {
  if (!initial || !current) return false;
  return FIELDS.some((field) => initial[field] !== current[field]);
}

/**
 * The fields a save sends: those changed since the editor was opened, so what
 * was changed elsewhere meanwhile stays. Both parts of a signature go
 * together once the formatted one changed, since the text is made from it.
 */
export function changedIdentityFields(initial: IdentityDraftFields, current: IdentityDraftFields): (keyof IdentityDraftFields)[] {
  return FIELDS.filter((field) => initial[field] !== current[field]
    || (field === 'textSignature' && initial.htmlSignature !== current.htmlSignature));
}
