import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { createStripeGateway } from '../../src/billing/paymentGateway.js';

const FIXED_NOW = 1_700_000_000_000; // fixed clock (ms) for deterministic ids/timestamps
const fixedNow = () => FIXED_NOW;

// A fake fetchJson that records the last request and returns a canned response.
function recorder(response) {
  const calls = [];
  const fetchJson = async (url, options) => {
    calls.push({ url, options });
    return response;
  };
  return { fetchJson, calls, last: () => calls[calls.length - 1] };
}

// A fetchJson that always rejects, to exercise the 502 wrapping.
function rejecter(err = new Error('boom')) {
  return async () => { throw err; };
}

// Build a valid Stripe-Signature header for a payload/secret/timestamp.
function signHeader(payload, secret, ts) {
  const v1 = createHmac('sha256', secret).update(`${ts}.${payload}`).digest('hex');
  return `t=${ts},v1=${v1}`;
}

// --- Gateway shape ----------------------------------------------------------

test('gateway reports name and live=false without a secret key', () => {
  const gw = createStripeGateway();
  assert.equal(gw.name, 'stripe');
  assert.equal(gw.live, false);
});

test('gateway reports live=true when a secret key is provided', () => {
  const gw = createStripeGateway({ secretKey: 'sk_test_123' });
  assert.equal(gw.live, true);
});

// --- Sandbox createCustomer -------------------------------------------------

test('sandbox createCustomer returns deterministic id and makes no network call', async () => {
  let called = false;
  const gw = createStripeGateway({ fetchJson: () => { called = true; } });
  const a = await gw.createCustomer({ email: 'ada@example.com', userId: 'u1' });
  const b = await gw.createCustomer({ email: 'ada@example.com', userId: 'u1' });
  assert.equal(called, false);
  assert.deepEqual(a, { customerId: 'cus_sandbox_u1' });
  assert.deepEqual(a, b);
});

test('createCustomer rejects a bad email', async () => {
  const gw = createStripeGateway();
  await assert.rejects(
    () => gw.createCustomer({ email: '', userId: 'u1' }),
    (err) => err.statusCode === 400 && err.message === 'A member email and id are required to set up billing'
  );
});

test('createCustomer rejects a bad userId', async () => {
  const gw = createStripeGateway();
  await assert.rejects(
    () => gw.createCustomer({ email: 'ada@example.com', userId: '   ' }),
    (err) => err.statusCode === 400
  );
});

// --- Sandbox subscription ---------------------------------------------------

test('the sandbox subscription is active at once and is never used with a key', () => {
  const gw = createStripeGateway({ now: fixedNow });
  assert.deepEqual(gw.simulateSubscription({ customerId: 'cus_sandbox_u1' }), {
    subscriptionId: 'sub_sandbox_cus_sandbox_u1', status: 'active', currentPeriodEnd: FIXED_NOW + 30 * 24 * 60 * 60 * 1000
  });
  assert.throws(() => createStripeGateway({ secretKey: 'sk_test_1' }).simulateSubscription({ customerId: 'cus_1' }), /never simulated/);
});

test('ids made up by the sandbox and real ones are told apart', () => {
  const sandbox = createStripeGateway();
  const real = createStripeGateway({ secretKey: 'sk_test_1' });
  assert.deepEqual([sandbox.owns('cus_sandbox_u1'), sandbox.owns('sub_1')], [true, false]);
  assert.deepEqual([real.owns('cus_sandbox_u1'), real.owns('sub_1')], [false, true]);
});

test('test mode is read from the key', () => {
  const testMode = (secretKey) => createStripeGateway({ secretKey }).testMode;
  assert.deepEqual([null, 'sk_test_1', 'rk_test_1', 'sk_live_1', 'rk_live_1'].map(testMode), [false, true, true, false, false]);
});

// --- Sandbox cancelSubscription ---------------------------------------------

test('sandbox cancelSubscription returns canceled status', async () => {
  const gw = createStripeGateway();
  const res = await gw.cancelSubscription({ subscriptionId: 'sub_1' });
  assert.deepEqual(res, { subscriptionId: 'sub_1', status: 'canceled' });
});

test('cancelSubscription rejects a missing subscriptionId', async () => {
  const gw = createStripeGateway();
  await assert.rejects(
    () => gw.cancelSubscription({}),
    (err) => err.statusCode === 400 && err.message === 'A subscription id is required to cancel'
  );
});

// --- Live createCustomer ----------------------------------------------------

