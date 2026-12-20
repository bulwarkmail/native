// Port of webmail components/email/structured-mail/structured-mail-cards.tsx
// at a7f1b8725. App: links need no message id (the app has no plugin link hook).
import React from 'react';
import { View } from 'react-native';
import type { Email } from '../../../api/types';
import { cardForDisplay, cardSenderDomain } from '../../../lib/structured-mail/card-trust';
import type { Booking, StructuredCard } from '../../../lib/structured-mail/types';
import { EventCard, LodgingCard, RentalCarCard, RestaurantCard, TransportCard } from './booking-cards';
import { useCardStyles } from './card-parts';
import { ShipmentCard } from './shipment-card';

export interface StructuredMailCardsProps {
  /** Resolved cards from useStructuredMail; nothing renders for an empty list. */
  cards: StructuredCard[];
  /** Message the cards came from: its verified From domain labels each card and flags outbound links. */
  email?: Pick<Email, 'id'> & Partial<Pick<Email, 'from'>>;
  /** Explicit verified sender domain override (used when `email` is omitted in tests). */
  senderDomain?: string;
  /** Whether remote content may load for this message: product images show only then. */
  allowRemoteImages: boolean;
  /** Rendered in each booking card's action row ("Add to calendar"); nothing when undefined. */
  calendarActions?: (booking: Booking) => React.ReactNode;
}

/** The booking, parcel and order cards shown above an open message. */
export function StructuredMailCards({ cards, email, senderDomain: senderDomainProp, allowRemoteImages, calendarActions }: StructuredMailCardsProps) {
  const { styles } = useCardStyles();
  const senderDomain = senderDomainProp ?? cardSenderDomain(email?.from);
  const shown = React.useMemo(
    () => cards.flatMap((card) => cardForDisplay(card, senderDomain) ?? []),
    [cards, senderDomain],
  );
  if (shown.length === 0) return null;
  return (
    <View style={styles.list} testID="structured-mail-cards">
      {shown.map((card, i) => {
        const key = `${card.key}-${i}`;
        const props = { calendarActions, senderDomain };
        switch (card.kind) {
          case 'flight':
          case 'train':
          case 'bus':
            return <TransportCard key={key} booking={card} {...props} />;
          case 'lodging':
            return <LodgingCard key={key} booking={card} {...props} />;
          case 'rentalcar':
            return <RentalCarCard key={key} booking={card} {...props} />;
          case 'event':
            return <EventCard key={key} booking={card} {...props} />;
          case 'restaurant':
            return <RestaurantCard key={key} booking={card} {...props} />;
          case 'shipment':
            return <ShipmentCard key={key} shipment={card} allowRemoteImages={allowRemoteImages} senderDomain={senderDomain} />;
          default:
            return null;
        }
      })}
    </View>
  );
}
