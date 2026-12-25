import { describe, it, expect } from 'vitest';
import {
  parseVCard,
  generateVCard,
  contactToVCard,
  detectDuplicates,
} from '../vcard';
import { formatAddress } from '../contact-utils';
import { contactToWire } from '../contact-wire';
import type { ContactAddress, ContactCard } from '../../api/types';

describe('parseVCard', () => {
  it('keeps FN as name.full so the written card carries the mandatory FN (#430)', () => {
    const fnOnly = parseVCard('BEGIN:VCARD\r\nVERSION:3.0\r\nFN:John Doe\r\nEND:VCARD');
    expect(fnOnly[0].name?.full).toBe('John Doe');

    // FN before N: N replaces the components but must keep full.
    const fnFirst = parseVCard('BEGIN:VCARD\r\nVERSION:3.0\r\nFN:Dr. John Doe Jr.\r\nN:Doe;John;;;\r\nEND:VCARD');
    expect(fnFirst[0].name?.full).toBe('Dr. John Doe Jr.');

    // N before FN: FN fills full on the existing name.
    const nFirst = parseVCard('BEGIN:VCARD\r\nVERSION:3.0\r\nN:Doe;John;;;\r\nFN:Dr. John Doe Jr.\r\nEND:VCARD');
    expect(nFirst[0].name?.full).toBe('Dr. John Doe Jr.');
    expect(nFirst[0].name?.components?.find((c) => c.kind === 'given')?.value).toBe('John');
  });

  it('derives name.full from N when a card has no FN (#430)', () => {
    const [card] = parseVCard('BEGIN:VCARD\r\nVERSION:3.0\r\nN:Doe;John;Q;Dr.;Jr.\r\nEND:VCARD');
    expect(card.name?.full).toBe('Dr. John Q Doe Jr.');
  });

  it('parses a basic 3.0 card with name, email, and phone', () => {
    const vcf = [
      'BEGIN:VCARD',
      'VERSION:3.0',
      'FN:Jane Doe',
      'N:Doe;Jane;;;',
      'EMAIL;TYPE=WORK:jane@example.com',
      'TEL;TYPE=CELL:+1-555-0100',
      'END:VCARD',
    ].join('\r\n');

    const [card] = parseVCard(vcf);
    expect(card).toBeTruthy();
    const emails = Object.values(card.emails ?? {});
    expect(emails[0].address).toBe('jane@example.com');
    expect(emails[0].contexts).toEqual({ work: true });
    const phones = Object.values(card.phones ?? {});
    expect(phones[0].number).toBe('+1-555-0100');
    // CELL is "mobile" in RFC 9553; "cell" is no JSContact feature.
    expect(phones[0].features).toEqual({ mobile: true });
    const given = card.name?.components?.find((c) => c.kind === 'given')?.value;
    const surname = card.name?.components?.find((c) => c.kind === 'surname')?.value;
    expect(given).toBe('Jane');
    expect(surname).toBe('Doe');
  });

  it('parses multiple cards in one file', () => {
    const vcf = [
      'BEGIN:VCARD', 'VERSION:3.0', 'FN:A', 'EMAIL:a@x.com', 'END:VCARD',
      'BEGIN:VCARD', 'VERSION:3.0', 'FN:B', 'EMAIL:b@x.com', 'END:VCARD',
    ].join('\r\n');
    expect(parseVCard(vcf)).toHaveLength(2);
  });

  it('unfolds folded lines and decodes escaped values', () => {
    const vcf = [
      'BEGIN:VCARD',
      'VERSION:3.0',
      'FN:Long Name',
      'NOTE:line one\\nline two\\, still going',
      'END:VCARD',
    ].join('\r\n');
    const [card] = parseVCard(vcf);
    const note = Object.values(card.notes ?? {})[0]?.note;
    expect(note).toBe('line one\nline two, still going');
  });

  it('decodes the escaped colons Google Contacts writes (#1438)', () => {
    const vcf = [
      'BEGIN:VCARD',
      'VERSION:3.0',
      'FN:Test Example',
      'NOTE:Reference\\: fictional value\\nSecond line\\, with comma\\; and semicolon',
      'END:VCARD',
    ].join('\r\n');
    const [card] = parseVCard(vcf);
    expect(Object.values(card.notes ?? {})[0]?.note).toBe(
      'Reference: fictional value\nSecond line, with comma; and semicolon',
    );
  });

  it('keeps an escaped backslash literal when an escapable character follows', () => {
    const vcf = [
      'BEGIN:VCARD',
      'VERSION:3.0',
      'FN:Paths',
      'NOTE:C:\\\\new\\\\:dir\\\\\\:x\\\\\\\\',
      'END:VCARD',
    ].join('\r\n');
    const [card] = parseVCard(vcf);
    expect(Object.values(card.notes ?? {})[0]?.note).toBe('C:\\new\\:dir\\:x\\\\');
  });

  it('parses CATEGORIES into keywords', () => {
    const vcf = 'BEGIN:VCARD\r\nVERSION:3.0\r\nFN:Tagged\r\nEMAIL:t@x.com\r\nCATEGORIES:Friends,VIP\r\nEND:VCARD';
    const [card] = parseVCard(vcf);
    expect(card.keywords).toEqual({ Friends: true, VIP: true });
  });

  it('skips cards with neither a name nor an email', () => {
    const vcf = 'BEGIN:VCARD\r\nVERSION:3.0\r\nNOTE:orphan\r\nEND:VCARD';
    expect(parseVCard(vcf)).toHaveLength(0);
  });

  it('strips mailto:/tel: URI schemes', () => {
    const vcf = 'BEGIN:VCARD\r\nVERSION:4.0\r\nFN:U\r\nEMAIL:mailto:u@x.com\r\nTEL:tel:+15550111\r\nEND:VCARD';
    const [card] = parseVCard(vcf);
    expect(Object.values(card.emails ?? {})[0].address).toBe('u@x.com');
    expect(Object.values(card.phones ?? {})[0].number).toBe('+15550111');
  });
});

