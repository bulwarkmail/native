// Port of sender-domain / card-text trust helpers from webmail
// components/email/structured-mail/card-parts.tsx at a7f1b8725.
// App: TOP_LEVEL_DOMAINS is bundled statically (11 KB) instead of dynamic import.
import { toAsciiDomain } from '../idn';
import { getRootDomain } from '../root-domain';
import { TOP_LEVEL_DOMAINS } from '../top-level-domains';
import { isTransport, type Item, type Link, type Place, type Shipment, type StructuredCard } from './types';

/** A host name in ASCII form, lower case, without a trailing dot. */
function asciiHost(host: string): string {
  return (toAsciiDomain(host) ?? host).toLowerCase().replace(/\.$/, '');
}

/**
 * The domain of a card's sender, in ASCII form: the From domain the receiving
 * server verified (a card shows only for such a message, see
 * src/lib/structured-mail/trust.ts). Empty without a From address.
 */
export function cardSenderDomain(from: { email?: string | null }[] | null | undefined): string {
  const address = from?.[0]?.email ?? '';
  const at = address.lastIndexOf('@');
  return at >= 0 ? asciiHost(address.slice(at + 1).trim()) : '';
}

/**
 * Whether `host` lies outside the sender's domain: neither the From domain
 * nor below it, and not under the same registrable domain either.
 * Without a sender domain every host is outside.
 */
export function isOutsideSender(host: string, senderDomain: string): boolean {
  if (!senderDomain) return true;
  const target = asciiHost(host);
  if (!target) return true;
  if (target === senderDomain || target.endsWith(`.${senderDomain}`)) return false;
  return getRootDomain(target) !== getRootDomain(senderDomain);
}

type CodeRange = number | readonly [number, number];
const codePoint = (code: number) => `\\u{${code.toString(16)}}`;
const charClass = (ranges: readonly CodeRange[]) =>
  ranges.map((r) => (typeof r === 'number' ? codePoint(r) : `${codePoint(r[0])}-${codePoint(r[1])}`)).join('');

const CARD_PUNCTUATION: readonly CodeRange[] = [
  [0x21, 0x2f], [0x3a, 0x40], [0x5b, 0x60], [0x7b, 0x7e],
  [0xa1, 0xa7], 0xa9, 0xab, 0xac, 0xae, 0xb0, 0xb1, 0xb6, 0xb7, 0xbb, 0xbf, 0xd7, 0xf7,
  [0x2010, 0x2015],
  [0x2018, 0x2022], 0x2027,
  0x2030, 0x2032, 0x2039, 0x203a, 0x2044,
  [0x2190, 0x21ff],
  0x2212, 0x2248, 0x2260, 0x2264, 0x2265,
  0x2605, 0x2606,
  [0x3001, 0x3003], [0x3008, 0x3011], [0x3014, 0x301f], 0x30fb,
  0x060c, 0x061b, 0x061f, [0x066a, 0x066c], 0x06d4,
  0x05be, 0x05f3, 0x05f4,
  0x0964, 0x0965,
];

function safeRegExp(pattern: string, flags: string): RegExp | null {
  try {
    return new RegExp(pattern, flags);
  } catch {
    return null;
  }
}

const CARD_TEXT = safeRegExp(`^[\\p{L}\\p{M}\\p{N}\\p{Sc} ${charClass(CARD_PUNCTUATION)}]*$`, 'u');
const IGNORABLE = safeRegExp('\\p{Default_Ignorable_Code_Point}', 'u');

const HYPHENS = `-${codePoint(0x2010)}`;
const LABEL_CHAR = safeRegExp(`[${HYPHENS}\\p{L}\\p{M}\\p{N}]`, 'u') ?? new RegExp(`[${HYPHENS}A-Za-z0-9]`);
const LETTER = safeRegExp('\\p{L}', 'u') ?? /[A-Za-z]/;
const NUMBER = safeRegExp('\\p{N}', 'u') ?? /[0-9]/;
const CASED = safeRegExp('\\p{Cased}', 'u') ?? /[A-Za-z]/;
const ASCII_ONLY = /^[\x00-\x7f]*$/;
const LEADING_MARKS = safeRegExp('^\\p{M}+', 'u');
const HYPHEN = new RegExp(`[${HYPHENS}]`, 'u');

