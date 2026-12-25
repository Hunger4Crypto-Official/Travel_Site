import { getTier, TIERS } from '../accounts/membership.js';
import { publicUser } from '../accounts/accountService.js';

// The subscription statuses that carry a paid tier. Everything else (past_due,
// unpaid, incomplete, paused, canceled) means the current period is not paid for.
const PAID_UP = new Set(['active', 'trialing']);
const OVER = new Set(['canceled', 'incomplete_expired']);
const NO_SUBSCRIPTION = { tier: 'free', subscriptionTier: null, subscriptionId: null, subscriptionPeriodEnd: null };

// Orchestrates membership billing over a payment gateway and the AccountStore.
// Stripe charges the member; this service owns the member-tier side effects. With
// a Stripe key set, a paid tier is only ever granted by a verified webhook that
// reports a paid-up subscription, never by the request that starts one.
export class BillingService {
  constructor({ store, gateway, priceIds = {}, webhookSecret = null, appUrl = null, production = false, liveCharges = false, logger = null } = {}) {
    this.store = store;
    this.gateway = gateway;
    this.priceIds = priceIds;
    this.webhookSecret = webhookSecret;
    // Public address of the web app; Stripe sends the member back to it.
    this.appUrl = appUrl;
    this.production = production;
    this.liveCharges = liveCharges;
    this.logger = logger;
  }

  // What subscribing means here: 'live' (real money), 'test' (Stripe's test
  // cards), 'demo' (simulated, nothing leaves this server), or null (refused).
  // Production never hands out a tier for a test or simulated payment.
  mode() {
    if (!this.gateway.live) return this.production ? null : 'demo';
    if (!this.webhookSecret || !this.appUrl || !this.priceIds.silver || !this.priceIds.gold) return null;
    if (this.gateway.testMode) return this.production ? null : 'test';
    return this.liveCharges ? 'live' : null;
  }

  // Start or change a paid membership. `checkoutUrl` is the Stripe page where the
  // member has to pay, or null when there is nothing to pay by hand.
  // idempotencyKey, when the caller has one, lets the gateway recognize a retry.
  async subscribe(user, tierId, { idempotencyKey = null } = {}) {
    const tier = getTier(tierId);
    if (!tier || tier.id === 'free') {
      throw badRequest('Choose a paid membership tier (silver or gold)');
    }
    const mode = this.mode();
    if (!mode) {
      throw unavailable('Paid memberships are not on sale here yet. Nothing was charged.');
    }
    const customerId = await this.customerFor(user);
    if (mode === 'demo') return this.simulate(user, tier, customerId);

    const running = await this.gateway.listSubscriptions({ customerId });
    if (running.length > 0) return this.changePlan(user, tier, running, idempotencyKey);

    await this.gateway.expireOpenCheckouts({ customerId });
    const { url } = await this.gateway.createCheckoutSession({
      customerId, userId: user.id, priceId: this.priceIds[tier.id], idempotencyKey,
      successUrl: `${this.appUrl}/app?billing=success`,
      cancelUrl: `${this.appUrl}/app?billing=cancelled`
    });
    return { member: publicUser(user), subscription: null, checkoutUrl: url };
  }

  async customerFor(user) {
    if (user.stripeCustomerId && this.gateway.owns(user.stripeCustomerId)) return user.stripeCustomerId;
    const { customerId } = await this.gateway.createCustomer({ email: user.email, userId: user.id });
    // Saved before anything can be paid, so that the webhook finds the member.
    await this.store.update(user.id, { stripeCustomerId: customerId });
    return customerId;
  }

  async simulate(user, tier, customerId) {
    if (user.subscriptionTier === tier.id) throw alreadyOn(tier);
    const subscription = this.gateway.simulateSubscription({ customerId });
    const updated = await this.store.update(user.id, {
      tier: tier.id,
      subscriptionId: subscription.subscriptionId,
      subscriptionStatus: subscription.status,
      subscriptionTier: tier.id,
      subscriptionPeriodEnd: subscription.currentPeriodEnd
    });
    return { member: publicUser(updated), subscription: summarize(subscription, tier.id), checkoutUrl: null };
  }

  // One member has one subscription: changing plan updates it.
  async changePlan(user, tier, running, idempotencyKey) {
    const current = running.find((subscription) => PAID_UP.has(subscription.status));
    if (!current) {
      const unpaid = running.find((subscription) => subscription.paymentUrl);
      if (!unpaid) throw conflict('Your membership has an unpaid invoice. Cancel it before choosing a plan again.');
      return { member: publicUser(user), subscription: summarize(unpaid, this.tierOf(unpaid)), checkoutUrl: unpaid.paymentUrl };
    }
    if (current.priceId === this.priceIds[tier.id]) throw alreadyOn(tier);
    const changed = await this.gateway.changeSubscription({
      subscriptionId: current.subscriptionId, itemId: current.itemId, priceId: this.priceIds[tier.id], idempotencyKey
    });
    return {
      member: publicUser(user),
      subscription: summarize(changed, this.tierOf(changed)),
      checkoutUrl: changed.paymentPending ? changed.paymentUrl : null
    };
  }