test('live createCustomer posts a form body and reads the returned id', async () => {
  const rec = recorder({ id: 'cus_live_1' });
  const gw = createStripeGateway({ secretKey: 'sk_live_1', fetchJson: rec.fetchJson });
  const res = await gw.createCustomer({ email: 'ada@example.com', userId: 'u1' });
  assert.deepEqual(res, { customerId: 'cus_live_1' });

  const { url, options } = rec.last();
  assert.equal(url, 'https://api.stripe.com/v1/customers');
  assert.equal(options.method, 'POST');
  assert.equal(options.headers.Authorization, 'Bearer sk_live_1');
  assert.equal(options.headers['Stripe-Version'], '2026-12-16.endive');
  assert.equal(options.headers['Idempotency-Key'], 'customer-u1', 'simultaneous first attempts share one customer');
  assert.equal(options.headers['Content-Type'], 'application/x-www-form-urlencoded');
  assert.equal(typeof options.body, 'string');
  assert.match(options.body, /email=ada%40example.com/);
  assert.match(options.body, /metadata%5BuserId%5D=u1/);
});

test('live createCustomer wraps a fetch rejection into a 502', async () => {
  const cause = new Error('network down');
  const gw = createStripeGateway({ secretKey: 'sk_live_1', fetchJson: rejecter(cause) });
  await assert.rejects(
    () => gw.createCustomer({ email: 'ada@example.com', userId: 'u1' }),
    (err) => err.statusCode === 502 &&
      err.cause === cause &&
      err.message === 'The payment provider could not be reached right now. Please try again.'
  );
});

// --- Live subscriptions -----------------------------------------------------

// The shape Stripe documents for STRIPE_API_VERSION.
const stripeSubscription = (over = {}) => ({
  id: 'sub_1', object: 'subscription', customer: 'cus_1', status: 'active', metadata: { userId: 'u1' },
  items: { data: [{ id: 'si_1', current_period_end: 1_700_500_000, price: { id: 'price_x' } }] },
  latest_invoice: { id: 'in_1', hosted_invoice_url: 'https://invoice.stripe.com/i/1' }, pending_update: null, ...over
});
const readAs = {
  subscriptionId: 'sub_1', customerId: 'cus_1', userId: 'u1', status: 'active', itemId: 'si_1', priceId: 'price_x',
  currentPeriodEnd: 1_700_500_000_000, paymentUrl: 'https://invoice.stripe.com/i/1'
};
const live = (fetchJson) => createStripeGateway({ secretKey: 'sk_live_1', fetchJson });

test('createCheckoutSession opens a subscription payment page tied to the member', async () => {
  const rec = recorder({ id: 'cs_1', url: 'https://checkout.stripe.com/c/1' });
  const page = { customerId: 'cus_1', userId: 'u1', priceId: 'price_x', successUrl: 'https://club.example/app?billing=success', cancelUrl: 'https://club.example/app?billing=cancelled' };
  assert.deepEqual(await live(rec.fetchJson).createCheckoutSession({ ...page, idempotencyKey: 'k' }), { url: 'https://checkout.stripe.com/c/1' });
  const { url, options } = rec.last();
  assert.equal(url, 'https://api.stripe.com/v1/checkout/sessions');
  assert.equal(options.headers['Idempotency-Key'], 'k-checkout');
  assert.deepEqual(Object.fromEntries(new URLSearchParams(options.body)), {
    mode: 'subscription', customer: 'cus_1', client_reference_id: 'u1',
    'line_items[0][price]': 'price_x', 'line_items[0][quantity]': '1', 'subscription_data[metadata][userId]': 'u1',
    success_url: page.successUrl, cancel_url: page.cancelUrl
  });
  await assert.rejects(() => live(rec.fetchJson).createCheckoutSession({ ...page, priceId: null }), (err) => err.statusCode === 400);
  await assert.rejects(() => live(rec.fetchJson).createCheckoutSession({ ...page, customerId: '' }), (err) => err.statusCode === 400);
  assert.equal(rec.calls.length, 1);
});

test('expireOpenCheckouts closes every payment page still open', async () => {
  const calls = [];
  const fetchJson = async (url, { method }) => { calls.push(`${method} ${url}`); return { data: [{ id: 'cs_1' }, { id: 'cs_2' }] }; };
  await live(fetchJson).expireOpenCheckouts({ customerId: 'cus_1' });
  assert.deepEqual(calls, [
    'GET https://api.stripe.com/v1/checkout/sessions?customer=cus_1&status=open&limit=100',
    'POST https://api.stripe.com/v1/checkout/sessions/cs_1/expire',
    'POST https://api.stripe.com/v1/checkout/sessions/cs_2/expire'
  ]);
});

