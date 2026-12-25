import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AccountStore } from '../../src/accounts/accountStore.js';
import { BillingService } from '../../src/billing/billingService.js';
import { createStripeGateway } from '../../src/billing/paymentGateway.js';
import { fakeStripe } from '../helpers/fakeStripe.js';

const APP = 'https://club.example';

function make({ stripe = null, secretKey = stripe && 'sk_live_1', ...over } = {}) {
  let n = 0;
  const store = new AccountStore({ idFactory: () => `u${++n}` });
  const user = store.create({ email: 'm@example.com', passwordHash: 'h' });
  const warnings = [];
  const service = new BillingService({
    store, gateway: createStripeGateway({ secretKey, fetchJson: stripe?.fetchJson }),
    priceIds: { silver: 'price_s', gold: 'price_g' }, webhookSecret: 'whsec_x', appUrl: APP, liveCharges: true,
    logger: { warn: (message) => warnings.push(message) }, ...over
  });
  const me = () => store.get(user.id);
  // Delivers a webhook for a subscription, as Stripe would after a change.
  const notify = (id, type = 'updated') => service.applyEvent({ type: `customer.subscription.${type}`, data: { object: { id } } });
  return { store, service, warnings, me, notify, stripe };
}

// A member who chose a plan, paid for it, and whose webhook arrived.
async function paying(tier, options = {}) {
  const context = make({ stripe: fakeStripe(), ...options });
  await context.service.subscribe(context.me(), tier);
  const id = context.stripe.pay();
  await context.notify(id, 'created');
  return { ...context, id };
}

test('subscribe rejects the free tier and an unknown tier', async () => {
  const { service, me } = make();
  await assert.rejects(() => service.subscribe(me(), 'free'), (e) => e.statusCode === 400);
  await assert.rejects(() => service.subscribe(me(), 'platinum'), (e) => e.statusCode === 400);
});

test('subscribing is refused in production without live keys, and with live keys until charges are open', async () => {
  const mode = (options) => make(options).service.mode();
  const stripe = fakeStripe();
  assert.equal(mode({}), 'demo');
  assert.equal(mode({ production: true }), null);
  assert.equal(mode({ stripe, secretKey: 'sk_test_1' }), 'test');
  assert.equal(mode({ stripe, secretKey: 'sk_test_1', production: true }), null, 'a test card must not buy a real membership');
  assert.equal(mode({ stripe }), 'live');
  assert.equal(mode({ stripe, liveCharges: false }), null);
  for (const missing of [{ webhookSecret: null }, { appUrl: null }, { priceIds: { silver: 'price_s', gold: null } }]) {
    assert.equal(mode({ stripe, ...missing }), null);
  }

  const closed = make({ stripe, liveCharges: false, production: true });
  await assert.rejects(() => closed.service.subscribe(closed.me(), 'gold'), (e) => e.statusCode === 503 && e.expose && /Nothing was charged/.test(e.message));
  assert.deepEqual(stripe.calls, [], 'Stripe is never contacted');
  assert.deepEqual(closed.service.status(closed.me()).plans, []);
});

test('the demo grants a tier without a payment, changes it in place, and cancels it', async () => {
  const { service, me } = make();
  const { member, subscription, checkoutUrl } = await service.subscribe(me(), 'silver');
  assert.equal(member.tier, 'silver');
  assert.equal(subscription.tier, 'silver');
  assert.equal(checkoutUrl, null);
  const { subscriptionId } = me();
  await assert.rejects(() => service.subscribe(me(), 'silver'), (e) => e.statusCode === 409);
  await service.subscribe(me(), 'gold');
  assert.equal(me().tier, 'gold');
  assert.equal(me().subscriptionId, subscriptionId);

  const result = await service.cancel(me());
  assert.equal(result.member.tier, 'free');
  assert.equal(result.subscription.status, 'canceled');
  assert.equal(me().subscriptionId, null);
  await assert.rejects(() => service.cancel(me()), (e) => e.statusCode === 400);
});

test('subscribing opens a payment page and grants nothing until a webhook reports it paid', async () => {
  const stripe = fakeStripe();
  const { service, me, notify } = make({ stripe });
  const { member, checkoutUrl } = await service.subscribe(me(), 'gold');
  assert.equal(member.tier, 'free');
  assert.equal(checkoutUrl, stripe.sessions[0].url);
  assert.equal(stripe.sessions[0].form.success_url, `${APP}/app?billing=success`);
  assert.equal(me().tier, 'free');

  const id = stripe.pay({ status: 'incomplete' });
  assert.equal((await notify(id, 'created')).applied, false);
  assert.equal(me().tier, 'free');

  stripe.subscriptions[0].status = 'active';
  assert.equal((await notify(id)).action, 'granted');
  assert.equal(me().tier, 'gold');
  assert.equal(me().subscriptionPeriodEnd, 1_900_000_000_000);
  assert.equal(service.status(me()).subscriptionStatus, 'active');
});