describe('generateVCard', () => {
  it('round-trips name and email through parse → generate → parse', () => {
    const original = 'BEGIN:VCARD\r\nVERSION:3.0\r\nFN:Jane Doe\r\nN:Doe;Jane;;;\r\nEMAIL;TYPE=WORK:jane@example.com\r\nEND:VCARD';
    const [parsed] = parseVCard(original);
    const generated = generateVCard([parsed]);
    expect(generated).toContain('FN:Jane Doe');
    expect(generated).toContain('EMAIL;TYPE=WORK:jane@example.com');

    const [reparsed] = parseVCard(generated);
    expect(Object.values(reparsed.emails ?? {})[0].address).toBe('jane@example.com');
  });

  it('contactToVCard emits a single BEGIN/END block', () => {
    const card: ContactCard = {
      id: 'c1',
      addressBookIds: {},
      name: { full: 'Solo', components: [{ kind: 'given', value: 'Solo' }] },
      emails: { e0: { address: 'solo@x.com' } },
    };
    const out = contactToVCard(card);
    expect(out.match(/BEGIN:VCARD/g)).toHaveLength(1);
    expect(out.match(/END:VCARD/g)).toHaveLength(1);
  });

  // #1407: what Apple Contacts, Google and Outlook expect of a vCard 4.0.
  describe('vCard 4.0 (#1407)', () => {
    const card: ContactCard = {
      id: 'c1',
      addressBookIds: {},
      uid: 'abc-123',
      updated: '2026-10-29T08:15:00Z',
      name: { components: [{ kind: 'given', value: 'Jane' }, { kind: 'surname', value: 'Doe' }] },
      phones: {
        p1: { number: '+1 555 0100', features: { mobile: true } },
        p2: { number: '+1 555 0101', features: { cell: true } },
      },
      notes: { n1: { note: 'x'.repeat(200) } },
    };
    const out = generateVCard([card]);
    const lines = out.split('\r\n');

    it('says it is version 4.0 and ends every line with CRLF', () => {
      expect(lines.slice(0, 2)).toEqual(['BEGIN:VCARD', 'VERSION:4.0']);
      expect(out.endsWith('END:VCARD\r\n')).toBe(true);
      expect(out.replace(/\r\n/g, '')).not.toContain('\n');
    });

    it('writes N before FN', () => {
      expect(lines.indexOf('N:Doe;Jane;;;')).toBeGreaterThan(-1);
      expect(lines.indexOf('N:Doe;Jane;;;')).toBeLessThan(lines.indexOf('FN:Jane Doe'));
    });

    it('writes mobiles as CELL, never MOBILE', () => {
      expect(lines).toContain('TEL;TYPE=CELL:+1 555 0100');
      expect(lines).toContain('TEL;TYPE=CELL:+1 555 0101');
      expect(out).not.toContain('MOBILE');
    });

    it('marks a UID without a scheme as text and writes REV in the basic format', () => {
      expect(lines).toContain('UID;VALUE=text:abc-123');
      expect(lines).toContain('REV:20261029T081500Z');
    });

    it('folds lines longer than 75 octets', () => {
      expect(lines.every((line) => line.length <= 75)).toBe(true);
      expect(lines.some((line) => line.startsWith(' '))).toBe(true);
    });

    it('reads its own export back', () => {
      const [back] = parseVCard(out);
      expect(back.uid).toBe('abc-123');
      expect(Object.values(back.phones ?? {}).map((p) => p.features)).toEqual([{ mobile: true }, { mobile: true }]);
      expect(Object.values(back.notes ?? {})[0]?.note).toBe('x'.repeat(200));
    });
  });
});