const WORD_JOINERS = new Set([..."–—/'’&+:,()→_"]);
const SOFT_INVISIBLES = new RegExp(`[${charClass([0xad, 0x200c, 0x200d])}]`, 'gu');
const SOFT_HYPHEN = new RegExp(charClass([0xad]), 'gu');
const OTHER_SPACES = new RegExp(`[${charClass([0xa0, [0x2000, 0x200a], 0x202f, 0x205f, 0x3000])}]`, 'gu');
const SPACE_WITH_MARKS = safeRegExp(
  `[\\p{Zs}${charClass([...WORD_JOINERS].map((ch) => ch.codePointAt(0) ?? 0))}]+\\p{M}+`,
  'gu',
);
const MARK = safeRegExp('\\p{M}', 'u');

const NO_HONEST_USE = safeRegExp(
  `[\\p{Script=Cherokee}\\p{Script=Lisu}\\p{Script=Coptic}\\p{Script=Deseret}\\p{Script=Osage}${charClass([[0x1d400, 0x1d7ff], [0x2460, 0x24ff], [0x1f100, 0x1f1ff], [0xff00, 0xffef]])}]`,
  'u',
) ?? new RegExp(`[${charClass([[0x1d400, 0x1d7ff], [0x2460, 0x24ff], [0x1f100, 0x1f1ff], [0xff00, 0xffef]])}]`, 'u');

const SCRIPT_NAMES = (
  'Latin Common Inherited Cyrillic Greek Han Hiragana Katakana Hangul Bopomofo Arabic Hebrew Thai Devanagari ' +
  'Bengali Gurmukhi Gujarati Oriya Tamil Telugu Kannada Malayalam Sinhala Georgian Armenian Ethiopic Lao Khmer ' +
  'Myanmar Tibetan Mongolian Syriac Thaana Nko Tifinagh Cherokee Canadian_Aboriginal Lisu Vai Bamum Coptic ' +
  'Glagolitic Gothic Runic Ogham Javanese Balinese Sundanese Batak Buginese Makasar Rejang Cham Tai_Le New_Tai_Lue ' +
  'Tai_Tham Tai_Viet Kayah_Li Lepcha Limbu Ol_Chiki Saurashtra Sharada Siddham Tirhuta Takri Khojki Khudawadi ' +
  'Mahajani Modi Multani Newa Dogra Grantha Kaithi Bhaiksuki Marchen Zanabazar_Square Soyombo Masaram_Gondi ' +
  'Gunjala_Gondi Chakma Meetei_Mayek Syloti_Nagri Brahmi Kharoshthi Adlam Bassa_Vah Mende_Kikakui Medefaidrin Miao ' +
  'Mro Nyiakeng_Puachue_Hmong Pahawh_Hmong Wancho Osage Osmanya Deseret Shavian Duployan SignWriting Yi Nushu ' +
  'Tangut Khitan_Small_Script Hanifi_Rohingya Yezidi Elbasan Caucasian_Albanian Vithkuqi Old_Hungarian Old_Italic ' +
  'Old_Permic Old_Persian Old_Sogdian Old_South_Arabian Old_North_Arabian Old_Turkic Old_Uyghur Sogdian Chorasmian ' +
  'Elymaic Avestan Carian Lycian Lydian Cypriot Cypro_Minoan Linear_A Linear_B Ugaritic Phoenician Samaritan ' +
  'Mandaic Manichaean Nabataean Palmyrene Hatran Imperial_Aramaic Inscriptional_Pahlavi Inscriptional_Parthian ' +
  'Psalter_Pahlavi Meroitic_Cursive Meroitic_Hieroglyphs Egyptian_Hieroglyphs Anatolian_Hieroglyphs Cuneiform ' +
  'Sora_Sompeng Tagalog Tagbanwa Hanunoo Buhid Phags_Pa Ahom Dives_Akuru Nandinagari Warang_Citi Pau_Cin_Hau Tangsa ' +
  'Toto Kawi Nag_Mundari Braille Garay Gurung_Khema Kirat_Rai Ol_Onal Sunuwar Todhri Tulu_Tigalari'
).split(' ');
const EAST_ASIAN = ['Han', 'Hiragana', 'Katakana', 'Hangul', 'Bopomofo'];

