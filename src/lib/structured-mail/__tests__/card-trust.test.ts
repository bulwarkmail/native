import { describe, expect, it } from 'vitest';
import {
  brandText,
  cardForDisplay,
  cardSenderDomain,
  isOutsideSender,
  namesOtherDomain,
} from '../card-trust';
import type { Shipment, TransportBooking } from '../types';

describe('cardSenderDomain and isOutsideSender', () => {
  it('extracts lowercase ASCII sender domain', () => {
    expect(cardSenderDomain([{ email: 'Orders@SHOP.EXAMPLE.' }])).toBe('shop.example');
    expect(cardSenderDomain([])).toBe('');
  });

  it('treats subdomains and same registrable domain as inside, other domains as outside', () => {
    expect(isOutsideSender('track.shop.example', 'mail.shop.example')).toBe(false);
    expect(isOutsideSender('www.airline.co.uk', 'bookings.airline.co.uk')).toBe(false);
    expect(isOutsideSender('dhl.de', 'outdoor-shop.example')).toBe(true);
    expect(isOutsideSender('shop.example', '')).toBe(true);
  });
});

describe('namesOtherDomain and brandText', () => {
  it('allows honest text and the sender domain, blocks other domains and look-alikes', () => {
    expect(namesOtherDomain('Lufthansa', 'lufthansa.com')).toBe(false);
    expect(namesOtherDomain('INV_DE_123', 'shop.example')).toBe(false);
    expect(namesOtherDomain('shop.example', 'shop.example')).toBe(false);
    expect(namesOtherDomain('pay.shop.example', 'shop.example')).toBe(false);
    expect(namesOtherDomain('evil.com', 'shop.example')).toBe(true);
    expect(namesOtherDomain('evil.c\u043em', 'shop.example')).toBe(true); // Cyrillic o
    expect(namesOtherDomain('\u0410\u041c\u0410Z\u041eN.\u0421\u041eM', 'shop.example')).toBe(true);
    expect(namesOtherDomain('evil\u202ecom', 'shop.example')).toBe(true); // bidi override
    expect(brandText('evil.com', 'shop.example')).toBeUndefined();
    expect(brandText('Outdoor Shop', 'shop.example')).toBe('Outdoor Shop');
  });
});

describe('cardForDisplay', () => {
  it('drops legs whose station name names another domain', () => {
    const flight: TransportBooking = {
      kind: 'flight',
      key: 'f1',
      source: 'json-ld',
      passengers: ['Alice', 'evil.com'],
      links: {},
      legs: [
        {
          departure: { at: { date: '2026-12-01', time: '10:00' }, place: { name: 'Frankfurt Airport', code: 'FRA' } },
          arrival: { at: { date: '2026-12-01', time: '12:00' }, place: { name: 'evil.com' } },
          seats: [{ seat: '12A', passenger: 'Alice' }],
        },
        {
          departure: { at: { date: '2026-12-02', time: '10:00' }, place: { name: 'Berlin', code: 'BER' } },
          seats: [{ seat: '14C', passenger: 'evil.com' }],
        },
      ],
    };
    const displayed = cardForDisplay(flight, 'airline.example');
    expect(displayed).not.toBeNull();
    expect(displayed!.passengers).toEqual(['Alice']);
    expect(displayed!.legs).toHaveLength(1);
    expect(displayed!.legs[0].departure.place.code).toBe('BER');
    expect(displayed!.legs[0].seats).toEqual([]);
  });

  it('drops a shipment card when every identifying text was stripped', () => {
    const shipment: Shipment = {
      kind: 'shipment',
      key: 's1',
      source: 'json-ld',
      merchant: 'evil.com',
      items: [{ name: 'phish.net' }],
      parcels: [],
    };
    expect(cardForDisplay(shipment, 'shop.example')).toBeNull();
  });
});