test('a subscription is read from its items, and one that never started is not listed', async () => {
  const rec = recorder({ data: [stripeSubscription(), stripeSubscription({ id: 'sub_2', status: 'incomplete' })] });
  assert.deepEqual(await live(rec.fetchJson).listSubscriptions({ customerId: 'cus_1' }), [readAs]);
  assert.match(rec.last().url, /subscriptions\?customer=cus_1&limit=100&expand%5B%5D=data\.latest_invoice$/);

  const one = recorder(stripeSubscription({ latest_invoice: 'in_1', items: { data: [] } }));
  assert.deepEqual(await live(one.fetchJson).getSubscription({ subscriptionId: 'sub_1' }), { ...readAs, itemId: null, priceId: null, currentPeriodEnd: null, paymentUrl: null });
});

test('changeSubscription moves the one item to the new price and applies it only once paid', async () => {
  const rec = recorder(stripeSubscription({ pending_update: { expires_at: 1 } }));
  const changed = await live(rec.fetchJson).changeSubscription({ subscriptionId: 'sub_1', itemId: 'si_1', priceId: 'price_y', idempotencyKey: 'k' });
  assert.deepEqual(changed, { ...readAs, paymentPending: true });
  const { url, options } = rec.last();
  assert.equal(url, 'https://api.stripe.com/v1/subscriptions/sub_1');
  assert.equal(options.headers['Idempotency-Key'], 'k-change');
  assert.deepEqual(Object.fromEntries(new URLSearchParams(options.body)), {
    'items[0][id]': 'si_1', 'items[0][price]': 'price_y', proration_behavior: 'always_invoice', payment_behavior: 'pending_if_incomplete', 'expand[]': 'latest_invoice'
  });
  await assert.rejects(() => live(rec.fetchJson).changeSubscription({ subscriptionId: 'sub_1', itemId: 'si_1', priceId: null }), (err) => err.statusCode === 400);
});

test('only a payment that may have gone through leaves the outcome unknown', async () => {
  const change = (err) => live(rejecter(err)).changeSubscription({ subscriptionId: 'sub_1', itemId: 'si_1', priceId: 'p' });
  const timeout = Object.assign(new Error('timed out'), { statusCode: 504 });
  await assert.rejects(() => change(timeout), (err) => err.statusCode === 502 && err.expose === false && err.cause === timeout);
  await assert.rejects(() => change(Object.assign(new Error('declined'), { statusCode: 402 })), (err) => err.expose === true);
  await assert.rejects(() => live(rejecter(timeout)).listSubscriptions({ customerId: 'cus_1' }), (err) => err.expose === true);
});

// --- Live cancelSubscription ------------------------------------------------

test('live cancelSubscription issues a DELETE with the encoded id and no body', async () => {
  const rec = recorder({ id: 'sub_live_1', status: 'canceled' });
  const gw = createStripeGateway({ secretKey: 'sk_live_1', fetchJson: rec.fetchJson });
  const res = await gw.cancelSubscription({ subscriptionId: 'sub/1' });
  assert.deepEqual(res, { subscriptionId: 'sub_live_1', status: 'canceled' });

  const { url, options } = rec.last();
  assert.equal(url, 'https://api.stripe.com/v1/subscriptions/sub%2F1');
  assert.equal(options.method, 'DELETE');
  assert.equal(options.body, undefined);
  assert.equal(options.headers.Authorization, 'Bearer sk_live_1');
});

test('live cancelSubscription wraps a fetch rejection into a 502', async () => {
  const cause = new Error('down');
  const gw = createStripeGateway({ secretKey: 'sk_live_1', fetchJson: rejecter(cause) });
  await assert.rejects(
    () => gw.cancelSubscription({ subscriptionId: 'sub_1' }),
    (err) => err.statusCode === 502 && err.cause === cause
  );
});

// --- verifyWebhookSignature -------------------------------------------------

const SECRET = 'whsec_test';
const PAYLOAD = '{"id":"evt_1","type":"invoice.paid"}';
const NOW_SEC = Math.floor(FIXED_NOW / 1000);

test('verifyWebhookSignature accepts a valid signature', () => {
  const gw = createStripeGateway({ now: fixedNow });
  const header = signHeader(PAYLOAD, SECRET, NOW_SEC);
  assert.equal(gw.verifyWebhookSignature({ payload: PAYLOAD, signature: header, secret: SECRET }), true);
});