let scriptTests: Map<string, { is: RegExp; uses: RegExp }> | undefined;
function knownScripts(): Map<string, { is: RegExp; uses: RegExp }> {
  if (!scriptTests) {
    scriptTests = new Map();
    for (const name of SCRIPT_NAMES) {
      const is = safeRegExp(`\\p{Script=${name}}`, 'u');
      const uses = safeRegExp(`\\p{Script_Extensions=${name}}`, 'u');
      if (is && uses) scriptTests.set(name, { is, uses });
    }
  }
  return scriptTests;
}

const scriptCache = new Map<string, string>();
function scriptOf(ch: string): string {
  let name = scriptCache.get(ch);
  if (name === undefined) {
    name = 'Unknown';
    for (const [script, test] of knownScripts()) {
      if (test.is.test(ch)) {
        name = script;
        break;
      }
    }
    if (scriptCache.size >= 4096) scriptCache.clear();
    scriptCache.set(ch, name);
  }
  return name;
}

function usedIn(ch: string, script: string): boolean {
  const test = knownScripts().get(script);
  return test ? test.uses.test(ch) : scriptOf(ch) === script;
}

function letterDots(word: readonly string[]): Set<number> {
  const dots = new Set<number>();
  if (ASCII_ONLY.test(word.join(''))) return dots;
  const isLetter = word.map((ch) => LETTER.test(ch));
  const before: number[] = [];
  for (let i = 0, last = -1; i < word.length; i += 1) {
    before[i] = last;
    last = !LABEL_CHAR.test(word[i]) ? -1 : isLetter[i] ? i : last;
  }
  const after: number[] = [];
  for (let i = word.length - 1, next = -1; i >= 0; i -= 1) {
    after[i] = next;
    next = !LABEL_CHAR.test(word[i]) ? -1 : isLetter[i] ? i : next;
  }
  for (let i = 0; i < word.length; i += 1) {
    const ch = word[i];
    if (before[i] < 0 || after[i] < 0) continue;
    if (!isLetter[i] && !(NUMBER.test(ch) && scriptOf(ch) !== 'Common')) continue;
    const left = word[before[i]];
    const right = word[after[i]];
    if (isLetter[i] && !CASED.test(ch) && CASED.test(left) && CASED.test(right)) {
      dots.add(i);
      continue;
    }
    const script = scriptOf(left);
    if (script === 'Common' || script === 'Inherited' || !usedIn(right, script) || usedIn(ch, script)) continue;
    if (EAST_ASIAN.includes(script) && EAST_ASIAN.some((s) => usedIn(ch, s))) continue;
    dots.add(i);
  }
  const noHonestUse = (i: number) => isLetter[i] && NO_HONEST_USE.test(word[i]);
  for (let start = 0; start < word.length; start += 1) {
    if (!noHonestUse(start)) continue;
    let end = start;
    while (end + 1 < word.length && noHonestUse(end + 1)) end += 1;
    const left = before[start] >= 0 ? word[before[start]] : undefined;
    const right = after[end] >= 0 ? word[after[end]] : undefined;
    if (left && right && !NO_HONEST_USE.test(left)) {
      const script = scriptOf(left);
      if (script !== 'Common' && script !== 'Inherited' && usedIn(right, script)) {
        for (let i = start; i <= end; i += 1) dots.add(i);
      }
    }
    start = end;
  }
  return dots;
}