  // Ends the membership now. Every running subscription of the member is
  // cancelled, not only the one on file, so nothing keeps charging unseen.
  async cancel(user) {
    if (user.subscriptionId && !this.gateway.live && !this.gateway.owns(user.subscriptionId)) {
      throw unavailable('Your membership cannot be cancelled right now because the payment provider is not connected. It is still active.');
    }
    const cancelled = [];
    if (!this.gateway.live) {
      if (user.subscriptionId) cancelled.push(await this.gateway.cancelSubscription({ subscriptionId: user.subscriptionId }));
    } else if (user.stripeCustomerId && this.gateway.owns(user.stripeCustomerId)) {
      await this.gateway.expireOpenCheckouts({ customerId: user.stripeCustomerId });
      for (const { subscriptionId } of await this.gateway.listSubscriptions({ customerId: user.stripeCustomerId })) {
        cancelled.push(await this.gateway.cancelSubscription({ subscriptionId }));
      }
    }
    if (cancelled.length === 0 && !user.subscriptionId) {
      throw badRequest('There is no active subscription to cancel');
    }
    const updated = await this.store.update(user.id, { ...NO_SUBSCRIPTION, subscriptionStatus: 'canceled' });
    return { member: publicUser(updated), subscription: { subscriptionId: cancelled[0]?.subscriptionId ?? user.subscriptionId, status: 'canceled' } };
  }

  // `plans` is empty when nothing can be bought here.
  status(user) {
    const mode = this.mode();
    return {
      tier: user.tier,
      subscriptionStatus: user.subscriptionStatus ?? null,
      subscriptionTier: user.subscriptionTier ?? null,
      periodEnd: user.subscriptionPeriodEnd ?? null,
      mode,
      live: mode === 'live',
      plans: mode ? TIERS.filter((tier) => tier.id !== 'free').map(({ id, name, priceMonthlyUsd, benefits }) => ({ id, name, priceMonthlyUsd, benefits })) : []
    };
  }

  // Verify, parse, and apply a gateway webhook. Fails CLOSED: with no configured
  // secret we cannot authenticate the sender, so we refuse to apply anything
  // rather than let an unauthenticated caller mutate a member's tier.
  async handleWebhook(rawBody, signatureHeader) {
    if (!this.webhookSecret) {
      const err = new Error('Webhook signature verification is not configured');
      err.statusCode = 503;
      throw err;
    }
    const valid = this.gateway.verifyWebhookSignature({ payload: rawBody, signature: signatureHeader, secret: this.webhookSecret });
    if (!valid) throw unauthorized('Invalid webhook signature');
    return this.applyEvent(this.gateway.parseWebhookEvent(rawBody));
  }

  async applyEvent(event) {
    if (!String(event?.type).startsWith('customer.subscription.')) return ignored('ignored event type');
    const subscriptionId = event.data?.object?.id;
    if (!subscriptionId) return ignored('no subscription id');

    // Events can arrive late, twice, or out of order, so an event only says which
    // subscription to look at. Its current state comes from Stripe.
    const subscription = this.gateway.live
      ? await this.gateway.getSubscription({ subscriptionId })
      : this.gateway.readSubscription(event.data.object);
    if (event.type === 'customer.subscription.deleted') subscription.status = 'canceled';

    const user = await this.store.findBySubscription(subscriptionId) ?? await this.memberOf(subscription);
    if (!user) return ignored('no matching member');
    const paidUp = PAID_UP.has(subscription.status);
    const onFile = user.subscriptionId === subscriptionId;
    if (!onFile) {
      if (!paidUp) return ignored('not the current subscription');
      if (user.subscriptionId && await this.isPaidUp(user.subscriptionId)) {
        this.logger?.warn('A member has two paid subscriptions; cancel and refund one in Stripe', { userId: user.id, kept: user.subscriptionId, extra: subscriptionId });
        return ignored('the member already has a paid subscription');
      }
    }

    const tier = this.tierOf(subscription) ?? (onFile ? user.subscriptionTier : null);
    if (paidUp && !tier) {
      this.logger?.warn('A paid subscription has a price that matches no membership tier', { userId: user.id, subscriptionId, priceId: subscription.priceId });
      return ignored('unknown price');
    }
    const updated = await this.store.update(user.id, OVER.has(subscription.status)
      ? { ...NO_SUBSCRIPTION, subscriptionStatus: subscription.status }
      : {
          tier: paidUp ? tier : 'free',
          subscriptionId,
          subscriptionStatus: subscription.status,
          subscriptionTier: tier,
          subscriptionPeriodEnd: subscription.currentPeriodEnd
        });
    return { applied: true, action: paidUp ? 'granted' : 'downgraded', userId: user.id, tier: updated.tier };
  }

  async isPaidUp(subscriptionId) {
    if (!this.gateway.live || !this.gateway.owns(subscriptionId)) return false;
    return PAID_UP.has((await this.gateway.getSubscription({ subscriptionId })).status);
  }

  // The member named when the payment page was opened, checked against the
  // customer we created for them.
  async memberOf(subscription) {
    const user = subscription.userId ? await this.store.get(subscription.userId) : null;
    return user?.stripeCustomerId && user.stripeCustomerId === subscription.customerId ? user : null;
  }

  // The price is what the member pays for, so it decides the tier.
  tierOf(subscription) {
    if (!subscription.priceId) return null;
    return Object.keys(this.priceIds).find((id) => this.priceIds[id] === subscription.priceId) ?? null;
  }
}

function ignored(reason) {
  return { applied: false, reason };
}

function summarize(subscription, tier) {
  return {
    subscriptionId: subscription.subscriptionId,
    status: subscription.status,
    tier,
    periodEnd: subscription.currentPeriodEnd
  };
}

function alreadyOn(tier) {
  return conflict(`You are already on the ${tier.name} plan. A new payment can take a minute to show.`);
}

function badRequest(message) {
  const err = new Error(message);
  err.statusCode = 400;
  return err;
}

function conflict(message) {
  const err = new Error(message);
  err.statusCode = 409;
  return err;
}

function unauthorized(message) {
  const err = new Error(message);
  err.statusCode = 401;
  return err;
}

function unavailable(message) {
  const err = new Error(message);
  err.statusCode = 503;
  err.expose = true; // written for the member, unlike other 5xx messages
  return err;
}
