/**
 * Split plain text into runs, marking the http(s) URLs inside it.
 *
 * For text rendered as React Native <Text>, where an <a> is not an option:
 * the caller maps each segment to a <Text>, giving the ones carrying a `url`
 * an onPress. The URL terminates at whitespace or any of `<>"'`, so the
 * `<https://…>` form mail clients emit yields a bare URL rather than one with
 * a trailing bracket.
 *
 * Punctuation that ends the sentence rather than the URL is left out: a
 * trailing `.,;:!?`, and a closing bracket the URL doesn't open itself, so
 * `(see https://example.org/a)` links `https://example.org/a` while
 * `https://en.wikipedia.org/wiki/Mail_(protocol)` keeps its own one.
 *
 * `plainTextToSafeHtml` in lib/email-html splits with this function, so a
 * message linkifies the same in the body and in the calendar.
 * The result is still only a hint: hand every URL to `openExternalUrl`, which
 * is what actually checks the scheme.
 */

export interface TextSegment {
  text: string;
  /** Set when this run is an http(s) URL. */
  url?: string;
}

const URL_RE = /(https?:\/\/[^\s<>"']+)/g;

const TRAILING_PUNCTUATION = '.,;:!?';
const OPENER: Record<string, string> = { ')': '(', ']': '[', '}': '{' };

function countBrackets(s: string): Record<string, number> {
  const counts: Record<string, number> = { '(': 0, ')': 0, '[': 0, ']': 0, '{': 0, '}': 0 };
  for (const c of s) if (c in counts) counts[c]!++;
  return counts;
}

/** The URL without the sentence punctuation and unopened brackets after it. */
export function trimUrlEnd(url: string): string {
  const min = url.indexOf('//') + 2;
  let end = url.length;
  // Of the address up to `end`, counted once and kept in step with the cuts.
  let brackets: Record<string, number> | undefined;
  while (end > min) {
    const ch = url[end - 1]!;
    const opener = OPENER[ch];
    if (opener) {
      brackets ??= countBrackets(url.slice(0, end));
      if (brackets[ch]! <= brackets[opener]!) break;
      brackets[ch]!--;
    } else if (!TRAILING_PUNCTUATION.includes(ch)) {
      break;
    }
    end--;
  }
  return url.slice(0, end);
}

export function splitTextLinks(text: string): TextSegment[] {
  const segments: TextSegment[] = [];
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  URL_RE.lastIndex = 0;
  while ((match = URL_RE.exec(text)) !== null) {
    const url = trimUrlEnd(match[0]);
    if (match.index > lastIndex) segments.push({ text: text.slice(lastIndex, match.index) });
    segments.push({ text: url, url });
    lastIndex = match.index + url.length;
  }
  if (lastIndex < text.length) segments.push({ text: text.slice(lastIndex) });
  return segments;
}

/** True when the text holds at least one http(s) URL. */
export function hasTextLink(text: string): boolean {
  URL_RE.lastIndex = 0;
  return URL_RE.test(text);
}