function scriptCount(labels: readonly string[]): number {
  const all = labels.join('');
  if (ASCII_ONLY.test(all)) return 1;
  const groups = new Set<string>();
  for (const ch of all) {
    if (!LETTER.test(ch)) continue;
    const script = scriptOf(ch);
    if (script === 'Common' || script === 'Inherited') continue;
    groups.add(script === 'Latin' || EAST_ASIAN.includes(script) ? 'Latin' : script);
  }
  return groups.size;
}

function isTopLevelDomain(label: string): boolean {
  if (!label) return false;
  if (/^[a-z0-9-]+$/.test(label)) return TOP_LEVEL_DOMAINS.has(label);
  const ascii = toAsciiDomain(`x.${label}`);
  return !!ascii && TOP_LEVEL_DOMAINS.has(ascii.slice(ascii.lastIndexOf('.') + 1));
}

function topLevelPart(label: string): string {
  const bare = (LEADING_MARKS ? label.replace(LEADING_MARKS, '') : label).toLowerCase();
  return bare.startsWith('xn--') ? bare : bare.split(HYPHEN)[0];
}

const LATIN_LOOKALIKES: ReadonlyMap<string, string> = new Map(
  ([
    [0x0391, 'A'], [0x0392, 'B'], [0x0395, 'E'], [0x0396, 'Z'], [0x0397, 'H'], [0x0399, 'I'], [0x039a, 'K'],
    [0x039c, 'M'], [0x039d, 'N'], [0x039f, 'O'], [0x03a1, 'P'], [0x03a4, 'T'], [0x03a5, 'Y'], [0x03a7, 'X'],
    [0x03f9, 'C'], [0x037f, 'J'], [0x03dc, 'F'], [0x03fa, 'M'],
    [0x03bf, 'o'], [0x03bd, 'v'], [0x03c1, 'p'], [0x03c5, 'u'], [0x03b9, 'i'], [0x03ba, 'k'], [0x03f2, 'c'], [0x03f3, 'j'],
    [0x0410, 'A'], [0x0412, 'B'], [0x0415, 'E'], [0x041a, 'K'], [0x041c, 'M'], [0x041d, 'H'], [0x041e, 'O'],
    [0x0420, 'P'], [0x0421, 'C'], [0x0422, 'T'], [0x0423, 'Y'], [0x0425, 'X'], [0x0405, 'S'], [0x0406, 'I'],
    [0x0408, 'J'], [0x0500, 'D'], [0x051a, 'Q'], [0x051c, 'W'], [0x04ba, 'H'], [0x04c0, 'I'], [0x04ae, 'Y'],
    [0x0474, 'V'],
    [0x0430, 'a'], [0x0435, 'e'], [0x043e, 'o'], [0x0440, 'p'], [0x0441, 'c'], [0x0443, 'y'], [0x0445, 'x'],
    [0x0455, 's'], [0x0456, 'i'], [0x0458, 'j'], [0x0501, 'd'], [0x051b, 'q'], [0x051d, 'w'], [0x04bb, 'h'],
    [0x04cf, 'l'], [0x04af, 'y'], [0x0475, 'v'],
    [0x0555, 'O'], [0x054d, 'S'], [0x0585, 'o'], [0x057d, 'u'], [0x0578, 'n'], [0x0570, 'h'], [0x0581, 'g'], [0x0566, 'q'],
    [0x3007, 'O'], [0x3021, 'l'],
    [0x1d04, 'c'], [0x1d0f, 'o'], [0x1d20, 'v'], [0x1d21, 'w'], [0x1d22, 'z'], [0xa731, 's'], [0x0261, 'g'],
    [0x0269, 'i'], [0x01c0, 'l'],
  ] as const).map(([code, latin]) => [String.fromCodePoint(code), latin]),
);
const ASCII_LABEL = /^[A-Za-z0-9-]+$/;
const asLatinLetters = (text: string) => Array.from(text, (ch) => LATIN_LOOKALIKES.get(ch) ?? ch).join('');
const hasLatinLookalike = (text: string) => Array.from(text).some((ch) => LATIN_LOOKALIKES.has(ch));