describe('a TYPE written several times', () => {
  it('keeps every type, as Apple exports them', () => {
    const [card] = parseVCard([
      'BEGIN:VCARD', 'VERSION:3.0', 'FN:Test Person',
      'TEL;type=CELL;type=VOICE;type=pref:+1',
      'URL;type=WORK;type=pref:https://example.com',
      'X-SOCIALPROFILE;type=twitter;type=pref:https://example.com/x',
      'PHOTO;ENCODING=b;TYPE=PNG;TYPE=pref:AAAA',
      'END:VCARD',
    ].join('\r\n'));
    expect(card.phones?.p0).toMatchObject({ features: { mobile: true, voice: true }, pref: 1 });
    expect(card.onlineServices?.u0).toMatchObject({ contexts: { work: true }, pref: 1 });
    expect(card.onlineServices?.u0.label).toBeUndefined();
    expect(card.onlineServices?.u1).toMatchObject({ service: 'twitter', pref: 1 });
    expect(card.media?.m0.mediaType).toBe('image/png');
  });
});

describe('escaped separators inside a value', () => {
  it('keeps names, company, address, categories and pronouns as they were after export and import', () => {
    const card: ContactCard = {
      id: 'c1',
      addressBookIds: {},
      name: { components: [{ kind: 'given', value: 'A;B' }, { kind: 'surname', value: 'C\\' }], isOrdered: true },
      organizations: { o0: { name: 'Example; Inc', units: [{ name: 'R;D' }] } },
      addresses: { a0: { street: 'Main St 1; Floor 2', locality: 'Town, North' } },
      keywords: { 'a,b': true, c: true },
      speakToAs: { pronouns: { p0: { pronouns: 'they; them' } } },
    };
    const [read] = parseVCard(generateVCard([card]));
    expect(read.name?.components).toEqual(card.name?.components);
    expect(read.organizations?.o0).toEqual(card.organizations?.o0);
    expect(read.addresses?.a0).toMatchObject({ street: 'Main St 1; Floor 2', locality: 'Town, North' });
    expect(read.keywords).toEqual({ 'a,b': true, c: true });
    expect(read.speakToAs?.pronouns?.p0?.pronouns).toBe('they; them');
  });
});

