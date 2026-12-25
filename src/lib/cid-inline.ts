// The pictures of a message parsed on the device (an attached .eml, a
// decrypted one) are no blobs the body view could fetch: they go into the
// HTML as data: URIs.

/** A reference up to its closing quote, space or tag; a `)` or `&` may end it too (see below). */
const CID_REFERENCE = /\bcid:([^"'\s<>]+)/gi;

/**
 * `html` with each reference to a part's Content-ID replaced by the part's
 * data: URI, and the parts it embeds. Whole references only: `image1` is
 * also the start of `image10`.
 */
export function inlineCidParts<T extends { contentId?: string }>(
  html: string,
  parts: readonly T[],
  dataUri: (part: T) => string,
): { html: string; embedded: Set<T> } {
  const byId = new Map<string, T>();
  for (const part of parts) {
    const id = part.contentId?.replace(/^<|>$/g, '');
    if (id && !byId.has(id)) byId.set(id, part);
  }
  const embedded = new Set<T>();
  if (byId.size === 0) return { html, embedded };
  const uris = new Map<T, string>();
  const replaced = html.replace(CID_REFERENCE, (whole, reference: string) => {
    // `url(cid:…)` and `url(&quot;cid:…&quot;)` end before the quote or space.
    const id = byId.has(reference) ? reference : reference.split(/[)\]&]/, 1)[0];
    const part = byId.get(id);
    if (!part) return whole;
    embedded.add(part);
    let uri = uris.get(part);
    if (uri === undefined) {
      uri = dataUri(part);
      uris.set(part, uri);
    }
    return uri + reference.slice(id.length);
  });
  return { html: replaced, embedded };
}
