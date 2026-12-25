import { describe, expect, it } from 'vitest';
import { activeFromOverride, composeSenderAddress, draftSender } from '../compose-sender';
import type { Identity } from '../../api/types';

const identity: Identity = { id: 'i1', name: 'Ada Lovelace', email: 'ada@example.org', mayDelete: true };
const override = { name: 'Support', email: 'support@example.org' };

describe('composeSenderAddress', () => {
  it('writes the custom From and keeps the identity as envelope sender', () => {
    expect(composeSenderAddress(identity, { fromOverride: override, customFromEnabled: true, subAddressTag: '' })).toEqual({
      from: { name: 'Support', email: 'support@example.org' },
      envelopeMailFrom: 'ada@example.org',
    });
  });

  it('sends from the identity when the organisation turned custom From off', () => {
    expect(composeSenderAddress(identity, { fromOverride: override, customFromEnabled: false, subAddressTag: '' })).toEqual({
      from: { name: 'Ada Lovelace', email: 'ada@example.org' },
      envelopeMailFrom: undefined,
    });
  });

  it('keeps the sub-address tag when custom From is off', () => {
    const { from, envelopeMailFrom } = composeSenderAddress(identity, {
      fromOverride: override, customFromEnabled: false, subAddressTag: 'shop', subAddressDelimiter: '+',
    });
    expect(from).toEqual({ name: 'Ada Lovelace', email: 'ada+shop@example.org' });
    expect(envelopeMailFrom).toBe('ada@example.org');
  });
});

describe('activeFromOverride', () => {
  it('drops an override when custom From is off', () => {
    expect(activeFromOverride(override, true)).toBe(override);
    expect(activeFromOverride(override, false)).toBeNull();
    expect(activeFromOverride(null, true)).toBeNull();
  });
});

describe('draftSender', () => {
  const other: Identity = { id: 'i2', name: 'Ada', email: 'ada@other.example', mayDelete: true };
  const on = { customFromEnabled: true, subAddressingEnabled: true, subAddressDelimiter: '+' };
  const reopened = (email: string, name: string, opts = on) => {
    const sender = draftSender([other, identity], { email, name }, opts);
    const from = composeSenderAddress([other, identity].find((i) => i.id === sender.identityId) ?? other, {
      fromOverride: sender.fromOverride ?? null,
      customFromEnabled: opts.customFromEnabled,
      subAddressTag: sender.subAddressTag ?? '',
      subAddressDelimiter: opts.subAddressDelimiter,
    }).from.email;
    return { ...sender, from };
  };

  it('keeps the tag of a saved From', () => {
    expect(reopened('ada+shop@example.org', 'Ada Lovelace')).toMatchObject({
      identityId: 'i1', subAddressTag: 'shop', from: 'ada+shop@example.org',
    });
    expect(reopened('ada-shop@example.org', 'Ada Lovelace', { ...on, subAddressDelimiter: '-' }))
      .toMatchObject({ identityId: 'i1', subAddressTag: 'shop', from: 'ada-shop@example.org' });
  });

  it('keeps a custom From, sent through an identity of its domain', () => {
    expect(reopened('orders@example.org', 'Orders')).toEqual({
      identityId: 'i1', fromOverride: { name: 'Orders', email: 'orders@example.org' }, from: 'orders@example.org',
    });
  });

  it('adds nothing to the address of an identity', () => {
    expect(draftSender([other, identity], { email: 'Ada@example.org', name: 'Ada Lovelace' }, on)).toEqual({ identityId: 'i1' });
  });

  it('brings back nothing the organisation turned off', () => {
    const off = { customFromEnabled: false, subAddressingEnabled: false, subAddressDelimiter: '+' };
    expect(draftSender([other, identity], { email: 'orders@example.org' }, off)).toEqual({ identityId: null });
    expect(draftSender([other, identity], { email: 'ada+shop@example.org' }, off)).toEqual({ identityId: 'i1' });
  });
});