describe('the P.O. box and apartment of an address', () => {
  it('are imported with the other parts', () => {
    const [card] = parseVCard('BEGIN:VCARD\r\nVERSION:3.0\r\nFN:Max\r\nADR:Postfach 1234;Apt 5;Hauptstr. 1;Berlin;;10115;Germany\r\nEND:VCARD');
    const address = Object.values(contactToWire(card, 'create').addresses as Record<string, { components: unknown }>)[0];
    expect(address.components).toEqual([
      { kind: 'postOfficeBox', value: 'Postfach 1234' },
      { kind: 'name', value: 'Hauptstr. 1' },
      { kind: 'apartment', value: 'Apt 5' },
      { kind: 'locality', value: 'Berlin' },
      { kind: 'postcode', value: '10115' },
      { kind: 'country', value: 'Germany' },
    ]);
    expect(formatAddress(card.addresses!.a0)).toBe('Postfach 1234, Hauptstr. 1, Apt 5, Berlin 10115, Germany');
  });

  it('are exported, as are the floor and an address held as text', () => {
    const address = (a: ContactAddress) => contactToVCard({
      id: 'c', addressBookIds: {}, name: { components: [{ kind: 'given', value: 'Max' }], isOrdered: true }, addresses: { a0: a },
    });
    expect(address({
      components: [
        { kind: 'name', value: 'Hauptstr.' }, { kind: 'number', value: '1' }, { kind: 'floor', value: '3. OG' }, { kind: 'apartment', value: 'Apt 5' },
        { kind: 'postOfficeBox', value: 'Postfach 1234' }, { kind: 'locality', value: 'Berlin' },
      ],
    })).toContain('\r\nADR:Postfach 1234;Apt 5;1 Hauptstr.\\, 3. OG;Berlin;;;\r\n');
    const full = 'c/o "Muster": Hauptstr. 1;\n10115 Berlin';
    expect(parseVCard(address({ full }))[0].addresses?.a0.fullAddress).toBe(full);
  });
});

describe('detectDuplicates', () => {
  const existing: ContactCard[] = [
    { id: 'x1', addressBookIds: {}, emails: { e0: { address: 'dupe@x.com' } } },
  ];

  it('flags an incoming contact that shares an email (case-insensitive)', () => {
    const incoming: ContactCard[] = [
      { id: 'i0', addressBookIds: {}, emails: { e0: { address: 'fresh@x.com' } } },
      { id: 'i1', addressBookIds: {}, emails: { e0: { address: 'DUPE@x.com' } } },
    ];
    const dupes = detectDuplicates(existing, incoming);
    expect(dupes.has(0)).toBe(false);
    expect(dupes.get(1)).toBe('x1');
  });

  it('returns an empty map when nothing overlaps', () => {
    const incoming: ContactCard[] = [
      { id: 'i0', addressBookIds: {}, emails: { e0: { address: 'new@x.com' } } },
    ];
    expect(detectDuplicates(existing, incoming).size).toBe(0);
  });
});