test('a payment that fails later pauses the benefits, and paying brings them back', async () => {
  for (const status of ['past_due', 'unpaid', 'paused']) {
    const { service, me, notify, stripe, id } = await paying('gold');
    stripe.subscriptions[0].status = status;
    assert.equal((await notify(id)).action, 'downgraded');
    assert.equal(me().tier, 'free', status);
    assert.equal(me().subscriptionTier, 'gold');

    const again = await service.subscribe(me(), 'gold');
    assert.equal(again.checkoutUrl, 'https://invoice.stripe.com/i/sub_1', 'the member is sent to the unpaid invoice');
    assert.equal(stripe.subscriptions.length, 1);

    stripe.subscriptions[0].status = 'active';
    await notify(id);
    assert.equal(me().tier, 'gold');
  }
});

test('an unpaid subscription with nothing to pay has to be cancelled first', async () => {
  const { service, me, stripe } = await paying('gold');
  Object.assign(stripe.subscriptions[0], { status: 'unpaid', latest_invoice: null });
  await assert.rejects(() => service.subscribe(me(), 'silver'), (e) => e.statusCode === 409);
});

test('changing plan updates the one subscription, and the tier follows the webhook', async () => {
  const { service, me, notify, stripe, id } = await paying('silver');
  await assert.rejects(() => service.subscribe(me(), 'silver'), (e) => e.statusCode === 409);
  const changed = await service.subscribe(me(), 'gold');
  assert.equal(changed.checkoutUrl, null);
  assert.equal(me().tier, 'silver');
  await notify(id);
  assert.equal(me().tier, 'gold');
  assert.equal(stripe.subscriptions.length, 1);
  assert.equal(stripe.sessions.length, 1, 'no second payment page');
});

test('a plan change whose payment needs the member keeps the old plan and hands over the invoice', async () => {
  const { service, me, notify, stripe, id } = await paying('silver');
  stripe.declineChanges = true;
  const changed = await service.subscribe(me(), 'gold');
  assert.equal(changed.checkoutUrl, 'https://invoice.stripe.com/i/sub_1');
  await notify(id);
  assert.equal(me().tier, 'silver');
});

test('a second payment page closes the first, and a second paid subscription is reported, not swapped in', async () => {
  const { service, me, notify, stripe, warnings } = make({ stripe: fakeStripe() });
  await service.subscribe(me(), 'silver');
  await service.subscribe(me(), 'gold');
  assert.deepEqual(stripe.sessions.map((session) => session.status), ['expired', 'open']);
  await notify(stripe.pay(), 'created');

  const extra = stripe.addSubscription({ price: 'price_s', userId: me().id, customer: me().stripeCustomerId });
  assert.match((await notify(extra, 'created')).reason, /already has a paid subscription/);
  assert.equal(me().tier, 'gold');
  assert.match(warnings[0], /two paid subscriptions/);

  // Cancelling ends both, so nothing keeps charging.
  await service.cancel(me());
  assert.ok(stripe.subscriptions.every((subscription) => subscription.status === 'canceled'));
  assert.equal(me().tier, 'free');
});

test('a new subscription replaces one that ended without its webhook arriving yet', async () => {
  const { me, notify, stripe, id } = await paying('silver');
  stripe.subscriptions[0].status = 'canceled';
  const next = stripe.addSubscription({ price: 'price_g', userId: me().id, customer: me().stripeCustomerId });
  await notify(next, 'created');
  assert.equal(me().tier, 'gold');
  assert.equal((await notify(id, 'deleted')).applied, false, 'the late event of the old one changes nothing');
  assert.equal(me().tier, 'gold');
});

test('an event out of order applies what Stripe says now, not what the event said then', async () => {
  const { service, me, stripe, id } = await paying('gold');
  stripe.subscriptions[0].status = 'canceled';
  await service.applyEvent({ type: 'customer.subscription.updated', data: { object: { id, status: 'active' } } });
  assert.equal(me().tier, 'free');
  assert.equal(me().subscriptionId, null);
});

test('a subscription counts for a member only through the customer created for them', async () => {
  const { me, notify, stripe } = make({ stripe: fakeStripe() });
  const forged = stripe.addSubscription({ price: 'price_g', userId: me().id, customer: 'cus_other' });
  assert.equal((await notify(forged, 'created')).reason, 'no matching member');
  const unnamed = stripe.addSubscription({ price: 'price_g', userId: undefined, customer: 'cus_other' });
  assert.equal((await notify(unnamed, 'created')).reason, 'no matching member');
  assert.equal(me().tier, 'free');
});