interface LabelRun {
  labels: string[];
  separators: string[];
  letterSeparators: number;
}

function runsOf(word: readonly string[], withLetterDots = true): LabelRun[] {
  const dots = withLetterDots ? letterDots(word) : new Set<number>();
  const segments = [''];
  const separators: string[] = [];
  const separatorIsLetter: boolean[] = [];
  word.forEach((ch, i) => {
    const isSeparator = dots.has(i) || !LABEL_CHAR.test(ch);
    if (separators.length > 0 && segments[segments.length - 1] === '' && (isSeparator || (MARK?.test(ch) ?? false))) {
      separators[separators.length - 1] += ch;
      if (dots.has(i)) separatorIsLetter[separatorIsLetter.length - 1] = true;
    } else if (isSeparator) {
      separators.push(ch);
      separatorIsLetter.push(dots.has(i));
      segments.push('');
    } else {
      segments[segments.length - 1] += ch;
    }
  });
  const runs: LabelRun[] = [];
  let start = 0;
  for (let end = 0; end <= segments.length; end += 1) {
    if (end < segments.length && LETTER.test(segments[end])) continue;
    if (end - start >= 2) {
      runs.push({
        labels: segments.slice(start, end),
        separators: separators.slice(start, end - 1),
        letterSeparators: separatorIsLetter.slice(start, end - 1).filter(Boolean).length,
      });
    }
    start = end + 1;
  }
  return runs;
}

function endsInOtherDomain(labels: readonly string[], senderDomain: string): boolean {
  for (let end = labels.length; end >= 2; end -= 1) {
    const label = labels[end - 1];
    const latin = asLatinLetters(label);
    for (const candidate of latin === label ? [label] : [label, latin]) {
      const top = topLevelPart(candidate);
      if (candidate === latin && candidate !== label && !ASCII_LABEL.test(top)) continue;
      if (isTopLevelDomain(top)) return isOutsideSender([...labels.slice(0, end - 1), top].join('.'), senderDomain);
    }
  }
  return false;
}

function runNamesOtherDomain(run: LabelRun, senderDomain: string): boolean {
  if (
    NO_HONEST_USE.test(run.labels.join('') + run.separators.join(''))
    || scriptCount(run.labels) > 1
    || (run.letterSeparators > 0 && run.labels.length > 2)
  ) {
    return isOutsideSender(run.labels.join('.'), senderDomain);
  }
  return endsInOtherDomain(run.labels, senderDomain);
}

function wordNamesOtherDomain(word: readonly string[], senderDomain: string, asLatin: boolean): boolean {
  return runsOf(word, !asLatin).some((run) => (asLatin ? endsInOtherDomain(run.labels, senderDomain) : runNamesOtherDomain(run, senderDomain)));
}

function wordsNameOtherDomain(text: string, senderDomain: string, asLatin: boolean): boolean {
  let word: string[] = [];
  for (const ch of text) {
    if (ch === ' ' || WORD_JOINERS.has(ch)) {
      if (word.length > 0 && wordNamesOtherDomain(word, senderDomain, asLatin)) return true;
      word = [];
    } else {
      word.push(ch);
    }
  }
  return word.length > 0 && wordNamesOtherDomain(word, senderDomain, asLatin);
}

const asDrawn = (text: string) =>
  (SPACE_WITH_MARKS ? text.replace(SPACE_WITH_MARKS, '.') : text).replace(OTHER_SPACES, '');

function normalizeNfkc(text: string): string {
  try {
    return text.normalize('NFKC');
  } catch {
    return text;
  }
}

/**
 * Whether a text from the mail may not be shown on the card of a message
 * from `senderDomain`: it holds a character outside the expected set, or a
 * run of labels in it names a domain outside the sender's.
 */