describe('anniversary dates (issue #224)', () => {
  const parseOne = (...props: string[]) =>
    parseVCard(['BEGIN:VCARD', 'VERSION:4.0', 'FN:Test Person', ...props, 'END:VCARD'].join('\r\n'))[0];

  it('parses BDAY into a structured PartialDate, not a raw string', () => {
    // JSContact rejects a string date, which is why imported birthdays used
    // to disappear once they reached the server.
    const card = parseOne('BDAY:19850412');
    const birth = Object.values(card.anniversaries || {}).find((a) => a.kind === 'birth');
    expect(birth?.date).toEqual({ year: 1985, month: 4, day: 12 });
  });

  it.each([
    ['BDAY:1985-04-12', { year: 1985, month: 4, day: 12 }],
    ['BDAY:19850412T232050Z', { year: 1985, month: 4, day: 12 }],
    ['BDAY:1985-04-12T00:00:00Z', { year: 1985, month: 4, day: 12 }],
    ['BDAY:--0412', { month: 4, day: 12 }],
    ['BDAY:--04-12', { month: 4, day: 12 }],
    ['BDAY:--04', { month: 4 }],
    ['BDAY:---12', { day: 12 }],
    ['BDAY:1985-04', { year: 1985, month: 4 }],
    ['BDAY:1985', { year: 1985 }],
  ])('parses %s', (prop, expected) => {
    const card = parseOne(prop);
    expect(Object.values(card.anniversaries || {})[0]?.date).toEqual(expected);
  });

  it.each([
    'BDAY;VALUE=text:circa 1800',
    'BDAY:not-a-date',
    'BDAY:1985-13-01',
    'BDAY:',
  ])('drops the unrepresentable date in %s', (prop) => {
    expect(parseOne(prop).anniversaries).toBeUndefined();
  });

  it('leaves out the placeholder year of a birthday from an iPhone', () => {
    const [card] = parseVCard('BEGIN:VCARD\r\nVERSION:3.0\r\nFN:Max\r\nBDAY;X-APPLE-OMIT-YEAR=1604:1604-03-12\r\nEND:VCARD');
    expect(Object.values(card.anniversaries!)[0].date).toEqual({ month: 3, day: 12 });
  });

  it('keeps BDAY and ANNIVERSARY side by side instead of overwriting', () => {
    const card = parseOne('ANNIVERSARY:20100601', 'BDAY:19850412');
    const kinds = Object.values(card.anniversaries || {}).map((a) => a.kind);
    expect(kinds).toEqual(expect.arrayContaining(['wedding', 'birth']));
    expect(Object.keys(card.anniversaries || {})).toHaveLength(2);
  });

  it('keeps a birthplace or place of death without its date in the notes', () => {
    const card = parseOne('ANNIVERSARY:20100601', 'BIRTHPLACE:Berlin', 'DEATHPLACE:Rome');
    expect(Object.values(card.anniversaries || {})).toEqual([
      { kind: 'wedding', date: { year: 2010, month: 6, day: 1 } },
    ]);
    expect(Object.values(card.notes || {})).toEqual([{ note: 'Birthplace: Berlin' }, { note: 'Place of death: Rome' }]);
  });

  it('joins the lines of a quoted-printable note in the short form', () => {
    const card = parseOne('NOTE;QUOTED-PRINTABLE:first=0D=0A=', 'second half =', 'and the end');
    expect(Object.values(card.notes ?? {})).toEqual([{ note: 'first\r\nsecond half and the end' }]);
  });

  it('keeps an inline PGP key with its type through an export', () => {
    for (const line of ['KEY;ENCODING=b;TYPE=PGP:mQENBF+/AAA=', 'KEY;PGP;ENCODING=BASE64:mQENBF+/AAA=']) {
      const parsed = parseOne(line);
      const key = { uri: 'data:application/pgp-keys;base64,mQENBF+/AAA=', mediaType: 'application/pgp-keys' };
      expect(parsed.cryptoKeys).toEqual({ k0: key });
      expect(parseVCard(generateVCard([parsed]))[0].cryptoKeys).toEqual({ k0: key });
    }
  });

  it('round-trips a birthday through generateVCard', () => {
    const exported = generateVCard([parseOne('BDAY:19850412')]);
    expect(exported).toContain('BDAY:19850412');
    const reparsed = parseVCard(exported)[0];
    expect(Object.values(reparsed.anniversaries || {})[0]?.date).toEqual({
      year: 1985, month: 4, day: 12,
    });
  });

  it.each([
    ['BDAY:--0412', { month: 4, day: 12 }],
    ['BDAY:--04', { month: 4 }],
    ['BDAY:---12', { day: 12 }],
  ])('round-trips a birthday without a year (%s)', (line, date) => {
    const exported = generateVCard([parseOne(line)]);
    expect(exported).toContain(`${line}\r\n`);
    expect(Object.values(parseVCard(exported)[0].anniversaries || {})[0]?.date).toEqual(date);
  });

  it('exports an unclassified anniversary as X-ABDATE and reads it back', () => {
    const card: ContactCard = {
      id: 'c-other',
      addressBookIds: {},
      name: { components: [{ kind: 'given', value: 'Ann' }] },
      anniversaries: { a0: { kind: 'other', date: { year: 2015, month: 9, day: 20 } } },
    };
    const exported = generateVCard([card]);
    expect(exported).toContain('X-ABDATE:20150920');
    const reparsed = parseVCard(exported)[0];
    expect(Object.values(reparsed.anniversaries || {})).toEqual([
      { kind: 'other', date: { year: 2015, month: 9, day: 20 } },
    ]);
  });
});

