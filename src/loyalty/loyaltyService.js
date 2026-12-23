import { getTier } from '../accounts/membership.js';

const POINTS_PER_USD = 100; // 100 points == 1 USD of account credit on redemption.

// Loyalty program over a LoyaltyLedger and the shared AccountStore. Points are
// earned on confirmed bookings (base trip total times the tier multiplier) and
// redeemed for account credit. The member's running balance lives on the user
// record; the ledger keeps the per-transaction history.
export class LoyaltyService {
  constructor({ ledger, accountStore, transaction = null } = {}) {
    this.stores = { accounts: accountStore, ledger };
    // A balance and its ledger entry change together or not at all. The default
    // is for the in-memory stores, whose writes cannot fail part way.
    this.transaction = transaction ?? ((fn) => fn(this.stores));
  }

  // Award points for a confirmed order. `owner` is the order's principal; only
  // signed-in members (user:<id>) earn. Returns null for anonymous/API callers,
  // a vanished user, or a non-positive award. Pass `tx` to join a transaction
  // the caller already holds.
  async earnForBooking(owner, order, tx = null) {
    const userId = userIdOf(owner);
    if (!userId) return null;
    return this.within(tx, async ({ accounts, ledger }) => {
      const user = await accounts.get(userId);
      if (!user) return null;
      const base = Math.round(numberOr(order?.price?.total ?? order?.total, 0));
      const points = base * multiplierFor(user.tier);
      if (points <= 0) return null;
      const { loyaltyPoints: balanceAfter } = await accounts.addPoints(userId, points);
      const transaction = await ledger.record({ owner: userId, type: 'earn', points, reason: `Booking ${order.id}`, orderId: order.id, balanceAfter });
      return { points, balance: balanceAfter, transaction };
    });
  }

  // Claw back points awarded for an order that is being cancelled, so a
  // book-then-cancel loop cannot mint free credit. Floors the balance at zero.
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

  async redeem(user, points) {
    if (!Number.isInteger(points) || points <= 0) {
      throw badRequest('Redeem a positive whole number of points');
    }
    return this.transaction(async ({ accounts, ledger }) => {
      const updated = await accounts.spendPoints(user.id, points);
      if (!updated) throw badRequest('You do not have enough points to redeem that amount');
      const balanceAfter = updated.loyaltyPoints;
      const transaction = await ledger.record({ owner: user.id, type: 'redeem', points, reason: 'Redeemed for account credit', balanceAfter });
      return { balance: balanceAfter, creditUsd: round2(points / POINTS_PER_USD), transaction };
    });
  }

  async summary(user) {
    return {
      balance: user.loyaltyPoints ?? 0,
      multiplier: multiplierFor(user.tier),
      pointsPerUsd: POINTS_PER_USD,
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

function numberOr(value, fallback) {
  return Number.isFinite(value) ? value : fallback;
}

function round2(value) {
  return Math.round(value * 100) / 100;
}

function badRequest(message) {
  const err = new Error(message);
  err.statusCode = 400;
  return err;
}