test('a paid subscription with an unknown price grants nothing new but keeps the plan on file', async () => {
  const { me, notify, stripe, warnings, id } = await paying('silver');
  stripe.subscriptions[0].items.data[0].price.id = 'price_legacy';
  await notify(id);
  assert.equal(me().tier, 'silver');

  const other = make({ stripe: fakeStripe() });
  other.store.update(other.me().id, { stripeCustomerId: 'cus_9' });
  const unknown = other.stripe.addSubscription({ price: 'price_other_product', userId: other.me().id, customer: 'cus_9' });
  assert.equal((await other.notify(unknown, 'created')).reason, 'unknown price');
  assert.equal(other.me().tier, 'free');
  assert.equal(other.warnings.length, 1);
  assert.equal(warnings.length, 0);
});

test('a member who tried the sandbox gets a real customer once Stripe is connected', async () => {
  const stripe = fakeStripe();
  const { store, service, me } = make({ stripe });
  store.update(me().id, { stripeCustomerId: 'cus_sandbox_u1', subscriptionId: 'sub_sandbox_cus_sandbox_u1', subscriptionTier: 'gold', tier: 'gold' });
  await service.cancel(me());
  assert.equal(me().tier, 'free');
  await service.subscribe(me(), 'gold');
  assert.equal(me().stripeCustomerId, 'cus_1');
});

test('a real subscription is never reported cancelled while Stripe is not connected', async () => {
  const { store, service, me } = make();
  store.update(me().id, { stripeCustomerId: 'cus_1', subscriptionId: 'sub_1', subscriptionTier: 'gold', tier: 'gold' });
  await assert.rejects(() => service.cancel(me()), (e) => e.statusCode === 503 && /still active/.test(e.message));
  assert.equal(me().tier, 'gold');
});

test('cancelling before paying closes the payment page', async () => {
  const { service, me, stripe } = make({ stripe: fakeStripe() });
  await service.subscribe(me(), 'gold');
  await assert.rejects(() => service.cancel(me()), (e) => e.statusCode === 400);
  assert.equal(stripe.sessions[0].status, 'expired');
});

test('status lists what is on sale with its price, and defaults empty fields', () => {
  const { service, me } = make();
  const status = service.status(me());
  assert.deepEqual(status.plans.map((plan) => [plan.id, plan.priceMonthlyUsd]), [['silver', 9.99], ['gold', 24.99]]);
  assert.equal(status.mode, 'demo');
  assert.equal(status.live, false);
  assert.equal(status.subscriptionStatus, null);
  assert.equal(status.subscriptionTier, null);
  assert.equal(status.periodEnd, null);
});

test('handleWebhook fails closed without a secret, and verifies with one', async () => {
  const deleted = (id) => JSON.stringify({ type: 'customer.subscription.deleted', data: { object: { id } } });
  // No secret configured: refuse to apply anything (503), never mutate a member.
  const noSecret = make({ webhookSecret: null });
  await noSecret.service.subscribe(noSecret.me(), 'gold');
  await assert.rejects(() => noSecret.service.handleWebhook(deleted(noSecret.me().subscriptionId), 'sig'), (e) => e.statusCode === 503);
  assert.equal(noSecret.me().tier, 'gold', 'the unauthenticated webhook did not downgrade');

  // Secret + invalid signature: 401.
  const { service, me } = make();
  await service.subscribe(me(), 'gold');
  await assert.rejects(() => service.handleWebhook('{}', 'bad-sig'), (e) => e.statusCode === 401);

  // Secret + valid signature: the event is applied, and a malformed one is a 400.
  service.gateway.verifyWebhookSignature = () => true;
  assert.equal((await service.handleWebhook(deleted(me().subscriptionId), 'good-sig')).action, 'downgraded');
  assert.equal(me().tier, 'free');
  await assert.rejects(() => service.handleWebhook('not json', 'sig'), (e) => e.statusCode === 400);
});

test('applyEvent ignores what is not about a member subscription', async () => {
  const { service } = make();
  assert.equal((await service.applyEvent({ type: 'invoice.paid', data: { object: { id: 'sub_1' } } })).reason, 'ignored event type');
  assert.equal((await service.applyEvent(null)).reason, 'ignored event type');
  assert.equal((await service.applyEvent({ type: 'customer.subscription.updated', data: {} })).reason, 'no subscription id');
  assert.equal((await service.applyEvent({ type: 'customer.subscription.updated', data: { object: { id: 'sub_none' } } })).reason, 'no matching member');
});