describe('vendor extensions (issue #224)', () => {
  const parseOne = (...props: string[]) =>
    parseVCard(['BEGIN:VCARD', 'VERSION:3.0', 'FN:Test Person', ...props, 'END:VCARD'].join('\r\n'))[0];

  it('imports X-ANDROID-CUSTOM nicknames', () => {
    const card = parseOne('X-ANDROID-CUSTOM:vnd.android.cursor.item/nickname;Bobby;1;;;;;;;;;;;;;');
    expect(Object.values(card.nicknames || {})).toEqual([{ name: 'Bobby' }]);
  });

  it('keeps every NICKNAME instead of overwriting the first', () => {
    const card = parseOne('NICKNAME:JD', 'NICKNAME:Johnny');
    expect(Object.values(card.nicknames || {})).toEqual([{ name: 'JD' }, { name: 'Johnny' }]);
  });

  it('imports X-ANDROID-CUSTOM contact events as anniversaries', () => {
    const card = parseOne(
      'X-ANDROID-CUSTOM:vnd.android.cursor.item/contact_event;1985-04-12;3;;;;;;;;;;;;;',
      'X-ANDROID-CUSTOM:vnd.android.cursor.item/contact_event;2010-06-01;1;;;;;;;;;;;;;',
    );
    expect(Object.values(card.anniversaries || {})).toEqual([
      { kind: 'birth', date: { year: 1985, month: 4, day: 12 } },
      { kind: 'wedding', date: { year: 2010, month: 6, day: 1 } },
    ]);
  });

  it('imports X-ANDROID-CUSTOM relations', () => {
    const card = parseOne('X-ANDROID-CUSTOM:vnd.android.cursor.item/relation;Jane Doe;14;;;;;;;;;;;;;');
    expect(card.relatedTo?.['Jane Doe']).toEqual({ relation: { spouse: true } });
  });

  it('imports Apple grouped X-ABDATE with its X-ABLABEL', () => {
    const card = parseOne(
      'item1.X-ABDATE:2010-06-01',
      'item1.X-ABLABEL:_$!<Anniversary>!$_',
      'item2.X-ABDATE:2015-09-20',
      'item2.X-ABLABEL:First day at work',
    );
    expect(Object.values(card.anniversaries || {})).toEqual([
      { kind: 'wedding', date: { year: 2010, month: 6, day: 1 } },
      { kind: 'other', date: { year: 2015, month: 9, day: 20 } },
    ]);
  });

  it('applies a grouped X-ABLABEL to the property it labels', () => {
    const card = parseOne(
      'item1.TEL;TYPE=VOICE:+1-555-0100',
      'item1.X-ABLABEL:Ski cabin',
      'item2.EMAIL:side@example.com',
      'item2.X-ABLABEL:_$!<Other>!$_',
    );
    expect(card.phones?.p0?.label).toBe('Ski cabin');
    expect(card.emails?.e0?.label).toBe('Other');
  });

  it('still parses grouped properties that carry no label', () => {
    const card = parseOne('item1.EMAIL;TYPE=INTERNET:grouped@example.com');
    expect(card.emails?.e0?.address).toBe('grouped@example.com');
    expect(card.emails?.e0?.label).toBeUndefined();
  });

  it('imports X-ABRELATEDNAMES and X-SPOUSE as relations', () => {
    const card = parseOne(
      'item1.X-ABRELATEDNAMES:Sam Smith',
      'item1.X-ABLABEL:_$!<Brother>!$_',
      'X-SPOUSE:Alex Smith',
    );
    expect(card.relatedTo?.['Sam Smith']).toEqual({ relation: { sibling: true } });
    expect(card.relatedTo?.['Alex Smith']).toEqual({ relation: { spouse: true } });
  });

  it('imports X- instant-messaging handles as online services', () => {
    const card = parseOne('X-SKYPE-USERNAME:jdoe', 'X-TWITTER:https://twitter.com/jdoe');
    const services = Object.values(card.onlineServices || {});
    expect(services).toEqual(expect.arrayContaining([
      expect.objectContaining({ service: 'Skype', uri: 'jdoe', user: 'jdoe' }),
      expect.objectContaining({ service: 'Twitter', uri: 'https://twitter.com/jdoe' }),
    ]));
    expect(services.find((s) => s.service === 'Twitter')?.user).toBeUndefined();
  });

  it('imports X-GENDER and round-trips X-MAIDENNAME', () => {
    const card = parseOne('N:Smith;Jane;;;', 'X-GENDER:Female', 'X-MAIDENNAME:Brown');
    expect(card.speakToAs?.grammaticalGender).toBe('feminine');
    expect(card.name?.components).toEqual(
      expect.arrayContaining([{ kind: 'surname2', value: 'Brown' }]),
    );

    const reparsed = parseVCard(generateVCard([card]))[0];
    expect(reparsed.name?.components).toEqual(
      expect.arrayContaining([{ kind: 'surname2', value: 'Brown' }]),
    );
  });

  it('leaves unknown X- properties alone', () => {
    const card = parseOne('X-SOMETHING-ELSE:whatever');
    expect(card.onlineServices).toBeUndefined();
    expect(card.notes).toBeUndefined();
  });
});

