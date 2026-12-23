import { getTier } from '../accounts/membership.js';

// Loyalty program over a LoyaltyLedger and the shared AccountStore. Confirmed
// bookings earn one point per US dollar of the trip total, times the tier
// multiplier. The member's running balance lives on the user record; the ledger
// keeps the per-transaction history.
//
// Points cannot be spent yet: nothing in booking or billing would honor a
// credit. docs/going-live.md lists what redemption needs before it opens.
export class LoyaltyService {
  constructor({ ledger, accountStore, transaction = null, converter = null } = {}) {
    this.stores = { accounts: accountStore, ledger };
    this.converter = converter;
    // A balance and its ledger entry change together or not at all. The default
    // is for the in-memory stores, whose writes cannot fail part way.
    this.transaction = transaction ?? ((fn) => fn(this.stores));
  }

  // The value of a price in US dollars, or null when no exchange rate is
  // available. It can call out for rates, so never use it inside a transaction.
  async usdTotal(price) {
    const total = price?.total;
    const currency = typeof price?.currency === 'string' ? price.currency.toUpperCase() : null;
    if (!Number.isFinite(total) || !currency) return null;
    if (currency === 'USD') return total;
    if (!this.converter) return null;
    try {
      await this.converter.ensureRates();
    } catch {
      // Rates from an earlier call may still be loaded; convert() decides.
    }
    return this.converter.convert(total, currency, 'USD');
  }

  // Award points for a confirmed order, from order.usdTotal (see usdTotal above).
  // `owner` is the order's principal; only signed-in members (user:<id>) earn.
  // Returns null for anonymous/API callers, a vanished user, or a non-positive
  // award. Pass `tx` to join a transaction the caller already holds.
  async earnForBooking(owner, order, tx = null) {
    const userId = userIdOf(owner);
    if (!userId) return null;
    return this.within(tx, async ({ accounts, ledger }) => {
      const user = await accounts.get(userId);
      if (!user) return null;
      const points = Math.round(order?.usdTotal ?? 0) * multiplierFor(user.tier);
      if (points <= 0) return null;
      const { loyaltyPoints: balanceAfter } = await accounts.addPoints(userId, points);
      const transaction = await ledger.record({ owner: userId, type: 'earn', points, reason: `Booking ${order.id}`, orderId: order.id, balanceAfter });
      return { points, balance: balanceAfter, transaction };
    });
  }

  // Claw back points awarded for an order that is being cancelled, so a
  // book-then-cancel loop cannot mint free credit. The balance goes below zero
  // when those points were already spent; the next bookings make up for it.
  async reverseForBooking(owner, order, tx = null) {
    const userId = userIdOf(owner);
    const points = order?.loyaltyEarned || 0;
    if (!userId || points <= 0) return null;
    return this.within(tx, async ({ accounts, ledger }) => {
      const user = await accounts.addPoints(userId, -points);
      if (!user) return null;
      const balanceAfter = user.loyaltyPoints;
      const transaction = await ledger.record({ owner: userId, type: 'reverse', points, reason: `Cancelled ${order.id}`, orderId: order.id, balanceAfter });
      return { points, balance: balanceAfter, transaction };
    });
  }

  within(tx, fn) {
    return tx ? fn(tx) : this.transaction(fn);
  }

  async summary(user) {
    return {
      balance: user.loyaltyPoints ?? 0,
      multiplier: multiplierFor(user.tier),
      redemptionOpen: false,
      transactions: await this.stores.ledger.list(user.id)
    };
  }
}

function userIdOf(owner) {
  return typeof owner === 'string' && owner.startsWith('user:') ? owner.slice(5) : null;
}

function multiplierFor(tierId) {
  const tier = getTier(tierId);
  return tier ? tier.loyaltyMultiplier : 1;
}
