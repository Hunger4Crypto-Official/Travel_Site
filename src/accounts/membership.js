// Membership tier catalog for the travel club. Zero dependencies.
// Tiers are ordered cheapest first so the array index doubles as the rank.
// `benefits` is what a member reads before paying: list only what the code does
// today (loyaltyMultiplier, and the fee waiver in BookingService.serviceFee).

export const TIERS = [
  {
    id: 'free',
    name: 'Explorer',
    priceMonthlyUsd: 0,
    loyaltyMultiplier: 1,
    benefits: [
      'Compare all providers for the lowest all-in price',
      'Price alerts and saved searches',
      'Honest, no fake urgency pricing'
    ]
  },
  {
    id: 'silver',
    name: 'Voyager',
    priceMonthlyUsd: 9.99,
    loyaltyMultiplier: 2,
    benefits: [
      'Everything in Explorer',
      '2x loyalty points on bookings made here'
    ]
  },
  {
    id: 'gold',
    name: 'Globetrotter',
    priceMonthlyUsd: 24.99,
    loyaltyMultiplier: 3,
    benefits: [
      'Everything in Voyager',
      '3x loyalty points on bookings made here',
      'No service fee on bookings made here'
    ]
  }
];

// Return the tier object for an id, or null when the id is unknown.
export function getTier(id) {
  return TIERS.find((tier) => tier.id === id) ?? null;
}

// Rank a tier by its position in TIERS (free=0, silver=1, gold=2).
// Unknown or free ids rank 0; higher numbers are better tiers.
export function tierRank(id) {
  const index = TIERS.findIndex((tier) => tier.id === id);
  return index === -1 ? 0 : index;
}

// The tier's benefits list, or an empty array for an unknown id.
export function benefitsFor(tierId) {
  const tier = getTier(tierId);
  return tier === null ? [] : tier.benefits;
}

// The tier every new account starts on.
export function defaultTierId() {
  return 'free';
}