describe('own labels', () => {
  it('stay with their e-mail address, number, address and link after export and import', () => {
    const card: ContactCard = {
      id: 'c', addressBookIds: {},
      name: { components: [{ kind: 'given', value: 'Max' }], isOrdered: true },
      emails: { e0: { address: 'a@example.org', label: 'Verein, alt' }, e1: { address: 'b@example.org' } },
      phones: { p0: { number: '+49301', label: 'Ferienhaus' } },
      addresses: { a0: { street: 'Seestr. 1', label: 'Ferienhaus' } },
      onlineServices: { u0: { uri: 'https://example.org', label: 'Blog' }, u1: { uri: 'xmpp:a@example.org', service: 'Jabber', label: 'Spiele' } },
    };
    const [read] = parseVCard(generateVCard([card]));
    expect(Object.values(read.emails!).map((e) => e.label)).toEqual(['Verein, alt', undefined]);
    expect(read.phones?.p0).toMatchObject({ number: '+49301', label: 'Ferienhaus' });
    expect(read.addresses?.a0).toMatchObject({ street: 'Seestr. 1', label: 'Ferienhaus' });
    expect(Object.values(read.onlineServices!).map((s) => s.label)).toEqual(['Blog', 'Spiele']);
  });
});

describe('organization-only cards (issue #701)', () => {
  it('keeps a vCard that has only an organization name', () => {
    const parsed = parseVCard([
      'BEGIN:VCARD',
      'VERSION:4.0',
      'KIND:org',
      'ORG:Acme Corp',
      'TEL:+1-555-0100',
      'END:VCARD',
    ].join('\r\n'));

    expect(parsed).toHaveLength(1);
    expect(parsed[0].kind).toBe('org');
    expect(parsed[0].organizations?.o0.name).toBe('Acme Corp');
  });

  it('uses the organization name as FN for organization cards', () => {
    const contact: ContactCard = {
      id: 'c4',
      addressBookIds: {},
      kind: 'org',
      organizations: { o0: { name: 'Acme Corp' } },
    };
    const vcf = generateVCard([contact]);
    expect(vcf).toContain('KIND:org');
    expect(vcf).toContain('FN:Acme Corp');
    expect(vcf).toContain('ORG:Acme Corp');
    expect(parseVCard(vcf)).toHaveLength(1);
  });
});