export function namesOtherDomain(text: string, senderDomain: string): boolean {
  const read = text.replace(SOFT_INVISIBLES, '');
  const normal = normalizeNfkc(read);
  if ((CARD_TEXT && !CARD_TEXT.test(normal)) || (IGNORABLE && IGNORABLE.test(normal))) return true;
  const drawn = asDrawn(normalizeNfkc(asDrawn(read)));
  if (wordsNameOtherDomain(drawn, senderDomain, false)) return true;
  if (!hasLatinLookalike(read) && !hasLatinLookalike(drawn)) return false;
  return wordsNameOtherDomain(asDrawn(asLatinLetters(normalizeNfkc(asLatinLetters(asDrawn(read))))), senderDomain, true);
}

/** Text from the markup as the card may show it, or undefined when it names another domain. */
export function brandText(text: string | undefined, senderDomain: string): string | undefined {
  const value = text?.trim();
  if (!value || namesOtherDomain(value, senderDomain)) return undefined;
  return value;
}

const MACHINE_KEYS = new Set(['key', 'kind', 'source', 'status', 'modified', 'date', 'time', 'utc', 'zone', 'country', 'currency', 'amount']);

function isCardLink(value: object): value is Link {
  const link = value as Partial<Link>;
  return typeof link.url === 'string' && typeof link.host === 'string';
}

function textForDisplay(value: unknown, senderDomain: string, key?: string): unknown {
  if (typeof value === 'string') {
    if (key !== undefined && MACHINE_KEYS.has(key)) return value;
    return namesOtherDomain(value, senderDomain) ? '' : value.replace(SOFT_HYPHEN, '');
  }
  if (Array.isArray(value)) {
    return value
      .filter((item) => typeof item !== 'string' || !namesOtherDomain(item, senderDomain))
      .map((item) => textForDisplay(item, senderDomain));
  }
  if (value && typeof value === 'object') {
    if (isCardLink(value)) return value;
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, textForDisplay(v, senderDomain, k)]));
  }
  return value;
}

const lost = (before: string | undefined, after: string | undefined) => !!before?.trim() && !after?.trim();
const placeNamed = (place: Place | undefined) => !!(place?.name?.trim() || place?.address?.locality?.trim() || place?.code?.trim());

function withoutLostParts(card: StructuredCard, shown: StructuredCard): StructuredCard | null {
  if (isTransport(card) && isTransport(shown)) {
    const legs = shown.legs.flatMap((leg, i) => {
      const before = card.legs[i];
      if (placeNamed(before.departure.place) && !placeNamed(leg.departure.place)) return [];
      if (before.arrival && placeNamed(before.arrival.place) && !placeNamed(leg.arrival?.place)) return [];
      const seats = leg.seats.filter((seat, j) => !lost(before.seats[j]?.seat, seat.seat) && !lost(before.seats[j]?.passenger, seat.passenger));
      return [{ ...leg, seats }];
    });
    return legs.length > 0 ? { ...shown, legs } : null;
  }
  if (card.kind === 'shipment' && shown.kind === 'shipment') {
    const named = (items: Item[], before: Item[]) => items.filter((item, i) => !lost(before[i]?.name, item.name));
    const result: Shipment = {
      ...shown,
      items: named(shown.items, card.items),
      parcels: shown.parcels.map((parcel, i) => ({ ...parcel, items: named(parcel.items, card.parcels[i]?.items ?? []) })),
    };
    const saysWhich = (s: Shipment) => !!(s.merchant?.trim() || s.orderNumber?.trim() || s.items.length > 0
      || s.parcels.some((p) => p.carrier?.trim() || p.trackingNumber?.trim() || p.items.length > 0));
    return saysWhich(card) && !saysWhich(result) ? null : result;
  }
  return shown;
}

/**
 * The card as it is shown, or null when it is not drawn: drops any sender text
 * naming another domain or unexpected characters, and drops legs, seats or
 * items that lost their identifying text.
 */
export function cardForDisplay<T extends StructuredCard>(card: T, senderDomain: string): T | null {
  return withoutLostParts(card, textForDisplay(card, senderDomain) as T) as T | null;
}
