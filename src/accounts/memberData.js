import { publicOrder } from '../booking/bookingService.js';
import { publicAlert } from '../engine/travelEngine.js';

// Who a kept booking belongs to once its member is gone.
export const DELETED_OWNER = 'deleted-member';
const DAY_MS = 86400000;

// Everything stored about one member, in one place: the copy they can download,
// and its deletion. A new store of member data has to be added to both.
//
// The one thing deletion keeps is the record of a real booking, which tax and
// refund rules need: what was booked, when, for how much, and the supplier's
// reference. Names and contact details are removed from it at once, it is no
// longer linked to anybody, and it goes after `retentionDays`.
export class MemberData {
  constructor({ accountService, storage, billingService = null, auditLog = null, retentionDays, now = () => Date.now() }) {
    this.accountService = accountService;
    this.storage = storage;
    this.billingService = billingService;
    this.auditLog = auditLog;
    this.retentionDays = retentionDays;
    this.now = now;
  }

  async export(user) {
    const principal = principalOf(user);
    const [orders, transactions, watches] = await Promise.all([
      this.storage.orders.list(principal), this.storage.ledger.list(user.id), this.storage.watches.list(principal)
    ]);
    return {
      exportedAt: new Date(this.now()).toISOString(),
      profile: { ...this.accountService.me(user), updatedAt: user.updatedAt },
      billing: { subscriptionId: user.subscriptionId ?? null, periodEnd: user.subscriptionPeriodEnd ?? null, stripeCustomerId: user.stripeCustomerId ?? null },
      orders: orders.map(publicOrder),
      loyalty: { balance: user.loyaltyPoints ?? 0, transactions },
      priceWatches: watches.map(publicAlert),
      activity: this.auditLog ? this.auditLog.list({ limit: Infinity }).filter(({ actor }) => actor === user.id || actor === principal) : []
    };
  }

  // Needs the password, so that a borrowed device cannot delete an account.
  async delete(user, password) {
    await this.accountService.confirmPassword(user, password);
    const principal = principalOf(user);
    if ((await this.storage.orders.list(principal)).some(unresolved)) {
      throw httpError(409, 'One of your bookings is still being confirmed or cancelled. Please finish that first, then delete your account.');
    }
    // If this fails the account stays, because it is what the member needs to stop the payments.
    await this.endSubscription(user);

    const bookingsKept = await this.storage.transaction(async ({ accounts, orders, ledger, idempotency, watches }) => {
      let kept = 0;
      for (const order of await orders.list(principal)) {
        if (order.live) {
          await orders.detach(order.id, DELETED_OWNER);
          kept += 1;
        } else {
          await orders.remove(order.id);
        }
      }
      await ledger.removeOwner(user.id);
      await idempotency.removeOwner(principal);
      await watches.removeOwner(principal);
      await accounts.remove(user.id);
      return kept;
    });
    return { deleted: true, bookingsKept };
  }

  async endSubscription(user) {
    if (!user.subscriptionId && !user.stripeCustomerId) return;
    if (!this.billingService) {
      if (!user.subscriptionId) return;
      throw Object.assign(httpError(503, 'Your membership cannot be ended right now because payments are switched off here. Nothing was deleted.'), { expose: true });
    }
    try {
      await this.billingService.cancel(user);
    } catch (err) {
      if (err.statusCode === 400) return; // there was no subscription to end
      throw Object.assign(httpError(502, 'We could not end your membership, so nothing was deleted. Please try again in a moment.'), { expose: true, cause: err });
    }
  }

  // Removes the kept bookings of deleted members once their time is up.
  purge() {
    return this.storage.orders.removeOlderThan(DELETED_OWNER, this.now() - this.retentionDays * DAY_MS);
  }
}

function principalOf(user) {
  return `user:${user.id}`;
}

function unresolved(order) {
  return order.live && (order.status === 'pending' || order.status === 'cancel_pending');
}

function httpError(statusCode, message) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}