describe('a department without an organization', () => {
  it('stays the department after export and import', () => {
    const card: ContactCard = { id: 'c1', addressBookIds: {}, organizations: { o0: { units: [{ name: 'Sales' }] } } };
    const [read] = parseVCard(generateVCard([card]));
    expect(read.organizations?.o0.name).toBeUndefined();
    expect(read.organizations?.o0.units).toEqual([{ name: 'Sales' }]);
  });
});

describe('MEMBER export', () => {
  const group = (members: Record<string, boolean>): ContactCard => ({
    id: 'g1',
    addressBookIds: {},
    kind: 'group',
    name: { full: 'Team' },
    members,
  });

  it('writes a member key that is already a URI as it is', () => {
    // Groups made in the app key members by uid (urn:uuid:); CardDAV groups
    // keep whatever MEMBER value the client sent.
    const vcf = generateVCard([group({ 'urn:uuid:0f3c9d2e': true, 'mailto:ann@example.com': true })]);
    const lines = vcf.split('\r\n');
    expect(lines).toContain('MEMBER:urn:uuid:0f3c9d2e');
    expect(lines).toContain('MEMBER:mailto:ann@example.com');
    expect(vcf).not.toContain('urn:uuid:urn:uuid:');
  });

  it('prefixes a bare key with urn:uuid:', () => {
    expect(generateVCard([group({ '0f3c9d2e': true, gone: false })]).split('\r\n').filter((l) => l.startsWith('MEMBER:')))
      .toEqual(['MEMBER:urn:uuid:0f3c9d2e']);
  });

  it('round-trips members through import and export', () => {
    const [parsed] = parseVCard([
      'BEGIN:VCARD',
      'VERSION:3.0',
      'FN:Team',
      'KIND:group',
      'MEMBER:urn:uuid:member-1',
      'MEMBER:mailto:ann@example.com',
      'END:VCARD',
    ].join('\r\n'));
    const [reparsed] = parseVCard(generateVCard([parsed]));
    expect(reparsed.members).toEqual(parsed.members);
    expect(generateVCard([parsed])).toContain('MEMBER:urn:uuid:member-1');
  });
});

describe('photo export', () => {
  const withMedia = (media: ContactCard['media']): ContactCard => ({
    id: 'c1', addressBookIds: {}, name: { full: 'Carol' }, media,
  });

  it('writes photos whose data: URI names no media type, as Stalwart 0.16 stores them', () => {
    const vcf = generateVCard([withMedia({
      a: { kind: 'photo', uri: 'data:;base64,AAAA', mediaType: 'image/png' },
      b: { kind: 'logo', uri: 'data:base64,BBBB', mediaType: 'image/jpeg' },
      c: { kind: 'photo', uri: 'data:image/jpeg;base64,CCCC' },
      d: { kind: 'photo', uri: 'data:;base64,DDDD' },
    })]);
    const lines = vcf.split('\r\n');
    expect(lines).toContain('PHOTO:data:image/png;base64,AAAA');
    expect(lines).toContain('LOGO:data:image/jpeg;base64,BBBB');
    expect(lines).toContain('PHOTO:data:image/jpeg;base64,CCCC');
    expect(lines).toContain('PHOTO:data:;base64,DDDD');
  });

  it('skips a Stalwart 1.0 blob photo that was not downloaded into the card', () => {
    const vcf = generateVCard([withMedia({ photo: { kind: 'photo', blobId: 'iavlkor1', mediaType: 'image/jpeg' } })]);
    expect(vcf).not.toContain('PHOTO');
    expect(vcf).toContain('FN:Carol');
  });
});