test('verifyWebhookSignature accepts when one of several v1 values matches', () => {
  const gw = createStripeGateway({ now: fixedNow });
  const good = createHmac('sha256', SECRET).update(`${NOW_SEC}.${PAYLOAD}`).digest('hex');
  // A wrong v1 of equal length, followed by the correct one, plus a stray key.
  const wrong = 'f'.repeat(good.length);
  const header = `t=${NOW_SEC},v0=ignored,v1=${wrong},v1=${good}`;
  assert.equal(gw.verifyWebhookSignature({ payload: PAYLOAD, signature: header, secret: SECRET }), true);
});

test('verifyWebhookSignature rejects a missing secret', () => {
  const gw = createStripeGateway({ now: fixedNow });
  const header = signHeader(PAYLOAD, SECRET, NOW_SEC);
  assert.equal(gw.verifyWebhookSignature({ payload: PAYLOAD, signature: header, secret: '' }), false);
});

test('verifyWebhookSignature rejects an empty signature', () => {
  const gw = createStripeGateway({ now: fixedNow });
  assert.equal(gw.verifyWebhookSignature({ payload: PAYLOAD, signature: '', secret: SECRET }), false);
});

test('verifyWebhookSignature rejects an empty payload', () => {
  const gw = createStripeGateway({ now: fixedNow });
  const header = signHeader('', SECRET, NOW_SEC);
  assert.equal(gw.verifyWebhookSignature({ payload: '', signature: header, secret: SECRET }), false);
});

test('verifyWebhookSignature rejects when no t is present', () => {
  const gw = createStripeGateway({ now: fixedNow });
  const v1 = createHmac('sha256', SECRET).update(`${NOW_SEC}.${PAYLOAD}`).digest('hex');
  // Header with a stray key and no '=' segment, but no t.
  assert.equal(gw.verifyWebhookSignature({ payload: PAYLOAD, signature: `bare,v1=${v1}`, secret: SECRET }), false);
});

test('verifyWebhookSignature rejects when no v1 is present', () => {
  const gw = createStripeGateway({ now: fixedNow });
  assert.equal(gw.verifyWebhookSignature({ payload: PAYLOAD, signature: `t=${NOW_SEC}`, secret: SECRET }), false);
});

test('verifyWebhookSignature rejects a non-numeric timestamp', () => {
  const gw = createStripeGateway({ now: fixedNow });
  assert.equal(gw.verifyWebhookSignature({ payload: PAYLOAD, signature: 't=abc,v1=deadbeef', secret: SECRET }), false);
});

test('verifyWebhookSignature rejects an expired timestamp', () => {
  const gw = createStripeGateway({ now: fixedNow });
  const oldTs = NOW_SEC - 10_000; // well beyond the default 300s tolerance
  const header = signHeader(PAYLOAD, SECRET, oldTs);
  assert.equal(gw.verifyWebhookSignature({ payload: PAYLOAD, signature: header, secret: SECRET }), false);
});

test('verifyWebhookSignature rejects a wrong v1 of matching length', () => {
  const gw = createStripeGateway({ now: fixedNow });
  const good = createHmac('sha256', SECRET).update(`${NOW_SEC}.${PAYLOAD}`).digest('hex');
  const wrong = 'a'.repeat(good.length);
  assert.equal(gw.verifyWebhookSignature({ payload: PAYLOAD, signature: `t=${NOW_SEC},v1=${wrong}`, secret: SECRET }), false);
});

test('verifyWebhookSignature rejects a length-mismatched v1 without throwing', () => {
  const gw = createStripeGateway({ now: fixedNow });
  assert.equal(gw.verifyWebhookSignature({ payload: PAYLOAD, signature: `t=${NOW_SEC},v1=short`, secret: SECRET }), false);
});

test('verifyWebhookSignature uses a default now() when none is injected', () => {
  const gw = createStripeGateway();
  const nowSec = Math.floor(Date.now() / 1000);
  const header = signHeader(PAYLOAD, SECRET, nowSec);
  assert.equal(gw.verifyWebhookSignature({ payload: PAYLOAD, signature: header, secret: SECRET }), true);
});

// --- parseWebhookEvent ------------------------------------------------------

test('parseWebhookEvent returns the parsed event', () => {
  const gw = createStripeGateway();
  const event = gw.parseWebhookEvent('{"id":"evt_1","type":"invoice.paid"}');
  assert.deepEqual(event, { id: 'evt_1', type: 'invoice.paid' });
});

test('parseWebhookEvent throws a 400 on invalid JSON', () => {
  const gw = createStripeGateway();
  assert.throws(
    () => gw.parseWebhookEvent('not json'),
    (err) => err.statusCode === 400 && err.message === 'Invalid webhook payload'
  );
});
